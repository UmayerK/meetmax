/**
 * Plans: the contract shared by the app, the plan screens and the test-mode billing server.
 *
 * Rules (docs/plans/1.12.0.md, fixed): usage counts meeting minutes, not answers. Free gets 5 h once at
 * signup (never expires) plus 2 h every month (no rollover). Pro is $15/month for 30 h. Unlimited is
 * $30/month with a 200 h soft cap that is never enforced mid-meeting. Own key: free, unlimited, never
 * metered, no account.
 *
 * Trust model (docs/plans/1.12.0-design.md): hours are only ever granted by the server. Everything the
 * client stores is a cache the server signed; a cache that fails verification, or comes from another
 * server, is treated as "signed-out", never as hours. The client may only ever make its own estimate
 * SMALLER between syncs.
 *
 * Nothing in this file does I/O; the answer path may call `aiAllowed` (a pure read).
 */

export type PlanId = "free" | "pro" | "unlimited"

export interface PlanRule {
  id: PlanId
  priceUsd: number
  /** Granted once, at signup, never expires. */
  signupMinutes: number
  /** Granted at the start of every billing month; unused minutes do not roll over. */
  monthlyMinutes: number
  /** A soft cap is shown but never stops a meeting. */
  softCap: boolean
}

export const PLAN_RULES: Record<PlanId, PlanRule> = {
  free: { id: "free", priceUsd: 0, signupMinutes: 5 * 60, monthlyMinutes: 2 * 60, softCap: false },
  pro: { id: "pro", priceUsd: 15, signupMinutes: 0, monthlyMinutes: 30 * 60, softCap: false },
  unlimited: { id: "unlimited", priceUsd: 30, signupMinutes: 0, monthlyMinutes: 200 * 60, softCap: true }
}

/** Share of the allowance used at which the one, non-blocking warning shows. */
export const WARN_AT = 0.8

/**
 * signed-out: billing is on but no account; ok / warning / exhausted: the server's numbers;
 * offline: last verified numbers, usage queued; expired / payment-failed / revoked: subscription or
 * account problems with a way out; own-key: the user's provider answers, never metered;
 * billing-off: the build ships with plans off (the default) — today's behaviour exactly.
 */
export type EntitlementStatus =
  | "billing-off"
  | "own-key"
  | "signed-out"
  | "ok"
  | "warning"
  | "exhausted"
  | "offline"
  | "expired"
  | "payment-failed"
  | "revoked"

/** What the server says about one account. Signed by the server; the client never edits it. */
export interface ServerEntitlement {
  accountId: string
  /** Origin of the server that issued it (scheme://host:port). A cache from another origin is ignored. */
  origin: string
  plan: PlanId
  /** Signup minutes still unused (free plan only; never expire). */
  signupMinutesLeft: number
  /** This month's allowance and what is left of it. */
  monthlyMinutes: number
  monthlyMinutesLeft: number
  /** Minutes metered this period, all buckets. */
  usedThisPeriod: number
  /** What was usable at the start of this period (monthly + signup minutes left then); the bar's total. */
  allowanceThisPeriod: number
  /** ms since epoch, server clock. */
  periodStart: number
  periodEnd: number
  /** Subscription set to end at periodEnd (degrades to free then). */
  cancelAtPeriodEnd: boolean
  subscription: "none" | "active" | "past-due" | "expired"
  revoked: boolean
  /** Server clock when this was issued. */
  issuedAt: number
}

/** Envelope the server returns; `sig` is base64 Ed25519 over the exact `payload` string. */
export interface SignedEntitlement {
  payload: string
  sig: string
}

/** One metered slice of a meeting. `id` is a random UUID; the server ignores an id it has seen. */
export interface UsageEvent {
  id: string
  /** Random per meeting; never a title, path or transcript text. */
  meetingKey: string
  /** Whole minutes, 1..5. */
  minutes: number
  /** Client clock, informational only: the server never grants or resets from it. */
  at: number
  /**
   * Local only, never sent: the account this was recorded under (from the verified entitlement). The meter
   * sends an event only while that account is signed in; the server derives the account from the token.
   */
  accountId?: string
}

