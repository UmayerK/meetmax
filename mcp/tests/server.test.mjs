import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { createContext, handleMessage, loadTools } from "../server.mjs"

const mcpDir = join(dirname(fileURLToPath(import.meta.url)), "..")
const toolsDir = mkdtempSync(join(tmpdir(), "meetmax-mcp-tools-"))

const ECHO_TOOL = `
export const echo = {
  name: "meetmax_echo",
  title: "Echo",
  description: "Echoes the text argument back.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false
  },
  async handler(args) {
    return { text: "echo: " + args.text }
  }
}
export const helper = () => "not a tool"
export const wrongPrefix = { name: "other_thing", inputSchema: {}, handler() {} }
`

const BOOM_TOOL = `
export const boom = {
  name: "meetmax_boom",
  title: "Boom",
  description: "Always throws.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler() {
    throw new Error("friendly failure")
  }
}
`

let ctx

before(async () => {
  writeFileSync(join(toolsDir, "echo.mjs"), ECHO_TOOL)
  writeFileSync(join(toolsDir, "boom.mjs"), BOOM_TOOL)
  writeFileSync(join(toolsDir, "broken.mjs"), "export const nope = {{{")
  writeFileSync(join(toolsDir, "notes.txt"), "ignored")
  ctx = createContext({ tools: await loadTools(toolsDir) })
})

after(() => rmSync(toolsDir, { recursive: true, force: true }))

const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params })

describe("loadTools", () => {
  test("keeps valid meetmax_ tools sorted by name and skips broken files", async () => {
    const tools = await loadTools(toolsDir)
    assert.deepEqual(tools.map((tool) => tool.name), ["meetmax_boom", "meetmax_echo"])
  })

  test("a missing directory yields no tools instead of throwing", async () => {
    assert.deepEqual(await loadTools(join(toolsDir, "missing")), [])
  })
})

describe("handleMessage", () => {
  test("initialize echoes a supported protocol version", async () => {
    for (const version of ["2024-11-05", "2025-03-26", "2025-06-18"]) {
      const res = await handleMessage(request(1, "initialize", { protocolVersion: version }), ctx)
      assert.equal(res.result.protocolVersion, version)
    }
  })

  test("initialize falls back to 2025-06-18 for unknown or missing versions", async () => {
    const unknown = await handleMessage(request(1, "initialize", { protocolVersion: "1999-01-01" }), ctx)
    assert.equal(unknown.result.protocolVersion, "2025-06-18")
    const missing = await handleMessage(request(2, "initialize"), ctx)
    assert.equal(missing.result.protocolVersion, "2025-06-18")
  })

  test("initialize advertises tools, server info and instructions", async () => {
    const res = await handleMessage(request("init-1", "initialize", { protocolVersion: "2025-06-18" }), ctx)
    assert.equal(res.jsonrpc, "2.0")
    assert.equal(res.id, "init-1")
    assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } })
    // The server reports the app version (SERVER_VERSION in server.mjs tracks app/package.json).
    const pkg = JSON.parse(readFileSync(new URL("../../app/package.json", import.meta.url), "utf8"))
    assert.deepEqual(res.result.serverInfo, { name: "meetmax", version: pkg.version })
    assert.equal(typeof res.result.instructions, "string")
    assert.ok(res.result.instructions.length > 20)
  })

  test("notifications return null", async () => {
    assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx), null)
    assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} }, ctx), null)
  })

  test("ping returns an empty result and keeps the id", async () => {
    assert.deepEqual(await handleMessage(request(7, "ping"), ctx), { jsonrpc: "2.0", id: 7, result: {} })
  })

  test("tools/list returns name, title, description and inputSchema for each tool", async () => {
    const res = await handleMessage(request(2, "tools/list"), ctx)
    assert.equal(res.result.tools.length, 2)
    const echo = res.result.tools.find((tool) => tool.name === "meetmax_echo")
    assert.deepEqual(Object.keys(echo).sort(), ["description", "inputSchema", "name", "title"])
    assert.equal(echo.title, "Echo")
    assert.equal(echo.description, "Echoes the text argument back.")
    assert.equal(echo.inputSchema.type, "object")
    assert.equal(echo.inputSchema.additionalProperties, false)
  })

  test("tools/call returns text content on success", async () => {
    const res = await handleMessage(
      request(3, "tools/call", { name: "meetmax_echo", arguments: { text: "hi" } }),
      ctx
    )
    assert.deepEqual(res.result, { content: [{ type: "text", text: "echo: hi" }] })
  })

  test("tools/call passes the context to the handler", async () => {
    let seen
    const spy = {
      name: "meetmax_spy",
      inputSchema: { type: "object" },
      handler: async (_args, handlerCtx) => {
        seen = handlerCtx
        return { text: "ok" }
      }
    }
    const spyCtx = createContext({ tools: [spy] })
    await handleMessage(request(1, "tools/call", { name: "meetmax_spy" }), spyCtx)
    assert.equal(typeof seen.bridge.get, "function")
    assert.equal(typeof seen.bridge.post, "function")
    assert.equal(typeof seen.exec, "function")
    assert.equal(seen.cwd, process.cwd())
    assert.equal(seen.env, process.env)
  })

  test("a thrown error becomes an isError result with only the message", async () => {
    const res = await handleMessage(request(4, "tools/call", { name: "meetmax_boom", arguments: {} }), ctx)
    assert.deepEqual(res.result, {
      content: [{ type: "text", text: "Error: friendly failure" }],
      isError: true
    })
  })

  test("an unknown tool is an isError result listing the available names", async () => {
    const res = await handleMessage(request(5, "tools/call", { name: "meetmax_nope" }), ctx)
    assert.equal(res.result.isError, true)
    assert.match(res.result.content[0].text, /meetmax_nope/)
    assert.match(res.result.content[0].text, /meetmax_boom, meetmax_echo/)
  })

  test("tools/call without a tool name is an invalid-params error", async () => {
    const res = await handleMessage(request(6, "tools/call", {}), ctx)
    assert.equal(res.error.code, -32602)
  })

  test("unknown methods get -32601 and keep string ids", async () => {
    const res = await handleMessage(request("abc", "resources/list"), ctx)
    assert.deepEqual(res, { jsonrpc: "2.0", id: "abc", error: { code: -32601, message: "Method not found" } })
  })

  test("non-object payloads are invalid requests", async () => {
    const res = await handleMessage(42, ctx)
    assert.equal(res.error.code, -32600)
  })
})

