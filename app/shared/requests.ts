// The requests ledger: what the other side of a meeting asked the user to do, kept across meetings.
// Pure functions only — no Electron, no fs — so the renderer, the bridge and tests share the same rules.

/** What the user did with a request by hand; null means whatever the ledger last decided. */
export type RequestUserStatus = "open" | "done" | "dropped"

export interface RequestEntry {
  id: string
  /** The request itself, short and imperative ("Push the billing fix"). */
  text: string
  /** The exact words from the transcript this came from. */
  quote: string
  /** When it was said in the meeting, "mm:ss" or "hh:mm:ss"; null when unknown. */
  timestamp: string | null
  /** "by Friday" style deadline as said, null when none was given. */
  due: string | null
  status: "open" | "done" | "dropped"
  /** The meeting it was first asked in. */
  firstMeetingId: string
  firstAt: number
  /** The most recent meeting that mentioned it. */
  lastMeetingId: string
  lastAt: number
  /** Every meeting that mentioned it, oldest first. */
  meetingIds: string[]
  /** Set when the user marked it done/dropped by hand; extraction never overrides it. */
  userStatus: RequestUserStatus | null
  /** Newest first: what changed and when ("Asked again in Weekly sync", "Deadline moved to Monday"). */
  history: { meetingId: string; at: number; note: string }[]
}

export interface RequestsLedger {
  version: 1
  updatedAt: number
  items: RequestEntry[]
}

/** One extracted request before it is matched against the ledger. */
export interface ExtractedRequest {
  text: string
  quote?: string
  timestamp?: string | null
  due?: string | null
}

/** What the extractor returns for one finished meeting. */
export interface ExtractedMeetingRequests {
  requests: ExtractedRequest[]
  /** Requests from the ledger the meeting showed are finished ("that fix is in, thanks"). */
  resolved: string[]
}

export interface LedgerMeeting {
  id: string
  title: string
  startedAt: number
}

export type LedgerChangeKind = "new" | "again" | "resolved" | "reopened"

export interface LedgerChange {
  kind: LedgerChangeKind
  request: RequestEntry
}

/** One meeting's slice of the ledger, newest meeting first when listed. */
export interface MeetingRequests {
  meetingId: string
  title: string
  at: number
  /** Requests mentioned in this meeting (new or asked again). */
  items: RequestEntry[]
  /** Requests this meeting marked finished. */
  resolved: RequestEntry[]
}

export interface LedgerView {
  updatedAt: number
  open: RequestEntry[]
  done: RequestEntry[]
  dropped: RequestEntry[]
  meetings: MeetingRequests[]
}

export const EMPTY_LEDGER: RequestsLedger = { version: 1, updatedAt: 0, items: [] }

const STOP = new Set([
  "the", "a", "an", "to", "of", "and", "or", "for", "in", "on", "at", "by", "with", "this", "that",
  "it", "is", "be", "as", "we", "you", "i", "me", "my", "our", "your", "can", "could", "would",
  "should", "will", "please", "just", "need", "needs", "want", "wants", "make", "sure", "get",
  "let", "lets", "us", "so", "do", "does", "have", "has", "about", "from", "up", "out"
])

/** Words that carry meaning, lowercase, punctuation dropped. */
export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]/gu, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^['-]+|['-]+$/g, ""))
    .filter((w) => w.length > 1 && !STOP.has(w))
}

function normalize(text: string): string {
  return tokens(text).join(" ")
}

/** Token overlap over the smaller set: short requests match their longer restatements. */
export function similarity(a: string, b: string): number {
  const ta = new Set(tokens(a))
  const tb = new Set(tokens(b))
  if (ta.size === 0 || tb.size === 0) return 0
  let shared = 0
  for (const t of ta) if (tb.has(t)) shared++
  return shared / Math.min(ta.size, tb.size)
}

const MATCH_THRESHOLD = 0.6

/** The ledger entry an extracted request refers to, or null when it is new. Exact normalized text wins. */
export function matchRequest(ledger: RequestsLedger, text: string): RequestEntry | null {
  const target = normalize(text)
  if (!target) return null
  let best: RequestEntry | null = null
  let bestScore = MATCH_THRESHOLD
  for (const item of ledger.items) {
    if (normalize(item.text) === target) return item
    const score = similarity(item.text, text)
    if (score > bestScore) {
      bestScore = score
      best = item
    }
  }
  return best
}

