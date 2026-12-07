const day = (at) => (at ? new Date(at).toISOString().slice(0, 10) : "unknown")

const itemLine = (i) => {
  const parts = [`[${i.id}] ${i.text}`]
  if (i.due) parts.push(`due: ${i.due}`)
  parts.push(i.meetingIds.length > 1 ? `asked in ${i.meetingIds.length} meetings, first ${day(i.firstAt)}` : `asked ${day(i.firstAt)}`)
  if (i.quote) parts.push(`"${i.quote}"`)
  return `- ${parts.join(" — ")}`
}

export function formatRequests(view, status = "open") {
  const lines = []
  const sections = [
    ["open", view.open ?? [], `Open requests (${(view.open ?? []).length})`],
    ["done", view.done ?? [], `Finished (${(view.done ?? []).length})`],
    ["dropped", view.dropped ?? [], `Dropped (${(view.dropped ?? []).length})`]
  ]
  for (const [key, items, title] of sections) {
    if (status !== "all" && key !== status) continue
    lines.push(title)
    if (items.length === 0) lines.push("(none)")
    for (const i of items) lines.push(itemLine(i))
    lines.push("")
  }
  if (status !== "done" && status !== "dropped" && (view.meetings ?? []).length > 0) {
    lines.push("By meeting (newest first):")
    for (const m of view.meetings.slice(0, 8)) {
      lines.push(`- ${day(m.at)} — ${m.title || "(untitled)"}`)
      for (const i of m.items) lines.push(`    ${i.firstMeetingId === m.meetingId ? "new" : "asked again"}: ${i.text}${i.due ? ` (due: ${i.due})` : ""}`)
      for (const i of m.resolved) lines.push(`    finished: ${i.text}`)
    }
  }
  return lines.join("\n").trim()
}

export const requestsList = {
  name: "meetmax_requests",
  title: "What the boss and counterparts asked for",
  description:
    "Returns the running tally of what the other person in the user's meetings (their boss, client or counterpart) asked them to do. Each request carries an id, its deadline as said, when it was first asked, how many meetings it has come up in, and a per-meeting trail of what was new, asked again or finished. Use it to see the user's real task list before asking what to work on, and to compare this week with last week. Mark work finished with meetmax_request_status.",
  inputSchema: {
    type: "object",
    properties: {
      status: {
        type: "string",
        enum: ["open", "done", "dropped", "all"],
        description: "Which requests to list. \"open\" (default) is the work still owed; \"all\" includes finished and dropped ones."
      }
    },
    additionalProperties: false
  },
  async handler(args = {}, ctx) {
    const status = args.status ?? "open"
    if (!["open", "done", "dropped", "all"].includes(status)) throw new Error('status must be "open", "done", "dropped" or "all".')
    let res
    try {
      res = await ctx.bridge.get("/requests")
    } catch (err) {
      if (err && (err.status === 503 || err.statusCode === 503)) return { text: "Request tracking is not available in this build of Meetmax." }
      throw err
    }
    const view = res?.view ?? {}
    if (!view.open && !view.done && !view.dropped) return { text: "The requests list is empty. It fills up after meetings once request tracking is on in Meetmax's settings." }
    return { text: formatRequests(view, status), view }
  }
}

export const requestsStatus = {
  name: "meetmax_request_status",
  title: "Update a request from the list",
  description:
    "Changes one request in Meetmax's list: \"done\" when the user finished it, \"open\" to put it back, \"dropped\" when it turned out not to be a real request. Get ids from meetmax_requests. Use it as you complete the work a meeting assigned, so the tally stays honest.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "The request id, e.g. req_ab12cd34ef56." },
      status: { type: "string", enum: ["done", "open", "dropped"], description: "The new status." }
    },
    required: ["id", "status"],
    additionalProperties: false
  },
  async handler(args = {}, ctx) {
    const id = String(args.id ?? "").trim()
    const status = args.status
    if (!id) throw new Error("id is required.")
    if (!["done", "open", "dropped"].includes(status)) throw new Error('status must be "done", "open" or "dropped".')
    let res
    try {
      res = await ctx.bridge.post(`/requests/${encodeURIComponent(id)}/status`, { status })
    } catch (err) {
      if (err && (err.status === 404 || err.statusCode === 404)) throw new Error(`No request with id ${id}. Call meetmax_requests to list ids.`)
      if (err && (err.status === 503 || err.statusCode === 503)) return { text: "Request tracking is not available in this build of Meetmax." }
      throw err
    }
    const target = [...(res?.view?.open ?? []), ...(res?.view?.done ?? []), ...(res?.view?.dropped ?? [])].find((i) => i.id === id)
    return { text: `Updated ${id}: ${target ? `"${target.text}" is now ${target.status}` : status}.`, view: res?.view }
  }
}
