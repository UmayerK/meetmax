import type { Meeting } from "../../shared/types"
import { segmentLabel } from "../../shared/types"
import { projectColor, type MeetingDigest, type Project, type ProjectCall, type ProjectTimeline } from "../../shared/projects"

/** Id and colour of the bucket for meetings that belong to no project. */
export const NO_PROJECT_ID = "none"
export const NO_PROJECT_COLOR = "#8b93a1"

export interface TranscriptLine {
  who: string
  text: string
}

/** A call plus its transcript lines, so the sheet can show them without another channel. */
export type TimelineCall = ProjectCall & { transcript: TranscriptLine[] }
export type TimelineProject = Omit<ProjectTimeline, "calls"> & { calls: TimelineCall[] }

function lines(meeting: Meeting): TranscriptLine[] {
  return (meeting.transcript ?? [])
    .filter((s) => s.text && s.text.trim())
    .map((s) => ({ who: segmentLabel(s), text: s.text.trim() }))
}

/**
 * One line per project, one dot per call, oldest first. A call belongs to the project it was filed
 * under (meeting.projectId), else the project whose memory lists it, else the "No project" bucket.
 */
export function buildTimeline(projects: Project[], meetings: Meeting[], digests: MeetingDigest[]): TimelineProject[] {
  const ids = new Set(projects.map((p) => p.id))
  const digestById = new Map(digests.map((d) => [d.meetingId, d]))
  const refOwner = new Map<string, string>()
  for (const p of projects) for (const m of p.meetings) if (!refOwner.has(m.meetingId)) refOwner.set(m.meetingId, p.id)
  const byProject = new Map<string, TimelineCall[]>()
  const seen = new Set<string>()

  for (const meeting of meetings) {
    if (seen.has(meeting.id)) continue
    seen.add(meeting.id)
    const owner = meeting.projectId && ids.has(meeting.projectId) ? meeting.projectId : (refOwner.get(meeting.id) ?? NO_PROJECT_ID)
    const project = projects.find((p) => p.id === owner)
    const ref = project?.meetings.find((m) => m.meetingId === meeting.id)
    const digest = digestById.get(meeting.id)
    const decisions = digest
      ? digest.decisions
      : (project?.decisions ?? []).filter((d) => d.meetingId === meeting.id).map((d) => d.text)
    const call: TimelineCall = {
      meetingId: meeting.id,
      title: meeting.title || digest?.title || ref?.title || "",
      startTime: meeting.startTime,
      duration: meeting.duration,
      summary: digest?.summary || ref?.summary || "",
      hasAudio: Boolean(meeting.audioFile),
      asks: (project?.asks ?? []).filter((a) => a.meetingIds.includes(meeting.id)),
      decisions,
      transcript: lines(meeting)
    }
    // A meeting nobody filed and that never said anything is noise, not a call.
    if (owner === NO_PROJECT_ID && call.transcript.length === 0) continue
    const list = byProject.get(owner) ?? []
    list.push(call)
    byProject.set(owner, list)
  }

  const out: TimelineProject[] = projects.map((p) => ({
    id: p.id,
    name: p.name,
    color: projectColor(p.id),
    openAsks: p.asks.filter((a) => a.status === "open").length,
    calls: (byProject.get(p.id) ?? []).sort((a, b) => a.startTime - b.startTime)
  }))
  const loose = byProject.get(NO_PROJECT_ID)
  if (loose && loose.length > 0) {
    out.push({ id: NO_PROJECT_ID, name: "No project", color: NO_PROJECT_COLOR, openAsks: 0, calls: loose.sort((a, b) => a.startTime - b.startTime) })
  }
  return out
}
