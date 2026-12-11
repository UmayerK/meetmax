import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_QUEUE, UsageMeter } from "../electron/services/usageMeter"
import type { EntitlementStatus, PlanView, UsageEvent } from "../shared/plans"

const MIN = 60_000

/** A billing stand-in: a settable status plus a record of what the meter told it. */
function fakeBilling(status: EntitlementStatus = "ok") {
  const b = {
    status,
    grace: false,
    applied: [] as number[],
    meeting: [] as boolean[],
    view: (): PlanView => ({ status: b.status, graceMeeting: b.grace }),
    applyUsage: (q: readonly UsageEvent[]) => void b.applied.push(q.length),
    setMeetingActive: (active: boolean) => void b.meeting.push(active)
  }
  return b
}

function fakeServer() {
  const seen = new Set<string>()
  const s = {
    offline: false,
    batches: [] as UsageEvent[][],
    post: vi.fn(async (events: UsageEvent[]) => {
      s.batches.push(events)
      if (s.offline) throw new TypeError("fetch failed")
      let accepted = 0
      let duplicates = 0
      for (const e of events) {
        if (seen.has(e.id)) duplicates++
        else {
          seen.add(e.id)
          accepted++
        }
      }
      return { accepted, duplicates, entitlement: { payload: "{}", sig: "" } }
    }),
    seen
  }
  return s
}

let dir: string
let file: string

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-11T10:00:00Z") })
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-meter-"))
  file = path.join(dir, "usage-queue.json")
})
afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(dir, { recursive: true, force: true })
})

const stored = (): UsageEvent[] => JSON.parse(fs.readFileSync(file, "utf8")).events

