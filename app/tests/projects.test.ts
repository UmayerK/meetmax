import { describe, expect, it } from "vitest"
import {
  applyDigest,
  asksFromLedger,
  BRIEF_MAX,
  buildProjectContext,
  buildDigestPrompt,
  CAPS,
  CONTEXT_BUDGET,
  emptyProject,
  fallbackBrief,
  formatProjectForAgent,
  normalizeProject,
  parseDigest,
  prune,
  relevantAsks,
  relevantTopics,
  similarity,
  type MeetingDigest,
  type Project
} from "../shared/projects"

let n = 0
const nextId = (prefix: string): string => `${prefix}_${++n}`

function digest(over: Partial<MeetingDigest> = {}): MeetingDigest {
  return {
    meetingId: "m1",
    at: Date.UTC(2026, 0, 5, 10, 0, 0),
    title: "Weekly sync",
    summary: "Reviewed the billing work and agreed to ship Tuesday.",
    asks: [],
    progress: [],
    decisions: [],
    topics: [],
    ...over
  }
}

function project(): Project {
  return emptyProject("p1", "Billing")
}

describe("applyDigest", () => {
  it("creates asks and records the meeting once", () => {
    const { project: p, changes } = applyDigest(project(), digest({ asks: [{ text: "Push the billing fix", due: "Friday" }], topics: ["billing", "invoices"] }), nextId)
    expect(p.asks).toHaveLength(1)
    expect(p.asks[0]).toMatchObject({ text: "Push the billing fix", status: "open", due: "Friday" })
    expect(p.stats.meetings).toBe(1)
    expect(p.topics.map((t) => t.label)).toEqual(["billing", "invoices"])
    expect(changes.some((c) => c.kind === "ask-new")).toBe(true)
  })

  it("recognises a repeat ask instead of duplicating it", () => {
    let p = applyDigest(project(), digest({ asks: [{ text: "Push the billing fix" }] }), nextId).project
    p = applyDigest(p, digest({ meetingId: "m2", at: digest().at + 86_400_000, asks: [{ text: "Push the billing fix please" }] }), nextId).project
    expect(p.asks).toHaveLength(1)
    expect(p.asks[0].meetingIds).toEqual(["m1", "m2"])
  })

  it("keeps genuinely different asks apart", () => {
    let p = applyDigest(project(), digest({ asks: [{ text: "Push the billing fix" }] }), nextId).project
    p = applyDigest(p, digest({ meetingId: "m2", asks: [{ text: "Write the pricing document" }] }), nextId).project
    expect(p.asks).toHaveLength(2)
  })

  it("closes an ask when progress reports it done", () => {
    let p = applyDigest(project(), digest({ asks: [{ text: "Push the billing fix" }] }), nextId).project
    p = applyDigest(p, digest({ meetingId: "m2", progress: ["Pushed the billing fix this morning"] }), nextId).project
    expect(p.asks[0].status).toBe("done")
    expect(p.asks[0].closedAt).toBeTypeOf("number")
    expect(p.progress).toHaveLength(1)
    expect(p.progress[0].askId).toBe(p.asks[0].id)
  })

  it("reopens an ask that comes back after being closed", () => {
    let p = applyDigest(project(), digest({ asks: [{ text: "Push the billing fix" }] }), nextId).project
    p = applyDigest(p, digest({ meetingId: "m2", progress: ["Pushed the billing fix"] }), nextId).project
    p = applyDigest(p, digest({ meetingId: "m3", asks: [{ text: "Push the billing fix" }] }), nextId).project
    expect(p.asks).toHaveLength(1)
    expect(p.asks[0].status).toBe("open")
  })

  it("is idempotent for the same meeting", () => {
    const d = digest({ asks: [{ text: "Push the billing fix" }], decisions: ["Ship Tuesday"], progress: ["Drafted the pricing page"], topics: ["billing"] })
    let p = applyDigest(project(), d, nextId).project
    const first = JSON.stringify(p.asks)
    p = applyDigest(p, d, nextId).project
    expect(JSON.stringify(p.asks)).toBe(first)
    expect(p.decisions).toHaveLength(1)
    expect(p.progress).toHaveLength(1)
    expect(p.meetings).toHaveLength(1)
    expect(p.topics[0].weight).toBe(1)
  })

  it("dedupes decisions and counts topic weight across meetings", () => {
    let p = applyDigest(project(), digest({ decisions: ["Ship Tuesday"], topics: ["billing"] }), nextId).project
    p = applyDigest(p, digest({ meetingId: "m2", decisions: ["Ship Tuesday"], topics: ["Billing"] }), nextId).project
    expect(p.decisions).toHaveLength(1)
    expect(p.topics).toHaveLength(1)
    expect(p.topics[0].weight).toBe(2)
    expect(p.topics[0].meetingIds).toEqual(["m1", "m2"])
  })

  it("ignores blank text", () => {
    const { project: p } = applyDigest(project(), digest({ asks: [{ text: "   " }], progress: [""], decisions: ["  "], topics: [" "] }), nextId)
    expect(p.asks).toHaveLength(0)
    expect(p.progress).toHaveLength(0)
    expect(p.decisions).toHaveLength(0)
    expect(p.topics).toHaveLength(0)
  })
})

