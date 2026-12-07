import assert from "node:assert/strict"
import test from "node:test"
import { agentAsk, agentList, agentResult, agentShareNote, agentSubmit } from "../tools/agents.mjs"
import { meetingContext, meetingPushAll, meetingSave, meetingSearch } from "../tools/meeting.mjs"

const NOW = Date.parse("2026-01-01T10:30:00Z")

function fakeBridge({ get = {}, post = {} } = {}) {
  const calls = []
  const reply = (table, kind, path, body, options) => {
    calls.push({ kind, path, body, ...(options?.query ? { query: options.query } : {}) })
    const hit = table[path]
    if (hit instanceof Error) throw hit
    if (typeof hit === "function") return hit(body)
    if (hit === undefined) throw new Error(`unexpected ${kind} ${path}`)
    return hit
  }
  return {
    calls,
    get: async (path, options) => reply(get, "GET", path, undefined, options),
    post: async (path, body) => reply(post, "POST", path, body)
  }
}

const ctxFor = (bridge) => ({ bridge, env: {}, cwd: "/", now: () => NOW })

const snapshot = (over = {}) => ({
  id: "m1",
  title: "Standup",
  status: "recording",
  startedAt: "2026-01-01T09:45:00Z",
  endedAt: null,
  transcript: "hello team",
  transcriptChars: 10,
  notes: "I am the backend lead",
  instructions: "Be brief",
  answers: [],
  ...over
})

test("meeting_context formats status, instructions, notes and transcript", async () => {
  const bridge = fakeBridge({ get: { "/meeting/current": snapshot() } })
  const { text } = await meetingContext.handler({}, ctxFor(bridge))
  assert.match(text, /Standup — status: recording/)
  assert.match(text, /elapsed 45m/)
  assert.match(text, /Instructions:\nBe brief/)
  assert.match(text, /Background notes:\nI am the backend lead/)
  assert.match(text, /Transcript:\nhello team/)
  assert.doesNotMatch(text, /omitted/)
})