describe("UsageMeter", () => {
  it("emits one event per whole recorded minute: 3.5 min -> 3 events", () => {
    const billing = fakeBilling()
    const server = fakeServer()
    server.offline = true
    const meter = new UsageMeter({ billing, file, post: server.post })
    meter.onSessionState("connecting")
    vi.advanceTimersByTime(10_000) // connecting is not recording
    meter.onSessionState("recording")
    vi.advanceTimersByTime(3.5 * MIN)
    expect(meter.queued()).toHaveLength(3)
    const [a, b, c] = meter.queued()
    expect(new Set([a.id, b.id, c.id]).size).toBe(3)
    expect(a).toMatchObject({ minutes: 1, meetingKey: b.meetingKey })
    expect(c.meetingKey).toBe(a.meetingKey)
    expect(Object.keys(a).sort()).toEqual(["at", "id", "meetingKey", "minutes"])
    expect(billing.meeting).toEqual([true])
    expect(billing.applied.at(-1)).toBe(3)
    expect(stored()).toHaveLength(3)
    meter.onSessionState("idle")
    expect(billing.meeting).toEqual([true, false])
    expect(meter.queued()).toHaveLength(3) // the half minute is not charged
  })

  it("does not count paused time", () => {
    const meter = new UsageMeter({ billing: fakeBilling(), file, post: fakeServer().post })
    meter.onSessionState("recording")
    vi.advanceTimersByTime(1.5 * MIN)
    meter.onSessionState("paused")
    vi.advanceTimersByTime(10 * MIN)
    expect(meter.queued()).toHaveLength(1)
    meter.onSessionState("recording")
    vi.advanceTimersByTime(0.6 * MIN) // 1.5 + 0.6 = 2.1 recorded minutes
    expect(meter.queued()).toHaveLength(2)
    meter.stop()
  })

  it("a wall-clock jump between ticks is not counted as recorded time", () => {
    const meter = new UsageMeter({ billing: fakeBilling(), file, post: fakeServer().post })
    meter.onSessionState("recording")
    vi.advanceTimersByTime(30_000)
    vi.setSystemTime(Date.now() + 365 * 24 * 3600 * 1000)
    vi.advanceTimersByTime(20_000)
    expect(meter.queued()).toHaveLength(0)
    meter.stop()
  })

  it("uses a new random meetingKey for every meeting", () => {
    const server = fakeServer()
    server.offline = true
    const meter = new UsageMeter({ billing: fakeBilling(), file, post: server.post })
    meter.onSessionState("recording")
    vi.advanceTimersByTime(MIN)
    meter.onSessionState("idle")
    meter.onSessionState("recording")
    vi.advanceTimersByTime(MIN)
    meter.onSessionState("idle")
    const [a, b] = meter.queued()
    expect(a.meetingKey).not.toBe(b.meetingKey)
    expect(a.meetingKey).toMatch(/^[0-9a-f-]{36}$/)
  })

  it("offline: the queue is kept; a later flush sends the same ids", async () => {
    const server = fakeServer()
    const meter = new UsageMeter({ billing: fakeBilling("offline"), file, post: server.post })
    server.offline = true
    meter.onSessionState("recording")
    vi.advanceTimersByTime(2 * MIN)
    meter.onSessionState("idle") // idle flushes; it fails
    expect(await meter.flush()).toEqual({ sent: 0, kept: 2 }) // joins the idle flush in flight
    expect(server.post).toHaveBeenCalledTimes(1)
    expect(meter.queued()).toHaveLength(2)
    const ids = meter.queued().map((e) => e.id)
    server.offline = false
    expect(await meter.flush()).toEqual({ sent: 2, kept: 0 })
    expect(server.batches[1].map((e) => e.id)).toEqual(ids)
    expect(server.batches[0].map((e) => e.id)).toEqual(ids)
    expect(meter.queued()).toHaveLength(0)
    expect(stored()).toHaveLength(0)
  })

  it("an acknowledged duplicate is removed (a lost answer is not charged twice)", async () => {
    const server = fakeServer()
    const meter = new UsageMeter({ billing: fakeBilling(), file, post: server.post })
    server.offline = true
    meter.onSessionState("recording")
    vi.advanceTimersByTime(MIN)
    meter.stop()
    const [e] = meter.queued()
    server.seen.add(e.id) // the server counted it, the answer never came back
    server.offline = false
    await meter.flush()
    expect(meter.queued()).toHaveLength(0)
    expect(await server.post.mock.results.at(-1)!.value).toMatchObject({ accepted: 0, duplicates: 1 })
  })

  it("flushes every 30 s in batches of at most 200", async () => {
    const events = Array.from({ length: 450 }, () => ({ id: randomUUID(), meetingKey: "k", minutes: 1, at: 0 }))
    fs.writeFileSync(file, JSON.stringify({ events, dropped: 0 }))
    const server = fakeServer()
    server.offline = true
    const meter = new UsageMeter({ billing: fakeBilling(), file, post: server.post })
    meter.start()
    expect(await meter.flush()).toEqual({ sent: 0, kept: 450 })
    expect(server.post).toHaveBeenCalledTimes(1)
    server.offline = false
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => expect(meter.queued()).toHaveLength(0))
    expect(server.batches.slice(1).map((b) => b.length)).toEqual([200, 200, 50])
    meter.stop()
  })

  it("the queue survives a restart (new instance, same file)", () => {
    const server = fakeServer()
    server.offline = true
    const first = new UsageMeter({ billing: fakeBilling(), file, post: server.post })
    first.onSessionState("recording")
    vi.advanceTimersByTime(3 * MIN)
    first.stop()
    const ids = first.queued().map((e) => e.id)
    const billing = fakeBilling()
    const second = new UsageMeter({ billing, file, post: server.post })
    expect(second.queued().map((e) => e.id)).toEqual(ids)
    expect(billing.applied).toEqual([3]) // the estimate starts from the persisted queue
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
  })

  it(`caps the queue at ${MAX_QUEUE} events, dropping the oldest and counting them`, () => {
    const events = Array.from({ length: MAX_QUEUE }, (_, i) => ({ id: `e${i}`, meetingKey: "k", minutes: 1, at: i }))
    fs.writeFileSync(file, JSON.stringify({ events, dropped: 0 }))
    const server = fakeServer()
    server.offline = true
    const meter = new UsageMeter({ billing: fakeBilling(), file, post: server.post })
    meter.onSessionState("recording")
    vi.advanceTimersByTime(2 * MIN)
    meter.stop()
    expect(meter.queued()).toHaveLength(MAX_QUEUE)
    expect(meter.dropped()).toBe(2)
    expect(meter.queued()[0].id).toBe("e2")
    const again = new UsageMeter({ billing: fakeBilling(), file, post: server.post })
    expect(again.queued()).toHaveLength(MAX_QUEUE)
    expect(again.dropped()).toBe(2)
  })

  it("meters nothing with billing off, an own key, signed out or exhausted without grace", () => {
    for (const status of ["billing-off", "own-key", "signed-out", "exhausted", "revoked"] as const) {
      const server = fakeServer()
      const f = path.join(dir, `${status}.json`)
      const meter = new UsageMeter({ billing: fakeBilling(status), file: f, post: server.post })
      meter.start()
      meter.onSessionState("recording")
      vi.advanceTimersByTime(5 * MIN)
      meter.onSessionState("idle")
      meter.stop()
      expect(meter.queued(), status).toHaveLength(0)
      if (status === "billing-off" || status === "signed-out") expect(server.post, status).not.toHaveBeenCalled()
    }
  })

  it("keeps metering an exhausted account during a grace meeting", () => {
    const billing = fakeBilling("ok")
    const server = fakeServer()
    server.offline = true
    const meter = new UsageMeter({ billing, file, post: server.post })
    meter.onSessionState("recording")
    vi.advanceTimersByTime(MIN)
    billing.status = "exhausted"
    billing.grace = true
    vi.advanceTimersByTime(2 * MIN)
    expect(meter.queued()).toHaveLength(3)
    meter.stop()
  })
})
