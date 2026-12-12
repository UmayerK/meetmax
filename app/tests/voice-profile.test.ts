import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  buildProfilePrompt,
  MAX_SAMPLE_CHARS,
  MAX_SAMPLE_TOTAL,
  MAX_SAMPLES,
  normalizeProfile,
  normalizeSpokenLine,
  normalizeVoiceProfile,
  selectSamples,
  VOICE_BLOCK_MAX,
  voiceBlock
} from "../shared/voice"
import { VoiceProfileStore } from "../electron/services/voiceProfile"
import { composeSystemPrompt } from "../electron/services/chat"
import { SettingsStore } from "../electron/services/settings"
import { ANSWER_FORMAT, DEFAULT_PROMPT, type Meeting } from "../shared/types"

/** Long enough to pass the store's "is this a profile or a refusal" floor. */
const PROFILE_TEXT =
  "They speak in short, direct sentences and get to the point in the first few words. Contractions are common and the tone is casual but precise, with few qualifiers."

const dirs: string[] = []
const at = Date.parse("2026-12-01T10:00:00Z")

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-voice-"))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    // Windows can hold a directory briefly after a write; retry the same way the settings tests do.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(d, { recursive: true, force: true })
        break
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (attempt === 4 || (code !== "ENOTEMPTY" && code !== "EPERM" && code !== "EBUSY")) break
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
    }
  }
})

function meeting(over: Partial<Meeting> = {}): Meeting {
  return {
    id: "m1",
    title: "Weekly sync",
    startTime: at,
    endTime: at + 600_000,
    duration: 600_000,
    transcript: [
      { channel: "them", text: "Can you push the billing fix this week?", timestamp: at + 60_000, confidence: 1, speaker: null },
      { channel: "you", text: "Um, I think we should ship the billing fix on Friday.", timestamp: at + 65_000, confidence: 1, speaker: null },
      { channel: "you", text: "Yeah.", timestamp: at + 66_000, confidence: 1, speaker: null }
    ],
    fullTranscriptText: "Them: Can you push the billing fix this week?\nYou: Um, I think we should ship the billing fix on Friday.\nYou: Yeah.",
    language: "en",
    status: "completed",
    createdAt: at,
    updatedAt: at,
    ...over
  } as Meeting
}

function longLine(index: number, length = 180): string {
  const head = `line ${index} `
  return `${head}${"word ".repeat(Math.ceil(length / 5))}`.slice(0, length).trim()
}

describe("spoken lines", () => {
  it("strips STT fillers at both edges and collapses whitespace", () => {
    expect(normalizeSpokenLine("Um, uh, you know, I think we should ship it.")).toBe("I think we should ship it.")
    expect(normalizeSpokenLine("  We   should   ship it ,  you know. ")).toBe("We should ship it")
    expect(normalizeSpokenLine("Um.")).toBe("")
    expect(normalizeSpokenLine("Okay then")).toBe("")
    // A filler inside a sentence is how the person talks; only the edges are noise.
    expect(normalizeSpokenLine("I mean you know it works")).toBe("I mean you know it works")
    // Words that merely start with the same letters are untouched.
    expect(normalizeSpokenLine("Umbrella policy renews in June")).toBe("Umbrella policy renews in June")
  })

  it("drops lines too short to say anything about style, and duplicates", () => {
    const picked = selectSamples(["Yeah", "Okay then", "I think we should ship it", "I think we should ship it", "We should wait."])
    expect(picked).toEqual(["I think we should ship it", "We should wait."])
  })

  it("counts words in languages written without spaces", () => {
    // "I think it works" — five characters, not one word.
    expect(selectSamples(["我觉得可以", "好的"])).toEqual(["我觉得可以"])
  })

  it("caps the number, each line and the whole set", () => {
    const lines = Array.from({ length: 12 }, (_, i) => longLine(i, 500))
    const picked = selectSamples(lines)
    expect(picked.length).toBeLessThanOrEqual(MAX_SAMPLES)
    for (const line of picked) expect(line.length).toBeLessThanOrEqual(MAX_SAMPLE_CHARS)
    expect(picked.join("\n").length).toBeLessThanOrEqual(MAX_SAMPLE_TOTAL)
    // Eight 180-character lines would be 1,440 characters: the set stops when the budget is spent.
    const many = selectSamples(Array.from({ length: 10 }, (_, i) => longLine(i)))
    expect(many.join("\n").length).toBeLessThanOrEqual(MAX_SAMPLE_TOTAL)
  })
})

