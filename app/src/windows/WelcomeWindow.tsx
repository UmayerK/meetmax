import { ModelHint } from "./ModelHint"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ReactNode } from "react"
import { Check, ChevronLeft, ChevronRight, Copy, Mic, Monitor, Sparkles, TerminalSquare } from "lucide-react"
import type { AgentKind, AgentRecord, BridgeConfigSnippet, BridgeStatus } from "@shared/bridge"
import { AGENT_KINDS, DEFAULT_AGENT_COMMANDS } from "@shared/bridge"
import type { AudioSource, SettingsView } from "@shared/types"
import { AUDIO_SOURCE_LABELS, OWN_KEY_PRESETS } from "@shared/types"
import { t } from "@shared/i18n"
import { api } from "@/lib/api"
import { listAudioInputs } from "@/lib/audio"
import { useSettings } from "@/lib/hooks"

/**
 * The window the installer opens when it finishes (and the tray's "Set up Meetmax…"): four steps that leave the app
 * usable — how answers are generated, what it listens to, and how a coding agent connects. Everything here writes the
 * same settings the panel's Settings tab does; the API key goes straight to the main process's own-key store, which
 * encrypts it with the OS keychain. This window never keeps it.
 */

type StepId = "answers" | "listening" | "agents" | "ready"

interface StepProps {
  settings: SettingsView
  update: (patch: Partial<SettingsView>) => Promise<void>
}

