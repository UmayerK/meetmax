const TRANSCRIPT_MAX = 6000
const ANSWERS_MAX = 5
const SNIPPET_WIDTH = 180
const NO_MEETING = "No meeting is running in Meetmax right now."
const NO_SAVED = "Meetmax has no saved meetings yet."

const isMissing = (err) => err && (err.status === 404 || err.statusCode === 404)

export function formatElapsed(startedAt, endedAt, now) {
  const start = Date.parse(startedAt)
  if (Number.isNaN(start)) return null
  const end = endedAt ? Date.parse(endedAt) : now
  const minutes = Math.max(0, Math.round(((Number.isNaN(end) ? now : end) - start) / 60000))
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function formatSnapshot(snap, now = Date.now()) {
  const lines = [`Meeting: ${snap.title || "(untitled)"} — status: ${snap.status}`]
  if (snap.startedAt) {
    const elapsed = formatElapsed(snap.startedAt, snap.endedAt, now)
    const ended = snap.endedAt ? `, ended ${snap.endedAt}` : ""
    lines.push(`Started: ${snap.startedAt}${elapsed ? ` (elapsed ${elapsed})` : ""}${ended}`)
  }
  if (snap.instructions?.trim()) lines.push("", "Instructions:", snap.instructions.trim())
  if (snap.notes?.trim()) lines.push("", "Background notes:", snap.notes.trim())

  const transcript = snap.transcript ?? ""
  lines.push("")
  if (!transcript.trim()) {
    lines.push("Transcript: (empty so far)")
  } else if (transcript.length > TRANSCRIPT_MAX) {
    lines.push(
      `Transcript (last ${TRANSCRIPT_MAX} of ${transcript.length} characters; earlier text omitted):`,
      transcript.slice(-TRANSCRIPT_MAX)
    )
  } else {
    lines.push("Transcript:", transcript)
  }

  const answers = (snap.answers ?? []).slice(-ANSWERS_MAX)
  if (answers.length) {
    lines.push("", "Recent answers:")
    for (const a of answers) lines.push(`Q: ${a.question}`, `A: ${a.answer}`, "")
    lines.pop()
  }
  return lines.join("\n")
}

export function snippetAround(snippet, query, width = SNIPPET_WIDTH) {
  const text = String(snippet ?? "").replace(/\s+/g, " ").trim()
  if (!text) return ""
  const at = text.toLowerCase().indexOf(String(query).toLowerCase())
  if (at < 0 || text.length <= width) return text.length > width ? `${text.slice(0, width)}…` : text
  const from = Math.max(0, at - Math.floor((width - query.length) / 2))
  const to = Math.min(text.length, from + width)
  return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`
}

// Read the live meeting, or the last saved one when nothing is running.
async function loadSnapshot(bridge) {
  const current = await bridge.get("/meeting/current")
  if (current && !(current.status === "idle" && !current.transcript)) return current
  try {
    return await bridge.get("/meeting/last")
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

const deliveryText = (res) => (res?.delivered?.length ? res.delivered.join(", ") : "nothing delivered")

export const meetingContext = {
  name: "meetmax_meeting_context",
  title: "Read the live meeting from Meetmax",
  description:
    "Returns the meeting Meetmax is recording right now: status, elapsed time, the user's instructions and background notes, the latest transcript (last 6000 characters) and the last 5 questions answered. Use this before answering any question about the current call. Pass scope \"last\" to read the most recent saved meeting instead.",
  inputSchema: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["current", "last"], description: "\"current\" (default) is the running meeting; \"last\" is the most recent saved one." }
    },
    additionalProperties: false
  },
  async handler(args = {}, ctx) {
    const scope = args.scope ?? "current"
    if (scope !== "current" && scope !== "last") throw new Error('scope must be "current" or "last".')
    const now = ctx.now ? ctx.now() : Date.now()
    if (scope === "last") {
      let snap
      try {
        snap = await ctx.bridge.get("/meeting/last")
      } catch (err) {
        if (isMissing(err)) return { text: NO_SAVED }
        throw err
      }
      return { text: snap ? formatSnapshot(snap, now) : NO_SAVED }
    }
    const snap = await ctx.bridge.get("/meeting/current")
    if (!snap || (snap.status === "idle" && !snap.transcript)) return { text: NO_MEETING }
    return { text: formatSnapshot(snap, now) }
  }
}

export const meetingSearch = {
  name: "meetmax_meeting_search",
  title: "Search past meetings",
  description:
    "Searches the meetings Meetmax has saved and returns, for each match, the date, the title and a snippet around the query. Use it to recall what was said in an earlier call.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words to look for in past meeting titles and transcripts." },
      limit: { type: "integer", minimum: 1, maximum: 25, description: "Maximum number of meetings to return (default 5)." }
    },
    required: ["query"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    const query = String(args?.query ?? "").trim()
    if (!query) throw new Error("query is required.")
    const limit = Math.min(25, Math.max(1, Math.trunc(Number(args.limit) || 5)))
    const res = await ctx.bridge.get(`/meetings?q=${encodeURIComponent(query)}&limit=${limit}`)
    const meetings = res?.meetings ?? []
    if (!meetings.length) {
      return { text: `No saved meetings matched "${query}". Try a broader query or fewer words.` }
    }
    const lines = meetings.slice(0, limit).map((m) => {
      const date = String(m.startedAt ?? "").slice(0, 10) || "unknown date"
      const snippet = snippetAround(m.snippet, query)
      return `- ${date} — ${m.title || "(untitled)"}${snippet ? `\n  ${snippet}` : ""}`
    })
    return { text: `${meetings.length} meeting(s) matched "${query}":\n${lines.join("\n")}` }
  }
}

export const meetingSave = {
  name: "meetmax_meeting_save",
  title: "Save the meeting to an agent's memory",
  description:
    "Sends the current meeting (or the last one when none is running) to a connected agent's memory so it remembers the call next time. With agentId it pushes to that agent; without it Meetmax delivers to its configured memory targets.",
  inputSchema: {
    type: "object",
    properties: {
      agentId: { type: "string", description: "Id from meetmax_agent_list. Omit to use Meetmax's own memory targets." },
      title: { type: "string", description: "Override the meeting title." }
    },
    additionalProperties: false
  },
  async handler(args = {}, ctx) {
    const snap = await loadSnapshot(ctx.bridge)
    if (!snap) return { text: "There is no meeting to save yet." }
    const title = args.title || snap.title
    const chars = snap.transcript?.length ?? 0
    if (args.agentId) {
      const res = await ctx.bridge.post(`/agents/${encodeURIComponent(args.agentId)}/push`, {
        transcript: snap.transcript,
        notes: snap.notes,
        title,
        startedAt: snap.startedAt,
        endedAt: snap.endedAt
      })
      return { text: `Saved the meeting to ${res?.agent ?? args.agentId} (${chars} characters, ${deliveryText(res)}).` }
    }
    const res = await ctx.bridge.post("/meeting/memory", { ...snap, title })
    return { text: `Saved the meeting to Meetmax's memory targets (${chars} characters, ${deliveryText(res)}).` }
  }
}

export const meetingPushAll = {
  name: "meetmax_meeting_push_all",
  title: "Push the meeting to every auto-share agent",
  description:
    "Sends the current (or last) meeting to every agent that has auto-share turned on and reports the result for each agent, one per line.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler(_args, ctx) {
    const { agents = [] } = (await ctx.bridge.get("/agents")) ?? {}
    const targets = agents.filter((a) => a.autoShare)
    if (!targets.length) return { text: "No agents have auto-share turned on, so nothing was pushed." }
    const snap = await loadSnapshot(ctx.bridge)
    if (!snap) return { text: "There is no meeting to push yet." }
    const lines = []
    for (const agent of targets) {
      try {
        const res = await ctx.bridge.post("/meeting/memory", { ...snap, agentId: agent.id })
        lines.push(`- ${agent.name}: ${deliveryText(res)}`)
      } catch (err) {
        lines.push(`- ${agent.name}: failed — ${err?.message ?? err}`)
      }
    }
    return { text: `Pushed the meeting (${snap.transcript?.length ?? 0} characters):\n${lines.join("\n")}` }
  }
}
