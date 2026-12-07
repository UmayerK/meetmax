import { useCallback, useEffect, useState } from "react"
import { Check, Copy, Plus, RefreshCw, SendHorizontal, Trash2 } from "lucide-react"
import { AGENT_KINDS, DEFAULT_AGENT_COMMANDS, defaultPromptVia, type AgentKind, type AgentRecord, type BridgeJob, type BridgeStatus, type PromptDelivery } from "@shared/bridge"
import { t } from "@shared/i18n"
import { api } from "@/lib/api"
import { useEvent } from "@/lib/hooks"
import { Button } from "@/components/ui/button"
import { Select, Toggle } from "@/components/ui/fields"

/** Name shown for a job; falls back to the id if the agent was removed mid-question. */
const agentName = (agents: AgentRecord[], id: string) => agents.find((agent) => agent.id === id)?.name ?? id

/** Whole seconds the agent has been working on the question. */
const elapsedSeconds = (job: BridgeJob, now: number) => Math.max(0, Math.floor((now - (job.startedAt ?? job.queuedAt)) / 1000))

const INPUT = "h-7 w-full rounded-md border border-white/15 bg-black/30 px-2 text-[11.5px] text-white/90 outline-none placeholder:text-white/30 focus:border-white/30"

/** The flag each CLI needs in order to answer one question and exit instead of opening a chat. */
const ARGS_PLACEHOLDER: Partial<Record<AgentKind, string>> = {
  "claude-code": "-p",
  codex: "exec",
  hermes: "-z"
}

/** `~/.meetmax/memory/<name>.md` — where an agent's memory goes when the form leaves it empty. */
function defaultMemoryFile(status: BridgeStatus | null, name: string): string | null {
  const file = status?.tokenFile
  if (!file) return null
  const dir = file.replace(/[\\/][^\\/]+$/, "")
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent"
  return `${dir}/memory/${slug}.md`
}

/**
 * The agents tab section: the local bridge that MCP clients talk to, and the agents a finished meeting can be sent to.
 * Everything here is local — no account, no network.
 */
