import { describe, expect, it } from "vitest"
import {
  applyDigest,
  buildDigestPrompt,
  buildFoldPrompt,
  buildProjectContext,
  CAPS,
  emptyProject,
  fallbackBrief,
  findReversed,
  formatProjectForAgent,
  liveDecisions,
  MEMORY_LIMITS,
  normalizeProject,
  parseDigest,
  projectMemory,
  type MeetingDigest,
  type Project
} from "../shared/projects"

/**
 * A decision a later meeting overturns must stop being presented as current: the old one is kept as
 * history (status superseded, who replaced it, when), and only live decisions reach an answer or the
 * state line. Two ways in: the model names the decision it reverses, or the deterministic fallback
 * sees the same subject negated or changed.
 */

let n = 0
const nextId = (prefix: string): string => `${prefix}_${++n}`
const DAY = 86_400_000
const T0 = Date.UTC(2026, 0, 5, 10, 0, 0)

function digest(over: Partial<MeetingDigest> = {}): MeetingDigest {
  return { meetingId: "m1", at: T0, title: "Weekly sync", summary: "Talked.", asks: [], progress: [], decisions: [], topics: [], ...over }
}

function withShipTuesday(): Project {
  return applyDigest(emptyProject("p1", "Billing"), digest({ decisions: ["We ship Tuesday"] }), nextId).project
}

describe("decision reversal — duplicates on the same subject", () => {
  it("a reversal retires every live decision it overturns, not only the closest", () => {
    const p = emptyProject("p2", "Release")
    // Two meetings recorded the same decision in different words before dedupe could merge them.
    p.decisions.push(
      { id: "dec_a", text: "We ship the release on Tuesday", at: T0, meetingId: "m1", status: "live" },
      { id: "dec_b", text: "The release ships Tuesday", at: T0 + DAY, meetingId: "m2", status: "live" }
    )
    const { project, changes } = applyDigest(p, digest({ meetingId: "m3", at: T0 + 2 * DAY, decisions: ["We are not shipping the release on Tuesday"] }), nextId)
    const reversed = changes.filter((c) => c.kind === "decision-reversed").map((c) => c.reversedId).sort()
    expect(reversed).toEqual(["dec_a", "dec_b"])
    expect(liveDecisions(project).map((d) => d.text)).toEqual(["We are not shipping the release on Tuesday"])
  })
})

describe("decision reversal — deterministic fallback", () => {
  it("a negation of the same subject supersedes the earlier decision and keeps it as history", () => {
    const before = withShipTuesday()
    const oldId = before.decisions[0].id
    expect(before.decisions[0].status).toBe("live")

    const { project: p, changes } = applyDigest(before, digest({ meetingId: "m2", at: T0 + DAY, decisions: ["We're NOT shipping Tuesday"] }), nextId)
    expect(p.decisions).toHaveLength(2)
    const old = p.decisions.find((d) => d.id === oldId)!
    const now = p.decisions.find((d) => d.id !== oldId)!
    expect(old).toMatchObject({ status: "superseded", supersededBy: now.id, supersededAt: T0 + DAY, supersededMeetingId: "m2", text: "We ship Tuesday" })
    expect(now).toMatchObject({ status: "live", text: "We're NOT shipping Tuesday", meetingId: "m2" })
    expect(changes).toContainEqual(expect.objectContaining({ kind: "decision-reversed", id: now.id, reversedId: oldId, reversedText: "We ship Tuesday" }))
    expect(liveDecisions(p).map((d) => d.text)).toEqual(["We're NOT shipping Tuesday"])
  })

  it("a change marker with the same subject supersedes too (Thursday instead)", () => {
    const p = applyDigest(withShipTuesday(), digest({ meetingId: "m2", at: T0 + DAY, decisions: ["Ship Thursday instead"] }), nextId).project
    expect(liveDecisions(p).map((d) => d.text)).toEqual(["Ship Thursday instead"])
    expect(p.decisions.find((d) => d.text === "We ship Tuesday")?.status).toBe("superseded")
  })

  it("a negation is never mistaken for a repeat of the decision it negates", () => {
    // "Not ship Tuesday" and "Ship Tuesday" share every significant word; the old dedupe dropped it.
    const p = applyDigest(withShipTuesday(), digest({ meetingId: "m2", at: T0 + DAY, decisions: ["Do not ship Tuesday"] }), nextId).project
    expect(p.decisions).toHaveLength(2)
    expect(liveDecisions(p).map((d) => d.text)).toEqual(["Do not ship Tuesday"])
  })

  it("leaves unrelated decisions and true repeats alone", () => {
    let p = withShipTuesday()
    p = applyDigest(p, digest({ meetingId: "m2", at: T0 + DAY, decisions: ["Hire a designer for the pricing page", "We ship Tuesday"] }), nextId).project
    expect(p.decisions).toHaveLength(2)
    expect(p.decisions.every((d) => d.status === "live")).toBe(true)
    // A different subject that happens to be negated does not overturn anything.
    p = applyDigest(p, digest({ meetingId: "m3", at: T0 + 2 * DAY, decisions: ["No new hires for the mobile team"] }), nextId).project
    expect(liveDecisions(p)).toHaveLength(3)
  })

  it("can be reversed back, and every step stays on record", () => {
    let p = withShipTuesday()
    p = applyDigest(p, digest({ meetingId: "m2", at: T0 + DAY, decisions: ["We're not shipping Tuesday"] }), nextId).project
    p = applyDigest(p, digest({ meetingId: "m3", at: T0 + 2 * DAY, decisions: ["We ship Tuesday after all"] }), nextId).project
    expect(p.decisions).toHaveLength(3)
    expect(liveDecisions(p).map((d) => d.text)).toEqual(["We ship Tuesday after all"])
    expect(p.decisions.filter((d) => d.status === "superseded").map((d) => d.text).sort()).toEqual(["We ship Tuesday", "We're not shipping Tuesday"])
  })

  it("is idempotent: re-folding either meeting after the reversal changes nothing", () => {
    let p = withShipTuesday()
    const m2 = digest({ meetingId: "m2", at: T0 + DAY, decisions: ["We're not shipping Tuesday"] })
    p = applyDigest(p, m2, nextId).project
    const snapshot = JSON.stringify(p.decisions)
    p = applyDigest(p, m2, nextId).project
    p = applyDigest(p, digest({ decisions: ["We ship Tuesday"] }), nextId).project
    expect(JSON.stringify(p.decisions)).toBe(snapshot)
  })

  it("never lets an older meeting overturn a newer decision", () => {
    const later = applyDigest(emptyProject("p1", "Billing"), digest({ meetingId: "m2", at: T0 + DAY, decisions: ["We ship Tuesday"] }), nextId).project
    expect(findReversed(later, "We're not shipping Tuesday", T0)).toBeNull()
    expect(findReversed(later, "We're not shipping Tuesday", T0 + 2 * DAY)?.text).toBe("We ship Tuesday")
  })
})

