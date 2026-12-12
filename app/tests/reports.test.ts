import { describe, expect, it } from "vitest"
import { buildReportPrompt, parseReport } from "../electron/services/reports"
import type { Meeting } from "../shared/types"

const sample = `**TITLE:**
Q3 roadmap sync

**OVERVIEW:**
The team aligned on the Q3 roadmap and agreed to ship the billing revamp first.
Marketing needs two weeks of notice.

**KEY POINTS:**
- Billing revamp is the top priority
- Mobile app slips to Q4
* Hiring freeze continues

**DECISIONS:**
- Ship billing before the mobile beta

**ACTION ITEMS:**
1. Anna drafts the billing spec by Friday
2. Ben books the marketing sync

**NEXT STEPS:**

**FOLLOW-UP QUESTIONS:**
- Who owns the migration runbook?

**TOPICS:**
- billing
- roadmap`

describe("parseReport", () => {
  it("extracts every section and normalizes bullets", () => {
    const s = parseReport(sample, "en")
    expect(s.title).toBe("Q3 roadmap sync")
    expect(s.overview).toContain("aligned on the Q3 roadmap")
    expect(s.overview).toContain("two weeks of notice")
    expect(s.keyPoints).toEqual(["Billing revamp is the top priority", "Mobile app slips to Q4", "Hiring freeze continues"])
    expect(s.decisions).toEqual(["Ship billing before the mobile beta"])
    expect(s.actionItems).toEqual(["Anna drafts the billing spec by Friday", "Ben books the marketing sync"])
    expect(s.nextSteps).toEqual([])
    expect(s.followUpQuestions).toEqual(["Who owns the migration runbook?"])
    expect(s.topics).toEqual(["billing", "roadmap"])
    expect(s.language).toBe("en")
  })

  it("tolerates headers without markdown bold", () => {
    const s = parseReport("TITLE:\nPlain title\nOVERVIEW:\nShort.\nKEY POINTS:\n- one", "ru")
    expect(s.title).toBe("Plain title")
    expect(s.overview).toBe("Short.")
    expect(s.keyPoints).toEqual(["one"])
  })

  it("returns empty fields for garbage", () => {
    const s = parseReport("no structure at all", "en")
    expect(s.title).toBe("")
    expect(s.keyPoints).toEqual([])
  })

  it("reads a header written with a non-ASCII hyphen", () => {
    // gpt-oss-120b writes FOLLOW-UP with U+2011; the questions used to land in Next steps.
    const s = parseReport("**NEXT STEPS:**\n- Wait for the update\n\n**FOLLOW\u2011UP QUESTIONS:**\n- Which build?\n\n**TOPICS:**\n- games", "en")
    expect(s.nextSteps).toEqual(["Wait for the update"])
    expect(s.followUpQuestions).toEqual(["Which build?"])
  })

  it("does not take a section name inside prose for its header", () => {
    const s = parseReport("**OVERVIEW:**\nA casual call. No formal decisions were recorded.\n\n**KEY POINTS:**\n- one\n\n**DECISIONS:**\n\n**ACTION ITEMS:**\n- You: send the video", "en")
    expect(s.overview).toBe("A casual call. No formal decisions were recorded.")
    expect(s.decisions).toEqual([])
    expect(s.actionItems).toEqual(["You: send the video"])
  })

  it("ends an empty section at a last header with nothing after it", () => {
    const s = parseReport("**DECISIONS:**\n\n**FOLLOW-UP QUESTIONS:**\n\n**TOPICS:**", "en")
    expect(s.decisions).toEqual([])
    expect(s.followUpQuestions).toEqual([])
    expect(s.topics).toEqual([])
  })

  it("keeps a last plain line as content, not a header", () => {
    const s = parseReport("**TOPICS:**\nbilling\nroadmap", "en")
    expect(s.topics).toEqual(["billing", "roadmap"])
  })

  it("drops bold and italic markers inside bullets", () => {
    const s = parseReport("**ACTION ITEMS:**\n- **You:** send the deck (Friday)\n\n**DECISIONS:**\n*None.*", "en")
    expect(s.actionItems).toEqual(["You: send the deck (Friday)"])
    expect(s.decisions).toEqual([])
  })

  it("a lone placeholder bullet means the section is empty; a real item starting with 'no' stays", () => {
    const s = parseReport(
      "**NEXT STEPS:**\n- None beyond the listed action items.\n\n**FOLLOW-UP QUESTIONS:**\n- N/A\n\n**KEY POINTS:**\n- No further budget this quarter\n- Launch moves to Saturday",
      "en"
    )
    expect(s.nextSteps).toEqual([])
    expect(s.followUpQuestions).toEqual([])
    expect(s.keyPoints).toEqual(["No further budget this quarter", "Launch moves to Saturday"])
  })
})

describe("buildReportPrompt", () => {
  it("includes the transcript and every header", () => {
    const meeting: Meeting = {
      id: "m1",
      title: "t",
      startTime: 0,
      endTime: 120000,
      duration: 120000,
      transcript: [],
      fullTranscriptText: "hello world",
      language: "en",
      status: "processing",
      createdAt: 0,
      updatedAt: 0
    }
    const prompt = buildReportPrompt(meeting)
    expect(prompt).toContain("hello world")
    for (const h of ["TITLE", "OVERVIEW", "KEY POINTS", "DECISIONS", "ACTION ITEMS", "NEXT STEPS", "FOLLOW-UP QUESTIONS", "TOPICS"]) {
      expect(prompt).toContain(`**${h}:**`)
    }
  })

  it("says who You and Them are and forbids invented items", () => {
    const meeting: Meeting = {
      id: "m2",
      title: "t",
      startTime: 0,
      endTime: 60000,
      duration: 60000,
      transcript: [],
      fullTranscriptText: "You: I'll send it Friday.",
      language: "en",
      status: "processing",
      createdAt: 0,
      updatedAt: 0
    }
    const prompt = buildReportPrompt(meeting)
    expect(prompt).toContain('"You:" lines are the user')
    expect(prompt).toContain("Never invent people, tasks, owners, dates, numbers or decisions")
    expect(prompt).toContain('"Owner: task (deadline)"')
  })
})
