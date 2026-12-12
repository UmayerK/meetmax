import { useMemo, useState } from "react"
import { Check, Pencil, RefreshCw, Trash2, X } from "lucide-react"
import { t } from "@shared/i18n"
import type { ProjectAsk, ProjectView } from "@shared/projects"
import { api } from "@/lib/api"
import { cn } from "@/lib/utils"
import { FastPromptEditor } from "./FastPromptEditor"

const day = (at: number): string => (at ? new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "")

function AskRow({ ask, onChange, onRemove }: { ask: ProjectAsk; onChange: (status: "open" | "done" | "dropped") => void; onRemove: () => void }) {
  return (
    <div className="group flex items-start gap-2 px-3 py-1.5">
      <button
        type="button"
        onClick={() => onChange(ask.status === "done" ? "open" : "done")}
        title={ask.status === "done" ? t("Reopen") : t("Mark done")}
        aria-label={ask.status === "done" ? t("Reopen") : t("Mark done")}
        className={cn(
          "mt-[2px] grid h-[14px] w-[14px] shrink-0 place-items-center rounded-full border transition-colors",
          ask.status === "done" ? "border-emerald-400/70 bg-emerald-400/20 text-emerald-300" : "border-white/25 text-transparent hover:border-white/50"
        )}
      >
        <Check className="h-[9px] w-[9px]" />
      </button>
      <div className="min-w-0 flex-1">
        <div className={cn("text-[12px] leading-snug", ask.status === "open" ? "text-[var(--ink)]" : "text-[var(--ink-3)] line-through decoration-white/20")}>
          {ask.text}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[10.5px] text-[var(--ink-3)]">
          <span>{ask.meetingIds.length > 1 ? t("asked in {n} meetings, first {date}", { n: ask.meetingIds.length, date: day(ask.firstAt) }) : t("asked {date}", { date: day(ask.firstAt) })}</span>
          {ask.due && <span className="text-amber-200/90">{t("due {when}", { when: ask.due })}</span>}
        </div>
      </div>
      <button
        type="button"
        onClick={onRemove}
        title={t("Remove")}
        aria-label={t("Remove")}
        className="shrink-0 rounded p-1 text-[var(--ink-3)] opacity-0 transition-opacity hover:bg-white/10 hover:text-[var(--mac-red)] group-hover:opacity-100"
      >
        <Trash2 className="h-3 w-3" />
      </button>
    </div>
  )
}

