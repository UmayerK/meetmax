import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import type { UsageEvent } from "../../shared/plans"
import type { SessionStatus } from "../../shared/types"
import type { BillingService, UsageAck } from "./billing"

/** Persisted queue bound: beyond it the oldest events are dropped (and counted). */
export const MAX_QUEUE = 10_000
/** Events per POST /v1/usage. */
export const BATCH = 200
export const FLUSH_EVERY_MS = 30_000
const TICK_MS = 1_000
/** A wall-clock jump between two ticks never counts as more than this (clock changes, a stalled loop). */
const MAX_STEP_MS = 5_000
const MINUTE_MS = 60_000

const METERED = new Set(["ok", "warning", "offline"])

export interface UsageMeterDeps {
  billing: Pick<BillingService, "view" | "applyUsage" | "setMeetingActive"> & Partial<Pick<BillingService, "postUsage">>
  /** usage-queue.json in userData. */
  file: string
  now?: () => number
  setInterval?: (fn: () => void, ms: number) => unknown
  clearInterval?: (handle: unknown) => void
  /** Defaults to billing.postUsage. Resolves only when the server acknowledged the whole batch. */
  post?: (events: UsageEvent[]) => Promise<UsageAck>
}

interface QueueFile {
  events: UsageEvent[]
  dropped: number
}

function isEvent(e: unknown): e is UsageEvent {
  const o = e as Record<string, unknown> | null
  return !!o && typeof o.id === "string" && typeof o.meetingKey === "string" && typeof o.minutes === "number" && typeof o.at === "number"
}

/**
 * Meters meeting minutes (docs/plans/1.12.0-design.md, "Usage"): while a session is recording (not paused)
 * and the account is metered, one UsageEvent per whole recorded minute goes into a persisted queue, flushed
 * every 30 s and when the session ends. Events keep their ids across retries, so the server dedupes a
 * replay and nothing is charged twice. Never on the answer path: nothing here is awaited by it.
 */
export class UsageMeter {
  private queue: UsageEvent[] = []
  private droppedCount = 0
  private inMeeting = false
  private meetingKey = ""
  private recording = false
  private lastTick = 0
  private carryMs = 0
  private tickTimer: unknown = null
  private flushTimer: unknown = null
  private flushing: Promise<{ sent: number; kept: number }> | null = null
  private readonly now: () => number

  constructor(private readonly deps: UsageMeterDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.load()
    this.deps.billing.applyUsage(this.queue)
  }

  /** Starts the 30 s flush (and sends what an earlier run left queued). */
  start(): void {
    if (this.flushTimer) return
    this.flushTimer = this.every(() => void this.flush(), FLUSH_EVERY_MS)
    void this.flush()
  }

  stop(): void {
    this.accrue()
    this.stopTick()
    if (this.flushTimer) (this.deps.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(this.flushTimer)
    this.flushTimer = null
  }

  /** Feed RecordingSession "state" events here (status only). */
  onSessionState(status: SessionStatus): void {
    if (status !== "idle" && !this.inMeeting) {
      this.inMeeting = true
      this.meetingKey = randomUUID()
      this.carryMs = 0
      this.deps.billing.setMeetingActive(true)
    }
    if (status === "recording") {
      if (!this.recording) {
        this.recording = true
        this.lastTick = this.now()
        this.startTick()
      }
      return
    }
    // connecting / paused / idle: close the running slice; paused time is not counted
    if (this.recording) {
      this.accrue()
      this.recording = false
      this.stopTick()
    }
    if (status === "idle" && this.inMeeting) {
      this.inMeeting = false
      this.carryMs = 0
      this.deps.billing.setMeetingActive(false)
      void this.flush()
    }
  }

  /** Events waiting for the server. */
  queued(): readonly UsageEvent[] {
    return this.queue
  }

  /** Events dropped because the queue was full. */
  dropped(): number {
    return this.droppedCount
  }

  /** Sends the queue in batches of 200; keeps whatever was not acknowledged, with the same ids. */
  flush(): Promise<{ sent: number; kept: number }> {
    if (this.flushing) return this.flushing
    this.flushing = this.send().finally(() => {
      this.flushing = null
    })
    return this.flushing
  }

  private async send(): Promise<{ sent: number; kept: number }> {
    let sent = 0
    const status = this.deps.billing.view().status
    const post = this.deps.post ?? ((events: UsageEvent[]) => this.deps.billing.postUsage!(events))
    if (status === "billing-off" || status === "signed-out" || (!this.deps.post && !this.deps.billing.postUsage)) {
      return { sent, kept: this.queue.length }
    }
    while (this.queue.length > 0) {
      const batch = this.queue.slice(0, BATCH)
      try {
        await post(batch)
      } catch {
        break // offline or refused: keep them, retry next flush with the same ids
      }
      const done = new Set(batch.map((e) => e.id))
      this.queue = this.queue.filter((e) => !done.has(e.id))
      sent += batch.length
      this.save()
      this.deps.billing.applyUsage(this.queue)
    }
    return { sent, kept: this.queue.length }
  }

  private metered(): boolean {
    const v = this.deps.billing.view()
    if (v.status === "billing-off" || v.status === "own-key") return false
    return METERED.has(v.status) || v.graceMeeting === true
  }

  private accrue(): void {
    if (!this.recording) return
    const at = this.now()
    const step = Math.min(MAX_STEP_MS, Math.max(0, at - this.lastTick))
    this.lastTick = at
    if (!this.metered()) return
    this.carryMs += step
    let added = 0
    while (this.carryMs >= MINUTE_MS) {
      this.carryMs -= MINUTE_MS
      this.queue.push({ id: randomUUID(), meetingKey: this.meetingKey, minutes: 1, at })
      added++
    }
    if (!added) return
    if (this.queue.length > MAX_QUEUE) {
      const over = this.queue.length - MAX_QUEUE
      this.queue.splice(0, over)
      this.droppedCount += over
    }
    this.save()
    this.deps.billing.applyUsage(this.queue)
  }

  private every(fn: () => void, ms: number): unknown {
    const handle = this.deps.setInterval ? this.deps.setInterval(fn, ms) : setInterval(fn, ms)
    ;(handle as { unref?: () => void })?.unref?.()
    return handle
  }

  private startTick(): void {
    if (!this.tickTimer) this.tickTimer = this.every(() => this.accrue(), TICK_MS)
  }

  private stopTick(): void {
    if (!this.tickTimer) return
    if (this.deps.clearInterval) this.deps.clearInterval(this.tickTimer)
    else clearInterval(this.tickTimer as NodeJS.Timeout)
    this.tickTimer = null
  }

  private load(): void {
    try {
      const data = JSON.parse(fs.readFileSync(this.deps.file, "utf8")) as Partial<QueueFile>
      const events = Array.isArray(data.events) ? data.events.filter(isEvent) : []
      this.queue = events.slice(-MAX_QUEUE)
      this.droppedCount = (typeof data.dropped === "number" ? data.dropped : 0) + (events.length - this.queue.length)
    } catch {
      this.queue = []
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.deps.file), { recursive: true })
      const tmp = `${this.deps.file}.tmp`
      const data: QueueFile = { events: this.queue, dropped: this.droppedCount }
      fs.writeFileSync(tmp, JSON.stringify(data))
      fs.renameSync(tmp, this.deps.file)
    } catch {
      // kept in memory; the next save retries
    }
  }
}
