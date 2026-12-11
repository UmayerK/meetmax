// Real transcripts, read-only, from Meetmax's own store (%APPDATA%\Meetmax\meetings.json).
// The .txt files in Documents\Meetmax are the same sessions written as text (same start minute),
// so they add no distinct transcript; `transcriptFiles()` lists them so the report can say so.
const fs = require("node:fs")
const path = require("node:path")
const os = require("node:os")

const MEETINGS = path.join(process.env.APPDATA, "Meetmax", "meetings.json")
/** Gaps longer than this are silence (or the call was paused), not speech. */
const SPEECH_GAP_CAP_MS = 20_000
const MIN_HALF_SPEECH_MIN = 3

function lib() {
  return require(process.env.MM_RESEARCH_LIB)
}

function loadMeetings() {
  return JSON.parse(fs.readFileSync(MEETINGS, "utf8"))
    .filter((m) => m.status === "completed" && m.localOnly !== true && (m.fullTranscriptText || "").trim())
    .sort((a, b) => a.startTime - b.startTime)
}

function speechMs(segments) {
  let total = 0
  for (let i = 1; i < segments.length; i++) total += Math.min(segments[i].timestamp - segments[i - 1].timestamp, SPEECH_GAP_CAP_MS)
  return total
}

function asMeeting(base, segments, suffix) {
  const { formatTranscript } = lib()
  const start = segments[0].timestamp
  const end = segments[segments.length - 1].timestamp
  return {
    ...base,
    id: `${base.id}${suffix}`,
    startTime: start,
    duration: Math.max(60_000, end - start),
    transcript: segments,
    fullTranscriptText: formatTranscript(segments)
  }
}

/**
 * The notes test set. Each distinct meeting is one item; when there are fewer than five, the
 * longest is split into two halves of equal speech time if both halves have >= 3 min of speech.
 * Labels are neutral (M1, M2...) so nothing identifying reaches the committed results.
 */
function notesItems() {
  const meetings = loadMeetings()
  const labelled = meetings.map((m, i) => ({ label: `M${i + 1}`, meeting: m }))
  const items = []
  const notes = []
  let split = null
  if (labelled.length < 5) {
    const longest = [...labelled].sort((a, b) => speechMs(b.meeting.transcript) - speechMs(a.meeting.transcript))[0]
    const segs = longest.meeting.transcript
    const total = speechMs(segs)
    let cut = 1
    while (cut < segs.length && speechMs(segs.slice(0, cut + 1)) < total / 2) cut++
    const first = segs.slice(0, cut)
    const second = segs.slice(cut)
    const a = speechMs(first) / 60_000
    const b = speechMs(second) / 60_000
    if (a >= MIN_HALF_SPEECH_MIN && b >= MIN_HALF_SPEECH_MIN) {
      split = { label: longest.label, cutIndex: cut, firstHalfSpeechMin: +a.toFixed(2), secondHalfSpeechMin: +b.toFixed(2) }
      notes.push(`${longest.label} split into two halves at segment ${cut}: ${a.toFixed(1)} and ${b.toFixed(1)} min of speech`)
    }
  }
  for (const { label, meeting } of labelled) {
    const stats = describe(meeting)
    if (split && split.label === label) {
      const segs = meeting.transcript
      items.push({ id: `${label}-H1`, meeting: asMeeting(meeting, segs.slice(0, split.cutIndex), "-h1"), stats: describe(asMeeting(meeting, segs.slice(0, split.cutIndex), "-h1")), primary: true })
      items.push({ id: `${label}-H2`, meeting: asMeeting(meeting, segs.slice(split.cutIndex), "-h2"), stats: describe(asMeeting(meeting, segs.slice(split.cutIndex), "-h2")), primary: true })
      // The whole meeting overlaps both halves, so it is reported separately, never counted with them.
      items.push({ id: `${label}-FULL`, meeting, stats, primary: false })
    } else {
      items.push({ id: label, meeting, stats, primary: true })
    }
  }
  return { items, split, notes, distinctMeetings: labelled.length }
}

function describe(meeting) {
  const segs = meeting.transcript || []
  const words = (s) => s.text.split(/\s+/).filter(Boolean).length
  return {
    segments: segs.length,
    speechMin: +(speechMs(segs) / 60_000).toFixed(2),
    wallMin: +(meeting.duration / 60_000).toFixed(1),
    words: segs.reduce((n, s) => n + words(s), 0),
    youWords: segs.filter((s) => s.channel === "you").reduce((n, s) => n + words(s), 0),
    chars: (meeting.fullTranscriptText || "").length
  }
}

function transcriptFiles() {
  const candidates = [path.join(os.homedir(), "Documents", "Meetmax"), path.join(os.homedir(), "OneDrive", "Documents", "Meetmax")]
  const out = []
  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".txt")) out.push({ dir, name: f, bytes: fs.statSync(path.join(dir, f)).size })
  }
  return out
}

module.exports = { loadMeetings, notesItems, speechMs, transcriptFiles, describe }