test("meeting_context keeps only the last 6000 transcript characters and says so", async () => {
  const transcript = "#".repeat(4000) + "~".repeat(6000)
  const bridge = fakeBridge({ get: { "/meeting/current": snapshot({ transcript }) } })
  const { text } = await meetingContext.handler({}, ctxFor(bridge))
  assert.match(text, /last 6000 of 10000 characters; earlier text omitted/)
  assert.equal((text.match(/~/g) ?? []).length, 6000)
  assert.doesNotMatch(text, /#/)
})

test("meeting_context lists only the last 5 answers", async () => {
  const answers = Array.from({ length: 7 }, (_, i) => ({ question: `q${i}`, answer: `a${i}`, at: "t" }))
  const bridge = fakeBridge({ get: { "/meeting/current": snapshot({ answers }) } })
  const { text } = await meetingContext.handler({}, ctxFor(bridge))
  assert.match(text, /Q: q2\nA: a2\n\nQ: q3/)
  assert.match(text, /Q: q6\nA: a6$/)
  assert.doesNotMatch(text, /q1\b/)
})

test("meeting_context empty states", async () => {
  const idle = snapshot({ status: "idle", transcript: "", startedAt: null, id: "" })
  const none = fakeBridge({ get: { "/meeting/current": idle } })
  assert.equal((await meetingContext.handler({}, ctxFor(none))).text, "No meeting is running in Meetmax right now.")

  const err = Object.assign(new Error("none"), { status: 404 })
  const noLast = fakeBridge({ get: { "/meeting/last": err } })
  const res = await meetingContext.handler({ scope: "last" }, ctxFor(noLast))
  assert.equal(res.text, "Meetmax has no saved meetings yet.")
})

test("meeting_context scope last reads /meeting/last", async () => {
  const bridge = fakeBridge({ get: { "/meeting/last": snapshot({ status: "finished", endedAt: "2026-01-01T10:00:00Z" }) } })
  const { text } = await meetingContext.handler({ scope: "last" }, ctxFor(bridge))
  assert.match(text, /status: finished/)
  assert.match(text, /elapsed 15m/)
  assert.deepEqual(bridge.calls.map((c) => c.path), ["/meeting/last"])
})

test("meeting_context passes bridge errors through unchanged", async () => {
  const bridge = fakeBridge({ get: { "/meeting/current": new Error("Meetmax is not running.") } })
  await assert.rejects(() => meetingContext.handler({}, ctxFor(bridge)), { message: "Meetmax is not running." })
})

test("meeting_search lists hits with date, title and query in context", async () => {
  const snippet = "x".repeat(300) + " we agreed to migrate the database " + "y".repeat(300)
  const bridge = fakeBridge({
    get: {
      "/meetings?q=database&limit=5": {
        meetings: [{ id: "1", title: "Infra sync", startedAt: "2025-12-24T09:00:00Z", endedAt: null, chars: 9, snippet }]
      }
    }
  })
  const { text } = await meetingSearch.handler({ query: "database" }, ctxFor(bridge))
  assert.match(text, /2025-12-24 — Infra sync/)
  assert.match(text, /migrate the database/)
  assert.ok(text.length < 400)
})

test("meeting_search with no hits suggests a broader query", async () => {
  const bridge = fakeBridge({ get: { "/meetings?q=zebra&limit=3": { meetings: [] } } })
  const { text } = await meetingSearch.handler({ query: "zebra", limit: 3 }, ctxFor(bridge))
  assert.match(text, /No saved meetings matched "zebra"/)
  assert.match(text, /broader/)
})

test("meeting_save pushes to the agent endpoint when agentId is given", async () => {
  const bridge = fakeBridge({
    get: { "/meeting/current": snapshot() },
    post: { "/agents/a1/push": { delivered: ["file", "command"], agent: "Claude Code" } }
  })
  const { text } = await meetingSave.handler({ agentId: "a1", title: "Custom" }, ctxFor(bridge))
  assert.equal(text, "Saved the meeting to Claude Code (10 characters, file, command).")
  const push = bridge.calls.find((c) => c.kind === "POST")
  assert.equal(push.path, "/agents/a1/push")
  assert.equal(push.body.title, "Custom")
  assert.equal(push.body.transcript, "hello team")
})

test("meeting_save uses /meeting/memory without agentId and falls back to /last when idle", async () => {
  const idle = snapshot({ status: "idle", transcript: "", id: "" })
  const bridge = fakeBridge({
    get: { "/meeting/current": idle, "/meeting/last": snapshot({ status: "finished" }) },
    post: { "/meeting/memory": { delivered: ["file"] } }
  })
  const { text } = await meetingSave.handler({}, ctxFor(bridge))
  assert.match(text, /^Saved the meeting to .*\(10 characters, file\)\.$/)
  assert.deepEqual(bridge.calls.map((c) => c.path), ["/meeting/current", "/meeting/last", "/meeting/memory"])
})

test("meeting_save says so when there is nothing to save", async () => {
  const bridge = fakeBridge({
    get: {
      "/meeting/current": snapshot({ status: "idle", transcript: "" }),
      "/meeting/last": Object.assign(new Error("none"), { status: 404 })
    }
  })
  const { text } = await meetingSave.handler({}, ctxFor(bridge))
  assert.match(text, /no meeting to save/)
})

test("meeting_push_all pushes only to autoShare agents and reports each", async () => {
  const agents = [
    { id: "a", name: "Alpha", kind: "codex", command: "", args: [], memoryFile: null, autoShare: true },
    { id: "b", name: "Beta", kind: "hermes", command: "", args: [], memoryFile: null, autoShare: false },
    { id: "c", name: "Gamma", kind: "command", command: "x", args: [], memoryFile: null, autoShare: true }
  ]
  let n = 0
  const bridge = fakeBridge({
    get: { "/agents": { agents }, "/meeting/current": snapshot() },
    post: {
      "/meeting/memory": (body) => {
        if (body.agentId === "c") throw new Error("command exited 1")
        n += 1
        return { delivered: ["file"] }
      }
    }
  })
  const { text } = await meetingPushAll.handler({}, ctxFor(bridge))
  assert.equal(n, 1)
  assert.match(text, /- Alpha: file/)
  assert.match(text, /- Gamma: failed — command exited 1/)
  assert.doesNotMatch(text, /Beta/)
})

test("meeting_push_all with no auto-share agents", async () => {
  const bridge = fakeBridge({ get: { "/agents": { agents: [] } } })
  const { text } = await meetingPushAll.handler({}, ctxFor(bridge))
  assert.match(text, /No agents have auto-share/)
})

test("agent_list prints one line per agent", async () => {
  const bridge = fakeBridge({
    get: {
      "/agents": {
        agents: [
          { id: "a1", name: "Claude Code", kind: "claude-code", command: "claude", args: [], memoryFile: "/m/CLAUDE.md", autoShare: true },
          { id: "a2", name: "Codex", kind: "codex", command: "codex", args: [], memoryFile: null, autoShare: false }
        ]
      }
    }
  })
  const { text } = await agentList.handler({}, ctxFor(bridge))
  assert.deepEqual(text.split("\n"), [
    "- Claude Code (claude-code), id: a1, memory file: /m/CLAUDE.md",
    "- Codex (codex), id: a2, memory file: none"
  ])
})

test("agent_ask returns the answer, trims at 8000 characters, omits unset timeout", async () => {
  const bridge = fakeBridge({ post: { "/agents/a1/ask": { text: `  ${"z".repeat(9000)}  ` } } })
  const { text } = await agentAsk.handler({ agentId: "a1", prompt: "what do you know?" }, ctxFor(bridge))
  assert.match(text, /^z{8000}\n\[answer trimmed to 8000 of 9000 characters\]$/)
  assert.deepEqual(bridge.calls[0].body, { prompt: "what do you know?" })

  const short = fakeBridge({ post: { "/agents/a1/ask": { text: "short answer" } } })
  const res = await agentAsk.handler({ agentId: "a1", prompt: "p", timeoutMs: 5000 }, ctxFor(short))
  assert.equal(res.text, "short answer")
  assert.equal(short.calls[0].body.timeoutMs, 5000)
})

test("agent_ask with a mode sends it and lays out the quick and the detailed answer", async () => {
  const reply = { text: "raw", quick: "Maya wrote it.", detailed: "PR 12 by Maya, merged Tuesday." }
  const both = fakeBridge({ post: { "/agents/a1/ask": reply } })
  const res = await agentAsk.handler({ agentId: "a1", prompt: "who?", mode: "both" }, ctxFor(both))
  assert.equal(both.calls[0].body.mode, "both")
  assert.equal(res.text, "QUICK ANSWER\nMaya wrote it.\n\nDETAILED ANSWER\nPR 12 by Maya, merged Tuesday.")
  const quick = fakeBridge({ post: { "/agents/a1/ask": reply } })
  assert.equal((await agentAsk.handler({ agentId: "a1", prompt: "who?", mode: "quick" }, ctxFor(quick))).text, "Maya wrote it.")
  const detailed = fakeBridge({ post: { "/agents/a1/ask": reply } })
  assert.equal((await agentAsk.handler({ agentId: "a1", prompt: "who?", mode: "detailed" }, ctxFor(detailed))).text, "PR 12 by Maya, merged Tuesday.")
})

test("agent_submit returns the job id at once, and result renders each state", async () => {
  const submitted = fakeBridge({ post: { "/agents/a1/ask": { id: "j1", agentId: "a1", state: "running", queuedAt: Date.now() } } })
  const start = await agentSubmit.handler({ agentId: "a1", prompt: "why?", mode: "both" }, ctxFor(submitted))
  assert.equal(submitted.calls[0].body.async, true)
  assert.equal(submitted.calls[0].body.mode, "both")
  assert.match(start.text, /jobId: j1/)

  const done = { id: "j1", state: "done", queuedAt: 1000, startedAt: 1000, finishedAt: 41_000, result: { text: "raw", quick: "Maya.", detailed: "PR 12 by Maya." } }
  const finished = fakeBridge({ get: { "/agents/jobs/j1": { job: done } } })
  const res = await agentResult.handler({ jobId: "j1", waitMs: 5000 }, ctxFor(finished))
  assert.equal(finished.calls[0].query.waitMs, "5000")
  assert.equal(res.text, "QUICK ANSWER\nMaya.\n\nDETAILED ANSWER\nPR 12 by Maya.\n\n(answered in 40s)")

  const running = fakeBridge({ get: { "/agents/jobs/j1": { job: { id: "j1", state: "running", queuedAt: 1000, startedAt: 1000 } } } })
  assert.match((await agentResult.handler({ jobId: "j1" }, ctxFor(running))).text, /Still answering after \d+s/)
  const failed = fakeBridge({ get: { "/agents/jobs/j1": { job: { id: "j1", state: "failed", queuedAt: 1, error: "claude: not found" } } } })
  assert.match((await agentResult.handler({ jobId: "j1" }, ctxFor(failed))).text, /failed: claude: not found/)
  assert.match(await agentResult.handler({ jobId: "gone" }, ctxFor(fakeBridge({ get: { "/agents/jobs/gone": { job: null } } }))).then((r) => r.text), /No such question/)
})

test("agent_ask passes bridge errors through unchanged", async () => {
  const bridge = fakeBridge({ post: { "/agents/a1/ask": new Error("Agent a1 timed out after 30s.") } })
  await assert.rejects(() => agentAsk.handler({ agentId: "a1", prompt: "p" }, ctxFor(bridge)), {
    message: "Agent a1 timed out after 30s."
  })
})

test("agent_share_note pushes the note as the transcript", async () => {
  const bridge = fakeBridge({ post: { "/agents/a1/push": { delivered: ["file"], agent: "a1" } } })
  const { text } = await agentShareNote.handler({ agentId: "a1", note: "ship on Friday" }, ctxFor(bridge))
  assert.match(text, /Shared the note with a1/)
  assert.deepEqual(bridge.calls[0].body, { transcript: "ship on Friday", title: "Note from the meeting" })
})

test("every tool follows the module contract", () => {
  for (const tool of [meetingContext, meetingSearch, meetingSave, meetingPushAll, agentList, agentAsk, agentShareNote]) {
    assert.match(tool.name, /^meetmax_/)
    assert.equal(tool.inputSchema.type, "object")
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.equal(typeof tool.handler, "function")
    for (const key of tool.inputSchema.required ?? []) assert.ok(key in tool.inputSchema.properties)
  }
})
