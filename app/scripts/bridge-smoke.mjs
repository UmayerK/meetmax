// End-to-end check of the agent bridge: boots the real app headless, waits for the bridge file, then talks to it
// over HTTP and through mcp/server.mjs exactly like an MCP client would.
//   node scripts/bridge-smoke.mjs
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const repo = path.resolve(root, "..")
const require = createRequire(import.meta.url)
const electronBin = require("electron")

// The bridge writes its discovery file wherever MEETMAX_BRIDGE_FILE points; a temp dir keeps the real one untouched.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-bridge-smoke-"))
const bridgeFile = path.join(scratch, "bridge.json")
const userData = path.join(os.tmpdir(), "meetmax-smoke")
const memoryFile = path.join(scratch, "agent-memory.md")

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const report = { steps: [], ok: false }

/** Pulls the job id out of the submit tool's reply. */
function jobIdOf(text) {
  const match = /jobId: ([0-9a-f-]{36})/.exec(text)
  return match ? match[1] : ""
}

function step(name, ok, detail) {
  report.steps.push({ name, ok, detail })
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`)
  return ok
}

async function waitForBridge(file, ms = 120000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"))
      if (cfg?.url && cfg?.token) {
        const ping = await call(cfg.url, cfg.token, "GET", "/health").catch(() => null)
        if (ping?.status === 200) return { cfg, health: ping.body }
      }
    } catch {}
    await sleep(500)
  }
  return null
}

async function call(url, token, method, p, body) {
  const res = await fetch(url + p, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  let parsed = null
  try { parsed = JSON.parse(text) } catch {}
  return { status: res.status, body: parsed ?? text }
}

/** One JSON-RPC round trip helper around a live MCP server process. */
function rpc(child, messages) {
  return new Promise((resolve, reject) => {
    let buf = ""
    const out = []
    const timer = setTimeout(() => reject(new Error("mcp timeout: " + buf)), 30000)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        try { out.push(JSON.parse(line)) } catch { continue }
        if (out.length === messages.length) {
          clearTimeout(timer)
          resolve(out)
        }
      }
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (d) => process.stderr.write(`[mcp] ${d}`))
    child.on("exit", (code) => {
      clearTimeout(timer)
      if (out.length < messages.length) reject(new Error(`mcp exited ${code} after ${out.length} replies`))
    })
    for (const m of messages) child.stdin.write(JSON.stringify(m) + "\n")
  })
}

const build = spawnSync("npx", ["vite", "build"], { cwd: root, stdio: "inherit", shell: true })
if (!step("vite build", build.status === 0)) process.exit(1)

// Two seeded agents: one answers whatever is written to its stdin, one only keeps a memory file.
const echoAgent = {
  id: "echo-1",
  name: "Echo agent",
  kind: "command",
  command: process.execPath,
  args: ["-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write('ECHO: '+s.trim()))"],
  memoryFile: null,
  autoShare: true
}
const memoryAgent = {
  id: "memory-1",
  name: "Claude Code",
  kind: "claude-code",
  command: "claude",
  args: [],
  memoryFile,
  autoShare: true
}
fs.mkdirSync(userData, { recursive: true })
fs.writeFileSync(path.join(userData, "agents.json"), JSON.stringify([echoAgent, memoryAgent], null, 2))
try { fs.rmSync(bridgeFile, { force: true }) } catch {}

const env = {
  ...process.env,
  MEETMAX_SMOKE: "1",
  MEETMAX_SMOKE_BRIDGE: "1",
  MEETMAX_BRIDGE_FILE: bridgeFile,
  ELECTRON_ENABLE_LOGGING: "1"
}
// On Windows there is always a desktop to draw on; xvfb-run only exists on Linux and
// spawning it there fails with ENOENT, which made this gate unreachable on his PC.
const needsXvfb = process.platform !== "win32" && !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
const launch = needsXvfb
  ? spawn("xvfb-run", ["-a", electronBin, ".", "--no-sandbox"], { cwd: root, env })
  : spawn(electronBin, [".", "--no-sandbox"], { cwd: root, env })

let mcp
try {
  const found = await waitForBridge(bridgeFile)
  if (!found) {
    step("bridge file + /health", false, `no reachable bridge at ${bridgeFile}`)
  } else {
    const { cfg, health } = found
    step("bridge file + /health", true, `${cfg.url} app=${health?.app} version=${health?.version} agents=${health?.agents}`)
    report.url = cfg.url

    const unauth = await call(cfg.url, "nope", "GET", "/health")
    step("rejects a bad token", unauth.status === 401, `status ${unauth.status}`)

    const current = await call(cfg.url, cfg.token, "GET", "/meeting/current")
    step("GET /meeting/current", current.status === 200 && typeof current.body?.transcript === "string",
      `status=${current.body?.status} transcriptChars=${current.body?.transcriptChars}`)

    const agents = await call(cfg.url, cfg.token, "GET", "/agents")
    step("GET /agents", agents.status === 200 && agents.body?.agents?.length === 2,
      (agents.body?.agents ?? []).map((a) => a.name).join(", "))

    const pushed = await call(cfg.url, cfg.token, "POST", "/agents/memory-1/push", {
      transcript: "Alice: the relay timeout is too short.\nBob: I will raise it to 30s.",
      title: "Bridge smoke meeting",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString()
    })
    const memoryText = fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, "utf8") : ""
    step("POST /agents/:id/push writes the memory file",
      pushed.status === 200 && memoryText.includes("relay timeout is too short"),
      `${memoryText.length} chars, delivered=${JSON.stringify(pushed.body?.delivered)}`)

    const asked = await call(cfg.url, cfg.token, "POST", "/agents/echo-1/ask", { prompt: "ping" })
    step("POST /agents/:id/ask reaches the agent", asked.status === 200 && /ECHO: ping/.test(asked.body?.text ?? ""),
      JSON.stringify(asked.body?.text))

    const shared = await call(cfg.url, cfg.token, "POST", "/meeting/memory", {
      id: "m1", title: "t", status: "finished", startedAt: null, endedAt: null,
      transcript: "shared note", transcriptChars: 11, notes: "", instructions: "", answers: []
    })
    step("POST /meeting/memory reaches autoShare agents", shared.status === 200 && (shared.body?.delivered?.length ?? 0) > 0,
      JSON.stringify(shared.body?.delivered))

    mcp = spawn(process.execPath, [path.join(repo, "mcp", "server.mjs")], { env: { ...process.env, MEETMAX_BRIDGE_FILE: bridgeFile } })
    const replies = await rpc(mcp, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bridge-smoke", version: "1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "meetmax_meeting_context", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "meetmax_agent_ask", arguments: { agentId: "echo-1", prompt: "through the mcp server" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "meetmax_agent_list", arguments: {} } }
    ])
    const byId = new Map(replies.map((r) => [r.id, r]))
    const res = (id) => byId.get(id)?.result
    const text = (id) => res(id)?.content?.[0]?.text ?? ""
    const tools = res(2)?.tools ?? []
    step("mcp initialize", res(1)?.serverInfo?.name === "meetmax", JSON.stringify(res(1)?.serverInfo))
    step("mcp tools/list", tools.length >= 21, `${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`)
    const ctxText = text(3)
    step("mcp meetmax_meeting_context", ctxText.length > 0, ctxText.slice(0, 160).replace(/\n/g, " | "))
    const askText = text(4)
    step("mcp meetmax_agent_ask", /ECHO: through the mcp server/.test(askText), askText.slice(0, 120))
    const reqs = await rpc(mcp, [
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "meetmax_requests", arguments: {} } }
    ])
    const reqText = reqs[0]?.result?.content?.[0]?.text ?? ""
    step("mcp meetmax_requests", reqText.length > 0, reqText.slice(0, 160).replace(/\n/g, " | "))
    const listText = text(5)
    step("mcp meetmax_agent_list", listText.includes("Echo agent") && listText.includes("Claude Code"), listText.slice(0, 160).replace(/\n/g, " | "))
    const submitted = await rpc(mcp, [
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "meetmax_agent_submit", arguments: { agentId: "echo-1", prompt: "in the background" } } }
    ])
    const submitText = submitted[0]?.result?.content?.[0]?.text ?? ""
    const jobId = jobIdOf(submitText)
    step("mcp meetmax_agent_submit", Boolean(jobId), submitText.slice(0, 120))
    const collected = await rpc(mcp, [
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "meetmax_agent_result", arguments: { jobId, waitMs: 15000 } } }
    ])
    const resultText = collected[0]?.result?.content?.[0]?.text ?? ""
    step("mcp meetmax_agent_result", /ECHO: in the background/.test(resultText), resultText.slice(0, 160).replace(/\n/g, " | "))
    report.tools = tools.map((t) => t.name)
  }
} catch (e) {
  step("harness", false, e.message)
} finally {
  try { mcp?.kill() } catch {}
  try { launch.kill("SIGTERM") } catch {}
  await sleep(1500)
  try { launch.kill("SIGKILL") } catch {}
  report.ok = report.steps.length > 0 && report.steps.every((s) => s.ok)
  console.log("\nBRIDGE_REPORT " + JSON.stringify(report))
  process.exit(report.ok ? 0 : 1)
}
