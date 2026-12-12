import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import type { Meeting } from "../../shared/types"
import {
  applyDigest,
  asksFromLedger,
  BRIEF_MAX,
  buildDigestPrompt,
  buildFoldPrompt,
  buildProjectContext,
  emptyProject,
  fallbackBrief,
  formatProjectForAgent,
  liveDecisions,
  normalizeProject,
  cleanFastPrompt,
  parseDigest,
  projectMemory,
  renderFastPromptBlock,
  type MeetingDigest,
  type Project,
  type ProjectChange,
  type ProjectMemory,
  type ProjectSummary,
  type ProjectView
} from "../../shared/projects"
import type { LedgerView } from "../../shared/requests"
import { repoDigest, type RepoDigest } from "./repo"
import { timedTranscript } from "./requests"
import type { Llm } from "./llm"
import type { MeetingStore } from "./meetings"
import type { SettingsStore } from "./settings"

interface Deps {
  llm: Llm
  meetings: MeetingStore
  settings: SettingsStore
  /** The app's data folder; projects live in `projects.json` plus one digest file per project. */
  dir: string
}

interface ProjectsFile {
  version: 1
  activeId: string | null
  updatedAt: number
  items: Project[]
}

export interface ProcessResult {
  projectId: string
  changes: ProjectChange[]
  brief: string
}

/** How many digests the UI may show at once. */
const VIEW_DIGESTS = 40
/** A digest line is small, but a project can run for years; never read the whole file blindly. */
const DIGEST_TAIL_BYTES = 512 * 1024

/** A repository block older than this is rebuilt in the background, never while answering. */
const REPO_TTL_MS = 5 * 60_000
/** How much one repository may add to an answer's context. */
const REPO_BLOCK_MAX = 700

export interface RepoBlock {
  /** Empty when the path is not a git checkout (moved, deleted, never was): it then adds nothing. */
  body: string
  branch: string | null
  lastCommit: string | null
  at: number
}

