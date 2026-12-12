import type { LedgerView, RequestEntry } from "./requests"

/**
 * Project memory: what one project has asked of the user, what was decided, what moved forward,
 * and the topics that keep coming back. It is written once per meeting from a compact digest and
 * read on every answer, so both sides are budgeted: the digest is small, and the context built
 * for a model is capped in characters rather than growing with the number of meetings.
 */

/** The rolling state line. Kept short on purpose: it is prepended to every answer. */
export const BRIEF_MAX = 1200
/** How much project context a live answer may carry, in characters (~700 tokens). */
export const CONTEXT_BUDGET = 2600

export type AskStatus = "open" | "done" | "dropped"

export interface ProjectAsk {
  id: string
  /** Short imperative phrasing, as the model wrote it. */
  text: string
  status: AskStatus
  due?: string | null
  quote?: string
  timestamp?: string | null
  firstAt: number
  lastAt: number
  firstMeetingId: string
  meetingIds: string[]
  closedAt?: number
}

/**
 * A decision stays on record after a later meeting overturns it ("we're NOT shipping Tuesday"),
 * so a view can show it struck through; only `live` ones reach an answer or the state line.
 */
export type DecisionStatus = "live" | "superseded"

export interface ProjectDecision {
  id: string
  text: string
  at: number
  meetingId: string
  status: DecisionStatus
  /** The decision that replaced this one. */
  supersededBy?: string
  /** When it was overturned (the reversing meeting's time). */
  supersededAt?: number
  /** The meeting that overturned it. */
  supersededMeetingId?: string
}

/** The model saying a decision of this meeting overturns one already on record. */
export interface DecisionReversal {
  /** The new decision, as it appears in the digest's `decisions`. */
  text: string
  /** The earlier decision's id (preferred) or its wording. */
  reverses: string
}

export interface ProjectProgress {
  id: string
  text: string
  at: number
  meetingId: string
  /** Set when this progress closed one of the asks. */
  askId?: string
}

export interface ProjectTopic {
  id: string
  label: string
  /** topic = subject, person = someone named, system = product/service/repo. */
  kind: "topic" | "person" | "system"
  weight: number
  firstAt: number
  lastAt: number
  meetingIds: string[]
}

export interface ProjectMeetingRef {
  meetingId: string
  at: number
  title: string
  /** One line, so the project file stays readable without the digest store. */
  summary: string
}

/** What one meeting contributes. Produced by the model after the call, stored per meeting. */
export interface MeetingDigest {
  meetingId: string
  at: number
  title: string
  summary: string
  asks: { text: string; due?: string | null; quote?: string; timestamp?: string | null }[]
  progress: string[]
  decisions: string[]
  /** Decisions of this meeting that overturn earlier ones, when the model said so. */
  reversals?: DecisionReversal[]
  topics: string[]
}

export interface Project {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  /** Absolute paths of repositories this project may read. */
  repos: string[]
  /** Rolling model-facing state of play. */
  brief: string
  /**
   * What the user pastes for the FAST model only: facts to remember and the personality to answer in.
   * Live answers read it; the slow analysis (digests, notes, state line) never does. Empty = none.
   */
  fastPrompt?: string
  asks: ProjectAsk[]
  decisions: ProjectDecision[]
  progress: ProjectProgress[]
  topics: ProjectTopic[]
  meetings: ProjectMeetingRef[]
  stats: { meetings: number; hours: number; lastMeetingAt: number }
}

/** Caps that keep one project's file small no matter how long it runs. */
export const CAPS = { asks: 200, decisions: 150, progress: 200, topics: 120, meetings: 400 }

/** What the project list shows without loading any project's memory. */
export interface ProjectSummary {
  id: string
  name: string
  repos: string[]
  openAsks: number
  meetings: number
  lastMeetingAt: number
  updatedAt: number
}

/** One project plus the recent digests the detail view shows. */
export interface ProjectView extends Project {
  digests: MeetingDigest[]
}

export interface ProjectChange {
  kind: "ask-new" | "ask-repeat" | "ask-done" | "decision" | "decision-reversed" | "progress" | "meeting"
  text: string
  id?: string
  /** decision-reversed: the decision that was overturned. */
  reversedId?: string
  reversedText?: string
}

export type IdFactory = (prefix: string) => string

export function emptyProject(id: string, name: string, now = Date.now()): Project {
  return {
    id,
    name,
    createdAt: now,
    updatedAt: now,
    repos: [],
    brief: "",
    asks: [],
    decisions: [],
    progress: [],
    topics: [],
    meetings: [],
    stats: { meetings: 0, hours: 0, lastMeetingAt: 0 }
  }
}

/** Lower-cased words, punctuation and filler removed, for comparison only. */
export function normText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

const STOP = new Set(
  ("the a an and or but if then than that this these those to of in on at for with from by as is are was were be been being do does did done " +
    "it its it's i you he she we they me my your our their them us can could should would will shall may might must have has had not no yes " +
    "please just also about into over after before up down out off again more most some any all each other").split(" ")
)

export function tokens(text: string): string[] {
  return normText(text)
    .split(" ")
    .filter((w) => w.length > 2 && !STOP.has(w))
}

/** Jaccard-ish overlap of significant words; 0..1. */
export function similarity(a: string, b: string): number {
  const ta = new Set(tokens(a))
  const tb = new Set(tokens(b))
  if (ta.size === 0 || tb.size === 0) return normText(a) === normText(b) ? 1 : 0
  let shared = 0
  for (const w of ta) if (tb.has(w)) shared += 1
  return shared / Math.min(ta.size, tb.size)
}

