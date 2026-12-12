import { useEffect, useRef, useState } from "react"
import { Camera, Check, CircleHelp, Copy, Eraser, FolderOpen, KeyRound, ListChecks, MessageSquareQuote, MessageSquareReply, Mic, PanelLeft, RefreshCw, SendHorizontal, Volume2 } from "lucide-react"
import {
  ANSWER_LENGTHS,
  AUDIO_SOURCE_LABELS,
  AUTO_ANSWER_LABELS,
  LANGUAGES,
  OWN_KEY_PRESETS,
  QUICK_ACTIONS,
  segmentLabel,
  suggestionsVisible,
  type AnswerLength,
  type AudioSource,
  type AutoAnswerMode,
  type ChatChunk,
  type ChatMessage,
  type LanguageCode,
  type OwnKeyView,
  type PanelTab,
  type QuickActionId,
  type SettingsView,
  type SuggestionsState
} from "@shared/types"
import { t } from "@shared/i18n"
import { api, shortcutLabel } from "@/lib/api"
import { useAudioCapture, useLiveTranscript, type Interim, type TranscriptLine } from "@/lib/capture"
import { useEvent, usePlanView, useSessionState, useSettings, useSuggestions } from "@/lib/hooks"
import { listAudioInputs, type AudioInputDevice, type AudioLevels } from "@/lib/audio"
import { cn, copyText } from "@/lib/utils"
import { markdownToPlain } from "@/lib/plain-text"
import { ProjectsTab } from "./ProjectsTab"
import { StartPicker } from "./StartPicker"
import { Button } from "@/components/ui/button"
import { Select, Toggle } from "@/components/ui/fields"
import { Markdown } from "@/components/Markdown"
import { AgentsSection } from "./AgentsSection"
import { VoiceSection } from "./VoiceSection"
import { onPlan, PlanBanner, PlanFooter, PlanSection } from "./PlanSection"

/**
 * The panel attached under the toolbar: answers, the live transcript and settings as tabs, with
 * suggested questions on the left while listening. It also owns audio capture, which keeps
 * running on every tab and while hidden.
 */
