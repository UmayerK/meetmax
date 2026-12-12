import type { ProjectSummary } from "./projects"

/** One line of the start-of-meeting picker. */
export type PickerRow =
  | { kind: "project"; key: string; id: string; name: string; openAsks: number }
  | { kind: "none"; key: "none" }
  | { kind: "new"; key: "new" }

export interface PickerModel {
  rows: PickerRow[]
  /** Key of the row selected when the card opens. */
  selected: string
}

/**
 * Projects newest-call first (never-used ones by name), then "No project", then "+ New project".
 * Preselected: the last-used project (the active one); "No project" when the last choice was none, and
 * "+ New project" (typing a name) when there are no projects at all.
 */
export function buildPicker(projects: ProjectSummary[], activeId: string | null): PickerModel {
  const sorted = [...projects].sort((a, b) => b.lastMeetingAt - a.lastMeetingAt || a.name.localeCompare(b.name))
  const rows: PickerRow[] = [
    ...sorted.map((p): PickerRow => ({ kind: "project", key: `p:${p.id}`, id: p.id, name: p.name, openAsks: p.openAsks })),
    { kind: "none", key: "none" },
    { kind: "new", key: "new" }
  ]
  const active = activeId ? sorted.find((p) => p.id === activeId) : undefined
  const selected = active ? `p:${active.id}` : sorted.length === 0 ? "new" : "none"
  return { rows, selected }
}

/** Arrow-key movement, wrapping. */
export function moveSelection(rows: PickerRow[], selected: string, delta: 1 | -1): string {
  const i = Math.max(0, rows.findIndex((r) => r.key === selected))
  return rows[(i + delta + rows.length) % rows.length].key
}

export type PickerChoice = { project: string } | { none: true } | { create: string }

/** What Enter does on the selected row; null while "+ New project" has no name yet. */
export function choiceFor(row: PickerRow, newName: string): PickerChoice | null {
  if (row.kind === "project") return { project: row.id }
  if (row.kind === "none") return { none: true }
  const name = newName.trim().slice(0, 60)
  return name ? { create: name } : null
}
