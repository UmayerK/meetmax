import { describe, expect, it } from "vitest"
import { AskJobs } from "../electron/services/jobs"
import type { AskResult } from "../electron/services/agents"

const answer = (text: string) => async (): Promise<AskResult> => ({ text })

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

describe("AskJobs", () => {
  it("returns at once and starts the question without waiting", async () => {
    const jobs = new AskJobs()
    let release: (value: AskResult) => void = () => {}
    const job = jobs.submit("a1", () => new Promise<AskResult>((resolve) => { release = resolve }))
    expect(job.id).toBeTruthy()
    expect(jobs.get(job.id)?.state).toBe("running")
    release({ text: "done" })
    await tick(10)
    expect(jobs.get(job.id)).toMatchObject({ state: "done", result: { text: "done" } })
  })

  it("runs one question per agent at a time, in order", async () => {
    const jobs = new AskJobs()
    const started: string[] = []
    const gate = () => {
      let release: () => void = () => {}
      const promise = new Promise<AskResult>((resolve) => { release = () => resolve({ text: "x" }) })
      return { promise, release, started: started.push("x") }
    }
    const run = (label: string) => () => {
      started.push(label)
      return new Promise<AskResult>((resolve) => setTimeout(() => resolve({ text: label }), 20))
    }
    const first = jobs.submit("a1", run("first"))
    const second = jobs.submit("a1", run("second"))
    await tick(5)
    expect(jobs.get(first.id)?.state).toBe("running")
    expect(jobs.get(second.id)?.state).toBe("queued")
    await tick(60)
    expect(started).toEqual(["first", "second"])
    expect(jobs.get(second.id)).toMatchObject({ state: "done", result: { text: "second" } })
    void gate
  })

  it("lets two different agents run at once, no more", async () => {
    const jobs = new AskJobs({ maxRunning: 2 })
    const runs: string[] = []
    const slow = (label: string) => () => {
      runs.push(label)
      return new Promise<AskResult>((resolve) => setTimeout(() => resolve({ text: label }), 30))
    }
    jobs.submit("a1", slow("a1"))
    jobs.submit("a2", slow("a2"))
    jobs.submit("a3", slow("a3"))
    await tick(5)
    expect(runs).toEqual(["a1", "a2"])
    await tick(80)
    expect(runs).toEqual(["a1", "a2", "a3"])
  })

  it("wait resolves the finished job, and gives up after the deadline", async () => {
    const jobs = new AskJobs()
    const job = jobs.submit("a1", () => new Promise<AskResult>((resolve) => setTimeout(() => resolve({ text: "late" }), 30)))
    const early = await jobs.wait(job.id, 0)
    expect(early.state).toBe("running")
    const late = await jobs.wait(job.id, 2000)
    expect(late).toMatchObject({ state: "done", result: { text: "late" } })
  })

  it("a thrown error becomes a failed job with the message, not a rejected promise", async () => {
    const jobs = new AskJobs()
    const job = jobs.submit("a1", async () => {
      throw new Error("claude: command not found")
    })
    await tick(10)
    expect(jobs.get(job.id)).toMatchObject({ state: "failed", error: "claude: command not found" })
    expect((await jobs.wait(job.id, 100)).state).toBe("failed")
  })

  it("rejects a wait on an unknown job", async () => {
    await expect(new AskJobs().wait("nope", 10)).rejects.toThrow("Unknown job")
  })

  it("lists only work that is queued or running", async () => {
    const jobs = new AskJobs()
    const job = jobs.submit("a1", answer("ok"))
    await tick(10)
    expect(jobs.list()).toEqual([])
    expect(jobs.get(job.id)?.state).toBe("done")
  })

  it("forgets a finished job after the keep time", async () => {
    let now = 1_000
    const jobs = new AskJobs({ keepMs: 100, now: () => now })
    const job = jobs.submit("a1", answer("ok"))
    await tick(10)
    now += 50
    expect(jobs.get(job.id)?.state).toBe("done")
    now += 100
    expect(jobs.get(job.id)).toBeNull()
  })

  it("dispose fails queued work and releases waiters", async () => {
    const jobs = new AskJobs()
    const blocker = jobs.submit("a1", () => new Promise<AskResult>(() => {}))
    const queued = jobs.submit("a1", answer("never"))
    expect(jobs.get(queued.id)?.state).toBe("queued")
    const waiting = jobs.wait(queued.id, 5000)
    jobs.dispose()
    expect(await waiting).toMatchObject({ state: "failed" })
    expect(jobs.get(blocker.id)?.state).toBe("running")
    expect(() => jobs.submit("a1", answer("x"))).toThrow("The bridge is stopping")
  })
})

describe("AskJobs streaming", () => {
  it("publishes the answer so far while the question is still running", async () => {
    const jobs = new AskJobs()
    let report: (text: string) => void = () => {}
    let finish: (value: AskResult) => void = () => {}
    const job = jobs.submit("a1", (onPartial) => {
      report = onPartial
      return new Promise<AskResult>((resolve) => { finish = resolve })
    })
    report("Hel")
    expect(jobs.get(job.id)).toMatchObject({ state: "running", partial: "Hel" })
    report("Hello there")
    expect(jobs.get(job.id)?.partial).toBe("Hello there")
    finish({ text: "Hello there" })
    await tick(10)
    expect(jobs.get(job.id)).toMatchObject({ state: "done", result: { text: "Hello there" } })
  })

  it("keeps only the newest characters, so a long answer cannot grow the job record", async () => {
    const jobs = new AskJobs()
    let report: (text: string) => void = () => {}
    const job = jobs.submit("a1", (onPartial) => {
      report = onPartial
      return new Promise<AskResult>(() => {})
    })
    report("x".repeat(5000))
    expect(jobs.get(job.id)?.partial?.length).toBe(2000)
  })

  it("never lets a late stream overwrite a finished job", async () => {
    const jobs = new AskJobs()
    let report: (text: string) => void = () => {}
    const job = jobs.submit("a1", async (onPartial) => {
      report = onPartial
      return { text: "done" }
    })
    await tick(10)
    report("late")
    expect(jobs.get(job.id)?.state).toBe("done")
    expect(jobs.get(job.id)?.partial).toBeUndefined()
  })
})
