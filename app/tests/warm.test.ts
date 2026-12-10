import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AgentRecord } from "../shared/bridge"
import { WarmSessions, claudeWarmArgs, codexWarmArgs } from "../electron/services/warm"

/** Minimal stand-in for a spawned CLI: records stdin, lets the test push stdout lines back. */
class FakeChild {
  stdinData: string[] = []
  killed = false
  onWrite: ((line: string) => void) | null = null
  private stdoutCb: ((data: Buffer | string) => void) | null = null
  private errorCb: ((err: Error) => void) | null = null
  readonly stdin = {
    write: (chunk: string) => {
      this.stdinData.push(chunk)
      this.onWrite?.(chunk)
      return true
    },
    end: () => {}
  }
  readonly stdout = { on: (_event: "data", cb: (data: Buffer | string) => void) => { this.stdoutCb = cb } }
  readonly stderr = { on: (_event: "data", _cb: (data: Buffer | string) => void) => undefined }
  on(event: "exit" | "error", cb: ((code: number | null, signal: string | null) => void) | ((err: Error) => void)): unknown {
    if (event === "error") this.errorCb = cb as (err: Error) => void
    return undefined
  }
  emit(line: Record<string, unknown>): void {
    this.stdoutCb?.(JSON.stringify(line) + "\n")
  }
  emitRaw(text: string): void {
    this.stdoutCb?.(text)
  }
  fail(err: Error): void {
    this.errorCb?.(err)
  }
  kill(): boolean {
    this.killed = true
    return true
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

function agent(overrides: Partial<AgentRecord>): AgentRecord {
  return {
    id: "a1",
    name: "Test",
    kind: "claude-code",
    command: "claude",
    args: ["-p"],
    promptVia: "stdin",
    fastStart: true,
    warm: true,
    memoryFile: null,
    autoShare: false,
    ...overrides
  } as AgentRecord
}

const sessions: WarmSessions[] = []
afterEach(() => {
  for (const s of sessions.splice(0)) s.close()
})

function warmWith(
  children: FakeChild[],
  spawnArgs: { cmd: string; args: string[] }[] = [],
  prepare?: (child: FakeChild) => void
) {
  const warm = new WarmSessions({
    spawn: (cmd, args) => {
      spawnArgs.push({ cmd, args })
      const child = new FakeChild()
      children.push(child)
      prepare?.(child)
      return child
    }
  })
  sessions.push(warm)
  return warm
}

/** Answers the JSON-RPC handshake and completes each turn with `text`, or fails it with `failWith`. */
function codexResponder(text: string, failWith?: string) {
  return (child: FakeChild) => {
    child.onWrite = (chunk) => {
      for (const line of chunk.trim().split("\n")) {
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: { threadId?: string; input?: { text: string }[] } }
        if (msg.id == null) return
        if (msg.method === "initialize") child.emit({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex" } })
        else if (msg.method === "thread/start") child.emit({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-1" } } })
        else if (msg.method === "turn/start") {
          child.emit({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } })
          setImmediate(() => {
            if (failWith) {
              child.emit({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "failed", error: { message: failWith } } } })
            } else {
              child.emit({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: text } })
              child.emit({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "completed" } } })
            }
          })
        }
      }
    }
  }
}