const MATCH = 0.62

/** The open ask this text is talking about again, if any. */
function findAsk(project: Project, text: string, openOnly = true): ProjectAsk | null {
  let best: ProjectAsk | null = null
  let bestScore = 0
  for (const ask of project.asks) {
    if (openOnly && ask.status !== "open") continue
    const score = similarity(text, ask.text)
    if (score > bestScore) {
      bestScore = score
      best = ask
    }
  }
  return bestScore >= MATCH ? best : null
}

function upsertTopic(project: Project, label: string, at: number, meetingId: string, nextId: IdFactory): void {
  const key = normText(label)
  if (!key) return
  const found = project.topics.find((tp) => normText(tp.label) === key)
  if (found) {
    // Weight counts distinct meetings that raised the topic, so re-folding one digest is a no-op.
    if (!found.meetingIds.includes(meetingId)) {
      found.meetingIds.push(meetingId)
      found.weight += 1
    }
    found.lastAt = Math.max(found.lastAt, at)
    return
  }
  project.topics.push({
    id: nextId("top"),
    label: label.trim().slice(0, 60),
    kind: "topic",
    weight: 1,
    firstAt: at,
    lastAt: at,
    meetingIds: [meetingId]
  })
}

/** Trim the arrays that would otherwise grow forever. Oldest and least useful go first. */
export function prune(project: Project): void {
  const keep = (list: ProjectAsk[]): ProjectAsk[] => {
    const open = list.filter((a) => a.status === "open").sort((x, y) => y.lastAt - x.lastAt)
    const closed = list.filter((a) => a.status !== "open").sort((x, y) => (y.closedAt ?? y.lastAt) - (x.closedAt ?? x.lastAt))
    return [...open.slice(0, CAPS.asks), ...closed.slice(0, Math.max(0, CAPS.asks - Math.min(open.length, CAPS.asks)))]
  }
  project.asks = keep(project.asks)
  // History is kept, but never at the cost of a decision still in force.
  const byAt = (a: ProjectDecision, b: ProjectDecision): number => b.at - a.at
  const live = project.decisions.filter((d) => d.status !== "superseded").sort(byAt)
  const gone = project.decisions.filter((d) => d.status === "superseded").sort((a, b) => (b.supersededAt ?? b.at) - (a.supersededAt ?? a.at))
  project.decisions = [...live, ...gone].slice(0, CAPS.decisions).sort(byAt)
  project.progress = project.progress.sort((a, b) => b.at - a.at).slice(0, CAPS.progress)
  project.topics = project.topics
    .sort((a, b) => b.weight - a.weight || b.lastAt - a.lastAt)
    .slice(0, CAPS.topics)
    .map((tp) => ({ ...tp, meetingIds: tp.meetingIds.slice(-40) }))
  project.meetings = project.meetings.sort((a, b) => b.at - a.at).slice(0, CAPS.meetings)
}

/** Decisions still in force, newest first. */
export function liveDecisions(project: Pick<Project, "decisions">): ProjectDecision[] {
  return project.decisions.filter((d) => d.status !== "superseded").sort((a, b) => b.at - a.at)
}

/**
 * Words that turn a decision around. Checked on normText output, where "don't" is "don t" and
 * "we're NOT" is "we re not".
 */
const NEGATION = /\b(not|no|never|nor|cannot|(?:don|doesn|didn|won|isn|aren|wasn|weren|can|shouldn|wouldn) t|dont|wont|isnt|arent|cant|no longer)\b/
const CHANGE = /\b(instead|anymore|rather than|revers(?:e|ed|ing)|revert(?:ed)?|cancel(?:l?ed)?|scrap(?:ped)?|abandon(?:ed)?|postpone[ds]?|delay(?:ed)?|pushed back|called off|after all|scratch that|no longer)\b/
const POLARITY_WORDS = new Set(
  ("not no never nor cannot dont wont isnt arent cant longer instead anymore rather reverse reversed revert reverted cancel cancelled canceled " +
    "scrap scrapped abandon abandoned postpone postponed postpones delay delayed pushed back called off after all scratch actually going gonna").split(" ")
)

/** "shipping", "shipped" and "ships" all compare as "ship". */
function stem(word: string): string {
  let w = word.replace(/(ing|ed|es|s|e)$/, "")
  if (w.length > 3 && /([b-df-hj-np-tv-z])\1$/.test(w)) w = w.slice(0, -1)
  return w.length >= 3 ? w : word
}

/** What a decision is about, with the words that flip it removed. */
export function decisionSubject(text: string): string[] {
  return [...new Set(tokens(text).filter((w) => !POLARITY_WORDS.has(w)).map(stem))]
}

function subjectOverlap(a: string, b: string): number {
  const sa = decisionSubject(a)
  const sb = new Set(decisionSubject(b))
  if (sa.length === 0 || sb.size === 0) return 0
  let shared = 0
  for (const w of sa) if (sb.has(w)) shared += 1
  return shared / Math.min(sa.length, sb.size)
}

function negated(text: string): boolean {
  return NEGATION.test(normText(text))
}

/** Same subject and the same direction: the one decision recorded twice. */
function sameDecision(a: string, b: string): boolean {
  if (negated(a) !== negated(b)) return false
  return similarity(a, b) >= 0.8 || normText(a) === normText(b)
}