describe("similarity", () => {
  it("scores rewording high and unrelated text low", () => {
    expect(similarity("Push the billing fix", "push billing fix please")).toBeGreaterThan(0.9)
    expect(similarity("Push the billing fix", "Write the pricing document")).toBeLessThan(0.2)
  })
})

describe("scaling", () => {
  it("keeps one project small and cheap after 500 meetings", () => {
    let p = project()
    for (let i = 0; i < 500; i += 1) {
      p = applyDigest(
        p,
        digest({
          meetingId: `m${i}`,
          at: digest().at + i * 86_400_000,
          title: `Sync ${i}`,
          asks: [{ text: `Task number ${i}` }, { text: "Push the billing fix" }],
          progress: [`Finished task number ${Math.max(0, i - 1)}`],
          decisions: [`Decision ${i}`],
          topics: ["billing", `area ${i % 20}`]
        }),
        nextId
      ).project
    }
    // Hard caps hold regardless of history length.
    expect(p.asks.length).toBeLessThanOrEqual(CAPS.asks)
    expect(p.decisions.length).toBeLessThanOrEqual(CAPS.decisions)
    expect(p.progress.length).toBeLessThanOrEqual(CAPS.progress)
    expect(p.topics.length).toBeLessThanOrEqual(CAPS.topics)
    expect(p.meetings.length).toBeLessThanOrEqual(CAPS.meetings)
    // And the file stays readable rather than growing without bound.
    const bytes = new TextEncoder().encode(JSON.stringify(p)).length
    expect(bytes).toBeLessThan(400_000)
    // The context handed to a model is fixed-size no matter how much history exists.
    const context = buildProjectContext(p, { focus: "what about the billing fix?" })
    expect(context.length).toBeLessThanOrEqual(CONTEXT_BUDGET + 200)
  })

  it("surfaces the ask that matches the conversation, not just the newest", () => {
    let p = applyDigest(project(), digest({ asks: [{ text: "Push the billing fix" }] }), nextId).project
    for (let i = 0; i < 30; i += 1) {
      p = applyDigest(p, digest({ meetingId: `x${i}`, at: digest().at + i * 1000, asks: [{ text: `Unrelated chore ${i}` }] }), nextId).project
    }
    const picked = relevantAsks(p, "did you push the billing fix yet?", 5)
    expect(picked[0].text).toBe("Push the billing fix")
  })

  it("picks topics by overlap", () => {
    const p = applyDigest(project(), digest({ topics: ["billing", "invoices", "hiring"] }), nextId).project
    const topics = relevantTopics(p, "the invoices are wrong again", 2)
    expect(topics[0].label).toBe("invoices")
  })
})

describe("buildProjectContext", () => {
  it("is empty for a project with nothing in it", () => {
    expect(buildProjectContext(emptyProject("p", "Fresh"))).toBe("")
  })

  it("honours a tight budget by dropping later sections", () => {
    const p = applyDigest(
      project(),
      digest({
        asks: Array.from({ length: 20 }, (_, i) => ({ text: `Long standing task number ${i} about the billing pipeline` })),
        decisions: ["Ship Tuesday"],
        progress: ["Drafted the pricing page"],
        topics: ["billing"]
      }),
      nextId
    ).project
    const tiny = buildProjectContext(p, { budget: 400 })
    expect(tiny.length).toBeLessThan(600)
    expect(tiny).toContain("PROJECT: Billing")
  })

  it("never repeats the whole archive into the prompt", () => {
    let p = project()
    for (let i = 0; i < 100; i += 1) {
      p = applyDigest(p, digest({ meetingId: `m${i}`, at: digest().at + i * 1000, title: `Sync ${i}`, summary: `S".repeat(200)` }), nextId).project
    }
    expect(buildProjectContext(p).length).toBeLessThanOrEqual(CONTEXT_BUDGET + 200)
  })
})

