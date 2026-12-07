import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AgentError, AgentsStore, MAX_ASK_CHARS, MAX_PUSH_CHARS, defaultExec, type Exec, type ExecOptions } from "../electron/services/agents"

const dirs: string[] = []
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-agents-"))
  dirs.push(dir)
  return dir
}
function newStore(dir = tmpDir()): { store: AgentsStore; dir: string; file: string } {
  const file = path.join(dir, "agents.json")
  return { store: new AgentsStore(file), dir, file }
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** An exec that records what it was called with and answers with `result`. */
function fakeExec(result: Partial<{ stdout: string; stderr: string; code: number }> = {}) {
  const calls: { cmd: string; args: string[]; opts: ExecOptions }[] = []
  const exec: Exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    return { stdout: "", stderr: "", code: 0, ...result }
  }
  return { exec, calls }
}

describe("AgentsStore registry", () => {
  it("fills in the default command per kind", () => {
    const { store } = newStore()
    expect(store.add({ name: "Claude", kind: "claude-code" }).command).toBe("claude")
    expect(store.add({ name: "Codex", kind: "codex" }).command).toBe("codex")
    expect(store.add({ name: "Hermes", kind: "hermes" }).command).toBe("hermes")
    expect(store.add({ name: "Mine", kind: "command", command: "my-agent", args: ["--chat"] })).toMatchObject({
      command: "my-agent",
      args: ["--chat"],
      memoryFile: null,
      autoShare: false
    })
    // An explicit command beats the default.
    expect(store.add({ name: "Wrapped", kind: "claude-code", command: "/opt/bin/claude" }).command).toBe("/opt/bin/claude")
  })

  it("persists adds, updates and removals across instances, and emits changed", () => {
    const { store, dir, file } = newStore()
    let changes = 0
    store.on("changed", () => (changes += 1))
    const a = store.add({ name: "  Claude  ", kind: "claude-code", autoShare: true })
    const b = store.add({ name: "Other", kind: "codex" })
    expect(a.name).toBe("Claude")
    store.update(b.id, { name: "Codex CLI", autoShare: true, args: ["exec"] })
    expect(store.remove(a.id)).toBe(true)
    expect(store.remove(a.id)).toBe(false)
    expect(changes).toBe(4)

    const reloaded = new AgentsStore(path.join(dir, "agents.json"))
    expect(reloaded.list()).toEqual([{ id: b.id, name: "Codex CLI", kind: "codex", command: "codex", args: ["exec"], promptVia: "stdin", fastStart: true, warm: true, memoryFile: null, autoShare: true }])
    expect(reloaded.get(b.id)?.name).toBe("Codex CLI")
    expect(reloaded.get(a.id)).toBeNull()
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it("returns copies, so callers cannot edit the registry in place", () => {
    const { store } = newStore()
    const a = store.add({ name: "A", kind: "codex", args: ["x"] })
    store.list()[0].args.push("y")
    store.list()[0].name = "changed"
    expect(store.get(a.id)).toMatchObject({ name: "A", args: ["x"] })
  })

  it("switches to the new kind's default command when only the kind changes", () => {
    const { store } = newStore()
    const a = store.add({ name: "A", kind: "claude-code" })
    expect(store.update(a.id, { kind: "codex" }).command).toBe("codex")
    expect(store.update(a.id, { kind: "hermes", command: "my-hermes" }).command).toBe("my-hermes")
  })

  it("rejects invalid agents with a readable message", () => {
    const { store } = newStore()
    expect(() => store.add({ name: "  ", kind: "codex" })).toThrow("Name is required")
    expect(() => store.add({ name: "x", kind: "nope" as never })).toThrow("Unknown agent kind")
    expect(() => store.add({ name: "x", kind: "command" })).toThrow("Command is required")
    expect(() => store.add({ name: "x", kind: "command", command: "a\nb" })).toThrow("Invalid command")
    expect(() => store.add({ name: "x", kind: "codex", args: "-p" as never })).toThrow("Invalid arguments")
    expect(() => store.add({ name: "x", kind: "codex", args: [1 as never] })).toThrow("Invalid arguments")
    expect(() => store.add({ name: "x", kind: "codex", memoryFile: "relative/notes.md" })).toThrow("absolute path")
    expect(() => store.add({ name: "x".repeat(81), kind: "codex" })).toThrow("Name is too long")
    expect(() => store.update("missing", { name: "y" })).toThrow(AgentError)
    expect(store.list()).toEqual([])
  })

  it("expands ~ in the memory file and treats an empty one as none", () => {
    const { store } = newStore()
    expect(store.add({ name: "H", kind: "codex", memoryFile: "~/notes/meetmax.md" }).memoryFile).toBe(path.join(os.homedir(), "notes", "meetmax.md"))
    expect(store.add({ name: "E", kind: "codex", memoryFile: "  " }).memoryFile).toBeNull()
  })

  it("skips a hand-edited entry that no longer validates instead of failing", () => {
    const dir = tmpDir()
    const file = path.join(dir, "agents.json")
    fs.writeFileSync(file, JSON.stringify([{ id: "a1", name: "Good", kind: "codex" }, { id: "a2", name: "", kind: "codex" }, { id: "a3", name: "Bad", kind: "wat" }]))
    expect(new AgentsStore(file).list().map((a) => a.id)).toEqual(["a1"])
    fs.writeFileSync(file, "{ not json")
    expect(new AgentsStore(file).list()).toEqual([])
  })
})

describe("AgentsStore.push", () => {
  it("appends a markdown block per push, creating directories", async () => {
    const { store, dir } = newStore()
    const memoryFile = path.join(dir, "deep", "er", "memory.md")
    const agent = store.add({ name: "Claude", kind: "claude-code", memoryFile })
    const first = await store.push(agent.id, { transcript: "We agreed to ship on Friday.", title: "Launch\nsync", startedAt: "2026-05-01T10:00:00.000Z" })
    await store.push(agent.id, { transcript: "Second meeting.", title: "Retro", startedAt: "2026-05-02T10:00:00.000Z" })
    expect(first).toEqual({ delivered: ["file"] })
    const text = fs.readFileSync(memoryFile, "utf8")
    expect(text).toContain("## Launch sync — 2026-05-01T10:00:00.000Z\n\nWe agreed to ship on Friday.\n")
    expect(text).toContain("## Retro — 2026-05-02T10:00:00.000Z\n\nSecond meeting.\n")
    expect(text.indexOf("Launch sync")).toBeLessThan(text.indexOf("Retro"))
    if (process.platform !== "win32") expect(fs.statSync(memoryFile).mode & 0o777).toBe(0o600)
  })

  it("falls back to a default title and today's date", async () => {
    const { store, dir } = newStore()
    const memoryFile = path.join(dir, "m.md")
    const agent = store.add({ name: "A", kind: "codex", memoryFile })
    await store.push(agent.id, { transcript: "hello", startedAt: "not a date" })
    expect(fs.readFileSync(memoryFile, "utf8")).toMatch(/^\n## Meeting — \d{4}-\d\d-\d\dT[\d:.]+Z\n\nhello\n$/)
  })

  it("caps one append at 200 000 characters", async () => {
    const { store, dir } = newStore()
    const memoryFile = path.join(dir, "m.md")
    const agent = store.add({ name: "A", kind: "codex", memoryFile })
    await store.push(agent.id, { transcript: "x".repeat(MAX_PUSH_CHARS * 2), title: "Huge" })
    const text = fs.readFileSync(memoryFile, "utf8")
    expect(text.length).toBeLessThanOrEqual(MAX_PUSH_CHARS)
    expect(text).toContain("[truncated]")
    expect(text).toContain("## Huge — ")
  })

  it("does nothing, and reports nothing delivered, without a memory file", async () => {
    const { store } = newStore()
    const agent = store.add({ name: "A", kind: "codex", autoShare: false })
    expect(await store.push(agent.id, { transcript: "hello" })).toEqual({ delivered: [] })
  })

  it("never runs a command to deliver", async () => {
    const { store, dir } = newStore()
    const agent = store.add({ name: "A", kind: "codex", memoryFile: path.join(dir, "m.md") })
    const { exec, calls } = fakeExec()
    await store.push(agent.id, { transcript: "hello" }, exec)
    expect(calls).toEqual([])
  })

  it("rejects an unknown agent", async () => {
    const { store } = newStore()
    await expect(store.push("nope", { transcript: "x" })).rejects.toThrow("Unknown agent")
  })
})

describe("AgentsStore.ask", () => {
  it("passes the prompt on stdin, never in argv", async () => {
    const { store } = newStore()
    const agent = store.add({ name: "Claude", kind: "claude-code", args: ["-p", "--output-format", "text"] })
    const prompt = "what did we decide; rm -rf / $(whoami)"
    const { exec, calls } = fakeExec({ stdout: "  Ship it.\n" })
    expect(await store.ask(agent.id, prompt, exec)).toEqual({ text: "Ship it." })
    expect(calls).toHaveLength(1)
    expect(calls[0].cmd).toBe("claude")
    // Claude Code also gets told to skip the user's MCP servers, which cost seconds to load.
    expect(calls[0].args).toEqual(["-p", "--output-format", "text", "--strict-mcp-config"])
    expect(calls[0].opts.input).toBe(prompt)
    expect(calls[0].args.join(" ")).not.toContain("rm -rf")
    expect(calls[0].opts.timeout).toBe(120_000)
  })

  it("sends the question as the last argument when the agent takes it that way", async () => {
    const { store } = newStore()
    // Hermes reads its question from -z and treats a piped prompt as empty.
    const agent = store.add({ name: "Hermes", kind: "hermes", args: ["-z"] })
    expect(agent.promptVia).toBe("arg")
    const { exec, calls } = fakeExec({ stdout: "Nov 30.\n" })
    // A newline cannot survive on a command line: the question arrives as one line.
    expect(await store.ask(agent.id, "When is it?\nPlease be brief.", exec)).toEqual({ text: "Nov 30." })
    expect(calls[0].args).toEqual(["-z", "When is it? Please be brief."])
    expect(calls[0].opts.input).toBeUndefined()
  })

  it("leaves the MCP flags alone when the user set them or turned fast start off", async () => {
    const { store } = newStore()
    const { exec, calls } = fakeExec({ stdout: "ok\n" })
    const own = store.add({ name: "Own", kind: "claude-code", args: ["-p", "--mcp-config", "team.json"] })
    await store.ask(own.id, "hi", exec)
    expect(calls.at(-1)!.args).toEqual(["-p", "--mcp-config", "team.json"])
    const slow = store.add({ name: "Slow", kind: "claude-code", args: ["-p"], fastStart: false })
    await store.ask(slow.id, "hi", exec)
    expect(calls.at(-1)!.args).toEqual(["-p"])
    // Other kinds never get a Claude-only flag; Codex gets the one it needs to run outside a repo.
    const codex = store.add({ name: "Cx", kind: "codex", args: ["exec"] })
    await store.ask(codex.id, "hi", exec)
    expect(calls.at(-1)!.args).toEqual(["exec", "--skip-git-repo-check"])
    const codexOwn = store.add({ name: "Cx2", kind: "codex", args: ["exec", "--skip-git-repo-check"] })
    await store.ask(codexOwn.id, "hi", exec)
    expect(calls.at(-1)!.args).toEqual(["exec", "--skip-git-repo-check"])
  })

  it("keeps stdin as the default for agents that read it", async () => {
    const { store } = newStore()
    expect(store.add({ name: "Claude", kind: "claude-code", args: ["-p"] }).promptVia).toBe("stdin")
    // Explicit choice wins over the kind's default, in both directions.
    expect(store.add({ name: "H2", kind: "hermes", args: ["-z"], promptVia: "stdin" }).promptVia).toBe("stdin")
    expect(store.add({ name: "C2", kind: "claude-code", args: ["-p"], promptVia: "arg" }).promptVia).toBe("arg")
  })

  it("uses the given timeout, clamped to a sane range", async () => {
    const { store } = newStore()
    const agent = store.add({ name: "A", kind: "codex" })
    const { exec, calls } = fakeExec({ stdout: "ok" })
    await store.ask(agent.id, "q", exec, 5_000)
    await store.ask(agent.id, "q", exec, 1)
    await store.ask(agent.id, "q", exec, 99_999_999)
    expect(calls.map((c) => c.opts.timeout)).toEqual([5_000, 1_000, 600_000])
  })

  it("caps the answer at 16 000 characters", async () => {
    const { store } = newStore()
    const agent = store.add({ name: "A", kind: "codex" })
    const { exec } = fakeExec({ stdout: "y".repeat(MAX_ASK_CHARS + 500) })
    expect((await store.ask(agent.id, "q", exec)).text).toHaveLength(MAX_ASK_CHARS)
  })

  it("maps a non-zero exit to an error carrying the stderr tail", async () => {
    const { store } = newStore()
    const agent = store.add({ name: "Codex", kind: "codex" })
    const { exec } = fakeExec({ code: 2, stderr: `${"noise ".repeat(200)}the real problem\n` })
    const error = await store.ask(agent.id, "q", exec).catch((e: Error) => e)
    expect(error).toBeInstanceOf(AgentError)
    expect((error as Error).message).toMatch(/^Codex exited with code 2: /)
    expect((error as Error).message).toContain("the real problem")
    expect((error as Error).message.length).toBeLessThan(600)
  })

  it("explains a command that cannot start, and an empty prompt", async () => {
    const { store } = newStore()
    const agent = store.add({ name: "Hermes", kind: "hermes" })
    const missing: Exec = async () => {
      throw Object.assign(new Error("spawn hermes ENOENT"), { code: "ENOENT" })
    }
    await expect(store.ask(agent.id, "q", missing)).rejects.toThrow('Hermes could not run: the command "hermes" was not found')
    await expect(store.ask(agent.id, "   ", fakeExec().exec)).rejects.toThrow("The prompt is empty")
    await expect(store.ask("nope", "q", fakeExec().exec)).rejects.toThrow("Unknown agent")
  })
})

describe("AgentsStore.test", () => {
  it("reports the first line of --version with a 5 s timeout", async () => {
    const { store } = newStore()
    const agent = store.add({ name: "Claude", kind: "claude-code" })
    const { exec, calls } = fakeExec({ stdout: "\n1.2.3 (Claude Code)\nsecond line\n" })
    expect(await store.test(agent.id, exec)).toEqual({ ok: true, message: "1.2.3 (Claude Code)" })
    expect(calls[0]).toMatchObject({ cmd: "claude", args: ["--version"], opts: { timeout: 5_000 } })
  })

  it("reports failures instead of throwing", async () => {
    const { store } = newStore()
    const agent = store.add({ name: "A", kind: "codex" })
    expect(await store.test(agent.id, fakeExec({ code: 1, stderr: "bad flag\n" }).exec)).toEqual({ ok: false, message: "bad flag" })
    expect(await store.test(agent.id, fakeExec({ code: 3 }).exec)).toEqual({ ok: false, message: "exited with code 3" })
    const missing: Exec = async () => {
      throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" })
    }
    expect(await store.test(agent.id, missing)).toEqual({ ok: false, message: 'the command "codex" was not found' })
  })
})

describe("defaultExec (real child processes, no shell)", () => {
  it("feeds input to stdin and returns stdout", async () => {
    const result = await defaultExec(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "hello from stdin", timeout: 10_000 })
    expect(result).toEqual({ stdout: "hello from stdin", stderr: "", code: 0 })
  })

  it("resolves a non-zero exit with its code and rejects a missing command", async () => {
    const failed = await defaultExec(process.execPath, ["-e", "console.error('boom'); process.exit(3)"], { timeout: 10_000 })
    expect(failed.code).toBe(3)
    expect(failed.stderr).toContain("boom")
    await expect(defaultExec("meetmax-no-such-command-xyz", [], { timeout: 5_000 })).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("does not interpret shell syntax in arguments", async () => {
    const result = await defaultExec(process.execPath, ["-e", "console.log(process.argv[1])", "$(echo hacked) && echo hacked"], { timeout: 10_000 })
    expect(result.stdout.trim()).toBe("$(echo hacked) && echo hacked")
  })

  it("runs in the given cwd, never in the app bundle", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-cwd-"))
    const result = await defaultExec(process.execPath, ["-e", "process.stdout.write(process.cwd())"], { cwd: dir, timeout: 10_000 })
    expect(fs.realpathSync(result.stdout.trim())).toBe(fs.realpathSync(dir))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("kills a command that runs past the timeout", async () => {
    await expect(defaultExec(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { timeout: 300 })).rejects.toThrow("timed out")
  })
})
