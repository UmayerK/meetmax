import fs from "node:fs"
import path from "node:path"
import { EventEmitter } from "node:events"
import type { Meeting } from "../../shared/types"
import {
  buildProfilePrompt,
  EMPTY_VOICE_PROFILE,
  MAX_SAMPLES,
  normalizeProfile,
  normalizeSpokenLine,
  normalizeVoiceProfile,
  PROFILE_MANUAL_MIN,
  PROFILE_MIN,
  selectSamples,
  voiceBlock,
  type VoiceManualInput,
  type VoiceProfile,
  type VoiceSource,
  type VoiceView
} from "../../shared/voice"
import type { Llm } from "./llm"
import type { MeetingStore } from "./meetings"
import type { SettingsStore } from "./settings"

interface Deps {
  llm: Llm
  meetings: MeetingStore
  settings: Pick<SettingsStore, "get" | "update">
  /** The profile file, beside the meetings store in the app's data folder. */
  file: string
}

/** How many of the newest meetings one rebuild reads. Older calls say less about how the user talks now. */
const RECENT_MEETINGS = 12
/** Lines taken from each meeting, so one long call cannot fill every slot. */
const LINES_PER_MEETING = 4

/**
 * How the user talks, learned on this computer from what they said into the microphone in
 * finished meetings. The answer path never builds anything: `block()` returns a string that was
 * prepared when the profile last changed, and is empty while the feature is off.
 *
 * A meeting kept on this computer (localOnly) is never read, and nothing here talks to an
 * agent: `agentText()` stays empty unless the user shares the profile on purpose.
 *
 * Events: "changed" (VoiceView)
 */
export class VoiceProfileStore extends EventEmitter {
  private data: VoiceProfile
  /** The prepared block. Computed when the profile changes, never on a question. */
  private cache: string
  /** One build at a time: a second request joins the pass already running. */
  private running: Promise<VoiceProfile | null> | null = null

  constructor(private readonly deps: Deps) {
    super()
    // Read once at startup, like settings: after this every read the answer path does is memory.
    this.data = this.read()
    this.cache = voiceBlock(this.data.profile)
  }

  get(): VoiceProfile {
    return { ...this.data, samples: [...this.data.samples] }
  }

  /** The live switch; the copy saved in the file only records what the profile was built for. */
  enabled(): boolean {
    return this.deps.settings.get().voiceMatch === true
  }

  view(): VoiceView {
    return { enabled: this.enabled(), profile: this.get(), blockChars: this.block().length }
  }

  /**
   * What an answer appends to its system prompt. A boolean read and a string: no model call, no
   * network, no disk. Callers may ask on every question.
   */
  block(): string {
    return this.enabled() ? this.cache : ""
  }

  /** The profile for agents over the local bridge: only while the feature is on and the user chose to share it. */
  agentText(): string {
    if (!this.enabled() || this.deps.settings.get().voiceSendToAgents !== true) return ""
    return this.cache
  }

  /** Turning the feature on or off is a settings write; the profile itself is left alone. */
  setEnabled(enabled: boolean): VoiceView {
    this.deps.settings.update({ voiceMatch: enabled === true })
    const view = this.view()
    this.emit("changed", view)
    return view
  }

  /** The user's own words: `text` describes how they speak, `sample` is a line they actually said. */
  async setManual(input: VoiceManualInput): Promise<VoiceView | null> {
    const text = typeof input?.text === "string" ? normalizeProfile(input.text) : ""
    const sample = typeof input?.sample === "string" ? normalizeSpokenLine(input.sample) : ""
    if (text.length >= PROFILE_MANUAL_MIN) {
      const current = this.get()
      this.save({
        updatedAt: Date.now(),
        enabled: this.enabled(),
        profile: text,
        // A line handed in with the description joins the evidence; nothing else is touched.
        samples: sample ? selectSamples([...current.samples, sample]) : current.samples,
        source: "manual",
        meetingsUsed: sample ? current.meetingsUsed : 0
      })
      return this.view()
    }
    // Only a line to go on: one model pass describes it, the same way a rebuild would.
    if (sample) {
      const built = await this.build({ samples: [sample], meetingsUsed: 0, source: "manual" })
      return built ? this.view() : null
    }
    return null
  }

  /** The user corrected the model's wording; the samples it read stay as they were. */
  updateText(text: string): VoiceView | null {
    const profile = normalizeProfile(typeof text === "string" ? text : "")
    if (profile.length < PROFILE_MANUAL_MIN) return null
    const current = this.get()
    this.save({ ...current, updatedAt: Date.now(), enabled: this.enabled(), profile, source: "manual" })
    return this.view()
  }

  remove(): VoiceView {
    this.data = { ...EMPTY_VOICE_PROFILE, samples: [] }
    this.cache = ""
    try {
      fs.rmSync(this.deps.file, { force: true })
    } catch (err) {
      console.error("[voice] failed to remove the profile:", err)
    }
    const view = this.view()
    this.emit("changed", view)
    return view
  }

