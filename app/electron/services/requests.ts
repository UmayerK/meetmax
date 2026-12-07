import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { getLanguage, type Meeting } from "../../shared/types"
import {
  applyExtraction,
  ledgerView,
  normalizeLedger,
  removeRequest,
  setUserStatus,
  type ExtractedMeetingRequests,
  type LedgerChange,
  type LedgerView,
  type RequestEntry,
  type RequestsLedger,
  type RequestUserStatus
} from "../../shared/requests"
import type { Llm } from "./llm"
import type { MeetingStore } from "./meetings"
import type { SettingsStore } from "./settings"

interface Deps {
  llm: Llm
  meetings: MeetingStore
  settings: SettingsStore
  /** The ledger file, beside the meetings store in the app's data folder. */
  file: string
}

/**
 * The running tally of what the other side asked the user to do, kept across meetings.
 * After each report finishes, one more model pass reads the transcript against the open
 * requests and folds new asks, repeat asks and finished work into the ledger. Meetings kept
 * on this computer never take this pass (same rule as reports). Events: "changed" (LedgerView).
 */
export class RequestTracker extends EventEmitter {
  private ledger: RequestsLedger | null = null
  private readonly file: string
  /** Meetings whose extraction is running or done, so a retry never double-counts. */
  private readonly done = new Set<string>()

  constructor(private readonly deps: Deps) {
    super()
    this.file = deps.file
  }

  view(): LedgerView {
    return ledgerView(this.all(), this.deps.meetings.list())
  }

  /** Called after a meeting's report settles; safe to call for any meeting, it filters itself. */
  async extractForMeeting(meetingId: string): Promise<LedgerChange[] | null> {
    const meeting = this.deps.meetings.get(meetingId)
    if (!meeting || meeting.localOnly) return null
    if (!this.deps.settings.get().requestTracking) return null
    if (!meeting.fullTranscriptText.trim()) return null
    if (this.done.has(meetingId)) return null
    this.done.add(meetingId)
    try {
      const extracted = await this.extract(meeting)
      if (!extracted) {
        this.done.delete(meetingId)
        return null
      }
      const { ledger, changes } = applyExtraction(
        this.all(),
        { id: meeting.id, title: meeting.title, startedAt: meeting.startTime },
        extracted,
        () => `req_${randomUUID().replace(/-/g, "").slice(0, 12)}`
      )
      if (changes.length > 0) {
        this.save(ledger)
      }
      return changes
    } catch (err) {
      this.done.delete(meetingId)
      console.error("[requests] extraction failed:", err)
      return null
    }
  }

  /** Meetings saved before the ledger existed (or while tracking was off) catch up on startup. */
  async resumeUnfinished(): Promise<void> {
    if (!this.deps.settings.get().requestTracking) return
    const known = new Set(this.all().items.flatMap((i) => i.meetingIds))
    const pending = this.deps.meetings
      .list()
      .filter((m) => m.status === "completed" && !m.localOnly && !known.has(m.id))
      // Oldest first so the history reads in order; cap the catch-up so a huge archive never storms the provider.
      .sort((a, b) => a.startTime - b.startTime)
      .slice(-20)
    for (const m of pending) await this.extractForMeeting(m.id)
  }

  setStatus(id: string, status: RequestUserStatus): LedgerView | null {
    const next = setUserStatus(this.all(), id, status)
    if (!next) return null
    this.save(next)
    return this.view()
  }

  remove(id: string): LedgerView | null {
    const next = removeRequest(this.all(), id)
    if (!next) return null
    this.save(next)
    return this.view()
  }

  /** The ledger as plain text for agents and memory pushes. */
  text(): string {
    return formatLedger(this.view())
  }

  private async extract(meeting: Meeting): Promise<ExtractedMeetingRequests | null> {
    const language = this.deps.settings.get().outputLanguage
    const open = this.all().items.filter((i) => i.status === "open")
    const { text } = await this.deps.llm.chat(
      [
        {
          role: "system",
          content:
            "You track what one person in a meeting asks the other to do. You reply with JSON only, no prose, no code fences. " +
            getLanguage(language).instruction
        },
        { role: "user", content: buildRequestsPrompt(meeting, open) }
      ],
      undefined,
      "requests"
    )
    return parseRequests(text)
  }

  private all(): RequestsLedger {
    if (this.ledger) return this.ledger
    try {
      this.ledger = fs.existsSync(this.file) ? normalizeLedger(JSON.parse(fs.readFileSync(this.file, "utf8"))) : normalizeLedger(null)
    } catch (err) {
      console.error("[requests] failed to read ledger:", err)
      this.ledger = normalizeLedger(null)
    }
    return this.ledger
  }

  private save(ledger: RequestsLedger): void {
    this.ledger = ledger
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2))
      fs.renameSync(tmp, this.file)
    } catch (err) {
      console.error("[requests] failed to write ledger:", err)
    }
    this.emit("changed", this.view())
  }
}

