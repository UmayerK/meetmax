import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  applyExtraction,
  EMPTY_LEDGER,
  ledgerView,
  normalizeLedger,
  removeRequest,
  setUserStatus,
  tokens,
  type RequestEntry,
  type RequestsLedger
} from "../shared/requests"
import {
  buildRequestsPrompt,
  parseRequests,
  RequestTracker,
  timedTranscript
} from "../electron/services/requests"
import type { Meeting } from "../shared/types"

const at = Date.parse("2026-12-01T10:00:00Z")
const at2 = Date.parse("2026-12-08T10:00:00Z")

function meeting(over: Partial<Meeting> = {}): Meeting {
  return {
    id: "m1",
    title: "Weekly sync",
    startTime: at,
    endTime: at + 600000,
    duration: 600000,
    transcript: [
      { channel: "system", text: "Can you push the billing fix this week?", timestamp: at + 60000 },
      { channel: "mic", text: "Sure, I'll take a look.", timestamp: at + 65000 }
    ],
    fullTranscriptText: "Them: Can you push the billing fix this week?\nYou: Sure, I'll take a look.",
    language: "en",
    status: "completed",
    createdAt: at,
    updatedAt: at,
    ...over
  } as Meeting
}

const existing = (over: Partial<RequestEntry> = {}): RequestEntry => ({
  id: "req_old",
  text: "Push the billing fix",
  quote: "can you push the billing fix",
  timestamp: "01:00",
  due: null,
  status: "open",
  firstMeetingId: "m0",
  firstAt: at - 604800000,
  lastMeetingId: "m0",
  lastAt: at - 604800000,
  meetingIds: ["m0"],
  userStatus: null,
  history: [{ meetingId: "m0", at: at - 604800000, note: "Asked for the first time" }],
  ...over
})

function ledger(items: RequestEntry[]): RequestsLedger {
  return { version: 1, updatedAt: at, items }
}

describe("request ledger rules", () => {
  it("treats a reworded repeat as the same request", () => {
    const { ledger: next, changes } = applyExtraction(
      ledger([existing()]),
      { id: "m1", title: "Weekly sync", startedAt: at2 },
      { requests: [{ text: "Push the billing fix soon", quote: "push the billing fix", timestamp: "02:00", due: "Friday" }], resolved: [] },
      () => "req_new"
    )
    expect(next.items).toHaveLength(1)
    const item = next.items[0]
    expect(item.lastMeetingId).toBe("m1")
    expect(item.meetingIds).toEqual(["m0", "m1"])
    expect(item.due).toBe("Friday")
    expect(changes.map((c) => c.kind)).toEqual(["again"])
  })

  it("adds genuinely new asks and keeps resolved ones done", () => {
    const { ledger: next, changes } = applyExtraction(
      ledger([existing()]),
      { id: "m1", title: "Weekly sync", startedAt: at2 },
      { requests: [{ text: "Send the migration doc", quote: "send me the migration doc", timestamp: "05:00", due: null }], resolved: ["req_old"] },
      () => "req_new"
    )
    expect(next.items).toHaveLength(2)
    expect(next.items.find((i) => i.id === "req_new")?.status).toBe("open")
    expect(next.items.find((i) => i.id === "req_old")?.status).toBe("done")
    expect(changes.map((c) => c.kind).sort()).toEqual(["new", "resolved"])
  })

  it("never overrides a status the user set by hand", () => {
    const done = existing({ status: "done", userStatus: "done" })
    const { ledger: next } = applyExtraction(
      ledger([done]),
      { id: "m1", title: "Weekly sync", startedAt: at2 },
      { requests: [{ text: "Push the billing fix", quote: "push the billing fix" }], resolved: [] },
      () => "req_new"
    )
    expect(next.items[0].status).toBe("done")
  })

  it("has nothing to extract from an empty answer, and survives fences", () => {
    expect(parseRequests("no idea")).toBeNull()
    const parsed = parseRequests('```json\n{"requests":[{"text":"Fix the login","quote":"fix the login","due":null}],"resolved":[]}\n```')
    expect(parsed?.requests[0].text).toBe("Fix the login")
    expect(parseRequests('{"requests":[],"resolved":"nope"}')?.resolved).toEqual([])
  })

  it("builds a prompt that carries the open list and the transcript", () => {
    const prompt = buildRequestsPrompt(meeting(), [existing()])
    expect(prompt).toContain("req_old")
    expect(prompt).toContain("[01:00]")
    expect(prompt).toContain("Can you push the billing fix this week?")
    expect(timedTranscript(meeting())).toContain("[01:00] Can you push the billing fix")
  })

  it("orders views by recency and slices them by meeting", () => {
    const view = ledgerView(ledger([existing(), existing({ id: "req_b", text: "Send the doc", lastAt: at2, meetingIds: ["m1"], firstMeetingId: "m1" })]), [
      { id: "m1", title: "Weekly sync", startTime: at2 },
      { id: "m0", title: "Last week", startTime: at }
    ])
    expect(view.open[0].id).toBe("req_b")
    expect(view.meetings[0].meetingId).toBe("m1")
    expect(view.meetings[1].items.map((i) => i.id)).toEqual(["req_old"])
    expect(view.meetings[0].items.find((i) => i.id === "req_b")?.firstMeetingId).toBe("m1")
  })

  it("marks, removes and normalizes safely", () => {
    expect(setUserStatus(ledger([existing()]), "req_old", "dropped")?.items[0].status).toBe("dropped")
    expect(removeRequest(ledger([existing()]), "req_old")?.items).toEqual([])
    expect(normalizeLedger({ items: [{ id: "", text: 42 }, { text: "keep" }] }).items).toEqual([])
    expect(tokens("Push the billing fix, please!")).toEqual(["push", "billing", "fix"])
    expect(EMPTY_LEDGER.items).toEqual([])
  })
})

