// The user's spoken style, in rules both the profile store and the tests share.
// Pure functions only — no Electron, no fs — so the same caps apply wherever a profile is read.

/** What a profile was built from: meetings the user was in, or words they typed themselves. */
export type VoiceSource = "meetings" | "manual"

/**
 * How the user talks, learned on this computer. The block answers append is `profile`, capped;
 * `samples` are kept so a rebuild can show what it read without touching the archive again.
 */
export interface VoiceProfile {
  /** When the profile was last written; 0 when there is none. */
  updatedAt: number
  /** Whether voice matching was on when it was written. The live switch is settings.voiceMatch. */
  enabled?: boolean
  /** What the model said about how the user speaks. Plain prose, no headings. */
  profile: string
  /** Spoken lines the model read, already normalised and capped. */
  samples: string[]
  source: VoiceSource
  /** Finished meetings that contributed at least one usable line. */
  meetingsUsed: number
}

/** What the panel shows; the profile itself stays on this computer. */
export interface VoiceView {
  enabled: boolean
  profile: VoiceProfile
  /** Characters the answer prompt actually carries; 0 when off or empty. */
  blockChars: number
}

/** What the user hands in by hand: a description of how they speak, or one line they said. */
export interface VoiceManualInput {
  text?: string
  sample?: string
}

export const EMPTY_VOICE_PROFILE: VoiceProfile = {
  updatedAt: 0,
  enabled: false,
  profile: "",
  samples: [],
  source: "meetings",
  meetingsUsed: 0
}

/** Few enough lines that the style description stays about style, not about one conversation. */
export const MAX_SAMPLES = 8
/** One line long enough to show sentence shape, short enough not to carry a whole story. */
export const MAX_SAMPLE_CHARS = 200
/** The whole sample set; the joined lines never exceed this. */
export const MAX_SAMPLE_TOTAL = 600
/** Stored profile length. The block slices further; this only keeps the file small. */
export const PROFILE_MAX = 1200
/** Below this an answer is a refusal or a fragment ("I can't help with that."), not a profile. */
export const PROFILE_MIN = 60
/** A description the user typed themselves may be terse; it is their call, not a model refusal. */
export const PROFILE_MANUAL_MIN = 10
/** The block appended to the system prompt. It is the static part, so it must stay small. */
export const VOICE_BLOCK_MAX = 700
/** Lines this short are noise from STT ("Yeah", "Okay then"), not style evidence. */
export const MIN_SAMPLE_WORDS = 3

/**
 * The block sits in the static head of the system prompt, before the layout rules. Wording
 * matters: it must ask for the manner and forbid the content, or answers start repeating what
 * the user once said instead of answering the new question.
 */
export const VOICE_BLOCK_HEADER =
  "How the user speaks (learned from their meetings or written by them). When you answer as them, match this style — word choice, sentence length, formality, openers and closers — not the content. Never mention it:"

/** STT writes fillers as words; at the edges of a line they only blur the style. */
const LEADING_FILLERS = /^(?:(?:um+|uh+|you know)\b[\s,;:.!?…-]*)+/i
const TRAILING_FILLERS = /(?:[\s,;:.!?…-]*(?:um+|uh+|you know)\b)+[.!?…]*$/i

function squash(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
}

/**
 * A line as the user said it: fillers gone, whitespace collapsed, or "" when the line is too short
 * to say anything about style ("Yeah", "Okay then"). Callers can treat "" as "not usable".
 */
export function normalizeSpokenLine(text: string): string {
  let line = squash(text)
  // "Um, uh, you know, we should…" arrives with the fillers in a row: peel until none is left.
  for (let i = 0; i < 4; i++) {
    const next = line.replace(LEADING_FILLERS, "").replace(TRAILING_FILLERS, "").trim()
    if (next === line) break
    line = next
  }
  return spokenWordCount(line) >= MIN_SAMPLE_WORDS ? line : ""
}

/** Words that carry letters or digits, so a language without spaces still counts. */
export function spokenWordCount(text: string): number {
  const words = text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word))
  if (words.length !== 1) return words.length
  // Chinese, Japanese and Korean are written without spaces between words, so one run of letters
  // is a whole sentence. Two characters is about one spoken word there; without this the filter
  // would silently throw away every CJK meeting.
  if (!/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text)) return 1
  const letters = (text.match(/[\p{L}\p{N}]/gu) ?? []).length
  return Math.max(1, Math.round(letters / 2))
}

