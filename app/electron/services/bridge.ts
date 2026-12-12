// The local agent bridge: a small HTTP API on 127.0.0.1 that Meetmax's MCP server (mcp/) talks to.
//
// Screen-share hiding is deliberately out of reach of this file. It never imports or receives a window
// manager or a BrowserWindow and never calls setContentProtection: everything it serves comes from the
// injected services below, so the guard in WindowManager stays untouched by design.

import fs, { statSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { randomBytes, timingSafeEqual } from "node:crypto"
import {
  BRIDGE_TOKEN_BYTES,
  DEFAULT_BRIDGE_PORT,
  type AgentPushPayload,
  type BridgeHealth,
  type BridgeJob,
  type BridgeStatus,
  type MeetingSnapshot,
  type MeetingSummary
} from "../../shared/bridge"
import { MEMORY_LIMITS, type ProjectMemory, type ProjectSummary } from "../../shared/projects"
import type { LedgerView, RequestUserStatus } from "../../shared/requests"
import type { ChatMessage, Meeting, SessionState, Settings } from "../../shared/types"
import { AgentError, defaultExec, type AgentsStore, type AskMode, type AskResult, type Exec } from "./agents"
import { AskJobs } from "./jobs"
import type { Logger } from "./logger"
import { transcriptText } from "./transcriptFiles"
import { formatDigest, repoDigest } from "./repo"

const HOST = "127.0.0.1"
/** The longest a job poll may hold the connection open. */
const MAX_JOB_WAIT_MS = 120_000
/** A start that failed because every port was busy is worth retrying: another app may be quitting. */
const START_RETRIES = 3
const START_RETRY_MS = 5_000
const MAX_BODY_BYTES = 1024 * 1024
/** How many ports above the configured one are tried when it is taken. */
const PORT_RETRIES = 5
const MAX_ANSWERS = 20
const SNIPPET_RADIUS = 80
const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_LIMIT = 100
/** The most meeting lines one project-memory call returns. */
const MAX_PROJECT_MEETINGS = MEMORY_LIMITS.maxMeetings

export interface BridgeDeps {
  settings: { get(): Pick<Settings, "bridgeEnabled" | "bridgePort" | "prompts" | "activePromptId"> }
  session: { state(): Pick<SessionState, "status" | "startedAt">; transcriptText(): string }
  meetings: { list(): Meeting[] }
  agents: AgentsStore
  /** The requests ledger: what the other side asked the user to do, across meetings. */
  requests?: {
    view(): LedgerView
    setStatus(id: string, status: RequestUserStatus): LedgerView | null
    text(): string
  }
  /**
   * Project memory, read-only: what each project stored from its digested meetings. Meetings kept on
   * this computer were never digested, so they add nothing here; the voice profile is never part of it.
   */
  projects?: {
    list(): ProjectSummary[]
    activeId(): string | null
    memory(ref?: string | null, meetings?: number): ProjectMemory | null
  }
  /** Where the questions and answers of the live conversation come from; without it snapshots carry none. */
  chat?: { getHistory(): ChatMessage[] }
  /**
   * The voice profile, for agents: agentText() is empty unless the user turned on "Let agents read
   * the profile", so with the switch off nothing of it crosses the bridge.
   */
  voice?: { agentText(): string }
  logger: Pick<Logger, "info" | "warn" | "error" | "debug">
  version: string
  pid: number
  /** The discovery file MCP clients read (url + token), mode 0600. */
  file: string
  /** A second copy of the discovery file, e.g. in the app's own data folder. */
  mirrorFile?: string
  /** Runs agent commands; injectable for tests. */
  exec?: Exec
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

interface RouteContext {
  params: string[]
  query: URLSearchParams
  body: unknown
}

interface Route {
  method: "GET" | "POST"
  pattern: RegExp
  run(ctx: RouteContext): unknown
}

export class AgentBridge {
  private server: http.Server | null = null
  private token = ""
  /** The port in use, or the configured one while stopped. */
  private port: number
  /** The configured port the running server was started from (it may have moved upward). */
  private requestedPort = 0
  private lastRequestAt: number | null = null
  /** Failed starts in a row, so a retry loop always ends. */
  private startRetries = 0
  /** Questions asked in the background, so a client never has to wait on a slow agent. */
  private readonly jobs = new AskJobs()
  /** start, stop and apply never overlap. */
  private queue: Promise<unknown> = Promise.resolve()
  private readonly routes: Route[]

  constructor(private readonly deps: BridgeDeps) {
    this.port = configuredPort(deps.settings.get())
    this.routes = this.buildRoutes()
  }

  /** Binds the server and writes the discovery file. Throws when no port is free. */
  start(): Promise<void> {
    return this.enqueue(() => this.doStart())
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.doStop())
  }

  /** Makes the server match the settings: on or off, and on the configured port. Never throws; failures are logged. */
  apply(): Promise<void> {
    return this.enqueue(async () => {
      const s = this.deps.settings.get()
      try {
        if (!s.bridgeEnabled) return await this.doStop()
        if (this.server && configuredPort(s) !== this.requestedPort) await this.doStop()
        if (!this.server) await this.doStart()
      } catch (err) {
        this.deps.logger.warn("bridge", `could not start: ${(err as Error).message}`)
        if (!this.deps.settings.get().bridgeEnabled || this.startRetries >= START_RETRIES) return
        this.startRetries += 1
        const timer = setTimeout(() => {
          this.startRetries -= 1
          void this.apply()
        }, START_RETRY_MS * this.startRetries)
        timer.unref?.()
      }
    })
  }

  status(): BridgeStatus {
    const running = Boolean(this.server?.listening)
    return {
      enabled: this.deps.settings.get().bridgeEnabled,
      running,
      url: running ? this.url() : null,
      port: this.port,
      agents: this.deps.agents.list().length,
      meetingsSaved: this.deps.meetings.list().length,
      lastRequestAt: this.lastRequestAt,
      tokenFile: this.deps.file
    }
  }

  /** Questions running or waiting right now, for the panel. */
  runningJobs(): BridgeJob[] {
    return this.jobs.list().map(({ id, agentId, state, startedAt, queuedAt }) => ({
      id,
      agentId,
      state: state === "queued" ? "queued" : "running",
      startedAt,
      queuedAt
    }))
  }

  /** A new token takes effect at once, even for a running server. Returns the URL, never the token. */
  rotateToken(): string {
    this.token = newToken()
    this.writeDiscovery()
    return this.url()
  }

  /** The meeting as the MCP server sees it. `current` is never null (idle gives an empty snapshot); `last` is null with no saved meeting. */
  snapshot(scope: "current" | "last"): MeetingSnapshot | null {
    const prompt = this.activePrompt()
    const base = { notes: prompt?.notes ?? "", instructions: prompt?.content ?? "" }
    if (scope === "last") {
      const meeting = this.lastMeeting()
      if (!meeting) return null
      return {
        ...base,
        id: meeting.id,
        title: meeting.title,
        status: "finished",
        startedAt: iso(meeting.startTime),
        endedAt: meeting.endTime > 0 ? iso(meeting.endTime) : null,
        transcript: meeting.fullTranscriptText ?? "",
        transcriptChars: (meeting.fullTranscriptText ?? "").length,
        answers: this.answers(meeting.startTime, meeting.endTime > 0 ? meeting.endTime : Date.now())
      }
    }
    const state = this.deps.session.state()
    if (state.status === "idle") {
      return { ...base, id: "", title: "", status: "idle", startedAt: null, endedAt: null, transcript: "", transcriptChars: 0, answers: [] }
    }
    const transcript = this.deps.session.transcriptText()
    return {
      ...base,
      id: `live_${state.startedAt ?? 0}`,
      title: titleOf(transcript),
      status: state.status === "paused" ? "paused" : "recording",
      startedAt: state.startedAt ? iso(state.startedAt) : null,
      endedAt: null,
      transcript,
      transcriptChars: transcript.length,
      answers: this.answers(state.startedAt ?? 0, Date.now())
    }
  }

  /** Newest first; the query is a case-insensitive substring of the title or the transcript. */
  searchMeetings(query: string, limit: number): MeetingSummary[] {
    const needle = query.trim().toLowerCase()
    const cap = Math.min(Math.max(Math.floor(limit) || DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT)
    const out: MeetingSummary[] = []
    for (const m of [...this.deps.meetings.list()].sort((a, b) => b.startTime - a.startTime)) {
      const text = m.fullTranscriptText ?? ""
      if (needle && !`${m.title}\n${text}`.toLowerCase().includes(needle)) continue
      out.push({
        id: m.id,
        title: m.title,
        startedAt: iso(m.startTime),
        endedAt: m.endTime > 0 ? iso(m.endTime) : null,
        chars: text.length,
        snippet: snippetOf(text, needle)
      })
      if (out.length >= cap) break
    }
    return out
  }

  pushTo(agentId: string, payload: AgentPushPayload): Promise<{ delivered: string[] }> {
    return this.deps.agents.push(agentId, payload, this.exec())
  }

  askAgent(
    agentId: string,
    prompt: string,
    timeoutMs?: number,
    cwd?: string,
    mode?: AskMode,
    onPartial?: (text: string) => void
  ): Promise<AskResult> {
    return this.deps.agents.ask(agentId, prompt, this.exec(), timeoutMs, cwd, mode, onPartial)
  }

  /** Delivers to the named agent, or to every agent set to auto-share when none is named. */
  async share(payload: AgentPushPayload, agentId?: string): Promise<{ delivered: string[] }> {
    const targets = agentId ? [agentId] : this.deps.agents.list().filter((a) => a.autoShare).map((a) => a.id)
    const delivered = new Set<string>()
    for (const id of targets) for (const kind of (await this.pushTo(id, payload)).delivered) delivered.add(kind)
    return { delivered: [...delivered] }
  }

  /**
   * Pushes a meeting that just finished to every agent set to auto-share. Called from the session's `onFinished`,
   * so an agent's memory file already has the meeting when the next one starts. A meeting kept on this computer
   * only is never shared: that setting promises it is not sent anywhere, agents included.
   */
  async shareMeeting(meeting: Meeting): Promise<{ delivered: string[]; skipped?: string }> {
    if (meeting.localOnly) {
      this.deps.logger.info("bridge", "meeting kept local, not shared with agents")
      return { delivered: [], skipped: "kept local" }
    }
    const text = transcriptText(meeting).trim()
    if (!text) return { delivered: [] }
    const payload: AgentPushPayload = {
      transcript: text,
      title: meeting.title,
      startedAt: iso(meeting.startTime),
      ...(meeting.endTime > 0 ? { endedAt: iso(meeting.endTime) } : {})
    }
    return this.share(payload)
  }

  /** The running meeting, else the last saved one, as a push payload; null when there is neither. */
  currentPayload(): AgentPushPayload | null {
    const live = this.snapshot("current")
    const snap = live && live.status !== "idle" && live.transcript.trim() ? live : this.snapshot("last")
    if (!snap || !snap.transcript.trim()) return null
    return { transcript: snap.transcript, title: snap.title, ...(snap.startedAt ? { startedAt: snap.startedAt } : {}), ...(snap.endedAt ? { endedAt: snap.endedAt } : {}) }
  }

  // --- lifecycle -----------------------------------------------------------------------------------------

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async doStart(): Promise<void> {
    if (this.server) return
    if (!this.token) this.token = this.loadToken()
    const base = configuredPort(this.deps.settings.get())
    this.requestedPort = base
    let lastError: unknown = null
    for (let i = 0; i <= PORT_RETRIES && base + i <= 65535; i++) {
      try {
        this.server = await this.listen(base + i)
        this.port = base + i
        this.writeDiscovery()
        this.startRetries = 0
        this.deps.logger.info("bridge", `listening on ${this.url()}`)
        return
      } catch (err) {
        lastError = err
        if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") break
      }
    }
    throw new Error(`no free port from ${base}: ${(lastError as Error)?.message ?? "unknown error"}`)
  }

  private async doStop(): Promise<void> {
    this.jobs.dispose()
    const server = this.server
    if (!server) return
    this.server = null
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // Keep-alive connections would hold the port open.
      server.closeAllConnections()
    })
    this.port = configuredPort(this.deps.settings.get())
    this.deps.logger.info("bridge", "stopped")
  }

  private listen(port: number): Promise<http.Server> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handle(req, res))
      server.once("error", reject)
      server.listen({ port, host: HOST, exclusive: true }, () => {
        server.off("error", reject)
        server.on("error", (err) => this.deps.logger.error("bridge", `server error: ${err.message}`))
        resolve(server)
      })
    })
  }

  private url(): string {
    return `http://${HOST}:${this.port}`
  }

  // --- token and discovery file ----------------------------------------------------------------------------

  private loadToken(): string {
    for (const file of [this.deps.file, this.deps.mirrorFile]) {
      if (!file) continue
      try {
        const token = (JSON.parse(fs.readFileSync(file, "utf8")) as { token?: unknown }).token
        if (typeof token === "string" && /^[0-9a-f]{32,}$/i.test(token)) return token
      } catch {
        // missing or unreadable: make a new one
      }
    }
    return newToken()
  }

  private writeDiscovery(): void {
    const body = JSON.stringify({ url: this.url(), token: this.token, app: "meetmax", version: this.deps.version, pid: this.deps.pid }, null, 2)
    for (const file of [this.deps.file, this.deps.mirrorFile]) {
      if (!file) continue
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        const tmp = `${file}.tmp`
        fs.writeFileSync(tmp, body, { mode: 0o600 })
        if (process.platform !== "win32") fs.chmodSync(tmp, 0o600)
        fs.renameSync(tmp, file)
      } catch (err) {
        this.deps.logger.error("bridge", `could not write ${path.basename(file)}: ${(err as Error).message}`)
      }
    }
  }

  // --- requests ----------------------------------------------------------------------------------------------

  private authorized(req: http.IncomingMessage): boolean {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")
    if (!match || !this.token) return false
    const given = Buffer.from(match[1])
    const wanted = Buffer.from(this.token)
    return given.length === wanted.length && timingSafeEqual(given, wanted)
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let where = "?"
    try {
      // Unauthenticated callers learn nothing, not even which paths exist.
      if (!this.authorized(req)) return send(res, 401, { error: "Unauthorized" })
      this.lastRequestAt = Date.now()
      const method = req.method ?? "GET"
      const url = new URL(req.url ?? "/", `http://${HOST}`)
      where = `${method} ${url.pathname}`

      const onPath = this.routes.filter((r) => r.pattern.test(url.pathname))
      if (onPath.length === 0) throw new HttpError(404, "Not found")
      const route = onPath.find((r) => r.method === method)
      if (!route) return send(res, 405, { error: "Method not allowed" }, { Allow: onPath.map((r) => r.method).join(", ") })

      const params = (route.pattern.exec(url.pathname) ?? []).slice(1).map(decodeParam)
      const body = route.method === "POST" ? await readJson(req) : undefined
      send(res, 200, await route.run({ params, query: url.searchParams, body }))
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message })
      // The message only: a request body can hold a transcript.
      this.deps.logger.error("bridge", `${where} failed: ${err instanceof Error ? err.message : String(err)}`)
      send(res, 500, { error: err instanceof AgentError ? err.message : "Internal error" })
    }
  }

  private buildRoutes(): Route[] {
    const agent = (id: string) => {
      if (!this.deps.agents.get(id)) throw new HttpError(404, "Unknown agent")
      return id
    }
    return [
      { method: "GET", pattern: /^\/health$/, run: () => this.health() },
      { method: "GET", pattern: /^\/meeting\/current$/, run: () => this.snapshot("current") },
      {
        method: "GET",
        pattern: /^\/meeting\/last$/,
        run: () => this.snapshot("last") ?? fail(404, "No saved meetings yet")
      },
      {
        method: "GET",
        pattern: /^\/meetings$/,
        run: ({ query }) => ({ meetings: this.searchMeetings(query.get("q") ?? "", Number.parseInt(query.get("limit") ?? "", 10)) })
      },
      { method: "GET", pattern: /^\/agents$/, run: () => ({ agents: this.deps.agents.list() }) },
      {
        method: "GET",
        pattern: /^\/requests$/,
        run: () => {
          const requests = this.deps.requests
          if (!requests) throw new HttpError(503, "Requests tracking is not available in this build")
          return { view: requests.view(), text: requests.text() }
        }
      },
      {
        method: "POST",
        pattern: /^\/requests\/([^/]+)\/status$/,
        run: ({ params, body }) => {
          const requests = this.deps.requests
          if (!requests) throw new HttpError(503, "Requests tracking is not available in this build")
          const status = object(body).status
          if (status !== "open" && status !== "done" && status !== "dropped") {
            throw new HttpError(400, "status must be open, done or dropped")
          }
          const view = requests.setStatus(String(params[0]), status)
          if (!view) throw new HttpError(404, "Unknown request")
          return { view, text: requests.text() }
        }
      },
      {
        method: "GET",
        pattern: /^\/projects$/,
        run: () => {
          const projects = this.projectsDep()
          const activeId = projects.activeId()
          return { activeId, projects: projects.list().map((p) => ({ ...p, active: p.id === activeId })) }
        }
      },
      {
        method: "GET",
        pattern: /^\/projects\/memory$/,
        run: ({ query }) => {
          const projects = this.projectsDep()
          const ref = (query.get("project") ?? "").trim()
          if (ref.length > 120) throw new HttpError(400, "project must be a name or id of at most 120 characters")
          const raw = query.get("meetings")
          const meetings = raw === null || raw === "" ? undefined : Number(raw)
          if (meetings !== undefined && (!Number.isInteger(meetings) || meetings < 1 || meetings > MAX_PROJECT_MEETINGS)) {
            throw new HttpError(400, `meetings must be a whole number from 1 to ${MAX_PROJECT_MEETINGS}`)
          }
          const memory = projects.memory(ref || null, meetings)
          if (!memory) throw new HttpError(404, ref ? `Unknown project: ${ref}` : "No projects yet")
          return { memory }
        }
      },
      {
        method: "GET",
        pattern: /^\/voice$/,
        run: () => {
          if (!this.deps.voice) throw new HttpError(503, "Voice matching is not available in this build")
          const profile = this.deps.voice.agentText()
          return profile ? { shared: true, profile } : { shared: false }
        }
      },
      {
        method: "GET",
        pattern: /^\/repo\/digest$/,
        run: ({ query }) => {
          const cwd = query.get("cwd") ?? process.env.MEETMAX_AGENT_CWD ?? os.homedir()
          const digest = repoDigest(cwd)
          return { digest, text: formatDigest(digest) }
        }
      },
      {
        method: "POST",
        pattern: /^\/agents\/([^/]+)\/push$/,
        run: async ({ params, body }) => {
          const id = agent(params[0])
          return { ...(await this.pushTo(id, pushPayload(body))), agent: id }
        }
      },
      {
        method: "POST",
        pattern: /^\/agents\/([^/]+)\/ask$/,
        run: async ({ params, body }) => {
          const id = agent(params[0])
          const b = object(body)
          if (typeof b.prompt !== "string" || !b.prompt.trim()) throw new HttpError(400, "prompt is required")
          if (b.timeoutMs !== undefined && (typeof b.timeoutMs !== "number" || !Number.isFinite(b.timeoutMs))) throw new HttpError(400, "timeoutMs must be a number")
          if (b.async !== undefined && typeof b.async !== "boolean") throw new HttpError(400, "async must be true or false")
          const prompt = b.prompt
          const cwd = askCwd(b.cwd)
          const mode = askMode(b.mode)
          const ask = (onPartial?: (text: string) => void) =>
            this.askAgent(id, prompt, b.timeoutMs as number | undefined, cwd, mode, onPartial)
          return b.async === true ? this.jobs.submit(id, ask) : ask()
        }
      },
      { method: "GET", pattern: /^\/agents\/jobs$/, run: () => ({ jobs: this.jobs.list() }) },
      {
        method: "GET",
        pattern: /^\/agents\/jobs\/([^/]+)$/,
        run: async ({ params, query }) => {
          const id = String(params[0])
          if (!this.jobs.get(id)) throw new HttpError(404, "Unknown job")
          const raw = query.get("waitMs")
          const ms = raw === null ? 0 : Number(raw)
          if (!Number.isFinite(ms) || ms < 0 || ms > MAX_JOB_WAIT_MS) throw new HttpError(400, `waitMs must be a number from 0 to ${MAX_JOB_WAIT_MS}`)
          return { job: ms > 0 ? await this.jobs.wait(id, ms) : this.jobs.get(id) }
        }
      },
      {
        method: "POST",
        pattern: /^\/meeting\/memory$/,
        run: async ({ body }) => {
          const b = object(body)
          if (b.agentId !== undefined && typeof b.agentId !== "string") throw new HttpError(400, "agentId must be a string")
          return this.share(pushPayload(body), b.agentId === undefined ? undefined : agent(b.agentId))
        }
      }
    ]
  }

  private projectsDep(): NonNullable<BridgeDeps["projects"]> {
    if (!this.deps.projects) throw new HttpError(503, "Projects are not available in this build")
    return this.deps.projects
  }

  private health(): BridgeHealth {
    const meeting = this.snapshot("current")!
    return {
      app: "meetmax",
      version: this.deps.version,
      pid: this.deps.pid,
      meeting: { status: meeting.status, id: meeting.id, title: meeting.title },
      agents: this.deps.agents.list().length
    }
  }

  // --- data ------------------------------------------------------------------------------------------------------

  private exec(): Exec {
    return this.deps.exec ?? defaultExec
  }

  private activePrompt() {
    const { prompts, activePromptId } = this.deps.settings.get()
    return prompts.find((p) => p.id === activePromptId) ?? prompts[0]
  }

  private lastMeeting(): Meeting | null {
    return [...this.deps.meetings.list()].sort((a, b) => b.startTime - a.startTime)[0] ?? null
  }

  /** Each reply of the assistant with the question before it; errors are not answers. Last 20, oldest first. */
  private answers(from: number, to: number): MeetingSnapshot["answers"] {
    const out: MeetingSnapshot["answers"] = []
    let question = ""
    for (const m of this.deps.chat?.getHistory() ?? []) {
      if (m.role === "user") question = m.text
      else if (m.kind !== "error" && m.timestamp >= from && m.timestamp <= to) out.push({ question, answer: m.text, at: iso(m.timestamp) })
    }
    return out.slice(-MAX_ANSWERS)
  }
}

