import { describe, expect, it } from "vitest"
import { buildTimeline } from "../electron/services/timeline"
import { emptyProject, projectColor, type MeetingDigest, type Project } from "../shared/projects"
import type { Meeting } from "../shared/types"
import { dotX, hasOpenAsk, laneWidth, tickLabels } from "../src/windows/projects/model"

const meeting = (id: string, startTime: number, extra: Partial<Meeting> = {}): Meeting =>
  ({
    id, title: `M ${id}`, startTime, endTime: startTime + 1000, duration: 1000,
    transcript: [{ text: "hello", timestamp: 0, confidence: 1, speaker: null, channel: "you" }],
    fullTranscriptText: "hello", language: "en", status: "complete", createdAt: startTime, updatedAt: startTime, ...extra
  }) as Meeting

function project(id: string, mids: string[]): Project {
  const p = emptyProject(id, id.toUpperCase(), 1)
  p.meetings = mids.map((m) => ({ meetingId: m, at: 1, title: "t", summary: `sum ${m}` }))
  return p
}

describe("buildTimeline", () => {
  it("orders calls oldest first and buckets unfiled calls under none", () => {
    const a = project("a", ["m2", "m1"])
    const tl = buildTimeline([a], [meeting("m2", 200, { projectId: "a" }), meeting("m1", 100, { projectId: "a" }), meeting("x", 50)], [])
    expect(tl.map((p) => p.id)).toEqual(["a", "none"])
    expect(tl[0].calls.map((c) => c.meetingId)).toEqual(["m1", "m2"])
    expect(tl[1].name).toBe("No project")
    expect(tl[1].calls[0].meetingId).toBe("x")
    expect(tl[0].calls[0].summary).toBe("sum m1")
  })

  it("gives each call only its own asks, decisions and audio flag", () => {
    const a = project("a", ["m1", "m2"])
    a.asks = [
      { id: "k1", text: "send deck", status: "open", firstAt: 1, lastAt: 1, firstMeetingId: "m1", meetingIds: ["m1"] },
      { id: "k2", text: "fix bug", status: "done", firstAt: 1, lastAt: 2, firstMeetingId: "m2", meetingIds: ["m2", "m1"] }
    ]
    const digest = { meetingId: "m2", at: 2, title: "t", summary: "digest sum", asks: [], progress: [], decisions: ["ship Friday"], topics: [] } as MeetingDigest
    const tl = buildTimeline([a], [meeting("m1", 1, { projectId: "a", audioFile: "m1.webm" }), meeting("m2", 2, { projectId: "a" })], [digest])
    const [c1, c2] = tl[0].calls
    expect(c1.asks.map((x) => x.id)).toEqual(["k1", "k2"])
    expect(c2.asks.map((x) => x.id)).toEqual(["k2"])
    expect(c1.hasAudio).toBe(true)
    expect(c2.hasAudio).toBe(false)
    expect(c2.decisions).toEqual(["ship Friday"])
    expect(c2.summary).toBe("digest sum")
    expect(tl[0].openAsks).toBe(1)
    expect(hasOpenAsk(c1)).toBe(true)
    expect(hasOpenAsk(c2)).toBe(false)
  })

  it("keeps colours stable when another project is added, and drops empty unfiled meetings", () => {
    const a = project("a", [])
    const before = buildTimeline([a], [], [])[0].color
    const after = buildTimeline([project("b", []), a], [meeting("e", 1, { transcript: [] })], [])
    expect(after.find((p) => p.id === "a")?.color).toBe(before)
    expect(before).toBe(projectColor("a"))
    expect(after.some((p) => p.id === "none")).toBe(false)
  })
})

describe("timeline layout", () => {
  it("spaces dots evenly and labels month changes", () => {
    expect(dotX(1) - dotX(0)).toBe(dotX(2) - dotX(1))
    expect(laneWidth(60)).toBeGreaterThan(laneWidth(1))
    const ticks = tickLabels([{ startTime: new Date(2026, 0, 5).getTime() }, { startTime: new Date(2026, 0, 9).getTime() }, { startTime: new Date(2026, 1, 2).getTime() }])
    expect(ticks.map((x) => !!x.month)).toEqual([true, false, true])
    expect(ticks[0].day).toBe("Jan 5")
  })
})
