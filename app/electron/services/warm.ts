import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFile, spawn } from "node:child_process"
import { launchFailure, resolveLaunch } from "./launch"
import type { AgentRecord } from "../../shared/bridge"
import { AgentError, argQuestion } from "./agents"

/**
 * Long-lived agent processes, so the second question of a meeting does not pay again for what the first one
 * already did: loading the CLI, the model's cached system prompt, and the conversation so far.
 *
 * Measured on this machine, one-word answer, real Claude Code through the app's own flags:
 *   one-shot 2.8 s per question; warm process 4.3 s for the first turn, then 1.6 s and 1.5 s.
 * Codex speaks its app-server JSON-RPC protocol and keeps the thread; Hermes has no resident mode, so it is
 * kept warm the only way the CLI allows: `--resume <session-id>` with the id read back from `--usage-file`.
 */

export interface WarmAskOptions {
  cwd?: string
  timeoutMs: number
  /** Called with the answer so far as it streams; the panel and job API show it before the turn ends. */
  onPartial?: (text: string) => void
}

export interface WarmChild {
  stdin: { write(chunk: string): boolean; end(): void } | null
  stdout: { on(event: "data", cb: (data: Buffer | string) => void): unknown } | null
  stderr: { on(event: "data", cb: (data: Buffer | string) => void): unknown } | null
  on(event: "exit", cb: (code: number | null, signal: string | null) => void): unknown
  on(event: "error", cb: (err: Error) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
}

export type WarmSpawn = (
  cmd: string,
  args: string[],
  opts: { cwd?: string; windowsVerbatimArguments?: boolean; windowsHide?: boolean }
) => WarmChild

export const defaultWarmSpawn: WarmSpawn = (cmd, args, opts) => {
  const launch = resolveLaunch(cmd, args)
  return spawn(launch.file, launch.args, {
    cwd: opts.cwd ?? process.env.MEETMAX_AGENT_CWD ?? os.homedir(),
    windowsVerbatimArguments: launch.verbatim,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  }) as unknown as WarmChild
}

const IDLE_MS = 10 * 60_000
const MAX_LIVE = 3
const STDERR_TAIL = 400
const MAX_TEXT = 16_000
/** Past this the conversation is re-sent every turn and the warm start costs more than it saves. */
const CONTEXT_LIMIT = 180_000
const USAGE_FILE_MAX_AGE_MS = 60_000

interface Turn {
  text: string
  resolve: (text: string) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
  onPartial?: (text: string) => void
}

interface Live {
  child: WarmChild
  kind: "claude" | "codex"
  buf: string
  stderr: string
  lastUsed: number
  turn: Turn | null
  /** Codex: JSON-RPC id space. */
  nextId: number
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>
  /** Codex: the thread this process is answering in. */
  threadId: string | null
  ready: Promise<void> | null
  contextTokens: number
}

interface HermesState {
  sessionId: string | null
  /** Whether this Hermes build accepts `--in <dir>` (its gateway CLI needs it once a session exists). */
  supportsIn: boolean | null
}

export interface WarmSessionsOptions {
  spawn?: WarmSpawn
  idleMs?: number
  now?: () => number
}

export class WarmSessions {
  private readonly live = new Map<string, Live>()
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly hermes = new Map<string, HermesState>()
  private readonly spawner: WarmSpawn
  private readonly idleMs: number
  private readonly now: () => number
  private reaper: NodeJS.Timeout | null

  constructor(options: WarmSessionsOptions = {}) {
    this.spawner = options.spawn ?? defaultWarmSpawn
    this.idleMs = options.idleMs ?? IDLE_MS
    this.now = options.now ?? Date.now
    this.reaper = null
  }

  /** Answers one question on the agent's live session, starting it if needed. Turns are serialised per agent. */
  async ask(agent: AgentRecord, question: string, opts: WarmAskOptions): Promise<string> {
    this.armReaper()
    const previous = this.chains.get(agent.id) ?? Promise.resolve()
    const run = previous.then(
      () => this.turn(agent, question, opts),
      () => this.turn(agent, question, opts)
    )
    this.chains.set(
      agent.id,
      run.catch(() => {})
    )
    try {
      return await run
    } catch (err) {
      // A broken session must never poison the next question: the caller falls back to one-shot.
      this.kill(agent.id)
      throw err
    }
  }