export function ProjectHeader({ view, active, onChanged, onDeleted }: { view: ProjectView; active: boolean; onChanged: () => void; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false)
  const [repo, setRepo] = useState("")
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(view.name)
  const open = useMemo(() => view.asks.filter((a) => a.status === "open").sort((a, b) => b.lastAt - a.lastAt), [view])
  const closed = useMemo(() => view.asks.filter((a) => a.status !== "open").sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)).slice(0, 6), [view])

  const act = async (work: Promise<unknown>) => {
    setBusy(true)
    await work.catch(() => null)
    setBusy(false)
    onChanged()
  }
  const addRepo = () => {
    if (!repo.trim()) return
    void act(api.invoke("projects:set-repos", view.id, [...view.repos, repo.trim()]))
    setRepo("")
  }
  const saveName = () => {
    const clean = name.trim()
    setRenaming(false)
    if (clean && clean !== view.name) void act(api.invoke("projects:rename", view.id, clean))
  }

  return (
    <section className="border-t border-[var(--hairline)] pb-3" aria-label={view.name}>
      <div className="flex items-center gap-1.5 px-3 pt-2.5">
        {renaming ? (
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveName()
              if (e.key === "Escape") setRenaming(false)
            }}
            className="min-w-0 flex-1 rounded bg-white/[0.06] px-2 py-1 text-[12.5px] text-[var(--ink)] outline-none"
          />
        ) : (
          <>
            <span className="min-w-0 truncate text-[13px] font-medium text-[var(--ink)]">{view.name}</span>
            <button type="button" onClick={() => { setName(view.name); setRenaming(true) }} className="rounded p-1 text-[var(--ink-3)] hover:bg-white/10 hover:text-white" title={t("Rename")} aria-label={t("Rename")}>
              <Pencil className="h-3 w-3" />
            </button>
            <span className="flex-1" />
          </>
        )}
        <button
          type="button"
          onClick={() => void act(api.invoke("projects:set-active", view.id))}
          className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10.5px]", active ? "bg-[#d6ff3f]/15 text-[#d6ff3f]" : "text-[var(--ink-3)] hover:bg-white/10 hover:text-white")}
          title={t("File new meetings under this project")}
        >
          {active ? t("In use") : t("Use for meetings")}
        </button>
        <button type="button" onClick={() => void act(api.invoke("projects:rebuild", view.id))} className="rounded p-1 text-[var(--ink-3)] hover:bg-white/10 hover:text-white" title={t("Rebuild the state line")} aria-label={t("Rebuild the state line")} disabled={busy}>
          <RefreshCw className={cn("h-3 w-3", busy && "animate-spin")} />
        </button>
        <button
          type="button"
          onClick={() => {
            if (!confirm(t("Delete {name} and its memory? Meetings and transcripts are kept.", { name: view.name }))) return
            void act(api.invoke("projects:remove", view.id)).then(onDeleted)
          }}
          className="rounded p-1 text-[var(--ink-3)] hover:bg-white/10 hover:text-[var(--mac-red)]"
          title={t("Delete project")}
          aria-label={t("Delete project")}
        >
          <Trash2 className="h-3 w-3" />
        </button>
      </div>

      {view.brief && (
        <div className="px-3 pt-1.5">
          <div className="section">{t("Where things stand")}</div>
          <div className="text-[11.5px] leading-relaxed text-[var(--ink-2)]">{view.brief}</div>
        </div>
      )}

      <FastPromptEditor project={view} />

      <div className="px-3 pt-2">
        <div className="section">{t("Open asks ({n})", { n: open.length })}</div>
        <div className="group -mx-3 divide-y divide-white/[0.05]">
          {open.length === 0 ? (
            <div className="px-3 py-1.5 text-[11.5px] text-[var(--ink-3)]">{t("Nothing open. Nice.")}</div>
          ) : (
            open.map((a) => (
              <AskRow key={a.id} ask={a} onChange={(s) => void act(api.invoke("projects:set-ask-status", view.id, a.id, s))} onRemove={() => void act(api.invoke("projects:remove-ask", view.id, a.id))} />
            ))
          )}
        </div>
      </div>

      {closed.length > 0 && (
        <div className="px-3 pt-2">
          <div className="section">{t("Finished")}</div>
          <div className="group -mx-3 divide-y divide-white/[0.05] opacity-70">
            {closed.map((a) => (
              <AskRow key={a.id} ask={a} onChange={(s) => void act(api.invoke("projects:set-ask-status", view.id, a.id, s))} onRemove={() => void act(api.invoke("projects:remove-ask", view.id, a.id))} />
            ))}
          </div>
        </div>
      )}

      {view.topics.length > 0 && (
        <div className="px-3 pt-2">
          <div className="section">{t("Recurring topics")}</div>
          <div className="flex flex-wrap gap-1">
            {view.topics.slice(0, 14).map((tp) => (
              <span key={tp.id} className="rounded-full bg-white/[0.07] px-2 py-[1px] text-[10.5px] text-[var(--ink-2)]">{tp.label}</span>
            ))}
          </div>
        </div>
      )}

      <div className="px-3 pt-2">
        <div className="section">{t("Repositories")}</div>
        {view.repos.length > 0 && (
          <div className="mb-1 space-y-0.5">
            {view.repos.map((r) => (
              <div key={r} className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate text-[10.5px] text-[var(--ink-2)]" title={r}>{r}</span>
                <button type="button" onClick={() => void act(api.invoke("projects:set-repos", view.id, view.repos.filter((x) => x !== r)))} className="rounded p-0.5 text-[var(--ink-3)] hover:text-[var(--mac-red)]" aria-label={t("Remove")}>
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex items-center gap-1.5">
          <input
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && addRepo()}
            placeholder={t("Path to a repository")}
            className="min-w-0 flex-1 rounded bg-white/[0.06] px-2 py-1 text-[11px] text-[var(--ink)] outline-none placeholder:text-[var(--ink-3)]"
          />
          <button type="button" onClick={addRepo} className="rounded bg-white/10 px-2 py-1 text-[11px] text-white disabled:opacity-40" disabled={!repo.trim()}>
            {t("Add")}
          </button>
        </div>
        <div className="mt-1 text-[10.5px] leading-relaxed text-[var(--ink-3)]">{t("Answers can read the branch and recent commits of these repositories.")}</div>
      </div>
    </section>
  )
}
