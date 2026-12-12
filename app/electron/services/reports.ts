import { getLanguage, type LanguageCode, type Meeting, type MeetingSummary } from "../../shared/types"
import type { Llm } from "./llm"
import type { MeetingStore } from "./meetings"
import type { SettingsStore } from "./settings"

interface Deps {
  llm: Llm
  meetings: MeetingStore
  settings: SettingsStore
  /** Called once a report lands (or fails), so the requests ledger can fold the meeting in. */
  onGenerated?: (meeting: Meeting) => void
}

const SECTIONS = {
  title: "TITLE",
  overview: "OVERVIEW",
  keyPoints: "KEY POINTS",
  decisions: "DECISIONS",
  actionItems: "ACTION ITEMS",
  nextSteps: "NEXT STEPS",
  followUpQuestions: "FOLLOW-UP QUESTIONS",
  topics: "TOPICS"
} as const

/** Turns a finished meeting transcript into a structured summary. */
export class ReportGenerator {
  constructor(private readonly deps: Deps) {}

  /**
   * Meetings stuck on "processing" from a previous run (crash, quit mid-report)
   * would never finish on their own. Retry them once at startup.
   */
  async resumeUnfinished(): Promise<void> {
    const stuck = this.deps.meetings.list().filter((m) => m.status === "processing" && !m.localOnly)
    if (stuck.length === 0) return
    console.log(`[reports] resuming ${stuck.length} unfinished report(s)`)
    for (const meeting of stuck) {
      try {
        await this.generate(meeting.id)
      } catch (err) {
        console.error("[reports] resume failed:", err)
      }
    }
  }

  async generate(meetingId: string): Promise<Meeting | null> {
    const meeting = this.deps.meetings.get(meetingId)
    if (!meeting) return null
    // Kept on this computer: the transcript never goes to the AI for a report.
    if (meeting.localOnly) return meeting
    if (!meeting.fullTranscriptText.trim()) {
      this.deps.meetings.save({ ...meeting, status: "failed" })
      return this.deps.meetings.get(meetingId)
    }
    this.deps.meetings.save({ ...meeting, status: "processing", summary: undefined })
    const language = this.deps.settings.get().outputLanguage
    try {
      const { text } = await this.deps.llm.chat([
        { role: "system", content: `You are an expert meeting analyst. ${getLanguage(language).instruction}` },
        { role: "user", content: buildReportPrompt(meeting) }
      ], undefined, "report")
      const summary = parseReport(text, language)
      this.deps.meetings.save({
        ...meeting,
        title: summary.title || meeting.title,
        status: "completed",
        summary
      })
    } catch (err) {
      console.error("[reports] generation failed:", err)
      this.deps.meetings.save({ ...meeting, status: "failed" })
    }
    const saved = this.deps.meetings.get(meetingId)
    if (saved) this.deps.onGenerated?.(saved)
    return saved
  }
}

export function buildReportPrompt(meeting: Meeting): string {
  const minutes = Math.max(1, Math.round(meeting.duration / 60000))
  // Measured against the previous prompt on real meetings (docs/plans/notes-quality.md): saying who
  // "You"/"Them" are, forbidding invention and padding, and asking for an owner and a deadline on
  // every action item is what moved the scores. The headers are unchanged, so parseReport still reads it.
  return `Write the notes for this meeting (${minutes} min, ${new Date(meeting.startTime).toLocaleString()}). The transcript is automatic speech-to-text, so some words are misheard. "You:" lines are the user, from their microphone; "Them:" lines are everyone else on the call.

TRANSCRIPT:
"""
${meeting.fullTranscriptText}
"""

Rules:
- Use only what the transcript says. Never invent people, tasks, owners, dates, numbers or decisions. If something is unclear, leave it out.
- When a misheard word is clearly a known product, tool or technical term, write it with its usual spelling.
- Keep it proportionate: a short meeting gets short notes. An empty section is better than a padded one, and nothing is repeated across sections.
- Action items: one bullet per commitment or request, written as "Owner: task (deadline)". Owner is You, Them, or a name said in the transcript. Give the deadline only if one was said.
- Decisions: only what the participants actually agreed or settled, not ideas or wishes.
- Next steps: only steps that were said and are not already action items.
- Follow-up questions: questions left open in the meeting, not new questions of your own.

Reply using exactly these section headers, copied character for character, each on its own line, in this order. Use "- " bullets inside list sections. Leave a section empty if nothing applies.

**${SECTIONS.title}:**
(one line, a descriptive title)

**${SECTIONS.overview}:**
(1-3 sentences)

**${SECTIONS.keyPoints}:**
**${SECTIONS.decisions}:**
**${SECTIONS.actionItems}:**
**${SECTIONS.nextSteps}:**
**${SECTIONS.followUpQuestions}:**
**${SECTIONS.topics}:**`
}