const newId = (prefix: string): string => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 10)}`

/**
 * Projects: one long-lived memory per thread of work. A meeting belongs to a project, and after the
 * meeting the transcript becomes a small structured digest; the digest is folded into the project's
 * rolling state line and its ask/decision/topic lists. Answers read a bounded slice of that, never
 * the archive. Events: "changed" (ProjectSummary[]).
 */
export type { ProjectSummary, ProjectView }

export class ProjectStore extends EventEmitter {
  private data: ProjectsFile | null = null
  private readonly file: string
  private readonly dir: string
  /** Meetings whose digest pass is running or finished this session. */
  private readonly busy = new Set<string>()
  /** One in-flight pipeline per project, so concurrent meetings never fold into a stale copy. */
  private readonly chains = new Map<string, Promise<unknown>>()
  /** What each attached repository adds to an answer, built off the answer path. */
  private readonly repoBlocks = new Map<string, RepoBlock>()
  private readonly repoRefresh = new Map<string, Promise<void>>()

  constructor(private readonly deps: Deps) {
    super()
    this.dir = deps.dir
    this.file = path.join(deps.dir, "projects.json")
  }

  // ---- reads ---------------------------------------------------------------------------------

  list(): ProjectSummary[] {
    return this.all().items.map((p) => ({
      id: p.id,
      name: p.name,
      repos: [...p.repos],
      openAsks: p.asks.filter((a) => a.status === "open").length,
      meetings: p.stats.meetings,
      lastMeetingAt: p.stats.lastMeetingAt,
      updatedAt: p.updatedAt
    }))
  }

  get(id: string): Project | null {
    const found = this.all().items.find((p) => p.id === id)
    return found ? structuredClone(found) : null
  }

  activeId(): string | null {
    const data = this.all()
    if (data.activeId && data.items.some((p) => p.id === data.activeId)) return data.activeId
    return data.items[0]?.id ?? null
  }

  /** The project a meeting belongs to: its own, else the active one. */
  projectForMeeting(meeting: Meeting | null): Project | null {
    if (meeting?.projectId) {
      const found = this.get(meeting.projectId)
      if (found) return found
    }
    const active = this.activeId()
    return active ? this.get(active) : null
  }

  view(id: string): ProjectView | null {
    const project = this.get(id)
    if (!project) return null
    const wanted = new Set(project.meetings.map((m) => m.meetingId))
    const digests = this.readDigests(id)
      .filter((d) => wanted.has(d.meetingId))
      .sort((a, b) => b.at - a.at)
      .slice(0, VIEW_DIGESTS)
    return { ...project, digests }
  }

  // ---- writes --------------------------------------------------------------------------------

  create(name: string): ProjectSummary {
    const clean = name.trim().slice(0, 60) || "Project"
    const data = this.all()
    const project = emptyProject(newId("prj"), clean)
    data.items.push(project)
    data.activeId = data.activeId ?? project.id
    this.save(data)
    return this.list().find((p) => p.id === project.id) as ProjectSummary
  }

  rename(id: string, name: string): ProjectSummary[] | null {
    const project = this.mutable(id)
    if (!project) return null
    project.name = name.trim().slice(0, 60) || project.name
    project.updatedAt = Date.now()
    this.save(this.all())
    return this.list()
  }

  remove(id: string): ProjectSummary[] | null {
    const data = this.all()
    const index = data.items.findIndex((p) => p.id === id)
    if (index < 0) return null
    data.items.splice(index, 1)
    if (data.activeId === id) data.activeId = data.items[0]?.id ?? null
    // Meetings keep their transcript; only the pointer goes.
    for (const meeting of this.deps.meetings.list()) {
      if (meeting.projectId === id) this.deps.meetings.save({ ...meeting, projectId: undefined }, true)
    }
    this.save(data)
    try {
      fs.rmSync(this.digestFile(id), { force: true })
    } catch (err) {
      console.error("[projects] failed to remove digests:", err)
    }
    return this.list()
  }

  setActive(id: string): string | null {
    const data = this.all()
    if (!data.items.some((p) => p.id === id)) return this.activeId()
    data.activeId = id
    this.save(data, true)
    return id
  }

  setRepos(id: string, repos: string[]): ProjectSummary[] | null {
    const project = this.mutable(id)
    if (!project) return null
    project.repos = [...new Set(repos.map((r) => r.trim()).filter(Boolean))].slice(0, 8)
    project.updatedAt = Date.now()
    this.save(this.all())
    // Read the repositories now, in the background, so the next answer already has them.
    void this.warmRepos(id)
    return this.list()
  }

  /** Saves the prompt only the fast live-answer model reads. Null when the project is gone. */
  setFastPrompt(id: string, text: string): boolean {
    const project = this.mutable(id)
    if (!project) return false
    const clean = cleanFastPrompt(text)
    if (clean) project.fastPrompt = clean
    else delete project.fastPrompt
    project.updatedAt = Date.now()
    this.save(this.all())
    return true
  }

  /** The delimited block for live answers, or "" (no project / none written). The one door to the text. */
  fastPromptBlock(projectId: string | null): string {
    if (!projectId) return ""
    return renderFastPromptBlock(this.all().items.find((p) => p.id === projectId)?.fastPrompt)
  }

  setAskStatus(id: string, askId: string, status: "open" | "done" | "dropped"): ProjectView | null {
    const project = this.mutable(id)
    if (!project) return null
    const ask = project.asks.find((a) => a.id === askId)
    if (!ask) return null
    ask.status = status
    ask.closedAt = status === "open" ? undefined : Date.now()
    project.updatedAt = Date.now()
    this.save(this.all())
    return this.view(id)
  }

  removeAsk(id: string, askId: string): ProjectView | null {
    const project = this.mutable(id)
    if (!project) return null
    const before = project.asks.length
    project.asks = project.asks.filter((a) => a.id !== askId)
    if (project.asks.length === before) return null
    project.updatedAt = Date.now()
    this.save(this.all())
    return this.view(id)
  }

  /** Points a meeting at a project, so its digest lands in the right memory. */
  assignMeeting(meetingId: string, projectId: string | null): boolean {
    const meeting = this.deps.meetings.get(meetingId)
    if (!meeting) return false
    if (projectId && !this.get(projectId)) return false
    this.deps.meetings.save({ ...meeting, projectId: projectId ?? undefined })
    return true
  }

  // ---- the post-meeting pipeline --------------------------------------------------------------

  /**
   * Turn a finished meeting into one digest and fold it into its project. Safe to call twice:
   * digests are idempotent, so a retry never double-counts an ask.
   */
  async processMeeting(meetingId: string): Promise<ProcessResult | null> {
    const meeting = this.deps.meetings.get(meetingId)
    if (!meeting) return null
    if (meeting.localOnly) return null
    if (!meeting.fullTranscriptText.trim() && meeting.transcript.length === 0) return null
    if (this.busy.has(meetingId)) return null
    const project = this.projectForMeeting(meeting)
    if (!project) return null
    this.busy.add(meetingId)
    const run = async (): Promise<ProcessResult | null> => {
    try {
      // Bind the meeting to the project it was filed under, so the link survives later switching.
      if (!meeting.projectId) this.deps.meetings.save({ ...meeting, projectId: project.id }, true)

      const digest = await this.digest(meeting, project)
      if (!digest) {
        console.warn(`[projects] the digest for meeting ${meeting.id} could not be read; the project was not updated`)
        return null
      }
      // Another meeting may have finished while the model was answering; fold into what is on
      // disk now, not into the copy this call read before the await.
      const current = this.get(project.id) ?? project
      const { project: next, changes } = applyDigest(current, digest, newId)
      next.stats.hours = Math.round(((project.stats.hours || 0) + Math.max(0, meeting.duration) / 3_600_000) * 100) / 100
      const reversed = changes
        .filter((c) => c.kind === "decision-reversed" && c.reversedText)
        .map((c) => ({ old: c.reversedText as string, now: c.text }))
      next.brief = await this.foldBrief(next, digest, reversed)
      this.replace(next)
      if (!this.readDigests(project.id).some((d) => d.meetingId === digest.meetingId)) {
        this.appendDigest(project.id, digest)
      }
      this.save(this.all())
      void this.warmRepos(project.id)
      return { projectId: project.id, changes, brief: next.brief }
    } catch (err) {
      console.error("[projects] digest failed:", err)
      return null
    } finally {
      this.busy.delete(meetingId)
    }
    }
    const previous = this.chains.get(project.id) ?? Promise.resolve()
    const chained = previous.then(run, run)
    this.chains.set(project.id, chained.catch(() => null))
    return chained
  }

  /** Meetings completed before projects existed, or while a project was not chosen yet. */
  async resumeUnfinished(): Promise<void> {
    if (this.all().items.length === 0) return
    const done = new Set(this.all().items.flatMap((p) => p.meetings.map((m) => m.meetingId)))
    const pending = this.deps.meetings
      .list()
      .filter((m) => m.status === "completed" && !m.localOnly && !done.has(m.id) && m.fullTranscriptText.trim())
      .sort((a, b) => a.startTime - b.startTime)
      .slice(-10)
    for (const m of pending) await this.processMeeting(m.id)
  }

  /** Rebuild the state line from stored digests when a model is reachable again. */
  async rebuildBrief(id: string): Promise<string | null> {
    const project = this.get(id)
    if (!project) return null
    const latest = this.readDigests(id).sort((a, b) => a.at - b.at).slice(-1)[0]
    if (!latest) return null
    project.brief = await this.foldBrief(project, latest)
    this.replace(project)
    this.save(this.all())
    return project.brief
  }

  // ---- what the models see --------------------------------------------------------------------

  /**
   * The block an answer sees: bounded characters, relevance-selected from the project and its
   * repositories. Never the archive.
   */
  contextFor(projectId: string | null, focus: string): string {
    if (!projectId) return ""
    const project = this.get(projectId)
    if (!project) return ""
    // Only what is already built: this runs on every answer and must never spawn git. A missing or
    // stale block is rebuilt in the background for the next answer.
    const extra: { title: string; body: string }[] = []
    const now = Date.now()
    let stale = false
    for (const repo of project.repos.slice(0, 3)) {
      const block = this.repoBlocks.get(repo)
      if (!block || now - block.at > REPO_TTL_MS) stale = true
      // A repo that moved or is not a git checkout contributes nothing.
      if (block?.body) extra.push({ title: `REPOSITORY · ${path.basename(repo)}`, body: block.body })
    }
    if (stale) setImmediate(() => void this.warmRepos(projectId))
    // Only live answers call this: the fast prompt leads, then the (volatile) memory.
    const memory = buildProjectContext(project, { focus, extra })
    const fast = this.fastPromptBlock(projectId)
    return fast ? (memory ? `${fast}

