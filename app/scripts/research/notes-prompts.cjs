// Prompts for the notes comparison: the candidate NEW report prompt and the blind judge prompt.
// The OLD prompt is the app's own buildReportPrompt, imported from the bundle, never copied.
const fs = require("node:fs")
const path = require("node:path")

const SECTIONS = ["TITLE", "OVERVIEW", "KEY POINTS", "DECISIONS", "ACTION ITEMS", "NEXT STEPS", "FOLLOW-UP QUESTIONS", "TOPICS"]

/**
 * Candidate replacement for buildReportPrompt. Same headers in the same order, same "- " bullets,
 * so parseReport reads it unchanged. Changes, each aimed at a weakness seen in real output:
 * - says who "You"/"Them" are, so owners can be named;
 * - forbids invention and padding explicitly, and asks for short notes on short meetings;
 * - asks for owner and deadline on each action item;
 * - narrows Decisions / Next steps / Follow-up questions to what was actually said;
 * - asks for the headers copied exactly (real gpt-oss replies used a non-ASCII hyphen in
 *   "FOLLOW-UP", which the parser does not match).
 */
function buildReportPromptV2(meeting) {
  const minutes = Math.max(1, Math.round(meeting.duration / 60000))
  return `Write the notes for this meeting (${minutes} min, ${new Date(meeting.startTime).toLocaleString()}). The transcript is automatic speech-to-text, so some words are misheard. "You:" lines are the user, from their microphone; "Them:" lines are everyone else on the call.

TRANSCRIPT:
"""
${meeting.fullTranscriptText}
"""

Rules:
- Use only what the transcript says. Never invent people, tasks, owners, dates, numbers or decisions. If something is unclear, leave it out.
- Keep it proportionate: a short meeting gets short notes. An empty section is better than a padded one, and nothing is repeated across sections.
- Action items: one bullet per commitment or request, written as "Owner: task (deadline)". Owner is You, Them, or a name said in the transcript. Give the deadline only if one was said.
- Decisions: only what the participants actually agreed or settled, not ideas or wishes.
- Next steps: only steps that were said and are not already action items.
- Follow-up questions: questions left open in the meeting, not new questions of your own.

Reply using exactly these section headers, copied character for character, each on its own line, in this order. Use "- " bullets inside list sections. Leave a section empty if nothing applies.

**TITLE:**
(one line, a descriptive title)

**OVERVIEW:**
(1-3 sentences)

**KEY POINTS:**
**DECISIONS:**
**ACTION ITEMS:**
**NEXT STEPS:**
**FOLLOW-UP QUESTIONS:**
**TOPICS:**`
}

/** The notes as the app shows them, rebuilt from parseReport's fields. */
function renderSummary(s) {
  const list = (xs) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "(empty)")
  return [
    `Title: ${s.title || "(empty)"}`,
    `Overview: ${s.overview || "(empty)"}`,
    `Key points:\n${list(s.keyPoints)}`,
    `Decisions:\n${list(s.decisions)}`,
    `Action items:\n${list(s.actionItems)}`,
    `Next steps:\n${list(s.nextSteps)}`,
    `Follow-up questions:\n${list(s.followUpQuestions)}`,
    `Topics:\n${list(s.topics)}`
  ].join("\n\n")
}

/** The criteria section of docs/plans/notes-rubric.md, verbatim, so the judge uses the committed rubric. */
function rubricCriteria() {
  const file = path.resolve(__dirname, "../../../docs/plans/notes-rubric.md")
  const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n")
  const start = text.indexOf("## Criteria")
  const end = text.indexOf("## Combining scores")
  if (start < 0 || end < 0) throw new Error("rubric sections not found")
  return text.slice(start, end).trim()
}

function judgePrompt(transcript, first, second) {
  return `You are judging two sets of meeting notes written from the same transcript. You do not know how either was produced. Score each against the rubric, then pick the better one.

${rubricCriteria()}

Weighted total = (C1 + C2 + C3 + C4 + C6 + 3*C5) / 8. Pick "tie" when the weighted totals differ by less than 0.25.
The transcript is automatic speech-to-text: "You:" is the user's microphone, "Them:" is the other side.

TRANSCRIPT:
"""
${transcript}
"""

NOTES A:
"""
${first}
"""

NOTES B:
"""
${second}
"""

Reply with JSON only, no prose and no code fence:
{"A":{"c1":n,"c2":n,"c3":n,"c4":n,"c5":n,"c6":n},"B":{"c1":n,"c2":n,"c3":n,"c4":n,"c5":n,"c6":n},"winner":"A"|"B"|"tie","reason":"at most 60 words; describe problems abstractly and do not quote the transcript"}`
}

module.exports = { SECTIONS, buildReportPromptV2, renderSummary, judgePrompt, rubricCriteria }