describe("fallbackBrief and agent view", () => {
  it("writes a brief inside the limit", () => {
    let p = project()
    for (let i = 0; i < 40; i += 1) {
      p = applyDigest(p, digest({ meetingId: `m${i}`, at: digest().at + i * 1000, asks: [{ text: `Task ${i}` }] }), nextId).project
    }
    const brief = fallbackBrief(p)
    expect(brief.length).toBeLessThanOrEqual(BRIEF_MAX)
    expect(brief).toContain("Billing")
    expect(brief).toContain("Open:")
  })

  it("lists what an agent needs", () => {
    const p = applyDigest(project(), digest({ asks: [{ text: "Push the billing fix", due: "Friday" }], decisions: ["Ship Tuesday"], topics: ["billing"] }), nextId).project
    const text = formatProjectForAgent(p)
    expect(text).toContain("Project: Billing")
    expect(text).toContain("Push the billing fix (due Friday)")
    expect(text).toContain("Ship Tuesday")
    expect(text).toContain("billing")
  })
})

describe("parseDigest", () => {
  it("reads JSON behind fences and prose", () => {
    const text = 'Sure.\n```json\n{"title":"Sync","summary":"Talked.","asks":[{"text":"Push it","due":"Mon"}],"progress":["Done A"],"decisions":["Ship"],"topics":["billing"]}\n```'
    const d = parseDigest(text, "m9", 123, "fallback title")
    expect(d).not.toBeNull()
    expect(d?.meetingId).toBe("m9")
    expect(d?.asks[0].text).toBe("Push it")
    expect(d?.progress).toEqual(["Done A"])
    expect(d?.topics).toEqual(["billing"])
  })

  it("returns null for junk and tolerates missing fields", () => {
    expect(parseDigest("no json here", "m", 1, "t")).toBeNull()
    const d = parseDigest('{"summary":"only a summary"}', "m", 1, "t")
    expect(d?.asks).toEqual([])
    expect(d?.summary).toBe("only a summary")
  })
})

describe("buildDigestPrompt", () => {
  it("carries the open asks so repeats are recognised", () => {
    const prompt = buildDigestPrompt("00:01 hello", "Billing", ["Push the billing fix"], 'Sync "weekly"')
    expect(prompt).toContain("Push the billing fix")
    expect(prompt).toContain("Billing")
    expect(prompt).toContain("\"asks\"")
    expect(prompt).not.toContain('Sync "weekly"')
  })
})

describe("normalizeProject", () => {
  it("survives junk on disk", () => {
    expect(normalizeProject(null)).toBeNull()
    expect(normalizeProject({ name: "no id" })).toBeNull()
    const p = normalizeProject({ id: "p", name: "P", asks: [{ text: "x" }, null, { nope: 1 }], topics: [{ label: "t" }], stats: null })
    expect(p?.asks).toHaveLength(1)
    expect(p?.asks[0].status).toBe("open")
    expect(p?.topics[0].weight).toBe(1)
    expect(p?.stats.meetings).toBe(0)
  })
})

describe("prune", () => {
  it("keeps the newest open asks and drops the oldest closed ones", () => {
    const p = project()
    for (let i = 0; i < CAPS.asks + 50; i += 1) {
      p.asks.push({
        id: `a${i}`,
        text: `task ${i}`,
        status: i % 2 === 0 ? "open" : "done",
        firstAt: i,
        lastAt: i,
        firstMeetingId: "m",
        meetingIds: ["m"],
        closedAt: i
      })
    }
    prune(p)
    expect(p.asks.length).toBeLessThanOrEqual(CAPS.asks)
    expect(p.asks.filter((a) => a.status === "open").length).toBeGreaterThan(0)
    expect(p.asks[p.asks.length - 1].lastAt).toBeGreaterThan(0)
  })
})

describe("asksFromLedger", () => {
  it("carries the old ledger across", () => {
    const entry = {
      id: "req_1",
      text: "Push the billing fix",
      status: "open",
      due: "Friday",
      quote: "push it",
      timestamp: "01:20",
      firstAt: 1000,
      lastAt: 2000,
      firstMeetingId: "m1",
      meetingIds: ["m1", "m2"],
      history: [{ at: 1000, note: "new" }, { at: 2000, note: "asked again" }]
    }
    const view = { open: [entry], done: [], dropped: [], meetings: [] } as unknown as Parameters<typeof asksFromLedger>[0]
    const asks = asksFromLedger(view, nextId)
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({ text: "Push the billing fix", status: "open", due: "Friday", lastAt: 2000 })
  })
})