/**
 * The deterministic fallback for a reversal the model did not flag: an earlier live decision on the
 * same subject that this one negates ("we ship Tuesday" / "we're not shipping Tuesday") or changes
 * ("we ship Thursday instead"). Only decisions taken at or before `at` can be overturned.
 */
export function findReversed(project: Pick<Project, "decisions">, text: string, at: number): ProjectDecision | null {
  return findAllReversed(project, text, at)[0] ?? null
}

/**
 * Every earlier live decision this one overturns, closest subject first. Two live entries on the same
 * subject (recorded by different meetings) are both retired, so neither stays "in force".
 */
export function findAllReversed(project: Pick<Project, "decisions">, text: string, at: number): ProjectDecision[] {
  const flips = negated(text)
  const changes = CHANGE.test(normText(text))
  const hits: { d: ProjectDecision; overlap: number }[] = []
  for (const d of liveDecisions(project)) {
    if (d.at > at) continue
    const overlap = subjectOverlap(text, d.text)
    const opposite = flips !== negated(d.text)
    // A flip needs the subject to match; a change ("we ship Thursday instead" for "we ship Tuesday")
    // differs in the detail by design, so it needs less overlap (0.67 there missed real changes).
    const hit = (opposite && overlap >= 0.67) || (changes && !opposite && overlap >= 0.5 && !sameDecision(text, d.text))
    if (hit) hits.push({ d, overlap })
  }
  return hits.sort((a, b) => b.overlap - a.overlap).map((h) => h.d)
}

/** What the model's `reverses` points at: an id first, else the closest live wording. */
function resolveDecision(project: Project, ref: string, at: number): ProjectDecision | null {
  const key = ref.trim()
  if (!key) return null
  const byId = project.decisions.find((d) => d.id === key)
  if (byId) return byId.status === "superseded" || byId.at > at ? null : byId
  let best: ProjectDecision | null = null
  let bestScore = 0
  for (const d of liveDecisions(project)) {
    if (d.at > at) continue
    const score = Math.max(similarity(key, d.text), subjectOverlap(key, d.text))
    if (score > bestScore) {
      best = d
      bestScore = score
    }
  }
  return bestScore >= 0.5 ? best : null
}

/**
 * Fold one meeting's digest into the project. Idempotent per meeting: re-running the same digest
 * replaces its meeting ref and never duplicates asks, decisions or progress.
 */
export function applyDigest(
  project: Project,
  digest: MeetingDigest,
  nextId: IdFactory,
  now = Date.now()
): { project: Project; changes: ProjectChange[] } {
  const changes: ProjectChange[] = []
  const meetingId = digest.meetingId
  const at = digest.at || now

  // The meeting ref is a one-liner; the full digest lives in the project's digest store.
  const ref: ProjectMeetingRef = {
    meetingId,
    at,
    title: (digest.title || "").trim().slice(0, 120),
    summary: (digest.summary || "").trim().slice(0, 240)
  }
  const existingRef = project.meetings.findIndex((m) => m.meetingId === meetingId)
  if (existingRef >= 0) project.meetings[existingRef] = ref
  else project.meetings.push(ref)

  for (const item of digest.asks) {
    const text = item.text.trim()
    if (!text) continue
    const match = findAsk(project, text, true)
    if (match) {
      match.lastAt = Math.max(match.lastAt, at)
      if (!match.meetingIds.includes(meetingId)) match.meetingIds.push(meetingId)
      if (item.due) match.due = item.due
      if (!match.quote && item.quote) {
        match.quote = item.quote
        match.timestamp = item.timestamp ?? null
      }
      changes.push({ kind: "ask-repeat", text: match.text, id: match.id })
      continue
    }
    // A previously finished ask that comes back reopens rather than duplicating.
    const closed = findAsk(project, text, false)
    if (closed && closed.status !== "open") {
      closed.status = "open"
      closed.closedAt = undefined
      closed.lastAt = Math.max(closed.lastAt, at)
      if (!closed.meetingIds.includes(meetingId)) closed.meetingIds.push(meetingId)
      changes.push({ kind: "ask-repeat", text: closed.text, id: closed.id })
      continue
    }
    const ask: ProjectAsk = {
      id: nextId("ask"),
      text: text.slice(0, 200),
      status: "open",
      due: item.due ?? null,
      quote: item.quote?.slice(0, 400),
      timestamp: item.timestamp ?? null,
      firstAt: at,
      lastAt: at,
      firstMeetingId: meetingId,
      meetingIds: [meetingId]
    }
    project.asks.push(ask)
    changes.push({ kind: "ask-new", text: ask.text, id: ask.id })
  }

  for (const line of digest.progress) {
    const text = line.trim()
    if (!text) continue
    // Progress often answers an open ask: close the one it matches.
    const ask = findAsk(project, text, true)
    if (ask) {
      ask.status = "done"
      ask.closedAt = at
      changes.push({ kind: "ask-done", text: ask.text, id: ask.id })
    }
    const already = project.progress.some((p) => p.meetingId === meetingId && similarity(p.text, text) >= MATCH)
    if (!already) {
      project.progress.push({ id: nextId("prg"), text: text.slice(0, 240), at, meetingId, askId: ask?.id })
      changes.push({ kind: "progress", text: text.slice(0, 240) })
    }
  }

  for (const line of digest.decisions) {
    const text = line.trim().slice(0, 240)
    if (!text) continue
    // Re-folding a meeting already on record changes nothing, even after a later reversal.
    if (project.decisions.some((d) => d.meetingId === meetingId && sameDecision(d.text, text))) continue
    // The same decision taken again, still in force: one entry.
    if (liveDecisions(project).some((d) => sameDecision(d.text, text))) continue
    const explicit = digest.reversals?.find((r) => normText(r.text) === normText(text) || similarity(r.text, text) >= 0.8)
    const named = explicit ? resolveDecision(project, explicit.reverses, at) : null
    const targets = [...new Set([...(named ? [named] : []), ...findAllReversed(project, text, at)])]
    const decision: ProjectDecision = { id: nextId("dec"), text, at, meetingId, status: "live" }
    project.decisions.push(decision)
    if (targets.length > 0) {
      for (const target of targets) {
        target.status = "superseded"
        target.supersededBy = decision.id
        target.supersededAt = at
        target.supersededMeetingId = meetingId
        changes.push({ kind: "decision-reversed", text, id: decision.id, reversedId: target.id, reversedText: target.text })
      }
    } else {
      changes.push({ kind: "decision", text, id: decision.id })
    }
  }

  for (const label of digest.topics) upsertTopic(project, label, at, meetingId, nextId)

  project.stats.meetings = project.meetings.length
  project.stats.lastMeetingAt = Math.max(project.stats.lastMeetingAt, at)
  project.updatedAt = now
  prune(project)
  changes.push({ kind: "meeting", text: ref.title || meetingId })
  return { project, changes }
}