  /**
   * Starts an agent's process before anyone asks anything, so the first question of a meeting does not pay the
   * CLI's start-up cost. Only the kinds that really are resident get one; nothing is sent to them.
   */
  prewarm(agents: AgentRecord[], cwd?: string): void {
    for (const agent of agents) {
      if (!agent.warm || agent.kind === "command" || agent.kind === "hermes") continue
      try {
        if (agent.kind === "codex") {
          const live = this.ensureCodex(agent, cwd)
          live.ready ??= this.codexReady(live, cwd)
          void live.ready.catch(() => this.kill(agent.id))
        } else {
          this.ensureClaude(agent, cwd)
        }
      } catch (err) {
        console.warn(`[warm] could not prewarm ${agent.name}: ${(err as Error).message}`)
      }
    }
  }

  /** Drops an agent's process; the next question starts a fresh one. Called when its settings change. */
  reset(agentId: string): void {
    this.kill(agentId)
    this.hermes.delete(agentId)
  }

  close(): void {
    for (const id of [...this.live.keys()]) this.kill(id)
    if (this.reaper) clearInterval(this.reaper)
    this.reaper = null
  }

  private async turn(agent: AgentRecord, question: string, opts: WarmAskOptions): Promise<string> {
    if (agent.kind === "command") throw new AgentError("A plain command has no warm session")
    if (!question.trim()) throw new AgentError("The prompt is empty")
    if (agent.kind === "hermes") return await this.hermesTurn(agent, question, opts)
    if (agent.kind === "codex") return await this.codexTurn(agent, question, opts)
    return await this.claudeTurn(agent, question, opts)
  }

  // --- Claude Code: `-p` with stream-json in and out keeps one process answering every turn. ---

