import { useCallback, useEffect, useMemo, useState } from "react"
import { FolderGit2, Plus } from "lucide-react"
import { t } from "@shared/i18n"
import type { ProjectView } from "@shared/projects"
import { api } from "@/lib/api"
import { useEvent } from "@/lib/hooks"
import { CallDetail } from "./projects/CallDetail"
import { ProjectHeader } from "./projects/ProjectHeader"
import { TimelineView } from "./projects/TimelineView"
import type { TimelineProject } from "./projects/model"

/**
 * Projects as a little flow chart: one colour-coded line per project, one dot per call. Click a
 * project's name for its state, asks and repositories; click a dot for that call's transcript,
 * deliverables, decisions and recording.
 */
export function ProjectsTab() {
  const [lanes, setLanes] = useState<TimelineProject[] | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [call, setCall] = useState<string | null>(null)
  const [view, setView] = useState<ProjectView | null>(null)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState("")
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    const next = (await api.invoke("projects:timeline").catch(() => null)) as TimelineProject[] | null
    if (next) setLanes(next)
    setActive(await api.invoke("projects:active").catch(() => null))
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])
  useEvent("projects:changed", () => void refresh())
  useEvent("meetings:changed", () => void refresh())

  const selectedLane = useMemo(() => lanes?.find((l) => l.id === selected) ?? null, [lanes, selected])
  const selectedCall = useMemo(() => selectedLane?.calls.find((c) => c.meetingId === call) ?? null, [selectedLane, call])

  useEffect(() => {
    if (!selected || selected === "none") {
      setView(null)
      return
    }
    let live = true
    void api.invoke("projects:view", selected).then((v) => live && setView(v)).catch(() => live && setView(null))
    return () => {
      live = false
    }
  }, [selected, lanes])

  const create = async () => {
    const clean = name.trim()
    if (!clean) return
    setBusy(true)
    const created = await api.invoke("projects:create", clean).catch(() => null)
    setBusy(false)
    setName("")
    setCreating(false)
    if (created) {
      setSelected(created.id)
      setCall(null)
    }
    await refresh()
  }

  if (!lanes) return <div className="flex min-h-0 flex-1 items-center justify-center text-[11.5px] text-[var(--ink-3)]">{t("Loading…")}</div>

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
        <span className="flex-1 text-[11px] uppercase tracking-wide text-[var(--ink-3)]">{t("Projects")}</span>
        <button type="button" onClick={() => setCreating((v) => !v)} className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--ink-2)] hover:bg-white/10 hover:text-white">
          <Plus className="h-3 w-3" /> {t("New project")}
        </button>
      </div>

      {creating && (
        <div className="flex items-center gap-1.5 border-b border-[var(--hairline)] px-3 py-2">
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void create()
              if (e.key === "Escape") setCreating(false)
            }}
            placeholder={t("Project name")}
            className="min-w-0 flex-1 rounded bg-white/[0.06] px-2 py-1 text-[12px] text-[var(--ink)] outline-none placeholder:text-[var(--ink-3)]"
          />
          <button type="button" disabled={busy || !name.trim()} onClick={() => void create()} className="rounded bg-white/10 px-2 py-1 text-[11px] text-white disabled:opacity-40">
            {t("Create")}
          </button>
        </div>
      )}

      <div className="scroll min-h-0 flex-1">
        {lanes.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <FolderGit2 className="h-5 w-5 text-[var(--ink-3)]" />
            <div className="text-[12px] text-[var(--ink-2)]">{t("No projects yet")}</div>
            <div className="max-w-[320px] text-[11.5px] leading-relaxed text-[var(--ink-3)]">
              {t("A project collects what each meeting asked of you, what moved forward, and what keeps coming back. Make one per client, product or team.")}
            </div>
          </div>
        ) : (
          <TimelineView
            projects={lanes}
            activeId={active}
            selectedProject={selected}
            selectedCall={call}
            onSelectProject={(id) => {
              setSelected(id === selected && !call ? null : id)
              setCall(null)
            }}
            onSelectCall={(pid, mid) => {
              setSelected(pid)
              setCall(call === mid ? null : mid)
            }}
          />
        )}

        {selectedLane && selectedCall ? (
          <CallDetail project={selectedLane} call={selectedCall} projects={lanes} onClose={() => setCall(null)} onMoved={() => { setCall(null); void refresh() }} />
        ) : (
          selectedLane &&
          view && <ProjectHeader key={view.id} view={view} active={active === view.id} onChanged={() => void refresh()} onDeleted={() => { setSelected(null); setView(null) }} />
        )}
      </div>
    </div>
  )
}