describe("claude warm session", () => {
  it("spawns stream-json once and reuses the process for every question", async () => {
    const children: FakeChild[] = []
    const spawned: { cmd: string; args: string[] }[] = []
    const warm = warmWith(children, spawned)
    const record = agent({ })

    const first = warm.ask(record, "first question", { timeoutMs: 5000 })
    await tick()
    expect(spawned).toHaveLength(1)
    expect(spawned[0].args).toContain("--input-format")
    expect(spawned[0].args).toContain("stream-json")
    expect(spawned[0].args).toContain("--include-partial-messages")
    expect(spawned[0].args).toContain("--strict-mcp-config")
    const sent = JSON.parse(children[0].stdinData[0]) as { type: string; message: { content: { text: string }[] } }
    expect(sent.type).toBe("user")
    expect(sent.message.content[0].text).toBe("first question")
    children[0].emit({ type: "result", result: "PONG", is_error: false, usage: { input_tokens: 12 } })
    expect(await first).toBe("PONG")

    const second = warm.ask(record, "second question", { timeoutMs: 5000 })
    await tick()
    expect(spawned).toHaveLength(1)
    expect(children[0].stdinData).toHaveLength(2)
    children[0].emit({ type: "result", result: "PONG2", is_error: false })
    expect(await second).toBe("PONG2")
  })

  it("falls back to the streamed deltas when the result carries no text", async () => {
    const children: FakeChild[] = []
    const warm = warmWith(children)
    const answer = warm.ask(agent({}), "hello", { timeoutMs: 5000 })
    await tick()
    for (const piece of ["Hel", "lo", " there"]) {
      children[0].emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: piece } } })
    }
    children[0].emit({ type: "result", is_error: false })
    expect(await answer).toBe("Hello there")
  })

  it("rejects on an error result and drops the process so the next question starts clean", async () => {
    const children: FakeChild[] = []
    const warm = warmWith(children)
    const answer = warm.ask(agent({}), "hello", { timeoutMs: 5000 })
    await tick()
    children[0].emit({ type: "result", result: "rate limited", is_error: true })
    await expect(answer).rejects.toThrow(/rate limited/)
  })

  it("serialises concurrent questions instead of interleaving turns", async () => {
    const children: FakeChild[] = []
    const warm = warmWith(children)
    const record = agent({})
    const first = warm.ask(record, "one", { timeoutMs: 5000 })
    const second = warm.ask(record, "two", { timeoutMs: 5000 })
    await tick()
    expect(children[0].stdinData).toHaveLength(1)
    children[0].emit({ type: "result", result: "a" })
    expect(await first).toBe("a")
    await tick()
    expect(children[0].stdinData).toHaveLength(2)
    children[0].emit({ type: "result", result: "b" })
    expect(await second).toBe("b")
  })
})

describe("codex warm session", () => {
  it("handshakes app-server once and keeps the same thread across turns", async () => {
    const children: FakeChild[] = []
    const spawned: { cmd: string; args: string[] }[] = []
    const turns: { threadId: string; text: string }[] = []
    const respond = codexResponder("PONG")
    const warm = warmWith(children, spawned, (child) => {
      respond(child)
      const original = child.onWrite
      child.onWrite = (chunk) => {
        original?.(chunk)
        for (const line of chunk.trim().split("\n")) {
          const msg = JSON.parse(line) as { method?: string; params?: { threadId?: string; input?: { text: string }[] } }
          if (msg.method === "turn/start" && msg.params?.input) turns.push({ threadId: msg.params.threadId ?? "", text: msg.params.input[0].text })
        }
      }
    })
    const record = agent({ kind: "codex", command: "codex", args: ["exec"], promptVia: "stdin" })

    expect(await warm.ask(record, "first", { timeoutMs: 5000 })).toBe("PONG")
    expect(spawned[0].args[spawned[0].args.length - 1]).toBe("app-server")
    expect(spawned[0].args).not.toContain("exec")
    expect(await warm.ask(record, "second", { timeoutMs: 5000 })).toBe("PONG")
    expect(children).toHaveLength(1)
    expect(turns).toEqual([
      { threadId: "thread-1", text: "first" },
      { threadId: "thread-1", text: "second" }
    ])
  })

  it("rejects the turn when codex reports a failure", async () => {
    const children: FakeChild[] = []
    const warm = warmWith(children, [], codexResponder("", "not logged in"))
    const record = agent({ kind: "codex", command: "codex", args: ["exec"] })
    await expect(warm.ask(record, "hello", { timeoutMs: 5000 })).rejects.toThrow(/not logged in/)
  })
})