  private async claudeTurn(agent: AgentRecord, question: string, opts: WarmAskOptions): Promise<string> {
    const live = this.ensureClaude(agent, opts.cwd)
    live.lastUsed = this.now()
    const turn = this.openTurn(live, opts.timeoutMs, "Claude Code", opts.onPartial)
    try {
      live.child.stdin?.write(
        JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: question }] } }) + "\n"
      )
    } catch (err) {
      this.closeTurn(live, new AgentError(`Claude Code stopped accepting input: ${(err as Error).message}`))
    }
    const text = await turn
    // The whole conversation rides in every turn; once it is large the fresh start is the cheaper one.
    if (live.contextTokens > CONTEXT_LIMIT) this.kill(agent.id)
    return text
  }

  private ensureClaude(agent: AgentRecord, cwd?: string): Live {
    const existing = this.live.get(agent.id)
    if (existing && existing.kind === "claude") return existing
    this.makeRoom()
    const args = claudeWarmArgs(agent)
    const child = this.spawner(agent.command, args, { ...(cwd ? { cwd } : {}) })
    const live: Live = {
      child,
      kind: "claude",
      buf: "",
      stderr: "",
      lastUsed: this.now(),
      turn: null,
      nextId: 1,
      pending: new Map(),
      threadId: null,
      ready: null,
      contextTokens: 0
    }
    this.live.set(agent.id, live)
    child.stdout?.on("data", (data) => this.onClaudeData(agent.id, live, data.toString()))
    child.stderr?.on("data", (data) => {
      live.stderr = (live.stderr + data.toString()).slice(-STDERR_TAIL * 4)
    })
    child.on("exit", () => {
      if (this.live.get(agent.id) === live) this.live.delete(agent.id)
      this.closeTurn(live, new AgentError(`Claude Code exited${live.stderr.trim() ? `: ${live.stderr.trim().slice(-STDERR_TAIL)}` : ""}`))
    })
    child.on("error", (err) => {
      if (this.live.get(agent.id) === live) this.live.delete(agent.id)
      this.closeTurn(live, new AgentError(`Claude Code could not start: ${err.message}`))
    })
    return live
  }

  private onClaudeData(agentId: string, live: Live, chunk: string): void {
    live.buf += chunk
    let index: number
    while ((index = live.buf.indexOf("\n")) >= 0) {
      const line = live.buf.slice(0, index).trim()
      live.buf = live.buf.slice(index + 1)
      if (!line) continue
      let message: Record<string, unknown>
      try {
        message = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      const type = message.type
      if (type === "stream_event") {
        const event = message.event as Record<string, unknown> | undefined
        if (event?.type === "content_block_delta") {
          const delta = event.delta as Record<string, unknown> | undefined
          if (delta?.type === "text_delta" && typeof delta.text === "string" && live.turn) {
            live.turn.text += delta.text
            live.turn.onPartial?.(live.turn.text.slice(-MAX_TEXT))
          }
        }
        continue
      }
      if (type === "result" && live.turn) {
        const usage = message.usage as Record<string, unknown> | undefined
        const tokens = [usage?.input_tokens, usage?.cache_read_input_tokens, usage?.cache_creation_input_tokens]
          .map((v) => (typeof v === "number" ? v : 0))
          .reduce((a, b) => a + b, 0)
        if (tokens) live.contextTokens = tokens
        const text = typeof message.result === "string" ? message.result : live.turn.text
        if (message.is_error === true) {
          this.closeTurn(live, new AgentError(text.trim().slice(0, STDERR_TAIL) || "Claude Code reported an error"))
        } else {
          this.resolveTurn(live, text)
        }
      }
      // `system`, `assistant` and `rate_limit_event` need no action: the deltas carry the text.
    }
    void agentId
  }

  // --- Codex: `codex app-server` is a JSON-RPC 2.0 process that keeps one thread across turns. ---

  private async codexTurn(agent: AgentRecord, question: string, opts: WarmAskOptions): Promise<string> {
    const live = this.ensureCodex(agent, opts.cwd)
    live.lastUsed = this.now()
    await (live.ready ?? (live.ready = this.codexReady(live, opts.cwd)))
    const turn = this.openTurn(live, opts.timeoutMs, "Codex", opts.onPartial)
    try {
      await this.rpc(live, "turn/start", {
        threadId: live.threadId,
        input: [{ type: "text", text: question }]
      })
    } catch (err) {
      this.closeTurn(live, new AgentError(`Codex could not start the turn: ${(err as Error).message}`))
    }
    return await turn
  }

  private ensureCodex(agent: AgentRecord, cwd?: string): Live {
    const existing = this.live.get(agent.id)
    if (existing && existing.kind === "codex") return existing
    this.makeRoom()
    const args = codexWarmArgs(agent)
    const child = this.spawner(agent.command, args, { ...(cwd ? { cwd } : {}) })
    const live: Live = {
      child,
      kind: "codex",
      buf: "",
      stderr: "",
      lastUsed: this.now(),
      turn: null,
      nextId: 1,
      pending: new Map(),
      threadId: null,
      ready: null,
      contextTokens: 0
    }
    this.live.set(agent.id, live)
    child.stdout?.on("data", (data) => this.onCodexData(agent.id, live, data.toString()))
    child.stderr?.on("data", (data) => {
      live.stderr = (live.stderr + data.toString()).slice(-STDERR_TAIL * 4)
    })
    child.on("exit", () => {
      if (this.live.get(agent.id) === live) this.live.delete(agent.id)
      this.failPending(live, new AgentError(`Codex exited${live.stderr.trim() ? `: ${live.stderr.trim().slice(-STDERR_TAIL)}` : ""}`))
      this.closeTurn(live, new AgentError("Codex exited"))
    })
    child.on("error", (err) => {
      if (this.live.get(agent.id) === live) this.live.delete(agent.id)
      this.failPending(live, new AgentError(`Codex could not start: ${err.message}`))
      this.closeTurn(live, new AgentError(`Codex could not start: ${err.message}`))
    })
    return live
  }

  private async codexReady(live: Live, cwd?: string): Promise<void> {
    await this.rpc(live, "initialize", { clientInfo: { name: "meetmax", title: "Meetmax", version: "1.7.0" }, capabilities: {} })
    this.notify(live, "initialized", {})
    const started = (await this.rpc(live, "thread/start", {
      cwd: cwd ?? process.env.MEETMAX_AGENT_CWD ?? os.homedir(),
      // Answers only: a meeting question must not be able to write to the user's files.
      approvalPolicy: "never",
      sandbox: "read-only"
    })) as { thread?: { id?: string } } | undefined
    const threadId = started?.thread?.id
    if (!threadId) throw new AgentError("Codex did not return a thread")
    live.threadId = threadId
  }

  private onCodexData(agentId: string, live: Live, chunk: string): void {
    live.buf += chunk
    let index: number
    while ((index = live.buf.indexOf("\n")) >= 0) {
      const line = live.buf.slice(0, index).trim()
      live.buf = live.buf.slice(index + 1)
      if (!line) continue
      let message: Record<string, unknown>
      try {
        message = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (typeof message.id === "number" && !message.method) {
        const waiter = live.pending.get(message.id)
        if (waiter) {
          live.pending.delete(message.id)
          if (message.error) waiter.reject(new AgentError(rpcErrorMessage(message.error)))
          else waiter.resolve(message.result)
        }
        continue
      }
      const method = typeof message.method === "string" ? message.method : ""
      const params = (message.params ?? {}) as Record<string, unknown>
      if (method === "item/agentMessage/delta" && typeof params.delta === "string" && live.turn) {
        live.turn.text += params.delta
        live.turn.onPartial?.(live.turn.text.slice(-MAX_TEXT))
        continue
      }
      if (method === "turn/completed") {
        const turn = (params.turn ?? {}) as Record<string, unknown>
        const status = turn.status
        const failure = turn.error as Record<string, unknown> | undefined
        if (status === "failed" || status === "interrupted") {
          this.closeTurn(live, new AgentError(failure && typeof failure.message === "string" ? failure.message : `Codex turn ${String(status)}`))
        } else {
          this.resolveTurn(live, live.turn?.text ?? "")
        }
      }
      // Other notifications (item/*, thread/*, hooks) are progress, not the answer.
    }
    void agentId
  }

  private rpc(live: Live, method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = live.nextId++
      const timer = setTimeout(() => {
        live.pending.delete(id)
        reject(new AgentError(`${method} timed out`))
      }, 30_000)
      live.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        }
      })
      try {
        live.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      } catch (err) {
        live.pending.delete(id)
        clearTimeout(timer)
        reject(new AgentError((err as Error).message))
      }
    })
  }

  private notify(live: Live, method: string, params: Record<string, unknown>): void {
    try {
      live.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")
    } catch {
      // The exit handler reports the broken process.
    }
  }

  // --- Hermes: no resident mode exists, so the session itself is what is kept warm. ---

  private async hermesTurn(agent: AgentRecord, question: string, opts: WarmAskOptions): Promise<string> {
    const state = this.hermes.get(agent.id) ?? { sessionId: null, supportsIn: null }
    this.hermes.set(agent.id, state)
    const usageFile = path.join(os.tmpdir(), `meetmax-usage-${agent.id}-${process.pid}.json`)
    try {
      fs.rmSync(usageFile, { force: true })
    } catch {
      // A stale file only means an old session id is read; it is overwritten on every run.
    }
    const cwd = opts.cwd ?? process.env.MEETMAX_AGENT_CWD ?? os.homedir()
    const run = (extra: string[]) =>
      execFileAsync(agent.command, [...agent.args, argQuestion(question), ...extra], {
        cwd,
        timeout: opts.timeoutMs
      })
    const base = ["--usage-file", usageFile]
    if (state.sessionId) base.push("--resume", state.sessionId)
    // The gateway CLI wants the directory named once a session exists; a plain CLI may not know the flag at all.
    let result = await run(state.supportsIn === false ? base : [...base, "--in", cwd])
    if (result.code !== 0 && state.supportsIn === null) {
      const retried = await run(base)
      if (retried.code === 0) {
        state.supportsIn = false
        result = retried
      } else {
        state.supportsIn = true
      }
    } else if (result.code === 0 && state.supportsIn === null) {
      state.supportsIn = true
    }
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim().slice(-STDERR_TAIL)
      throw new AgentError(`Hermes exited with code ${result.code}: ${detail}`)
    }
    this.readSession(state, usageFile)
    const text = result.stdout.trim()
    if (!text) throw new AgentError("Hermes returned an empty answer")
    return text.slice(0, MAX_TEXT)
  }

  private readSession(state: HermesState, usageFile: string): void {
    try {
      const stat = fs.statSync(usageFile)
      if (Date.now() - stat.mtimeMs > USAGE_FILE_MAX_AGE_MS) return
      const parsed = JSON.parse(fs.readFileSync(usageFile, "utf8")) as { session_id?: unknown }
      if (typeof parsed.session_id === "string" && parsed.session_id) state.sessionId = parsed.session_id
    } catch {
      // No usage file: the session simply is not carried over.
    }
  }

  // --- Plumbing ---

  private openTurn(live: Live, timeoutMs: number, label: string, onPartial?: (text: string) => void): Promise<string> {
    if (live.turn) return Promise.reject(new AgentError(`${label} is still answering the previous question`))
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.closeTurn(live, new AgentError(`${label} timed out`))
      }, Math.min(Math.max(timeoutMs, 5_000), 600_000))
      live.turn = { text: "", resolve, reject, timer, ...(onPartial ? { onPartial } : {}) }
    })
  }

  private resolveTurn(live: Live, text: string): void {
    const turn = live.turn
    if (!turn) return
    live.turn = null
    clearTimeout(turn.timer)
    turn.resolve(text.trim().slice(0, MAX_TEXT))
  }

  private closeTurn(live: Live, err: Error): void {
    const turn = live.turn
    if (!turn) return
    live.turn = null
    clearTimeout(turn.timer)
    turn.reject(err)
  }

  private failPending(live: Live, err: Error): void {
    for (const [, waiter] of live.pending) waiter.reject(err)
    live.pending.clear()
  }

  private kill(agentId: string): void {
    const live = this.live.get(agentId)
    if (!live) return
    this.live.delete(agentId)
    this.failPending(live, new AgentError("Session closed"))
    this.closeTurn(live, new AgentError("Session closed"))
    try {
      live.child.kill()
    } catch {
      // Already gone.
    }
  }

  /** Bounds how many CLIs stay resident; the least recently used one makes room. */
  private makeRoom(): void {
    while (this.live.size >= MAX_LIVE) {
      let oldest: string | null = null
      let oldestAt = Infinity
      for (const [id, live] of this.live) {
        if (live.lastUsed < oldestAt) {
          oldestAt = live.lastUsed
          oldest = id
        }
      }
      if (!oldest) return
      this.kill(oldest)
    }
  }

  private armReaper(): void {
    if (this.reaper) return
    this.reaper = setInterval(() => {
      const now = this.now()
      for (const [id, live] of this.live) {
        if (!live.turn && now - live.lastUsed > this.idleMs) this.kill(id)
      }
      if (this.live.size === 0 && this.reaper) {
        clearInterval(this.reaper)
        this.reaper = null
      }
    }, Math.min(60_000, this.idleMs))
    this.reaper.unref?.()
  }
}