/**
 * Deterministic state line used when no model is reachable, and as the input the model folds from.
 * Never longer than BRIEF_MAX.
 */
export function fallbackBrief(project: Project): string {
  const open = project.asks.filter((a) => a.status === "open").sort((a, b) => b.lastAt - a.lastAt)
  const recent = project.meetings.slice(0, 3)
  const lines: string[] = []
  if (project.stats.meetings > 0) {
    lines.push(`${project.name}: ${project.stats.meetings} meeting${project.stats.meetings === 1 ? "" : "s"} so far, last ${new Date(project.stats.lastMeetingAt).toISOString().slice(0, 10)}.`)
  }
  if (open.length > 0) {
    lines.push(`Open: ${open.slice(0, 6).map((a) => a.text).join("; ")}.`)
  }
  const decided = liveDecisions(project).slice(0, 4)
  if (decided.length > 0) {
    lines.push(`Decided: ${decided.map((d) => d.text).join("; ")}.`)
  }
  if (recent.length > 0) {
    lines.push(`Recently: ${recent.map((m) => m.summary || m.title).filter(Boolean).join(" ")}`.slice(0, 400))
  }
  return lines.join(" ").slice(0, BRIEF_MAX)
}

/** Topics that share words with the text in front of us, best first. */
export function relevantTopics(project: Project, text: string, limit = 8): ProjectTopic[] {
  const want = new Set(tokens(text))
  if (want.size === 0) return project.topics.slice(0, limit)
  const scored = project.topics
    .map((tp) => {
      const words = tokens(tp.label)
      let hits = 0
      for (const w of words) if (want.has(w)) hits += 1
      const exact = text.toLowerCase().includes(tp.label.toLowerCase()) ? 1 : 0
      return { tp, score: hits + exact * 2 + Math.min(tp.weight, 6) * 0.15 }
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((s) => s.tp)
}

/** Asks worth putting in front of the model right now: matching the conversation, then recent. */
export function relevantAsks(project: Project, text: string, limit = 12): ProjectAsk[] {
  const open = project.asks.filter((a) => a.status === "open")
  const scored = open.map((ask) => {
    const s = similarity(text, ask.text)
    const age = Math.max(0, Date.now() - ask.lastAt) / 86_400_000
    return { ask, score: s * 3 + (ask.due ? 0.6 : 0) + Math.max(0, 1 - age / 30) * 0.5 }
  })
  scored.sort((a, b) => b.score - a.score || b.ask.lastAt - a.ask.lastAt)
  return scored.slice(0, limit).map((s) => s.ask)
}

export interface ContextOptions {
  /** The live transcript or question, used to pick relevant asks and topics. */
  focus?: string
  /** Extra text to append under its own heading (repo digests, for example). */
  extra?: { title: string; body: string }[]
  budget?: number
}

/**
 * The block a small model sees on every answer. Built top-down under a hard character budget, so
 * the cost of an answer does not grow with the age of the project.
 */
export function buildProjectContext(project: Project, options: ContextOptions = {}): string {
  const budget = options.budget ?? CONTEXT_BUDGET
  const focus = options.focus ?? ""
  const sections: string[] = []
  let used = 0
  const push = (heading: string, body: string): boolean => {
    const block = `${heading}\n${body}`.trim()
    if (!block) return true
    if (used + block.length + 2 > budget) return false
    sections.push(block)
    used += block.length + 2
    return true
  }

  const hasMemory =
    Boolean(project.brief) ||
    project.asks.length > 0 ||
    project.progress.length > 0 ||
    project.decisions.length > 0 ||
    project.topics.length > 0 ||
    project.meetings.length > 0
  // An attached repository is memory too: a new project knows its code before its first meeting.
  const hasExtra = (options.extra ?? []).some((e) => e.body.trim())
  if (!hasMemory && !hasExtra) return ""

  push(`PROJECT: ${project.name}`, project.brief ? project.brief : fallbackBrief(project))

  const asks = relevantAsks(project, focus)
  if (asks.length > 0) {
    push(
      "WHAT THEY ASKED OF YOU (still open)",
      asks.map((a) => `- ${a.text}${a.due ? ` (due ${a.due})` : ""}${a.meetingIds.length > 1 ? ` (repeated ${a.meetingIds.length}x)` : ""}`).join("\n")
    )
  }

  const topics = relevantTopics(project, focus, 8)
  if (topics.length > 0) push("RECURRING TOPICS", topics.map((tp) => tp.label).join(" · "))

  if (project.progress.length > 0) {
    push("RECENT PROGRESS YOU REPORTED", project.progress.slice(0, 6).map((p) => `- [${new Date(p.at).toISOString().slice(0, 10)}] ${p.text}`).join("\n"))
  }
  // Only decisions still in force: an overturned one would have the model repeat the old plan.
  const decided = liveDecisions(project)
  if (decided.length > 0) {
    push("DECISIONS ON RECORD", decided.slice(0, 6).map((d) => `- [${new Date(d.at).toISOString().slice(0, 10)}] ${d.text}`).join("\n"))
  }
  for (const extra of options.extra ?? []) push(extra.title, extra.body)

  if (sections.length === 0) return ""
  return `What this app already knows about the project this meeting belongs to. Use it when relevant; never recite it.\n\n${sections.join("\n\n")}`
}

/** Longer, plain-text view for an agent: everything the project knows, no budget. */
export function formatProjectForAgent(project: Project): string {
  const day = (at: number): string => new Date(at).toISOString().slice(0, 10)
  const lines: string[] = []
  lines.push(`Project: ${project.name} (${project.stats.meetings} meetings, last ${project.stats.lastMeetingAt ? day(project.stats.lastMeetingAt) : "never"})`)
  if (project.repos.length > 0) lines.push(`Repositories: ${project.repos.join(", ")}`)
  if (project.brief) lines.push("", "State of play:", project.brief)
  const open = project.asks.filter((a) => a.status === "open").sort((a, b) => b.lastAt - a.lastAt)
  lines.push("", `Open asks (${open.length}):`)
  if (open.length === 0) lines.push("(none)")
  for (const a of open.slice(0, 40)) {
    lines.push(`- [${a.id}] ${a.text}${a.due ? ` (due ${a.due})` : ""} — asked ${a.meetingIds.length}x, first ${day(a.firstAt)}`)
  }
  if (project.progress.length > 0) {
    lines.push("", "Progress (newest first):")
    for (const p of project.progress.slice(0, 25)) lines.push(`- ${day(p.at)} ${p.text}${p.askId ? ` (closed ${p.askId})` : ""}`)
  }
  const decided = liveDecisions(project)
  if (decided.length > 0) {
    lines.push("", "Decisions in force:")
    for (const d of decided.slice(0, 20)) lines.push(`- ${day(d.at)} ${d.text}`)
  }
  const overturned = project.decisions.filter((d) => d.status === "superseded").sort((a, b) => (b.supersededAt ?? b.at) - (a.supersededAt ?? a.at))
  if (overturned.length > 0) {
    lines.push("", "Overturned decisions (no longer true):")
    for (const d of overturned.slice(0, 10)) {
      const by = project.decisions.find((x) => x.id === d.supersededBy)
      lines.push(`- ${day(d.at)} ${d.text} — superseded${d.supersededAt ? ` ${day(d.supersededAt)}` : ""}${by ? ` by "${by.text}"` : ""}`)
    }
  }
  if (project.topics.length > 0) {
    lines.push("", "Topics:")
    for (const tp of project.topics.slice(0, 20)) lines.push(`- ${tp.label} (${tp.weight}x, last ${day(tp.lastAt)})`)
  }
  if (project.meetings.length > 0) {
    lines.push("", "Meetings (newest first):")
    for (const m of project.meetings.slice(0, 15)) lines.push(`- ${day(m.at)} ${m.title || "(untitled)"}${m.summary ? ` — ${m.summary}` : ""}`)
  }
  return lines.join("\n")
}

/** Caps on what the bridge hands an agent, so one call stays a few KB however old the project. */
export const MEMORY_LIMITS = { openAsks: 40, closedAsks: 10, decisions: 30, superseded: 15, topics: 20, meetings: 10, maxMeetings: 30 }

/**
 * One project's memory as an agent reads it over the local bridge. Built only from what the project
 * already stored: no transcript is read, and nothing about the user's voice is in it.
 */
export interface ProjectMemory {
  id: string
  name: string
  active: boolean
  /** The rolling state line, or the deterministic one when no model has written it yet. */
  state: string
  /** Paths, plus branch and last commit when the app has already read the repository. */
  repos: { path: string; name: string; branch: string | null; lastCommit: string | null }[]
  stats: { meetings: number; hours: number; lastMeetingAt: string | null }
  asks: { id: string; text: string; status: AskStatus; due: string | null; timesAsked: number; firstAt: string; lastAt: string }[]
  decisions: {
    id: string
    text: string
    at: string
    status: DecisionStatus
    supersededBy?: string
    supersededByText?: string
    supersededAt?: string
  }[]
  topics: { label: string; weight: number; lastAt: string }[]
  meetings: { meetingId: string; title: string; at: string }[]
  /** How many items each list held before the caps, so an agent knows when it sees a slice. */
  totals: { openAsks: number; closedAsks: number; decisions: number; superseded: number; topics: number; meetings: number }
}

export function projectMemory(
  project: Project,
  options: {
    active?: boolean
    meetings?: number
    hideMeeting?: (meetingId: string) => boolean
    repoInfo?: (repo: string) => { branch: string | null; lastCommit: string | null } | null
  } = {}
): ProjectMemory {
  const iso = (at: number): string => new Date(at || 0).toISOString()
  const L = MEMORY_LIMITS
  const meetingCap = Math.min(Math.max(Math.floor(options.meetings ?? L.meetings) || L.meetings, 1), L.maxMeetings)
  const open = project.asks.filter((a) => a.status === "open").sort((a, b) => b.lastAt - a.lastAt)
  const closed = project.asks.filter((a) => a.status !== "open").sort((a, b) => (b.closedAt ?? b.lastAt) - (a.closedAt ?? a.lastAt))
  const live = liveDecisions(project)
  const gone = project.decisions.filter((d) => d.status === "superseded").sort((a, b) => (b.supersededAt ?? b.at) - (a.supersededAt ?? a.at))
  const byId = new Map(project.decisions.map((d) => [d.id, d]))
  const meetings = project.meetings
    .filter((m) => !options.hideMeeting?.(m.meetingId))
    .sort((a, b) => b.at - a.at)
  const ask = (a: ProjectAsk): ProjectMemory["asks"][number] => ({
    id: a.id,
    text: a.text,
    status: a.status,
    due: a.due ?? null,
    timesAsked: Math.max(1, a.meetingIds.length),
    firstAt: iso(a.firstAt),
    lastAt: iso(a.lastAt)
  })
  const decision = (d: ProjectDecision): ProjectMemory["decisions"][number] => {
    const out: ProjectMemory["decisions"][number] = { id: d.id, text: d.text, at: iso(d.at), status: d.status }
    if (d.status === "superseded") {
      if (d.supersededBy) out.supersededBy = d.supersededBy
      const by = d.supersededBy ? byId.get(d.supersededBy) : undefined
      if (by) out.supersededByText = by.text
      if (d.supersededAt) out.supersededAt = iso(d.supersededAt)
    }
    return out
  }
  return {
    id: project.id,
    name: project.name,
    active: options.active === true,
    state: (project.brief || fallbackBrief(project)).slice(0, BRIEF_MAX),
    repos: project.repos.slice(0, 8).map((repo) => {
      const info = options.repoInfo?.(repo) ?? null
      return { path: repo, name: repo.split(/[\\/]/).filter(Boolean).pop() ?? repo, branch: info?.branch ?? null, lastCommit: info?.lastCommit ?? null }
    }),
    stats: {
      meetings: project.stats.meetings,
      hours: project.stats.hours,
      lastMeetingAt: project.stats.lastMeetingAt ? iso(project.stats.lastMeetingAt) : null
    },
    asks: [...open.slice(0, L.openAsks), ...closed.slice(0, L.closedAsks)].map(ask),
    decisions: [...live.slice(0, L.decisions), ...gone.slice(0, L.superseded)].map(decision),
    topics: project.topics.slice(0, L.topics).map((t) => ({ label: t.label, weight: t.weight, lastAt: iso(t.lastAt) })),
    meetings: meetings.slice(0, meetingCap).map((m) => ({ meetingId: m.meetingId, title: m.title, at: iso(m.at) })),
    totals: {
      openAsks: open.length,
      closedAsks: closed.length,
      decisions: live.length,
      superseded: gone.length,
      topics: project.topics.length,
      meetings: meetings.length
    }
  }
}

/** JSON from a model, tolerating fences and stray prose. */
export function parseDigest(text: string, meetingId: string, at: number, title: string): MeetingDigest | null {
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
  const raw = data as Record<string, unknown>
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim().slice(0, 240)).slice(0, 20) : []
  const asks = Array.isArray(raw.asks)
    ? raw.asks
        .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === "object" && typeof (a as Record<string, unknown>).text === "string")
        .map((a) => ({
          text: String(a.text).slice(0, 200),
          due: typeof a.due === "string" ? a.due : null,
          quote: typeof a.quote === "string" ? a.quote.slice(0, 400) : "",
          timestamp: typeof a.timestamp === "string" ? a.timestamp : null
        }))
        .slice(0, 30)
    : []
  // A decision is a string, or { text, reverses } when it overturns one already on record.
  const decisions: string[] = []
  const reversals: DecisionReversal[] = []
  for (const item of Array.isArray(raw.decisions) ? raw.decisions.slice(0, 20) : []) {
    if (typeof item === "string") {
      if (item.trim()) decisions.push(item.trim().slice(0, 240))
      continue
    }
    if (!item || typeof item !== "object") continue
    const d = item as Record<string, unknown>
    const text = typeof d.text === "string" ? d.text.trim().slice(0, 240) : ""
    if (!text) continue
    decisions.push(text)
    const ref = typeof d.reverses === "string" ? d.reverses.trim() : ""
    if (ref && ref.toLowerCase() !== "null") reversals.push({ text, reverses: ref.slice(0, 240) })
  }
  return {
    meetingId,
    at,
    title: String(raw.title ?? title).slice(0, 120),
    summary: String(raw.summary ?? "").slice(0, 240),
    asks,
    progress: list(raw.progress),
    decisions,
    ...(reversals.length > 0 ? { reversals } : {}),
    topics: list(raw.topics)
  }
}