export function PanelWindow() {
  const session = useSessionState()
  const [settings, update] = useSettings()
  const [tab, setTab] = useState<PanelTab>("answers")
  const capture = useAudioCapture(session)
  const transcript = useLiveTranscript(session)
  const suggestions = useSuggestions()
  const hasKey = Boolean(settings?.ownKey?.hasKey)

  useEffect(() => {
    void api.invoke("windows:state").then((s) => setTab(s.panelTab))
  }, [])
  useEvent("panel:tab", setTab)
  // Starting a meeting asks which project it belongs to first (toolbar, shortcut and the button below all end up here).
  const [picking, setPicking] = useState(false)
  useEffect(() => {
    void api.invoke("session:pick-pending").then((p) => p && setPicking(true))
  }, [])
  useEvent("session:pick-open", () => {
    void api.invoke("session:pick-pending")
    setPicking(true)
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      // A dialog on top handles its own Esc; closing the window underneath it would take the dialog with it.
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      void api.invoke("windows:hide", "chat")
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const choose = (next: PanelTab) => {
    setTab(next)
    void api.invoke("panel:set-tab", next)
  }
  // Any provider the user connected answers hands-free; with no key there is nothing to answer with yet.
  const autoAllowed = hasKey
  const handsFree = autoAllowed && settings ? settings.autoAnswer !== "off" : false
  const rail = suggestionsVisible(settings, session.status)
  const dragToolbar = useDragToolbar()

  return (
    <div className="relative flex h-screen w-full flex-col p-1">
      {picking && session.status === "idle" && <StartPicker onDone={() => setPicking(false)} />}
      <div className="surface-panel flex h-full w-full flex-col overflow-hidden">
        <header
          {...dragToolbar}
          className="flex h-[42px] shrink-0 cursor-grab select-none items-center gap-2.5 border-b border-[var(--hairline)] pl-3 pr-1.5"
        >
          <div className="lights">
            <button type="button" className="light light-close" title={t("Close (Esc)")} aria-label={t("Close")} onClick={() => api.invoke("windows:hide", "chat")} />
            <button type="button" className="light light-min" title={t("Hide")} aria-label={t("Hide")} onClick={() => api.invoke("windows:hide", "chat")} />
          </div>
          <div className="seg no-drag">
            <button type="button" data-active={tab === "answers"} onClick={() => choose("answers")}>
              {t("Answers")}
            </button>
            <button type="button" data-active={tab === "transcript"} onClick={() => choose("transcript")}>
              {t("Transcript")}
              {session.status === "recording" && <span className="ml-1.5 inline-block h-[5px] w-[5px] animate-pulse rounded-full bg-[var(--mac-red)] align-middle" />}
            </button>
            <button type="button" data-active={tab === "projects"} onClick={() => choose("projects")}>
              {t("Projects")}
            </button>
            <button type="button" data-active={tab === "settings"} onClick={() => choose("settings")}>
              {t("Settings")}
            </button>
          </div>
          <div className="no-drag ml-auto flex items-center gap-1">
            {session.status !== "idle" && settings && (
              <button
                type="button"
                className="tb"
                data-active={rail}
                onClick={() => void update({ suggestions: !settings.suggestions })}
                title={rail ? t("Hide suggested questions") : t("Show suggested questions")}
                aria-label={t("Suggested questions")}
              >
                <PanelLeft className="h-[14px] w-[14px]" />
              </button>
            )}
            {tab === "answers" && autoAllowed && (
              <button
                type="button"
                className="tb"
                data-active={handsFree}
                onClick={() => update({ autoAnswer: handsFree ? "off" : "questions" })}
                title={handsFree ? t("Questions heard in the meeting are answered automatically. Click to turn off.") : t("Click to answer questions from the meeting automatically.")}
              >
                {handsFree ? t("Auto-answer on") : t("Auto-answer off")}
              </button>
            )}
            {tab === "transcript" && <Levels levels={capture.levels} />}
          </div>
        </header>
        {settings && settings.shortcutConflicts.length > 0 && (
          <div className="flex items-center gap-2 border-b border-[var(--mac-amber)]/20 bg-[var(--mac-amber)]/10 px-3 py-1 text-[11px] text-amber-200">
            <span className="min-w-0 flex-1 truncate">
              {t("Another app already uses {keys}. Pick other keys in Settings.", { keys: settings.shortcutConflicts.map((a) => shortcutLabel(settings.shortcuts[a])).join(", ") })}
            </span>
          </div>
        )}
        <div className="flex min-h-0 flex-1">
          {rail && <Suggestions state={suggestions} onOff={() => void update({ suggestions: false })} />}
          <div className="flex min-w-0 flex-1 flex-col">
            {/* Both tabs stay mounted: a reply keeps streaming and scroll positions survive tab switches. */}
            <div className={cn("min-h-0 flex-1 flex-col", tab === "answers" ? "flex" : "hidden")}>
              <PlanBanner />
              <Answers listening={session.status !== "idle"} handsFree={handsFree} autoAllowed={autoAllowed} />
            </div>
            <div className={cn("min-h-0 flex-1 flex-col", tab === "transcript" ? "flex" : "hidden")}>
              <Transcript
                status={session.status}
                connected={session.connected}
                source={session.audioSource}
                notice={capture.error ?? session.notice ?? capture.warnings[0] ?? null}
                lines={transcript.lines}
                interim={transcript.interim}
                onSource={(s) => void update({ audioSource: s })}
                deviceId={settings?.audioDeviceId ?? ""}
                onDevice={(id) => void update({ audioDeviceId: id })}
                suggestions={settings?.suggestions ?? false}
                onSuggestions={(on) => void update({ suggestions: on })}
                onStart={() => setPicking(true)}
              />
            </div>
            {tab === "projects" && <ProjectsTab />}
            {tab === "settings" && settings && <SettingsTab settings={settings} update={update} />}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * The panel hangs under the toolbar and can't be moved on its own: dragging the header's empty space moves the
 * toolbar, and the panel follows. One move per animation frame; offsets are from where the pointer went down.
 */
function useDragToolbar() {
  const drag = useRef<{ x: number; y: number; dx: number; dy: number; frame: number } | null>(null)
  const end = (e: React.PointerEvent<HTMLElement>) => {
    const d = drag.current
    if (!d) return
    cancelAnimationFrame(d.frame)
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    void api.invoke("windows:drag", { phase: "move", dx: d.dx, dy: d.dy }).then(() => api.invoke("windows:drag", { phase: "end", dx: 0, dy: 0 }))
  }
  return {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button, select, input, a, label")) return
      e.currentTarget.setPointerCapture(e.pointerId)
      drag.current = { x: e.screenX, y: e.screenY, dx: 0, dy: 0, frame: 0 }
      void api.invoke("windows:drag", { phase: "start", dx: 0, dy: 0 })
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const d = drag.current
      if (!d) return
      d.dx = e.screenX - d.x
      d.dy = e.screenY - d.y
      if (d.frame) return
      d.frame = requestAnimationFrame(() => {
        d.frame = 0
        if (drag.current === d) void api.invoke("windows:drag", { phase: "move", dx: d.dx, dy: d.dy })
      })
    },
    onPointerUp: end,
    onPointerCancel: end
  }
}


const ACTION_ICONS: Record<QuickActionId, React.ReactNode> = {
  say: <MessageSquareQuote className="h-3 w-3" />,
  ask: <CircleHelp className="h-3 w-3" />,
  recap: <ListChecks className="h-3 w-3" />
}

/** Questions drawn from the conversation, then fixed quick actions; a click answers in the Answers tab. */
function Suggestions({ state, onOff }: { state: SuggestionsState; onOff: () => void }) {
  const [busy, setBusy] = useState(false)
  useEvent("chat:busy", setBusy)
  const use = (id: string) => void api.invoke("suggestions:use", id).catch(() => {})

  return (
    <aside className="flex w-[200px] shrink-0 flex-col border-r border-[var(--hairline)] bg-white/[0.02]">
      <div className="flex h-7 shrink-0 items-center gap-1 pl-2.5 pr-1">
        <span className="flex-1 text-[10.5px] font-medium uppercase tracking-wide text-white/35">{t("Suggested")}</span>
        <span className="flex items-center px-1" title={t("Turn off suggested questions: nothing is sent to the AI for them.")}>
          <Toggle size="sm" checked onChange={onOff} label={t("Suggested questions")} />
        </span>
        <button
          type="button"
          onClick={() => void api.invoke("suggestions:refresh").catch(() => {})}
          disabled={state.updating}
          title={t("Refresh from the conversation")}
          className="rounded p-1 text-white/35 transition-colors hover:bg-white/10 hover:text-white/80 disabled:hover:bg-transparent"
        >
          <RefreshCw className={cn("h-3 w-3", state.updating && "animate-spin")} />
        </button>
      </div>
      {state.topic && (
        <p className="truncate px-2.5 pb-1 text-[11px] text-sky-200/55" title={state.topic}>
          {state.topic}
        </p>
      )}
      <div className="scroll min-h-0 flex-1 space-y-0.5 px-1 pb-1">
        {state.items.length === 0 ? (
          <p className="px-1.5 py-1 text-[11px] leading-snug text-white/35">
            {state.updating ? t("Reading the conversation…") : t("Questions show up here as the conversation goes.")}
          </p>
        ) : (
          state.items.map((s) => (
            <button
              key={s.id}
              type="button"
              disabled={busy}
              onClick={() => use(s.id)}
              title={s.text}
              className="line-clamp-3 w-full animate-fade-in rounded-md px-1.5 py-1 text-left text-[12px] leading-snug text-[var(--ink)] transition-colors hover:bg-white/[0.07] hover:text-white disabled:opacity-45"
            >
              {s.text}
            </button>
          ))
        )}
      </div>
      <div className="space-y-px border-t border-[var(--hairline)] p-1">
        {QUICK_ACTIONS.map((a) => (
          <button
            key={a.id}
            type="button"
            disabled={busy}
            onClick={() => use(a.id)}
            className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11.5px] text-[var(--ink-2)] transition-colors hover:bg-white/[0.07] hover:text-white disabled:opacity-45"
          >
            <span className="text-white/40">{ACTION_ICONS[a.id]}</span>
            {t(a.label)}
          </button>
        ))}
      </div>
    </aside>
  )
}

function Answers({ listening, handsFree, autoAllowed }: { listening: boolean; handsFree: boolean; autoAllowed: boolean }) {
  const [history, setHistory] = useState<ChatMessage[]>([])
  /** Which question's thread is open; null shows the whole conversation. */
  const [threadId, setThreadId] = useState<string | null>(null)
  const [stream, setStream] = useState<ChatChunk | null>(null)
  const [busy, setBusy] = useState(false)
  const [input, setInput] = useState("")
  const [heard, setHeard] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    void api.invoke("chat:history").then(setHistory)
    void api.invoke("session:last-utterance").then((u) => setHeard(u?.text ?? null))
    inputRef.current?.focus()
  }, [])
  // A fast model emits a token every few milliseconds; rendering each one costs more than it
  // shows. Words are collected in a ref and painted once per frame, so text appears without lag
  // and without a React render per token.
  const pendingStream = useRef<ChatChunk | null>(null)
  const frame = useRef(0)
  const clearPendingStream = () => {
    pendingStream.current = null
    if (frame.current) {
      cancelAnimationFrame(frame.current)
      frame.current = 0
    }
  }
  useEvent("chat:message", (m) => {
    clearPendingStream()
    setHistory((h) => [...h, m])
    setStream(null)
  })
  useEvent("chat:chunk", (c) => {
    const prev = pendingStream.current
    pendingStream.current = prev && prev.id === c.id ? { id: c.id, text: prev.text + c.text } : c
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      setStream(pendingStream.current)
    })
  })
  useEvent("chat:busy", setBusy)
  useEvent("chat:cleared", () => {
    clearPendingStream()
    setHistory([])
    setStream(null)
  })
  useEvent("session:utterance", (u) => setHeard(u.text))
  useEvent("session:state", (s) => {
    if (s.status === "idle") setHeard(null)
  })
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
  }, [history.length, stream?.text.length])

  const send = (text: string) => {
    if (!text.trim() || busy) return
    setInput("")
    void api.invoke("chat:send", text)
    inputRef.current?.focus()
  }

  const threads = groupThreads(history)
  const thread = threadId ? threads.find((x) => x.id === threadId) ?? null : null
  const shown = thread ? thread.items : history
  // A stream belongs to the newest question; when an older thread is open it would be off-topic.
  const showStream = !thread || thread.id === threads[threads.length - 1]?.id

  return (
    <>
      <div className="flex min-h-0 flex-1">
        {threads.length > 1 && (
          <div className="flex w-[128px] shrink-0 flex-col border-r border-[var(--hairline)]">
            <button
              type="button"
              onClick={() => setThreadId(null)}
              className={cn(
                "border-b border-[var(--hairline)] px-2 py-1.5 text-left text-[10.5px] uppercase tracking-wide",
                threadId === null ? "text-[var(--ink)]" : "text-[var(--ink-3)] hover:text-[var(--ink-2)]"
              )}
            >
              {t("All")} <span className="text-[var(--ink-3)]">{history.length}</span>
            </button>
            <div className="scroll min-h-0 flex-1">
              {threads.map((th) => (
                <button
                  key={th.id}
                  type="button"
                  onClick={() => setThreadId(threadId === th.id ? null : th.id)}
                  title={th.question}
                  className={cn(
                    "w-full border-b border-white/[0.04] px-2 py-1.5 text-left text-[10.5px] leading-snug transition-colors hover:bg-white/[0.05]",
                    threadId === th.id ? "bg-white/[0.07] text-[var(--ink)]" : "text-[var(--ink-2)]"
                  )}
                >
                  <span className="line-clamp-2">{th.question || t("(heard)")}</span>
                  {th.answers > 1 && <span className="ml-1 text-[10px] text-[var(--ink-3)]">{th.answers}</span>}
                </button>
              ))}
            </div>
          </div>
        )}
        <div ref={listRef} className="scroll min-h-0 flex-1 space-y-1.5 px-2.5 py-2">
        {history.length === 0 && !stream && (
          <div className="flex flex-col items-center gap-2.5 px-6 pb-6 pt-10 text-center">
            <span className="grid h-9 w-9 place-items-center rounded-full bg-white/[0.06] ring-1 ring-inset ring-white/[0.08]">
              <MessageSquareQuote className="h-4 w-4 text-[var(--ink-3)]" />
            </span>
            <p className="max-w-[300px] text-[11.5px] leading-relaxed text-[var(--ink-3)]">
              {handsFree
                ? t("Ask anything, or press Listen: questions from the meeting are answered here.")
                : autoAllowed
                  ? t("Ask anything. Auto-answer is off.")
                  : t("Ask anything, or press Listen and then Answer when a question is heard.")}
            </p>
          </div>
        )}
        {shown.map((m) => <Message key={m.id} message={m} />)}
        {stream && showStream && (
          <div className={ANSWER}>
            <Markdown text={stream.text} />
            <span className="ml-0.5 inline-block h-3.5 w-[2px] animate-pulse bg-white/70 align-middle" />
          </div>
        )}
        {busy && !stream && showStream && <p className="animate-pulse px-1 text-[11px] text-[var(--ink-3)]">{t("Thinking…")}</p>}
        </div>
      </div>

      {listening && heard && (
        <div className="flex items-center gap-1.5 border-t border-[var(--hairline)] px-2 py-1">
          <span className="min-w-0 flex-1 truncate text-[11px] text-white/50" title={heard}>
            <span className="mr-1 text-white/35">{t("Heard")}</span>
            {heard}
          </span>
          <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" disabled={busy} onClick={() => void api.invoke("chat:answer-last")} title={t("Answer the last thing heard")}>
            <MessageSquareReply className="h-3 w-3" /> {t("Answer")}
          </Button>
        </div>
      )}

      <ProviderBar />

      <form
        className="flex items-center gap-1 border-t border-[var(--hairline)] p-1.5"
        onSubmit={(e) => {
          e.preventDefault()
          send(input)
        }}
      >
        <Button type="button" variant="ghost" size="icon-sm" title={t("Analyze my screen")} disabled={busy} onClick={() => void api.invoke("chat:screenshot").catch(() => {})}>
          <Camera className="h-3.5 w-3.5" />
        </Button>
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={busy}
          placeholder={busy ? t("Waiting for reply…") : t("Type a message")}
          className="h-7 min-w-0 flex-1 rounded-md border border-white/[0.12] bg-white/5 px-2.5 text-[13px] text-white placeholder:text-white/35 focus:border-white/35 focus:outline-none"
        />
        <Button type="button" variant="ghost" size="icon-sm" onClick={() => api.invoke("chat:clear")} title={t("Clear conversation")} disabled={history.length === 0}>
          <Eraser className="h-3.5 w-3.5" />
        </Button>
        <Button type="submit" variant="primary" size="icon-sm" title={t("Send (Enter)")} disabled={busy || !input.trim()}>
          <SendHorizontal className="h-3.5 w-3.5" />
        </Button>
      </form>
    </>
  )
}