describe("the prompt block", () => {
  it("is empty for an empty profile, so a feature that is off changes nothing", () => {
    expect(voiceBlock("")).toBe("")
    expect(voiceBlock("   ")).toBe("")
  })

  it("is capped and identical every time it is built from the same profile", () => {
    const profile = "They speak plainly and directly, with contractions. ".repeat(60)
    const first = voiceBlock(profile)
    expect(first.length).toBeLessThanOrEqual(VOICE_BLOCK_MAX)
    expect(voiceBlock(profile)).toBe(first)
    expect(voiceBlock(`  ${profile.replace(/\s+/g, "  ")} `)).toBe(first)
    expect(first).toContain("How the user speaks")
  })

  it("sits in the static head of the system prompt, and changes nothing when empty", () => {
    const block = voiceBlock(PROFILE_TEXT)
    const base = composeSystemPrompt(DEFAULT_PROMPT, { answerLength: "auto" }, "Respond in English.")
    // Off, or never built: the prompt is byte-identical to what it was before the feature.
    expect(composeSystemPrompt(DEFAULT_PROMPT, { answerLength: "auto" }, "Respond in English.", "")).toBe(base)
    const withVoice = composeSystemPrompt(DEFAULT_PROMPT, { answerLength: "auto" }, "Respond in English.", block)
    expect(withVoice).toContain(block)
    // Before the layout rules, well before history and the live transcript.
    expect(withVoice.indexOf(block)).toBeLessThan(withVoice.indexOf(ANSWER_FORMAT))
    // Same bytes on the next question: the cached prefix does not move.
    expect(composeSystemPrompt(DEFAULT_PROMPT, { answerLength: "auto" }, "Respond in English.", voiceBlock(PROFILE_TEXT))).toBe(withVoice)
  })
})

describe("the profile prompt", () => {
  it("carries the lines and asks for style only, with no content and no JSON", () => {
    const samples = ["I think we should ship the billing fix on Friday.", "Honestly, that is the whole point."]
    const prompt = buildProfilePrompt(samples)
    expect(prompt).toContain(samples[0])
    expect(prompt).toContain(samples[1])
    expect(prompt).toContain("Style only")
    expect(prompt.toLowerCase()).toContain("no json")
    expect(prompt).toContain("no job, age, background")
    // Stable: the same samples make the same bytes, so a cached prefix is not broken by a rebuild.
    expect(buildProfilePrompt(samples)).toBe(prompt)
  })

  it("normalizes a model answer and tolerates junk on disk", () => {
    expect(normalizeProfile('  "They speak fast."  ')).toBe("They speak fast.")
    expect(normalizeProfile("```\nThey speak fast.\n```")).toBe("They speak fast.")
    expect(normalizeVoiceProfile(null).profile).toBe("")
    const loaded = normalizeVoiceProfile({
      updatedAt: "soon",
      profile: PROFILE_TEXT,
      samples: ["I think we should ship it", 42, "Yeah"],
      source: "nonsense",
      meetingsUsed: -3
    })
    expect(loaded.profile).toBe(PROFILE_TEXT)
    expect(loaded.samples).toEqual(["I think we should ship it"])
    expect(loaded.source).toBe("meetings")
    expect(loaded.meetingsUsed).toBe(0)
  })
})

