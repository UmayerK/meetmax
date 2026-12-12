import { useEffect, useRef, useState } from "react"
import { Camera, Captions, Check, EyeOff, FolderGit2, MessageSquare, Mic, Pause, Play, Power, Settings, X } from "lucide-react"
import { DEFAULT_SHORTCUTS } from "@shared/types"
import { t } from "@shared/i18n"
import { api, shortcutLabel } from "@/lib/api"
import { useElapsed, useEvent, useFitWindow, useSessionState, useSettings, useWindowsState } from "@/lib/hooks"
import type { PanelTab, UpdateState } from "@shared/types"
import { cn } from "@/lib/utils"

/**
 * The floating toolbar: one translucent capsule, the way a macOS toolbar groups its controls, with a real
 * primary button for the one action that matters. Nothing else hangs off it — the panel does the rest.
 */
export function MainWindow() {
  const ref = useFitWindow<HTMLDivElement>()
  const session = useSessionState()
  const windows = useWindowsState()
  const [settings] = useSettings()
  const KEYS = settings?.shortcuts ?? DEFAULT_SHORTCUTS
  const elapsed = useElapsed(session.startedAt)
  const [error, setError] = useState<string | null>(null)
  const [update, setUpdate] = useState<UpdateState | null>(null)
  // Discarding a meeting throws away its transcript, so the X asks first in a small dialog.
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const keepRef = useRef<HTMLButtonElement>(null)
  const discardRef = useRef<HTMLButtonElement>(null)
  useEvent("update:state", setUpdate)
  const updateNotice =
    update?.status === "installing"
      ? t("Updating Meetmax to {version}…", { version: update.version ?? "" })
      : update?.status === "needs-move"
        ? t("Move Meetmax to the Applications folder to get updates.")
        : null

  const run = async (action: () => Promise<unknown>) => {
    try {
      setError(null)
      await action()
    } catch (err) {
      setError((err as Error).message)
      setTimeout(() => setError(null), 6000)
    }
  }

  const listen = () =>
    run(async () => {
      // The panel asks which project this meeting is for; it starts listening once that is answered.
      await api.invoke("session:pick")
    })
  const finish = () =>
    run(async () => {
      // Every finished session becomes a meeting and a .txt in Documents/Meetmax.
      const meeting = await api.invoke("session:finish")
      if (meeting) await api.invoke("transcripts:reveal")
    })
  const screenshot = () =>
    run(async () => {
      await api.invoke("panel:show", "answers")
      await api.invoke("chat:screenshot")
    })
  const showing = (tab: PanelTab) => windows.chat && windows.panelTab === tab

  useEffect(() => {
    if (!confirmDiscard) return
    keepRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        setConfirmDiscard(false)
        discardRef.current?.focus()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [confirmDiscard])
  // A meeting that ends or is cancelled some other way takes the question with it.
  useEffect(() => {
    if (session.status === "idle") setConfirmDiscard(false)
  }, [session.status])

  const live = session.status === "recording"
  const paused = session.status === "paused"
  const connecting = session.status === "connecting"

  return (
    <div ref={ref} className="relative inline-block p-1.5">
      <div className="surface-toolbar drag flex h-[38px] items-center gap-1 px-1.5">
        <Grip />

        {session.status === "idle" ? (
          <button
            type="button"
            className="tb tb-primary"
            onClick={listen}
            title={t("Start listening ({shortcut})", { shortcut: shortcutLabel(KEYS.listen) })}
            aria-label={t("Start listening")}
          >
            <Mic className="h-[13px] w-[13px]" />
            {t("Listen")}
          </button>
        ) : (
          <>
            {/* The timer doubles as the live-transcript toggle: closing that window must not strand the session. */}
            <button
              type="button"
              className={cn("tb gap-1.5 tabular-nums")}
              data-active={showing("transcript")}
              onClick={() => api.invoke("panel:toggle", "transcript")}
              title={showing("transcript") ? t("Hide the live transcript") : t("Show the live transcript")}
            >
              <Dot live={live} paused={paused} connecting={connecting} />
              <span className={cn("text-[11.5px] font-semibold", live ? "text-white" : "text-white/70")}>{elapsed}</span>
              <Captions className="h-[14px] w-[14px] opacity-70" />
            </button>
            {live && (
              <button type="button" className="tb" onClick={() => run(() => api.invoke("session:pause"))} title={t("Pause")} aria-label={t("Pause")}>
                <Pause className="h-[15px] w-[15px]" />
              </button>
            )}
            {paused && (
              <button type="button" className="tb" onClick={() => run(() => api.invoke("session:resume"))} title={t("Resume")} aria-label={t("Resume")}>
                <Play className="h-[15px] w-[15px]" />
              </button>
            )}
            <button
              type="button"
              className="tb text-[var(--mac-green)] hover:text-[var(--mac-green)]"
              onClick={finish}
              title={t("Finish and save meeting")}
              aria-label={t("Finish and save meeting")}
            >
              <Check className="h-[15px] w-[15px]" />
            </button>
            <button
              ref={discardRef}
              type="button"
              className="tb"
              aria-haspopup="dialog"
              aria-expanded={confirmDiscard}
              onClick={() => setConfirmDiscard(true)}
              title={t("Discard session")}
              aria-label={t("Discard session")}
            >
              <X className="h-[15px] w-[15px]" />
            </button>
          </>
        )}

        <Sep />

        <button
          type="button"
          className="tb"
          data-active={showing("answers")}
          onClick={() => api.invoke("panel:toggle", "answers")}
          title={t("Answers and chat ({shortcut})", { shortcut: shortcutLabel(KEYS.chat) })}
          aria-label={t("Answers and chat")}
        >
          <MessageSquare className="h-[15px] w-[15px]" />
        </button>
        <button
          type="button"
          className="tb"
          onClick={screenshot}
          title={t("Analyze screen ({shortcut})", { shortcut: shortcutLabel(KEYS.screenshot) })}
          aria-label={t("Analyze screen")}
        >
          <Camera className="h-[15px] w-[15px]" />
        </button>
        <button
          type="button"
          className="tb"
          data-active={showing("projects")}
          onClick={() => api.invoke("panel:toggle", "projects")}
          title={t("Projects: what each meeting asked of you, and where things stand")}
          aria-label={t("Projects")}
        >
          <FolderGit2 className="h-[15px] w-[15px]" />
        </button>
        <button
          type="button"
          className="tb"
          data-active={showing("settings")}
          onClick={() => api.invoke("panel:toggle", "settings")}
          title={t("Settings")}
          aria-label={t("Settings")}
        >
          <Settings className="h-[15px] w-[15px]" />
        </button>

        <Sep />

        <button
          type="button"
          className="tb"
          onClick={() => api.invoke("windows:toggle-all")}
          title={t("Hide all windows ({shortcut})", { shortcut: shortcutLabel(KEYS.toggleAll) })}
          aria-label={t("Hide all windows")}
        >
          <EyeOff className="h-[15px] w-[15px]" />
        </button>
        <button
          type="button"
          className="tb hover:bg-[var(--mac-red)]/20 hover:text-[var(--mac-red)]"
          onClick={() => api.invoke("app:sleep")}
          title={t("Close the windows. The meeting keeps recording.")}
          aria-label={t("Close the windows")}
        >
          <Power className="h-[15px] w-[15px]" />
        </button>
        <Grip />
      </div>
      {confirmDiscard && (
        <div
          role="alertdialog"
          aria-modal="false"
          aria-label={t("Discard this meeting?")}
          className="ml-auto mt-1.5 w-[252px] rounded-xl border border-[var(--hairline-strong)] bg-[var(--surface-solid)] p-3 shadow-2xl"
        >
          <p className="text-[12.5px] font-medium text-[var(--ink)]">{t("Discard this meeting?")}</p>
          <p className="mt-1 text-[11px] leading-snug text-[var(--ink-2)]">{t("The transcript is thrown away. Saving it takes one click instead.")}</p>
          <div className="mt-2.5 flex justify-end gap-1.5">
            <button ref={keepRef} type="button" className="btn-mac h-[26px]" onClick={() => setConfirmDiscard(false)}>
              {t("Keep meeting")}
            </button>
            <button
              type="button"
              className="btn-mac h-[26px] bg-[var(--mac-red)]/90 text-white hover:bg-[var(--mac-red)]"
              onClick={() => {
                setConfirmDiscard(false)
                void run(() => api.invoke("session:cancel"))
              }}
            >
              {t("Discard")}
            </button>
          </div>
        </div>
      )}
      {(error || session.notice || updateNotice) && (
        <div className="mt-1.5 max-w-[520px] truncate rounded-lg border border-white/10 bg-black/85 px-3 py-1 text-[11.5px] text-amber-200 shadow-lg">
          {error ?? session.notice ?? updateNotice}
        </div>
      )}
    </div>
  )
}

/** A faint handle at each end of the toolbar: a spot to drag it by that is never a button. */
function Grip() {
  return (
    <span aria-hidden className="grid h-6 w-2.5 shrink-0 grid-cols-2 content-center justify-items-center gap-y-[3px] opacity-20">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <i key={i} className="block h-[2px] w-[2px] rounded-full bg-white" />
      ))}
    </span>
  )
}

function Sep() {
  return <span className="tb-sep" aria-hidden />
}

/** The recording indicator: a filled dot that only moves when it means something. */
function Dot({ live, paused, connecting }: { live: boolean; paused: boolean; connecting: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "block h-[7px] w-[7px] rounded-full",
        live && "bg-[var(--mac-red)] animate-pulse",
        paused && "bg-[var(--mac-amber)]",
        connecting && "bg-[var(--mac-blue)] animate-pulse",
        !live && !paused && !connecting && "bg-white/40"
      )}
    />
  )
}
