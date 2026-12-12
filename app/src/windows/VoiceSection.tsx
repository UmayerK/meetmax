import { useEffect, useRef, useState, type ReactNode } from "react"
import { RefreshCw, Trash2 } from "lucide-react"
import { t } from "@shared/i18n"
import { MIN_SAMPLE_WORDS, PROFILE_MANUAL_MIN, spokenWordCount, type VoiceProfile, type VoiceView } from "@shared/voice"
import { api } from "@/lib/api"
import { useEvent } from "@/lib/hooks"
import { formatWhen } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Toggle } from "@/components/ui/fields"

/**
 * How the user talks: the switch that uses it, the profile itself, and the choice to let agents
 * read it. Everything is local — the profile is a file on this computer, and the second switch is
 * the only thing that ever hands it to an agent.
 */

interface VoiceSectionProps {
  /** settings.voiceMatch: the live switch; the profile file only records what it was built for. */
  match: boolean
  /** settings.voiceSendToAgents: off unless the user shares the profile on purpose. */
  sendToAgents: boolean
  onMatch: (on: boolean) => void
  onSendToAgents: (on: boolean) => void
}

/** What the first-use box holds: a description of how the user talks, or a line they actually said. */
type SampleMode = "describe" | "sample"

/** One of the four actions this section can be waiting on; the buttons disable together while one runs. */
type Action = "save" | "rebuild" | "build" | "delete"

/**
 * Capped height with a scrollbar: a full profile must not push the Settings tab down, and the whole
 * text is still in the box (and is sent whole) when the user saves.
 */
const BOX =
  "scroll mt-1.5 max-h-[132px] min-h-[76px] w-full resize-none rounded-md border border-white/[0.12] bg-white/5 px-2 py-1.5 " +
  "text-[11.5px] leading-relaxed text-[var(--ink)] outline-none placeholder:text-[var(--ink-3)] focus:border-white/30"

/** The app's own push button; its size rules come after the utilities, so no sizing classes here. */
const BUTTON = "btn-mac"

