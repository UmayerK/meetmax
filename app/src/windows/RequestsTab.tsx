import { useEffect, useState } from "react"
import { Check, RotateCcw, Trash2, X } from "lucide-react"
import { t } from "@shared/i18n"
import type { LedgerView, RequestEntry } from "@shared/requests"
import { api } from "@/lib/api"
import { useEvent, useSettings } from "@/lib/hooks"
import { cn } from "@/lib/utils"

/**
 * The tally of what the other person in meetings asks the user to do: open work with its age and
 * deadline, what is finished, and how each meeting changed the list (new, asked again, finished).
 */

const day = (at: number): string => (at ? new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "")

function ItemRow({ item, onStatus, onRemove }: { item: RequestEntry; onStatus: (status: "done" | "dropped" | "open") => void; onRemove: () => void }) {
  const [open, setOpen] = useState(false)
  const askedAgain = item.meetingIds.length > 1
  return (
    <div className="group px-3 py-2">
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={() => onStatus(item.status === "done" ? "open" : "done")}
          title={item.status === "done" ? t("Reopen") : t("Mark done")}
          aria-label={item.status === "done" ? t("Reopen") : t("Mark done")}
          className={cn(
            "mt-[2px] grid h-[14px] w-[14px] shrink-0 place-items-center rounded-full border transition-colors",
            item.status === "done" ? "border-emerald-400/70 bg-emerald-400/20 text-emerald-300" : "border-white/25 text-transparent hover:border-white/50"
          )}
        >
          <Check className="h-[9px] w-[9px]" />
        </button>
        <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setOpen(!open)} disabled={!item.quote && item.history.length < 2}>
          <div className={cn("text-[12px] leading-snug", item.status === "open" ? "text-[var(--ink)]" : "text-[var(--ink-3)] line-through decoration-white/20")}>
            {item.text}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[10.5px] text-[var(--ink-3)]">
            <span>{askedAgain ? t("asked in {n} meetings, first {date}", { n: item.meetingIds.length, date: day(item.firstAt) }) : t("asked {date}", { date: day(item.firstAt) })}</span>
            {item.due && <span className="text-amber-200/90">{t("due {when}", { when: item.due })}</span>}
          </div>
          {open && (
            <div className="mt-1.5 space-y-1 border-l border-[var(--hairline)] pl-2.5">
              {item.quote && <div className="text-[10.5px] italic leading-relaxed text-[var(--ink-2)]">“{item.quote}”{item.timestamp ? <span className="ml-1 not-italic text-[var(--ink-3)]">({item.timestamp})</span> : null}</div>}
              {item.history.map((h, i) => (
                <div key={i} className="text-[10.5px] text-[var(--ink-3)]">
                  {day(h.at)} · {h.note}
                </div>
              ))}
            </div>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
          {item.status === "open" ? (
            <>
              <button type="button" className="rounded p-1 text-[var(--ink-3)] hover:bg-white/10 hover:text-white" onClick={() => onStatus("dropped")} title={t("Not a real request")} aria-label={t("Drop")}>
                <X className="h-3 w-3" />
              </button>
              <button type="button" className="rounded p-1 text-[var(--ink-3)] hover:bg-white/10 hover:text-[var(--mac-red)]" onClick={onRemove} title={t("Remove")} aria-label={t("Remove")}>
                <Trash2 className="h-3 w-3" />
              </button>
            </>
          ) : (
            <>
              <button type="button" className="rounded p-1 text-[var(--ink-3)] hover:bg-white/10 hover:text-white" onClick={() => onStatus("open")} title={t("Reopen")} aria-label={t("Reopen")}>
                <RotateCcw className="h-3 w-3" />
              </button>
              <button type="button" className="rounded p-1 text-[var(--ink-3)] hover:bg-white/10 hover:text-[var(--mac-red)]" onClick={onRemove} title={t("Remove")} aria-label={t("Remove")}>
                <Trash2 className="h-3 w-3" />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export function RequestsTab() {
  const [view, setView] = useState<LedgerView | null>(null)
  const [settings] = useSettings()
  useEffect(() => {
    void api.invoke("requests:view").then(setView)
  }, [])
  useEvent("requests:changed", setView)
  const onStatus = async (id: string, status: "done" | "dropped" | "open") => {
    const next = await api.invoke("requests:set-status", id, status).catch(() => null)
    if (next) setView(next)
  }
  const onRemove = async (id: string) => {
    const next = await api.invoke("requests:remove", id).catch(() => null)
    if (next) setView(next)
  }
  const finished = view ? [...view.done, ...view.dropped] : []

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="scroll min-h-0 flex-1 space-y-4 px-3 py-3">
        {settings && !settings.requestTracking && (
          <div className="flex items-center gap-2 border-b border-[var(--mac-amber)]/20 bg-[var(--mac-amber)]/10 px-2 py-1.5 text-[11px] text-amber-200">
            {t("Request tracking is off in Settings. Turn it on to keep this list up to date.")}
          </div>
        )}
        {!view || (view.open.length === 0 && finished.length === 0) ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <div className="text-[12px] text-[var(--ink-2)]">{t("Nothing here yet")}</div>
            <div className="max-w-[300px] text-[11.5px] leading-relaxed text-[var(--ink-3)]">
              {t("After each meeting, what the other person asks you to do is collected here and tracked across meetings.")}
            </div>
          </div>
        ) : (
          <>
            <section>
              <div className="section">{t("Open")}</div>
              <div className="group divide-y divide-white/[0.06]">
                {view.open.length === 0 ? (
                  <div className="px-3 py-2 text-[11.5px] text-[var(--ink-3)]">{t("Nothing open. Nice.")}</div>
                ) : (
                  view.open.map((i) => <ItemRow key={i.id} item={i} onStatus={(s) => void onStatus(i.id, s)} onRemove={() => void onRemove(i.id)} />)
                )}
              </div>
            </section>

            {finished.length > 0 && (
              <section>
                <div className="section">{t("Finished")}</div>
                <div className="group divide-y divide-white/[0.06]">
                  {finished.map((i) => <ItemRow key={i.id} item={i} onStatus={(s) => void onStatus(i.id, s)} onRemove={() => void onRemove(i.id)} />)}
                </div>
              </section>
            )}

            {view.meetings.length > 0 && (
              <section>
                <div className="section">{t("By meeting")}</div>
                <div className="group divide-y divide-white/[0.06]">
                  {view.meetings.slice(0, 5).map((m) => (
                    <div key={m.meetingId} className="px-3 py-2">
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--ink)]">{m.title || t("(untitled)")}</span>
                        <span className="shrink-0 text-[10.5px] text-[var(--ink-3)]">{day(m.at)}</span>
                      </div>
                      <div className="mt-1 space-y-0.5">
                        {m.items.map((i) => (
                          <div key={i.id} className="text-[10.5px] text-[var(--ink-2)]">
                            <span className={cn("mr-1.5 inline-block min-w-[74px]", i.firstMeetingId === m.meetingId ? "text-sky-300" : "text-[var(--ink-3)]")}>
                              {i.firstMeetingId === m.meetingId ? t("new") : t("asked again")}
                            </span>
                            {i.text}
                          </div>
                        ))}
                        {m.resolved.map((i) => (
                          <div key={i.id} className="text-[10.5px] text-emerald-300/80">
                            <span className="mr-1.5 inline-block min-w-[74px] text-emerald-300/60">{t("finished")}</span>
                            {i.text}
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}
