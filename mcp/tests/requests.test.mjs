import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { formatRequests, requestsList, requestsStatus } from "../tools/requests.mjs"

const view = {
  updatedAt: 0,
  open: [
    {
      id: "req_a",
      text: "Push the billing fix",
      quote: "can you push the billing fix",
      timestamp: "01:00",
      due: "Friday",
      status: "open",
      firstMeetingId: "m0",
      firstAt: Date.parse("2026-12-01T10:00:00Z"),
      lastMeetingId: "m1",
      lastAt: Date.parse("2026-12-08T10:00:00Z"),
      meetingIds: ["m0", "m1"],
      userStatus: null,
      history: []
    }
  ],
  done: [],
  dropped: [],
  meetings: [
    {
      meetingId: "m1",
      title: "Weekly sync",
      at: Date.parse("2026-12-08T10:00:00Z"),
      items: [],
      resolved: []
    }
  ]
}

function ctx(bridge) {
  return { bridge }
}

describe("meetmax_requests", () => {
  test("lists open work with its age and deadline", async () => {
    const out = await requestsList.handler({}, ctx({ get: async () => ({ view, text: "" }) }))
    assert.match(out.text, /Open requests \(1\)/)
    assert.match(out.text, /\[req_a\] Push the billing fix/)
    assert.match(out.text, /due: Friday/)
    assert.match(out.text, /asked in 2 meetings/)
  })

  test("filters by status", async () => {
    const out = await requestsList.handler({ status: "done" }, ctx({ get: async () => ({ view, text: "" }) }))
    assert.match(out.text, /Finished \(0\)/)
    assert.doesNotMatch(out.text, /Open requests/)
  })

  test("explains an empty ledger and a missing bridge endpoint", async () => {
    const empty = await requestsList.handler({}, ctx({ get: async () => ({ view: {}, text: "" }) }))
    assert.match(empty.text, /empty/)
    const err = Object.assign(new Error("nope"), { status: 503 })
    const unavailable = await requestsList.handler({}, ctx({ get: async () => { throw err } }))
    assert.match(unavailable.text, /not available/)
  })

  test("rejects a bad status", async () => {
    await assert.rejects(() => requestsList.handler({ status: "nope" }, ctx({ get: async () => ({ view, text: "" }) })))
  })
})

describe("meetmax_request_status", () => {
  test("marks a request done through the bridge", async () => {
    const calls = []
    const post = async (path, body) => {
      calls.push({ path, body })
      return { view: { ...view, open: [], done: [{ ...view.open[0], status: "done" }] } }
    }
    const out = await requestsStatus.handler({ id: "req_a", status: "done" }, ctx({ post }))
    assert.deepEqual(calls[0], { path: "/requests/req_a/status", body: { status: "done" } })
    assert.match(out.text, /Push the billing fix" is now done/)
  })

  test("reports an unknown id and validates input", async () => {
    const err = Object.assign(new Error("nope"), { status: 404 })
    await assert.rejects(() => requestsStatus.handler({ id: "req_x", status: "done" }, ctx({ post: async () => { throw err } })), /No request with id req_x/)
    await assert.rejects(() => requestsStatus.handler({ status: "done" }, ctx({ post: async () => ({}) })), /id is required/)
    await assert.rejects(() => requestsStatus.handler({ id: "x", status: "maybe" }, ctx({ post: async () => ({}) })), /status must be/)
  })
})

describe("formatRequests", () => {
  test("shows ids, quotes and per-meeting changes", () => {
    const text = formatRequests(view, "all")
    assert.match(text, /"can you push the billing fix"/)
    assert.match(text, /By meeting/)
    assert.match(text, /2026-12-08/)
  })
})