${memory}` : fast) : memory
  }

  /**
   * Builds the repository blocks of a project in the background. Resolves when they are ready;
   * one refresh per repository at a time. Never throws.
   */
  warmRepos(projectId: string, force = false): Promise<void> {
    const project = this.get(projectId)
    if (!project) return Promise.resolve()
    const now = Date.now()
    const jobs = project.repos.slice(0, 3).map((repo) => {
      const current = this.repoBlocks.get(repo)
      if (!force && current && now - current.at <= REPO_TTL_MS) return Promise.resolve()
      const running = this.repoRefresh.get(repo)
      if (running) return running
      const job = new Promise<void>((resolve) => {
        setImmediate(() => {
          try {
            this.repoBlocks.set(repo, repoBlock(repoDigest(repo, Date.now())))
          } catch {
            this.repoBlocks.set(repo, { body: "", branch: null, lastCommit: null, at: Date.now() })
          } finally {
            this.repoRefresh.delete(repo)
            resolve()
          }
        })
      })
      this.repoRefresh.set(repo, job)
      return job
    })
    return Promise.all(jobs).then(() => undefined)
  }

  /** Everything the project knows, for an agent over the bridge. */
  agentView(projectId: string): string {
    const project = this.get(projectId)
    return project ? formatProjectForAgent(project) : ""
  }

  /** The project a name or id points at (exact id, then case-insensitive name); the active one when empty. */
  resolve(ref?: string | null): Project | null {
    const key = (ref ?? "").trim()
    if (!key) {
      const active = this.activeId()
      return active ? this.get(active) : null
    }
    const items = this.all().items
    const found =
      items.find((p) => p.id === key) ??
      items.find((p) => p.name.toLowerCase() === key.toLowerCase()) ??
      items.find((p) => p.name.toLowerCase().startsWith(key.toLowerCase()))
    return found ? structuredClone(found) : null
  }

  /**
   * One project's memory for an agent: bounded lists, live and overturned decisions flagged, and
   * only what the project already stored. A meeting later kept on this computer only loses its
   * line here, and no transcript is ever read.
   */
  memory(ref?: string | null, meetings?: number): ProjectMemory | null {
    const project = this.resolve(ref)
    if (!project) return null
    return projectMemory(project, {
      active: project.id === this.activeId(),
      meetings,
      hideMeeting: (meetingId) => this.deps.meetings.get(meetingId)?.localOnly === true,
      repoInfo: (repo) => {
        const block = this.repoBlocks.get(repo)
        return block && block.body ? { branch: block.branch, lastCommit: block.lastCommit } : null
      }
    })
  }

  // ---- legacy ---------------------------------------------------------------------------------

  /** Carries the old global requests ledger into a project once, so history is not lost. */
  importLedger(view: LedgerView): void {
    const data = this.all()
    if (data.items.length > 0) return
    const project = emptyProject(newId("prj"), "General")
    project.asks = asksFromLedger(view, newId)
    project.brief = fallbackBrief(project)
    project.stats.meetings = project.meetings.length
    data.items.push(project)
    data.activeId = project.id
    this.save(data)
  }

  // ---- internals ------------------------------------------------------------------------------

  private async digest(meeting: Meeting, project: Project): Promise<MeetingDigest | null> {
    const open = project.asks.filter((a) => a.status === "open").map((a) => a.text).slice(0, 25)
    // Live decisions with their ids, so the model can say which one this meeting overturns.
    const decided = liveDecisions(project).slice(0, 25).map((d) => ({ id: d.id, text: d.text }))
    const { text } = await this.deps.llm.chat(
      [
        {
          role: "system",
          content:
            "You keep long-term memory for one project. You reply with JSON only, no prose, no code fences. " +
            this.deps.llm.languageInstruction()
        },
        { role: "user", content: buildDigestPrompt(timedTranscript(meeting), project.name, open, meeting.title, decided) }
      ],
      undefined,
      "requests"
    )
    return parseDigest(text, meeting.id, meeting.startTime, meeting.title)
  }

  /**
   * Fold the new digest into the state line with one small call. If the model is unreachable the
   * deterministic brief is used, so memory never goes blank because of a network error.
   */
  private async foldBrief(project: Project, digest: MeetingDigest, reversed: { old: string; now: string }[] = []): Promise<string> {
    const inForce = liveDecisions(project).slice(0, 8).map((d) => d.text)
    const asks = {
      open: project.asks.filter((a) => a.status === "open").slice(0, 12).map((a) => (a.due ? `${a.text} (due ${a.due})` : a.text)),
      finished: project.asks.filter((a) => a.status !== "open").slice(-12).map((a) => a.text)
    }
    try {
      const { text } = await this.deps.llm.chat(
        [
          { role: "system", content: "You write dense status notes. Reply with the note only, no preamble, no markdown." },
          { role: "user", content: buildFoldPrompt(project.name, project.brief, digest, reversed, inForce, asks) }
        ],
        undefined,
        "requests"
      )
      const clean = text.trim().replace(/^["'`]+|["'`]+$/g, "").replace(/[\u202f\u2009\u200a]/g, " ").replace(/\u2011/g, "-")
      if (clean.length > 40) return clean.slice(0, BRIEF_MAX)
    } catch (err) {
      console.error("[projects] brief fold failed, keeping a deterministic brief:", err)
    }
    return fallbackBrief(project)
  }

  private readonly digestFile = (id: string): string => path.join(this.dir, "projects", `${id}.ndjson`)

  private appendDigest(projectId: string, digest: MeetingDigest): void {
    try {
      const file = this.digestFile(projectId)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.appendFileSync(file, `${JSON.stringify(digest)}\n`)
    } catch (err) {
      console.error("[projects] failed to append digest:", err)
    }
  }

  /** Newest digests, reading only the tail of a file that may be years long. */
  private readDigests(projectId: string): MeetingDigest[] {
    const file = this.digestFile(projectId)
    try {
      if (!fs.existsSync(file)) return []
      const size = fs.statSync(file).size
      const start = Math.max(0, size - DIGEST_TAIL_BYTES)
      const fd = fs.openSync(file, "r")
      const buffer = Buffer.alloc(size - start)
      fs.readSync(fd, buffer, 0, buffer.length, start)
      fs.closeSync(fd)
      const text = buffer.toString("utf8")
      const lines = text.split("\n")
      if (start > 0) lines.shift() // a partial first line
      const byMeeting = new Map<string, MeetingDigest>()
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed) as MeetingDigest
          if (parsed?.meetingId) byMeeting.set(parsed.meetingId, parsed)
        } catch {
          /* one corrupt line must not lose the rest */
        }
      }
      return [...byMeeting.values()]
    } catch (err) {
      console.error("[projects] failed to read digests:", err)
      return []
    }
  }

  private all(): ProjectsFile {
    if (this.data) return this.data
    try {
      const raw = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : null
      const items = Array.isArray(raw?.items)
        ? (raw.items as unknown[]).map(normalizeProject).filter((p): p is Project => Boolean(p))
        : []
      this.data = {
        version: 1,
        activeId: typeof raw?.activeId === "string" ? raw.activeId : null,
        updatedAt: typeof raw?.updatedAt === "number" ? raw.updatedAt : 0,
        items
      }
    } catch (err) {
      console.error("[projects] failed to read projects:", err)
      this.data = { version: 1, activeId: null, updatedAt: 0, items: [] }
    }
    return this.data
  }

  private mutable(id: string): Project | null {
    return this.all().items.find((p) => p.id === id) ?? null
  }

  private replace(project: Project): void {
    const data = this.all()
    const index = data.items.findIndex((p) => p.id === project.id)
    if (index >= 0) data.items[index] = project
    else data.items.push(project)
  }

  private save(data: ProjectsFile, quiet = false): void {
    data.updatedAt = Date.now()
    this.data = data
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
      fs.renameSync(tmp, this.file)
    } catch (err) {
      console.error("[projects] failed to write projects:", err)
    }
    if (!quiet) this.emit("changed", this.list())
  }
}

/** What one repository adds to an answer: branch, last commits, top-level layout, README opening. */
export function repoBlock(digest: RepoDigest, now = Date.now()): RepoBlock {
  if (!digest.git) return { body: "", branch: null, lastCommit: null, at: now }
  const lines: string[] = [`Branch: ${digest.branch ?? "(detached)"}`]
  if (digest.commits?.length) lines.push("Recent commits:", ...digest.commits.slice(0, 5).map((c) => `  ${c}`))
  const top = [...new Set((digest.files ?? []).map((f) => (f.includes("/") ? `${f.split("/")[0]}/` : f)))]
  if (top.length > 0) lines.push(`Layout: ${top.slice(0, 15).join(" ")}`)
  const readme = (digest.readme ?? "").split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).filter(Boolean).slice(0, 3).join(" ")
  if (readme) lines.push(`README: ${readme.slice(0, 200)}`)
  // Cut on a line boundary, never mid-commit.
  let body = ""
  for (const line of lines) {
    if (body.length + line.length + 1 > REPO_BLOCK_MAX) break
    body = body ? `${body}\n${line}` : line
  }
  return { body, branch: digest.branch ?? null, lastCommit: digest.commits?.[0] ?? null, at: now }
}