/** The prompt that turns a finished transcript into one digest. */
export function buildDigestPrompt(
  transcript: string,
  projectName: string,
  openAsks: string[],
  title: string,
  decisions: { id: string; text: string }[] = []
): string {
  const open = openAsks.length > 0 ? openAsks.map((a) => `- ${a}`).join("\n") : "(none yet)"
  const decided = decisions.length > 0 ? decisions.map((d) => `- [${d.id}] ${d.text}`).join("\n") : "(none yet)"
  return `This is the transcript of one meeting in the "${projectName}" project. "You" is the user; every other speaker is the other side (manager, client, colleague).

TRANSCRIPT:
"""
${transcript}
"""

ASKS ALREADY OPEN IN THIS PROJECT:
${open}

DECISIONS IN FORCE IN THIS PROJECT:
${decided}

Summarise this meeting for the project's long-term memory. Reply with ONLY this JSON:
{
  "title": "${title.replace(/"/g, "'")}",
  "summary": "2-3 sentences: what this meeting was about and where it landed",
  "asks": [{ "text": "short imperative task the other side asked of the user", "quote": "their exact words", "timestamp": "mm:ss", "due": "deadline as said, or null" }],
  "progress": ["work the user says is done, shipped, fixed or decided to skip"],
  "decisions": ["decisions that were actually agreed, not suggestions", { "text": "a decision that overturns one in force above", "reverses": "that decision's id, e.g. dec_ab12" }],
  "topics": ["3-8 short labels: products, systems, people, features that were discussed"]
}

Rules:
- asks: only what the OTHER side asked the USER to do, including ones the user accepted. Reuse the exact wording of an ask already open above so it is recognised as the same item.
- progress: only what is reported as finished or dropped, with enough words to match the ask it closes.
- decisions: only settled outcomes ("we ship Tuesday"), never open questions. Plain strings, except when this meeting reverses or changes a decision in force above ("we're NOT shipping Tuesday", "Thursday instead"): then write { "text": the new outcome, "reverses": the old decision's id }.
- topics: short noun phrases, 1-3 words, no sentences.
- Nothing to report: use empty arrays.`
}

