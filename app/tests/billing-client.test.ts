import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { BillingService, billingConfigFromEnv, type BillingConfig } from "../electron/services/billing"
import { machineHash } from "../electron/services/machineId"
import type { SecretBox } from "../electron/services/ownKey"
import { PLAN_RULES, TEST_CARDS, type PlanId, type ServerEntitlement, type SignedEntitlement, type UsageEvent } from "../shared/plans"

// ------------------------------------------------------------------------------------------------
// A tiny in-test billing server: Ed25519-signed entitlements, email codes, usage dedupe, idempotent checkout.

interface Account {
  accountId: string
  email: string
  plan: PlanId
  signupMinutesLeft: number
  monthlyMinutes: number
  monthlyMinutesLeft: number
  usedThisPeriod: number
  allowanceThisPeriod: number
  subscription: ServerEntitlement["subscription"]
  revoked: boolean
  cancelAtPeriodEnd: boolean
  /** Bumped by a checkout: a new billing period (new periodStart), like the real server. */
  epoch?: number
}

function fakeServer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const accounts = new Map<string, Account>()
  const tokens = new Map<string, string>()
  const seenEvents = new Set<string>()
  const payments = new Map<string, string>()
  const checkoutKeys: string[] = []
  const machines = new Set<string>()
  let origin = ""

  const srv = { time: 1_700_000_100_000, ticks: 0 }
  const signEnt = (a: Account, key: KeyObject = privateKey, overrideOrigin?: string): SignedEntitlement => {
    const e: ServerEntitlement = {
      accountId: a.accountId,
      origin: overrideOrigin ?? origin,
      plan: a.plan,
      signupMinutesLeft: a.signupMinutesLeft,
      monthlyMinutes: a.monthlyMinutes,
      monthlyMinutesLeft: a.monthlyMinutesLeft,
      usedThisPeriod: a.usedThisPeriod,
      allowanceThisPeriod: a.allowanceThisPeriod,
      periodStart: 1_700_000_000_000 + (a.epoch ?? 0) * 1000,
      periodEnd: 1_702_592_000_000 + (a.epoch ?? 0) * 1000,
      cancelAtPeriodEnd: a.cancelAtPeriodEnd,
      subscription: a.subscription,
      revoked: a.revoked,
      issuedAt: srv.time + ++srv.ticks
    }
    const payload = JSON.stringify(e)
    return { payload, sig: sign(null, Buffer.from(payload), key).toString("base64") }
  }

  const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(json))
      }
      const route = `${req.method} ${req.url}`
      if (route === "POST /v1/auth/start") return send(200, { ok: true, testCode: "123456" })
      if (route === "POST /v1/auth/verify") {
        if (body.code !== "123456") return send(401, { error: "wrong code" })
        let a = accounts.get(body.email)
        if (!a) {
          const signup = machines.has(body.machine) ? 0 : PLAN_RULES.free.signupMinutes
          machines.add(body.machine)
          a = {
            accountId: randomUUID(),
            email: body.email,
            plan: "free",
            signupMinutesLeft: signup,
            monthlyMinutes: PLAN_RULES.free.monthlyMinutes,
            monthlyMinutesLeft: PLAN_RULES.free.monthlyMinutes,
            usedThisPeriod: 0,
            allowanceThisPeriod: signup + PLAN_RULES.free.monthlyMinutes,
            subscription: "none",
            revoked: false,
            cancelAtPeriodEnd: false
          }
          accounts.set(body.email, a)
        }
        const token = `tok_${randomUUID()}`
        tokens.set(token, body.email)
        return send(200, { token, entitlement: signEnt(a) })
      }
      const token = (req.headers.authorization ?? "").replace(/^Bearer /, "")
      const email = tokens.get(token)
      const a = email ? accounts.get(email) : undefined
      if (!a) return send(401, { error: "unauthorized" })
      if (a.revoked) return send(403, { error: "revoked" })
      if (route === "GET /v1/entitlement") return send(200, { entitlement: signEnt(a) })
      if (route === "POST /v1/usage") {
        let accepted = 0
        let duplicates = 0
        for (const ev of body.events as UsageEvent[]) {
          if (seenEvents.has(ev.id)) {
            duplicates++
            continue
          }
          seenEvents.add(ev.id)
          accepted++
          const fromMonthly = Math.min(a.monthlyMinutesLeft, ev.minutes)
          a.monthlyMinutesLeft -= fromMonthly
          a.signupMinutesLeft = Math.max(0, a.signupMinutesLeft - (ev.minutes - fromMonthly))
          a.usedThisPeriod += ev.minutes
        }
        return send(200, { accepted, duplicates, entitlement: signEnt(a) })
      }
      if (route === "POST /v1/checkout") {
        checkoutKeys.push(body.idempotencyKey)
        if (body.card === TEST_CARDS.declined) return send(402, { error: "declined" })
        if (!payments.has(body.idempotencyKey)) {
          payments.set(body.idempotencyKey, `pay_${payments.size + 1}`)
          a.plan = body.plan
          a.subscription = "active"
          a.monthlyMinutes = PLAN_RULES[body.plan as PlanId].monthlyMinutes
          a.monthlyMinutesLeft = a.monthlyMinutes
          a.allowanceThisPeriod = a.monthlyMinutes + a.signupMinutesLeft
          a.usedThisPeriod = 0
          a.epoch = (a.epoch ?? 0) + 1
        }
        return send(200, { paymentId: payments.get(body.idempotencyKey), entitlement: signEnt(a) })
      }
      if (route === "POST /v1/cancel") {
        a.cancelAtPeriodEnd = true
        return send(200, { entitlement: signEnt(a) })
      }
      send(404, { error: "not found" })
    })
  })

  return {
    publicKeyB64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    privateKey,
    accounts,
    tokens,
    payments,
    checkoutKeys,
    signEnt,
    clock: srv,
    reset() {
      srv.time = 1_700_000_100_000
      srv.ticks = 0
      accounts.clear()
      tokens.clear()
      seenEvents.clear()
      machines.clear()
    },
    get origin() {
      return origin
    },
    listen: () =>
      new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", () => {
          origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
          resolve()
        })
      ),
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

