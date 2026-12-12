import { execFile } from "node:child_process"
import { readdir, realpath } from "node:fs/promises"
import { createInterface } from "node:readline"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { createLazyBridge } from "./bridge-client.mjs"

const SERVER_NAME = "meetmax"
const SERVER_VERSION = "1.12.0"
const SUPPORTED_PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18"]
const LATEST_PROTOCOL = "2025-06-18"
const INSTRUCTIONS =
  "Meetmax keeps the user's meeting running on their machine. Use these tools to read the live meeting " +
  "transcript and notes, search past meetings, keep the running list of what the boss and counterparts asked for, " +
  "read each project's long-term memory (state of play, open asks, decisions in force, overturned decisions, topics), " +
  "and browse the connected repositories and pull requests. " +
  "If a tool says Meetmax is not running, ask the user to open it and turn on Settings → Agents."

const here = dirname(fileURLToPath(import.meta.url))

/**
 * The exec contract every tool relies on: never rejects, always resolves with a
 * numeric `code` (0 on success, 127 when the binary is missing, 1 otherwise).
 *
 * `promisify(execFile)` does not satisfy it: on success it resolves `{stdout,
 * stderr}` with no `code` at all, so `res.code !== 0` is true for a git command
 * that worked, and every git/gh tool reported "unknown error". Found on the
 * Windows QA run against the packaged server; unit tests inject their own exec
 * and never exercised this path.
 */
function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 })
      if (err.code === "ENOENT") {
        return resolve({ stdout: "", stderr: `${cmd}: command not found`, code: 127 })
      }
      resolve({
        stdout: stdout ?? "",
        stderr: stderr || err.message,
        code: typeof err.code === "number" ? err.code : 1
      })
    })
  })
}

function log(...parts) {
  process.stderr.write(`[meetmax-mcp] ${parts.join(" ")}\n`)
}

function isTool(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.name === "string" &&
    value.name.startsWith("meetmax_") &&
    value.inputSchema !== null &&
    typeof value.inputSchema === "object" &&
    typeof value.handler === "function"
  )
}

/** Imports every mcp/tools/*.mjs and collects the tool objects they export, sorted by name. */
export async function loadTools(dir = defaultToolsDir()) {
  let files
  try {
    files = (await readdir(dir)).filter((file) => file.endsWith(".mjs")).sort()
  } catch (err) {
    log(`cannot read tools directory ${dir}: ${err.message}`)
    return []
  }

  const byName = new Map()
  for (const file of files) {
    let mod
    try {
      mod = await import(pathToFileURL(join(dir, file)).href)
    } catch (err) {
      log(`skipping ${file}: ${err.message}`)
      continue
    }
    for (const value of Object.values(mod)) {
      if (!isTool(value)) continue
      if (byName.has(value.name)) {
        log(`skipping duplicate tool ${value.name} from ${file}`)
        continue
      }
      byName.set(value.name, value)
    }
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function defaultToolsDir() {
  return process.env.MEETMAX_MCP_TOOLS_DIR || join(here, "tools")
}

let defaultToolsPromise
function toolsFor(ctx) {
  if (Array.isArray(ctx?.tools)) return Promise.resolve(ctx.tools)
  defaultToolsPromise ??= loadTools()
  return defaultToolsPromise
}

export function createContext(overrides = {}) {
  return {
    bridge: createLazyBridge(),
    env: process.env,
    cwd: process.cwd(),
    exec: execFileAsync,
    ...overrides
  }
}

const ok = (id, result) => ({ jsonrpc: "2.0", id, result })
const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } })

function textResult(text, isError = false) {
  const result = { content: [{ type: "text", text }] }
  if (isError) result.isError = true
  return result
}

function describeTool(tool) {
  return {
    name: tool.name,
    title: typeof tool.title === "string" && tool.title ? tool.title : tool.name,
    description: typeof tool.description === "string" ? tool.description : "",
    inputSchema: tool.inputSchema
  }
}

async function callTool(params, ctx) {
  const tools = await toolsFor(ctx)
  const tool = tools.find((candidate) => candidate.name === params.name)
  if (!tool) {
    const names = tools.map((candidate) => candidate.name).join(", ") || "(none)"
    return textResult(`Error: Unknown tool "${params.name}". Available tools: ${names}`, true)
  }
  const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {}
  try {
    const output = await tool.handler(args, ctx)
    const text = typeof output === "string" ? output : output?.text
    if (typeof text !== "string") throw new Error("The tool returned no text.")
    return textResult(text)
  } catch (err) {
    // Message only: a stack trace would leak paths and mean nothing to the model.
    const message = err instanceof Error ? err.message : String(err)
    return textResult(`Error: ${message}`, true)
  }
}

/** Returns the JSON-RPC response for one parsed message, or null when none is due. */
export async function handleMessage(msg, ctx = createContext()) {
  if (msg === null || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
    return fail(msg && typeof msg === "object" && "id" in msg ? msg.id : null, -32600, "Invalid Request")
  }

  const { id, method } = msg
  const params = msg.params && typeof msg.params === "object" ? msg.params : {}
  // A message without an id is a notification; JSON-RPC forbids answering it.
  if (id === undefined || method.startsWith("notifications/")) return null

  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion
      return ok(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : LATEST_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: INSTRUCTIONS
      })
    }
    case "ping":
      return ok(id, {})
    case "tools/list":
      return ok(id, { tools: (await toolsFor(ctx)).map(describeTool) })
    case "tools/call":
      if (typeof params.name !== "string") return fail(id, -32602, "Invalid params: tool name is required")
      return ok(id, await callTool(params, ctx))
    default:
      return fail(id, -32601, "Method not found")
  }
}

function send(response) {
  process.stdout.write(`${JSON.stringify(response)}\n`)
}

async function handleLine(line, ctx) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    send({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } })
    return
  }
  try {
    const response = await handleMessage(msg, ctx)
    if (response) send(response)
  } catch (err) {
    log(`internal error: ${err?.stack || err}`)
    if (msg && typeof msg === "object" && msg.id !== undefined) send(fail(msg.id, -32603, "Internal error"))
  }
}

export async function runStdio() {
  process.on("SIGINT", () => process.exit(0))
  process.on("SIGTERM", () => process.exit(0))
  // Stdout is the protocol channel; a stray write elsewhere must not corrupt it.
  process.stdout.on("error", () => process.exit(0))

  const tools = await loadTools()
  const ctx = createContext({ tools })
  log(`ready, ${tools.length} tool(s)`)

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on("line", (line) => {
    if (line.trim()) void handleLine(line, ctx)
  })
}

async function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return (await realpath(process.argv[1])) === (await realpath(fileURLToPath(import.meta.url)))
  } catch {
    return false
  }
}

if (await isMainModule()) {
  await runStdio()
}
