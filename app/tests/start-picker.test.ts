import { describe, expect, it } from "vitest"
import { buildPicker, choiceFor, moveSelection } from "../shared/startPicker"
import type { ProjectSummary } from "../shared/projects"
import { INVOKE_CHANNELS, EVENT_CHANNELS } from "../shared/ipc"

const p = (id: string, name: string, lastMeetingAt = 0, openAsks = 0): ProjectSummary => ({ id, name, repos: [], openAsks, meetings: 0, lastMeetingAt, updatedAt: 0 })

describe("start picker", () => {
  it("orders projects by latest call, then No project, then New project", () => {
    const m = buildPicker([p("a", "Alpha", 10), p("b", "Beta", 30), p("c", "Aardvark", 0), p("d", "Delta", 0)], null)
    expect(m.rows.map((r) => r.key)).toEqual(["p:b", "p:a", "p:c", "p:d", "none", "new"])
  })

  it("preselects the last-used project", () => {
    expect(buildPicker([p("a", "Alpha", 10), p("b", "Beta", 30)], "a").selected).toBe("p:a")
  })

  it("preselects No project when that was the last choice, or the active project is gone", () => {
    expect(buildPicker([p("a", "Alpha")], null).selected).toBe("none")
    expect(buildPicker([p("a", "Alpha")], "missing").selected).toBe("none")
  })

  it("with no projects it offers to create one", () => {
    const m = buildPicker([], null)
    expect(m.rows.map((r) => r.key)).toEqual(["none", "new"])
    expect(m.selected).toBe("new")
  })

  it("arrow keys wrap", () => {
    const { rows } = buildPicker([p("a", "Alpha")], "a")
    expect(moveSelection(rows, "p:a", 1)).toBe("none")
    expect(moveSelection(rows, "p:a", -1)).toBe("new")
    expect(moveSelection(rows, "new", 1)).toBe("p:a")
  })

  it("Enter maps the row to a choice; a new project needs a name", () => {
    const { rows } = buildPicker([p("a", "Alpha")], "a")
    expect(choiceFor(rows[0], "")).toEqual({ project: "a" })
    expect(choiceFor(rows[1], "")).toEqual({ none: true })
    expect(choiceFor(rows[2], "   ")).toBeNull()
    expect(choiceFor(rows[2], "  Acme  ")).toEqual({ create: "Acme" })
  })

  it("the new channels are whitelisted for the renderer", () => {
    for (const c of ["projects:clear-active", "session:pick", "session:pick-pending", "meetings:audio", "meetings:reveal-audio"]) expect(INVOKE_CHANNELS).toContain(c)
    expect(EVENT_CHANNELS).toContain("session:pick-open")
  })
})
