import { useEffect, useMemo, useState } from "react"
import { Check, FolderGit2, Plus, RefreshCw, Trash2, X } from "lucide-react"
import { t } from "@shared/i18n"
import type { ProjectAsk, ProjectSummary, ProjectView } from "@shared/projects"
import { api } from "@/lib/api"
import { useEvent } from "@/lib/hooks"
import { cn } from "@/lib/utils"

/**
 * Projects: one long-lived memory per thread of work. Pick the project a meeting is about before
 * you start listening; after the call the transcript is digested into this project, so the next
 * meeting starts from where the last one ended.
 */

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

export function ProjectsTab() {
  const [list, setList] = useState<ProjectSummary[] | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [view, setView] = useState<ProjectView | null>(null)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState("")
  const [repo, setRepo] = useState("")
  const [busy, setBusy] = useState(false)

  const refresh = async () => {
    const next = await api.invoke("projects:list").catch(() => null)
    if (next) setList(next)
    const current = await api.invoke("projects:active").catch(() => null)
    setActive(current)
    setSelected((prev) => prev ?? current ?? next?.[0]?.id ?? null)
  }

  useEffect(() => {
    void refresh()
  }, [])
  useEvent("projects:changed", (next) => {
    setList(next)
    void api.invoke("projects:active").then(setActive).catch(() => {})
  })

  useEffect(() => {
    if (!selected) {
      setView(null)
      return
    }
    void api.invoke("projects:view", selected).then(setView).catch(() => setView(null))
  }, [selected, list])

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
      await refresh()
    }
  }

  const act = async (work: Promise<unknown>) => {
    setBusy(true)
    await work.catch(() => null)
    setBusy(false)
    const next = await api.invoke("projects:list").catch(() => null)
    if (next) setList(next)
    // Setting the active project saves quietly (no projects:changed), so read it back here.
    setActive(await api.invoke("projects:active").catch(() => null))
    if (selected) setView(await api.invoke("projects:view", selected).catch(() => null))
  }

  const open = useMemo(() => (view ? view.asks.filter((a) => a.status === "open").sort((a, b) => b.lastAt - a.lastAt) : []), [view])
  const closed = useMemo(() => (view ? view.asks.filter((a) => a.status !== "open").sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)).slice(0, 6) : []), [view])

  if (!list) return <div className="flex min-h-0 flex-1 items-center justify-center text-[11.5px] text-[var(--ink-3)]">{t("Loading…")}</div>

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
        <span className="flex-1 text-[11px] uppercase tracking-wide text-[var(--ink-3)]">{t("Projects")}</span>
        <button
          type="button"
          onClick={() => setCreating((v) => !v)}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--ink-2)] hover:bg-white/10 hover:text-white"
        >
          <Plus className="h-3 w-3" /> {t("New")}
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
        {list.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <FolderGit2 className="h-5 w-5 text-[var(--ink-3)]" />
            <div className="text-[12px] text-[var(--ink-2)]">{t("No projects yet")}</div>
            <div className="max-w-[320px] text-[11.5px] leading-relaxed text-[var(--ink-3)]">
              {t("A project collects what each meeting asked of you, what moved forward, and what keeps coming back. Make one per client, product or team.")}
            </div>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {list.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setSelected(p.id)}
                className={cn("flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-white/[0.04]", selected === p.id && "bg-white/[0.06]")}
              >
                <span className={cn("h-[6px] w-[6px] shrink-0 rounded-full", active === p.id ? "bg-[#d6ff3f]" : "bg-white/15")} title={active === p.id ? t("Used for new meetings") : undefined} />
                <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--ink)]">{p.name}</span>
                {p.openAsks > 0 && <span className="shrink-0 rounded-full bg-white/10 px-1.5 py-[1px] text-[10px] text-[var(--ink-2)]">{p.openAsks}</span>}
                <span className="shrink-0 text-[10.5px] text-[var(--ink-3)]">{p.meetings === 1 ? t("1 meeting") : p.meetings > 0 ? t("{n} meetings", { n: p.meetings }) : t("no meetings")}</span>
              </button>
            ))}
          </div>
        )}

        {view && (
          <div className="border-t border-[var(--hairline)]">
            <div className="flex items-center gap-1.5 px-3 pt-2">
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--ink)]">{view.name}</span>
              <button
                type="button"
                onClick={() => void act(api.invoke("projects:set-active", view.id))}
                className={cn("rounded px-1.5 py-0.5 text-[10.5px]", active === view.id ? "bg-[#d6ff3f]/15 text-[#d6ff3f]" : "text-[var(--ink-3)] hover:bg-white/10 hover:text-white")}
                title={t("File new meetings under this project")}
              >
                {active === view.id ? t("In use") : t("Use for meetings")}
              </button>
              <button
                type="button"
                onClick={() => void act(api.invoke("projects:rebuild", view.id))}
                className="rounded p-1 text-[var(--ink-3)] hover:bg-white/10 hover:text-white"
                title={t("Rebuild the state line")}
                aria-label={t("Rebuild the state line")}
                disabled={busy}
              >
                <RefreshCw className={cn("h-3 w-3", busy && "animate-spin")} />
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!confirm(t("Delete {name} and its memory? Meetings and transcripts are kept.", { name: view.name }))) return
                  void act(api.invoke("projects:remove", view.id)).then(() => {
                    setSelected(null)
                    setView(null)
                  })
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

            <div className="px-3 pt-2">
              <div className="section">{t("Open asks ({n})", { n: open.length })}</div>
              <div className="group -mx-3 divide-y divide-white/[0.05]">
                {open.length === 0 ? (
                  <div className="px-3 py-1.5 text-[11.5px] text-[var(--ink-3)]">{t("Nothing open. Nice.")}</div>
                ) : (
                  open.map((a) => (
                    <AskRow
                      key={a.id}
                      ask={a}
                      onChange={(s) => void act(api.invoke("projects:set-ask-status", view.id, a.id, s))}
                      onRemove={() => void act(api.invoke("projects:remove-ask", view.id, a.id))}
                    />
                  ))
                )}
              </div>
            </div>

            {view.progress.length > 0 && (
              <div className="px-3 pt-2">
                <div className="section">{t("Progress")}</div>
                <div className="space-y-0.5">
                  {view.progress.slice(0, 8).map((p) => (
                    <div key={p.id} className="text-[11px] leading-relaxed text-[var(--ink-2)]">
                      <span className="mr-1.5 text-[10.5px] text-[var(--ink-3)]">{day(p.at)}</span>
                      {p.text}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {closed.length > 0 && (
              <div className="px-3 pt-2">
                <div className="section">{t("Finished")}</div>
                <div className="group -mx-3 divide-y divide-white/[0.05] opacity-70">
                  {closed.map((a) => (
                    <AskRow
                      key={a.id}
                      ask={a}
                      onChange={(s) => void act(api.invoke("projects:set-ask-status", view.id, a.id, s))}
                      onRemove={() => void act(api.invoke("projects:remove-ask", view.id, a.id))}
                    />
                  ))}
                </div>
              </div>
            )}

            {view.topics.length > 0 && (
              <div className="px-3 pt-2">
                <div className="section">{t("Recurring topics")}</div>
                <div className="flex flex-wrap gap-1">
                  {view.topics.slice(0, 14).map((tp) => (
                    <span key={tp.id} className="rounded-full bg-white/[0.07] px-2 py-[1px] text-[10.5px] text-[var(--ink-2)]" title={tp.meetingIds.length === 1 ? t("1 meeting") : t("{n} meetings", { n: tp.meetingIds.length })}>
                      {tp.label}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div className="px-3 pt-2 pb-3">
              <div className="section">{t("Repositories")}</div>
              {view.repos.length > 0 && (
                <div className="mb-1 space-y-0.5">
                  {view.repos.map((r) => (
                    <div key={r} className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-[10.5px] text-[var(--ink-2)]" title={r}>
                        {r}
                      </span>
                      <button
                        type="button"
                        onClick={() => void act(api.invoke("projects:set-repos", view.id, view.repos.filter((x) => x !== r)))}
                        className="rounded p-0.5 text-[var(--ink-3)] hover:text-[var(--mac-red)]"
                        aria-label={t("Remove")}
                      >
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
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || !repo.trim()) return
                    void act(api.invoke("projects:set-repos", view.id, [...view.repos, repo.trim()]))
                    setRepo("")
                  }}
                  placeholder={t("Path to a repository")}
                  className="min-w-0 flex-1 rounded bg-white/[0.06] px-2 py-1 text-[11px] text-[var(--ink)] outline-none placeholder:text-[var(--ink-3)]"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (!repo.trim()) return
                    void act(api.invoke("projects:set-repos", view.id, [...view.repos, repo.trim()]))
                    setRepo("")
                  }}
                  className="rounded bg-white/10 px-2 py-1 text-[11px] text-white disabled:opacity-40"
                  disabled={!repo.trim()}
                >
                  {t("Add")}
                </button>
              </div>
              <div className="mt-1 text-[10.5px] leading-relaxed text-[var(--ink-3)]">
                {t("Answers can read the branch and recent commits of these repositories.")}
              </div>
            </div>

            {view.meetings.length > 0 && (
              <div className="border-t border-[var(--hairline)] px-3 py-2">
                <div className="section">{t("Meetings")}</div>
                <div className="space-y-1">
                  {view.meetings.slice(0, 10).map((m) => (
                    <div key={m.meetingId} className="text-[11px] leading-relaxed">
                      <span className="mr-1.5 text-[10.5px] text-[var(--ink-3)]">{day(m.at)}</span>
                      <span className="text-[var(--ink)]">{m.title || t("(untitled)")}</span>
                      {m.summary && <span className="text-[var(--ink-3)]"> — {m.summary}</span>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
