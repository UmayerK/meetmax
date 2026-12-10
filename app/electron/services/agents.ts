import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { LaunchError, launchFailure, resolveLaunch } from "./launch"
import type { WarmSessions } from "./warm"
import {
  AGENT_KINDS,
  DEFAULT_AGENT_COMMANDS,
  defaultPromptVia,
  type AgentInput,
  type AgentKind,
  type AgentPushPayload,
  type AgentRecord,
  type AgentTestResult
} from "../../shared/bridge"

export type AskMode = "quick" | "detailed" | "both"
export interface AskResult {
  text: string
  /** Present when a mode was asked for: the short answer, then the full one. */
  quick?: string
  detailed?: string
}

const MODE_PROMPTS: Record<AskMode, string> = {
  quick: "Answer in at most three sentences. Lead with the answer. No preamble.",
  detailed:
    "Answer in full: explain how it works, name the files and functions involved, and say what you are unsure of.",
  both:
    "Reply in exactly two parts. Part one is a single line starting with `QUICK:` holding the answer in at most two sentences. " +
    "Part two starts on a new line with `DETAILED:` and gives the full explanation, naming the files and functions involved and what you are unsure of."
}

/** Wraps a question for a mode; the question itself is passed through untouched. */
export function modePrompt(prompt: string, mode?: AskMode): string {
  return mode ? `${MODE_PROMPTS[mode]}\n\nQuestion:\n${prompt}` : prompt
}

/** Splits a `QUICK:` / `DETAILED:` reply; an agent that ignored the format still gets a usable pair. */
export function splitAnswer(text: string, mode: AskMode): { quick: string; detailed: string } {
  const m = /QUICK:\s*([\s\S]*?)\s*(?:\n|^)\s*DETAILED:\s*([\s\S]*)$/i.exec(text)
  if (m && m[1].trim()) return { quick: m[1].trim(), detailed: m[2].trim() }
  const clean = text.replace(/^\s*(QUICK|DETAILED):\s*/i, "").trim()
  if (mode === "quick") return { quick: clean, detailed: "" }
  if (mode === "detailed") return { quick: "", detailed: clean }
  const first = clean.split(/\n\s*\n/)[0].trim()
  return { quick: first, detailed: clean }
}

/** What a push appends to a memory file, at most. */
export const MAX_PUSH_CHARS = 200_000
/** What `ask` returns, at most. */
export const MAX_ASK_CHARS = 16_000
export const DEFAULT_ASK_TIMEOUT_MS = 120_000
const TEST_TIMEOUT_MS = 5_000
const MAX_BUFFER = 16 * 1024 * 1024
const STDERR_TAIL_CHARS = 500
const TRUNCATED = "\n[truncated]"

export interface ExecOptions {
  /** Written to the child's stdin: prompts never travel as argv. */
  input?: string
  timeout?: number
  /** Where the agent runs. A CLI started from Finder inherits "/", so this is the agent's real working project. */
  cwd?: string
}

export interface ExecResult {
  stdout: string
  stderr: string
  code: number
}

/** Runs a program without a shell. Resolves on any exit code; rejects when it could not run at all. */
export type Exec = (cmd: string, args: string[], opts: ExecOptions) => Promise<ExecResult>

/** A failure whose message is meant to be shown to the user (and to the agent that asked). */
export class AgentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AgentError"
  }
}

export const defaultExec: Exec = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    let launch
    try {
      launch = resolveLaunch(cmd, args)
    } catch (err) {
      return reject(err instanceof LaunchError ? new AgentError(err.message) : err)
    }
    const child = execFile(
      launch.file,
      launch.args,
      {
        windowsVerbatimArguments: launch.verbatim,
        cwd: opts.cwd ?? process.env.MEETMAX_AGENT_CWD ?? os.homedir(),
        timeout: opts.timeout,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        encoding: "utf8"
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 })
        const failure = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
        // A non-zero exit carries the numeric code; everything else (ENOENT, timeout, signal) never ran to completion.
        if (typeof failure.code === "number") return resolve({ stdout, stderr, code: failure.code })
        if (failure.killed && opts.timeout) return reject(new AgentError(`timed out after ${Math.round(opts.timeout / 1000)}s`))
        // Never ran to completion: name the command in words, and keep the errno for callers that branch on it.
        const readable = Object.assign(new AgentError(launchFailure(cmd, failure)), { code: failure.code })
        reject(readable)
      }
    )
    // A child that exits without reading stdin must not crash the app with EPIPE.
    child.stdin?.on("error", () => {})
    child.stdin?.end(opts.input ?? "")
  })

/**
 * The registry of local agents Meetmax can hand a meeting to (a file they read, or a CLI they run).
 * Persisted as one JSON array. Events: "changed"
 */
export class AgentsStore extends EventEmitter {
  private cache: AgentRecord[] | null = null

  constructor(
    private readonly file: string,
    /** Live per-agent sessions; when present, a question is tried there before a fresh CLI run. */
    private readonly warm?: WarmSessions
  ) {
    super()
  }

  list(): AgentRecord[] {
    return this.all().map(copy)
  }

