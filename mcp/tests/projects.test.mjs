import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { loadTools } from "../server.mjs"
import { formatMemory, formatProjects, projectMemoryTool, projectsList } from "../tools/projects.mjs"

const memory = {
  id: "prj_billing",
  name: "Billing",
  active: true,
  state: "Billing: release held for the audit; billing fix still owed.",
  repos: [{ path: "/code/ledger", name: "ledger", branch: "main", lastCommit: "abc1234 Add billing fee module" }],
  stats: { meetings: 2, hours: 1, lastMeetingAt: "2026-12-08T10:00:00.000Z" },
  asks: [
    { id: "ask_1", text: "Push the billing fix", status: "open", due: "Friday", timesAsked: 2, firstAt: "2026-12-01T10:00:00.000Z", lastAt: "2026-12-08T10:00:00.000Z" },
    { id: "ask_2", text: "Draft the pricing page", status: "done", due: null, timesAsked: 1, firstAt: "2026-12-01T10:00:00.000Z", lastAt: "2026-12-01T10:00:00.000Z" }
  ],
  decisions: [
    { id: "dec_new", text: "We're not shipping Tuesday", at: "2026-12-08T10:00:00.000Z", status: "live" },
    { id: "dec_old", text: "We ship Tuesday", at: "2026-12-01T10:00:00.000Z", status: "superseded", supersededBy: "dec_new", supersededByText: "We're not shipping Tuesday", supersededAt: "2026-12-08T10:00:00.000Z" }
  ],
  topics: [{ label: "billing", weight: 2, lastAt: "2026-12-08T10:00:00.000Z" }],
  meetings: [
    { meetingId: "m2", title: "Replan", at: "2026-12-08T10:00:00.000Z" },
    { meetingId: "m1", title: "Plan", at: "2026-12-01T10:00:00.000Z" }
  ],
  totals: { openAsks: 1, closedAsks: 1, decisions: 1, superseded: 1, topics: 1, meetings: 2 }
}

const ctx = (bridge) => ({ bridge })
const httpError = (status, message = "nope") => Object.assign(new Error(message), { status })

describe("meetmax_projects_list", () => {
  test("lists projects with the active one marked", async () => {
    const calls = []
    const get = async (path, options) => {
      calls.push({ path, options })
      return {
        activeId: "prj_billing",
        projects: [
          { id: "prj_billing", name: "Billing", repos: ["/code/ledger"], openAsks: 1, meetings: 2, lastMeetingAt: Date.parse("2026-12-08T10:00:00Z"), updatedAt: 0, active: true },
          { id: "prj_hiring", name: "Hiring", repos: [], openAsks: 0, meetings: 0, lastMeetingAt: 0, updatedAt: 0, active: false }
        ]
      }
    }
    const out = await projectsList.handler({}, ctx({ get }))
    assert.equal(calls[0].path, "/projects")
    assert.match(out.text, /Projects \(2\):/)
    assert.match(out.text, /\[prj_billing\] Billing \(active\) — 1 open ask, 2 meetings, last 2026-12-08, 1 repo/)
    assert.match(out.text, /\[prj_hiring\] Hiring — 0 open asks, 0 meetings, last never/)
    assert.equal(out.activeId, "prj_billing")
  })

  test("explains an empty list and a build without projects", async () => {
    assert.match((await projectsList.handler({}, ctx({ get: async () => ({ projects: [] }) }))).text, /No projects yet/)
    const out = await projectsList.handler({}, ctx({ get: async () => { throw httpError(503) } }))
    assert.match(out.text, /not available/)
  })

  test("passes other bridge errors through", async () => {
    await assert.rejects(() => projectsList.handler({}, ctx({ get: async () => { throw httpError(500, "boom") } })), /boom/)
  })
})