describe("RequestTracker", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-requests-"))
  const file = path.join(dir, "requests.json")
  const m1 = meeting()

  function makeTracker(opts: { reply?: unknown; meetings?: Meeting[]; tracking?: boolean } = {}) {
    const meetings = opts.meetings ?? [m1]
    const chats: string[] = []
    const llm = {
      chat: async (messages: { content: string }[]) => {
        chats.push(messages[messages.length - 1].content)
        return { text: typeof opts.reply === "string" ? opts.reply : JSON.stringify(opts.reply ?? { requests: [], resolved: [] }) }
      }
    }
    const store = {
      list: () => meetings.map((m) => ({ ...m })),
      get: (id: string) => meetings.find((m) => m.id === id) ?? null
    }
    const settings = { get: () => ({ requestTracking: opts.tracking !== false, outputLanguage: "en" }) }
    const instance = new RequestTracker({
      llm: llm as never,
      meetings: store as never,
      settings: settings as never,
      file
    })
    return { tracker: instance, chats }
  }

  it("folds a meeting into the ledger and emits the new view", async () => {
    fs.rmSync(file, { force: true })
    const { tracker, chats } = makeTracker({
      reply: { requests: [{ text: "Push the billing fix", quote: "push the billing fix", timestamp: "01:00", due: "Friday" }], resolved: [] }
    })
    const events: unknown[] = []
    tracker.on("changed", (v) => events.push(v))
    const changes = await tracker.extractForMeeting("m1")
    expect(changes?.[0].kind).toBe("new")
    expect(chats[0]).toContain("Can you push the billing fix this week?")
    expect(tracker.view().open[0].text).toBe("Push the billing fix")
    expect(events).toHaveLength(1)
    expect(JSON.parse(fs.readFileSync(file, "utf8")).items).toHaveLength(1)
    // A second run for the same meeting is a no-op.
    expect(await tracker.extractForMeeting("m1")).toBeNull()
  })

  it("stays out of local-only meetings and off tracking", async () => {
    fs.rmSync(file, { force: true })
    const local = meeting({ localOnly: true })
    const a = makeTracker({ meetings: [local] })
    expect(await a.tracker.extractForMeeting("m1")).toBeNull()
    expect(a.chats).toHaveLength(0)
    const b = makeTracker({ tracking: false })
    expect(await b.tracker.extractForMeeting("m1")).toBeNull()
    expect(b.chats).toHaveLength(0)
  })

  it("catches up meetings the ledger has never seen", async () => {
    fs.rmSync(file, { force: true })
    const { tracker } = makeTracker({
      reply: { requests: [{ text: "Push the billing fix", quote: "push the billing fix" }], resolved: [] }
    })
    await tracker.resumeUnfinished()
    expect(tracker.view().open).toHaveLength(1)
    await tracker.resumeUnfinished()
    expect(tracker.view().open).toHaveLength(1)
  })

  it("hands agents a readable text tally", async () => {
    fs.rmSync(file, { force: true })
    const { tracker } = makeTracker({
      reply: { requests: [{ text: "Push the billing fix", quote: "push the billing fix", due: "Friday" }], resolved: [] }
    })
    await tracker.extractForMeeting("m1")
    const text = tracker.text()
    expect(text).toContain("Open requests (1)")
    expect(text).toContain("Push the billing fix")
    expect(text).toContain("due: Friday")
    expect(tracker.setStatus("req_old", "done")).toBeNull()
  })
})