  get(id: string): AgentRecord | null {
    const found = this.all().find((a) => a.id === id)
    return found ? copy(found) : null
  }

  add(input: AgentInput): AgentRecord {
    const record = build(randomUUID().replace(/-/g, "").slice(0, 12), input)
    this.persist([...this.all(), record])
    return copy(record)
  }

  update(id: string, patch: Partial<AgentInput>): AgentRecord {
    const all = this.all()
    const index = all.findIndex((a) => a.id === id)
    if (index < 0) throw new AgentError("Unknown agent")
    const current = all[index]
    const merged: AgentInput = { ...current }
    for (const [key, value] of Object.entries(patch)) if (value !== undefined) (merged as unknown as Record<string, unknown>)[key] = value
    // Switching kind without naming a command picks the new kind's own default.
    if (patch.kind !== undefined && patch.kind !== current.kind && patch.command === undefined) merged.command = ""
    const next = build(id, merged)
    const updated = [...all]
    updated[index] = next
    this.persist(updated)
    // The old process was started with the old command line; the next question starts a fresh one.
    this.warm?.reset(id)
    return copy(next)
  }

  remove(id: string): boolean {
    const all = this.all()
    const next = all.filter((a) => a.id !== id)
    if (next.length === all.length) return false
    this.persist(next)
    this.warm?.reset(id)
    return true
  }

  /**
   * Appends the meeting to the agent's memory file as a markdown block. Writes only to the configured path (never
   * through a shell). `exec` is accepted for symmetry with ask/test: delivery by command is not offered yet.
   */
  async push(agentId: string, payload: AgentPushPayload, _exec?: Exec): Promise<{ delivered: string[] }> {
    const agent = this.require(agentId)
    // autoShare only decides which agents a push without a named agent reaches (the bridge picks them); a push
    // that names this agent always goes to its memory file, and without one there is nowhere to write.
    if (!agent.memoryFile) return { delivered: [] }
    const block = memoryBlock(payload)
    await fs.promises.mkdir(path.dirname(agent.memoryFile), { recursive: true, mode: 0o700 })
    await fs.promises.appendFile(agent.memoryFile, block, { mode: 0o600 })
    return { delivered: ["file"] }
  }

  /** Runs the agent's command and returns what it printed. */
  async ask(
    agentId: string,
    prompt: string,
    exec: Exec = defaultExec,
    timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
    cwd?: string,
    mode?: AskMode,
    /** Called with the answer so far as the agent streams it; one-shot runs have nothing to report. */
    onPartial?: (text: string) => void
  ): Promise<AskResult> {
    const agent = this.require(agentId)
    if (!prompt.trim()) throw new AgentError("The prompt is empty")
    const timeout = Number.isFinite(timeoutMs) ? Math.min(Math.max(Math.round(timeoutMs), 1_000), 600_000) : DEFAULT_ASK_TIMEOUT_MS
    const question = modePrompt(prompt, mode)
    // A live session keeps the CLI loaded and the conversation intact; any failure falls through to one-shot.
    if (this.warm && exec === defaultExec && agent.warm && agent.kind !== "command") {
      try {
        const text = await this.warm.ask(agent, question, {
          timeoutMs: timeout,
          ...(cwd ? { cwd } : {}),
          ...(onPartial ? { onPartial } : {})
        })
        if (!mode) return { text }
        return { text, ...splitAnswer(text, mode) }
      } catch (err) {
        console.warn(`[agents] ${agent.name}: warm session unusable, answering without it (${(err as Error).message})`)
      }
    }
    let result: ExecResult
    try {
      result = await exec(agent.command, askArgs(agent, question), {
        ...promptInput(agent, question),
        timeout,
        ...(cwd ? { cwd } : {})
      })
    } catch (err) {
      throw new AgentError(`${agent.name} could not run: ${runFailure(agent.command, err)}`)
    }
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim().slice(-STDERR_TAIL_CHARS)
      throw new AgentError(`${agent.name} exited with code ${result.code}: ${detail}`)
    }
    const text = result.stdout.trim().slice(0, MAX_ASK_CHARS)
    if (!mode) return { text }
    return { text, ...splitAnswer(text, mode) }
  }

  /** `command --version`: whether it starts, and what it calls itself. */
  async test(agentId: string, exec: Exec = defaultExec): Promise<AgentTestResult> {
    const agent = this.require(agentId)
    try {
      const result = await exec(agent.command, ["--version"], { timeout: TEST_TIMEOUT_MS })
      const first = (result.stdout || result.stderr).split(/\r?\n/).find((line) => line.trim())?.trim() ?? ""
      if (result.code !== 0) return { ok: false, message: first || `exited with code ${result.code}` }
      return { ok: true, message: first || "OK" }
    } catch (err) {
      return { ok: false, message: runFailure(agent.command, err) }
    }
  }

  private require(id: string): AgentRecord {
    const found = this.all().find((a) => a.id === id)
    if (!found) throw new AgentError("Unknown agent")
    return found
  }

  private all(): AgentRecord[] {
    if (this.cache) return this.cache
    this.cache = []
    try {
      if (fs.existsSync(this.file)) {
        const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"))
        if (Array.isArray(parsed)) {
          for (const raw of parsed) {
            // A hand-edited entry that no longer validates is skipped, not fatal.
            try {
              this.cache.push(build(String((raw as { id?: unknown })?.id ?? ""), raw as AgentInput))
            } catch {
              console.warn("[agents] skipped an invalid entry in agents.json")
            }
          }
        }
      }
    } catch (err) {
      console.error("[agents] failed to read store:", err)
    }
    return this.cache
  }

  private persist(all: AgentRecord[]): void {
    this.cache = all
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch (err) {
      console.error("[agents] failed to write store:", err)
    }
    this.emit("changed")
  }
}

