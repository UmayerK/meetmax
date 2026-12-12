import fs from "node:fs"
import path from "node:path"
import { EventEmitter } from "node:events"
import { createPublicKey, randomUUID, verify, type KeyObject } from "node:crypto"
import {
  aiAllowed,
  minutesLeft,
  spend,
  statusOf,
  type EntitlementStatus,
  type PlanId,
  type PlanView,
  type ServerEntitlement,
  type SignedEntitlement,
  type UsageEvent
} from "../../shared/plans"
import { t } from "../../shared/i18n"
import type { SecretBox } from "./ownKey"
import { providerFetch } from "./transport"

/**
 * Client side of plans (docs/plans/1.12.0-design.md). Hours are granted only by the server: everything
 * kept here is a cache the server signed, verified on load and on every response. A cache that fails the
 * signature, comes from another server or another account is dropped (signed-out), never trusted.
 * Between syncs the shown balance is the last verified one minus the usage still queued — it only goes down.
 *
 * Billing is OFF unless test mode is configured by env; then `view()` is always "billing-off" and this
 * service never makes a request.
 *
 * Events: "view" (PlanView)
 */

export interface BillingConfig {
  /** Server base URL without a trailing slash, e.g. http://127.0.0.1:4848 */
  url: string
  /** scheme://host:port of `url`; signed entitlements must carry exactly this. */
  origin: string
  /** Ed25519 public key, base64 SPKI DER. */
  publicKeyB64: string
}

const LOOPBACK = new Set(["127.0.0.1", "localhost"])

/** Test mode only, loopback only, with a public key: anything else is billing off (the shipped default). */
export function billingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BillingConfig | null {
  if (env.MEETMAX_BILLING_MODE !== "test") return null
  const raw = (env.MEETMAX_BILLING_URL ?? "").trim()
  const publicKeyB64 = (env.MEETMAX_BILLING_PUBKEY ?? "").trim()
  if (!raw || !publicKeyB64) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null
  if (!LOOPBACK.has(url.hostname.toLowerCase())) return null
  if (url.username || url.password) return null
  return { url: `${url.origin}${url.pathname}`.replace(/\/+$/, ""), origin: url.origin, publicKeyB64 }
}

export interface UsageAck {
  accepted: number
  duplicates: number
  entitlement: SignedEntitlement
}

export interface BillingDeps {
  config: BillingConfig | null
  /** billing.json in userData. */
  file: string
  /** Seals the token at rest (the OS keychain in the app). */
  box: SecretBox
  hasOwnKey: () => boolean
  /** machineHash() — sent at sign-in so signup minutes are granted once per machine. */
  machine: () => string
  fetch?: typeof fetch
  now?: () => number
}

interface CacheFile {
  token: string
  email: string
  accountId: string
  signed: SignedEntitlement
  revoked?: boolean
}

/** A server answer that is not 2xx; `status` 0 = no answer at all (offline). */
class BillingHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> | null = null
  ) {
    super(message)
  }
}

/** A cache whose server clock stamp (issuedAt) is older than this no longer allows AI until a fresh sync. */
export const OFFLINE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 10_000
const CHECKOUT_RETRY_MS = 60_000

const NUMBER_FIELDS = [
  "signupMinutesLeft",
  "monthlyMinutes",
  "monthlyMinutesLeft",
  "usedThisPeriod",
  "allowanceThisPeriod",
  "periodStart",
  "periodEnd",
  "issuedAt"
] as const

function isEntitlement(e: unknown): e is ServerEntitlement {
  if (!e || typeof e !== "object") return false
  const o = e as Record<string, unknown>
  if (typeof o.accountId !== "string" || !o.accountId) return false
  if (typeof o.origin !== "string") return false
  if (o.plan !== "free" && o.plan !== "pro" && o.plan !== "unlimited") return false
  if (!NUMBER_FIELDS.every((k) => typeof o[k] === "number" && Number.isFinite(o[k]))) return false
  if (typeof o.cancelAtPeriodEnd !== "boolean" || typeof o.revoked !== "boolean") return false
  return o.subscription === "none" || o.subscription === "active" || o.subscription === "past-due" || o.subscription === "expired"
}