/** Where mcp/server.mjs lives: next to the app folder in a checkout, in resources/ when packaged. */
export function resolveMcpServer(
  appPath: string,
  resourcesPath: string | undefined,
  exists: (file: string) => boolean = fs.existsSync
): { path: string | null; guess: string } {
  const candidates = [path.resolve(appPath, "..", "mcp", "server.mjs")]
  if (resourcesPath) candidates.push(path.join(resourcesPath, "mcp", "server.mjs"))
  return { path: candidates.find(exists) ?? null, guess: candidates[0] }
}

function configuredPort(s: Pick<Settings, "bridgePort">): number {
  return Number.isInteger(s.bridgePort) && s.bridgePort >= 1024 && s.bridgePort <= 65535 ? s.bridgePort : DEFAULT_BRIDGE_PORT
}

function newToken(): string {
  return randomBytes(BRIDGE_TOKEN_BYTES).toString("hex")
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function fail(status: number, message: string): never {
  throw new HttpError(status, message)
}

function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new HttpError(400, "Bad path")
  }
}

/** A few words from the opening of the transcript; a live meeting has no saved title yet. */
function titleOf(transcript: string): string {
  const first = transcript.replace(/^(You|Them|Speaker \d+): /, "").split(/[.!?\n]/)[0].trim()
  if (!first) return "Live meeting"
  return first.length > 60 ? `${first.slice(0, 57).trimEnd()}…` : first
}

