import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { AgentsStore, type Exec } from "../electron/services/agents"
import { AgentBridge, resolveMcpServer, type BridgeDeps } from "../electron/services/bridge"
import { SettingsStore } from "../electron/services/settings"
import { BRIDGE_TOKEN_BYTES, DEFAULT_BRIDGE_PORT, mcpConfigSnippet } from "../shared/bridge"
import { DEFAULT_PROMPT, type ChatMessage, type Meeting } from "../shared/types"
import type { LedgerView, RequestEntry, RequestUserStatus } from "../shared/requests"
import type { ProjectMemory } from "../shared/projects"
import { MeetingStore } from "../electron/services/meetings"
import { ProjectStore } from "../electron/services/projects"

const dirs: string[] = []
const bridges: AgentBridge[] = []
const sockets: net.Server[] = []

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-bridge-"))
  dirs.push(dir)
  return dir
}

/** A free port well above the default so a running Meetmax on 47913 never interferes. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

function holdPort(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => {
      sockets.push(server)
      resolve(server)
    })
  })
}

function meeting(over: Partial<Meeting> & { id: string; startTime: number }): Meeting {
  const text = over.fullTranscriptText ?? "Nothing was said."
  return {
    title: "A meeting",
    endTime: over.startTime + 60_000,
    duration: 60_000,
    transcript: [],
    fullTranscriptText: text,
    language: "en",
    status: "completed",
    createdAt: over.startTime,
    updatedAt: over.startTime,
    ...over
  }
}

const NOTE_PROMPT = { ...DEFAULT_PROMPT, id: "interview", title: "Interview", content: "Answer as a backend engineer.", notes: "I have 8 years of Go." }

interface Rig {
  bridge: AgentBridge
  base: string
  token: string
  dir: string
  file: string
  port: number
  agents: AgentsStore
  session: { status: "idle" | "connecting" | "recording" | "paused"; startedAt: number | null; text: string }
  meetings: Meeting[]
  history: ChatMessage[]
  settings: { bridgeEnabled: boolean; bridgePort: number }
  logs: string[]
  execCalls: { cmd: string; args: string[]; input?: string }[]
}

async function rig(opts: { start?: boolean; exec?: Exec; projects?: BridgeDeps["projects"]; voice?: BridgeDeps["voice"] } = {}): Promise<Rig> {
  const dir = tmpDir()
  const port = await freePort()
  const settings = { bridgeEnabled: true, bridgePort: port }
  const session: Rig["session"] = { status: "idle", startedAt: null, text: "" }
  const meetings: Meeting[] = []
  const history: ChatMessage[] = []
  const logs: string[] = []
  const execCalls: Rig["execCalls"] = []
  const exec: Exec =
    opts.exec ??
    (async (cmd, args, o) => {
      execCalls.push({ cmd, args, input: o.input })
      return { stdout: `echo: ${o.input}\n`, stderr: "", code: 0 }
    })
  const agents = new AgentsStore(path.join(dir, "agents.json"))
  const file = path.join(dir, ".meetmax", "bridge.json")
  const log = (level: string) => (scope: string, message: string) => void logs.push(`${level} [${scope}] ${message}`)
  const ledgerItems: RequestEntry[] = [
    {
      id: "req_seed",
      text: "Push the billing fix",
      quote: "can you push the billing fix",
      timestamp: "01:00",
      due: "Friday",
      status: "open",
      firstMeetingId: "m1",
      firstAt: 0,
      lastMeetingId: "m1",
      lastAt: 0,
      meetingIds: ["m1"],
      userStatus: null,
      history: []
    }
  ]
  const requests = {
    view: (): LedgerView => ({
      updatedAt: 0,
      open: ledgerItems.filter((i) => i.status === "open"),
      done: ledgerItems.filter((i) => i.status === "done"),
      dropped: ledgerItems.filter((i) => i.status === "dropped"),
      meetings: []
    }),
    setStatus: (id: string, status: RequestUserStatus): LedgerView | null => {
      const item = ledgerItems.find((i) => i.id === id)
      if (!item) return null
      item.status = status
      item.userStatus = status
      return requests.view()
    },
    text: () => "Open requests (1)\n- [req_seed] Push the billing fix — due: Friday"
  }
  const deps: BridgeDeps = {
    settings: { get: () => ({ ...settings, prompts: [DEFAULT_PROMPT, NOTE_PROMPT], activePromptId: "interview" }) },
    session: { state: () => ({ status: session.status, startedAt: session.startedAt }), transcriptText: () => session.text },
    meetings: { list: () => meetings.map((m) => ({ ...m })) },
    agents,
    chat: { getHistory: () => [...history] },
    logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
    version: "9.9.9",
    pid: 4242,
    file,
    mirrorFile: path.join(dir, "userData", "bridge.json"),
    requests,
    ...(opts.projects ? { projects: opts.projects } : {}),
    ...(opts.voice ? { voice: opts.voice } : {}),
    exec
  }
  const bridge = new AgentBridge(deps)
  bridges.push(bridge)
  if (opts.start !== false) await bridge.start()
  const read = () => JSON.parse(fs.readFileSync(file, "utf8")) as { url: string; token: string }
  const info = opts.start === false ? { url: "", token: "" } : read()
  return { bridge, base: info.url, token: info.token, dir, file, port, agents, session, meetings, history, settings, logs, execCalls }
}

async function call(r: Pick<Rig, "base" | "token">, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${r.base}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${r.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    // leave null
  }
  return { status: res.status, json, headers: res.headers, text }
}

afterEach(async () => {
  for (const b of bridges.splice(0)) await b.stop()
  for (const s of sockets.splice(0)) await new Promise<void>((r) => s.close(() => r()))
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe("AgentBridge authentication and discovery file", () => {
  it("writes url, token, app, version and pid to the discovery file (0600) and mirrors it", async () => {
    const r = await rig()
    const info = JSON.parse(fs.readFileSync(r.file, "utf8"))
    expect(info).toEqual({ url: `http://127.0.0.1:${r.port}`, token: expect.stringMatching(/^[0-9a-f]+$/), app: "meetmax", version: "9.9.9", pid: 4242 })
    expect(info.token).toHaveLength(BRIDGE_TOKEN_BYTES * 2)
    expect(JSON.parse(fs.readFileSync(path.join(r.dir, "userData", "bridge.json"), "utf8"))).toEqual(info)
    if (process.platform !== "win32") {
      expect(fs.statSync(r.file).mode & 0o777).toBe(0o600)
      expect(fs.statSync(path.join(r.dir, "userData", "bridge.json")).mode & 0o777).toBe(0o600)
    }
    expect(r.logs.join("\n")).toContain(`listening on http://127.0.0.1:${r.port}`)
    expect(r.logs.join("\n")).not.toContain(info.token)
  })

  it("answers 401 without a token, with a wrong-length token and with a wrong token of the right length", async () => {
    const r = await rig()
    const none = await fetch(`${r.base}/health`)
    expect(none.status).toBe(401)
    expect(await none.json()).toEqual({ error: "Unauthorized" })
    expect((await call({ base: r.base, token: "short" }, "GET", "/health")).status).toBe(401)
    expect((await call({ base: r.base, token: `${r.token}00` }, "GET", "/health")).status).toBe(401)
    expect((await call({ base: r.base, token: "0".repeat(r.token.length) }, "GET", "/health")).status).toBe(401)
    expect((await fetch(`${r.base}/health`, { headers: { Authorization: r.token } })).status).toBe(401)
    expect((await fetch(`${r.base}/health`, { headers: { Authorization: `Basic ${r.token}` } })).status).toBe(401)
    expect((await call(r, "GET", "/health")).status).toBe(200)
  })

  it("does not reveal which paths exist to a caller without a token", async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/nope`)).status).toBe(401)
    expect((await fetch(`${r.base}/health`, { method: "POST" })).status).toBe(401)
  })

  it("sends no CORS headers", async () => {
    const r = await rig()
    const ok = await call(r, "GET", "/health", undefined, { Origin: "https://evil.example" })
    expect([...ok.headers.keys()].filter((h) => h.startsWith("access-control-"))).toEqual([])
    const denied = await fetch(`${r.base}/health`, { headers: { Origin: "https://evil.example" } })
    expect([...denied.headers.keys()].filter((h) => h.startsWith("access-control-"))).toEqual([])
    const preflight = await fetch(`${r.base}/agents`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "GET" } })
    expect([...preflight.headers.keys()].filter((h) => h.startsWith("access-control-"))).toEqual([])
  })

  it("keeps the token across restarts, and rotating it replaces it at once without logging it", async () => {
    const r = await rig()
    const before = r.token
    await r.bridge.stop()
    await r.bridge.start()
    expect(JSON.parse(fs.readFileSync(r.file, "utf8")).token).toBe(before)
    expect((await call(r, "GET", "/health")).status).toBe(200)

    const url = r.bridge.rotateToken()
    expect(url).toBe(`http://127.0.0.1:${r.port}`)
    const rotated = JSON.parse(fs.readFileSync(r.file, "utf8")).token as string
    expect(rotated).not.toBe(before)
    expect(rotated).toMatch(/^[0-9a-f]{64}$/)
    expect((await call(r, "GET", "/health")).status).toBe(401)
    expect((await call({ base: r.base, token: rotated }, "GET", "/health")).status).toBe(200)
    expect(r.logs.join("\n")).not.toContain(rotated)
    expect(r.logs.join("\n")).not.toContain(before)
  })

  it("replaces a token that is too short or not hex", async () => {
    const r = await rig()
    for (const bad of ["abc", "not-hex-not-hex-not-hex-not-hex-not-hex"]) {
      await r.bridge.stop()
      for (const f of [r.file, path.join(r.dir, "userData", "bridge.json")]) fs.writeFileSync(f, JSON.stringify({ token: bad }))
      await r.bridge.start()
      expect(JSON.parse(fs.readFileSync(r.file, "utf8")).token).toMatch(/^[0-9a-f]{64}$/)
    }
  })
})

describe("AgentBridge meeting endpoints", () => {
  it("/health returns the app, version, pid, meeting state and agent count", async () => {
    const r = await rig()
    r.agents.add({ name: "Claude", kind: "claude-code" })
    const res = await call(r, "GET", "/health")
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ app: "meetmax", version: "9.9.9", pid: 4242, meeting: { status: "idle", id: "", title: "" }, agents: 1 })
    expect(res.headers.get("content-type")).toContain("application/json")
  })

  it("/meeting/current carries the transcript, the active prompt and the recent answers", async () => {
    const r = await rig()
    const startedAt = Date.parse("2026-06-01T09:00:00.000Z")
    r.session.status = "recording"
    r.session.startedAt = startedAt
    r.session.text = "Them: What is your Go experience?\nYou: Eight years."
    r.history.push(
      { id: "1", role: "user", kind: "text", text: "Earlier question from yesterday", timestamp: startedAt - 86_400_000 },
      { id: "2", role: "assistant", kind: "text", text: "Yesterday's answer", timestamp: startedAt - 86_399_000 },
      { id: "3", role: "user", kind: "auto", text: "What is your Go experience?", timestamp: startedAt + 1_000 },
      { id: "4", role: "assistant", kind: "auto", text: "**Eight years** of Go.", timestamp: startedAt + 2_000 },
      { id: "5", role: "user", kind: "text", text: "Summarize", timestamp: startedAt + 3_000 },
      { id: "6", role: "assistant", kind: "error", text: "relay down", timestamp: startedAt + 4_000 }
    )
    const res = await call(r, "GET", "/meeting/current")
    expect(res.status).toBe(200)
    expect(res.json).toEqual({
      id: `live_${startedAt}`,
      title: "What is your Go experience",
      status: "recording",
      startedAt: "2026-06-01T09:00:00.000Z",
      endedAt: null,
      transcript: r.session.text,
      transcriptChars: r.session.text.length,
      notes: "I have 8 years of Go.",
      instructions: "Answer as a backend engineer.",
      answers: [{ question: "What is your Go experience?", answer: "**Eight years** of Go.", at: new Date(startedAt + 2_000).toISOString() }]
    })
    r.session.status = "paused"
    expect((await call(r, "GET", "/meeting/current")).json.status).toBe("paused")
    r.session.status = "connecting"
    expect((await call(r, "GET", "/meeting/current")).json.status).toBe("recording")
  })

  it("/meeting/current while idle is an empty idle snapshot, not an error", async () => {
    const r = await rig()
    r.history.push({ id: "1", role: "assistant", kind: "text", text: "stale", timestamp: Date.now() })
    const res = await call(r, "GET", "/meeting/current")
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      id: "",
      status: "idle",
      startedAt: null,
      endedAt: null,
      transcript: "",
      transcriptChars: 0,
      answers: [],
      notes: "I have 8 years of Go.",
      instructions: "Answer as a backend engineer."
    })
  })

  it("keeps only the last 20 answers, oldest first", async () => {
    const r = await rig()
    const startedAt = Date.now() - 1_000_000
    r.session.status = "recording"
    r.session.startedAt = startedAt
    r.session.text = "hello"
    for (let i = 0; i < 25; i++) {
      r.history.push(
        { id: `u${i}`, role: "user", kind: "text", text: `q${i}`, timestamp: startedAt + i * 10 },
        { id: `a${i}`, role: "assistant", kind: "text", text: `a${i}`, timestamp: startedAt + i * 10 + 1 }
      )
    }
    const answers = (await call(r, "GET", "/meeting/current")).json.answers as { question: string }[]
    expect(answers).toHaveLength(20)
    expect(answers[0].question).toBe("q5")
    expect(answers[19].question).toBe("q24")
  })

  it("/meeting/last is a 404 with an error body when nothing is saved", async () => {
    const r = await rig()
    const res = await call(r, "GET", "/meeting/last")
    expect(res.status).toBe(404)
    expect(res.json).toEqual({ error: "No saved meetings yet" })
  })

  it("/meeting/last returns the newest saved meeting as finished", async () => {
    const r = await rig()
    const start = Date.parse("2026-05-01T10:00:00.000Z")
    r.meetings.push(
      meeting({ id: "old", title: "Old one", startTime: start - 86_400_000, fullTranscriptText: "old words" }),
      meeting({ id: "new", title: "Sprint planning", startTime: start, endTime: start + 3_600_000, fullTranscriptText: "We picked three tickets." })
    )
    r.history.push(
      { id: "1", role: "user", kind: "text", text: "Which tickets?", timestamp: start + 5_000 },
      { id: "2", role: "assistant", kind: "text", text: "Three of them.", timestamp: start + 6_000 },
      { id: "3", role: "assistant", kind: "text", text: "Out of range", timestamp: start + 7_200_000 }
    )
    const res = await call(r, "GET", "/meeting/last")
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      id: "new",
      title: "Sprint planning",
      status: "finished",
      startedAt: "2026-05-01T10:00:00.000Z",
      endedAt: "2026-05-01T11:00:00.000Z",
      transcript: "We picked three tickets.",
      transcriptChars: "We picked three tickets.".length,
      notes: "I have 8 years of Go.",
      answers: [{ question: "Which tickets?", answer: "Three of them." }]
    })
  })

  it("/meetings filters case-insensitively, newest first, with a snippet around the first hit, and honours limit", async () => {
    const r = await rig()
    const day = 86_400_000
    const t0 = Date.parse("2026-05-01T10:00:00.000Z")
    const filler = "lorem ipsum ".repeat(30)
    r.meetings.push(
      meeting({ id: "a", title: "Budget review", startTime: t0, fullTranscriptText: `${filler}the Kubernetes migration slipped a week ${filler}` }),
      meeting({ id: "b", title: "Kubernetes sync", startTime: t0 + day, fullTranscriptText: "short talk" }),
      meeting({ id: "c", title: "Lunch", startTime: t0 + 2 * day, fullTranscriptText: "we discussed KUBERNETES costs" }),
      meeting({ id: "d", title: "Unrelated", startTime: t0 + 3 * day, fullTranscriptText: "nothing here" })
    )
    const hits = (await call(r, "GET", "/meetings?q=kubernetes")).json.meetings as any[]
    expect(hits.map((h) => h.id)).toEqual(["c", "b", "a"])
    const a = hits.find((h) => h.id === "a")
    expect(a.snippet).toContain("Kubernetes migration slipped")
    expect(a.snippet.startsWith("…")).toBe(true)
    expect(a.snippet.endsWith("…")).toBe(true)
    // ±80 chars around the hit, plus the two ellipses.
    expect(a.snippet.length).toBeLessThanOrEqual("kubernetes".length + 160 + 2)
    expect(a.chars).toBe(r.meetings[0].fullTranscriptText.length)
    expect(a).toMatchObject({ title: "Budget review", startedAt: "2026-05-01T10:00:00.000Z", endedAt: "2026-05-01T10:01:00.000Z" })
    expect(hits.find((h) => h.id === "c").snippet).toBe("we discussed KUBERNETES costs")
    // A hit only in the title falls back to the start of the transcript.
    expect(hits.find((h) => h.id === "b").snippet).toBe("short talk")

    expect(((await call(r, "GET", "/meetings?q=kubernetes&limit=2")).json.meetings as any[]).map((h) => h.id)).toEqual(["c", "b"])
    expect(((await call(r, "GET", "/meetings?q=zzz-nothing")).json.meetings as any[])).toEqual([])
    // No query lists everything, newest first.
    expect(((await call(r, "GET", "/meetings")).json.meetings as any[]).map((h) => h.id)).toEqual(["d", "c", "b", "a"])
    // A junk limit does not break the request.
    expect((await call(r, "GET", "/meetings?limit=abc")).status).toBe(200)
  })

  it("searchMeetings is a plain method too", async () => {
    const r = await rig({ start: false })
    r.meetings.push(meeting({ id: "x", startTime: 1, title: "Hello", fullTranscriptText: "the quick brown fox" }))
    expect(r.bridge.searchMeetings("QUICK", 5).map((m) => m.id)).toEqual(["x"])
    expect(r.bridge.searchMeetings("slow", 5)).toEqual([])
  })
})

describe("AgentBridge agent endpoints", () => {
  it("/agents lists the record fields only", async () => {
    const r = await rig()
    const a = r.agents.add({ name: "Claude", kind: "claude-code", args: ["-p"], memoryFile: path.join(r.dir, "mem.md"), autoShare: true })
    const res = await call(r, "GET", "/agents")
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ agents: [{ id: a.id, name: "Claude", kind: "claude-code", command: "claude", args: ["-p"], promptVia: "stdin", fastStart: true, warm: true, memoryFile: path.join(r.dir, "mem.md"), autoShare: true }] })
    expect(Object.keys(res.json.agents[0]).sort()).toEqual(["args", "autoShare", "command", "fastStart", "id", "kind", "memoryFile", "name", "promptVia", "warm"])
    expect(res.text).not.toContain(r.token)
  })

  it("POST /agents/:id/push appends the transcript to the agent's memory file", async () => {
    const r = await rig()
    const memoryFile = path.join(r.dir, "memory", "claude.md")
    const a = r.agents.add({ name: "Claude", kind: "claude-code", memoryFile })
    const res = await call(r, "POST", `/agents/${a.id}/push`, { transcript: "Decision: ship on Friday.", title: "Launch sync", notes: "private notes", startedAt: "2026-05-01T10:00:00.000Z" })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ delivered: ["file"], agent: a.id })
    const text = fs.readFileSync(memoryFile, "utf8")
    expect(text).toContain("## Launch sync — 2026-05-01T10:00:00.000Z")
    expect(text).toContain("Decision: ship on Friday.")
    // The user's background notes are not part of what an agent remembers.
    expect(text).not.toContain("private notes")
  })

  it("an agent without a memory file receives nothing", async () => {
    const r = await rig()
    const a = r.agents.add({ name: "Cmd", kind: "command", command: "x" })
    const res = await call(r, "POST", `/agents/${a.id}/push`, { transcript: "hello" })
    expect(res.json).toEqual({ delivered: [], agent: a.id })
  })

  it("POST /agents/:id/ask runs the agent with the prompt on stdin", async () => {
    const r = await rig()
    const a = r.agents.add({ name: "Codex", kind: "codex", args: ["exec", "-"] })
    const res = await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "What did we decide?", timeoutMs: 5000 })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ text: "echo: What did we decide?" })
    expect(r.execCalls).toEqual([{ cmd: "codex", args: ["exec", "-", "--skip-git-repo-check"], input: "What did we decide?" }])
  })

  it("a failing agent is a 500 whose message says why, without the request body in the log", async () => {
    const exec: Exec = async () => ({ stdout: "", stderr: "unknown flag\n", code: 2 })
    const r = await rig({ exec })
    const a = r.agents.add({ name: "Codex", kind: "codex" })
    const res = await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "TOP-SECRET-PROMPT" })
    expect(res.status).toBe(500)
    expect(res.json).toEqual({ error: "Codex exited with code 2: unknown flag" })
    expect(r.logs.some((l) => l.startsWith("error") && l.includes("exited with code 2"))).toBe(true)
    expect(r.logs.join("\n")).not.toContain("TOP-SECRET-PROMPT")
  })

  it("ask with a mode wraps the prompt and returns a quick and a detailed answer", async () => {
    const exec: Exec = async (_c, _a, o) => {
      seen.push(o.input ?? "")
      return { stdout: "QUICK: Maya wrote it.\nDETAILED: PR 12 by Maya, merged Tuesday.", stderr: "", code: 0 }
    }
    const seen: string[] = []
    const r = await rig({ exec })
    const a = r.agents.add({ name: "Codex", kind: "codex" })
    const res = await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "Who wrote PR 12?", mode: "both" })
    expect(res.status).toBe(200)
    expect(res.json.quick).toBe("Maya wrote it.")
    expect(res.json.detailed).toBe("PR 12 by Maya, merged Tuesday.")
    expect(seen[0]).toContain("QUICK:")
    expect(seen[0]).toContain("Who wrote PR 12?")
    expect((await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "x", mode: "huge" })).json).toEqual({ error: "mode must be quick, detailed or both" })
  })

  it("async ask returns a job at once and the poll delivers the answer", async () => {
    const exec: Exec = async (_c, _a, o) => {
      await new Promise((resolve) => setTimeout(resolve, 120))
      return { stdout: `QUICK: Maya.\nDETAILED: PR 12 by Maya.\n${o.input}`, stderr: "", code: 0 }
    }
    const r = await rig({ exec })
    const a = r.agents.add({ name: "Codex", kind: "codex" })
    const started = Date.now()
    const res = await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "Who wrote PR 12?", async: true, mode: "both" })
    expect(res.status).toBe(200)
    expect(Date.now() - started).toBeLessThan(100)
    expect(res.json).toMatchObject({ agentId: a.id, state: "running" })
    expect(res.json.id).toBeTruthy()
    expect(res.json.result).toBeUndefined()

    const busy = await call(r, "GET", `/agents/jobs/${res.json.id}`)
    expect(busy.json.job.state).toBe("running")
    expect((await call(r, "GET", "/agents/jobs")).json.jobs.map((j: { id: string }) => j.id)).toEqual([res.json.id])

    const done = await call(r, "GET", `/agents/jobs/${res.json.id}?waitMs=3000`)
    expect(done.json.job.state).toBe("done")
    expect(done.json.job.result.quick).toBe("Maya.")
    expect(done.json.job.result.detailed).toContain("PR 12 by Maya.")
    expect(done.json.job.result.detailed).toContain("QUICK:")
    expect((await call(r, "GET", "/agents/jobs")).json.jobs).toEqual([])
  })

  it("job polling rejects an unknown job, a bad wait and a bad async flag", async () => {
    const r = await rig()
    const a = r.agents.add({ name: "Codex", kind: "codex" })
    expect((await call(r, "GET", "/agents/jobs/nope")).status).toBe(404)
    const job = (await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "x", async: true })).json
    expect((await call(r, "GET", `/agents/jobs/${job.id}?waitMs=soon`)).json).toEqual({ error: "waitMs must be a number from 0 to 120000" })
    expect((await call(r, "GET", `/agents/jobs/${job.id}?waitMs=999999`)).status).toBe(400)
    expect((await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "x", async: "yes" })).json).toEqual({ error: "async must be true or false" })
  })

  it("a second question for the same agent queues instead of starting another CLI", async () => {
    let running = 0
    let peak = 0
    const exec: Exec = async () => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 60))
      running -= 1
      return { stdout: "ok", stderr: "", code: 0 }
    }
    const r = await rig({ exec })
    const a = r.agents.add({ name: "Codex", kind: "codex" })
    const one = (await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "one", async: true })).json
    const two = (await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "two", async: true })).json
    expect(two.state).toBe("queued")
    await call(r, "GET", `/agents/jobs/${two.id}?waitMs=3000`)
    expect(peak).toBe(1)
    expect((await call(r, "GET", `/agents/jobs/${one.id}`)).json.job.state).toBe("done")
  })

  it("an unexpected throw is a 500 with a generic message and never leaks internals", async () => {
    const r = await rig()
    // Agent failures are wrapped by the store, so break a dependency the handler does not expect to fail.
    r.bridge.snapshot = () => {
      throw new Error("/home/me/secret/path exploded")
    }
    const res = await call(r, "GET", "/meeting/current")
    expect(res.status).toBe(500)
    expect(res.json).toEqual({ error: "Internal error" })
    expect(r.logs.join("\n")).toContain("GET /meeting/current failed: /home/me/secret/path exploded")
  })

  it("validates the body and the agent id", async () => {
    const r = await rig()
    const a = r.agents.add({ name: "Codex", kind: "codex" })
    expect((await call(r, "POST", "/agents/nope/push", { transcript: "x" })).status).toBe(404)
    expect((await call(r, "POST", "/agents/nope/ask", { prompt: "x" })).status).toBe(404)
    expect((await call(r, "POST", `/agents/${a.id}/push`, {})).json).toEqual({ error: "transcript is required" })
    expect((await call(r, "POST", `/agents/${a.id}/push`, { transcript: "x", title: 5 })).json).toEqual({ error: "title must be a string" })
    expect((await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "  " })).json).toEqual({ error: "prompt is required" })
    expect((await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "x", timeoutMs: "soon" })).json).toEqual({ error: "timeoutMs must be a number" })
    expect((await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "x", cwd: "relative/path" })).json).toEqual({ error: "cwd must be an absolute path" })
    expect((await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "x", cwd: path.join(r.dir, "nope") })).json).toEqual({ error: "cwd does not exist" })
    expect((await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "x", cwd: r.file })).json).toEqual({ error: "cwd must be a directory" })
    expect((await call(r, "POST", `/agents/${a.id}/push`, "[1,2]")).json).toEqual({ error: "The body must be a JSON object" })
    expect((await call(r, "POST", "/agents/%E0%A4%A/push", { transcript: "x" })).status).toBe(400)
  })

  it("POST /meeting/memory delivers to the named agent, or to every auto-share agent", async () => {
    const r = await rig()
    const mine = path.join(r.dir, "mine.md")
    const shared = path.join(r.dir, "shared.md")
    const optedOut = path.join(r.dir, "optedout.md")
    const a = r.agents.add({ name: "Mine", kind: "codex", memoryFile: mine })
    r.agents.add({ name: "Shared", kind: "claude-code", memoryFile: shared, autoShare: true })
    r.agents.add({ name: "OptedOut", kind: "hermes", memoryFile: optedOut, autoShare: false })
    const snapshot = { id: "m1", title: "Standup", status: "finished", startedAt: "2026-05-01T10:00:00.000Z", endedAt: null, transcript: "Standup notes here.", transcriptChars: 19, notes: "n", instructions: "i", answers: [] }

    const named = await call(r, "POST", "/meeting/memory", { ...snapshot, agentId: a.id })
    expect(named.json).toEqual({ delivered: ["file"] })
    expect(fs.readFileSync(mine, "utf8")).toContain("Standup notes here.")
    expect(fs.existsSync(shared)).toBe(false)

    const auto = await call(r, "POST", "/meeting/memory", snapshot)
    expect(auto.json).toEqual({ delivered: ["file"] })
    expect(fs.readFileSync(shared, "utf8")).toContain("## Standup — 2026-05-01T10:00:00.000Z")
    expect(fs.existsSync(optedOut)).toBe(false)

    expect((await call(r, "POST", "/meeting/memory", { ...snapshot, agentId: "nope" })).status).toBe(404)
    expect((await call(r, "POST", "/meeting/memory", { ...snapshot, agentId: 7 })).status).toBe(400)
  })

  it("share without any auto-share agent delivers nothing", async () => {
    const r = await rig({ start: false })
    r.agents.add({ name: "A", kind: "codex", memoryFile: path.join(r.dir, "a.md") })
    expect(await r.bridge.share({ transcript: "hello" })).toEqual({ delivered: [] })
  })

  it("shareMeeting puts a finished meeting in the auto-share agents' memory files", async () => {
    const r = await rig({ start: false })
    const shared = path.join(r.dir, "auto.md")
    const optedOut = path.join(r.dir, "optedout2.md")
    r.agents.add({ name: "Auto", kind: "claude-code", memoryFile: shared, autoShare: true })
    r.agents.add({ name: "OptedOut", kind: "hermes", memoryFile: optedOut, autoShare: false })
    const m = meeting({ id: "m9", startTime: Date.parse("2026-05-02T09:00:00.000Z"), title: "Design review", fullTranscriptText: "You: ship it.\nThem: agreed." })

    expect(await r.bridge.shareMeeting(m)).toEqual({ delivered: ["file"] })
    const written = fs.readFileSync(shared, "utf8")
    expect(written).toContain("Design review")
    expect(written).toContain("ship it.")
    expect(fs.existsSync(optedOut)).toBe(false)
  })

  it("shareMeeting never shares a meeting kept on this computer", async () => {
    const r = await rig({ start: false })
    const shared = path.join(r.dir, "localonly.md")
    r.agents.add({ name: "Auto", kind: "claude-code", memoryFile: shared, autoShare: true })
    const m = { ...meeting({ id: "m10", startTime: Date.parse("2026-05-02T09:00:00.000Z"), fullTranscriptText: "secret" }), localOnly: true }

    expect(await r.bridge.shareMeeting(m)).toEqual({ delivered: [], skipped: "kept local" })
    expect(fs.existsSync(shared)).toBe(false)
    expect(r.logs.join("\n")).toContain("meeting kept local, not shared with agents")
  })

  it("currentPayload prefers the running meeting and falls back to the last saved one", async () => {
    const r = await rig({ start: false })
    expect(r.bridge.currentPayload()).toBeNull()
    r.meetings.push(meeting({ id: "m", startTime: Date.parse("2026-05-01T10:00:00.000Z"), title: "Saved", fullTranscriptText: "saved words" }))
    expect(r.bridge.currentPayload()).toMatchObject({ transcript: "saved words", title: "Saved", startedAt: "2026-05-01T10:00:00.000Z" })
    r.session.status = "recording"
    r.session.startedAt = Date.now()
    r.session.text = ""
    expect(r.bridge.currentPayload()?.transcript).toBe("saved words")
    r.session.text = "live words. more"
    expect(r.bridge.currentPayload()).toMatchObject({ transcript: "live words. more", title: "live words" })
  })
})

describe("AgentBridge request handling", () => {
  it("answers 405 with an Allow header for a known path with the wrong method", async () => {
    const r = await rig()
    const post = await call(r, "POST", "/health", {})
    expect(post.status).toBe(405)
    expect(post.json).toEqual({ error: "Method not allowed" })
    expect(post.headers.get("allow")).toBe("GET")
    expect((await call(r, "GET", "/meeting/memory")).headers.get("allow")).toBe("POST")
    expect((await call(r, "DELETE", "/agents")).status).toBe(405)
    expect((await call(r, "GET", "/agents/x/push")).status).toBe(405)
  })

  it("answers 404 with an error body for an unknown path", async () => {
    const r = await rig()
    const res = await call(r, "GET", "/nope")
    expect(res.status).toBe(404)
    expect(res.json).toEqual({ error: "Not found" })
    expect((await call(r, "GET", "/agents/x/y/z")).status).toBe(404)
  })

  it("answers 400 for a body that is not valid JSON", async () => {
    const r = await rig()
    const a = r.agents.add({ name: "Codex", kind: "codex" })
    const res = await call(r, "POST", `/agents/${a.id}/ask`, "{ not json")
    expect(res.status).toBe(400)
    expect(res.json).toEqual({ error: "The request body is not valid JSON" })
    const empty = await fetch(`${r.base}/agents/${a.id}/ask`, { method: "POST", headers: { Authorization: `Bearer ${r.token}`, "Content-Type": "application/json" }, body: "" })
    expect(empty.status).toBe(400)
  })

  it("requires application/json on a POST", async () => {
    const r = await rig()
    const a = r.agents.add({ name: "Codex", kind: "codex" })
    const res = await call(r, "POST", `/agents/${a.id}/ask`, JSON.stringify({ prompt: "x" }), { "Content-Type": "text/plain" })
    expect(res.status).toBe(415)
    const withCharset = await call(r, "POST", `/agents/${a.id}/ask`, { prompt: "x" }, { "Content-Type": "application/json; charset=utf-8" })
    expect(withCharset.status).toBe(200)
  })

  it("refuses a body over 1 MB and keeps serving afterwards", async () => {
    const r = await rig()
    const a = r.agents.add({ name: "Codex", kind: "codex" })
    const big = await call(r, "POST", `/agents/${a.id}/ask`, JSON.stringify({ prompt: "x".repeat(1_100_000) }))
    expect(big.status).toBe(413)
    expect(big.json.error).toContain("1 MB")
    expect(r.execCalls).toEqual([])
    const under = await call(r, "POST", `/agents/${a.id}/ask`, JSON.stringify({ prompt: "x".repeat(900_000) }))
    expect(under.status).toBe(200)
    expect((await call(r, "GET", "/health")).status).toBe(200)
  })

  it("only listens on the loopback interface", async () => {
    const r = await rig()
    // Always asserted, so the test can never pass vacuously on a machine with no external address.
    expect(new URL(r.bridge.status().url!).hostname).toBe("127.0.0.1")
    expect(r.bridge.status().url).toContain(`:${r.port}`)
    const external = Object.values(os.networkInterfaces())
      .flat()
      .find((i) => i && !i.internal && i.family === "IPv4")
    if (!external) return
    await expect(fetch(`http://${external.address}:${r.port}/health`, { signal: AbortSignal.timeout(2000) })).rejects.toThrow()
  })

  it("status() reports running state, counts and the last authenticated request", async () => {
    const r = await rig()
    r.agents.add({ name: "A", kind: "codex" })
    r.meetings.push(meeting({ id: "m", startTime: 1 }))
    const before = r.bridge.status()
    expect(before).toEqual({ enabled: true, running: true, url: `http://127.0.0.1:${r.port}`, port: r.port, agents: 1, meetingsSaved: 1, lastRequestAt: null, tokenFile: r.file })
    await fetch(`${r.base}/health`)
    expect(r.bridge.status().lastRequestAt).toBeNull()
    const t0 = Date.now()
    await call(r, "GET", "/health")
    expect(r.bridge.status().lastRequestAt).toBeGreaterThanOrEqual(t0)
  })
})

describe("AgentBridge lifecycle", () => {
  it("stop() frees the port", async () => {
    const r = await rig()
    expect(r.bridge.status().running).toBe(true)
    await r.bridge.stop()
    expect(r.bridge.status()).toMatchObject({ running: false, url: null, port: r.port })
    await expect(fetch(`${r.base}/health`, { signal: AbortSignal.timeout(2000) })).rejects.toThrow()
    const again = await holdPort(r.port)
    expect(again.listening).toBe(true)
  })

  it("stop() also drops keep-alive connections, and stopping twice is harmless", async () => {
    const r = await rig()
    await call(r, "GET", "/health")
    await r.bridge.stop()
    await r.bridge.stop()
    await holdPort(r.port)
  })

  it("moves up to the next free port when the configured one is taken, and writes the real one", async () => {
    const r = await rig({ start: false })
    await holdPort(r.port)
    await r.bridge.start()
    const info = JSON.parse(fs.readFileSync(r.file, "utf8"))
    expect(info.url).toBe(`http://127.0.0.1:${r.port + 1}`)
    expect(r.bridge.status()).toMatchObject({ running: true, port: r.port + 1 })
    expect((await call({ base: info.url, token: info.token }, "GET", "/health")).status).toBe(200)
  })

  it("gives up after five ports upward with a clear error", async () => {
    const r = await rig({ start: false })
    for (let i = 0; i <= 5; i++) await holdPort(r.port + i).catch(() => undefined)
    await expect(r.bridge.start()).rejects.toThrow(/no free port/)
    expect(r.bridge.status().running).toBe(false)
    expect(fs.existsSync(r.file)).toBe(false)
  })

  it("apply() follows the settings: off, back on, and a new port", async () => {
    const r = await rig()
    await r.bridge.apply()
    expect(r.bridge.status().running).toBe(true)

    r.settings.bridgeEnabled = false
    await r.bridge.apply()
    expect(r.bridge.status()).toMatchObject({ enabled: false, running: false })
    const held = await holdPort(r.port)
    await new Promise<void>((resolve) => held.close(() => resolve()))

    r.settings.bridgeEnabled = true
    const next = await freePort()
    r.settings.bridgePort = next
    await r.bridge.apply()
    expect(r.bridge.status()).toMatchObject({ enabled: true, running: true, port: next })
    expect(JSON.parse(fs.readFileSync(r.file, "utf8")).url).toBe(`http://127.0.0.1:${next}`)
  })

  it("apply() logs instead of throwing when no port is free", async () => {
    const r = await rig({ start: false })
    for (let i = 0; i <= 5; i++) await holdPort(r.port + i).catch(() => undefined)
    await expect(r.bridge.apply()).resolves.toBeUndefined()
    expect(r.logs.some((l) => l.startsWith("warn") && l.includes("could not start"))).toBe(true)
  })

  it("concurrent apply calls never bind twice", async () => {
    const r = await rig({ start: false })
    await Promise.all([r.bridge.apply(), r.bridge.apply(), r.bridge.apply()])
    expect(r.bridge.status()).toMatchObject({ running: true, port: r.port })
  })
})

describe("settings for the bridge", () => {
  const file = () => path.join(tmpDir(), "settings.json")

  it("defaults to on at the default port, and migrates a file from before the bridge", () => {
    const f = file()
    expect(new SettingsStore(f).get()).toMatchObject({ bridgeEnabled: true, bridgePort: DEFAULT_BRIDGE_PORT })
    const old = JSON.parse(fs.readFileSync(f, "utf8"))
    delete old.bridgeEnabled
    delete old.bridgePort
    fs.writeFileSync(f, JSON.stringify(old))
    expect(new SettingsStore(f).get()).toMatchObject({ bridgeEnabled: true, bridgePort: DEFAULT_BRIDGE_PORT })
  })

  it("keeps a valid choice and coerces invalid ones", () => {
    const store = new SettingsStore(file())
    store.update({ bridgeEnabled: false, bridgePort: 50123 })
    expect(store.get()).toMatchObject({ bridgeEnabled: false, bridgePort: 50123 })
    for (const bad of [80, 1023, 65536, 70000, -1, 1.5, Number.NaN, "5000" as unknown as number, null as unknown as number]) {
      expect(store.update({ bridgePort: bad }).bridgePort).toBe(DEFAULT_BRIDGE_PORT)
    }
    expect(store.update({ bridgePort: 1024 }).bridgePort).toBe(1024)
    expect(store.update({ bridgePort: 65535 }).bridgePort).toBe(65535)
    expect(store.update({ bridgeEnabled: "no" as unknown as boolean }).bridgeEnabled).toBe(true)
  })

  it("exposes the bridge status in the view, offline until the bridge is wired in", () => {
    const store = new SettingsStore(file())
    expect(store.view().bridge).toMatchObject({ enabled: true, running: false, url: null, port: DEFAULT_BRIDGE_PORT })
    store.setBridgeStatusSource(() => ({ enabled: true, running: true, url: "http://127.0.0.1:1", port: 1, agents: 2, meetingsSaved: 3, lastRequestAt: 4, tokenFile: "/x/bridge.json" }))
    expect(store.view().bridge).toMatchObject({ running: true, agents: 2, tokenFile: "/x/bridge.json" })
    expect(JSON.stringify(store.view())).not.toMatch(/"token"\s*:\s*"[0-9a-f]{32,}"/)
  })
})

describe("MCP config helpers", () => {
  it("finds mcp/server.mjs next to the app folder, or in resources, and falls back to a guess", () => {
    // Absolute roots, so the resolver's path.resolve() lands on the same strings on
    // Windows as on POSIX (a bare "/opt/..." becomes "\opt\..." there and never matches).
    const root = path.resolve("opt", "meetmax")
    const appPath = path.join(root, "app")
    const dev = path.join(root, "mcp", "server.mjs")
    const resRoot = path.resolve("res")
    const packaged = path.join(resRoot, "mcp", "server.mjs")
    expect(resolveMcpServer(appPath, undefined, (f) => f === dev)).toEqual({ path: dev, guess: dev })
    expect(resolveMcpServer(appPath, resRoot, (f) => f === packaged)).toEqual({ path: packaged, guess: dev })
    expect(resolveMcpServer(appPath, resRoot, () => true).path).toBe(dev)
    expect(resolveMcpServer(appPath, resRoot, () => false)).toEqual({ path: null, guess: dev })
  })

  it("writes each client's config format and never contains a token", () => {
    const server = "/opt/meetmax/mcp/server.mjs"
    expect(JSON.parse(mcpConfigSnippet(null, server))).toEqual({ mcpServers: { meetmax: { command: "node", args: [server] } } })
    expect(mcpConfigSnippet("command", server)).toContain('"mcpServers"')
    expect(mcpConfigSnippet("claude-code", server)).toBe(`claude mcp add meetmax -- node "${server}"`)
    expect(mcpConfigSnippet("codex", server)).toBe(`[mcp_servers.meetmax]\ncommand = "node"\nargs = ["${server}"]`)
    expect(mcpConfigSnippet("hermes", server)).toContain("mcp_servers:")
    expect(mcpConfigSnippet("codex", 'C:\\Program Files\\Meetmax\\mcp\\server.mjs')).toContain('"C:\\\\Program Files\\\\Meetmax\\\\mcp\\\\server.mjs"')
  })
})

describe("AgentBridge repo digest", () => {
  it("returns a one-call description of the repository behind cwd", async () => {
    const r = await rig()
    const repo = tmpDir()
    fs.writeFileSync(path.join(repo, "README.md"), "# Bridge demo\nRound-trips over loopback.")
    fs.writeFileSync(path.join(repo, "package.json"), '{"name":"bridge-demo"}')
    const res = await call(r, "GET", `/repo/digest?cwd=${encodeURIComponent(repo)}`)
    expect(res.status).toBe(200)
    const body = res.json as { text: string; digest: { cwd: string; files?: string[] } }
    expect(body.digest.cwd).toBe(repo)
    expect(body.text).toContain("Bridge demo")
    expect(body.text).toContain("package.json")
  })

  it("falls back to the home directory when no cwd is given, and never errors", async () => {
    const r = await rig()
    const res = await call(r, "GET", "/repo/digest")
    expect(res.status).toBe(200)
    const body = res.json as { text: string }
    expect(body.text).toContain("Repository:")
  })
})

describe("requests routes", () => {
  it("lists the ledger for agents, as data and as text", async () => {
    const r = await rig()
    const res = await call(r, "GET", "/requests")
    expect(res.status).toBe(200)
    const body = res.json as { view: LedgerView; text: string }
    expect(body.view.open[0].text).toBe("Push the billing fix")
    expect(body.view.open[0].due).toBe("Friday")
    expect(body.text).toContain("req_seed")
  })

  it("marks a request done, and refuses bad input or unknown ids", async () => {
    const r = await rig()
    const done = await call(r, "POST", "/requests/req_seed/status", { status: "done" })
    expect(done.status).toBe(200)
    expect((done.json as { view: LedgerView }).view.done.map((i) => i.id)).toEqual(["req_seed"])
    expect((done.json as { view: LedgerView }).view.open).toHaveLength(0)
    expect((await call(r, "POST", "/requests/req_seed/status", { status: "maybe" })).status).toBe(400)
    expect((await call(r, "POST", "/requests/nope/status", { status: "done" })).status).toBe(404)
  })
})

describe("project memory routes", () => {
  const day = (d: number) => Date.UTC(2026, 11, d, 10, 0, 0)

  /** A real ProjectStore over a projects.json as the app writes it: one decision overturned by a later one. */
  function seededProjects(): { store: ProjectStore; billingId: string } {
    const dir = tmpDir()
    const meetings = new MeetingStore(path.join(dir, "meetings.json"))
    meetings.save(meeting({ id: "m1", startTime: day(1), title: "Plan" }))
    meetings.save(meeting({ id: "m2", startTime: day(8), title: "Replan" }))
    meetings.save(meeting({ id: "m3", startTime: day(9), title: "Kept local", localOnly: true }))
    const billing = {
      id: "prj_billing",
      name: "Billing",
      createdAt: day(1),
      updatedAt: day(8),
      repos: ["/code/ledger"],
      brief: "Billing: release held for the audit; billing fix still owed.",
      asks: [
        { id: "ask_1", text: "Push the billing fix", status: "open", due: "Friday", firstAt: day(1), lastAt: day(8), firstMeetingId: "m1", meetingIds: ["m1", "m2"] },
        { id: "ask_2", text: "Draft the pricing page", status: "done", firstAt: day(1), lastAt: day(1), firstMeetingId: "m1", meetingIds: ["m1"], closedAt: day(8) }
      ],
      decisions: [
        { id: "dec_old", text: "We ship Tuesday", at: day(1), meetingId: "m1", status: "superseded", supersededBy: "dec_new", supersededAt: day(8), supersededMeetingId: "m2" },
        { id: "dec_new", text: "We're not shipping Tuesday", at: day(8), meetingId: "m2", status: "live" }
      ],
      progress: [],
      topics: [{ id: "top_1", label: "billing", kind: "topic", weight: 2, firstAt: day(1), lastAt: day(8), meetingIds: ["m1", "m2"] }],
      meetings: [
        { meetingId: "m1", at: day(1), title: "Plan", summary: "Agreed Tuesday." },
        { meetingId: "m2", at: day(8), title: "Replan", summary: "Not Tuesday." },
        // A ref whose meeting was switched to local-only after it was digested.
        { meetingId: "m3", at: day(9), title: "Kept local", summary: "x" }
      ],
      stats: { meetings: 3, hours: 1, lastMeetingAt: day(9) }
    }
    const hiring = { ...billing, id: "prj_hiring", name: "Hiring", repos: [], brief: "", asks: [], decisions: [], topics: [], meetings: [], stats: { meetings: 0, hours: 0, lastMeetingAt: 0 } }
    fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify({ version: 1, activeId: "prj_billing", updatedAt: day(9), items: [billing, hiring] }))
    const store = new ProjectStore({ llm: {} as never, meetings, settings: {} as never, dir })
    return { store, billingId: billing.id }
  }

  it("answers 503 when the build has no projects, and 401 without the token", async () => {
    const r = await rig()
    expect((await call(r, "GET", "/projects")).status).toBe(503)
    expect((await call(r, "GET", "/projects/memory")).status).toBe(503)
    expect((await fetch(`${r.base}/projects/memory`)).status).toBe(401)
  })

  it("lists projects with the active one flagged", async () => {
    const { store } = seededProjects()
    const r = await rig({ projects: store })
    const res = await call(r, "GET", "/projects")
    expect(res.status).toBe(200)
    expect(res.json.activeId).toBe("prj_billing")
    expect(res.json.projects.map((p: { name: string; active: boolean; openAsks: number }) => [p.name, p.active, p.openAsks])).toEqual([
      ["Billing", true, 1],
      ["Hiring", false, 0]
    ])
  })

  it("returns the active project's memory: state, asks with status, live and superseded decisions, topics, repos, meetings", async () => {
    const { store } = seededProjects()
    const r = await rig({ projects: store })
    const res = await call(r, "GET", "/projects/memory")
    expect(res.status).toBe(200)
    const m = res.json.memory as ProjectMemory
    expect(Object.keys(m).sort()).toEqual(["active", "asks", "decisions", "id", "meetings", "name", "repos", "state", "stats", "topics", "totals"])
    expect(m).toMatchObject({ id: "prj_billing", name: "Billing", active: true, state: "Billing: release held for the audit; billing fix still owed." })
    expect(m.asks.map((a) => [a.id, a.status, a.timesAsked])).toEqual([["ask_1", "open", 2], ["ask_2", "done", 1]])
    expect(m.decisions).toEqual([
      { id: "dec_new", text: "We're not shipping Tuesday", at: new Date(day(8)).toISOString(), status: "live" },
      {
        id: "dec_old",
        text: "We ship Tuesday",
        at: new Date(day(1)).toISOString(),
        status: "superseded",
        supersededBy: "dec_new",
        supersededByText: "We're not shipping Tuesday",
        supersededAt: new Date(day(8)).toISOString()
      }
    ])
    expect(m.topics).toEqual([{ label: "billing", weight: 2, lastAt: new Date(day(8)).toISOString() }])
    expect(m.repos).toEqual([{ path: "/code/ledger", name: "ledger", branch: null, lastCommit: null }])
    // The local-only meeting's line is not handed out, and no summary or transcript travels.
    expect(m.meetings).toEqual([
      { meetingId: "m2", title: "Replan", at: new Date(day(8)).toISOString() },
      { meetingId: "m1", title: "Plan", at: new Date(day(1)).toISOString() }
    ])
    expect(res.text).not.toContain("Kept local")
    expect(res.text).not.toContain("Nothing was said")
    expect(res.text.toLowerCase()).not.toContain("voice")
  })

  it("names a project by id or name, bounds the meeting list and refuses bad input", async () => {
    const { store } = seededProjects()
    const r = await rig({ projects: store })
    expect((await call(r, "GET", "/projects/memory?project=prj_hiring")).json.memory.name).toBe("Hiring")
    expect((await call(r, "GET", "/projects/memory?project=billing&meetings=1")).json.memory.meetings).toHaveLength(1)
    const missing = await call(r, "GET", "/projects/memory?project=Nope")
    expect(missing.status).toBe(404)
    expect(missing.json.error).toBe("Unknown project: Nope")
    expect((await call(r, "GET", "/projects/memory?meetings=0")).status).toBe(400)
    expect((await call(r, "GET", "/projects/memory?meetings=31")).status).toBe(400)
    expect((await call(r, "GET", `/projects/memory?project=${"x".repeat(121)}`)).status).toBe(400)
    expect((await call(r, "POST", "/projects/memory", {})).status).toBe(405)
  })

  it("end to end: the MCP tool reads it through the real bridge client", async () => {
    const { store } = seededProjects()
    const r = await rig({ projects: store })
    // Loaded at run time: plain ESM outside the TypeScript project.
    const mcp = path.resolve(__dirname, "..", "..", "mcp")
    const client = await import(/* @vite-ignore */ pathToFileURL(path.join(mcp, "bridge-client.mjs")).href)
    const tools = await import(/* @vite-ignore */ pathToFileURL(path.join(mcp, "tools", "projects.mjs")).href)
    const bridge = client.createBridge({ url: r.base, token: r.token })
    const list = await tools.projectsList.handler({}, { bridge })
    expect(list.text).toContain("[prj_billing] Billing (active)")
    const out = await tools.projectMemoryTool.handler({ project: "billing", meetings: 5 }, { bridge })
    expect(out.text).toContain("Decisions in force (1):\n- [dec_new] 2026-12-08 We're not shipping Tuesday")
    expect(out.text).toContain('- [dec_old] 2026-12-01 We ship Tuesday — superseded 2026-12-08 by "We\'re not shipping Tuesday"')
    await expect(tools.projectMemoryTool.handler({ project: "nope" }, { bridge })).rejects.toThrow(/No project matches "nope"/)
  })

  it("answers 404 when there are no projects at all", async () => {
    const dir = tmpDir()
    const store = new ProjectStore({ llm: {} as never, meetings: new MeetingStore(path.join(dir, "m.json")), settings: {} as never, dir })
    const r = await rig({ projects: store })
    const res = await call(r, "GET", "/projects/memory")
    expect(res.status).toBe(404)
    expect(res.json.error).toBe("No projects yet")
  })
})