const MESSAGES: Record<EntitlementStatus, string> = {
  "billing-off": "Plans are off in this build. Answers use your own API key.",
  "own-key": "Your own API key answers. Unlimited and never metered.",
  "signed-out": "Sign in with your email to use Meetmax AI hours, or connect your own API key.",
  ok: "AI answers are on.",
  warning: "You have used most of your AI hours this period. Upgrade or connect your own key to keep going.",
  exhausted: "You have used your AI hours. Transcription keeps working. Upgrade or connect your own key for answers.",
  offline: "Offline. Answers continue; usage will sync when you're back.",
  expired: "Your subscription has ended. Renew it, use the free hours, or connect your own key.",
  "payment-failed": "Your last payment failed. Update your card to keep Pro.",
  revoked: "This account was turned off. Sign in with another account or connect your own key."
}

/** How often the entitlement is re-read from the server while the app runs. */
export const REVALIDATE_MS = 5 * 60_000

const STALE_MESSAGE = "Meetmax has not reached the plans server for over 7 days, so AI answers are paused. Reconnect to the internet to sync, or connect your own API key."

export class BillingService extends EventEmitter {
  private readonly now: () => number
  private key: KeyObject | null = null
  private token: string | null = null
  private email: string | null = null
  private ent: ServerEntitlement | null = null
  private signed: SignedEntitlement | null = null
  private offline = false
  private revoked = false
  private meetingActive = false
  private grace = false
  /** Usage events not yet acknowledged by the server, by id (the meter's queue). */
  private pending = new Map<string, { minutes: number; accountId?: string }>()
  /** authed() calls run one at a time, so a slower older response can never land after a newer one. */
  private chain: Promise<unknown> = Promise.resolve()
  private checkoutKey: { plan: string; card: string; key: string; at: number } | null = null
  private lastEmitted = ""
  /** A revalidate() is in flight (the periodic re-read of the entitlement). */
  private revalidating = false
  /** When the entitlement was last read from the server. */
  private lastSync = 0
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly deps: BillingDeps) {
    super()
    this.now = deps.now ?? Date.now
    if (deps.config) {
      try {
        this.key = createPublicKey({ key: Buffer.from(deps.config.publicKeyB64, "base64"), format: "der", type: "spki" })
      } catch {
        this.key = null
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Synchronous reads (the answer path)

  /** In-memory only: no I/O, no await. */
  view(): PlanView {
    const config = this.deps.config
    if (!config) return { status: "billing-off", message: t(MESSAGES["billing-off"]) }
    if (this.deps.hasOwnKey()) return { status: "own-key", mode: "test", message: t(MESSAGES["own-key"]) }
    if (!this.token || !this.ent) return { status: "signed-out", mode: "test", message: t(MESSAGES["signed-out"]) }

    // Only this account's queued usage is subtracted (events of another account are held by the meter).
    let queuedMinutes = 0
    let queuedCount = 0
    for (const p of this.pending.values()) {
      if (p.accountId !== undefined && p.accountId !== this.ent.accountId) continue
      queuedMinutes += p.minutes
      queuedCount++
    }
    const estimate = spend(this.ent, queuedMinutes)
    let status: EntitlementStatus = this.revoked ? "revoked" : statusOf(estimate)
    const stale = this.isStale()
    if ((this.offline || stale) && (status === "ok" || status === "warning")) status = "offline"
    const graceMeeting = this.grace && this.meetingActive && status !== "revoked"
    const left = Math.min(minutesLeft(estimate), minutesLeft(this.ent))
    return {
      status,
      plan: this.ent.plan,
      email: this.email ?? undefined,
      minutesLeft: left,
      minutesTotal: this.ent.allowanceThisPeriod,
      signupMinutesLeft: Math.max(0, Math.min(estimate.signupMinutesLeft, this.ent.signupMinutesLeft)),
      usedThisPeriod: estimate.usedThisPeriod,
      periodEnd: this.ent.periodEnd,
      cancelAtPeriodEnd: this.ent.cancelAtPeriodEnd,
      estimated: queuedCount > 0,
      queued: queuedCount,
      warn: status === "warning",
      graceMeeting,
      paywall: status === "exhausted" && !graceMeeting,
      message: stale && status === "offline" ? t(STALE_MESSAGE) : t(MESSAGES[status]),
      mode: "test"
    }
  }

  /** The last verified numbers are older than the offline window (server clock stamp vs now). */
  private isStale(): boolean {
    return !!this.ent && this.now() - this.ent.issuedAt > OFFLINE_WINDOW_MS
  }

  aiAllowed(): boolean {
    const v = this.view()
    // A stale cache shows its numbers but grants no AI until a fresh verified response (a meeting already
    // in progress is never cut off).
    if (v.status === "offline" && this.isStale() && !v.graceMeeting) return false
    return aiAllowed(v)
  }

  /** The signed-in account the verified entitlement belongs to; null when signed out. */
  accountId(): string | null {
    return this.token && this.ent ? this.ent.accountId : null
  }

  /** For the LLM relay route: null when billing is off or nobody is signed in. Never log the token. */
  relayAuth(): { baseUrl: string; token: string } | null {
    if (!this.deps.config || !this.token) return null
    return { baseUrl: `${this.deps.config.url}/v1`, token: this.token }
  }

  // ---------------------------------------------------------------------------------------------
  // Meter hooks

  /** The meter's current queue (events not yet acknowledged); the estimate subtracts them. */
  applyUsage(queued: readonly UsageEvent[]): void {
    this.pending = new Map(queued.map((e) => [e.id, { minutes: Math.max(0, Math.floor(e.minutes)), accountId: e.accountId }]))
    this.changed()
  }

  /** A meeting that starts while AI is allowed keeps answers until it ends (never cut a meeting off). */
  setMeetingActive(active: boolean): void {
    if (active) {
      if (!this.meetingActive) {
        this.grace = false
        this.grace = this.aiAllowed()
        this.meetingActive = true
      }
    } else {
      this.meetingActive = false
      this.grace = false
    }
    this.changed()
  }

  /** POST /v1/usage. Resolves only when the server acknowledged the whole batch; throws otherwise. */
  async postUsage(events: UsageEvent[]): Promise<UsageAck> {
    // Only the four wire fields leave the machine; the server derives the account from the token.
    const wire = events.map(({ id, meetingKey, minutes, at }) => ({ id, meetingKey, minutes, at }))
    return this.authed<UsageAck>("POST", "/v1/usage", { events: wire }, (res) => {
      // Acked events stop being subtracted only once the new entitlement verified and was applied;
      // otherwise they stay queued here (and in the meter) so the shown balance never rises.
      if (!this.accept(res?.entitlement, events)) throw new Error(t("The server's answer could not be verified. Try again."))
    })
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle

  /** Loads and verifies the cache (sync), then refreshes in the background. The promise never rejects. */
  start(): Promise<void> {
    if (!this.deps.config) return Promise.resolve()
    this.load()
    this.changed()
    this.timer ??= setInterval(() => this.revalidate(), REVALIDATE_MS).unref?.() ?? null
    if (!this.token || this.deps.hasOwnKey()) return Promise.resolve()
    return this.refresh().then(
      () => undefined,
      () => undefined
    )
  }

  /**
   * Re-read the entitlement if it has not been read for a while. The server is the only source of
   * hours, so a rollover, a charge, a cancellation or a revoke must show up without a restart.
   * One call at a time; never throws.
   */
  revalidate(maxAgeMs = REVALIDATE_MS): void {
    if (!this.deps.config || !this.token) return
    const now = this.now()
    if (this.revalidating || now - this.lastSync < maxAgeMs) return
    this.revalidating = true
    void this.refresh().then(
      () => {
        this.revalidating = false
      },
      () => {
        this.revalidating = false
      }
    )
  }

  async refresh(): Promise<PlanView> {
    if (!this.deps.config || !this.token) return this.view()
    try {
      const res = await this.authed<{ entitlement: SignedEntitlement }>("GET", "/v1/entitlement")
      this.lastSync = this.now()
      this.accept(res.entitlement)
    } catch {
      // authed() already moved the state (offline / signed-out / revoked)
    }
    return this.view()
  }

  async signInStart(email: string): Promise<{ ok: true; testCode?: string }> {
    if (!this.deps.config) throw new Error(t(MESSAGES["billing-off"]))
    const res = await this.request<{ ok: true; testCode?: string }>("POST", "/v1/auth/start", { email: email.trim() }, null)
    return typeof res.testCode === "string" ? { ok: true, testCode: res.testCode } : { ok: true }
  }

  async signInVerify(email: string, code: string): Promise<PlanView> {
    if (!this.deps.config) return this.view()
    const res = await this.request<{ token: string; entitlement: SignedEntitlement }>(
      "POST",
      "/v1/auth/verify",
      { email: email.trim(), code: code.trim(), machine: this.deps.machine() },
      null
    )
    const ent = this.verified(res.entitlement)
    if (!ent || typeof res.token !== "string" || !res.token) throw new Error(t("The server's answer could not be verified. Try again."))
    this.token = res.token
    this.email = email.trim()
    this.ent = ent
    this.signed = res.entitlement
    this.offline = false
    this.revoked = false
    this.save()
    this.changed()
    return this.view()
  }

  signOut(): PlanView {
    this.clearAccount()
    this.changed()
    return this.view()
  }

  async checkout(plan: Exclude<PlanId, "free">, card: string): Promise<PlanView> {
    if (!this.deps.config || !this.token) return this.view()
    const at = this.now()
    const prev = this.checkoutKey
    const key = prev && prev.plan === plan && prev.card === card && at - prev.at >= 0 && at - prev.at < CHECKOUT_RETRY_MS ? prev.key : randomUUID()
    this.checkoutKey = { plan, card, key, at: prev?.key === key ? prev.at : at }
    const res = await this.authed<{ paymentId: string; entitlement: SignedEntitlement }>("POST", "/v1/checkout", { plan, card, idempotencyKey: key })
    this.accept(res.entitlement)
    return this.view()
  }

  async cancel(): Promise<PlanView> {
    if (!this.deps.config || !this.token) return this.view()
    const res = await this.authed<{ entitlement: SignedEntitlement }>("POST", "/v1/cancel")
    this.accept(res.entitlement)
    return this.view()
  }

  // ---------------------------------------------------------------------------------------------
  // Internals

  private verified(signed: unknown): ServerEntitlement | null {
    const config = this.deps.config
    if (!config || !this.key || !signed || typeof signed !== "object") return null
    const { payload, sig } = signed as Partial<SignedEntitlement>
    if (typeof payload !== "string" || typeof sig !== "string") return null
    try {
      if (!verify(null, Buffer.from(payload, "utf8"), this.key, Buffer.from(sig, "base64"))) return null
      const e: unknown = JSON.parse(payload)
      if (!isEntitlement(e) || e.origin !== config.origin) return null
      return e
    } catch {
      return null
    }
  }

  /** A verified entitlement from the server replaces the cached one (server truth), for the same account only. */
  private accept(signed: SignedEntitlement, acked: readonly UsageEvent[] = []): boolean {
    const ent = this.verified(signed)
    if (!ent) {
      // Unverifiable answer: treat like no answer; keep the last verified numbers.
      this.offline = true
      this.changed()
      return false
    }
    if (this.ent && ent.accountId !== this.ent.accountId) {
      this.clearAccount()
      this.changed()
      return false
    }
    if (this.ent && (ent.issuedAt < this.ent.issuedAt || ent.periodStart < this.ent.periodStart || (ent.periodStart === this.ent.periodStart && ent.usedThisPeriod < this.ent.usedThisPeriod))) {
      // An older (replayed or overtaken) signed answer must never replace a newer one: keep what we have.
      this.changed()
      return false
    }
    for (const e of acked) this.pending.delete(e.id)
    this.ent = ent
    this.signed = signed
    this.offline = false
    this.revoked = ent.revoked
    this.save()
    this.changed()
    return true
  }

  /** One authed request at a time; `apply` runs inside the slot, before the next request starts. */
  private authed<T>(method: string, route: string, body?: unknown, apply?: (res: T) => void): Promise<T> {
    const run = () => this.authedNow<T>(method, route, body, apply)
    const p = this.chain.then(run, run)
    this.chain = p.catch(() => undefined)
    return p
  }

  private async authedNow<T>(method: string, route: string, body?: unknown, apply?: (res: T) => void): Promise<T> {
    if (!this.deps.config) throw new Error(t(MESSAGES["billing-off"]))
    const token = this.token
    if (!token) throw new BillingHttpError(401, t(MESSAGES["signed-out"]))
    let res: T
    try {
      res = await this.request<T>(method, route, body, token)
    } catch (err) {
      const status = err instanceof BillingHttpError ? err.status : 0
      if (this.token !== token) {
        throw err
      } else if (status === 401) {
        this.clearAccount()
      } else if (status === 403 && (route !== "/v1/checkout" || (err as BillingHttpError).body?.error === "revoked")) {
        // 403 = the account is turned off (a declined test card on checkout is not a revocation)
        this.revoked = true
        this.offline = false
        this.save()
      } else if (status === 0 || status >= 500) {
        this.offline = true
      }
      this.changed()
      throw err
    }
    // The account changed while this was in flight: that answer is not for the current account.
    if (this.token !== token) throw new BillingHttpError(0, t("The account changed while this request was running. Try again."))
    apply?.(res)
    return res
  }

  private async request<T>(method: string, route: string, body: unknown, token: string | null): Promise<T> {
    const config = this.deps.config
    if (!config) throw new Error(t(MESSAGES["billing-off"]))
    const headers: Record<string, string> = { accept: "application/json" }
    if (body !== undefined) headers["content-type"] = "application/json"
    if (token) headers.authorization = `Bearer ${token}`
    let res: Response
    try {
      res = await (this.deps.fetch ?? providerFetch)(`${config.url}${route}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    } catch {
      throw new BillingHttpError(0, t("Cannot reach the Meetmax plans server. Check your connection and try again."))
    }
    let json: Record<string, unknown> | null = null
    try {
      json = (await res.json()) as Record<string, unknown>
    } catch {
      json = null
    }
    if (!res.ok) {
      const said = typeof json?.message === "string" ? json.message : typeof json?.error === "string" ? json.error : ""
      throw new BillingHttpError(res.status, said ? t("The plans server said: {detail}", { detail: said.slice(0, 200) }) : t("The plans server answered with an error ({status}).", { status: res.status }), json)
    }
    if (!json) throw new BillingHttpError(0, t("The plans server sent an answer Meetmax could not read."))
    return json as T
  }

  private clearAccount(): void {
    this.token = null
    this.email = null
    this.ent = null
    this.signed = null
    this.offline = false
    this.revoked = false
    this.grace = false
    this.checkoutKey = null
    try {
      fs.rmSync(this.deps.file, { force: true })
    } catch {
      // a stale cache is re-verified on the next start
    }
  }

  private load(): void {
    let raw: string
    try {
      raw = fs.readFileSync(this.deps.file, "utf8")
    } catch {
      return
    }
    try {
      const c = JSON.parse(raw) as Partial<CacheFile>
      const ent = this.verified(c.signed)
      if (!ent || typeof c.token !== "string" || typeof c.email !== "string" || c.accountId !== ent.accountId) throw new Error("invalid")
      const token = this.deps.box.decrypt(c.token)
      if (!token) throw new Error("invalid")
      this.token = token
      this.email = c.email
      this.ent = ent
      this.signed = c.signed as SignedEntitlement
      this.revoked = c.revoked === true || ent.revoked
    } catch {
      this.clearAccount()
    }
  }

  private save(): void {
    if (!this.token || !this.ent || !this.signed) return
    try {
      const data: CacheFile = {
        token: this.deps.box.encrypt(this.token),
        email: this.email ?? "",
        accountId: this.ent.accountId,
        signed: this.signed,
        revoked: this.revoked || undefined
      }
      fs.mkdirSync(path.dirname(this.deps.file), { recursive: true })
      const tmp = `${this.deps.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
      fs.renameSync(tmp, this.deps.file)
    } catch {
      // Not cached: the next start signs in again. The token is never written unsealed.
    }
  }

  private changed(): void {
    const v = this.view()
    const key = JSON.stringify(v)
    if (key === this.lastEmitted) return
    this.lastEmitted = key
    this.emit("view", v)
  }
}