function startServer(extraEnv = {}) {
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: mcpDir,
    env: { ...process.env, MEETMAX_MCP_TOOLS_DIR: toolsDir, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"]
  })
  const lines = []
  const waiters = []
  let buffer = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      lines.push(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
    }
    for (const waiter of waiters.splice(0)) waiter()
  })
  const readLines = (count, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error(`timed out waiting for ${count} line(s); got ${lines.length}; stderr: ${stderr}`)),
        timeoutMs
      )
      const check = () => {
        if (lines.length >= count) {
          clearTimeout(deadline)
          resolve(lines.slice(0, count))
        } else {
          waiters.push(check)
        }
      }
      check()
    })
  return { child, readLines, stderr: () => stderr }
}

describe("stdio transport (real process)", () => {
  test("answers initialize and tools/list line by line and keeps running", async () => {
    const server = startServer()
    try {
      server.child.stdin.write(
        JSON.stringify(request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} })) + "\n"
      )
      server.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
      server.child.stdin.write(JSON.stringify(request(2, "tools/list")) + "\n")

      const [first, second] = (await server.readLines(2)).map((line) => JSON.parse(line))
      assert.equal(first.id, 1)
      assert.equal(first.result.serverInfo.name, "meetmax")
      assert.equal(second.id, 2)
      assert.deepEqual(second.result.tools.map((tool) => tool.name), ["meetmax_boom", "meetmax_echo"])

      // the notification produced no output and the process is still alive
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(server.child.exitCode, null)
      assert.equal(server.child.signalCode, null)
    } finally {
      server.child.kill("SIGKILL")
    }
  })

  test("survives garbage input and still serves later requests", async () => {
    const server = startServer()
    try {
      server.child.stdin.write("this is not json\n")
      server.child.stdin.write(JSON.stringify(request(9, "tools/call", { name: "meetmax_echo", arguments: { text: "x" } })) + "\n")
      const [parseError, call] = (await server.readLines(2)).map((line) => JSON.parse(line))
      assert.deepEqual(parseError, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } })
      assert.equal(call.id, 9)
      assert.equal(call.result.content[0].text, "echo: x")
    } finally {
      server.child.kill("SIGKILL")
    }
  })

  test("writes diagnostics to stderr only, so stdout stays pure JSON-RPC", async () => {
    const server = startServer()
    try {
      server.child.stdin.write(JSON.stringify(request(1, "ping")) + "\n")
      const [line] = await server.readLines(1)
      assert.deepEqual(JSON.parse(line), { jsonrpc: "2.0", id: 1, result: {} })
      // broken.mjs is reported on stderr, not stdout
      assert.match(server.stderr(), /skipping broken\.mjs/)
    } finally {
      server.child.kill("SIGKILL")
    }
  })

  // Windows has no SIGTERM: child.kill("SIGTERM") is TerminateProcess, so the handler never
  // runs and the exit code is not 0. The graceful path is a POSIX-only assertion.
  test("exits 0 on SIGTERM", { skip: process.platform === "win32" ? "no SIGTERM on Windows" : false }, async () => {
    const server = startServer()
    server.child.stdin.write(JSON.stringify(request(1, "ping")) + "\n")
    await server.readLines(1)
    const exited = new Promise((resolve) => server.child.on("exit", (code, signal) => resolve({ code, signal })))
    server.child.kill("SIGTERM")
    assert.deepEqual(await exited, { code: 0, signal: null })
  })
})