const cap = (text: string, max: number): string => {
  const squashed = text.replace(/\s+/g, " ").trim()
  return squashed.length > max ? `${squashed.slice(0, max - 1).trimEnd()}…` : squashed
}

function cleanText(value: unknown, max: number): string {
  return typeof value === "string" ? cap(value, max) : ""
}

function cleanTimestamp(value: unknown): string | null {
  return typeof value === "string" && /^\d{1,2}:\d{2}(:\d{2})?$/.test(value.trim()) ? value.trim() : null
}

/**
 * Folds one meeting's extracted requests into the ledger and returns what changed.
 * Ids come from `newId` (injectable for tests). The ledger is copied, never mutated.
 */
export function applyExtraction(
  ledger: RequestsLedger,
  meeting: LedgerMeeting,
  extracted: ExtractedMeetingRequests,
  newId: () => string
): { ledger: RequestsLedger; changes: LedgerChange[] } {
  const items = ledger.items.map((i) => ({ ...i, meetingIds: [...i.meetingIds], history: [...i.history] }))
  const byId = new Map(items.map((i) => [i.id, i]))
  const find = (text: string): RequestEntry | null => {
    const target = normalize(text)
    if (!target) return null
    let best: RequestEntry | null = null
    let bestScore = MATCH_THRESHOLD
    for (const item of items) {
      if (normalize(item.text) === target) return item
      const score = similarity(item.text, text)
      if (score > bestScore) {
        bestScore = score
        best = item
      }
    }
    return best
  }
  const changes: LedgerChange[] = []
  const touch = (item: RequestEntry, note: string) => {
    item.lastMeetingId = meeting.id
    item.lastAt = meeting.startedAt
    if (!item.meetingIds.includes(meeting.id)) item.meetingIds.push(meeting.id)
    item.history.unshift({ meetingId: meeting.id, at: meeting.startedAt, note })
    item.history = item.history.slice(0, 20)
  }

  for (const raw of extracted.requests ?? []) {
    const text = cleanText(raw?.text, 200)
    if (!text) continue
    const due = cleanText(raw?.due, 80) || null
    const existing = find(text)
    if (!existing) {
      const item: RequestEntry = {
        id: newId(),
        text,
        quote: cleanText(raw?.quote, 300),
        timestamp: cleanTimestamp(raw?.timestamp),
        due,
        status: "open",
        firstMeetingId: meeting.id,
        firstAt: meeting.startedAt,
        lastMeetingId: meeting.id,
        lastAt: meeting.startedAt,
        meetingIds: [meeting.id],
        userStatus: null,
        history: [{ meetingId: meeting.id, at: meeting.startedAt, note: "Asked" }]
      }
      items.push(item)
      changes.push({ kind: "new", request: item })
      continue
    }
    if (existing.userStatus === "done" || existing.userStatus === "dropped") {
      // The user closed it by hand; being mentioned again does not reopen it.
      touch(existing, `Mentioned again in ${meeting.title}`)
      changes.push({ kind: "again", request: existing })
      continue
    }
    if (existing.status === "done") {
      existing.status = "open"
      touch(existing, `Asked again in ${meeting.title}`)
      changes.push({ kind: "reopened", request: existing })
    } else {
      touch(existing, `Asked again in ${meeting.title}`)
      changes.push({ kind: "again", request: existing })
    }
    if (due && due !== existing.due) {
      const note = existing.due ? `Deadline changed: ${existing.due} → ${due}` : `Deadline set: ${due}`
      existing.due = due
      existing.history.unshift({ meetingId: meeting.id, at: meeting.startedAt, note })
    }
    if (raw?.quote && !existing.quote) existing.quote = cleanText(raw.quote, 300)
  }

  for (const ref of extracted.resolved ?? []) {
    const text = cleanText(ref, 200)
    if (!text) continue
    const existing = find(text) ?? byId.get(text) ?? null
    if (!existing || existing.status !== "open" || existing.userStatus) continue
    existing.status = "done"
    touch(existing, `Shown finished in ${meeting.title}`)
    changes.push({ kind: "resolved", request: existing })
  }

  return { ledger: { version: 1, updatedAt: Date.now(), items }, changes }
}

