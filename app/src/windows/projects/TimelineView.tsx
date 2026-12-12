import { useEffect, useRef } from "react"
import { t } from "@shared/i18n"
import { cn } from "@/lib/utils"
import { callLabel, dotX, hasOpenAsk, laneWidth, tickLabels, type TimelineProject } from "./model"

interface Props {
  projects: TimelineProject[]
  activeId: string | null
  selectedProject: string | null
  selectedCall: string | null
  onSelectProject: (id: string) => void
  onSelectCall: (projectId: string, meetingId: string) => void
}

function Lane({ project, active, selected, selectedCall, onSelectProject, onSelectCall }: {
  project: TimelineProject
  active: boolean
  selected: boolean
  selectedCall: string | null
  onSelectProject: () => void
  onSelectCall: (meetingId: string) => void
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const count = project.calls.length
  useEffect(() => {
    // Newest calls are on the right: start there.
    const el = scroller.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [count])
  const ticks = tickLabels(project.calls)
  const width = laneWidth(count)
  const y = 18
  return (
    <div className={cn("rounded-lg px-2.5 pb-1.5 pt-2 transition-colors", selected ? "bg-white/[0.05]" : "hover:bg-white/[0.025]")}>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={onSelectProject}
          aria-pressed={selected}
          className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-white/10"
        >
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: project.color, boxShadow: `0 0 8px ${project.color}` }} />
          <span className="truncate text-[12px] font-medium text-[var(--ink)]">{project.id === "none" ? t("No project") : project.name}</span>
        </button>
        {active && <span className="shrink-0 rounded-full bg-[#d6ff3f]/15 px-1.5 py-[1px] text-[9.5px] text-[#d6ff3f]">{t("Active")}</span>}
        <span className="flex-1" />
        {project.openAsks > 0 && (
          <span className="shrink-0 text-[10.5px] text-[var(--ink-3)]">{t("{n} open", { n: project.openAsks })}</span>
        )}
        <span className="shrink-0 text-[10.5px] text-[var(--ink-3)]">{count === 1 ? t("1 call") : t("{n} calls", { n: count })}</span>
      </div>
      <div ref={scroller} className="scroll mt-1 overflow-x-auto overflow-y-hidden" style={{ scrollbarWidth: "thin" }}>
        {count === 0 ? (
          <div className="flex h-[52px] items-center gap-2 px-1.5">
            <span className="h-px w-8 border-t border-dashed" style={{ borderColor: project.color }} />
            <span className="text-[11px] text-[var(--ink-3)]">{t("No calls yet, start listening and this project fills in")}</span>
          </div>
        ) : (
          <div className="relative" style={{ width, height: 56 }}>
            <div
              className="absolute h-[2px] rounded-full"
              style={{ left: dotX(0), width: Math.max(0, width - 2 * 26), top: y - 1, background: project.color, opacity: 0.75, boxShadow: `0 0 8px ${project.color}` }}
            />
            {project.calls.map((call, i) => {
              const picked = selectedCall === call.meetingId
              const x = dotX(i)
              return (
                <div key={call.meetingId}>
                  <button
                    type="button"
                    onClick={() => onSelectCall(call.meetingId)}
                    aria-label={callLabel(project.name, call)}
                    aria-pressed={picked}
                    title={`${call.title || t("Untitled call")}`}
                    className="group absolute grid h-[24px] w-[24px] place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-white/60"
                    style={{ left: x - 12, top: y - 12 }}
                  >
                    {hasOpenAsk(call) && (
                      <span className="absolute h-[20px] w-[20px] rounded-full border" style={{ borderColor: project.color, opacity: 0.55 }} />
                    )}
                    <span
                      className="rounded-full transition-all duration-150 group-hover:scale-125 group-focus-visible:scale-125"
                      style={{
                        width: picked ? 14 : 10,
                        height: picked ? 14 : 10,
                        background: project.color,
                        boxShadow: picked ? `0 0 0 3px ${project.color}33, 0 0 12px ${project.color}` : `0 0 6px ${project.color}`
                      }}
                    />
                  </button>
                  <div className="pointer-events-none absolute -translate-x-1/2 text-center leading-tight" style={{ left: x, top: y + 15, width: 56 }}>
                    <div className={cn("text-[9.5px]", picked ? "text-[var(--ink)]" : "text-[var(--ink-3)]")}>{ticks[i].day}</div>
                    {ticks[i].month && <div className="text-[8.5px] uppercase tracking-wide text-[var(--ink-3)] opacity-70">{ticks[i].month}</div>}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

export function TimelineView({ projects, activeId, selectedProject, selectedCall, onSelectProject, onSelectCall }: Props) {
  return (
    <div className="space-y-1 px-1.5 py-1.5">
      {projects.map((p) => (
        <Lane
          key={p.id}
          project={p}
          active={activeId === p.id}
          selected={selectedProject === p.id}
          selectedCall={selectedCall}
          onSelectProject={() => onSelectProject(p.id)}
          onSelectCall={(m) => onSelectCall(p.id, m)}
        />
      ))}
    </div>
  )
}
