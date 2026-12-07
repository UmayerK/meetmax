#!/usr/bin/env node
import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { AGENTS, configSnippet, detectAgents, installCommand } from "./pipeline.mjs"

const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const SERVER_PATH = path.join(here, "server.mjs")
const COMMANDS = ["doctor", "print-config", "install", "tools"]

export const USAGE = `Usage: node cli.mjs <command>

Commands:
  doctor                      Check the bridge, tools, repos, git/gh and installed agents
  print-config <agent>        Print the MCP config to paste into an agent
  install <agent> [--run]     Print the install command (--run executes the claude form)
  tools                       List the available Meetmax tools

Agents: ${Object.keys(AGENTS).join(", ")}
`

export function parseArgs(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith("-")))
  const positional = argv.filter((a) => !a.startsWith("-"))
  const [command, agent] = positional
  const usageError = (error) => ({ ok: false, exitCode: 2, error })

  if (!command || flags.has("--help") || flags.has("-h") || command === "help") {
    // Asking for help is not an error; running with nothing at all is.
    const asked = flags.has("--help") || flags.has("-h") || command === "help"
    return { ok: false, exitCode: asked ? 0 : 2, help: true, error: asked ? null : "Missing command." }
  }
  if (!COMMANDS.includes(command)) return usageError(`Unknown command "${command}".`)
  if (command === "print-config" || command === "install") {
    if (!agent) return usageError(`"${command}" needs an agent: ${Object.keys(AGENTS).join(", ")}.`)
    if (!Object.hasOwn(AGENTS, agent)) return usageError(`Unknown agent "${agent}". Choose one of: ${Object.keys(AGENTS).join(", ")}.`)
  }
  return { ok: true, exitCode: 0, command, agent: agent ?? null, run: flags.has("--run") }
}

export async function discoverTools(dir = path.join(here, "tools"), onError = () => {}) {
  let files = []
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort()
  } catch {
    return []
  }
  const tools = []
  for (const file of files) {
    try {
      const mod = await import(pathToFileURL(path.join(dir, file)).href)
      for (const value of Object.values(mod)) {
        if (value && typeof value.name === "string" && value.name.startsWith("meetmax_") && typeof value.handler === "function") {
          tools.push(value)
        }
      }
    } catch (err) {
      onError(file, err)
    }
  }
  return tools
}

const oneLine = (text) => {
  const first = String(text ?? "").split(/(?<=[.!?])\s/)[0].replace(/\s+/g, " ").trim()
  return first.length > 110 ? `${first.slice(0, 107)}...` : first
}

function resolveBridge(env) {
  if (env.MEETMAX_BRIDGE_URL && env.MEETMAX_BRIDGE_TOKEN) {
    return { url: env.MEETMAX_BRIDGE_URL, token: env.MEETMAX_BRIDGE_TOKEN, source: "environment" }
  }
  const file = env.MEETMAX_BRIDGE_FILE || path.join(env.HOME ?? os.homedir(), ".meetmax", "bridge.json")
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!data.url || !data.token) return { error: `${file} is missing "url" or "token"` }
    return { url: env.MEETMAX_BRIDGE_URL || data.url, token: env.MEETMAX_BRIDGE_TOKEN || data.token, source: file }
  } catch (err) {
    return { error: err.code === "ENOENT" ? `${file} not found — start the Meetmax app` : `cannot read ${file}: ${err.message}` }
  }
}

async function binaryVersion(cmd, args) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 5000 })
    return stdout.split("\n")[0].trim()
  } catch {
    return null
  }
}

export async function runDoctor(env = process.env, out = (line) => console.log(line)) {
  let failed = false
  const report = (level, text) => {
    if (level === "fail") failed = true
    out(`${level.padEnd(4)}  ${text}`)
  }

  const bridge = resolveBridge(env)
  if (bridge.error) {
    report("fail", `bridge: ${bridge.error}`)
  } else {
    report("ok", `bridge: found (${bridge.source})`)
    try {
      const res = await fetch(`${bridge.url.replace(/\/$/, "")}/health`, {
        headers: { Authorization: `Bearer ${bridge.token}` },
        signal: AbortSignal.timeout(3000)
      })
      if (res.status === 401) {
        report("fail", "bridge: reachable but the token was rejected — restart the Meetmax app")
      } else if (!res.ok) {
        report("fail", `bridge: /health answered HTTP ${res.status}`)
      } else {
        const h = await res.json()
        report("ok", `bridge: reachable (${h.app} ${h.version}, meeting ${h.meeting?.status ?? "unknown"}, ${h.agents ?? 0} agents)`)
      }
    } catch (err) {
      report("fail", `bridge: not reachable at ${bridge.url} (${err.cause?.code ?? err.message})`)
    }
  }

  const tools = await discoverTools(undefined, (file, err) => report("fail", `tools: ${file} failed to load (${err.message})`))
  report(tools.length ? "ok" : "fail", `tools: ${tools.length} found`)

  const reposFile = path.join(env.HOME ?? os.homedir(), ".meetmax", "repos.json")
  if (env.MEETMAX_REPOS || fs.existsSync(reposFile)) {
    report("ok", `repos: configured (${env.MEETMAX_REPOS ? "MEETMAX_REPOS" : reposFile})`)
  } else {
    report("warn", "repos: none configured — repository tools have nothing to read")
  }

  const git = await binaryVersion("git", ["--version"])
  report(git ? "ok" : "fail", git ? `git: ${git}` : "git: not found on PATH")
  const gh = await binaryVersion("gh", ["--version"])
  report(gh ? "ok" : "warn", gh ? `gh: ${gh}` : "gh: not found (optional, needed for pull request tools)")

  const agents = detectAgents({ env })
  report(agents.length ? "ok" : "warn", agents.length ? `agents: ${agents.map((a) => AGENTS[a].label).join(", ")}` : "agents: none detected")
  return failed ? 1 : 0
}

export async function main(argv, io = {}) {
  const out = io.out ?? ((text) => process.stdout.write(`${text}\n`))
  const err = io.err ?? ((text) => process.stderr.write(`${text}\n`))
  const parsed = parseArgs(argv)
  if (!parsed.ok) {
    if (parsed.exitCode === 0) {
      out(USAGE.trimEnd())
    } else {
      err(`${parsed.error}\n\n${USAGE.trimEnd()}`)
    }
    return parsed.exitCode
  }

  if (parsed.command === "doctor") return runDoctor(io.env ?? process.env, out)

  if (parsed.command === "print-config") {
    out(configSnippet(parsed.agent, { serverPath: SERVER_PATH }).trimEnd())
    return 0
  }

  if (parsed.command === "install") {
    const plan = installCommand(parsed.agent, { serverPath: SERVER_PATH })
    if (!plan.command) {
      out(plan.note)
      return 0
    }
    out([plan.command, ...plan.args].join(" "))
    if (!parsed.run) {
      out("Add --run to execute it.")
      return 0
    }
    try {
      await execFileAsync(plan.command, plan.args, { timeout: 30000 })
      out(plan.note)
      return 0
    } catch (e) {
      err(`Could not run ${plan.command}: ${e.code === "ENOENT" ? "not found on PATH" : e.message}`)
      return 1
    }
  }

  const tools = await discoverTools(undefined, (file, e) => err(`warning: ${file} failed to load (${e.message})`))
  for (const tool of tools) out(`${tool.name}  ${oneLine(tool.description)}`)
  return 0
}

const invoked = process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url
if (invoked) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