/** Marks a request done/dropped/open by hand. Returns the updated ledger, or null for an unknown id. */
export function setUserStatus(ledger: RequestsLedger, id: string, status: RequestUserStatus): RequestsLedger | null {
  const item = ledger.items.find((i) => i.id === id)
  if (!item) return null
  const items = ledger.items.map((i) =>
    i.id === id
      ? { ...i, userStatus: status === "open" ? null : status, status: status === "open" ? ("open" as const) : status }
      : i
  )
  return { version: 1, updatedAt: Date.now(), items }
}

/** Removes a request entirely (the user says it was never a real request). */
export function removeRequest(ledger: RequestsLedger, id: string): RequestsLedger | null {
  if (!ledger.items.some((i) => i.id === id)) return null
  return { version: 1, updatedAt: Date.now(), items: ledger.items.filter((i) => i.id !== id) }
}

/** Everything the panel and agents read: open work first, then each meeting's slice, newest meeting first. */
export function ledgerView(ledger: RequestsLedger, meetings: { id: string; title: string; startTime: number }[]): LedgerView {
  const byId = new Map(ledger.items.map((i) => [i.id, i]))
  const slices: MeetingRequests[] = []
  for (const m of meetings) {
    const items = ledger.items.filter((i) => i.meetingIds.includes(m.id))
    if (items.length === 0) continue
    const resolved = ledger.items.filter((i) =>
      i.history.some((h) => h.meetingId === m.id && h.note.startsWith("Shown finished"))
    )
    slices.push({ meetingId: m.id, title: m.title, at: m.startTime, items, resolved })
  }
  slices.sort((a, b) => b.at - a.at)
  const byRecency = (a: RequestEntry, b: RequestEntry) => b.lastAt - a.lastAt
  void byId
  return {
    updatedAt: ledger.updatedAt,
    open: ledger.items.filter((i) => i.status === "open").sort(byRecency),
    done: ledger.items.filter((i) => i.status === "done").sort(byRecency),
    dropped: ledger.items.filter((i) => i.status === "dropped").sort(byRecency),
    meetings: slices
  }
}

/** Loads a persisted ledger, dropping anything malformed instead of trusting the file. */
export function normalizeLedger(raw: unknown): RequestsLedger {
  if (!raw || typeof raw !== "object") return { ...EMPTY_LEDGER, items: [] }
  const data = raw as Partial<RequestsLedger>
  if (!Array.isArray(data.items)) return { ...EMPTY_LEDGER, items: [] }
  const items: RequestEntry[] = []
  for (const i of data.items) {
    if (!i || typeof i !== "object" || typeof i.id !== "string" || !i.id || typeof i.text !== "string" || !i.text.trim()) continue
    const status = i.status === "done" || i.status === "dropped" ? i.status : "open"
    const userStatus = i.userStatus === "done" || i.userStatus === "dropped" ? i.userStatus : null
    items.push({
      id: i.id,
      text: cap(i.text, 200),
      quote: typeof i.quote === "string" ? cap(i.quote, 300) : "",
      timestamp: cleanTimestamp(i.timestamp),
      due: typeof i.due === "string" && i.due ? cap(i.due, 80) : null,
      status,
      firstMeetingId: typeof i.firstMeetingId === "string" ? i.firstMeetingId : "",
      firstAt: Number.isFinite(i.firstAt) ? Number(i.firstAt) : 0,
      lastMeetingId: typeof i.lastMeetingId === "string" ? i.lastMeetingId : "",
      lastAt: Number.isFinite(i.lastAt) ? Number(i.lastAt) : 0,
      meetingIds: Array.isArray(i.meetingIds) ? i.meetingIds.filter((m): m is string => typeof m === "string") : [],
      userStatus,
      history: Array.isArray(i.history)
        ? i.history
            .filter((h) => h && typeof h.note === "string" && typeof h.meetingId === "string")
            .slice(0, 20)
            .map((h) => ({ meetingId: h.meetingId, at: Number.isFinite(h.at) ? Number(h.at) : 0, note: cap(h.note, 200) }))
        : []
    })
  }
  return { version: 1, updatedAt: Number.isFinite(data.updatedAt) ? Number(data.updatedAt) : 0, items }
}