export function WelcomeWindow() {
  const [settings, update] = useSettings()
  const [step, setStep] = useState(0)
  const [busy, setBusy] = useState(false)

  const steps = useMemo(
    () => [
      { id: "answers" as StepId, title: t("Answers"), blurb: t("Where the answers come from"), icon: Sparkles },
      { id: "listening" as StepId, title: t("Listening"), blurb: t("What Meetmax hears"), icon: Mic },
      { id: "agents" as StepId, title: t("Agents"), blurb: t("Claude Code, Codex, Hermes"), icon: TerminalSquare },
      { id: "ready" as StepId, title: t("Ready"), blurb: t("Shortcuts to remember"), icon: Check }
    ],
    []
  )

  // One step per click. Mouse chatter, a double click and a touchpad tap all send a burst of clicks, and every
  // extra one moved the highlight on to the next button — the setup window looked like it was cycling on its own.
  const lastNav = useRef(0)
  const navigate = useCallback(
    (to: number) => {
      const now = Date.now()
      if (busy || now - lastNav.current < 260) return
      lastNav.current = now
      setStep(Math.max(0, Math.min(steps.length - 1, to)))
    },
    [busy, steps.length]
  )

  const finish = useCallback(async () => {
    setBusy(true)
    try {
      await update({ onboardingDone: true })
    } finally {
      // Hide even if saving failed: the user asked to close the window.
      void api.invoke("windows:hide", "welcome")
    }
  }, [update])

  if (!settings) return <div className="h-screen bg-[#141416]" />

  const current = steps[step]
  const props: StepProps = { settings, update }

  return (
    <div className="flex h-screen bg-[#1c1c1e] text-[var(--ink)]">
      <aside className="flex w-[228px] shrink-0 flex-col border-r border-[var(--hairline)] bg-black/20 px-4 py-5">
        <div className="flex items-center gap-2.5 px-1.5">
          <span className="grid h-7 w-7 place-items-center rounded-[7px] bg-[var(--mac-blue)] text-[13px] font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]">
            M
          </span>
          <span className="text-[13px] font-semibold tracking-tight text-white">Meetmax</span>
        </div>
        <p className="mt-3 px-1.5 text-[11.5px] leading-relaxed text-[var(--ink-3)]">
          {t("Three things and you are ready for your first call.")}
        </p>
        <ol className="mt-5 space-y-0.5">
          {steps.map((s, i) => {
            const done = i < step
            const active = i === step
            const Icon = s.icon
            return (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={() => navigate(i)}
                  className={`flex w-full items-center gap-2.5 rounded-[7px] px-2 py-[7px] text-left transition-colors ${
                    active ? "bg-white/[0.12]" : "hover:bg-white/[0.06]"
                  }`}
                >
                  <span className={`grid h-4 w-4 shrink-0 place-items-center ${done ? "text-[var(--mac-blue)]" : active ? "text-white" : "text-[var(--ink-3)]"}`}>
                    {done ? <Check className="h-3.5 w-3.5" /> : <Icon className="h-3.5 w-3.5" />}
                  </span>
                  <span className={`min-w-0 text-[12.5px] ${active ? "font-medium text-white" : done ? "text-white/70" : "text-[var(--ink-2)]"}`}>
                    <span className="block truncate">{s.title}</span>
                    <span className="block truncate text-[10.5px] font-normal text-[var(--ink-3)]">{s.blurb}</span>
                  </span>
                </button>
              </li>
            )
          })}
        </ol>
        <div className="mt-auto px-1.5 text-[10.5px] leading-relaxed text-[var(--ink-3)]">
          {t("You can reopen this from the tray icon: Set up Meetmax.")}
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-start justify-between px-7 pb-1 pt-6">
          <div>
            <div className="text-[10.5px] font-medium uppercase tracking-[0.1em] text-[var(--ink-3)]">
              {t("Step {n} of {total}", { n: step + 1, total: steps.length })}
            </div>
            <h1 className="mt-1 text-[20px] font-semibold tracking-[-0.01em] text-white">{current.title}</h1>
          </div>
        </header>

        <div className="scroll min-h-0 flex-1 px-7 py-5">
          {current.id === "answers" && <AnswersStep {...props} />}
          {current.id === "listening" && <ListeningStep {...props} />}
          {current.id === "agents" && <AgentsStep />}
          {current.id === "ready" && <ReadyStep settings={settings} />}
        </div>

        <footer className="flex items-center justify-between border-t border-[var(--hairline)] px-7 py-3">
          <button type="button" onClick={() => void finish()} className="text-[12px] text-[var(--ink-3)] transition-colors hover:text-white/80">
            {t("Skip setup")}
          </button>
          <div className="flex items-center gap-2">
            <button type="button" disabled={step === 0 || busy} onClick={() => navigate(step - 1)} className="btn-mac gap-1">
              <ChevronLeft className="h-3.5 w-3.5" /> {t("Back")}
            </button>
            {step < steps.length - 1 ? (
              <button type="button" onClick={() => navigate(step + 1)} className="btn-mac btn-mac-primary gap-1">
                {t("Continue")} <ChevronRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={() => void finish()} className="btn-mac btn-mac-primary gap-1">
                {busy ? t("Finishing…") : t("Finish")} <Check className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </footer>
      </main>
    </div>
  )
}

function AnswersStep({ settings, update }: StepProps) {
  const savedHost = settings.ownKey ? new URL(settings.ownKey.baseUrl).host : ""
  const [provider, setProvider] = useState<string>(
    OWN_KEY_PRESETS.find((p) => settings.ownKey && new URL(p.baseUrl).host === savedHost)?.label ?? "OpenAI"
  )
  const [baseUrl, setBaseUrl] = useState(settings.ownKey?.baseUrl ?? OWN_KEY_PRESETS[0].baseUrl)
  const [key, setKey] = useState("")
  const [model, setModel] = useState(settings.ownKey?.model ?? "")
  const [models, setModels] = useState<string[]>([])
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [working, setWorking] = useState(false)

  const loadModels = async (url = baseUrl) => {
    setWorking(true)
    setNote(null)
    try {
      setModels(await api.invoke("ownkey:models", { baseUrl: url.trim(), key: key.trim() }))
    } catch (err) {
      setNote({ ok: false, text: message(err) })
    } finally {
      setWorking(false)
    }
  }

  const save = async () => {
    setWorking(true)
    setNote(null)
    try {
      await api.invoke("ownkey:save", { baseUrl: baseUrl.trim(), key: key.trim(), model: model.trim() })
      setKey("")
      // Reloads the view from the main process, so "already saved" is true right away.
      await update({})
      setNote({ ok: true, text: t("Saved. Ask a question from the toolbar to try it.") })
    } catch (err) {
      setNote({ ok: false, text: message(err) })
    } finally {
      setWorking(false)
    }
  }

  const saved = settings.ownKey?.hasKey

  return (
    <div className="space-y-5">
      <p className="max-w-[560px] text-[13px] leading-relaxed text-[var(--ink-2)]">
        {t("Meetmax answers with a model you connect. Paste a key from any OpenAI-compatible provider — your account, your price, no subscription.")}
      </p>

      <div className="group max-w-[560px]">
        <label className="row cursor-pointer">
          <span className="w-[96px] shrink-0 text-[var(--ink-2)]">{t("Provider")}</span>
          <select
            className="field min-w-0 flex-1"
            value={provider}
            onChange={(e) => {
              const next = e.target.value
              setProvider(next)
              const preset = OWN_KEY_PRESETS.find((p) => p.label === next)
              if (preset) {
                setBaseUrl(preset.baseUrl)
                setModels([])
                void loadModels(preset.baseUrl)
              }
            }}
          >
            {OWN_KEY_PRESETS.map((p) => (
              <option key={p.label} value={p.label}>
                {p.label}
              </option>
            ))}
            <option value="custom">{t("Other (OpenAI-compatible)")}</option>
          </select>
        </label>
        <label className="row cursor-pointer">
          <span className="w-[96px] shrink-0 text-[var(--ink-2)]">{t("API address")}</span>
          <input
            className="field min-w-0 flex-1"
            value={baseUrl}
            spellCheck={false}
            onChange={(e) => {
              setBaseUrl(e.target.value)
              setProvider("custom")
            }}
          />
        </label>
        <label className="row cursor-pointer">
          <span className="w-[96px] shrink-0 text-[var(--ink-2)]">{t("API key")}</span>
          <input
            className="field min-w-0 flex-1"
            type="password"
            value={key}
            placeholder={saved ? t("Saved — leave empty to keep it") : "sk-…"}
            onChange={(e) => setKey(e.target.value)}
            spellCheck={false}
          />
        </label>
        <label className="row cursor-pointer">
          <span className="w-[96px] shrink-0 text-[var(--ink-2)]">{t("Model")}</span>
          <input
            className="field min-w-0 flex-1"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="gpt-4o-mini"
            list="welcome-models"
            spellCheck={false}
          />
          <datalist id="welcome-models">
            {models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </label>
        <ModelHint baseUrl={baseUrl} model={model} onPick={setModel} />
      </div>

      <div className="flex max-w-[560px] items-center gap-2">
        <p className={`min-w-0 flex-1 text-[11.5px] leading-relaxed ${note ? (note.ok ? "text-emerald-300" : "text-red-300") : "text-[var(--ink-3)]"}`}>
          {note?.text ?? (saved ? t("A key is already saved.") : "")}
        </p>
        <button type="button" onClick={() => void loadModels()} disabled={working || !baseUrl.trim()} className="btn-mac">
          {working ? t("Loading…") : t("Load models")}
        </button>
        <button type="button" onClick={() => void save()} disabled={working || !baseUrl.trim() || !model.trim()} className="btn-mac btn-mac-primary">
          {t("Save key")}
        </button>
      </div>
      <p className="max-w-[560px] text-[11px] leading-relaxed text-[var(--ink-3)]">
        {t("The key is stored encrypted on this computer and only leaves it to the provider you chose. Any OpenAI-compatible endpoint works, including a model running on this machine.")}
      </p>
    </div>
  )
}

function ListeningStep({ settings, update }: StepProps) {
  const [devices, setDevices] = useState<{ id: string; label: string }[]>([])
  useEffect(() => {
    let live = true
    // Asks for mic permission once so the list has real names, the same way the panel's Settings tab does.
    void listAudioInputs()
      .then((all) => {
        if (live) setDevices(all.map((d) => ({ id: d.id, label: d.label })))
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [])

  return (
    <div className="space-y-5">
      <p className="max-w-[560px] text-[13px] leading-relaxed text-[var(--ink-2)]">
        {t("System audio is the meeting — the other people. The microphone is you. Both is the honest default: Meetmax labels who said what.")}
      </p>
      <div className="grid grid-cols-3 gap-3">
        {(["system", "microphone", "both"] as AudioSource[]).map((source) => (
          <Choice
            key={source}
            active={settings.audioSource === source}
            onClick={() => void update({ audioSource: source })}
            icon={source === "microphone" ? <Mic className="h-4 w-4" /> : <Monitor className="h-4 w-4" />}
            title={AUDIO_SOURCE_LABELS[source]}
            subtitle={source === "system" ? t("The call, not you") : source === "microphone" ? t("You, not the call") : t("Both, labelled by channel")}
          />
        ))}
      </div>
      <div className="group p-4">
        <Field label={t("Microphone")}>
          <select className={inputCls} value={settings.audioDeviceId} onChange={(e) => void update({ audioDeviceId: e.target.value })}>
            <option value="">{t("System default")}</option>
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        </Field>
        <p className="mt-2 text-[11px] leading-relaxed text-white/35">
          {t("On Windows, system audio needs nothing extra. Meetmax asks for microphone access the first time you start listening.")}
        </p>
      </div>
      <div className="group p-4 text-[12px] leading-relaxed text-[var(--ink-2)]">
        <span className="font-medium text-white/80">{t("Privacy.")}</span>{" "}
        {t("Meetings are transcribed on this computer by default and saved as text in Documents/Meetmax. Turn on “Keep meetings on this computer only” in Settings to stop them reaching any agent or account.")}
      </div>
    </div>
  )
}

function AgentsStep() {
  const [status, setStatus] = useState<BridgeStatus | null>(null)
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [kind, setKind] = useState<AgentKind>("claude-code")
  const [snippet, setSnippet] = useState<BridgeConfigSnippet | null>(null)
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [name, setName] = useState("")
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [testing, setTesting] = useState<string | null>(null)

  const reload = useCallback(() => {
    void api.invoke("bridge:status").then(setStatus)
    void api.invoke("agents:list").then(setAgents)
  }, [])

  useEffect(() => {
    reload()
  }, [reload])

  useEffect(() => {
    void api.invoke("bridge:copy-config", kind).then(setSnippet)
  }, [kind])

  const add = async () => {
    setNote(null)
    try {
      await api.invoke("agents:add", { name: name.trim() || agentLabel(kind), kind, memoryFile: null, autoShare: agents.length === 0 })
      setName("")
      reload()
    } catch (err) {
      setNote({ ok: false, text: message(err) })
    }
  }

  const test = async (id: string) => {
    setTesting(id)
    setNote(null)
    try {
      const result = await api.invoke("agents:test", id)
      setNote({ ok: result.ok, text: result.ok ? t("Answered: {text}", { text: result.message }) : result.message })
    } catch (err) {
      setNote({ ok: false, text: message(err) })
    } finally {
      setTesting(null)
    }
  }

  return (
    <div className="space-y-4">
      <p className="max-w-[590px] text-[13px] leading-relaxed text-[var(--ink-2)]">
        {t(
          "Two ways to connect. The MCP config lets Claude Code, Codex or Hermes read the live meeting and the repo while you talk. An agent added here gets each finished meeting pushed into its memory file, so next time it already knows what was said."
        )}
      </p>

      <div className="group p-4">
        <div className="flex items-center justify-between">
          <div className="text-[12px] font-medium text-[var(--ink)]">{t("MCP bridge")}</div>
          <div className="flex items-center gap-2 text-[11px]">
            <span className={`h-1.5 w-1.5 rounded-full ${status?.running ? "bg-emerald-400" : "bg-white/30"}`} />
            <span className="text-white/50">{status?.running ? status.url : t("Stopped")}</span>
            <button
              type="button"
              onClick={() => {
                void api.invoke("bridge:set-enabled", !status?.enabled).then((s) => {
                  setStatus(s)
                  void api.invoke("bridge:copy-config", kind).then(setSnippet)
                })
              }}
              className="rounded border border-white/15 px-2 py-0.5 text-[var(--ink-2)] hover:bg-white/10"
            >
              {status?.enabled ? t("Turn off") : t("Turn on")}
            </button>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {AGENT_KINDS.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setKind(k)}
              className={`rounded-full border px-2.5 py-1 text-[11px] transition ${
                kind === k ? "border-white/50 bg-white/15 text-white" : "border-white/15 text-[var(--ink-2)] hover:bg-white/10"
              }`}
            >
              {agentLabel(k)}
            </button>
          ))}
        </div>
        <pre className="selectable mt-3 max-h-[132px] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black/50 p-3 font-mono text-[11px] leading-relaxed text-white/75">
          {snippet?.snippet ?? t("Building…")}
        </pre>
        <div className="mt-2 flex items-center justify-between gap-3">
          <button
            type="button"
            disabled={!snippet?.snippet}
            onClick={() => {
              if (!snippet?.snippet) return
              void navigator.clipboard
                .writeText(snippet.snippet)
                .then(() => {
                  setCopied(true)
                  setCopyFailed(false)
                  setTimeout(() => setCopied(false), 1500)
                })
                .catch(() => {
                  setCopyFailed(true)
                  setTimeout(() => setCopyFailed(false), 2500)
                })
            }}
            className={ghostBtn}
          >
            <Copy className="h-3 w-3" />{" "}
            {copied ? t("Copied") : copyFailed ? t("Select the text and press Ctrl+C") : t("Copy config")}
          </button>
          <span className="truncate text-[11px] text-white/35">
            {snippet?.path ? t("Server: {path}", { path: snippet.path }) : t("Run this from the Meetmax folder.")}
          </span>
        </div>
      </div>

      <div className="group p-4">
        <div className="text-[12px] font-medium text-[var(--ink)]">{t("Meetings sent to an agent")}</div>
        {agents.length > 0 && (
          <ul className="mt-2 space-y-1.5">
            {agents.map((a) => (
              <li key={a.id} className="flex items-center gap-2 text-[12px] text-white/70">
                <span className="truncate">{a.name}</span>
                <span className="text-white/30">·</span>
                <span className="text-white/40">{agentLabel(a.kind)}</span>
                {a.autoShare && <span className="rounded bg-emerald-400/15 px-1.5 py-0.5 text-[10px] text-emerald-300">{t("Auto")}</span>}
                <button type="button" onClick={() => void test(a.id)} disabled={testing === a.id} className="ml-auto text-[11px] text-[var(--ink-3)] hover:text-white/80">
                  {testing === a.id ? t("Checking…") : t("Check")}
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex gap-2">
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Name (optional)")} spellCheck={false} />
          <select className={inputCls} value={kind} onChange={(e) => setKind(e.target.value as AgentKind)}>
            {AGENT_KINDS.map((k) => (
              <option key={k} value={k}>
                {agentLabel(k)}
              </option>
            ))}
          </select>
          <button type="button" onClick={() => void add()} className={primaryBtn}>
            {t("Add")}
          </button>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-white/35">
          {t("Claude Code, Codex and Hermes must be installed and signed in first. The command is {command}.", {
            command: kind === "command" ? t("whatever you type in Settings") : DEFAULT_AGENT_COMMANDS[kind]
          })}
        </p>
        {note && <p className={`mt-2 text-[12px] ${note.ok ? "text-emerald-300" : "text-red-300"}`}>{note.text}</p>}
      </div>
    </div>
  )
}

function ReadyStep({ settings }: { settings: SettingsView }) {
  const key = (id: keyof SettingsView["shortcuts"]) =>
    settings.shortcuts[id].replace("CommandOrControl", "Ctrl").replace("Alt", "Alt").replace(/\+/g, "+")
  const rows = [
    [key("showToolbar"), t("Show the toolbar")],
    [key("toggleAll"), t("Hide every Meetmax window instantly")],
    [key("listen"), t("Start listening")],
    [key("chat"), t("Open answers")],
    [key("screenshot"), t("Analyze the screen")],
    [t("Ctrl+Arrow"), t("Move the toolbar to a screen edge")]
  ]
  return (
    <div className="space-y-5">
      <p className="max-w-[560px] text-[13px] leading-relaxed text-[var(--ink-2)]">
        {t("That is the whole setup. Start a call, press {listen}, and the transcript and suggested answers appear under the toolbar.", {
          listen: key("listen")
        })}
      </p>
      <div className="overflow-hidden rounded-xl border border-[var(--hairline)]">
        {rows.map(([keys, what], i) => (
          <div key={what} className={`flex items-center justify-between px-4 py-2.5 text-[12px] ${i % 2 ? "bg-white/[0.02]" : "bg-white/[0.04]"}`}>
            <span className="text-[var(--ink-2)]">{what}</span>
            <kbd className="rounded border border-white/15 bg-black/40 px-1.5 py-0.5 font-mono text-[11px] text-white/80">{keys}</kbd>
          </div>
        ))}
      </div>
      <div className="flex items-start gap-3 group p-4 text-[12px] leading-relaxed text-[var(--ink-2)]">
        <Monitor className="mt-0.5 h-4 w-4 shrink-0 text-white/40" />
        <p>
          {t("While Meetmax is visible it is excluded from screen shares and recordings on Windows 10 2004 and newer. Everything stays on this computer unless you add an agent or sign in.")}
        </p>
      </div>
    </div>
  )
}

function Choice(props: { active: boolean; onClick: () => void; icon: ReactNode; title: string; subtitle: string }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      className={`rounded-xl border p-3.5 text-left transition ${props.active ? "border-white/45 bg-white/10" : "border-[var(--hairline)] bg-white/[0.02] hover:bg-white/[0.06]"}`}
    >
      <span className={`inline-flex h-7 w-7 items-center justify-center rounded-lg ${props.active ? "bg-white/15 text-white" : "bg-white/5 text-white/50"}`}>{props.icon}</span>
      <span className="mt-2 block text-[13px] font-medium text-[var(--ink)]">{props.title}</span>
      <span className="mt-0.5 block text-[11px] leading-snug text-[var(--ink-3)]">{props.subtitle}</span>
    </button>
  )
}

function Field(props: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[11px] text-[var(--ink-3)]">{props.label}</span>
      {props.children}
    </label>
  )
}

function agentLabel(kind: AgentKind): string {
  if (kind === "claude-code") return "Claude Code"
  if (kind === "codex") return "Codex"
  if (kind === "hermes") return "Hermes"
  return t("Any other command")
}

const inputCls =
  "w-full rounded-lg border border-white/15 bg-black/30 px-2.5 py-1.5 text-[12px] text-white outline-none transition placeholder:text-white/25 focus:border-white/40"

const primaryBtn = "inline-flex items-center gap-1 rounded-lg bg-white px-3 py-1.5 text-[12px] font-medium text-black transition hover:bg-white/90 disabled:opacity-40"

const ghostBtn =
  "inline-flex items-center gap-1 rounded-lg border border-white/15 px-2.5 py-1.5 text-[11px] text-white/70 transition hover:bg-white/10 disabled:opacity-40"

function message(err: unknown): string {
  return err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(err)
}
