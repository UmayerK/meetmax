import { useEffect, useState } from "react"
import { ChevronDown, ChevronRight, FolderOpen, X } from "lucide-react"
import { t } from "@shared/i18n"
import { api } from "@/lib/api"
import { formatDuration } from "@/lib/format"
import { cn } from "@/lib/utils"
import type { TimelineCall, TimelineProject } from "./model"

interface Props {
  project: TimelineProject
  call: TimelineCall
  projects: TimelineProject[]
  onClose: () => void
  onMoved: () => void
}

function AudioRow({ call }: { call: TimelineCall }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    setSrc(null)
    if (!call.hasAudio) return
    let live = true
    void api.invoke("meetings:audio", call.meetingId).then((url) => live && setSrc(url)).catch(() => {})
    return () => {
      live = false
    }
  }, [call.meetingId, call.hasAudio])
  if (!call.hasAudio) {
    return <div className="text-[11px] text-[var(--ink-3)]">{t("No recording. Turn on Keep a recording of each meeting in Settings.")}</div>
  }
  return (
    <div className="flex items-center gap-2">
      {src ? <audio controls preload="none" src={src} className="h-8 min-w-0 flex-1" /> : <span className="flex-1 text-[11px] text-[var(--ink-3)]">{t("Loading…")}</span>}
      <button
        type="button"
        onClick={() => void api.invoke("meetings:reveal-audio", call.meetingId).catch(() => {})}
        className="flex shrink-0 items-center gap-1 rounded bg-white/10 px-2 py-1 text-[11px] text-white hover:bg-white/15"
      >
        <FolderOpen className="h-3 w-3" /> {t("Show file")}
      </button>
    </div>
  )
}

export function CallDetail({ project, call, projects, onClose, onMoved }: Props) {
  const [showTranscript, setShowTranscript] = useState(false)
  useEffect(() => setShowTranscript(false), [call.meetingId])
  const date = new Date(call.startTime).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
  const lines = call.transcript ?? []
  const move = async (value: string) => {
    await api.invoke("projects:assign-meeting", call.meetingId, value || null).catch(() => false)
    onMoved()
  }
  return (
    <section className="border-t border-[var(--hairline)] px-3 py-2.5" aria-label={call.title || t("Untitled call")}>
      <div className="flex items-start gap-2">
        <span className="mt-[5px] h-2 w-2 shrink-0 rounded-full" style={{ background: project.color, boxShadow: `0 0 8px ${project.color}` }} />
        <div className="min-w-0 flex-1">
          <div className="break-words text-[13px] font-medium leading-snug text-[var(--ink)]">{call.title || t("Untitled call")}</div>
          <div className="text-[10.5px] text-[var(--ink-3)]">
            {date}
            {call.duration > 0 && ` · ${formatDuration(call.duration)}`}
          </div>
        </div>
        <button type="button" onClick={onClose} aria-label={t("Close")} className="shrink-0 rounded p-1 text-[var(--ink-3)] hover:bg-white/10 hover:text-white">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {call.summary && <p className="mt-2 text-[11.5px] leading-relaxed text-[var(--ink-2)]">{call.summary}</p>}

      <div className="section mt-3">{t("Deliverables")}</div>
      {call.asks.length === 0 ? (
        <div className="text-[11.5px] text-[var(--ink-3)]">{t("Nothing was asked of you in this call.")}</div>
      ) : (
        <ul className="space-y-1">
          {call.asks.map((a) => (
            <li key={a.id} className="flex items-start gap-2 text-[11.5px] leading-snug">
              <span
                className={cn("mt-[3px] h-[9px] w-[9px] shrink-0 rounded-full border", a.status === "done" ? "border-emerald-400/70 bg-emerald-400/30" : a.status === "dropped" ? "border-white/20" : "border-white/50")}
              />
              <span className={cn("min-w-0 flex-1 break-words", a.status === "open" ? "text-[var(--ink)]" : "text-[var(--ink-3)] line-through decoration-white/20")}>{a.text}</span>
              <span className="shrink-0 text-[10px] text-[var(--ink-3)]">
                {a.status === "open" ? t("open") : a.status === "done" ? t("done") : t("dropped")}
                {a.due && <span className="ml-1 text-amber-200/90">{t("due {when}", { when: a.due })}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}

      {call.decisions.length > 0 && (
        <>
          <div className="section mt-3">{t("Decisions")}</div>
          <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] leading-snug text-[var(--ink-2)]">
            {call.decisions.map((d, i) => (
              <li key={i} className="break-words">{d}</li>
            ))}
          </ul>
        </>
      )}

      <div className="section mt-3">{t("Audio")}</div>
      <AudioRow call={call} />

      <button
        type="button"
        onClick={() => setShowTranscript((v) => !v)}
        aria-expanded={showTranscript}
        className="mt-3 flex items-center gap-1 text-[10.5px] font-medium uppercase tracking-wide text-[var(--ink-3)] hover:text-white"
      >
        {showTranscript ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        {t("Transcript")} {lines.length > 0 && <span className="normal-case opacity-70">({lines.length})</span>}
      </button>
      {showTranscript &&
        (lines.length === 0 ? (
          <div className="mt-1 text-[11.5px] text-[var(--ink-3)]">{t("No transcript was saved for this call.")}</div>
        ) : (
          <div className="scroll mt-1 max-h-[260px] space-y-1.5 overflow-y-auto rounded bg-white/[0.04] p-2">
            {lines.map((l, i) => (
              <div key={i} className="text-[11.5px] leading-snug">
                <span className={cn("mr-1.5 text-[10px] font-semibold", l.who === "You" ? "text-[#d6ff3f]" : "text-[var(--ink-3)]")}>{l.who || "—"}</span>
                <span className="break-words text-[var(--ink-2)]">{l.text}</span>
              </div>
            ))}
          </div>
        ))}

      <div className="mt-3 flex items-center gap-2 text-[11px] text-[var(--ink-3)]">
        <label htmlFor="move-call">{t("Move to project")}</label>
        <select
          id="move-call"
          value={project.id === "none" ? "" : project.id}
          onChange={(e) => void move(e.target.value)}
          className="min-w-0 flex-1 rounded bg-white/[0.08] px-1.5 py-1 text-[11px] text-[var(--ink)] outline-none"
        >
          <option value="">{t("No project")}</option>
          {projects.filter((p) => p.id !== "none").map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
      </div>
    </section>
  )
}
