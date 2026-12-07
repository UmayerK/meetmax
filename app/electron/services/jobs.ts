import { randomUUID } from "node:crypto"
import type { AskResult } from "./agents"

export type JobState = "queued" | "running" | "done" | "failed"

/** One background question for an agent. `startedAt` is set when it actually begins, not when it was queued. */
export interface AskJob {
  id: string
  agentId: string
  state: JobState
  queuedAt: number
  startedAt?: number
  finishedAt?: number
  result?: AskResult
  error?: string
  /** The answer so far while the job runs, so a waiting client can show it before it is finished. */
  partial?: string
  partialAt?: number
}

/** A queued question; it may report the answer as it streams. */
export type JobRun = (onPartial: (text: string) => void) => Promise<AskResult>

/** Streaming wakes waiters at most this often; a token-by-token wake-up would be wasted work. */
const PARTIAL_THROTTLE_MS = 120
const MAX_PARTIAL_CHARS = 2000

export interface AskJobsOptions {
  /** How many agents may run at once. More than this queue, so a meeting cannot start six CLIs. */
  maxRunning?: number
  /** How long a finished job stays readable before it is dropped. */
  keepMs?: number
  now?: () => number
}

/**
 * Runs agent questions in the background so a client can ask, keep working, and pick the answer up later.
 * One question per agent runs at a time; the rest wait their turn in order.
 */
export class AskJobs {
  private readonly jobs = new Map<string, AskJob>()
  private readonly runs = new Map<string, JobRun>()
  private readonly order: string[] = []
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly maxRunning: number
  private readonly keepMs: number
  private readonly now: () => number
  private closed = false

  constructor(options: AskJobsOptions = {}) {
    this.maxRunning = Math.max(1, options.maxRunning ?? 2)
    this.keepMs = options.keepMs ?? 10 * 60_000
    this.now = options.now ?? Date.now
  }

  /** Queues one question. Returns at once; the work starts as soon as a slot and the agent are free. */
  submit(agentId: string, run: JobRun): AskJob {
    if (this.closed) throw new Error("The bridge is stopping")
    this.prune()
    const job: AskJob = { id: randomUUID(), agentId, state: "queued", queuedAt: this.now() }
    this.jobs.set(job.id, job)
    this.runs.set(job.id, run)
    this.order.push(job.id)
    this.pump()
    return this.snapshot(job)
  }

  get(id: string): AskJob | null {
    this.prune()
    const job = this.jobs.get(id)
    return job ? this.snapshot(job) : null
  }

  /** Questions that are queued or running, oldest first. */
  list(): AskJob[] {
    this.prune()
    return this.order.map((id) => this.jobs.get(id)!).filter((job) => job.state === "queued" || job.state === "running").map((job) => this.snapshot(job))
  }

  /** Resolves with the job once it finishes or `ms` passes, whichever comes first. A failed job still resolves. */
  wait(id: string, ms: number): Promise<AskJob> {
    const job = this.jobs.get(id)
    if (!job) return Promise.reject(new Error("Unknown job"))
    if (job.state === "done" || job.state === "failed") return Promise.resolve(this.snapshot(job))
    return new Promise((resolve, reject) => {
      const set = this.waiters.get(id) ?? new Set()
      this.waiters.set(id, set)
      const finish = () => {
        clearTimeout(timer)
        set.delete(finish)
        if (!set.size) this.waiters.delete(id)
        const current = this.jobs.get(id)
        if (current) resolve(this.snapshot(current))
        else reject(new Error("Unknown job"))
      }
      const timer = setTimeout(finish, Math.max(0, ms))
      timer.unref?.()
      set.add(finish)
    })
  }

  /** Stops starting queued work and releases every waiter. A question already running keeps its own timeout. */
  dispose(): void {
    this.closed = true
    this.runs.clear()
    for (const job of this.jobs.values()) {
      if (job.state === "queued") {
        job.state = "failed"
        job.error = "The bridge stopped before this question ran"
        job.finishedAt = this.now()
      }
    }
    for (const id of [...this.waiters.keys()]) this.notify(id)
  }

  private pump(): void {
    while (!this.closed) {
      const running = [...this.jobs.values()].filter((job) => job.state === "running")
      if (running.length >= this.maxRunning) return
      const next = this.order.map((id) => this.jobs.get(id)!).find((job) => job.state === "queued" && !running.some((r) => r.agentId === job.agentId))
      const run = next && this.runs.get(next.id)
      if (!next || !run) return
      this.runs.delete(next.id)
      next.state = "running"
      next.startedAt = this.now()
      this.notify(next.id)
      void run((text) => this.partial(next, text)).then(
        (result) => this.settle(next, { result }),
        (error: unknown) => this.settle(next, { error: error instanceof Error ? error.message : String(error) })
      )
    }
  }

  /** Keeps the newest thousand characters and wakes waiters, so a long-poll returns the words so far. */
  private partial(job: AskJob, text: string): void {
    if (job.state !== "running" || this.closed) return
    const next = text.slice(-MAX_PARTIAL_CHARS)
    const now = this.now()
    const changed = job.partial === undefined || job.partialAt === undefined || now - job.partialAt >= PARTIAL_THROTTLE_MS
    job.partial = next
    if (!changed) return
    job.partialAt = now
    this.notify(job.id)
  }

  private settle(job: AskJob, outcome: { result?: AskResult; error?: string }): void {
    job.state = outcome.error === undefined ? "done" : "failed"
    // The finished text is in result; the streamed copy would only make the payload bigger.
    delete job.partial
    delete job.partialAt
    job.finishedAt = this.now()
    job.result = outcome.result
    job.error = outcome.error
    this.notify(job.id)
    this.pump()
  }

  private prune(): void {
    const cutoff = this.now() - this.keepMs
    for (const id of [...this.order]) {
      const job = this.jobs.get(id)
      if (!job) continue
      const settled = job.state === "done" || job.state === "failed"
      if (!settled || (job.finishedAt ?? 0) >= cutoff) continue
      this.jobs.delete(id)
      this.order.splice(this.order.indexOf(id), 1)
    }
  }

  private snapshot(job: AskJob): AskJob {
    return { ...job, result: job.result ? { ...job.result } : undefined }
  }

  private notify(id: string): void {
    for (const waiter of this.waiters.get(id) ?? []) waiter()
  }
}