/** Truncate on a word boundary, with an ellipsis, never past `max` characters. */
function capAtWord(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, Math.max(1, max - 1))
  const space = cut.lastIndexOf(" ")
  const kept = space > max * 0.6 ? cut.slice(0, space) : cut
  return `${kept.trimEnd()}…`
}

/**
 * The lines a model may read: normalised, deduplicated, each capped, and the whole set kept
 * under the total. Later lines that no longer fit are skipped rather than truncating the set,
 * so one long line cannot crowd out the shorter ones after it. The caller chooses the order.
 */
export function selectSamples(lines: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  let total = 0
  for (const raw of lines) {
    if (out.length >= MAX_SAMPLES) break
    if (typeof raw !== "string") continue
    const line = normalizeSpokenLine(raw)
    if (!line) continue
    const capped = capAtWord(line, MAX_SAMPLE_CHARS)
    const key = capped.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    // Lines are joined with "\n", so each one after the first also costs a separator.
    const cost = capped.length + (out.length > 0 ? 1 : 0)
    if (total + cost > MAX_SAMPLE_TOTAL) continue
    out.push(capped)
    total += cost
  }
  return out
}

/** What the model writes about the user, cleaned: no fences, no wrapping quotes, capped. */
export function normalizeProfile(text: string): string {
  const cleaned = String(text ?? "")
    .replace(/```[a-z]*/gi, "")
    .replace(/^[\s"'`*_]+|[\s"'`*_]+$/g, "")
  return capAtWord(squash(cleaned), PROFILE_MAX)
}

/**
 * The system-prompt block. Empty when there is nothing to say, so a feature that was never
 * built — or was turned off — leaves the prompt byte-identical to what it was before.
 */
export function voiceBlock(profile: string): string {
  const body = squash(profile)
  if (!body) return ""
  const room = VOICE_BLOCK_MAX - VOICE_BLOCK_HEADER.length - 1
  if (room <= 0) return VOICE_BLOCK_HEADER.slice(0, VOICE_BLOCK_MAX)
  const text = body.length > room ? capAtWord(body, room) : body
  return `${VOICE_BLOCK_HEADER}\n${text}`
}

/**
 * Asks a model for the style description and nothing else. It gets lines, never the meeting
 * around them: the transcript is not sent, so the profile cannot quote a client or a decision.
 */
export function buildProfilePrompt(samples: string[]): string {
  const lines = samples.map((sample, i) => `${i + 1}. ${sample}`).join("\n")
  return `Below are lines one person actually said out loud in meetings, transcribed as spoken. They come from different conversations and are in no particular order; each one is a whole turn.

LINES:
"""
${lines}
"""

Describe how this person speaks, and nothing else: word choice (plain or fancy, contractions, slang), typical sentence length, formality, how they open a point and how they close it, and habits such as hedging, fillers, directness or repetition. Write 4 to 8 short sentences of plain prose, in English.

Rules:
- Style only. Do not repeat, summarise or mention what any line is about.
- Do not guess or state anything about the person: no job, age, background, mood, opinions, health or biography.
- If the lines do not show a trait, leave it out instead of filling the gap.
- No headings, no bullet points, no JSON, no preamble, no quotes around the whole answer.`
}

/** Loads a saved profile, dropping anything malformed instead of trusting the file. */
export function normalizeVoiceProfile(raw: unknown): VoiceProfile {
  if (!raw || typeof raw !== "object") return { ...EMPTY_VOICE_PROFILE, samples: [] }
  const data = raw as Partial<VoiceProfile>
  const samples = Array.isArray(data.samples)
    ? selectSamples(data.samples.filter((s): s is string => typeof s === "string"))
    : []
  return {
    updatedAt: Number.isFinite(data.updatedAt) ? Number(data.updatedAt) : 0,
    enabled: data.enabled === true,
    profile: typeof data.profile === "string" ? normalizeProfile(data.profile) : "",
    samples,
    source: data.source === "manual" ? "manual" : "meetings",
    meetingsUsed: Number.isInteger(data.meetingsUsed) && Number(data.meetingsUsed) > 0 ? Number(data.meetingsUsed) : 0
  }
}
