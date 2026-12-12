import { useEffect, useRef, useState } from "react"
import { RefreshCw, X } from "lucide-react"
import { getLocale, t } from "@shared/i18n"
import { PLAN_RULES, TEST_CARDS, WARN_AT, type EntitlementStatus, type PlanId, type PlanView } from "@shared/plans"
import { api } from "@/lib/api"
import { usePlanView } from "@/lib/hooks"
import { cn } from "@/lib/utils"

/**
 * The plan screens (docs/plans/1.12.0.md): sign in, hours left, upgrade with a test card, cancel, and a
 * plain message with a way out for every entitlement state. With billing off (the shipped default)
 * nothing here renders at all, so the panel looks exactly like it did before plans existed.
 */

/** "4 h 52 min", "1 h", "45 min", "0 min": whole minutes, never negative. */
export function formatMinutes(min: number): string {
  const total = Number.isFinite(min) ? Math.max(0, Math.floor(min)) : 0
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h === 0) return t("{m} min", { m })
  if (m === 0) return t("{h} h", { h })
  return t("{h} h {m} min", { h, m })
}

/** What a card field holds once spaces, dashes and anything else typed between the digits are gone. */
export function digitsOnly(text: string): string {
  return text.replace(/\D+/g, "")
}

/** "4242 4242 4242 4242" */
function groupDigits(digits: string): string {
  return digits.replace(/(\d{4})(?=\d)/g, "$1 ")
}

/** Where the warning's dismissal is kept: one key per billing period, so the next period warns again. */
export function warnDismissKey(periodEnd: number | undefined): string {
  return `meetmax:plan-warn-dismissed:${periodEnd ?? 0}`
}

type PaidPlan = Exclude<PlanId, "free">

const PLAN_NAMES: Record<PlanId, string> = { free: "Free", pro: "Pro", unlimited: "Unlimited" }

/** Upgrade button text from the rules, so a price or allowance change never needs a copy change. */
export function planOffer(plan: PaidPlan): string {
  const rule = PLAN_RULES[plan]
  return rule.softCap
    ? t("{name} — ${price}/mo", { name: t(PLAN_NAMES[plan]), price: rule.priceUsd })
    : t("{name} — ${price}/mo, {hours} h", { name: t(PLAN_NAMES[plan]), price: rule.priceUsd, hours: Math.round(rule.monthlyMinutes / 60) })
}

/** Said when the main process sends no message of its own for a state. */
const FALLBACK_MESSAGES: Partial<Record<EntitlementStatus, string>> = {
  "signed-out": "Sign in with your email to use Meetmax AI hours, or use your own key.",
  exhausted: "Out of AI hours. Transcription keeps working.",
  offline: "Can't reach the plan server. Hours are counted here and sent when it is back.",
  expired: "Your plan has ended. Choose a plan to keep using AI hours.",
  "payment-failed": "The last payment did not go through. Pay with another card to keep your plan.",
  revoked: "This sign-in is no longer valid. Sign in again."
}

const SIGNED_IN: EntitlementStatus[] = ["ok", "warning", "exhausted", "offline", "expired", "payment-failed"]

/** IPC rejections arrive as "Error invoking remote method '…': Error: <message>". */
function invokeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")
}

function formatDay(ms: number): string {
  return new Date(ms).toLocaleDateString(getLocale(), { month: "short", day: "numeric", year: "numeric" })
}

/**
 * The Answers banner's Upgrade button lands here: the Settings tab mounts this section fresh, so the
 * request is held until it does (or delivered at once when it is already on screen).
 */
let upgradeRequested = false
const UPGRADE_EVENT = "meetmax:plan-upgrade"
function requestUpgrade(): void {
  upgradeRequested = true
  window.dispatchEvent(new Event(UPGRADE_EVENT))
  void api.invoke("panel:set-tab", "settings").catch(() => {})
}

const ERROR = "mt-1.5 text-[10.5px] leading-snug text-[var(--mac-red)]"