// ------------------------------------------------------------------------------------------------

const box: SecretBox = {
  encrypt: (s) => `enc:${Buffer.from(s).toString("base64").split("").reverse().join("")}`,
  decrypt: (s) => Buffer.from(s.slice(4).split("").reverse().join(""), "base64").toString()
}

const srv = fakeServer()
let dir: string
let config: BillingConfig
let file: string
let net: { offline: boolean; loseResponse: boolean }
let fetchSpy: ReturnType<typeof vi.fn>
let clock: number

function make(overrides: Partial<ConstructorParameters<typeof BillingService>[0]> = {}) {
  return new BillingService({
    config,
    file,
    box,
    hasOwnKey: () => false,
    machine: () => "machine-a",
    fetch: fetchSpy as unknown as typeof fetch,
    now: () => clock,
    ...overrides
  })
}

async function signedIn(email = "a@example.com", overrides: Partial<ConstructorParameters<typeof BillingService>[0]> = {}) {
  const b = make(overrides)
  await b.start()
  const { testCode } = await b.signInStart(email)
  await b.signInVerify(email, testCode!)
  return b
}

const ev = (n: number): UsageEvent[] => Array.from({ length: n }, () => ({ id: randomUUID(), meetingKey: "m1", minutes: 1, at: 0 }))

beforeAll(async () => {
  await srv.listen()
  config = billingConfigFromEnv({ MEETMAX_BILLING_MODE: "test", MEETMAX_BILLING_URL: srv.origin, MEETMAX_BILLING_PUBKEY: srv.publicKeyB64 })!
})
afterAll(() => srv.close())