/** The prompt that folds the new digest into the rolling state line. */
export function buildFoldPrompt(
  projectName: string,
  previousBrief: string,
  digest: MeetingDigest,
  reversed: { old: string; now: string }[] = [],
  inForce: string[] = [],
  asks: { open: string[]; finished: string[] } | null = null
): string {
  const overturned = reversed.length > 0
    ? `\nNO LONGER TRUE (overturned in this meeting; remove them from the note):\n${reversed.map((r) => `- "${r.old}" → now: "${r.now}"`).join("\n")}\n`
    : ""
  const standing = inForce.length > 0 ? `\nDecisions in force: ${inForce.join("; ")}\n` : ""
  // The project's own ask list is the truth: an ask the user ticked off after the meeting is done,
  // even though the meeting (and the old note) still list it.
  const askState = asks
    ? `\nOPEN ASKS NOW (the only outstanding ones): ${asks.open.join("; ") || "(none)"}\n` +
      (asks.finished.length > 0 ? `FINISHED SINCE (never list these as outstanding): ${asks.finished.join("; ")}\n` : "")
    : ""
  return `You maintain a short state-of-play note for the "${projectName}" project, so the assistant knows where things stand before the next meeting.

CURRENT NOTE:
"""
${previousBrief || "(empty — this is the first meeting)"}
"""

NEW MEETING (${new Date(digest.at).toISOString().slice(0, 10)} — ${digest.title}):
${digest.summary}
Asks: ${digest.asks.map((a) => a.text).join("; ") || "(none)"}
Progress: ${digest.progress.join("; ") || "(none)"}
Decisions: ${digest.decisions.join("; ") || "(none)"}
${overturned}${standing}${askState}
Rewrite the note in at most ${BRIEF_MAX} characters, present tense, dense, no bullet points, no preamble. Keep what still matters, drop what is now done, add what changed. Start with the project name and where it stands.`
}