export function PlanSection() {
  const [view, setView] = usePlanView()
  const [upgradeOpen, setUpgradeOpen] = useState(false)
  const ref = useRef<HTMLElement>(null)

  const shown = Boolean(view && view.status !== "billing-off")
  useEffect(() => {
    // Wait for the first view: the section is not on screen to scroll to before it arrives.
    if (!shown) return
    const take = () => {
      if (!upgradeRequested) return
      upgradeRequested = false
      setUpgradeOpen(true)
      requestAnimationFrame(() => ref.current?.scrollIntoView({ block: "start", behavior: "smooth" }))
    }
    take()
    window.addEventListener(UPGRADE_EVENT, take)
    return () => window.removeEventListener(UPGRADE_EVENT, take)
  }, [shown])

  if (!view || view.status === "billing-off") return null

  return (
    <section ref={ref} id="plan-section" className="scroll-mt-3">
      <div className="section flex items-center gap-1.5">
        {t("Plan")}
        {view.mode === "test" && (
          <span className="rounded bg-[var(--mac-amber)]/15 px-1 py-px text-[9.5px] font-semibold tracking-wide text-amber-200">{t("TEST MODE")}</span>
        )}
      </div>
      <div className="group">
        {view.status === "own-key" ? (
          <div className="row">
            <div className="min-w-0 flex-1">
              <div className="truncate">{t("Your own key — unlimited, never metered")}</div>
              {view.message && <p className="row-hint line-clamp-2">{view.message}</p>}
            </div>
          </div>
        ) : view.status === "signed-out" || view.status === "revoked" ? (
          <SignIn view={view} onView={setView} />
        ) : SIGNED_IN.includes(view.status) ? (
          <Account view={view} onView={setView} upgradeOpen={upgradeOpen} setUpgradeOpen={setUpgradeOpen} />
        ) : null}
      </div>
    </section>
  )
}

function Message({ view }: { view: PlanView }) {
  const text = view.message ?? (FALLBACK_MESSAGES[view.status] ? t(FALLBACK_MESSAGES[view.status]!) : "")
  if (!text) return null
  const tone = view.status === "exhausted" || view.status === "payment-failed" || view.status === "expired" || view.status === "revoked" ? "text-amber-200" : "text-[var(--ink-2)]"
  return <p className={cn("text-[11px] leading-snug", tone)}>{text}</p>
}