  /**
   * The automatic refresh after a meeting ends. A profile the user wrote or edited by hand (source
   * "manual") is theirs: it is never replaced behind their back. "Rebuild from meetings" still
   * replaces it, because the user asked for that.
   */
  async refreshAfterMeeting(): Promise<VoiceProfile | null> {
    if (this.data.source === "manual" && this.data.profile) return null
    return this.rebuildFromMeetings()
  }

  /**
   * Read the recent meetings and describe how the user talks. Runs after a meeting or when the
   * user asks; never from an answer. A failed pass leaves the previous profile untouched.
   */
  async rebuildFromMeetings(): Promise<VoiceProfile | null> {
    if (this.running) return this.running
    const run = this.rebuild()
    this.running = run
    try {
      return await run
    } finally {
      if (this.running === run) this.running = null
    }
  }

  private async rebuild(): Promise<VoiceProfile | null> {
    try {
      const { samples, meetingsUsed } = this.collect()
      if (samples.length === 0) return null
      return await this.build({ samples, meetingsUsed, source: "meetings" })
    } catch (err) {
      console.error("[voice] rebuild failed:", err)
      return null
    }
  }

  private async build(input: { samples: string[]; meetingsUsed: number; source: VoiceSource }): Promise<VoiceProfile | null> {
    const samples = selectSamples(input.samples)
    if (samples.length === 0) return null
    try {
      const { text } = await this.deps.llm.chat(
        [
          {
            role: "system",
            content:
              "You describe how one person speaks, from lines they actually said. Reply with the description only: plain prose, no headings, no JSON, no preamble."
          },
          { role: "user", content: buildProfilePrompt(samples) }
        ],
        undefined,
        "requests"
      )
      const profile = normalizeProfile(text)
      // A refusal or a fragment is not a profile; keeping the old one beats replacing it with noise.
      if (profile.length < PROFILE_MIN) {
        console.warn("[voice] the model returned too little to use; the previous profile stays")
        return null
      }
      const next: VoiceProfile = {
        updatedAt: Date.now(),
        enabled: this.enabled(),
        profile,
        samples,
        source: input.source,
        meetingsUsed: Math.max(0, Math.floor(input.meetingsUsed))
      }
      this.save(next)
      return next
    } catch (err) {
      console.error("[voice] profile build failed:", err)
      return null
    }
  }

  /**
   * The user's own lines from recent finished meetings: the microphone channel only, never a
   * meeting kept on this computer. Lines are taken round-robin across meetings, so a single
   * long call cannot decide the whole profile.
   */
  private collect(): { samples: string[]; meetingsUsed: number } {
    const recent = this.deps.meetings
      .list()
      .filter((m) => m.localOnly !== true && m.status === "completed")
      .sort((a, b) => b.startTime - a.startTime)
      .slice(0, RECENT_MEETINGS)
    const buckets = recent.map((m) => ownLines(m).slice(-LINES_PER_MEETING))
    const meetingsUsed = buckets.filter((b) => b.length > 0).length
    const pool: string[] = []
    for (let round = 0; round < LINES_PER_MEETING; round++) {
      for (const bucket of buckets) {
        const line = bucket[round]
        if (line) pool.push(line)
      }
      // The selector caps at eight; a few times that is enough variety without reading forever.
      if (pool.length >= MAX_SAMPLES * 6) break
    }
    return { samples: selectSamples(pool), meetingsUsed }
  }

  private read(): VoiceProfile {
    try {
      if (!fs.existsSync(this.deps.file)) return { ...EMPTY_VOICE_PROFILE, samples: [] }
      return normalizeVoiceProfile(JSON.parse(fs.readFileSync(this.deps.file, "utf8")))
    } catch (err) {
      console.error("[voice] failed to read the profile:", err)
      return { ...EMPTY_VOICE_PROFILE, samples: [] }
    }
  }

  private save(profile: VoiceProfile): void {
    this.data = profile
    this.cache = voiceBlock(profile.profile)
    try {
      fs.mkdirSync(path.dirname(this.deps.file), { recursive: true })
      const tmp = `${this.deps.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(profile, null, 2))
      fs.renameSync(tmp, this.deps.file)
    } catch (err) {
      console.error("[voice] failed to write the profile:", err)
    }
    this.emit("changed", this.view())
  }
}

/**
 * What the user said in one meeting. The microphone channel marks it; meetings saved before
 * channels existed still have "You:" lines in the plain transcript text.
 */
function ownLines(meeting: Meeting): string[] {
  const fromSegments = meeting.transcript.filter((s) => s.channel === "you").map((s) => normalizeSpokenLine(s.text))
  const lines = fromSegments.some((line) => line)
    ? fromSegments
    : meeting.fullTranscriptText
        .split(/\r?\n/)
        .map((line) => line.match(/^You:\s*(.+)$/i)?.[1] ?? "")
        .map((line) => normalizeSpokenLine(line))
  return lines.filter(Boolean)
}