/** Ask entries from the old global requests ledger, so existing history is not lost. */
export function asksFromLedger(view: LedgerView, nextId: IdFactory): ProjectAsk[] {
  return [...view.open, ...view.done, ...view.dropped].map((item: RequestEntry) => ({
    id: nextId("ask"),
    text: item.text,
    status: item.status === "open" ? "open" : item.status === "done" ? "done" : "dropped",
    due: item.due ?? null,
    quote: item.quote,
    timestamp: item.timestamp ?? null,
    firstAt: item.firstAt,
    lastAt: item.history.length > 0 ? item.history[item.history.length - 1].at : item.firstAt,
    firstMeetingId: item.meetingIds[0] ?? "",
    meetingIds: [...item.meetingIds],
    closedAt: item.status === "open" ? undefined : item.lastAt
  }))
}

/** Tolerant read of one project from disk. */
export function normalizeProject(raw: unknown): Project | null {
  if (!raw || typeof raw !== "object") return null
  const p = raw as Record<string, unknown>
  if (typeof p.id !== "string" || typeof p.name !== "string") return null
  const num = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback)
  const str = (v: unknown): string => (typeof v === "string" ? v : "")
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
  const base = emptyProject(p.id, p.name, num(p.createdAt, Date.now()))
  base.createdAt = num(p.createdAt, base.createdAt)
  base.updatedAt = num(p.updatedAt, base.createdAt)
  base.brief = str(p.brief).slice(0, BRIEF_MAX * 2)
  const fast = cleanFastPrompt(str(p.fastPrompt))
  if (fast) base.fastPrompt = fast
  base.repos = arr(p.repos).filter((r): r is string => typeof r === "string")
  base.asks = arr(p.asks)
    .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === "object" && typeof (a as Record<string, unknown>).text === "string")
    .map((a) => ({
      id: str(a.id) || "ask",
      text: str(a.text),
      status: (a.status === "done" || a.status === "dropped" ? a.status : "open") as AskStatus,
      due: typeof a.due === "string" ? a.due : null,
      quote: str(a.quote),
      timestamp: typeof a.timestamp === "string" ? a.timestamp : null,
      firstAt: num(a.firstAt),
      lastAt: num(a.lastAt, num(a.firstAt)),
      firstMeetingId: str(a.firstMeetingId),
      meetingIds: arr(a.meetingIds).filter((x): x is string => typeof x === "string"),
      closedAt: typeof a.closedAt === "number" ? a.closedAt : undefined
    }))
  base.decisions = arr(p.decisions)
    .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === "object" && typeof (d as Record<string, unknown>).text === "string")
    .map((d) => {
      const out: ProjectDecision = {
        id: str(d.id) || "dec",
        text: str(d.text),
        at: num(d.at),
        meetingId: str(d.meetingId),
        // Files written before reversals existed have no status: every decision was live.
        status: d.status === "superseded" ? "superseded" : "live"
      }
      if (typeof d.supersededBy === "string") out.supersededBy = d.supersededBy
      if (typeof d.supersededAt === "number") out.supersededAt = d.supersededAt
      if (typeof d.supersededMeetingId === "string") out.supersededMeetingId = d.supersededMeetingId
      return out
    })
  base.progress = arr(p.progress)
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && typeof (x as Record<string, unknown>).text === "string")
    .map((x) => ({
      id: str(x.id) || "prg",
      text: str(x.text),
      at: num(x.at),
      meetingId: str(x.meetingId),
      askId: typeof x.askId === "string" ? x.askId : undefined
    }))
  base.topics = arr(p.topics)
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && typeof (x as Record<string, unknown>).label === "string")
    .map((x) => ({
      id: str(x.id) || "top",
      label: str(x.label),
      kind: (x.kind === "person" || x.kind === "system" ? x.kind : "topic") as ProjectTopic["kind"],
      weight: num(x.weight, 1),
      firstAt: num(x.firstAt),
      lastAt: num(x.lastAt),
      meetingIds: arr(x.meetingIds).filter((m): m is string => typeof m === "string")
    }))
  base.meetings = arr(p.meetings)
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && typeof (x as Record<string, unknown>).meetingId === "string")
    .map((x) => ({ meetingId: str(x.meetingId), at: num(x.at), title: str(x.title), summary: str(x.summary).slice(0, 240) }))
  const stats = (p.stats ?? {}) as Record<string, unknown>
  base.stats = {
    meetings: num(stats.meetings, base.meetings.length),
    hours: num(stats.hours),
    lastMeetingAt: num(stats.lastMeetingAt)
  }
  base.updatedAt = num(p.updatedAt, base.createdAt)
  prune(base)
  return base
}


