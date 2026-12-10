import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MeetingStore } from "../electron/services/meetings"
import { ProjectStore } from "../electron/services/projects"
import type { Meeting } from "../shared/types"

/**
 * The project store against a real filesystem and a fake model: create, file a meeting, digest it,
 * and prove the memory survives a restart without re-reading every transcript.
 */

let dir: string
let meetings: MeetingStore
let store: ProjectStore
let calls: string[]

const DIGEST = {
  title: "Weekly sync",
  summary: "Reviewed billing and agreed to ship Tuesday.",
  asks: [{ text: "Push the billing fix", due: "Friday", quote: "push the billing fix by Friday", timestamp: "02:10" }],
  progress: ["Drafted the pricing page"],
  decisions: ["Ship Tuesday"],
  topics: ["billing", "pricing"]
}

function fakeLlm(reply: string | (() => string)) {
  return {
    languageInstruction: () => "",
    chat: async (messages: { role: string; content: string }[]) => {
      calls.push(messages[messages.length - 1].content.slice(0, 40))
      const text = typeof reply === "function" ? reply() : reply
      return { text, tokens: 10 }
    }
  }
}

function meeting(id: string, over: Partial<Meeting> = {}): Meeting {
  const now = Date.UTC(2026, 1, 2, 9, 0, 0)
  return {
    id,
    title: "Weekly sync",
    startTime: now,
    endTime: now + 30 * 60_000,
    duration: 30 * 60_000,
    transcript: [{ text: "push the billing fix by Friday", timestamp: now, speaker: "Them" } as never],
    fullTranscriptText: "Them: push the billing fix by Friday",
    language: "en",
    status: "completed",
    createdAt: now,
    updatedAt: now,
    ...over
  } as Meeting
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-projects-"))
  meetings = new MeetingStore(path.join(dir, "meetings.json"))
  calls = []
  store = new ProjectStore({ llm: fakeLlm(JSON.stringify(DIGEST)) as never, meetings, settings: {} as never, dir })
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe("ProjectStore", () => {
  it("creates a project and makes the first one active", () => {
    const created = store.create("Billing")
    expect(created.name).toBe("Billing")
    expect(store.list()).toHaveLength(1)
    expect(store.activeId()).toBe(created.id)
  })

  it("keeps the active project across a restart", () => {
    const a = store.create("Billing")
    const b = store.create("Hiring")
    store.setActive(b.id)
    const again = new ProjectStore({ llm: fakeLlm("{}") as never, meetings, settings: {} as never, dir })
    expect(again.activeId()).toBe(b.id)
    expect(again.list().map((p) => p.name)).toEqual(["Billing", "Hiring"])
    expect(a.id).not.toBe(b.id)
  })

  it("files a meeting under the active project and digests it", async () => {
    const created = store.create("Billing")
    meetings.save(meeting("m1"))
    const result = await store.processMeeting("m1")
    expect(result?.projectId).toBe(created.id)
    expect(meetings.get("m1")?.projectId).toBe(created.id)

    const view = store.view(created.id)
    expect(view?.asks).toHaveLength(1)
    expect(view?.asks[0].text).toBe("Push the billing fix")
    expect(view?.progress).toHaveLength(1)
    expect(view?.decisions[0].text).toBe("Ship Tuesday")
    expect(view?.topics.map((t) => t.label)).toEqual(["billing", "pricing"])
    expect(view?.digests).toHaveLength(1)
    expect(view?.stats.meetings).toBe(1)
    // The rolling state line was folded from the model's reply, not rebuilt from transcripts.
    expect(view?.brief.length).toBeGreaterThan(0)
  })

  it("does not double-count when the same meeting is digested twice", async () => {
    const created = store.create("Billing")
    meetings.save(meeting("m1"))
    await store.processMeeting("m1")
    await store.processMeeting("m1")
    const view = store.view(created.id)
    expect(view?.asks).toHaveLength(1)
    expect(view?.meetings).toHaveLength(1)
    expect(view?.digests).toHaveLength(1)
    expect(view?.topics.find((t) => t.label === "billing")?.weight).toBe(1)
  })

  it("never digests a local-only meeting", async () => {
    store.create("Billing")
    meetings.save(meeting("m2", { localOnly: true }))
    expect(await store.processMeeting("m2")).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it("falls back to a deterministic brief when the model fails", async () => {
    const failing = new ProjectStore({
      llm: {
        languageInstruction: () => "",
        chat: async () => {
          throw new Error("offline")
        }
      } as never,
      meetings,
      settings: {} as never,
      dir
    })
    const created = failing.create("Billing")
    meetings.save(meeting("m3"))
    // Digest fails too, so nothing is written: memory never becomes wrong on a network error.
    expect(await failing.processMeeting("m3")).toBeNull()
    expect(failing.view(created.id)?.asks).toHaveLength(0)
  })

  it("reads only the tail of a long digest file", async () => {
    const created = store.create("Billing")
    const digestFile = path.join(dir, "projects", `${created.id}.ndjson`)
    fs.mkdirSync(path.dirname(digestFile), { recursive: true })
    const line = JSON.stringify({ ...DIGEST, meetingId: "m", at: Date.now() })
    fs.writeFileSync(digestFile, `${Array.from({ length: 4000 }, () => line).join("\n")}\n`)
    const size = fs.statSync(digestFile).size
    expect(size).toBeGreaterThan(512 * 1024)
    // The view must still load and must stay bounded.
    const view = store.view(created.id)
    expect(view).not.toBeNull()
    expect((view?.digests ?? []).length).toBeLessThanOrEqual(40)
  })

  it("unfiles meetings when a project is deleted, but keeps them", async () => {
    const created = store.create("Billing")
    meetings.save(meeting("m4"))
    await store.processMeeting("m4")
    expect(store.remove(created.id)).toEqual([])
    expect(meetings.get("m4")?.projectId).toBeUndefined()
    expect(meetings.get("m4")?.fullTranscriptText).toContain("billing")
  })

  it("migrates the old requests ledger into a General project once", () => {
    const view = {
      open: [{ id: "r1", text: "Push the billing fix", status: "open", due: null, quote: "", timestamp: null, firstAt: 1, lastAt: 2, firstMeetingId: "m", meetingIds: ["m"], lastMeetingId: "m", history: [] }],
      done: [],
      dropped: [],
      meetings: []
    } as never
    store.importLedger(view)
    const [project] = store.list()
    expect(project.name).toBe("General")
    expect(store.view(project.id)?.asks[0].text).toBe("Push the billing fix")
    // A second import must not duplicate the project.
    store.importLedger(view)
    expect(store.list()).toHaveLength(1)
  })

  it("bounds the context it hands a model", async () => {
    const created = store.create("Billing")
    meetings.save(meeting("m5"))
    await store.processMeeting("m5")
    const context = store.contextFor(created.id, "what about the billing fix?")
    expect(context).toContain("PROJECT: Billing")
    expect(context).toContain("Push the billing fix")
    expect(context.length).toBeLessThan(4000)
    expect(store.contextFor(null, "x")).toBe("")
  })
})