/** Email, then the code the server sent; test mode hands the code back so QA can type it. */
function SignIn({ view, onView }: { view: PlanView; onView: (v: PlanView) => void }) {
  const [step, setStep] = useState<"email" | "code">("email")
  const [email, setEmail] = useState(view.email ?? "")
  const [code, setCode] = useState("")
  const [testCode, setTestCode] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const codeRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (step === "code") codeRef.current?.focus()
  }, [step])

  const start = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await api.invoke("billing:sign-in-start", email.trim())
      setTestCode(res.testCode ?? null)
      setCode("")
      setStep("code")
    } catch (err) {
      setError(invokeError(err))
    } finally {
      setBusy(false)
    }
  }

  const verify = async () => {
    setBusy(true)
    setError(null)
    try {
      onView(await api.invoke("billing:sign-in-verify", email.trim(), code.trim()))
    } catch (err) {
      setError(invokeError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="px-3 py-2.5"
      onSubmit={(e) => {
        e.preventDefault()
        void (step === "email" ? start() : verify())
      }}
    >
      <Message view={view} />
      {step === "email" ? (
        <div className="mt-2 flex items-center gap-1.5">
          <label className="flex min-w-0 flex-1 items-center gap-2">
            <span className="shrink-0 text-[11.5px] text-[var(--ink-2)]">{t("Email")}</span>
            <input
              className="field min-w-0 flex-1"
              type="email"
              value={email}
              autoComplete="email"
              spellCheck={false}
              placeholder="you@example.com"
              aria-label={t("Email")}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <button type="submit" className="btn-mac btn-mac-primary h-[24px]" disabled={busy || !/\S+@\S+/.test(email.trim())}>
            {busy ? t("Sending…") : t("Send code")}
          </button>
        </div>
      ) : (
        <>
          <p className="mt-2 text-[11px] leading-snug text-[var(--ink-2)]">{t("We sent a code to {email}.", { email: email.trim() })}</p>
          <div className="mt-1.5 flex items-center gap-1.5">
            <label className="flex min-w-0 flex-1 items-center gap-2">
              <span className="shrink-0 text-[11.5px] text-[var(--ink-2)]">{t("Code")}</span>
              <input
                ref={codeRef}
                className="field min-w-0 flex-1"
                value={code}
                inputMode="numeric"
                autoComplete="one-time-code"
                spellCheck={false}
                aria-label={t("Code")}
                onChange={(e) => setCode(e.target.value)}
              />
            </label>
            <button type="submit" className="btn-mac btn-mac-primary h-[24px]" disabled={busy || !code.trim()}>
              {busy ? t("Signing in…") : t("Sign in")}
            </button>
          </div>
          <div className="mt-1.5 flex items-center gap-2 text-[10.5px] text-[var(--ink-3)]">
            {testCode && (
              <span>
                {t("Test mode code")}: <span className="selectable font-mono text-[var(--ink-2)]">{testCode}</span>
              </span>
            )}
            <button
              type="button"
              className="ml-auto text-[var(--mac-blue)] hover:text-white"
              onClick={() => {
                setStep("email")
                setError(null)
              }}
            >
              {t("Use a different email")}
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className={ERROR}>
          {error}
        </p>
      )}
    </form>
  )
}

type Busy = "refresh" | "cancel" | "sign-out" | null

/** A signed-in account: what is left, when it renews, and the ways to change it. */
function Account({
  view,
  onView,
  upgradeOpen,
  setUpgradeOpen
}: {
  view: PlanView
  onView: (v: PlanView) => void
  upgradeOpen: boolean
  setUpgradeOpen: (open: boolean) => void
}) {
  const [busy, setBusy] = useState<Busy>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const keepRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)

  const plan = view.plan ?? "free"
  const left = Math.max(0, view.minutesLeft ?? 0)
  const total = Math.max(0, view.minutesTotal ?? 0)
  const used = total > 0 ? Math.min(total, Math.max(0, total - left)) : 0
  const share = total > 0 ? used / total : 0
  const lapsed = view.status === "expired" || view.status === "payment-failed"
  // Lapsed subscriptions can buy either plan again; otherwise only plans above the current one are offered.
  const offers: PaidPlan[] = lapsed ? ["pro", "unlimited"] : plan === "free" ? ["pro", "unlimited"] : plan === "pro" ? ["unlimited"] : []
  const canCancel = plan !== "free" && !view.cancelAtPeriodEnd && view.status !== "expired"

  // Cancelling is destructive: ask first, Esc keeps the plan, and focus starts on Keep.
  useEffect(() => {
    if (!confirmCancel) return
    keepRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        setConfirmCancel(false)
        cancelRef.current?.focus()
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [confirmCancel])

  const run = async (kind: Exclude<Busy, null>, ask: () => Promise<PlanView>) => {
    setBusy(kind)
    setError(null)
    try {
      onView(await ask())
    } catch (err) {
      setError(invokeError(err))
    } finally {
      setBusy(null)
    }
  }

  const periodLine = view.periodEnd
    ? view.cancelAtPeriodEnd
      ? t("Cancels at period end · {date}", { date: formatDay(view.periodEnd) })
      : plan === "free"
        ? t("Monthly hours reset {date}", { date: formatDay(view.periodEnd) })
        : t("Renews {date}", { date: formatDay(view.periodEnd) })
    : view.cancelAtPeriodEnd
      ? t("Cancels at period end")
      : ""

  return (
    <>
      <div className="row">
        <div className="min-w-0 flex-1">
          <div className="truncate">
            {t(PLAN_NAMES[plan])}
            {view.email && <span className="ml-1.5 text-[11px] text-[var(--ink-3)]">{view.email}</span>}
          </div>
          {periodLine && <p className="row-hint truncate">{periodLine}</p>}
        </div>
        <div className="shrink-0 text-right">
          <div className="text-[12px] tabular-nums">
            {t("{time} left", { time: formatMinutes(left) })}
            {view.estimated && (
              <span className="ml-1 text-[10.5px] text-[var(--ink-3)]" title={t("Counted on this computer until the next sync; it only goes down.")}>
                {t("estimated")}
              </span>
            )}
          </div>
          {(view.signupMinutesLeft ?? 0) > 0 && (
            <p className="row-hint">{t("incl. {time} signup hours, never expire", { time: formatMinutes(view.signupMinutesLeft ?? 0) })}</p>
          )}
          {(view.queued ?? 0) > 0 && <p className="row-hint">{t("{n} min waiting to sync", { n: view.queued ?? 0 })}</p>}
        </div>
      </div>

      <div className="border-t border-white/[0.06] px-3 py-2">
        {total > 0 && (
          <div
            role="progressbar"
            aria-label={t("AI hours used")}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={used}
            aria-valuetext={t("{time} left of {total}", { time: formatMinutes(left), total: formatMinutes(total) })}
            className="h-1.5 w-full overflow-hidden rounded-full bg-white/10"
          >
            <div
              className={cn(
                "h-full rounded-full transition-[width]",
                left <= 0 ? "bg-[var(--mac-red)]" : share >= WARN_AT ? "bg-[var(--mac-amber)]" : "bg-[var(--mac-blue)]"
              )}
              style={{ width: `${Math.round(share * 100)}%` }}
            />
          </div>
        )}
        <div className={cn(total > 0 && "mt-2")}>
          <Message view={view} />
        </div>

        {confirmCancel ? (
          <div
            role="alertdialog"
            aria-label={t("Cancel your plan?")}
            className="mt-2 flex items-center gap-2 rounded-md bg-[var(--mac-red)]/10 px-2 py-1.5 text-[11px] text-white/80"
          >
            <span className="min-w-0 flex-1 leading-snug">
              {view.periodEnd
                ? t("Cancel {plan}? It stays until {date}, then you are on Free.", { plan: t(PLAN_NAMES[plan]), date: formatDay(view.periodEnd) })
                : t("Cancel {plan}? It stays until the period ends, then you are on Free.", { plan: t(PLAN_NAMES[plan]) })}
            </span>
            <button ref={keepRef} type="button" className="btn-mac h-[24px]" onClick={() => setConfirmCancel(false)}>
              {t("Keep")}
            </button>
            <button
              type="button"
              className="btn-mac h-[24px] text-[var(--mac-red)]"
              disabled={busy !== null}
              onClick={() => {
                setConfirmCancel(false)
                void run("cancel", () => api.invoke("billing:cancel"))
              }}
            >
              {t("Cancel plan")}
            </button>
          </div>
        ) : (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {offers.length > 0 && !upgradeOpen && (
              <button type="button" className="btn-mac btn-mac-primary h-[24px]" onClick={() => setUpgradeOpen(true)}>
                {view.status === "payment-failed" ? t("Update card") : lapsed ? t("Choose a plan") : t("Upgrade")}
              </button>
            )}
            {view.status === "offline" && (
              <button type="button" className="btn-mac h-[24px]" disabled={busy !== null} onClick={() => void run("refresh", () => api.invoke("billing:refresh"))}>
                <RefreshCw className={cn("mr-1 inline h-3 w-3", busy === "refresh" && "animate-spin")} />
                {t("Retry")}
              </button>
            )}
            {view.status === "exhausted" && (
              <button type="button" className="btn-mac h-[24px]" onClick={() => void api.invoke("ownkey:request").catch(() => {})}>
                {t("Use your own key")}
              </button>
            )}
            <span className="flex-1" />
            {canCancel && (
              <button ref={cancelRef} type="button" className="btn-mac h-[24px]" disabled={busy !== null} onClick={() => setConfirmCancel(true)}>
                {busy === "cancel" ? t("Cancelling…") : t("Cancel plan")}
              </button>
            )}
            <button type="button" className="btn-mac h-[24px]" disabled={busy !== null} onClick={() => void run("sign-out", () => api.invoke("billing:sign-out"))}>
              {busy === "sign-out" ? t("Signing out…") : t("Sign out")}
            </button>
          </div>
        )}
        {error && (
          <p role="alert" className={ERROR}>
            {error}
          </p>
        )}
      </div>

      {upgradeOpen && offers.length > 0 && <Upgrade offers={offers} onView={onView} onClose={() => setUpgradeOpen(false)} />}
    </>
  )
}

/** One button per plan on offer; each opens a card field. Test mode only: the server never charges a card. */
function Upgrade({ offers, onView, onClose }: { offers: PaidPlan[]; onView: (v: PlanView) => void; onClose: () => void }) {
  const [plan, setPlan] = useState<PaidPlan | null>(null)
  const [card, setCard] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cardRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (plan) cardRef.current?.focus()
  }, [plan])

  const pay = async () => {
    if (!plan) return
    setBusy(true)
    setError(null)
    try {
      onView(await api.invoke("billing:checkout", plan, digitsOnly(card)))
      setCard("")
      onClose()
    } catch (err) {
      setError(invokeError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="border-t border-white/[0.06] bg-white/[0.03] px-3 py-2.5"
      aria-label={t("Upgrade")}
      onSubmit={(e) => {
        e.preventDefault()
        void pay()
      }}
      onKeyDown={(e) => {
        // Esc closes the form; it must not reach the panel and hide the window as well.
        if (e.key === "Escape") {
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {offers.map((id) => (
          <button
            key={id}
            type="button"
            className={cn("btn-mac h-[24px]", plan === id && "btn-mac-primary")}
            aria-pressed={plan === id}
            onClick={() => {
              setPlan(id)
              setError(null)
            }}
          >
            {planOffer(id)}
          </button>
        ))}
        <button type="button" className="ml-auto text-[11px] text-[var(--ink-3)] hover:text-white" onClick={onClose}>
          {t("Cancel")}
        </button>
      </div>
      {plan && (
        <>
          <div className="mt-2 flex items-center gap-1.5">
            <label className="flex min-w-0 flex-1 items-center gap-2">
              <span className="shrink-0 text-[11.5px] text-[var(--ink-2)]">{t("Card number")}</span>
              <input
                ref={cardRef}
                className="field min-w-0 flex-1 font-mono"
                value={card}
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                aria-label={t("Card number")}
                aria-describedby="plan-card-hint"
                onChange={(e) => setCard(e.target.value)}
              />
            </label>
            <button type="submit" className="btn-mac btn-mac-primary h-[24px]" disabled={busy || digitsOnly(card).length < 12}>
              {busy ? t("Paying…") : t("Pay ${price}", { price: PLAN_RULES[plan].priceUsd })}
            </button>
          </div>
          <p id="plan-card-hint" className="mt-1.5 text-[10.5px] text-[var(--ink-3)]">
            {t("Test mode: {card}", { card: groupDigits(TEST_CARDS.success) })}
          </p>
        </>
      )}
      {error && (
        <p role="alert" className={ERROR}>
          {error}
        </p>
      )}
    </form>
  )
}

/** True when answers come from the signed-in plan (billing on, signed in), so the panel must not ask for a key. */
export function onPlan(view: PlanView | null): view is PlanView {
  return Boolean(view && view.plan && view.status !== "billing-off" && view.status !== "signed-out")
}

/**
 * The Answers footer for a plan user without an own key: where answers come from and what is left,
 * in place of "Connect a provider". An own key stays one click away.
 */
export function PlanFooter({ view, onOwnKey }: { view: PlanView; onOwnKey: () => void }) {
  const left = formatMinutes(Math.max(0, view.minutesLeft ?? 0))
  const plan = view.plan ? t(PLAN_NAMES[view.plan]) : ""
  return (
    <div className="flex items-center gap-1.5 border-t border-[var(--hairline)] px-3 py-1.5 text-[11px] text-[var(--ink-3)]">
      <span className="min-w-0 flex-1 truncate">
        {view.status === "exhausted" || view.status === "revoked" || view.status === "expired" || view.status === "payment-failed"
          ? view.message || t("Meetmax AI · {plan} · no hours left", { plan })
          : t("Meetmax AI · {plan} · {time} left", { plan, time: left })}
        {view.mode === "test" && <span className="ml-1.5 text-[9.5px] font-semibold tracking-wide text-amber-200">{t("TEST MODE")}</span>}
      </span>
      <button type="button" className="font-medium text-[var(--mac-blue)] hover:text-white" onClick={onOwnKey}>
        {t("Use own key")}
      </button>
    </div>
  )
}

/**
 * One slim line at the top of the Answers tab: the 80 % warning (dismissed once per billing period) or,
 * once the hours are gone, the paywall with its two ways out. Never a modal, never in the way of a meeting.
 */
export function PlanBanner() {
  const [view] = usePlanView()
  const [dismissed, setDismissed] = useState<string | null>(null)
  if (!view || view.status === "billing-off") return null

  if (view.paywall) {
    return (
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--mac-red)]/20 bg-[var(--mac-red)]/10 px-3 py-1 text-[11px] text-white/80">
        <span className="min-w-0 flex-1 truncate">{t("Out of AI hours. Transcription keeps working.")}</span>
        <button type="button" className="btn-mac btn-mac-primary h-[22px]" onClick={requestUpgrade}>
          {t("Upgrade")}
        </button>
        <button type="button" className="btn-mac h-[22px]" onClick={() => void api.invoke("ownkey:request").catch(() => {})}>
          {t("Use your own key")}
        </button>
      </div>
    )
  }

  if (!view.warn) return null
  const key = warnDismissKey(view.periodEnd)
  if (dismissed === key || readFlag(key)) return null
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-[var(--mac-amber)]/20 bg-[var(--mac-amber)]/10 px-3 py-1 text-[11px] text-amber-200">
      <span className="min-w-0 flex-1 truncate">{t("{pct}% of your AI hours used", { pct: Math.round(WARN_AT * 100) })}</span>
      <button
        type="button"
        className="rounded p-0.5 text-amber-200/70 hover:bg-white/10 hover:text-white"
        title={t("Dismiss")}
        aria-label={t("Dismiss")}
        onClick={() => {
          writeFlag(key)
          setDismissed(key)
        }}
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  )
}

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1"
  } catch {
    return false
  }
}

function writeFlag(key: string): void {
  try {
    window.localStorage.setItem(key, "1")
  } catch {
    // Storage can be unavailable; the banner still hides for this session.
  }
}
