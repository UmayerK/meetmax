// Types and constants shared by the local agent bridge, the agent registry, IPC and the renderer.
// No Electron imports: tests and the renderer import this file.

export const DEFAULT_BRIDGE_PORT = 47913
export const BRIDGE_FILE = "bridge.json"
export const AGENTS_FILE = "agents.json"
export const BRIDGE_TOKEN_BYTES = 32

export const AGENT_KINDS = ["claude-code", "codex", "hermes", "command"] as const
export type AgentKind = (typeof AGENT_KINDS)[number]

/** What `command` defaults to when the user leaves it empty. A plain "command" agent has no default. */
export const DEFAULT_AGENT_COMMANDS: Record<Exclude<AgentKind, "command">, string> = {
  "claude-code": "claude",
  codex: "codex",
  hermes: "hermes"
}

export type MeetingSnapshotStatus = "idle" | "recording" | "paused" | "finished"

export interface MeetingSnapshot {
  id: string
  title: string
  status: MeetingSnapshotStatus
  startedAt: string | null
  endedAt: string | null
  /** Plain text; speaker labels when the engine produced them. */
  transcript: string
  transcriptChars: number
  /** The active prompt's "background about the user" notes. */
  notes: string
  /** The active prompt's content. */
  instructions: string
  /** The last 20 answers, oldest first. */
  answers: { question: string; answer: string; at: string }[]
}

export interface MeetingSummary {
  id: string
  title: string
  startedAt: string
  endedAt: string | null
  chars: number
  snippet: string
}

export interface AgentRecord {
  id: string
  name: string
  kind: AgentKind
  command: string
  args: string[]
  /** How the question reaches the agent: on stdin, or as its last argument (Hermes's `-z`). */
  promptVia: PromptDelivery
  /** Claude Code: skip the user's MCP servers for this call. Loading them costs seconds per question. */
  fastStart: boolean
  /** Keep one live CLI process per agent so follow-up questions skip the start-up cost and keep context. */
  warm: boolean
  /** Absolute path of a markdown file the meeting is appended to; null = no file. */
  memoryFile: string | null
  /** Pushed to this agent when a meeting is shared without naming one. */
  autoShare: boolean
}

/**
 * Not every CLI reads its question from stdin: `hermes -z` takes it as an argument and treats a
 * piped prompt as empty. Each kind has a sensible default that the form shows and can override.
 */
export type PromptDelivery = "stdin" | "arg"

export function defaultPromptVia(kind: AgentKind): PromptDelivery {
  return kind === "hermes" ? "arg" : "stdin"
}

/** What the "add agent" form sends: everything but the id, with defaults filled in by the store. */
export interface AgentInput {
  name: string
  kind: AgentKind
  command?: string
  args?: string[]
  promptVia?: PromptDelivery
  fastStart?: boolean
  warm?: boolean
  memoryFile?: string | null
  autoShare?: boolean
}

export interface AgentPushPayload {
  transcript: string
  notes?: string
  title?: string
  startedAt?: string
  endedAt?: string
}

export interface AgentTestResult {
  ok: boolean
  /** The first line of `command --version`, or why it could not run. */
  message: string
}

export interface BridgeHealth {
  app: string
  version: string
  pid: number
  meeting: { status: MeetingSnapshotStatus; id: string; title: string }
  agents: number
}

/** A question a coding agent asked in the background, as the panel shows it. */
export interface BridgeJob {
  id: string
  agentId: string
  state: "queued" | "running"
  startedAt?: number
  queuedAt: number
  /** The answer so far while the job runs, so the window can show words as they arrive. */
  partial?: string
}

export interface BridgeStatus {
  enabled: boolean
  running: boolean
  /** Null while the server is not listening. */
  url: string | null
  /** The port in use, or the configured one while stopped. */
  port: number
  agents: number
  meetingsSaved: number
  /** Epoch ms of the last authenticated request, null if none yet. */
  lastRequestAt: number | null
  /** Where the URL and token are written for MCP clients. The token itself is never exposed. */
  tokenFile: string
}

export interface BridgeConfigSnippet {
  snippet: string
  /** Absolute path of mcp/server.mjs when it exists on disk. */
  path: string | null
}

/** The MCP client configuration that starts Meetmax's MCP server, in the format `kind` expects. */
export function mcpConfigSnippet(kind: AgentKind | null, serverPath: string): string {
  const quoted = JSON.stringify(serverPath)
  if (kind === "claude-code") return `claude mcp add meetmax -- node "${serverPath}"`
  if (kind === "codex") return `[mcp_servers.meetmax]\ncommand = "node"\nargs = [${quoted}]`
  if (kind === "hermes") return `mcp_servers:\n  meetmax:\n    command: node\n    args: [${quoted}]`
  return JSON.stringify({ mcpServers: { meetmax: { command: "node", args: [serverPath] } } }, null, 2)
}