describe("meetmax_project_memory", () => {
  test("defaults to the active project and sends no empty query", async () => {
    const calls = []
    const get = async (path, options) => {
      calls.push({ path, options })
      return { memory }
    }
    const out = await projectMemoryTool.handler({}, ctx({ get }))
    assert.deepEqual(calls[0], { path: "/projects/memory", options: { query: { project: "", meetings: undefined } } })
    assert.match(out.text, /^Project: Billing \[prj_billing\] \(active\)/)
    assert.equal(out.memory.id, "prj_billing")
  })

  test("names a project and a meeting count", async () => {
    const calls = []
    await projectMemoryTool.handler({ project: "  Hiring ", meetings: 3 }, ctx({ get: async (path, options) => (calls.push(options), { memory }) }))
    assert.deepEqual(calls[0], { query: { project: "Hiring", meetings: 3 } })
  })

  test("shows decisions in force apart from overturned ones", async () => {
    const out = await projectMemoryTool.handler({}, ctx({ get: async () => ({ memory }) }))
    const [inForce, overturned] = out.text.split("Overturned decisions")
    assert.match(inForce, /Decisions in force \(1\):\n- \[dec_new\] 2026-12-08 We're not shipping Tuesday/)
    assert.doesNotMatch(inForce, /We ship Tuesday/)
    assert.match(overturned, /NO LONGER TRUE/)
    assert.match(overturned, /- \[dec_old\] 2026-12-01 We ship Tuesday — superseded 2026-12-08 by "We're not shipping Tuesday"/)
  })

  test("carries the state line, asks with status, topics, repos and meetings", () => {
    const text = formatMemory(memory)
    assert.match(text, /State of play:\nBilling: release held/)
    assert.match(text, /Open asks \(1\):\n- \[ask_1\] Push the billing fix \(due Friday\) — asked 2x, first 2026-12-01/)
    assert.match(text, /Recently closed asks:\n- \[ask_2\] Draft the pricing page — done/)
    assert.match(text, /Topics: billing \(2x\)/)
    assert.match(text, /- \/code\/ledger — branch main, last commit abc1234 Add billing fee module/)
    assert.match(text, /Recent meetings \(2 of 2\):\n- 2026-12-08 Replan\n- 2026-12-01 Plan/)
  })

  test("an unknown project points at the list; no projects at all is not an error", async () => {
    await assert.rejects(
      () => projectMemoryTool.handler({ project: "Nope" }, ctx({ get: async () => { throw httpError(404) } })),
      /No project matches "Nope"\. Call meetmax_projects_list/
    )
    const out = await projectMemoryTool.handler({}, ctx({ get: async () => { throw httpError(404) } }))
    assert.match(out.text, /No projects yet/)
    const off = await projectMemoryTool.handler({}, ctx({ get: async () => { throw httpError(503) } }))
    assert.match(off.text, /not available/)
  })

  test("validates its input before calling the bridge", async () => {
    const get = async () => assert.fail("must not call the bridge")
    await assert.rejects(() => projectMemoryTool.handler({ meetings: 0 }, ctx({ get })), /meetings must be/)
    await assert.rejects(() => projectMemoryTool.handler({ meetings: 2.5 }, ctx({ get })), /meetings must be/)
    await assert.rejects(() => projectMemoryTool.handler({ project: "x".repeat(121) }, ctx({ get })), /at most 120/)
    await assert.rejects(() => projectMemoryTool.handler({}, ctx({ get: async () => ({}) })), /no project memory/)
  })
})

describe("formatProjects", () => {
  test("handles a missing body", () => {
    assert.match(formatProjects(undefined), /No projects yet/)
  })
})

describe("registration", () => {
  test("the server loads both project tools from mcp/tools", async () => {
    const names = (await loadTools()).map((t) => t.name)
    assert.ok(names.includes("meetmax_projects_list"))
    assert.ok(names.includes("meetmax_project_memory"))
    const tool = (await loadTools()).find((t) => t.name === "meetmax_project_memory")
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["meetings", "project"])
  })
})