describe("decision reversal — the model says which decision it reverses", () => {
  it("by id, even when the wording shares nothing with the old decision", () => {
    const before = withShipTuesday()
    const oldId = before.decisions[0].id
    const p = applyDigest(
      before,
      digest({ meetingId: "m2", at: T0 + DAY, decisions: ["Hold the release until the security audit"], reversals: [{ text: "Hold the release until the security audit", reverses: oldId }] }),
      nextId
    ).project
    expect(p.decisions.find((d) => d.id === oldId)?.status).toBe("superseded")
    expect(liveDecisions(p).map((d) => d.text)).toEqual(["Hold the release until the security audit"])
  })

  it("by wording, when the model quotes the old decision instead of its id", () => {
    const p = applyDigest(
      withShipTuesday(),
      digest({ meetingId: "m2", at: T0 + DAY, decisions: ["Release waits for the audit"], reversals: [{ text: "Release waits for the audit", reverses: "ship tuesday" }] }),
      nextId
    ).project
    expect(liveDecisions(p).map((d) => d.text)).toEqual(["Release waits for the audit"])
  })

  it("ignores an id that does not exist or is already superseded", () => {
    const p = applyDigest(
      withShipTuesday(),
      digest({ meetingId: "m2", at: T0 + DAY, decisions: ["Hire a designer"], reversals: [{ text: "Hire a designer", reverses: "dec_nope" }] }),
      nextId
    ).project
    expect(liveDecisions(p)).toHaveLength(2)
  })

  it("parseDigest reads { text, reverses } next to plain strings", () => {
    const d = parseDigest(
      '{"summary":"x","decisions":["Hire a designer",{"text":"Not shipping Tuesday","reverses":"dec_7"},{"text":"Keep Stripe","reverses":null},{"reverses":"dec_1"}]}',
      "m2",
      1,
      "t"
    )
    expect(d?.decisions).toEqual(["Hire a designer", "Not shipping Tuesday", "Keep Stripe"])
    expect(d?.reversals).toEqual([{ text: "Not shipping Tuesday", reverses: "dec_7" }])
    expect(parseDigest('{"decisions":["A"]}', "m", 1, "t")?.reversals).toBeUndefined()
  })

  it("the digest prompt lists the decisions in force with their ids and asks for reverses", () => {
    const prompt = buildDigestPrompt("00:01 hi", "Billing", [], "Sync", [{ id: "dec_42", text: "We ship Tuesday" }])
    expect(prompt).toContain("DECISIONS IN FORCE IN THIS PROJECT")
    expect(prompt).toContain("- [dec_42] We ship Tuesday")
    expect(prompt).toContain('"reverses"')
    // Callers that predate decisions still work.
    expect(buildDigestPrompt("x", "Billing", [], "Sync")).toContain("(none yet)")
  })

  it("the fold prompt tells the model what is no longer true", () => {
    const prompt = buildFoldPrompt("Billing", "Billing ships Tuesday.", digest(), [{ old: "We ship Tuesday", now: "Not shipping Tuesday" }], ["Not shipping Tuesday"])
    expect(prompt).toContain("NO LONGER TRUE")
    expect(prompt).toContain('"We ship Tuesday" → now: "Not shipping Tuesday"')
    expect(prompt).toContain("Decisions in force: Not shipping Tuesday")
  })

  it("the fold prompt carries the current ask list, so an ask ticked off is not reported outstanding", () => {
    const prompt = buildFoldPrompt("Billing", "Outstanding: fix the tab.", digest(), [], [], { open: ["Review the copy (due Tuesday)"], finished: ["Fix the tab"] })
    expect(prompt).toContain("OPEN ASKS NOW (the only outstanding ones): Review the copy (due Tuesday)")
    expect(prompt).toContain("FINISHED SINCE (never list these as outstanding): Fix the tab")
  })
})