/** `-p` plus the streaming pair; anything the user already set is left alone. */
export function claudeWarmArgs(agent: AgentRecord): string[] {
  const args = [...agent.args]
  const has = (flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`))
  if (!has("-p") && !has("--print")) args.push("-p")
  if (!has("--input-format")) args.push("--input-format", "stream-json")
  if (!has("--output-format")) args.push("--output-format", "stream-json")
  if (!has("--include-partial-messages")) args.push("--include-partial-messages")
  if (!has("--verbose")) args.push("--verbose")
  if (agent.fastStart !== false && !args.some((a) => a === "--strict-mcp-config" || a.startsWith("--mcp-config"))) {
    args.push("--strict-mcp-config")
  }
  return args
}

/** `exec` arguments are meaningless to the app server; only the config and model overrides carry over. */
export function codexWarmArgs(agent: AgentRecord): string[] {
  const keep: string[] = []
  for (let i = 0; i < agent.args.length; i++) {
    const arg = agent.args[i]
    if (arg === "-c" || arg === "--config" || arg === "-m" || arg === "--model") {
      const value = agent.args[i + 1]
      if (value) keep.push(arg, value)
      i++
      continue
    }
    if (/^(-c=|--config=|-m=|--model=)/.test(arg)) keep.push(arg)
  }
  return [...keep, "app-server"]
}

function rpcErrorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message
  }
  return JSON.stringify(error).slice(0, STDERR_TAIL)
}

interface ExecOut {
  stdout: string
  stderr: string
  code: number
}

/** One-shot run with the same launch resolution as `defaultExec`. */
function execFileAsync(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeout: number }
): Promise<ExecOut> {
  return new Promise((resolve, reject) => {
    let launch
    try {
      launch = resolveLaunch(cmd, args)
    } catch (err) {
      return reject(new AgentError((err as Error).message))
    }
    const child = execFile(
      launch.file,
      launch.args,
      {
        windowsVerbatimArguments: launch.verbatim,
        cwd: opts.cwd,
        timeout: opts.timeout,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        encoding: "utf8"
      },
      (err: (Error & { code?: unknown; killed?: boolean }) | null, stdout: string, stderr: string) => {
        if (!err) return resolve({ stdout, stderr, code: 0 })
        if (typeof err.code === "number") return resolve({ stdout, stderr, code: err.code })
        if (err.killed) return reject(new AgentError(`timed out after ${Math.round(opts.timeout / 1000)}s`))
        reject(Object.assign(new AgentError(launchFailure(cmd, err)), { code: err.code }))
      }
    )
    child.stdin?.on("error", () => {})
    child.stdin?.end()
  })
}