/** Transcript lines carry elapsed time so the model can cite when something was asked. */
export function timedTranscript(meeting: Meeting): string {
  const clock = (ms: number): string => {
    const total = Math.max(0, Math.floor((ms - meeting.startTime) / 1000))
    const m = Math.floor(total / 60)
    const s = total % 60
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
  }
  if (meeting.transcript.length > 0) {
    return meeting.transcript.map((s) => `[${clock(s.timestamp)}] ${s.text}`).join("\n")
  }
  return meeting.fullTranscriptText
}

export function buildRequestsPrompt(meeting: Meeting, open: RequestEntry[]): string {
  const openBlock = open.length
    ? open.map((i) => `- id ${i.id}: ${i.text}${i.due ? ` (due: ${i.due})` : ""} [first asked ${new Date(i.firstAt).toISOString().slice(0, 10)}]`).join("\n")
    : "(none yet)"
  return `This is a meeting transcript with elapsed timestamps. "Them" (or Speaker lines other than "You") is the other person — the user's manager, client or counterpart. "You" is the user.

TRANSCRIPT:
"""
${timedTranscript(meeting)}
"""

REQUESTS ALREADY ON THE USER'S LIST (open):
${openBlock}

Extract what the OTHER person asks the USER to do: tasks, fixes, pushes, follow-ups, things to check or send. Include asks the user accepts or agrees to. Exclude the user's own promises unless the other person asked for them, and exclude general discussion.

Reply with ONLY a JSON object, exactly this shape:
{
  "requests": [
    { "text": "short imperative request", "quote": "the exact words they said", "timestamp": "mm:ss from the transcript", "due": "deadline as said, or null" }
  ],
  "resolved": ["id from the open list, or the request text, for items this meeting shows are finished or cancelled"]
}

Rules:
- "text" is a short imperative phrase in the output language, e.g. "Push the billing fix".
- A request already on the open list must reuse its wording so it is recognized as the same item; put changed deadlines in "due".
- "resolved" only lists open items the transcript clearly shows are done ("that fix is in, thanks") or dropped ("forget about the migration doc"). When unsure, leave it out.
- No requests found: {"requests": [], "resolved": []}.`
}

/** Tolerates code fences and stray prose around the JSON; returns null when nothing usable came back. */
export function parseRequests(text: string): ExtractedMeetingRequests | null {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim()
  const start = cleaned.indexOf("{")
  const end = cleaned.lastIndexOf("}")
  if (start < 0 || end <= start) return null
  let data: unknown
  try {
    data = JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return null
  }
  if (!data || typeof data !== "object") return null
  const raw = data as { requests?: unknown; resolved?: unknown }
  const requests = Array.isArray(raw.requests)
    ? raw.requests
        .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object" && typeof (r as Record<string, unknown>).text === "string")
        .map((r) => ({
          text: String(r.text),
          quote: typeof r.quote === "string" ? r.quote : "",
          timestamp: typeof r.timestamp === "string" ? r.timestamp : null,
          due: typeof r.due === "string" ? r.due : null
        }))
        .slice(0, 30)
    : []
  const resolved = Array.isArray(raw.resolved) ? raw.resolved.filter((r): r is string => typeof r === "string").slice(0, 30) : []
  return { requests, resolved }
}

/** Plain-text ledger for agents: open work first, then the per-meeting trail, newest meeting first. */
export function formatLedger(view: LedgerView): string {
  const lines: string[] = []
  const item = (i: RequestEntry): string => {
    const asked = new Date(i.firstAt).toISOString().slice(0, 10)
    const times = i.meetingIds.length
    const due = i.due ? ` — due: ${i.due}` : ""
    const repeat = times > 1 ? ` (asked in ${times} meetings, first ${asked})` : ` (asked ${asked})`
    return `- [${i.id}] ${i.text}${due}${repeat}`
  }
  lines.push(`Open requests (${view.open.length}):`)
  if (view.open.length === 0) lines.push("(none)")
  for (const i of view.open) lines.push(item(i))
  if (view.done.length > 0) {
    lines.push("", `Finished (${view.done.length}):`)
    for (const i of view.done.slice(0, 15)) lines.push(item(i))
  }
  if (view.meetings.length > 0) {
    lines.push("", "By meeting (newest first):")
    for (const m of view.meetings.slice(0, 10)) {
      const date = new Date(m.at).toISOString().slice(0, 10)
      lines.push(`- ${date} — ${m.title || "(untitled)"}`)
      for (const i of m.items) {
        const change = i.firstMeetingId === m.meetingId ? "new" : "asked again"
        lines.push(`    ${change}: ${i.text}${i.due ? ` (due: ${i.due})` : ""}`)
      }
      for (const i of m.resolved) lines.push(`    finished: ${i.text}`)
    }
  }
  return lines.join("\n")
}