describe("only live decisions reach answers and the state line", () => {
  const reversed = (): Project => applyDigest(withShipTuesday(), digest({ meetingId: "m2", at: T0 + DAY, decisions: ["We're not shipping Tuesday"] }), nextId).project

  it("answer context", () => {
    const context = buildProjectContext(reversed())
    expect(context).toContain("We're not shipping Tuesday")
    expect(context).not.toMatch(/\] We ship Tuesday/)
  })

  it("deterministic brief", () => {
    const brief = fallbackBrief(reversed())
    expect(brief).toContain("Decided: We're not shipping Tuesday.")
    expect(brief).not.toContain("We ship Tuesday")
  })

  it("the agent view flags the overturned one", () => {
    const text = formatProjectForAgent(reversed())
    expect(text).toContain("Decisions in force:")
    expect(text).toMatch(/Overturned decisions \(no longer true\):\n- 2026-01-05 We ship Tuesday — superseded 2026-01-06 by "We're not shipping Tuesday"/)
  })

  it("survives a save and load, and old files read every decision as live", () => {
    const p = normalizeProject(JSON.parse(JSON.stringify(reversed())))!
    expect(p.decisions.find((d) => d.text === "We ship Tuesday")).toMatchObject({ status: "superseded", supersededAt: T0 + DAY, supersededMeetingId: "m2" })
    const legacy = normalizeProject({ id: "p", name: "Old", decisions: [{ id: "dec_1", text: "Ship it", at: 1, meetingId: "m" }] })!
    expect(legacy.decisions[0].status).toBe("live")
  })

  it("prune keeps decisions in force over history", () => {
    let p = emptyProject("p1", "Billing")
    for (let i = 0; i < CAPS.decisions; i += 1) {
      p.decisions.push({ id: `old_${i}`, text: `Old ${i}`, at: T0 + i, meetingId: "m", status: "superseded", supersededAt: T0 + i })
    }
    p = applyDigest(p, digest({ meetingId: "mx", at: T0 - DAY, decisions: ["Ancient but still in force"] }), nextId).project
    expect(p.decisions.length).toBe(CAPS.decisions)
    expect(liveDecisions(p).map((d) => d.text)).toEqual(["Ancient but still in force"])
  })
})

describe("projectMemory", () => {
  it("is bounded, flags superseded decisions and carries no transcript", () => {
    let p = emptyProject("p1", "Billing")
    for (let i = 0; i < 60; i += 1) {
      p = applyDigest(p, digest({ meetingId: `m${i}`, at: T0 + i * DAY, title: `Sync ${i}`, asks: [{ text: `Review contract${i}` }], decisions: [`Decision ${i} about topic${i}`], topics: [`topic${i}`] }), nextId).project
    }
    p = applyDigest(p, digest({ meetingId: "mz", at: T0 + 70 * DAY, decisions: ["Decision 59 about topic59 is not happening"] }), nextId).project
    const m = projectMemory(p, { active: true, hideMeeting: (id) => id === "m59" })
    expect(m.active).toBe(true)
    expect(m.asks.filter((a) => a.status === "open")).toHaveLength(MEMORY_LIMITS.openAsks)
    expect(m.totals.openAsks).toBe(60)
    expect(m.decisions.filter((d) => d.status === "live")).toHaveLength(MEMORY_LIMITS.decisions)
    const gone = m.decisions.find((d) => d.status === "superseded")!
    expect(gone).toMatchObject({ text: "Decision 59 about topic59", supersededByText: "Decision 59 about topic59 is not happening" })
    expect(gone.supersededAt).toBe(new Date(T0 + 70 * DAY).toISOString())
    expect(m.topics).toHaveLength(MEMORY_LIMITS.topics)
    expect(m.meetings).toHaveLength(MEMORY_LIMITS.meetings)
    expect(m.meetings.map((x) => x.meetingId)).not.toContain("m59")
    expect(Object.keys(m.meetings[0]).sort()).toEqual(["at", "meetingId", "title"])
    expect(JSON.stringify(m).length).toBeLessThan(20_000)
    expect(projectMemory(p, { meetings: 500 }).meetings).toHaveLength(MEMORY_LIMITS.maxMeetings)
  })
})