describe("voice settings", () => {
  it("are off for a new install and for files saved before the feature existed", () => {
    const file = path.join(tmpDir(), "settings.json")
    expect(new SettingsStore(file).get().voiceMatch).toBe(false)
    expect(new SettingsStore(file).get().voiceSendToAgents).toBe(false)
    fs.writeFileSync(file, JSON.stringify({ deviceId: "existing-device-id", outputLanguage: "ru" }))
    const store = new SettingsStore(file)
    expect(store.get().voiceMatch).toBe(false)
    expect(store.get().voiceSendToAgents).toBe(false)
  })

  it("keeps a saved choice and normalizes malformed values", () => {
    const file = path.join(tmpDir(), "settings.json")
    fs.writeFileSync(file, JSON.stringify({ deviceId: "existing-device-id", voiceMatch: true, voiceSendToAgents: "yes" }))
    const store = new SettingsStore(file)
    expect(store.get().voiceMatch).toBe(true)
    expect(store.get().voiceSendToAgents).toBe(false)
    store.update({ voiceMatch: false, voiceSendToAgents: true })
    const reloaded = new SettingsStore(file)
    expect(reloaded.get().voiceMatch).toBe(false)
    expect(reloaded.get().voiceSendToAgents).toBe(true)
  })
})

describe("VoiceProfileStore", () => {
  function makeStore(opts: { meetings?: Meeting[]; voiceMatch?: boolean; share?: boolean; llm?: { fail?: boolean; reply?: string } } = {}) {
    const dir = tmpDir()
    const file = path.join(dir, "voice-profile.json")
    const meetings = opts.meetings ?? [meeting()]
    const llmState = { fail: opts.llm?.fail === true, reply: opts.llm?.reply ?? PROFILE_TEXT }
    const chats: string[] = []
    const llm = {
      chat: async (messages: { content: string }[]) => {
        chats.push(messages[messages.length - 1]?.content ?? "")
        if (llmState.fail) throw new Error("provider down")
        return { text: llmState.reply }
      }
    }
    const state = { voiceMatch: opts.voiceMatch === true, voiceSendToAgents: opts.share === true }
    const settings = {
      get: () => ({ ...state, answerLength: "auto" as const }),
      update: (patch: Partial<typeof state>) => {
        Object.assign(state, patch)
      }
    }
    const store = new VoiceProfileStore({
      llm: llm as never,
      meetings: { list: () => meetings.map((m) => ({ ...m })), get: (id: string) => meetings.find((m) => m.id === id) ?? null } as never,
      settings: settings as never,
      file
    })
    return { store, chats, llmState, state, file }
  }

  it("learns from the microphone channel only, writes the file and announces the change", async () => {
    const local = meeting({
      id: "m2",
      title: "Private call",
      startTime: at + 86_400_000,
      localOnly: true,
      transcript: [
        { channel: "you", text: "This local only secret phrase must never be read.", timestamp: at, confidence: 1, speaker: null }
      ]
    })
    const { store, chats, file } = makeStore({ meetings: [meeting(), local] })
    const seen: unknown[] = []
    store.on("changed", (view) => seen.push(view))
    const built = await store.rebuildFromMeetings()
    expect(built?.profile).toBe(PROFILE_TEXT)
    expect(built?.source).toBe("meetings")
    expect(built?.meetingsUsed).toBe(1)
    expect(chats).toHaveLength(1)
    expect(chats[0]).toContain("ship the billing fix")
    // The other side's words and the local-only meeting are never sent.
    expect(chats[0]).not.toContain("Can you push the billing fix")
    expect(chats[0]).not.toContain("local only secret phrase")
    expect(JSON.parse(fs.readFileSync(file, "utf8")).profile).toBe(PROFILE_TEXT)
    expect(seen.length).toBeGreaterThan(0)
    // Reading the block for an answer never calls the model again.
    const before = chats.length
    expect(store.block()).toBe("")
    store.setEnabled(true)
    expect(store.block().length).toBeGreaterThan(0)
    expect(store.block().length).toBeLessThanOrEqual(VOICE_BLOCK_MAX)
    expect(chats.length).toBe(before)
  })

  it("returns an empty block while the feature is off, whatever the profile says", async () => {
    const { store } = makeStore({ voiceMatch: false })
    await store.rebuildFromMeetings()
    expect(store.get().profile).toBe(PROFILE_TEXT)
    expect(store.block()).toBe("")
    expect(store.view().blockChars).toBe(0)
    store.setEnabled(true)
    expect(store.block()).not.toBe("")
    expect(store.view().blockChars).toBeGreaterThan(0)
  })

  it("keeps the previous profile when the model fails or answers too little", async () => {
    const { store, llmState, file } = makeStore()
    await store.rebuildFromMeetings()
    const good = store.get()
    expect(good.profile).toBe(PROFILE_TEXT)

    llmState.fail = true
    expect(await store.rebuildFromMeetings()).toBeNull()
    expect(store.get().profile).toBe(good.profile)
    expect(JSON.parse(fs.readFileSync(file, "utf8")).profile).toBe(good.profile)

    llmState.fail = false
    llmState.reply = "I can't help with that."
    expect(await store.rebuildFromMeetings()).toBeNull()
    expect(store.get().profile).toBe(good.profile)
  })

  it("forgets everything on remove, file included", async () => {
    const { store, file } = makeStore()
    await store.rebuildFromMeetings()
    expect(fs.existsSync(file)).toBe(true)
    const view = store.remove()
    expect(view.profile.profile).toBe("")
    expect(view.profile.samples).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
    expect(store.block()).toBe("")
  })

  it("takes the user's own description, and edits without losing the samples", async () => {
    const { store, chats } = makeStore()
    await store.rebuildFromMeetings()
    const samples = store.get().samples
    expect(samples.length).toBeGreaterThan(0)

    const typed = "Short sentences, dry humour, no filler, and always a concrete next step."
    const manual = await store.setManual({ text: typed })
    expect(manual?.profile.profile).toBe(typed)
    expect(manual?.profile.source).toBe("manual")
    expect(chats).toHaveLength(1)

    const edited = "Very short sentences. Dry humour, no filler, always a concrete next step."
    const updated = store.updateText(edited)
    expect(updated?.profile.profile).toBe(edited)
    expect(updated?.profile.samples).toEqual(samples)
    expect(store.updateText("too short")).toBeNull()

    // One line instead of a description: a single model pass describes it.
    const fromSample = await store.setManual({ sample: "Look, we can ship it Friday if nobody breaks main again." })
    expect(fromSample?.profile.profile).toBe(PROFILE_TEXT)
    expect(chats).toHaveLength(2)

    // The refresh after a meeting never replaces a profile the user wrote; the explicit rebuild does.
    expect(await store.refreshAfterMeeting()).toBeNull()
    expect(chats).toHaveLength(2)
    expect(store.get().source).toBe("manual")
    const rebuilt = await store.rebuildFromMeetings()
    expect(rebuilt?.source).toBe("meetings")
    expect(chats).toHaveLength(3)
    // Learned from meetings again: the automatic refresh may update it.
    expect(await store.refreshAfterMeeting()).not.toBeNull()
  })

  it("has nothing to build when no meeting has the user's own lines", async () => {
    const themOnly = meeting({
      id: "m3",
      transcript: [{ channel: "them", text: "This is only the other side talking.", timestamp: at, confidence: 1, speaker: null }],
      fullTranscriptText: "Them: This is only the other side talking."
    })
    const { store, chats } = makeStore({ meetings: [themOnly] })
    expect(await store.rebuildFromMeetings()).toBeNull()
    expect(chats).toHaveLength(0)
  })

  it("falls back to the plain transcript for meetings saved before channels existed", async () => {
    const legacy = meeting({
      id: "m4",
      transcript: [],
      fullTranscriptText: "Them: Can you push it?\nYou: I reckon we ship the billing fix on Friday.\nYou: Yeah, that works for me."
    })
    const { store, chats } = makeStore({ meetings: [legacy] })
    const built = await store.rebuildFromMeetings()
    expect(built).not.toBeNull()
    expect(chats[0]).toContain("I reckon we ship the billing fix")
    expect(chats[0]).not.toContain("Can you push it")
  })

  it("keeps the profile away from agents unless the user shares it", async () => {
    const { store } = makeStore({ voiceMatch: true })
    await store.rebuildFromMeetings()
    store.setEnabled(true)
    expect(store.agentText()).toBe("")
    const { store: shared } = makeStore({ voiceMatch: true, share: true })
    await shared.rebuildFromMeetings()
    shared.setEnabled(true)
    expect(shared.agentText()).not.toBe("")
    // Turning voice matching off takes the profile away from agents too, even with sharing left on.
    shared.setEnabled(false)
    expect(shared.agentText()).toBe("")
  })
})
