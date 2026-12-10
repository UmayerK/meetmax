import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { parseArgs } from "../cli.mjs"
import { AGENTS, buildToolPrompt, configSnippet, detectAgents, installCommand } from "../pipeline.mjs"

const serverPath = "/opt/meetmax/mcp/server.mjs"
const nodePath = "/usr/local/bin/node"

test("AGENTS covers the five clients with their config paths", () => {
  assert.deepEqual(Object.keys(AGENTS), ["claude-code", "codex", "hermes", "cursor", "generic"])
  assert.equal(AGENTS["claude-code"].configPath, "~/.claude.json")
  assert.equal(AGENTS.codex.configPath, "~/.codex/config.toml")
  assert.equal(AGENTS.hermes.configPath, "~/.hermes/config.yaml")
  assert.equal(AGENTS.cursor.configPath, "~/.cursor/mcp.json")
  assert.equal(AGENTS.generic.configPath, null)
})

for (const id of ["claude-code", "cursor", "generic"]) {
  test(`configSnippet(${id}) is valid JSON with an mcpServers entry`, () => {
    const parsed = JSON.parse(configSnippet(id, { serverPath, nodePath }))
    assert.deepEqual(parsed.mcpServers.meetmax.args, [serverPath])
    assert.equal(parsed.mcpServers.meetmax.command, nodePath)
  })
}

test("configSnippet defaults nodePath to the current executable", () => {
  const parsed = JSON.parse(configSnippet("generic", { serverPath }))
  assert.equal(parsed.mcpServers.meetmax.command, process.execPath)
})

test("configSnippet(codex) is a TOML table", () => {
  const text = configSnippet("codex", { serverPath, nodePath })
  assert.match(text, /^\[mcp_servers\.meetmax\]$/m)
  assert.match(text, /^command = "\/usr\/local\/bin\/node"$/m)
  assert.match(text, /^args = \["\/opt\/meetmax\/mcp\/server\.mjs"\]$/m)
})

test("configSnippet(hermes) is YAML under mcp_servers", () => {
  const text = configSnippet("hermes", { serverPath, nodePath })
  assert.match(text, /^mcp_servers:\n {2}meetmax:\n {4}command: "\/usr\/local\/bin\/node"\n {4}args:\n {6}- "\/opt\/meetmax\/mcp\/server\.mjs"\n$/)
})

test("configSnippet escapes awkward paths", () => {
  const odd = 'C:\\Program Files\\"x"\\server.mjs'
  assert.deepEqual(JSON.parse(configSnippet("cursor", { serverPath: odd, nodePath })).mcpServers.meetmax.args, [odd])
  assert.ok(configSnippet("codex", { serverPath: odd, nodePath }).includes(JSON.stringify(odd)))
})

test("every snippet contains the server path", () => {
  for (const id of Object.keys(AGENTS)) assert.ok(configSnippet(id, { serverPath, nodePath }).includes(serverPath), id)
})

test("configSnippet rejects unknown agents and a missing serverPath", () => {
  assert.throws(() => configSnippet("vim", { serverPath }), /Unknown agent "vim"/)
  assert.throws(() => configSnippet("codex", {}), /serverPath is required/)
  assert.throws(() => configSnippet("__proto__", { serverPath }), /Unknown agent/)
})

test("installCommand(claude-code) is claude mcp add", () => {
  const plan = installCommand("claude-code", { serverPath })
  assert.equal(plan.command, "claude")
  assert.deepEqual(plan.args, ["mcp", "add", "meetmax", "--", "node", serverPath])
  assert.equal(typeof plan.note, "string")
})

test("installCommand for other clients has no command and points at the config file", () => {
  for (const id of ["codex", "hermes", "cursor", "generic"]) {
    const plan = installCommand(id, { serverPath })
    assert.equal(plan.command, null, id)
    assert.match(plan.note, /print-config/)
    if (AGENTS[id].configPath) assert.ok(plan.note.includes(AGENTS[id].configPath), id)
  }
})

test("detectAgents uses PATH and home directories only", () => {
  // Absolute, platform-correct fixtures: a POSIX "PATH" string does not split on Windows,
  // where the delimiter is ";" and path.join("/usr/bin", ...) is not an absolute path.
  const home = path.resolve("home-u")
  const bin = path.resolve("usr-bin")
  const present = new Set([path.join(bin, "claude"), path.join(home, ".codex"), path.join(home, ".cursor")])
  const existsSync = (p) => present.has(p)
  const env = { HOME: home, PATH: [path.resolve("bin"), bin].join(path.delimiter) }
  const found = detectAgents({ env, existsSync })
  assert.deepEqual(found, ["claude-code", "codex", "cursor"])
})

test("detectAgents finds nothing on an empty machine", () => {
  assert.deepEqual(detectAgents({ env: { HOME: "/h", PATH: "/bin" }, existsSync: () => false }), [])
})

test("buildToolPrompt names the tools and when to use them", () => {
  const names = ["meetmax_meeting_context", "meetmax_pr_author", "meetmax_repo_read"]
  const prompt = buildToolPrompt(names)
  for (const n of names) assert.ok(prompt.includes(n), n)
  assert.match(prompt, /Use meetmax_meeting_context before answering questions about the current call/)
  assert.match(prompt, /meetmax_pr_author for "who wrote this"/)
  assert.ok(prompt.split(/(?<=\.)\s/).length <= 3)
})

test("buildToolPrompt does not mention tools that are not connected", () => {
  const prompt = buildToolPrompt(["meetmax_repo_read"])
  assert.doesNotMatch(prompt, /pr_author|meeting_context/)
})

test("parseArgs accepts the four commands", () => {
  assert.deepEqual(parseArgs(["doctor"]), { ok: true, exitCode: 0, command: "doctor", agent: null, run: false })
  assert.equal(parseArgs(["tools"]).command, "tools")
  assert.equal(parseArgs(["print-config", "codex"]).agent, "codex")
  const install = parseArgs(["install", "claude-code", "--run"])
  assert.equal(install.run, true)
  assert.equal(install.agent, "claude-code")
})

test("parseArgs returns exit code 2 for usage errors", () => {
  for (const argv of [[], ["bogus"], ["print-config"], ["install", "vim"], ["print-config", "__proto__"]]) {
    const res = parseArgs(argv)
    assert.equal(res.ok, false, argv.join(" "))
    assert.equal(res.exitCode, 2, argv.join(" "))
  }
  assert.match(parseArgs(["bogus"]).error, /Unknown command "bogus"/)
})

test("parseArgs treats --help as success", () => {
  const res = parseArgs(["--help"])
  assert.equal(res.exitCode, 0)
  assert.equal(res.help, true)
})
