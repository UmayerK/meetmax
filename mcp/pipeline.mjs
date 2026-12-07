import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const SERVER_NAME = "meetmax"

export const AGENTS = {
  "claude-code": { label: "Claude Code", configPath: "~/.claude.json", format: "json", detectDir: null },
  codex: { label: "Codex", configPath: "~/.codex/config.toml", format: "toml", detectDir: ".codex" },
  hermes: { label: "Hermes", configPath: "~/.hermes/config.yaml", format: "yaml", detectDir: ".hermes" },
  cursor: { label: "Cursor", configPath: "~/.cursor/mcp.json", format: "json", detectDir: ".cursor" },
  generic: { label: "Any MCP client", configPath: null, format: "json", detectDir: null }
}

function agentOrThrow(agentId) {
  const agent = Object.hasOwn(AGENTS, agentId) ? AGENTS[agentId] : null
  if (!agent) throw new Error(`Unknown agent "${agentId}". Choose one of: ${Object.keys(AGENTS).join(", ")}.`)
  return agent
}

function requireServerPath(serverPath) {
  if (!serverPath) throw new Error("serverPath is required.")
  return serverPath
}

// JSON string literals are also valid TOML basic strings and YAML double-quoted scalars.
const q = (value) => JSON.stringify(value)

export function configSnippet(agentId, { serverPath, nodePath = process.execPath } = {}) {
  const agent = agentOrThrow(agentId)
  requireServerPath(serverPath)
  if (agent.format === "toml") {
    return `[mcp_servers.${SERVER_NAME}]\ncommand = ${q(nodePath)}\nargs = [${q(serverPath)}]\n`
  }
  if (agent.format === "yaml") {
    return `mcp_servers:\n  ${SERVER_NAME}:\n    command: ${q(nodePath)}\n    args:\n      - ${q(serverPath)}\n`
  }
  const entry = { command: nodePath, args: [serverPath] }
  if (agentId === "claude-code") entry.type = "stdio"
  return `${JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2)}\n`
}

export function installCommand(agentId, { serverPath, nodePath = "node" } = {}) {
  const agent = agentOrThrow(agentId)
  requireServerPath(serverPath)
  if (agentId === "claude-code") {
    return {
      command: "claude",
      args: ["mcp", "add", SERVER_NAME, "--", nodePath, serverPath],
      note: "Registers the Meetmax MCP server with Claude Code."
    }
  }
  const where = agent.configPath
    ? `Add this to ${agent.configPath}`
    : "Add this to your MCP client's server configuration"
  return {
    command: null,
    args: [],
    note: `${where}, then restart ${agent.label}. Run \`print-config ${agentId}\` to get the text to paste.`
  }
}

function onPath(env, existsSync, name) {
  const dirs = String(env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)
  const names = process.platform === "win32" ? [`${name}.exe`, `${name}.cmd`, name] : [name]
  return dirs.some((dir) => names.some((n) => existsSync(path.join(dir, n))))
}

export function detectAgents({ env = process.env, existsSync = fs.existsSync, home } = {}) {
  const base = home ?? env.HOME ?? env.USERPROFILE ?? os.homedir()
  const found = []
  for (const [id, agent] of Object.entries(AGENTS)) {
    if (id === "generic") continue
    const present = id === "claude-code" ? onPath(env, existsSync, "claude") : existsSync(path.join(base, agent.detectDir))
    if (present) found.push(id)
  }
  return found
}

export function buildToolPrompt(toolNames = []) {
  const names = [...toolNames]
  const parts = [`You have Meetmax tools: ${names.length ? names.join(", ") : "none connected"}.`]
  if (names.includes("meetmax_meeting_context")) {
    parts.push("Use meetmax_meeting_context before answering questions about the current call.")
  }
  if (names.includes("meetmax_pr_author")) {
    parts.push("Use meetmax_pr_author for \"who wrote this\".")
  }
  return parts.join(" ")
}
