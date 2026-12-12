import { useEffect, useRef, useState } from "react"
import { Mic, Plus } from "lucide-react"
import { projectColor, type ProjectSummary } from "@shared/projects"
import { buildPicker, choiceFor, moveSelection, type PickerChoice } from "@shared/startPicker"
import { t } from "@shared/i18n"
import { api } from "@/lib/api"
import { cn } from "@/lib/utils"

/**
 * "Which project is this meeting for?" Shown before audio starts, every time the user starts listening by hand.
 * Enter or a click starts; Esc cancels (nothing starts).
 */
export function StartPicker({ onDone }: { onDone: () => void }) {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null)
  const [selected, setSelected] = useState("none")
  const [name, setName] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void Promise.all([api.invoke("projects:list"), api.invoke("projects:active")]).then(([list, active]) => {
      const model = buildPicker(list, active)
      setProjects(list)
      setSelected(model.selected)
    })
  }, [])

  const model = buildPicker(projects ?? [], null)
  const rows = model.rows
  useEffect(() => {
    if (selected === "new") nameRef.current?.focus()
    else cardRef.current?.focus()
  }, [selected, projects])

  const start = async (choice: PickerChoice | null) => {
    if (!choice || busy) return
    setBusy(true)
    try {
      if ("create" in choice) {
        const created = await api.invoke("projects:create", choice.create)
        await api.invoke("projects:set-active", created.id)
      } else if ("project" in choice) await api.invoke("projects:set-active", choice.project)
      else await api.invoke("projects:clear-active")
      onDone()
      await api.invoke("session:start")
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      onDone()
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      setSelected(moveSelection(rows, selected, e.key === "ArrowDown" ? 1 : -1))
    } else if (e.key === "Enter") {
      e.preventDefault()
      const row = rows.find((r) => r.key === selected)
      if (row) void start(choiceFor(row, name))
    }
  }

  if (!projects) return null
  return (
    <div className="absolute inset-0 z-20 flex items-start justify-center bg-black/55 p-3 pt-10">
      <div
        ref={cardRef}
        role="dialog"
        aria-label={t("Which project is this meeting for?")}
        tabIndex={-1}
        onKeyDown={onKey}
        className="surface-panel w-full max-w-[340px] rounded-xl border border-[var(--hairline)] p-2 outline-none"
      >
        <div className="px-1.5 pb-1.5 text-[11.5px] font-medium text-white/80">{t("Which project is this meeting for?")}</div>
        <div className="space-y-0.5" role="listbox">
          {rows.map((row) => {
            const on = row.key === selected
            const base = cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px]", on ? "bg-white/12 text-white" : "text-white/70 hover:bg-white/8")
            if (row.kind === "project") {
              return (
                <button key={row.key} type="button" role="option" aria-selected={on} className={base} onMouseEnter={() => setSelected(row.key)} onClick={() => void start(choiceFor(row, ""))}>
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: projectColor(row.id) }} />
                  <span className="min-w-0 flex-1 truncate">{row.name}</span>
                  {row.openAsks > 0 && <span className="shrink-0 text-[10.5px] text-white/45">{t("{n} open", { n: row.openAsks })}</span>}
                </button>
              )
            }
            if (row.kind === "none") {
              return (
                <button key={row.key} type="button" role="option" aria-selected={on} className={base} onMouseEnter={() => setSelected(row.key)} onClick={() => void start({ none: true })}>
                  <span className="h-2 w-2 shrink-0 rounded-full border border-white/40" />
                  <span className="flex-1">{t("No project")}</span>
                </button>
              )
            }
            return (
              <div key={row.key} role="option" aria-selected={on} className={base} onClick={() => setSelected("new")}>
                <Plus className="h-3 w-3 shrink-0" />
                {on ? (
                  <input
                    ref={nameRef}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={60}
                    placeholder={t("New project name")}
                    aria-label={t("New project name")}
                    className="min-w-0 flex-1 bg-transparent text-[12px] text-white outline-none placeholder:text-white/40"
                  />
                ) : (
                  <span className="flex-1">{t("New project")}</span>
                )}
              </div>
            )
          })}
        </div>
        {error && <p className="px-1.5 pt-1 text-[11px] text-red-300">{error}</p>}
        <div className="flex items-center justify-between px-1.5 pt-1.5 text-[10.5px] text-white/40">
          <span>{t("Enter starts · Esc cancels")}</span>
          <Mic className="h-3 w-3" />
        </div>
      </div>
    </div>
  )
}
