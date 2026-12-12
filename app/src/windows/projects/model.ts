import type { ProjectAsk, ProjectCall, ProjectTimeline } from "@shared/projects"

/** What the timeline channel hands over: a call also carries its transcript lines. */
export interface TranscriptLine {
  who: string
  text: string
}
export type TimelineCall = ProjectCall & { transcript?: TranscriptLine[] }
export type TimelineProject = Omit<ProjectTimeline, "calls"> & { calls: TimelineCall[] }

export const NO_PROJECT_ID = "none"
/** Horizontal room one dot gets: wide enough for a "Sep 14" label under it. */
export const DOT_GAP = 58
export const LANE_PAD = 26

/** x position of dot `i` in a lane, dots evenly spaced (stays readable from 1 to 60 calls). */
export function dotX(i: number): number {
  return LANE_PAD + i * DOT_GAP
}

export function laneWidth(count: number): number {
  return LANE_PAD * 2 + Math.max(0, count - 1) * DOT_GAP
}

export function hasOpenAsk(call: Pick<ProjectCall, "asks">): boolean {
  return call.asks.some((a: ProjectAsk) => a.status === "open")
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "Sep 14" label for a dot, plus the month heading when this dot starts a new month. */
export function tickLabels(calls: Pick<ProjectCall, "startTime">[]): { day: string; month: string | null }[] {
  let last = ""
  return calls.map((c) => {
    const d = new Date(c.startTime)
    const key = `${d.getFullYear()}-${d.getMonth()}`
    const month = key !== last ? `${MONTHS[d.getMonth()]} ${d.getFullYear()}` : null
    last = key
    return { day: `${MONTHS[d.getMonth()]} ${d.getDate()}`, month }
  })
}

export function callLabel(project: string, call: Pick<ProjectCall, "title" | "startTime">): string {
  const d = new Date(call.startTime)
  return `${project}: ${call.title || "Untitled call"}, ${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`
}