/** ±80 characters around the first hit in the transcript; the start of the transcript when it is only in the title. */
function snippetOf(text: string, needle: string): string {
  const at = needle ? text.toLowerCase().indexOf(needle) : -1
  if (at < 0) return squash(text.slice(0, SNIPPET_RADIUS * 2))
  const from = Math.max(0, at - SNIPPET_RADIUS)
  const to = Math.min(text.length, at + needle.length + SNIPPET_RADIUS)
  return `${from > 0 ? "…" : ""}${squash(text.slice(from, to))}${to < text.length ? "…" : ""}`
}

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function askMode(value: unknown): AskMode | undefined {
  if (value === undefined) return undefined
  if (value === "quick" || value === "detailed" || value === "both") return value
  throw new HttpError(400, "mode must be quick, detailed or both")
}

/** An optional working directory for an agent run: absolute, existing, and a directory. */
function askCwd(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new HttpError(400, "cwd must be an absolute path")
  let isDir = false
  try {
    isDir = statSync(value).isDirectory()
  } catch {
    throw new HttpError(400, "cwd does not exist")
  }
  if (!isDir) throw new HttpError(400, "cwd must be a directory")
  return value
}

function object(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "The body must be a JSON object")
  return body as Record<string, unknown>
}

function pushPayload(body: unknown): AgentPushPayload {
  const b = object(body)
  if (typeof b.transcript !== "string" || !b.transcript.trim()) throw new HttpError(400, "transcript is required")
  const optional = (key: "notes" | "title" | "startedAt" | "endedAt") => {
    const value = b[key]
    if (value === undefined || value === null) return undefined
    if (typeof value !== "string") throw new HttpError(400, `${key} must be a string`)
    return value
  }
  const out: AgentPushPayload = { transcript: b.transcript }
  for (const key of ["notes", "title", "startedAt", "endedAt"] as const) {
    const value = optional(key)
    if (value !== undefined) out[key] = value
  }
  return out
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase()
  if (type !== "application/json") return Promise.reject(new HttpError(415, "Content-Type must be application/json"))
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) tooLarge = true
      else chunks.push(chunk)
    })
    req.on("error", reject)
    req.on("end", () => {
      if (tooLarge) return reject(new HttpError(413, "The request body is larger than 1 MB"))
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")))
      } catch {
        reject(new HttpError(400, "The request body is not valid JSON"))
      }
    })
  })
}

/** No CORS headers, on purpose: a web page must not be able to read these responses. */
function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    ...headers
  })
  res.end(text)
}