/** Models write the hyphen in "FOLLOW-UP" as any of these; gpt-oss-120b uses U+2011. */
const HYPHENS = "\\-\\u2010-\\u2015"

/**
 * Parse the sectioned reply. Tolerates missing sections and stray markdown.
 * A header only counts at the start of a line, followed by a colon, bold markers or the line end,
 * so prose such as "no decisions were recorded" is never read as the Decisions header. A header on
 * the last line, with nothing after it, still ends the section before it.
 */
export function parseReport(text: string, language: LanguageCode): MeetingSummary {
  const section = (name: string): string => {
    const label = escapeRegex(name).replace(/-/g, `[${HYPHENS}]`)
    const header = `(?:^|\\n)[ \\t]*\\*{0,2}${label}(?:\\*{0,2}:\\*{0,2}|\\*{2}(?!\\w)|(?=[ \\t]*(?:\\n|$)))[ \\t]*\\n?`
    // The next header ends the section. On the last line it needs its colon or bold markers, so a
    // final plain bullet-less line ("roadmap") is still content, not a header.
    const anyHeader = `\\*{0,2}[A-Z][A-Z ${HYPHENS}]{2,}`
    const next = `(?=\\n\\s*${anyHeader}:?\\*{0,2}:?[ \\t]*\\n|\\n\\s*${anyHeader}(?:\\*{0,2}:|\\*{2})\\*{0,2}[ \\t]*$|$)`
    const pattern = new RegExp(`${header}([\\s\\S]*?)${next}`, "i")
    return text.match(pattern)?.[1]?.trim() ?? ""
  }
  const bullets = (body: string): string[] =>
    body
      .split("\n")
      .map((l) =>
        l
          .replace(/^[\s•\-*\d.)]+/, "")
          // "- **You:** send the deck" and "*None.*": the bold and italic markers are layout, not content.
          .replace(/\*\*/g, "")
          .replace(/[*_]+$/, "")
          .trim()
      )
      .filter((l) => l.length > 0 && !/^\(.*\)$/.test(l))
      .slice(0, 12)
  // "None beyond the listed action items." / "N/A": a placeholder for an empty section, not content.
  const PLACEHOLDER = /^(none|n\/a|nothing|no (further|other|additional|open)\b)/i
  const list = (body: string): string[] => {
    const items = bullets(body)
    return items.length === 1 && PLACEHOLDER.test(items[0]) ? [] : items
  }

  const overviewRaw = section(SECTIONS.overview)
  return {
    title: section(SECTIONS.title).split("\n")[0].replace(/^["']|["']$/g, "").trim(),
    overview: overviewRaw.replace(/^\(.*\)$/, "").trim(),
    keyPoints: list(section(SECTIONS.keyPoints)),
    decisions: list(section(SECTIONS.decisions)),
    actionItems: list(section(SECTIONS.actionItems)),
    nextSteps: list(section(SECTIONS.nextSteps)),
    followUpQuestions: list(section(SECTIONS.followUpQuestions)),
    topics: list(section(SECTIONS.topics)),
    generatedAt: Date.now(),
    language
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