/**
 * What the answers come from: the user's own endpoint. No account, no plan, no limits — if a key is
 * connected it answers, and if it is not, this row is the one place that fixes that.
 */
function ProviderBar() {
  const [settings] = useSettings()
  const [plan] = usePlanView()
  const [ownKeyForm, setOwnKeyForm] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const keepRef = useRef<HTMLButtonElement>(null)
  const changeRef = useRef<HTMLButtonElement>(null)
  // The button that opened the form; closing the form gives focus back to it.
  const openerRef = useRef<HTMLElement | null>(null)
  // Opened from the tray; the pending flag covers a panel that wasn't loaded yet when the tray asked.
  useEffect(() => {
    void api.invoke("ownkey:pending").then((pending) => pending && setOwnKeyForm(true))
  }, [])
  useEvent("ownkey:open", () => {
    setOwnKeyForm(true)
    void api.invoke("ownkey:pending")
  })
  // Removing a key is destructive: ask first, Esc keeps it, and focus starts on Keep rather than Remove.
  useEffect(() => {
    if (!confirmRemove) return
    keepRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        setConfirmRemove(false)
        changeRef.current?.focus()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [confirmRemove])

  const host = settings?.ownKey ? hostOf(settings.ownKey.baseUrl) : ""
  const bar = settings?.ownKey?.hasKey ? (
    confirmRemove ? (
      <div
        role="alertdialog"
        aria-label={t("Remove this provider?")}
        className="flex items-center gap-2 border-t border-[var(--hairline)] bg-[var(--mac-red)]/10 px-3 py-1.5 text-[11px] text-white/80"
      >
        <span className="min-w-0 flex-1 leading-snug">{t("Remove the key for {host}? Answers stop until you connect another.", { host })}</span>
        <button ref={keepRef} type="button" className="btn-mac h-[24px]" onClick={() => setConfirmRemove(false)}>
          {t("Keep")}
        </button>
        <button
          type="button"
          className="btn-mac h-[24px] text-[var(--mac-red)]"
          onClick={() => {
            setConfirmRemove(false)
            void api.invoke("ownkey:clear").catch(() => {})
          }}
        >
          {t("Remove")}
        </button>
      </div>
    ) : (
      <div className="flex items-center gap-1.5 border-t border-[var(--hairline)] px-3 py-1.5 text-[11px] text-[var(--ink-3)]">
        <KeyRound className="h-3 w-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate" title={settings.ownKey.baseUrl}>
          {t("{model} at {host}", { model: settings.ownKey.model, host })}
        </span>
        <button ref={changeRef} type="button" className="font-medium text-[var(--mac-blue)] hover:text-white" onClick={() => setOwnKeyForm(true)}>
          {t("Change")}
        </button>
        <button type="button" className="font-medium text-[var(--ink-3)] hover:text-white" onClick={() => setConfirmRemove(true)}>
          {t("Remove")}
        </button>
      </div>
    )
  ) : onPlan(plan) ? (
    <PlanFooter view={plan} onOwnKey={() => setOwnKeyForm(true)} />
  ) : (
    <div className="flex items-center gap-2 border-t border-[var(--hairline)] bg-[var(--mac-blue)]/10 px-3 py-1.5 text-[11.5px] text-white/80">
      <span className="min-w-0 flex-1 leading-snug">{t("Connect a provider to get answers.")}</span>
      <button
        type="button"
        className="btn-mac btn-mac-primary h-[24px]"
        onClick={(e) => {
          openerRef.current = e.currentTarget
          setOwnKeyForm(true)
        }}
      >
        {t("Add a key")}
      </button>
    </div>
  )

  // The row stays mounted while the form is open, so closing the form can give focus back to the button
  // that opened it rather than dropping focus on the document.
  return (
    <>
      {bar}
      {ownKeyForm && <OwnKeyForm current={settings?.ownKey ?? null} opener={openerRef} onClose={() => setOwnKeyForm(false)} />}
    </>
  )
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** IPC rejections arrive as "Error invoking remote method '…': Error: <message>". */
function invokeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")
}

/**
 * Answers from your own OpenAI-compatible endpoint instead of Meetmax's server: no account, no limits.
 * The model list loads from the endpoint when it offers one; Save checks everything with one tiny request.
 */
function OwnKeyForm({
  current,
  onClose,
  opener
}: {
  current: OwnKeyView | null
  onClose: () => void
  /** The control that opened the form, so closing it puts focus back there. */
  opener?: { current: HTMLElement | null }
}) {
  const savedHost = current ? hostOf(current.baseUrl) : ""
  const urlRef = useRef<HTMLInputElement>(null)
  const keyRef = useRef<HTMLInputElement>(null)
  const wasFocused = useRef<Element | null>(typeof document === "undefined" ? null : document.activeElement)
  const [provider, setProvider] = useState<string>(() => OWN_KEY_PRESETS.find((p) => current && hostOf(p.baseUrl) === savedHost)?.label ?? "custom")
  const [baseUrl, setBaseUrl] = useState<string>(current?.baseUrl ?? OWN_KEY_PRESETS[0].baseUrl)
  const [key, setKey] = useState("")
  const [model, setModel] = useState(current?.model ?? "")
  const [models, setModels] = useState<string[]>([])
  const [note, setNote] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const keepsSavedKey = Boolean(current?.hasKey && current.baseUrl === baseUrl.trim().replace(/\/+$/, ""))

  const loadModels = async (url = baseUrl, apiKey = key) => {
    if (!/^https?:\/\/\S+/i.test(url.trim())) return
    setLoading(true)
    setNote(null)
    try {
      const list = await api.invoke("ownkey:models", { baseUrl: url, key: apiKey })
      setModels(list)
      setNote(list.length ? null : t("This endpoint lists no models: type the model name."))
    } catch (err) {
      setModels([])
      setNote(invokeError(err))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    if (current) void loadModels()
  }, [])
  // A dialog opens onto the field people came to fill in, and gives focus back where it was when it closes.
  useEffect(() => {
    ;(current?.hasKey ? keyRef.current : urlRef.current)?.focus()
    return () => {
      const previous = opener?.current ?? wasFocused.current
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.invoke("ownkey:save", { baseUrl, key, model })
      onClose()
    } catch (err) {
      setError(invokeError(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      role="dialog"
      aria-modal="false"
      aria-labelledby="provider-form-title"
      className="border-t border-[var(--hairline)] bg-white/[0.03] px-3 py-2.5"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
      onKeyDown={(e) => {
        // Esc is the way out of a dialog; it must not reach the panel and close something else as well.
        if (e.key === "Escape") {
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="mb-2 flex items-center gap-1.5">
        <KeyRound className="h-3 w-3 text-[var(--ink-3)]" />
        <span id="provider-form-title" className="text-[12px] font-medium text-[var(--ink)]">{t("Connect a provider")}</span>
        <button type="button" className="ml-auto text-[11px] text-[var(--ink-3)] hover:text-white" onClick={onClose}>
          {t("Cancel")}
        </button>
      </div>

      <div className="group divide-y divide-white/[0.06]">
        <label className="row cursor-pointer">
          <span className="w-[74px] shrink-0 text-[var(--ink-2)]">{t("Provider")}</span>
          <select
            className="field min-w-0 flex-1"
            value={provider}
            aria-label={t("Provider")}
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
          <span className="w-[74px] shrink-0 text-[var(--ink-2)]">{t("API address")}</span>
          <input
            ref={urlRef}
            className="field min-w-0 flex-1"
            value={baseUrl}
            spellCheck={false}
            placeholder="https://api.example.com/v1"
            aria-label={t("API address")}
            onChange={(e) => {
              setBaseUrl(e.target.value)
              setProvider("custom")
            }}
            onBlur={() => void loadModels()}
          />
        </label>

        <label className="row cursor-pointer">
          <span className="w-[74px] shrink-0 text-[var(--ink-2)]">{t("API key")}</span>
          <input
            ref={keyRef}
            className="field min-w-0 flex-1"
            type="password"
            value={key}
            autoComplete="off"
            spellCheck={false}
            placeholder={keepsSavedKey ? t("Saved — leave empty to keep it") : "sk-…"}
            aria-label={t("API key")}
            onChange={(e) => setKey(e.target.value)}
          />
        </label>

        <label className="row cursor-pointer">
          <span className="w-[74px] shrink-0 text-[var(--ink-2)]">{t("Model")}</span>
          <input
            className="field min-w-0 flex-1"
            value={model}
            spellCheck={false}
            list="own-key-models"
            placeholder={loading ? t("Loading…") : "gpt-4o-mini"}
            aria-label={t("Model")}
            onChange={(e) => setModel(e.target.value)}
          />
          <datalist id="own-key-models">
            {models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </label>
      </div>

      <div className="mt-2 flex items-center gap-2">
        <span className="min-w-0 flex-1 text-[10.5px] leading-snug text-[var(--ink-3)]">
          {error ? <span className="text-amber-200">{error}</span> : (note ?? t("The key is stored encrypted on this computer and is never sent anywhere else."))}
        </span>
        <button type="button" className="btn-mac h-[24px]" disabled={loading} onClick={() => void loadModels()}>
          {t("Load models")}
        </button>
        <button type="submit" className="btn-mac btn-mac-primary h-[24px]" disabled={saving || !model.trim()}>
          {saving ? t("Checking…") : t("Connect")}
        </button>
      </div>
    </form>
  )
}

const ANSWER = "rounded-lg bg-[#132238] px-3 py-2 ring-1 ring-inset ring-sky-300/10"

interface QuestionThread {
  id: string
  question: string
  items: ChatMessage[]
  answers: number
}

/** Split the conversation into one thread per question: heard or typed, with the answers after it. */
function groupThreads(history: ChatMessage[]): QuestionThread[] {
  const threads: QuestionThread[] = []
  for (const m of history) {
    const asks = m.role === "user" && (m.kind === "text" || m.kind === "auto")
    if (asks || threads.length === 0) {
      const question = asks ? m.text.trim() : ""
      threads.push({ id: m.id, question, items: asks ? [] : [m], answers: 0 })
      if (!asks) continue
    }
    const thread = threads[threads.length - 1]
    thread.items.push(m)
    if (m.role === "assistant" && m.kind !== "error") thread.answers += 1
  }
  return threads.filter((x) => x.question)
}

function Message({ message }: { message: ChatMessage }) {
  const [copied, setCopied] = useState(false)
  if (message.role === "user") {
    if (message.kind === "auto") {
      return (
        <p className="selectable px-1 pt-1 text-[11.5px] leading-snug text-[var(--ink-2)]">
          <span className="mr-1.5 text-[10.5px] font-medium text-white/35">{t("Heard")}</span>
          {message.text}
        </p>
      )
    }
    return <p className="selectable ml-10 rounded-lg bg-white/[0.08] px-3 py-1.5 text-[12.5px] text-[var(--ink)]">{message.text}</p>
  }
  const copy = async () => {
    if (await copyText(markdownToPlain(message.text))) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    }
  }
  return (
    <div className={cn("group relative", message.kind === "error" ? "rounded-lg bg-rose-500/15 px-3 py-2 text-rose-200" : ANSWER)}>
      {message.kind === "screenshot" && <div className="mb-0.5 flex items-center gap-1 text-[10.5px] text-sky-200/50"><Camera className="h-3 w-3" /> {t("Screen")}</div>}
      {message.kind === "error" ? <p className="selectable text-[12.5px]">{message.text}</p> : <Markdown text={message.text} />}
      {message.kind !== "error" && (
        <button
          type="button"
          onClick={copy}
          title={t("Copy")}
          className="absolute right-1 top-1 rounded p-1 text-white/40 opacity-0 transition-opacity hover:bg-white/10 hover:text-white group-hover:opacity-100"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-300" /> : <Copy className="h-3 w-3" />}
        </button>
      )}
    </div>
  )
}

interface Turn {
  side: "you" | "them" | "other"
  label: string
  texts: string[]
}

/** Speaker labels stay English as data (the model and saved meetings read them); translate them on screen. */
function speakerText(label: string): string {
  const numbered = label.match(/^Speaker (\d+)$/)
  return numbered ? t("Speaker {n}", { n: numbered[1] }) : t(label)
}

/** Consecutive lines from the same side become one turn, like a chat. */
function toTurns(lines: TranscriptLine[]): Turn[] {
  const turns: Turn[] = []
  for (const l of lines) {
    const side = l.channel ?? "other"
    const label = segmentLabel(l) || ""
    const last = turns[turns.length - 1]
    if (last && last.side === side && last.label === label) last.texts.push(l.text)
    else turns.push({ side, label, texts: [l.text] })
  }
  return turns
}

function Transcript(props: {
  status: string
  connected: boolean
  source: AudioSource
  notice: string | null
  lines: TranscriptLine[]
  interim: Interim
  onSource: (s: AudioSource) => void
  deviceId: string
  onDevice: (id: string) => void
  /** Suggested questions while listening; off sends nothing to the AI for them. */
  suggestions: boolean
  onSuggestions: (on: boolean) => void
  onStart: () => void
}) {
  const { onStart, status, connected, source, notice, lines, interim, onSource, deviceId, onDevice, suggestions, onSuggestions } = props
  const ref = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState(false)
  const live = [interim.them, interim.you, interim.other].filter(Boolean).join(" ")
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight })
  }, [lines.length, live])

  const turns = toTurns(lines)
  const text = turns.map((turn) => (turn.label ? `${speakerText(turn.label)}: ${turn.texts.join(" ")}` : turn.texts.join(" "))).join("\n")
  const copy = async () => {
    if (await copyText(text)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    }
  }

  return (
    <>
      {notice && <div className="mx-2 mt-1.5 rounded-md border border-amber-400/25 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-200">{notice}</div>}
      {status === "idle" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
          <p className="text-[11.5px] text-white/50">{t("The live transcript shows here while listening.")}</p>
          <Button variant="primary" size="sm" onClick={onStart}>
            <Mic className="h-3.5 w-3.5" /> {t("Start listening")}
          </Button>
        </div>
      ) : (
        <div ref={ref} className="scroll selectable min-h-0 flex-1 space-y-2 px-2.5 py-2 text-[12.5px] leading-relaxed">
          {turns.map((turn, i) => <TurnView key={i} turn={turn} />)}
          {(["them", "other", "you"] as const).map((side) => {
            const words = interim[side]
            return words ? <TurnView key={`live-${side}`} turn={{ side, label: "", texts: [words] }} live /> : null
          })}
          {!text && !live && <p className="text-white/40">{connected ? t("Listening…") : t("Starting…")}</p>}
        </div>
      )}
      <div className="flex items-center gap-1 border-t border-[var(--hairline)] p-1.5">
        <Select value={source} onChange={(e) => onSource(e.target.value as AudioSource)} className="h-7 min-w-0 flex-1 bg-black/30 px-2 py-0 text-[11px]" title={t("What to transcribe")} aria-label={t("What to transcribe")}>
          {(Object.keys(AUDIO_SOURCE_LABELS) as AudioSource[]).map((s) => <option key={s} value={s}>{t(AUDIO_SOURCE_LABELS[s])}</option>)}
        </Select>
        {source !== "system" && <MicPicker value={deviceId} onChange={onDevice} />}
        <label
          className="flex shrink-0 cursor-pointer items-center gap-1.5 px-1.5 text-[11px] text-[var(--ink-2)]"
          title={t("Suggested questions while listening. Off: just the transcript, nothing is sent to the AI for suggestions.")}
        >
          {t("Suggestions")}
          <Toggle size="sm" checked={suggestions} onChange={onSuggestions} label={t("Suggested questions")} />
        </label>
        <Button variant="ghost" size="icon-sm" onClick={copy} disabled={!text} title={t("Copy transcript")}>
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
        </Button>
      </div>
    </>
  )
}

const PICK = "h-7 w-[190px] shrink-0 bg-black/30 px-2 py-0 text-[11.5px]"

/**
 * What changes from one meeting to the next, laid out the way System Settings groups its rows: a section
 * label, one rounded card, hairlines between rows, the control on the right.
 */
/**
 * Meeting notes do not need to be fast, so an own-key user can send them to a more accurate model on the
 * same endpoint. Empty keeps today's behaviour: the answer model does everything.
 */
function NotesModelRow({ value, answerModel, onChange }: { value: string; answerModel: string; onChange: (model: string) => void }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => {
    const next = draft.trim()
    if (next !== value) onChange(next)
  }
  return (
    <SettingRow label={t("Notes model")} hint={t("Model for end-of-meeting notes. Empty: the answer model.")}>
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur()
          if (e.key === "Escape") setDraft(value)
        }}
        placeholder={answerModel}
        aria-label={t("Notes model")}
        spellCheck={false}
        className="h-7 w-[150px] min-w-0 rounded-md border border-white/[0.12] bg-black/30 px-2 text-[11px] text-white placeholder:text-white/35 focus:border-white/35 focus:outline-none"
      />
    </SettingRow>
  )
}

function SettingsTab({ settings, update }: { settings: SettingsView; update: (patch: Partial<SettingsView>) => Promise<void> }) {
  const key = settings.ownKey
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="scroll min-h-0 flex-1 space-y-4 px-3 py-3">
        <section>
          <div className="section">{t("Answers")}</div>
          <div className="group">
            <div className="row">
              <div className="min-w-0 flex-1">
                <div className="truncate">{t("Provider")}</div>
                <p className="row-hint truncate" title={key?.baseUrl}>
                  {key?.hasKey ? `${key.model} · ${hostOf(key.baseUrl)}` : t("No key connected")}
                </p>
              </div>
              <button
                type="button"
                className="btn-mac"
                onClick={() => void api.invoke("ownkey:request")}
              >
                {key?.hasKey ? t("Change…") : t("Connect…")}
              </button>
            </div>
            {key?.hasKey && <NotesModelRow value={settings.notesModel} answerModel={key.model} onChange={(m) => void update({ notesModel: m })} />}
            <SettingRow label={t("Auto-answer")} hint={t("Answers questions heard in the meeting by itself.")}>
              <Select value={settings.autoAnswer} onChange={(e) => void update({ autoAnswer: e.target.value as AutoAnswerMode })} className={PICK} aria-label={t("Auto-answer")}>
                {(Object.keys(AUTO_ANSWER_LABELS) as AutoAnswerMode[]).map((m) => <option key={m} value={m}>{t(AUTO_ANSWER_LABELS[m])}</option>)}
              </Select>
            </SettingRow>
            <SettingRow label={t("Answer length")}>
              <Select value={settings.answerLength} onChange={(e) => void update({ answerLength: e.target.value as AnswerLength })} className={PICK} aria-label={t("Answer length")}>
                {(Object.keys(ANSWER_LENGTHS) as AnswerLength[]).map((l) => <option key={l} value={l}>{t(ANSWER_LENGTHS[l].label)}</option>)}
              </Select>
            </SettingRow>
            <SettingRow label={t("Answer language")} hint={t("For answers and the meeting report.")}>
              <Select value={settings.outputLanguage} onChange={(e) => void update({ outputLanguage: e.target.value as LanguageCode })} className={PICK} aria-label={t("Answer language")}>
                {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
              </Select>
            </SettingRow>
            <SettingRow label={t("Suggested questions")} hint={t("Off: just the transcript, nothing is sent to the AI for them.")}>
              <Toggle checked={settings.suggestions} onChange={(on) => void update({ suggestions: on })} label={t("Suggested questions")} />
            </SettingRow>
          </div>
        </section>

        <section>
          <div className="section">{t("Meeting")}</div>
          <div className="group">
            <SettingRow label={t("Meeting language")} hint={t("The language spoken in the meeting.")}>
              <Select value={settings.audioLanguage} onChange={(e) => void update({ audioLanguage: e.target.value as LanguageCode })} className={PICK} aria-label={t("Meeting language")}>
                {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
              </Select>
            </SettingRow>
            <SettingRow label={t("Audio source")} hint={t("System audio is the call; the microphone is you.")}>
              <Select value={settings.audioSource} onChange={(e) => void update({ audioSource: e.target.value as AudioSource })} className={PICK} aria-label={t("Audio source")}>
                {(Object.keys(AUDIO_SOURCE_LABELS) as AudioSource[]).map((s) => <option key={s} value={s}>{t(AUDIO_SOURCE_LABELS[s])}</option>)}
              </Select>
            </SettingRow>
            {settings.audioSource !== "system" && (
              <SettingRow label={t("Microphone")}>
                <MicPicker value={settings.audioDeviceId} onChange={(id) => void update({ audioDeviceId: id })} className={PICK} />
              </SettingRow>
            )}
            <SettingRow label={t("Keep meetings on this computer")} hint={t("Everything stays local: transcripts and notes are files you own.")}>
              <Toggle checked={settings.keepMeetingsLocal} onChange={(on) => void update({ keepMeetingsLocal: on })} label={t("Keep meetings on this computer")} />
            </SettingRow>
            <SettingRow label={t("Track requests")} hint={t("After each meeting, notes what the other person asked you to do and keeps the list across meetings.")}>
              <Toggle checked={settings.requestTracking} onChange={(on) => void update({ requestTracking: on })} label={t("Track requests")} />
            </SettingRow>
            <SettingRow
              label={t("Keep a recording of each meeting")}
              hint={t("Saves the call audio (both sides) on this computer so you can replay it from its project. Off by default. Tell the people on the call before you record them.")}
            >
              <Toggle checked={settings.keepAudio} onChange={(on) => void update({ keepAudio: on })} label={t("Keep a recording of each meeting")} />
            </SettingRow>
            <SettingRow label={t("Stealth mode")} hint={t("Hidden from screen sharing, recordings and screenshots.")}>
              <Toggle checked={settings.stealth} onChange={(on) => void update({ stealth: on })} label={t("Stealth mode")} />
            </SettingRow>
          </div>
        </section>

        <PlanSection />

        <section>
          <div className="section">{t("Voice")}</div>
          <div className="group">
            <VoiceSection
              match={settings.voiceMatch}
              sendToAgents={settings.voiceSendToAgents}
              // The voice channel writes the same voiceMatch setting and starts a first build when
              // nothing has been learned yet; the switch itself still follows the saved setting.
              onMatch={(on) => void api.invoke("voice:set-enabled", on).catch(() => {})}
              onSendToAgents={(on) => void update({ voiceSendToAgents: on })}
            />
          </div>
        </section>

        <section>
          <div className="section">{t("Agents")}</div>
          <div className="group">
            <AgentsSection enabled={settings.bridgeEnabled} onEnabledChange={(on) => void update({ bridgeEnabled: on })} />
          </div>
        </section>
      </div>
      <div className="flex items-center gap-2 border-t border-[var(--hairline)] px-3 py-1.5">
        <button type="button" className="tb h-6 text-[11px]" onClick={() => void api.invoke("transcripts:reveal")} title={t("Every session is saved as a text file in Documents/Meetmax.")}>
          <FolderOpen className="h-3 w-3" /> {t("Saved transcripts")}
        </button>
        <span className="min-w-0 flex-1 truncate text-right text-[10.5px] text-[var(--ink-3)]" title={`Meetmax ${settings.version}`}>Meetmax {settings.version}</span>
      </div>
    </div>
  )
}

function SettingRow({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="row">
      <div className="min-w-0 flex-1">
        <div className="truncate" title={label}>{label}</div>
        {hint && <p className="row-hint line-clamp-2">{hint}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

/** The microphone to listen with; the list is read again whenever it is opened, so new devices show up. */
function MicPicker({ value, onChange, className }: { value: string; onChange: (id: string) => void; className?: string }) {
  const [devices, setDevices] = useState<AudioInputDevice[]>([])
  const refresh = () => void listAudioInputs().then(setDevices).catch(() => setDevices([]))
  useEffect(refresh, [])
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)} onFocus={refresh} className={className ?? "h-7 min-w-0 flex-1 bg-black/30 px-2 py-0 text-[11px]"} title={t("Microphone")} aria-label={t("Microphone")}>
      <option value="">{t("Default microphone")}</option>
      {devices.map((d) => (
        <option key={d.id} value={d.id}>
          {d.isMonitor ? t("{label} (system audio)", { label: d.label }) : d.label}
        </option>
      ))}
      {value && !devices.some((d) => d.id === value) && <option value={value}>{t("Previously selected device (unplugged)")}</option>}
    </Select>
  )
}

/** The other side on the left, you on the right; unlabelled (cloud) speakers on the left with their label. */
function TurnView({ turn, live }: { turn: Turn; live?: boolean }) {
  const mine = turn.side === "you"
  return (
    <div className={cn("flex flex-col", mine ? "items-end" : "items-start")}>
      {turn.label && <span className="mb-0.5 px-1 text-[10.5px] font-medium text-white/40">{speakerText(turn.label)}</span>}
      <div
        className={cn(
          "max-w-[88%] space-y-1 rounded-lg px-2.5 py-1.5",
          mine ? "rounded-br-sm bg-sky-500/15 text-sky-50/90" : "rounded-bl-sm bg-white/[0.06] text-[var(--ink)]",
          live && "italic opacity-70"
        )}
      >
        {turn.texts.map((line, i) => <p key={i}>{line}</p>)}
      </div>
    </div>
  )
}

/** Microphone and system-audio meters; dimmed when that source is not captured. */
function Levels({ levels }: { levels: AudioLevels }) {
  return (
    <div className="mr-1 flex items-center gap-2">
      <Meter icon={<Mic className="h-3 w-3" />} level={levels.microphone} title={t("Microphone")} />
      <Meter icon={<Volume2 className="h-3 w-3" />} level={levels.system} title={t("System audio")} />
    </div>
  )
}

function Meter({ icon, level, title }: { icon: React.ReactNode; level: number | null; title: string }) {
  const active = level !== null
  const pct = Math.round((level ?? 0) * 100)
  return (
    <div className={cn("flex items-center gap-1", active ? "text-white/70" : "text-white/25")} title={active ? `${title}: ${pct}%` : t("{title}: not captured", { title })}>
      {icon}
      <div className="h-1 w-9 overflow-hidden rounded-full bg-white/10">
        <div className={cn("h-full rounded-full transition-[width] duration-100", pct > 70 ? "bg-rose-400" : "bg-emerald-400")} style={{ width: `${active ? Math.max(pct, 2) : 0}%` }} />
      </div>
    </div>
  )
}
