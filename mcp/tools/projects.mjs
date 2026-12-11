const day = (at) => (at ? String(at).slice(0, 10) : "never")

const statusOf = (err) => err?.status ?? err?.statusCode

function unavailable(err) {
  return statusOf(err) === 503 ? { text: "Projects are not available in this build of Meetmax." } : null
}

export function formatProjects(body) {
  const items = body?.projects ?? []
  if (items.length === 0) return "No projects yet. Create one in Meetmax's Projects tab; meetings filed under it build its memory."
  const lines = [`Projects (${items.length}):`]
  for (const p of items) {
    const repos = p.repos?.length ? `, ${p.repos.length} repo${p.repos.length === 1 ? "" : "s"}` : ""
    lines.push(
      `- [${p.id}] ${p.name}${p.active ? " (active)" : ""} — ${p.openAsks} open ask${p.openAsks === 1 ? "" : "s"}, ${p.meetings} meeting${p.meetings === 1 ? "" : "s"}, last ${day(p.lastMeetingAt ? new Date(p.lastMeetingAt).toISOString() : null)}${repos}`
    )
  }
  return lines.join("\n")
}

export function formatMemory(m) {
  const lines = []
  lines.push(`Project: ${m.name} [${m.id}]${m.active ? " (active)" : ""} — ${m.stats.meetings} meetings, last ${day(m.stats.lastMeetingAt)}`)
  if (m.state) lines.push("", "State of play:", m.state)

  const open = m.asks.filter((a) => a.status === "open")
  const closed = m.asks.filter((a) => a.status !== "open")
  lines.push("", `Open asks (${m.totals.openAsks}${m.totals.openAsks > open.length ? `, ${open.length} shown` : ""}):`)
  if (open.length === 0) lines.push("(none)")
  for (const a of open) lines.push(`- [${a.id}] ${a.text}${a.due ? ` (due ${a.due})` : ""} — asked ${a.timesAsked}x, first ${day(a.firstAt)}`)
  if (closed.length > 0) {
    lines.push("", "Recently closed asks:")
    for (const a of closed) lines.push(`- [${a.id}] ${a.text} — ${a.status}`)
  }

  const live = m.decisions.filter((d) => d.status !== "superseded")
  const gone = m.decisions.filter((d) => d.status === "superseded")
  lines.push("", `Decisions in force (${m.totals.decisions}):`)
  if (live.length === 0) lines.push("(none)")
  for (const d of live) lines.push(`- [${d.id}] ${day(d.at)} ${d.text}`)
  if (gone.length > 0) {
    lines.push("", "Overturned decisions (NO LONGER TRUE, history only):")
    for (const d of gone) {
      const by = d.supersededByText ? ` by "${d.supersededByText}"` : d.supersededBy ? ` by ${d.supersededBy}` : ""
      lines.push(`- [${d.id}] ${day(d.at)} ${d.text} — superseded ${day(d.supersededAt)}${by}`)
    }
  }

  if (m.topics.length > 0) lines.push("", `Topics: ${m.topics.map((t) => `${t.label} (${t.weight}x)`).join(", ")}`)
  if (m.repos.length > 0) {
    lines.push("", "Repositories:")
    for (const r of m.repos) {
      const detail = [r.branch ? `branch ${r.branch}` : "", r.lastCommit ? `last commit ${r.lastCommit}` : ""].filter(Boolean).join(", ")
      lines.push(`- ${r.path}${detail ? ` — ${detail}` : ""}`)
    }
  }
  lines.push("", `Recent meetings (${m.meetings.length} of ${m.totals.meetings}):`)
  if (m.meetings.length === 0) lines.push("(none)")
  for (const mt of m.meetings) lines.push(`- ${day(mt.at)} ${mt.title || "(untitled)"}`)
  return lines.join("\n")
}

export const projectsList = {
  name: "meetmax_projects_list",
  title: "Meetmax projects",
  description:
    "Lists the user's Meetmax projects — one long-lived memory per thread of work (a client, a product, a job) — with id, name, which one is active, open asks, meeting count, last meeting and attached repositories. Use it to pick the project to pass to meetmax_project_memory.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler(_args = {}, ctx) {
    let res
    try {
      res = await ctx.bridge.get("/projects")
    } catch (err) {
      const soft = unavailable(err)
      if (soft) return soft
      throw err
    }
    return { text: formatProjects(res), projects: res?.projects ?? [], activeId: res?.activeId ?? null }
  }
}

export const projectMemoryTool = {
  name: "meetmax_project_memory",
  title: "What a project remembers",
  description:
    "Returns one project's memory from Meetmax: the rolling state-of-play line, the asks the other side made (open first, with deadlines and how often they came up), the decisions in force, decisions that were later overturned (flagged, history only — do not act on them), recurring topics, attached repositories and the last meetings by title and date. Defaults to the active project. Built from what the project stored after each meeting; meetings kept on this computer only add nothing, and no transcript is included.",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string", description: "Project name or id (from meetmax_projects_list). Omit for the active project." },
      meetings: { type: "integer", minimum: 1, maximum: 30, description: "How many recent meetings to list (default 10)." }
    },
    additionalProperties: false
  },
  async handler(args = {}, ctx) {
    const project = args.project === undefined || args.project === null ? "" : String(args.project).trim()
    if (project.length > 120) throw new Error("project must be a name or id of at most 120 characters.")
    const meetings = args.meetings
    if (meetings !== undefined && (!Number.isInteger(meetings) || meetings < 1 || meetings > 30)) {
      throw new Error("meetings must be a whole number from 1 to 30.")
    }
    let res
    try {
      res = await ctx.bridge.get("/projects/memory", { query: { project, meetings } })
    } catch (err) {
      const soft = unavailable(err)
      if (soft) return soft
      if (statusOf(err) === 404) {
        if (project) throw new Error(`No project matches "${project}". Call meetmax_projects_list to see names and ids.`)
        return { text: "No projects yet. Create one in Meetmax's Projects tab; meetings filed under it build its memory." }
      }
      throw err
    }
    const memory = res?.memory
    if (!memory || typeof memory !== "object") throw new Error("Meetmax returned no project memory.")
    return { text: formatMemory(memory), memory }
  }
}