/** How a CLI wants its question; the record decides, and stdin is the safe default. */
function promptInput(agent: AgentRecord, question: string): { input?: string } {
  return agent.promptVia === "arg" ? {} : { input: question }
}

/** The question as a command-line argument, flattened: a CLI argument cannot hold a newline. */
export function argQuestion(question: string): string {
  return question.replace(/\s*\r?\n\s*/g, " ").trim()
}

/** Claude Code starts a few seconds faster when it does not load the user's MCP servers. */
const MCP_FLAGS = ["--strict-mcp-config", "--mcp-config"]

/**
 * Flags a CLI needs to answer a question asked from anywhere, added unless the user already set them.
 * Claude Code skips its MCP servers (seconds of start-up per question); Codex refuses to run outside
 * a git repository, and a meeting is often asked from the home directory.
 */
function defaultFlags(agent: AgentRecord): string[] {
  const args = [...agent.args]
  const has = (flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`))
  if (agent.kind === "claude-code" && agent.fastStart !== false && !args.some((a) => MCP_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)))) {
    args.push("--strict-mcp-config")
  }
  if (agent.kind === "codex" && !has("--skip-git-repo-check")) args.push("--skip-git-repo-check")
  return args
}

export function askArgs(agent: AgentRecord, question: string): string[] {
  const args = defaultFlags(agent)
  return agent.promptVia === "arg" ? [...args, argQuestion(question)] : args
}

function copy(agent: AgentRecord): AgentRecord {
  return { ...agent, args: [...agent.args] }
}

/** Validates and completes an agent: the one place that decides what a stored record may look like. */
function build(id: string, input: AgentInput): AgentRecord {
  if (!id) throw new AgentError("Invalid agent id")
  const name = typeof input.name === "string" ? input.name.trim() : ""
  if (!name) throw new AgentError("Name is required")
  if (name.length > 80) throw new AgentError("Name is too long")
  if (!AGENT_KINDS.includes(input.kind)) throw new AgentError("Unknown agent kind")
  const kind: AgentKind = input.kind
  const typed = typeof input.command === "string" ? input.command.trim() : ""
  const command = typed || (kind === "command" ? "" : DEFAULT_AGENT_COMMANDS[kind])
  if (!command) throw new AgentError("Command is required")
  if (/[\0\r\n]/.test(command) || command.length > 1000) throw new AgentError("Invalid command")
  const args = input.args ?? []
  if (!Array.isArray(args) || args.length > 50 || args.some((a) => typeof a !== "string" || a.length > 2000 || a.includes("\0"))) {
    throw new AgentError("Invalid arguments")
  }
  return {
    id,
    name,
    kind,
    command,
    args: [...args],
    promptVia: input.promptVia === "arg" || input.promptVia === "stdin" ? input.promptVia : defaultPromptVia(kind),
    fastStart: input.fastStart !== false,
    warm: input.warm !== false,
    memoryFile: normalizeMemoryFile(input.memoryFile),
    autoShare: input.autoShare === true
  }
}

function normalizeMemoryFile(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== "string") throw new AgentError("Invalid memory file")
  const raw = value.trim()
  if (!raw) return null
  if (raw.includes("\0")) throw new AgentError("Invalid memory file")
  const expanded = raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(os.homedir(), raw.slice(1)) : raw
  // The app's working directory is arbitrary, so a relative path would land somewhere unpredictable.
  if (!path.isAbsolute(expanded)) throw new AgentError("The memory file must be an absolute path")
  return path.normalize(expanded)
}

/** "## <title> — <ISO date>" and the transcript, capped so a huge meeting cannot fill a disk. */
function memoryBlock(payload: AgentPushPayload): string {
  const title = (payload.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || "Meeting"
  const when = [payload.startedAt, payload.endedAt].map((v) => (v ? new Date(v) : null)).find((d) => d && !Number.isNaN(d.getTime())) ?? new Date()
  const head = `\n## ${title} — ${when.toISOString()}\n\n`
  const tail = "\n"
  const room = MAX_PUSH_CHARS - head.length - tail.length
  const transcript = String(payload.transcript ?? "")
  const body = transcript.length > room ? transcript.slice(0, room - TRUNCATED.length) + TRUNCATED : transcript
  return head + body + tail
}

function runFailure(command: string, err: unknown): string {
  return launchFailure(command, err)
}