/** One settings row: label and hint on the left, the control on the right (the panel's own row class). */
function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="row">
      <div className="min-w-0 flex-1">
        <div className="truncate" title={label}>
          {label}
        </div>
        {hint && <p className="row-hint line-clamp-2">{hint}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

/** Where the profile came from and when, in one line; nothing when the service has never written one. */
function statusLine(profile: VoiceProfile): string {
  if (!profile.updatedAt) return ""
  const when = formatWhen(profile.updatedAt)
  if (profile.source === "manual") {
    if (profile.meetingsUsed === 1) return t("Written by you · 1 meeting read · updated {when}", { when })
    return profile.meetingsUsed > 1
      ? t("Written by you · {n} meetings read · updated {when}", { n: profile.meetingsUsed, when })
      : t("Written by you · updated {when}", { when })
  }
  return profile.meetingsUsed === 1
    ? t("Learned from 1 meeting · updated {when}", { when })
    : t("Learned from {n} meetings · updated {when}", { n: profile.meetingsUsed, when })
}

export function VoiceSection({ match, sendToAgents, onMatch, onSendToAgents }: VoiceSectionProps) {
  const [view, setView] = useState<VoiceView | null>(null)
  const [draft, setDraft] = useState("")
  const [mode, setMode] = useState<SampleMode>("describe")
  const [busy, setBusy] = useState<Action | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  /** The text the draft was last in step with, so a change from outside can replace an untouched draft. */
  const seeded = useRef("")

  useEffect(() => {
    void api.invoke("voice:get").then(setView).catch(() => setView(null))
  }, [])
  useEvent("voice:changed", setView)

  const profile = view?.profile.profile ?? ""
  // Turning the switch on with nothing learned starts a build in the background, so the editor
  // follows whatever the service now holds unless the user has typed something of their own.
  useEffect(() => {
    // Read the ref now: a state updater runs on the next render, by which time it would hold the new text.
    const previous = seeded.current
    setDraft((prev) => (prev === previous ? profile : prev))
    seeded.current = profile
  }, [profile])

  /**
   * One action at a time: the buttons go quiet, and a null answer (nothing usable came back) turns
   * into the caller's plain explanation instead of leaving the row unchanged with no reason.
   */
  const run = async (kind: Action, failed: string, ask: () => Promise<VoiceView | null>) => {
    setBusy(kind)
    setNote(null)
    try {
      const next = await ask()
      if (!next) {
        setNote(failed)
        return
      }
      setView(next)
      setDraft(next.profile.profile)
      seeded.current = next.profile.profile
    } catch {
      setNote(failed)
    } finally {
      setBusy(null)
    }
  }

  const save = () =>
    void run("save", t("Could not save that. A sentence or two is enough."), () => api.invoke("voice:update-text", draft))

  const rebuild = () =>
    void run(
      "rebuild",
      t("No recent meeting had enough of your own words to learn from. The profile above was kept."),
      () => api.invoke("voice:rebuild")
    )

  const remove = () => {
    setConfirmDelete(false)
    void run("delete", t("Could not delete the profile."), () => api.invoke("voice:delete"))
  }

  // The text goes over whole in either mode: the service normalises and caps it, not the panel.
  const build = () =>
    void run(
      "build",
      mode === "describe"
        ? t("That was too little to use; describe how you talk in a sentence or two.")
        : t("Could not describe that line. Try a longer one."),
      () => api.invoke("voice:set-manual", mode === "describe" ? { text: draft } : { sample: draft })
    )

  const text = draft.trim()
  const canBuild = mode === "describe" ? text.length >= PROFILE_MANUAL_MIN : spokenWordCount(text) >= MIN_SAMPLE_WORDS
  const canSave = Boolean(text) && text !== profile
  const status = view ? statusLine(view.profile) : ""
  const noteLine = note ? (
    <p role="status" className="mt-1.5 text-[10.5px] leading-snug text-amber-200">
      {note}
    </p>
  ) : null

  return (
    <>
      <Row
        label={t("Match my voice")}
        hint={t("Word choice and sentence length. This changes how answers are phrased, not what they say.")}
      >
        <Toggle checked={match} onChange={onMatch} label={t("Match my voice")} />
      </Row>

      {!view ? (
        <div className="border-y border-white/[0.06] px-3 py-2 text-[11px] text-[var(--ink-3)]">{t("Loading…")}</div>
      ) : profile ? (
        <div className="border-y border-white/[0.06] px-3 py-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label={t("How you talk")}
            className={BOX}
          />
          {status && (
            <p className="row-hint mt-1 truncate" title={status}>
              {status}
            </p>
          )}
          {confirmDelete ? (
            <div className="mt-2 flex items-center gap-1.5">
              <span className="min-w-0 flex-1 text-[10.5px] leading-snug text-[var(--ink-3)]">
                {t("Delete it? A rebuild can learn it again.")}
              </span>
              <button type="button" autoFocus className={BUTTON} disabled={busy !== null} onClick={() => setConfirmDelete(false)}>
                {t("Keep")}
              </button>
              <button
                type="button"
                className={BUTTON}
                style={{ color: "var(--mac-red)" }}
                disabled={busy !== null}
                onClick={remove}
              >
                {busy === "delete" ? t("Deleting…") : t("Delete")}
              </button>
            </div>
          ) : (
            <div className="mt-2 flex items-center gap-1.5">
              <button type="button" className={`${BUTTON} btn-mac-primary`} disabled={busy !== null || !canSave} onClick={() => void save()}>
                {busy === "save" ? t("Saving…") : t("Save")}
              </button>
              <button type="button" className={BUTTON} disabled={busy !== null} onClick={() => void rebuild()}>
                <RefreshCw className={cn("mr-1 inline h-3 w-3", busy === "rebuild" && "animate-spin")} />
                {busy === "rebuild" ? t("Reading meetings…") : t("Rebuild from meetings")}
              </button>
              <span className="flex-1" />
              <button
                type="button"
                className="shrink-0 rounded p-1 text-[var(--ink-3)] transition-colors hover:bg-white/10 hover:text-[var(--mac-red)]"
                disabled={busy !== null}
                title={t("Delete the profile")}
                aria-label={t("Delete the profile")}
                onClick={() => {
                  setNote(null)
                  setConfirmDelete(true)
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {noteLine}
        </div>
      ) : (
        <div className="border-y border-white/[0.06] px-3 py-2.5">
          <p className="text-[11.5px] leading-relaxed text-[var(--ink-2)]">
            {t(
              "Nothing learned yet. With the switch on, Meetmax learns from what you say into the microphone in your next meetings. You can also write it yourself."
            )}
          </p>
          <div className="seg mt-2">
            <button
              type="button"
              data-active={mode === "describe"}
              onClick={() => {
                setMode("describe")
                setNote(null)
              }}
            >
              {t("How I talk")}
            </button>
            <button
              type="button"
              data-active={mode === "sample"}
              onClick={() => {
                setMode("sample")
                setNote(null)
              }}
            >
              {t("Something I said")}
            </button>
          </div>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label={mode === "describe" ? t("How I talk") : t("Something I said")}
            placeholder={
              mode === "describe"
                ? t("Short sentences, plain words. I make the point first and close with the next step.")
                : t("Paste a line or two you actually said or wrote.")
            }
            className={BOX}
          />
          <div className="mt-1.5 flex items-center gap-1.5">
            <span className="min-w-0 flex-1 text-[10.5px] leading-snug text-[var(--ink-3)]">
              {mode === "describe"
                ? t("Your description is used as written.")
                : t("One line is enough; Meetmax describes it from there.")}
            </span>
            <button
              type="button"
              className={`${BUTTON} btn-mac-primary`}
              disabled={busy !== null || !canBuild}
              onClick={() => void build()}
            >
              {busy === "build" ? t("Building…") : t("Build")}
            </button>
          </div>
          {noteLine}
        </div>
      )}

      <Row
        label={t("Let agents read the profile")}
        hint={t("Off unless you turn it on; otherwise the profile never leaves this computer.")}
      >
        <Toggle checked={sendToAgents} onChange={onSendToAgents} label={t("Let agents read the profile")} />
      </Row>
    </>
  )
}
