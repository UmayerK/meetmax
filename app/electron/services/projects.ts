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
  normalizeProject,
  parseDigest,
  type MeetingDigest,
  type Project,
  type ProjectChange,
  type ProjectSummary,
  type ProjectView
} from "../../shared/projects"
import type { LedgerView } from "../../shared/requests"
import { formatDigest, repoDigest } from "./repo"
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
    return this.list()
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
      if (!digest) return null
      // Another meeting may have finished while the model was answering; fold into what is on
      // disk now, not into the copy this call read before the await.
      const current = this.get(project.id) ?? project
      const { project: next, changes } = applyDigest(current, digest, newId)
      next.stats.hours = Math.round(((project.stats.hours || 0) + Math.max(0, meeting.duration) / 3_600_000) * 100) / 100
      next.brief = await this.foldBrief(next, digest)
      this.replace(next)
      if (!this.readDigests(project.id).some((d) => d.meetingId === digest.meetingId)) {
        this.appendDigest(project.id, digest)
      }
      this.save(this.all())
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
    const extra: { title: string; body: string }[] = []
    for (const repo of project.repos.slice(0, 3)) {
      try {
        const digest = formatDigest(repoDigest(repo))
        if (digest) extra.push({ title: `REPOSITORY · ${path.basename(repo)}`, body: digest.slice(0, 700) })
      } catch {
        /* a repo that moved or is not a git checkout contributes nothing */
      }
    }
    return buildProjectContext(project, { focus, extra })
  }

  /** Everything the project knows, for an agent over the bridge. */
  agentView(projectId: string): string {
    const project = this.get(projectId)
    return project ? formatProjectForAgent(project) : ""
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
    const { text } = await this.deps.llm.chat(
      [
        {
          role: "system",
          content:
            "You keep long-term memory for one project. You reply with JSON only, no prose, no code fences. " +
            this.deps.llm.languageInstruction()
        },
        { role: "user", content: buildDigestPrompt(timedTranscript(meeting), project.name, open, meeting.title) }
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
  private async foldBrief(project: Project, digest: MeetingDigest): Promise<string> {
    try {
      const { text } = await this.deps.llm.chat(
        [
          { role: "system", content: "You write dense status notes. Reply with the note only, no preamble, no markdown." },
          { role: "user", content: buildFoldPrompt(project.name, project.brief, digest) }
        ],
        undefined,
        "requests"
      )
      const clean = text.trim().replace(/^["'`]+|["'`]+$/g, "")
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