describe("hermes warm session", () => {
  it("carries the session id from the usage file into the next question", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-warm-"))
    const script = path.join(dir, "hermes-fake.mjs")
    fs.writeFileSync(
      script,
      [
        "#!/usr/bin/env node",
        "const args = process.argv.slice(2)",
        "const i = args.indexOf('--usage-file')",
        "if (i >= 0) (await import('node:fs')).writeFileSync(args[i + 1], JSON.stringify({ session_id: 'sid-1' }))",
        "const z = args.indexOf('-z')",
        "const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'none'",
        "console.log('PONG ' + resumed + ' ' + args[z + 1])"
      ].join("\n")
    )
    fs.chmodSync(script, 0o755)
    const warm = new WarmSessions()
    sessions.push(warm)
    // A shebang script only starts by itself on macOS and Linux; Windows has to be told to run it with node.
    const windows = process.platform === "win32"
    const record = agent({
      kind: "hermes",
      command: windows ? process.execPath : script,
      args: windows ? [script, "-z"] : ["-z"],
      promptVia: "arg"
    })

    const first = await warm.ask(record, "first", { timeoutMs: 10_000 })
    expect(first).toContain("PONG none first")
    const second = await warm.ask(record, "second", { timeoutMs: 10_000 })
    expect(second).toContain("PONG sid-1 second")
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe("argument builders", () => {
  it("never duplicates stream flags the user already set", () => {
    const args = claudeWarmArgs(agent({ args: ["-p", "--output-format", "json"], fastStart: false }))
    expect(args.filter((a) => a === "--output-format")).toHaveLength(1)
    expect(args).toContain("--input-format")
    expect(args).not.toContain("--strict-mcp-config")
  })

  it("keeps only config and model overrides for the codex app server", () => {
    const args = codexWarmArgs(agent({ kind: "codex", args: ["exec", "-c", "model_reasoning_effort=low", "--model", "o3"] }))
    expect(args).toEqual(["-c", "model_reasoning_effort=low", "--model", "o3", "app-server"])
  })
})

describe("streaming and prewarm", () => {
  it("reports the answer so far as Claude streams it", async () => {
    const children: FakeChild[] = []
    const warm = warmWith(children)
    const seen: string[] = []
    const answer = warm.ask(agent({}), "hello", { timeoutMs: 5000, onPartial: (text) => seen.push(text) })
    await tick()
    children[0].emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } } })
    children[0].emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } } })
    children[0].emit({ type: "result", result: "Hello" })
    expect(await answer).toBe("Hello")
    expect(seen).toEqual(["Hel", "Hello"])
  })

  it("reports the answer so far as Codex streams it", async () => {
    const children: FakeChild[] = []
    const seen: string[] = []
    const respond = codexResponder("PONG")
    const warm = warmWith(children, [], respond)
    const record = agent({ kind: "codex", command: "codex", args: ["exec"] })
    expect(await warm.ask(record, "hi", { timeoutMs: 5000, onPartial: (text) => seen.push(text) })).toBe("PONG")
    expect(seen).toEqual(["PONG"])
  })

  it("starts a process ahead of the first question and sends it nothing", async () => {
    const children: FakeChild[] = []
    const spawned: { cmd: string; args: string[] }[] = []
    const warm = warmWith(children, spawned)
    warm.prewarm([agent({})])
    expect(spawned).toHaveLength(1)
    expect(children[0].stdinData).toHaveLength(0)
  })

  it("skips the kinds that cannot stay resident, and agents that opted out", async () => {
    const children: FakeChild[] = []
    const spawned: { cmd: string; args: string[] }[] = []
    const warm = warmWith(children, spawned)
    warm.prewarm([
      agent({ id: "h", kind: "hermes", command: "hermes", args: ["-z"] }),
      agent({ id: "c", kind: "command", command: "echo", args: [] }),
      agent({ id: "w", warm: false, kind: "claude-code" })
    ])
    expect(spawned).toHaveLength(0)
  })
})