describe("bridge: voice profile for agents", () => {
  it("answers 503 when the build has no voice store", async () => {
    const r = await rig()
    expect((await call(r, "GET", "/voice")).status).toBe(503)
  })

  it("sharing off: shared false and no profile text crosses the bridge", async () => {
    const r = await rig({ voice: { agentText: () => "" } })
    const res = await call(r, "GET", "/voice")
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ shared: false })
  })

  it("sharing on: the MCP tool reads the profile through the real bridge client", async () => {
    let shared = true
    const r = await rig({ voice: { agentText: () => (shared ? "Short sentences. Starts with 'yeah so'." : "") } })
    expect((await call(r, "GET", "/voice")).json).toEqual({ shared: true, profile: "Short sentences. Starts with 'yeah so'." })
    const mcp = path.resolve(__dirname, "..", "..", "mcp")
    const client = await import(/* @vite-ignore */ pathToFileURL(path.join(mcp, "bridge-client.mjs")).href)
    const tools = await import(/* @vite-ignore */ pathToFileURL(path.join(mcp, "tools", "voice.mjs")).href)
    const bridge = client.createBridge({ url: r.base, token: r.token })
    expect((await tools.voiceProfileTool.handler({}, { bridge })).text).toContain("yeah so")
    shared = false
    const off = await tools.voiceProfileTool.handler({}, { bridge })
    expect(off.shared).toBe(false)
    expect(off.text).not.toContain("yeah so")
  })
})