beforeEach(() => {
  srv.reset()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-billing-"))
  file = path.join(dir, "billing.json")
  net = { offline: false, loseResponse: false }
  clock = 1_700_000_000_000
  fetchSpy = vi.fn(async (url: string, init: RequestInit) => {
    if (net.offline) throw new TypeError("fetch failed")
    const res = await fetch(url, init)
    if (net.loseResponse) throw new TypeError("socket hang up")
    return res
  })
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe("billingConfigFromEnv", () => {
  const ok = { MEETMAX_BILLING_MODE: "test", MEETMAX_BILLING_URL: "http://127.0.0.1:4848/", MEETMAX_BILLING_PUBKEY: "AAAA" }

  it("is on only in test mode, at a loopback URL, with a public key", () => {
    expect(billingConfigFromEnv(ok)).toEqual({ url: "http://127.0.0.1:4848", origin: "http://127.0.0.1:4848", publicKeyB64: "AAAA" })
    expect(billingConfigFromEnv({ ...ok, MEETMAX_BILLING_URL: "https://localhost:9000" })?.origin).toBe("https://localhost:9000")
    expect(billingConfigFromEnv({})).toBeNull()
    expect(billingConfigFromEnv({ ...ok, MEETMAX_BILLING_MODE: undefined })).toBeNull()
    expect(billingConfigFromEnv({ ...ok, MEETMAX_BILLING_MODE: "live" })).toBeNull()
    expect(billingConfigFromEnv({ ...ok, MEETMAX_BILLING_URL: undefined })).toBeNull()
    expect(billingConfigFromEnv({ ...ok, MEETMAX_BILLING_PUBKEY: "" })).toBeNull()
  })

  it("refuses any non-loopback or non-http server", () => {
    for (const url of ["https://billing.example.com", "http://10.0.0.5:4848", "http://127.0.0.1.evil.com", "ftp://127.0.0.1", "http://[::1]:4848", "not a url", "http://user:pw@127.0.0.1"]) {
      expect(billingConfigFromEnv({ ...ok, MEETMAX_BILLING_URL: url }), url).toBeNull()
    }
  })
})

describe("BillingService — billing off (the shipped default)", () => {
  it("is billing-off for everything and makes zero network calls", async () => {
    const b = make({ config: null })
    await b.start()
    expect(b.view().status).toBe("billing-off")
    expect(b.aiAllowed()).toBe(true)
    expect((await b.refresh()).status).toBe("billing-off")
    await expect(b.signInStart("a@example.com")).rejects.toThrow(/off/)
    expect((await b.signInVerify("a@example.com", "123456")).status).toBe("billing-off")
    expect((await b.checkout("pro", TEST_CARDS.success)).status).toBe("billing-off")
    expect((await b.cancel()).status).toBe("billing-off")
    await expect(b.postUsage(ev(1))).rejects.toThrow()
    b.setMeetingActive(true)
    expect(b.relayAuth()).toBeNull()
    expect(b.view().mode).toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(fs.existsSync(file)).toBe(false)
  })
})

describe("BillingService — test mode", () => {
  it("own key: status own-key, allowed, and nothing to sign in to", async () => {
    const b = make({ hasOwnKey: () => true })
    await b.start()
    expect(b.view()).toMatchObject({ status: "own-key", mode: "test" })
    expect(b.aiAllowed()).toBe(true)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("signs in with an email code and shows the server's numbers; the token is sealed at rest", async () => {
    const b = make()
    await b.start()
    expect(b.view().status).toBe("signed-out")
    expect(b.aiAllowed()).toBe(false)
    const views: string[] = []
    b.on("view", (v) => views.push(v.status))
    const start = await b.signInStart("a@example.com")
    expect(start).toEqual({ ok: true, testCode: "123456" })
    await expect(b.signInVerify("a@example.com", "000000")).rejects.toThrow()
    const v = await b.signInVerify("a@example.com", "123456")
    expect(v).toMatchObject({ status: "ok", plan: "free", email: "a@example.com", minutesLeft: 420, minutesTotal: 420, signupMinutesLeft: 300, mode: "test", warn: false, paywall: false, estimated: false })
    expect(views).toContain("ok")
    const auth = b.relayAuth()!
    expect(auth.baseUrl).toBe(`${srv.origin}/v1`)
    expect(auth.token).toMatch(/^tok_/)
    const cached = fs.readFileSync(file, "utf8")
    expect(cached).not.toContain(auth.token)
    expect(JSON.parse(cached).token).toMatch(/^enc:/)

    // a fresh start restores the session from the verified cache
    const again = make()
    const refreshing = again.start()
    expect(again.view()).toMatchObject({ status: "ok", minutesLeft: 420 })
    await refreshing
  })

  it("a tampered cache (one number edited) is discarded: signed-out, never hours", async () => {
    await signedIn()
    const c = JSON.parse(fs.readFileSync(file, "utf8"))
    c.signed.payload = c.signed.payload.replace('"monthlyMinutesLeft":120', '"monthlyMinutesLeft":99999')
    expect(c.signed.payload).toContain("99999")
    fs.writeFileSync(file, JSON.stringify(c))
    const b = make()
    await b.start()
    expect(b.view().status).toBe("signed-out")
    expect(b.view().minutesLeft).toBeUndefined()
    expect(b.relayAuth()).toBeNull()
  })

  it("a cache signed for another server origin is discarded", async () => {
    await signedIn()
    const c = JSON.parse(fs.readFileSync(file, "utf8"))
    const a = srv.accounts.get("a@example.com")!
    c.signed = srv.signEnt({ ...a, monthlyMinutesLeft: 99999 }, srv.privateKey, "http://127.0.0.1:1")
    fs.writeFileSync(file, JSON.stringify(c))
    const b = make()
    await b.start()
    expect(b.view().status).toBe("signed-out")
    // and a cache signed by a different key is discarded too
    const other = generateKeyPairSync("ed25519").privateKey
    c.signed = srv.signEnt(a, other)
    fs.writeFileSync(file, JSON.stringify(c))
    const b2 = make()
    await b2.start()
    expect(b2.view().status).toBe("signed-out")
  })

  it("deleting the cache signs out; signing in again restores the server's numbers, not fresh hours", async () => {
    const b = await signedIn()
    await b.postUsage(ev(30))
    expect(b.view().minutesLeft).toBe(390)
    fs.rmSync(file)
    const fresh = make()
    await fresh.start()
    expect(fresh.view().status).toBe("signed-out")
    const { testCode } = await fresh.signInStart("a@example.com")
    expect((await fresh.signInVerify("a@example.com", testCode!)).minutesLeft).toBe(390)
  })

  it("a second account from the same machine gets no signup minutes", async () => {
    await signedIn("m1@example.com", { machine: () => "machine-shared" })
    const b = await signedIn("m2@example.com", { machine: () => "machine-shared" })
    expect(b.view().minutesLeft).toBe(PLAN_RULES.free.monthlyMinutes)
  })

  it("offline keeps the last verified numbers and answers continue", async () => {
    const b = await signedIn()
    net.offline = true
    const v = await b.refresh()
    expect(v).toMatchObject({ status: "offline", minutesLeft: 420, plan: "free" })
    expect(v.message).toMatch(/Offline/)
    expect(b.aiAllowed()).toBe(true)
    await expect(b.postUsage(ev(1))).rejects.toThrow()
    net.offline = false
    expect((await b.refresh()).status).toBe("ok")
  })

  it("queued usage lowers the shown balance (estimate), never raises it", async () => {
    const b = await signedIn()
    const queued = ev(5)
    b.applyUsage(queued)
    expect(b.view()).toMatchObject({ minutesLeft: 415, estimated: true, queued: 5 })
    await b.postUsage(queued)
    expect(b.view()).toMatchObject({ minutesLeft: 415, estimated: false, queued: 0 })
    // a replay is a duplicate on the server and changes nothing
    const ack = await b.postUsage(queued)
    expect(ack).toMatchObject({ accepted: 0, duplicates: 5 })
    expect(b.view().minutesLeft).toBe(415)
  })

  it("warns at 80 % of the allowance", async () => {
    const b = await signedIn()
    const a = srv.accounts.get("a@example.com")!
    Object.assign(a, { usedThisPeriod: 335, monthlyMinutesLeft: 0, signupMinutesLeft: 85 })
    expect((await b.refresh()).warn).toBe(false)
    Object.assign(a, { usedThisPeriod: 336, signupMinutesLeft: 84 })
    const v = await b.refresh()
    expect(v).toMatchObject({ status: "warning", warn: true, paywall: false, minutesLeft: 84 })
    expect(b.aiAllowed()).toBe(true)
  })

  it("exhausted stops answers; a meeting that started with minutes keeps them until it ends, then the paywall shows", async () => {
    const b = await signedIn()
    const a = srv.accounts.get("a@example.com")!
    Object.assign(a, { monthlyMinutesLeft: 1, signupMinutesLeft: 0, usedThisPeriod: 419 })
    await b.refresh()
    b.setMeetingActive(true)
    expect(b.view().graceMeeting).toBe(true)
    await b.postUsage(ev(2))
    expect(b.view()).toMatchObject({ status: "exhausted", minutesLeft: 0, graceMeeting: true, paywall: false })
    expect(b.aiAllowed()).toBe(true)
    b.setMeetingActive(true) // repeated start does not re-evaluate
    expect(b.aiAllowed()).toBe(true)
    b.setMeetingActive(false)
    expect(b.view()).toMatchObject({ status: "exhausted", graceMeeting: false, paywall: true })
    expect(b.view().message).toMatch(/Transcription keeps working/)
    expect(b.aiAllowed()).toBe(false)
    // a meeting that starts already exhausted has no grace
    b.setMeetingActive(true)
    expect(b.aiAllowed()).toBe(false)
  })

  it("moving the clock a year does not change minutes", async () => {
    const b = await signedIn()
    const before = b.view()
    clock += 365 * 24 * 3600 * 1000
    // The client clock moved forward: the numbers never change, but a cache that old pays no AI hours.
    expect(b.view().minutesLeft).toBe(before.minutesLeft)
    expect(b.view().status).toBe("offline")
    expect(b.aiAllowed()).toBe(false)
    srv.clock.time = clock // the server's clock agrees: a fresh verified response unblocks
    expect((await b.refresh()).minutesLeft).toBe(before.minutesLeft)
    expect(b.aiAllowed()).toBe(true)
    clock -= 2 * 365 * 24 * 3600 * 1000
    expect((await b.refresh()).minutesLeft).toBe(before.minutesLeft)
  })

  it("a revoked account (403) is 'revoked' with no answers", async () => {
    const b = await signedIn()
    srv.accounts.get("a@example.com")!.revoked = true
    const v = await b.refresh()
    expect(v.status).toBe("revoked")
    expect(v.message).toMatch(/turned off/)
    expect(b.aiAllowed()).toBe(false)
    b.setMeetingActive(true)
    expect(b.aiAllowed()).toBe(false)
    srv.accounts.get("a@example.com")!.revoked = false
  })

  it("a rejected token (401) signs out and drops the cache", async () => {
    const b = await signedIn()
    srv.tokens.delete(b.relayAuth()!.token)
    expect((await b.refresh()).status).toBe("signed-out")
    expect(fs.existsSync(file)).toBe(false)
    expect(b.relayAuth()).toBeNull()
  })

  it("checkout reuses its idempotency key on a retry, so one payment is recorded", async () => {
    const b = await signedIn("pay@example.com")
    const before = srv.payments.size
    net.loseResponse = true // the server charges, the answer is lost
    await expect(b.checkout("pro", TEST_CARDS.success)).rejects.toThrow()
    net.loseResponse = false
    clock += 20_000
    const v = await b.checkout("pro", TEST_CARDS.success)
    expect(v).toMatchObject({ status: "ok", plan: "pro", minutesLeft: 1800 + 300 })
    const keys = srv.checkoutKeys.slice(-2)
    expect(keys[0]).toBe(keys[1])
    expect(srv.payments.size).toBe(before + 1)
    // after the retry window the same checkout is a new payment attempt with a new key
    clock += 61_000
    await b.checkout("pro", TEST_CARDS.success)
    expect(srv.checkoutKeys.at(-1)).not.toBe(keys[0])
    // a declined card is an error, not a revocation
    await expect(b.checkout("unlimited", TEST_CARDS.declined)).rejects.toThrow(/declined/)
    expect(b.view().status).toBe("ok")
    const cancelled = await b.cancel()
    expect(cancelled.cancelAtPeriodEnd).toBe(true)
  })

  it("view() is synchronous and does no I/O", async () => {
    const b = await signedIn()
    b.applyUsage(ev(3))
    const calls = fetchSpy.mock.calls.length
    const spies = [vi.spyOn(fs, "readFileSync"), vi.spyOn(fs, "writeFileSync"), vi.spyOn(fs, "existsSync"), vi.spyOn(fs, "statSync"), vi.spyOn(fs, "renameSync")]
    try {
      expect(b.view()).not.toBeInstanceOf(Promise)
      expect(b.view()).toMatchObject({ status: "ok", minutesLeft: 417, estimated: true })
      const t0 = performance.now()
      for (let i = 0; i < 10_000; i++) {
        b.view()
        b.aiAllowed()
      }
      const perCallMs = (performance.now() - t0) / 10_000
      expect(perCallMs).toBeLessThan(0.5)
      for (const s of spies) expect(s).not.toHaveBeenCalled()
      expect(fetchSpy.mock.calls.length).toBe(calls)
      // the spies do see the service's I/O when it does some (start() reads the cache)
      void make({ hasOwnKey: () => true }).start()
      expect(spies[0]).toHaveBeenCalled()
    } finally {
      for (const s of spies) s.mockRestore()
    }
  })

  it("sign out forgets the account", async () => {
    const b = await signedIn()
    expect(b.signOut().status).toBe("signed-out")
    expect(fs.existsSync(file)).toBe(false)
    expect(b.relayAuth()).toBeNull()
  })
})

describe("machineHash", () => {
  it("is a stable sha256 hex and never the raw id", () => {
    const h = machineHash()
    expect(h).toMatch(/^[0-9a-f]{64}$/)
    expect(machineHash()).toBe(h)
    expect(h).not.toContain(os.hostname().toLowerCase())
  })
})

describe("BillingService — hardening after review", () => {
  const acct = () => srv.accounts.get("a@example.com")!
  type F = typeof fetch
  const callSpy = (url: string, init: RequestInit): Promise<Response> => (fetchSpy as unknown as (u: string, i: RequestInit) => Promise<Response>)(url, init)
  const asFetch = (f: (url: string, init: RequestInit) => Promise<Response>) => f as unknown as F

  it("replaying an older validly-signed entitlement never raises the balance", async () => {
    let replay: SignedEntitlement | null = null
    const b = await signedIn("a@example.com", {
      fetch: asFetch(async (url, init) => (replay && url.endsWith("/v1/entitlement") ? Response.json({ entitlement: replay }) : callSpy(url, init)))
    })
    const old = srv.signEnt(acct())
    await b.postUsage(ev(10))
    const after = b.view().minutesLeft!
    expect(after).toBe(PLAN_RULES.free.signupMinutes + PLAN_RULES.free.monthlyMinutes - 10)
    replay = old
    const v = await b.refresh()
    expect(v.minutesLeft).toBe(after)
    expect(v.usedThisPeriod).toBe(10)
    // same period, lower usedThisPeriod, even if issuedAt were newer, is refused too
    const a = acct()
    const lower = srv.signEnt({ ...a, usedThisPeriod: 3, monthlyMinutesLeft: a.monthlyMinutesLeft + 7 })
    replay = lower
    expect((await b.refresh()).minutesLeft).toBe(after)
  })

  it("a replay is also refused after a restart (cache stays the newest)", async () => {
    const b = await signedIn()
    const old = srv.signEnt(acct())
    await b.postUsage(ev(10))
    const b2 = make({ fetch: asFetch(async (url, init) => (url.endsWith("/v1/entitlement") ? Response.json({ entitlement: old }) : callSpy(url, init))) })
    await b2.start()
    expect(b2.view().minutesLeft).toBe(PLAN_RULES.free.signupMinutes + PLAN_RULES.free.monthlyMinutes - 10)
  })

  it("a usage answer that fails verification keeps subtracting the acked minutes", async () => {
    const b = await signedIn("a@example.com", {
      fetch: asFetch(async (url, init) => {
        const res = await callSpy(url, init)
        if (!url.endsWith("/v1/usage")) return res
        const j = (await res.json()) as { entitlement: { payload: string } }
        return Response.json({ ...j, entitlement: { payload: j.entitlement.payload, sig: "AAAA" } })
      })
    })
    const before = b.view().minutesLeft!
    const events = ev(7)
    b.applyUsage(events)
    expect(b.view().minutesLeft).toBe(before - 7)
    await expect(b.postUsage(events)).rejects.toThrow()
    expect(b.view().minutesLeft).toBe(before - 7) // not back up
    expect(b.view().queued).toBe(7)
    expect(b.view().status).toBe("offline")
  })

  it("a cache older than 7 days shows its numbers but allows no AI until a fresh verified response", async () => {
    const b = await signedIn()
    const shown = b.view().minutesLeft
    clock += 6 * 24 * 3600 * 1000
    net.offline = true
    const near = make()
    await near.start()
    expect(near.aiAllowed()).toBe(true)

    clock += 2 * 24 * 3600 * 1000 // 8 days
    const old = make()
    await old.start()
    const v = old.view()
    expect(v.status).toBe("offline")
    expect(v.minutesLeft).toBe(shown)
    expect(v.message).toMatch(/7 days/)
    expect(v.message).toMatch(/own API key|Reconnect/)
    expect(old.aiAllowed()).toBe(false)
    // an old signed replay does not unblock it
    net.offline = false
    srv.clock.time = clock
    expect((await old.refresh()).status).toBe("ok")
    expect(old.aiAllowed()).toBe(true)
  })

  it("revalidate re-reads the entitlement, but no more often than the interval", async () => {
    const b = await signedIn("a@example.com")
    const calls = () => fetchSpy.mock.calls.filter((c) => String(c[0]).includes("/v1/entitlement")).length
    const before = calls()
    b.revalidate()
    b.revalidate()
    b.revalidate()
    await new Promise((r) => setTimeout(r, 60))
    expect(calls() - before).toBe(1) // one re-read, not three
    expect(b.view().plan).toBe("free")
  })

  it("authed requests run one at a time, so a slower older answer cannot land after a newer one", async () => {
    let inFlight = 0
    let maxInFlight = 0
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let first = true
    const b = await signedIn("a@example.com", {
      fetch: asFetch(async (url, init) => {
        if (!url.includes("/v1/entitlement") && !url.includes("/v1/usage")) return callSpy(url, init)
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        order.push(url.endsWith("/v1/usage") ? "usage" : "entitlement")
        if (first) {
          first = false
          await gate
        }
        const r = await callSpy(url, init)
        inFlight--
        return r
      })
    })
    const p1 = b.refresh()
    const p2 = b.postUsage(ev(2))
    await new Promise((r) => setTimeout(r, 50))
    expect(order).toEqual(["entitlement"]) // the second waits for the first
    release()
    await Promise.all([p1, p2])
    expect(order).toEqual(["entitlement", "usage"])
    expect(maxInFlight).toBe(1)
    expect(b.view().usedThisPeriod).toBe(2)
  })
})