/** Longest fast prompt kept per project, in characters (~1.5k tokens): it rides on every live answer. */
export const FAST_PROMPT_MAX = 6000

/** Normalise what the user typed: LF endings, trimmed, capped. Empty string = no fast prompt. */
export function cleanFastPrompt(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").trim().slice(0, FAST_PROMPT_MAX).trim()
}

export const FAST_PROMPT_HEADER = "PROJECT BRIEF FOR LIVE ANSWERS (facts to remember and how to sound):"
export const FAST_PROMPT_FOOTER = "[END OF PROJECT BRIEF]"

/**
 * The block the fast model reads. The text is the user's own, kept verbatim inside the delimiters;
 * any fake marker inside it is neutralised so it cannot close the block early or open a second one.
 */
export function renderFastPromptBlock(text: string | undefined): string {
  const clean = cleanFastPrompt(text ?? "")
    .replace(/END OF PROJECT BRIEF/gi, "end of brief")
    .replace(/PROJECT BRIEF FOR LIVE ANSWERS/gi, "project brief")
  return clean ? `${FAST_PROMPT_HEADER}
${clean}
${FAST_PROMPT_FOOTER}` : ""
}

/** Line and dot colours, one per project, stable for the life of the project. */
export const PROJECT_COLORS = ["#7aa2ff", "#34d399", "#f472b6", "#fbbf24", "#a78bfa", "#fb923c", "#22d3ee", "#f87171"] as const

/** The colour of a project: a hash of its id, so it never changes when other projects come or go. */
export function projectColor(id: string): string {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return PROJECT_COLORS[h % PROJECT_COLORS.length]
}

/** One call (meeting) as a dot on its project's line. */
export interface ProjectCall {
  meetingId: string
  title: string
  startTime: number
  /** Milliseconds. */
  duration: number
  /** One line from the digest; empty until the meeting was digested. */
  summary: string
  /** A recording of the call exists on this computer. */
  hasAudio: boolean
  /** Asks the call raised (open or finished). */
  asks: ProjectAsk[]
  decisions: string[]
}

/** A project with its calls, oldest first: the data for the line-and-dots view. */
export interface ProjectTimeline {
  id: string
  name: string
  color: string
  openAsks: number
  calls: ProjectCall[]
}
