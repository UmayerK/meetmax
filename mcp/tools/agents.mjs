const ASK_MAX = 8000

export const agentList = {
  name: "meetmax_agent_list",
  title: "List connected agents",
  description:
    "Lists the agents connected to Meetmax (name, kind, id and memory file). Use it to find the agentId that meetmax_agent_ask, meetmax_agent_share_note and meetmax_meeting_save need.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler(_args, ctx) {
    const { agents = [] } = (await ctx.bridge.get("/agents")) ?? {}
    if (!agents.length) return { text: "No agents are connected in Meetmax yet." }
    const lines = agents.map((a) => `- ${a.name} (${a.kind}), id: ${a.id}, memory file: ${a.memoryFile ?? "none"}`)
    return { text: lines.join("\n") }
  }
}

export const agentAsk = {
  name: "meetmax_agent_ask",
  title: "Ask a connected agent",
  description:
    "Asks a connected agent (for example Claude Code or Codex running with the repository checked out) a question and returns its answer verbatim, trimmed to 8000 characters. This waits for the answer, so a long question can take a minute or more: for a question you can ask in the background, use meetmax_agent_submit and then meetmax_agent_result.",
  inputSchema: {
    type: "object",
    properties: {
      agentId: { type: "string", description: "Id from meetmax_agent_list." },
      prompt: { type: "string", description: "The question to ask the agent." },
      timeoutMs: { type: "integer", minimum: 1000, maximum: 600000, description: "How long to wait for the answer, in milliseconds." },
      mode: {
        type: "string",
        enum: ["quick", "detailed", "both"],
        description: "quick = a two-sentence answer, detailed = the full explanation, both = a quick answer first and the detail below it."
      },
      cwd: { type: "string", description: "Absolute path of the repository the agent should work in, so it can read the code." }
    },
    required: ["agentId", "prompt"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    if (!args?.agentId) throw new Error("agentId is required.")
    if (!args?.prompt) throw new Error("prompt is required.")
    const body = { prompt: args.prompt }
    if (args.timeoutMs !== undefined) body.timeoutMs = args.timeoutMs
    if (args.cwd !== undefined) body.cwd = args.cwd
    if (args.mode !== undefined) body.mode = args.mode
    // The agent gets up to timeoutMs to answer; the HTTP call must outlive it or long asks fail at 5 s.
    const waitMs = Math.min(Number(args.timeoutMs) || 120000, 600000) + 5000
    const res = await ctx.bridge.post(`/agents/${encodeURIComponent(args.agentId)}/ask`, body, { timeoutMs: waitMs })
    if (args.mode && (res?.quick || res?.detailed)) {
      const quick = String(res.quick ?? "").trim()
      const detailed = String(res.detailed ?? "").trim()
      if (args.mode === "quick") return { text: quick || detailed }
      if (args.mode === "detailed") return { text: detailed || quick }
      return { text: `QUICK ANSWER\n${quick}\n\nDETAILED ANSWER\n${detailed}` }
    }
    const text = String(res?.text ?? "").trim()
    if (!text) return { text: "The agent returned no answer." }
    if (text.length <= ASK_MAX) return { text }
    return { text: `${text.slice(0, ASK_MAX)}\n[answer trimmed to ${ASK_MAX} of ${text.length} characters]` }
  }
}

export const agentShareNote = {
  name: "meetmax_agent_share_note",
  title: "Share a note with an agent",
  description:
    "Pushes a short note to a connected agent's memory so it remembers it next time. Use it for \"remember this\" requests.",
  inputSchema: {
    type: "object",
    properties: {
      agentId: { type: "string", description: "Id from meetmax_agent_list." },
      note: { type: "string", description: "The text to remember." }
    },
    required: ["agentId", "note"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    if (!args?.agentId) throw new Error("agentId is required.")
    if (!args?.note?.trim()) throw new Error("note is required.")
    const res = await ctx.bridge.post(`/agents/${encodeURIComponent(args.agentId)}/push`, {
      transcript: args.note,
      title: "Note from the meeting"
    })
    const via = res?.delivered?.length ? res.delivered.join(", ") : null
    if (!via) {
      return {
        text: `The note was not kept: ${res?.agent ?? args.agentId} has no memory file, so it has nowhere to write it. Add one in Meetmax under Settings → Agents.`
      }
    }
    return { text: `Shared the note with ${res?.agent ?? args.agentId} (${args.note.length} characters, ${via}).` }
  }
}

/** Lays out a job so a client can read it at a glance. */
function jobText(job) {
  if (!job) return "No such question. It may have expired (finished questions are kept for 10 minutes)."
  const seconds = typeof job.startedAt === "number" && typeof job.finishedAt === "number" ? Math.round((job.finishedAt - job.startedAt) / 1000) : null
  if (job.state === "queued") return `Queued behind another question for this agent. Call meetmax_agent_result again in a few seconds.`
  if (job.state === "running") {
    const behind = typeof job.startedAt === "number" ? Math.round((Date.now() - job.startedAt) / 1000) : null
    return behind === null ? "Still answering. Call meetmax_agent_result again." : `Still answering after ${behind}s. Call meetmax_agent_result again.`
  }
  if (job.state === "failed") return `The agent failed${seconds === null ? "" : ` after ${seconds}s`}: ${job.error ?? "no reason given"}`
  const quick = String(job.result?.quick ?? "").trim()
  const detailed = String(job.result?.detailed ?? "").trim()
  const text = String(job.result?.text ?? "").trim()
  const body = quick && detailed ? `QUICK ANSWER\n${quick}\n\nDETAILED ANSWER\n${detailed}` : text || quick || detailed
  const trimmed = body.length > ASK_MAX ? `${body.slice(0, ASK_MAX)}\n[answer trimmed to ${ASK_MAX} of ${body.length} characters]` : body
  return seconds === null ? trimmed : `${trimmed}\n\n(answered in ${seconds}s)`
}

export const agentSubmit = {
  name: "meetmax_agent_submit",
  title: "Ask a connected agent in the background",
  description:
    "Starts a question for a connected agent and returns a job id immediately, without waiting. Do your quick local lookups (meetmax_repo_search, meetmax_pr_author, meetmax_repo_git_blame) while it works, then collect the answer with meetmax_agent_result. Use this for any question that is not trivial.",
  inputSchema: {
    type: "object",
    properties: {
      agentId: { type: "string", description: "Id from meetmax_agent_list." },
      prompt: { type: "string", description: "The question to ask the agent." },
      mode: {
        type: "string",
        enum: ["quick", "detailed", "both"],
        description: "quick = a two-sentence answer, detailed = the full explanation, both = a quick answer first and the detail below it."
      },
      timeoutMs: { type: "integer", minimum: 1000, maximum: 600000, description: "How long the agent may take." },
      cwd: { type: "string", description: "Absolute path of the repository the agent should work in." }
    },
    required: ["agentId", "prompt"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    if (!args?.agentId) throw new Error("agentId is required.")
    if (!args?.prompt) throw new Error("prompt is required.")
    const body = { prompt: args.prompt, async: true }
    if (args.timeoutMs !== undefined) body.timeoutMs = args.timeoutMs
    if (args.cwd !== undefined) body.cwd = args.cwd
    if (args.mode !== undefined) body.mode = args.mode
    const job = await ctx.bridge.post(`/agents/${encodeURIComponent(args.agentId)}/ask`, body)
    return { text: `Started. jobId: ${job.id} (${job.state}). Answer with meetmax_agent_result using this jobId.` }
  }
}

export const agentResult = {
  name: "meetmax_agent_result",
  title: "Collect a background agent answer",
  description:
    "Waits up to waitMs for a question started with meetmax_agent_submit and returns the answer. While it is still running the reply says so; call it again later with the same jobId. Finished answers are kept for 10 minutes.",
  inputSchema: {
    type: "object",
    properties: {
      jobId: { type: "string", description: "The jobId returned by meetmax_agent_submit." },
      waitMs: { type: "integer", minimum: 0, maximum: 120000, description: "How long to wait for the answer, in milliseconds. Defaults to 20000." }
    },
    required: ["jobId"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    if (!args?.jobId) throw new Error("jobId is required.")
    const waitMs = Math.min(Math.max(Number(args.waitMs) || 20000, 0), 120000)
    const res = await ctx.bridge.get(`/agents/jobs/${encodeURIComponent(args.jobId)}`, { query: { waitMs: String(waitMs) }, timeoutMs: waitMs + 5000 })
    return { text: jobText(res?.job) }
  }
}