export function AgentsSection({ enabled, onEnabledChange }: { enabled: boolean; onEnabledChange: (on: boolean) => void }) {
  const [status, setStatus] = useState<BridgeStatus | null>(null)
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [note, setNote] = useState("")
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [jobs, setJobs] = useState<BridgeJob[]>([])
  const [now, setNow] = useState(() => Date.now())
  const [form, setForm] = useState<{ name: string; kind: AgentKind; command: string; args: string; promptVia: PromptDelivery; fastStart: boolean; warm: boolean; memoryFile: string }>({
    name: "",
    kind: "claude-code",
    command: "",
    args: "",
    promptVia: defaultPromptVia("claude-code"),
    fastStart: true,
    warm: true,
    memoryFile: ""
  })

  const refresh = useCallback(() => {
    void api.invoke("bridge:status").then(setStatus).catch(() => setStatus(null))
    void api.invoke("agents:list").then(setAgents).catch(() => setAgents([]))
  }, [])

  useEffect(refresh, [refresh])

  // Questions a coding agent asked in the background. Polls once a second while this section is open
  // (a local call, no network) so the elapsed time stays honest; the interval is cleared on unmount.
  useEffect(() => {
    let live = true
    const poll = () => {
      void api.invoke("agents:jobs").then((list) => {
        if (!live) return
        setJobs(list)
        setNow(Date.now())
      }).catch(() => {})
    }
    poll()
    const timer = setInterval(poll, 1000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])
  useEvent("agents:changed", refresh)

  const flash = (message: string, ms = 2500) => {
    setNote(message)
    window.setTimeout(() => setNote((current) => (current === message ? "" : current)), ms)
  }

  const copyConfig = async () => {
    const snippet = await api.invoke("bridge:copy-config").catch(() => null)
    if (!snippet) return flash(t("Could not build the MCP configuration."))
    try {
      await navigator.clipboard.writeText(snippet.snippet)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
      flash(snippet.path ? t("MCP configuration copied.") : t("Copied, but mcp/server.mjs was not found next to the app."))
    } catch {
      flash(snippet.snippet)
    }
  }

  const rotate = async () => {
    const url = await api.invoke("bridge:rotate-token").catch(() => "")
    refresh()
    flash(url ? t("New token written to {file}", { file: status?.tokenFile ?? "bridge.json" }) : t("The bridge is off."))
  }

  const test = async (agent: AgentRecord) => {
    setBusy(agent.id)
    const result = await api.invoke("agents:test", agent.id).catch((error: unknown) => ({ ok: false, message: String(error) }))
    setBusy(null)
    flash(`${agent.name}: ${result.message}`, 5000)
  }

  const send = async (agent: AgentRecord) => {
    setBusy(agent.id)
    const result = await api.invoke("agents:push-now", { agentId: agent.id }).catch(() => null)
    setBusy(null)
    refresh()
    if (result?.delivered?.length) flash(t("Meeting sent to {name}.", { name: agent.name }))
    else if (!agent.memoryFile) flash(t("Add a memory file first — this agent has nowhere to keep the meeting."))
    else flash(t("Nothing was sent — start a meeting first."))
  }

  const remove = async (agent: AgentRecord) => {
    await api.invoke("agents:remove", agent.id).catch(() => false)
    refresh()
  }

  const add = async () => {
    const name = form.name.trim()
    if (!name) return flash(t("Give the agent a name."))
    const command = form.command.trim() || (form.kind === "command" ? "" : DEFAULT_AGENT_COMMANDS[form.kind])
    if (!command) return flash(t("Agents of kind “command” need a command to run."))
    await api.invoke("agents:add", {
      name,
      kind: form.kind,
      command,
      // Space-separated, no quoting: the arguments land in argv exactly as typed.
      args: form.args.trim() ? form.args.trim().split(/\s+/) : [],
      promptVia: form.promptVia,
      fastStart: form.fastStart,
      warm: form.warm,
      memoryFile: form.memoryFile.trim() || defaultMemoryFile(status, name),
      autoShare: true
    }).catch(() => null)
    setForm({ name: "", kind: form.kind, command: "", args: "", promptVia: form.promptVia, fastStart: form.fastStart, warm: form.warm, memoryFile: "" })
    refresh()
  }

  return (
    <div className="space-y-1.5 py-2">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-medium text-white/90">{t("Agents and the MCP bridge")}</div>
          <p className="text-[10.5px] leading-snug text-white/40">
            {status?.running && status.url
              ? t("Listening on {url} — Claude Code, Codex and other MCP clients can read this meeting.", { url: status.url })
              : t("Off. Turn it on so coding agents can read the meeting, this repo and its pull requests.")}
          </p>
        </div>
        <Toggle checked={enabled} onChange={onEnabledChange} label={t("Agents and the MCP bridge")} />
      </div>

      <div className="flex flex-wrap items-center gap-1">
        <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => void copyConfig()}>
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />} {t("Copy MCP config")}
        </Button>
        <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => void rotate()}>
          <RefreshCw className="h-3 w-3" /> {t("New token")}
        </Button>
        {status && (
          <span className="ml-auto truncate text-[10.5px] text-white/30" title={status.tokenFile}>
            {status.agents} {t("agent(s)")} · {status.lastRequestAt ? t("last used {time}", { time: new Date(status.lastRequestAt).toLocaleTimeString() }) : t("not used yet")}
          </span>
        )}
      </div>

      <div className="space-y-1">
        {agents.map((agent) => (
          <div key={agent.id} className="flex items-center gap-1.5 rounded-md border border-white/10 px-2 py-1">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[11.5px] text-white/85">{agent.name}</div>
              <div className="truncate text-[10px] text-white/35" title={[agent.command, ...agent.args].join(" ")}>
                {agent.kind} · {agent.command}
                {agent.memoryFile ? ` → ${agent.memoryFile}` : ` · ${t("no memory file")}`}
              </div>
            </div>
            <Button variant="ghost" size="icon-sm" disabled={busy === agent.id} onClick={() => void test(agent)} title={t("Check the command runs")}>
              <RefreshCw className={busy === agent.id ? "h-3 w-3 animate-spin" : "h-3 w-3"} />
            </Button>
            <Button variant="ghost" size="icon-sm" disabled={busy === agent.id} onClick={() => void send(agent)} title={t("Send this meeting now")}>
              <SendHorizontal className="h-3 w-3" />
            </Button>
            <Button variant="ghost" size="icon-sm" onClick={() => void remove(agent)} title={t("Remove")}>
              <Trash2 className="h-3 w-3" />
            </Button>
          </div>
        ))}
        {jobs.filter((job) => agents.some((agent) => agent.id === job.agentId)).map((job) => (
          <div key={job.id} className="rounded-md border border-white/10 px-2 py-1">
            <div className="flex items-center gap-1.5">
              <RefreshCw className="h-3 w-3 shrink-0 animate-spin text-white/50" />
              <div className="min-w-0 flex-1 truncate text-[10.5px] text-white/50">
                {job.state === "queued"
                  ? t("{name} has a question waiting", { name: agentName(agents, job.agentId) })
                  : t("{name} is answering a question — {seconds}s", { name: agentName(agents, job.agentId), seconds: String(elapsedSeconds(job, now)) })}
              </div>
            </div>
            {job.partial ? (
              <div className="mt-0.5 line-clamp-2 text-[10.5px] leading-snug text-white/70" dir="auto">
                {job.partial.slice(-160)}
              </div>
            ) : null}
          </div>
        ))}

        <div className="grid grid-cols-[1fr_auto] gap-1">
          <input className={INPUT} placeholder={t("Agent name")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Select
            className="h-7 w-[110px] bg-black/30 px-2 py-0 text-[11px]"
            value={form.kind}
            aria-label={t("Agent kind")}
            onChange={(e) => {
              const kind = e.target.value as AgentKind
              // Each kind brings its own flags and its own way of taking the question.
              setForm({ ...form, kind, command: "", args: "", promptVia: defaultPromptVia(kind), fastStart: true, warm: true })
            }}
          >
            {AGENT_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
          </Select>
        </div>
        <input
          className={INPUT}
          placeholder={form.kind === "command" ? t("Command to run") : t("Command ({default} by default)", { default: DEFAULT_AGENT_COMMANDS[form.kind] })}
          value={form.command}
          onChange={(e) => setForm({ ...form, command: e.target.value })}
        />
        <div className="grid grid-cols-[1fr_auto] gap-1">
          <input
            className={INPUT}
            placeholder={ARGS_PLACEHOLDER[form.kind] ?? t("Arguments (optional, space separated)")}
            aria-label={t("Arguments")}
            value={form.args}
            onChange={(e) => setForm({ ...form, args: e.target.value })}
          />
          <Select
            className="h-7 w-[136px] bg-black/30 px-2 py-0 text-[11px]"
            value={form.promptVia}
            aria-label={t("How the question is sent")}
            onChange={(e) => setForm({ ...form, promptVia: e.target.value as PromptDelivery })}
          >
            <option value="stdin">{t("question on stdin")}</option>
            <option value="arg">{t("question as argument")}</option>
          </Select>
        </div>
        {form.kind !== "command" ? (
          <label className="flex h-7 items-center gap-2 px-0.5 text-[11px] text-white/60">
            <input
              type="checkbox"
              className="size-3 accent-[var(--mac-blue)]"
              checked={form.warm}
              onChange={(e) => setForm({ ...form, warm: e.target.checked })}
            />
            {t("Keep a live session (faster follow-ups, remembers earlier questions)")}
          </label>
        ) : null}
        {form.kind === "claude-code" ? (
          <label className="flex h-7 items-center gap-2 px-0.5 text-[11px] text-white/60">
            <input
              type="checkbox"
              className="size-3 accent-[var(--mac-blue)]"
              checked={form.fastStart}
              onChange={(e) => setForm({ ...form, fastStart: e.target.checked })}
            />
            {t("Skip MCP servers for this question (answers start seconds sooner)")}
          </label>
        ) : null}
        <input className={INPUT} placeholder={t("Memory file (optional — defaults to ~/.meetmax/memory)")} value={form.memoryFile} onChange={(e) => setForm({ ...form, memoryFile: e.target.value })} />
        <Button variant="ghost" size="sm" className="h-6 w-full px-2 text-[11px]" onClick={() => void add()}>
          <Plus className="h-3 w-3" /> {t("Add agent")}
        </Button>
      </div>

      {note && <div className="rounded-md border border-white/10 bg-white/[0.04] px-2 py-1 text-[10.5px] text-white/60">{note}</div>}
    </div>
  )
}