/** What the renderer is shown. No token, no account secrets. */
export interface PlanView {
  status: EntitlementStatus
  plan?: PlanId
  email?: string
  /** Minutes the user can still use (signup + monthly), from the server or the local down-only estimate. */
  minutesLeft?: number
  /** The allowance the bar is drawn against (signup granted + this month's). */
  minutesTotal?: number
  /** Of minutesLeft, the signup minutes (Free): they never expire, unlike the month's. */
  signupMinutesLeft?: number
  usedThisPeriod?: number
  periodEnd?: number
  cancelAtPeriodEnd?: boolean
  /** True between syncs: the number is a local estimate that only goes down. */
  estimated?: boolean
  /** Usage events waiting to be sent (offline queue length). */
  queued?: number
  /** The 80 % warning should show (once; dismissed state is the renderer's). */
  warn?: boolean
  /** A meeting that started with hours left keeps its answers until it ends. */
  graceMeeting?: boolean
  /** The paywall shows: exhausted (or soft-capped) and no meeting in progress. */
  paywall?: boolean
  /** Plain words for the current state, always with a way out. */
  message?: string
  /** "test" when pointed at the loopback test-mode server; the screens label it. */
  mode?: "test"
}

/** Total minutes still usable. Free spends signup minutes after the month's minutes. */
export function minutesLeft(e: Pick<ServerEntitlement, "signupMinutesLeft" | "monthlyMinutesLeft">): number {
  return Math.max(0, e.signupMinutesLeft) + Math.max(0, e.monthlyMinutesLeft)
}

/**
 * Spend `minutes` against an entitlement: this month's minutes first (they expire), then signup minutes.
 * Pure; the server applies it, the client uses it only for its down-only estimate.
 */
export function spend<T extends Pick<ServerEntitlement, "signupMinutesLeft" | "monthlyMinutesLeft" | "usedThisPeriod">>(
  e: T,
  minutes: number
): T {
  const m = Math.max(0, Math.floor(minutes))
  const fromMonthly = Math.min(Math.max(0, e.monthlyMinutesLeft), m)
  const fromSignup = Math.min(Math.max(0, e.signupMinutesLeft), m - fromMonthly)
  return {
    ...e,
    monthlyMinutesLeft: e.monthlyMinutesLeft - fromMonthly,
    signupMinutesLeft: e.signupMinutesLeft - fromSignup,
    usedThisPeriod: e.usedThisPeriod + m
  }
}

/** Status from a verified server entitlement (online). Soft-capped plans never become "exhausted". */
export function statusOf(e: ServerEntitlement): EntitlementStatus {
  if (e.revoked) return "revoked"
  if (e.subscription === "past-due") return "payment-failed"
  if (e.subscription === "expired") return "expired"
  const left = minutesLeft(e)
  if (left <= 0) return PLAN_RULES[e.plan].softCap ? "warning" : "exhausted"
  if (e.allowanceThisPeriod > 0 && e.usedThisPeriod / e.allowanceThisPeriod >= WARN_AT) return "warning"
  return "ok"
}

/**
 * The one check on the answer path: a synchronous read of an in-memory view.
 * Answers are allowed when billing is off, the user's own key answers, or the account has minutes —
 * and also for the rest of a meeting that started with minutes left (never cut a meeting off).
 */
export function aiAllowed(view: Pick<PlanView, "status" | "graceMeeting">): boolean {
  switch (view.status) {
    case "billing-off":
    case "own-key":
    case "ok":
    case "warning":
    case "offline":
      return true
    default:
      return view.graceMeeting === true
  }
}

/** Test cards understood by the test-mode server (never a real payment provider). */
export const TEST_CARDS = {
  success: "4242424242424242",
  declined: "4000000000000002",
  /** Succeeds now, fails the next renewal: drives the payment-failed state. */
  failsRenewal: "4000000000000341"
} as const

/** HTTP API of the billing server (all JSON; Authorization: Bearer <token> except auth/*). */
export interface BillingApi {
  "POST /v1/auth/start": { body: { email: string }; res: { ok: true; testCode?: string } }
  "POST /v1/auth/verify": { body: { email: string; code: string; machine: string }; res: { token: string; entitlement: SignedEntitlement } }
  "GET /v1/entitlement": { body: null; res: { entitlement: SignedEntitlement } }
  "POST /v1/usage": { body: { events: UsageEvent[] }; res: { accepted: number; duplicates: number; entitlement: SignedEntitlement } }
  "POST /v1/checkout": { body: { plan: Exclude<PlanId, "free">; card: string; idempotencyKey: string }; res: { paymentId: string; entitlement: SignedEntitlement } }
  "POST /v1/cancel": { body: null; res: { entitlement: SignedEntitlement } }
  "POST /v1/chat/completions": { body: unknown; res: unknown }
}

/** Model names the relay understands; it maps them to its own upstream models. */
export const RELAY_MODELS = { fast: "meetmax-fast", accurate: "meetmax-accurate" } as const

/**
 * The pre-filled model for an OpenRouter key: fastest first word with top-tier answers and no hidden
 * thinking (docs/plans/1.13.0/model-research.md). Never overrides a model the user chose.
 */
export const RECOMMENDED_OPENROUTER_MODEL = "qwen/qwen3-next-80b-a3b-instruct"
