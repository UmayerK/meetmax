/**
 * Test-mode billing server (scripts/test-billing-server.mjs) against the 1.12.0 contract in
 * shared/plans.ts. Every test boots its own server on port 0 with temp state/key files.
 */
import http from "node:http"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { PLAN_RULES, RELAY_MODELS, TEST_CARDS, minutesLeft, statusOf } from "../shared/plans"
import type { ServerEntitlement, SignedEntitlement } from "../shared/plans"

interface Started {
  url: string
  origin: string
  publicKeyB64: string
  address: { address: string; port: number; family: string }
  close(): Promise<void>
  state(): {
    clockOffsetMs: number
    accounts: Record<string, Record<string, unknown>>
    tokens: Record<string, string>
    machinesGranted: string[]
    seenEventIds: string[]
    payments: Record<string, { paymentId: string; kind: string }>
  }
}
interface StartOpts {
  port?: number
  dataFile: string
  keyFile: string
  now?: () => number
  delayMs?: number
  upstream?: { url: string; key?: string; fastModel?: string; accurateModel?: string } | null
}
interface ServerModule {
  startBillingServer(o: StartOpts): Promise<Started>
  PLAN_RULES: unknown
  TEST_CARDS: unknown
  RELAY_MODELS: unknown
  PERIOD_MS: number
}

const SCRIPT = new URL("../scripts/test-billing-server.mjs", import.meta.url)
const loadModule = async (): Promise<ServerModule> => (await import(/* @vite-ignore */ SCRIPT.href)) as ServerModule

const MACHINE_A = "a".repeat(64)
const MACHINE_B = "b".repeat(64)

let mod: ServerModule
let dir: string
let srv: Started
const extra: Array<() => Promise<void>> = []

async function boot(o: Partial<StartOpts> = {}): Promise<Started> {
  return mod.startBillingServer({
    port: 0,
    dataFile: path.join(dir, "state.json"),
    keyFile: path.join(dir, "key.pem"),
    delayMs: 20,
    upstream: null,
    ...o
  })
}

beforeEach(async () => {
  mod ??= await loadModule()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-billing-"))
  srv = await boot()
})

afterEach(async () => {
  await srv.close()
  for (const f of extra.splice(0)) await f()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function call(method: string, p: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> {
  const res = await fetch(srv.url + p, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

function verify(s: SignedEntitlement): ServerEntitlement {
  const key = crypto.createPublicKey({ key: Buffer.from(srv.publicKeyB64, "base64"), format: "der", type: "spki" })
  expect(crypto.verify(null, Buffer.from(s.payload), key, Buffer.from(s.sig, "base64"))).toBe(true)
  return JSON.parse(s.payload) as ServerEntitlement
}

async function signIn(email: string, machine = MACHINE_A): Promise<{ token: string; ent: ServerEntitlement }> {
  const start = await call("POST", "/v1/auth/start", { email })
  expect(start.status).toBe(200)
  expect(start.json.ok).toBe(true)
  expect(start.json.testCode).toMatch(/^\d{6}$/)
  const v = await call("POST", "/v1/auth/verify", { email, code: start.json.testCode, machine })
  expect(v.status).toBe(200)
  expect(v.json.token).toMatch(/^[0-9a-f]{64}$/)
  return { token: v.json.token, ent: verify(v.json.entitlement) }
}

let evSeq = 0
const events = (n: number, minutes = 5) =>
  Array.from({ length: n }, () => ({ id: `ev-${++evSeq}-${crypto.randomUUID()}`, meetingKey: "mk-1", minutes, at: Date.now() }))

async function useMinutes(token: string, total: number): Promise<ServerEntitlement> {
  const evs = [...events(Math.floor(total / 5), 5), ...(total % 5 ? events(1, total % 5) : [])]
  const r = await call("POST", "/v1/usage", { events: evs }, token)
  expect(r.status).toBe(200)
  expect(r.json.accepted).toBe(evs.length)
  return verify(r.json.entitlement)
}

async function advance(days: number) {
  const r = await call("POST", "/v1/test/advance", { days })
  expect(r.status).toBe(200)
}

describe("test billing server: contract numbers", () => {
  it("re-declares exactly the plan rules, test cards and relay models of shared/plans.ts", () => {
    expect(mod.PLAN_RULES).toEqual(PLAN_RULES)
    expect(mod.TEST_CARDS).toEqual(TEST_CARDS)
    expect(mod.RELAY_MODELS).toEqual(RELAY_MODELS)
    expect(mod.PERIOD_MS).toBe(30 * 24 * 60 * 60 * 1000)
  })

  it("binds 127.0.0.1 only and signs with its own origin", async () => {
    expect(srv.address.address).toBe("127.0.0.1")
    expect(srv.url).toBe(`http://127.0.0.1:${srv.address.port}`)
    expect(srv.origin).toBe(srv.url)
    const { ent } = await signIn("origin@example.com")
    expect(ent.origin).toBe(srv.origin)
    // A request naming another host is refused (no DNS-rebinding into the test server).
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: srv.address.port, path: "/v1/health", headers: { host: "evil.example:80" } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on("error", reject)
      req.end()
    })
    expect(status).toBe(403)
  })

  it("refuses state or key files inside the repository", async () => {
    const inRepo = fileURLToPath(new URL("../scripts/should-not-exist.json", import.meta.url))
    await expect(mod.startBillingServer({ port: 0, dataFile: inRepo, keyFile: path.join(dir, "k2.pem") })).rejects.toThrow(/outside/)
    expect(fs.existsSync(inRepo)).toBe(false)
  })
})

describe("auth and signup minutes", () => {
  it("signup grants 300 signup minutes plus 120 monthly on free", async () => {
    const { ent } = await signIn("New@Example.com")
    expect(ent.plan).toBe("free")
    expect(ent.signupMinutesLeft).toBe(PLAN_RULES.free.signupMinutes)
    expect(ent.signupMinutesLeft).toBe(300)
    expect(ent.monthlyMinutes).toBe(120)
    expect(ent.monthlyMinutesLeft).toBe(120)
    expect(ent.allowanceThisPeriod).toBe(420)
    expect(ent.usedThisPeriod).toBe(0)
    expect(ent.subscription).toBe("none")
    expect(ent.revoked).toBe(false)
    expect(ent.periodEnd - ent.periodStart).toBe(mod.PERIOD_MS)
    expect(statusOf(ent)).toBe("ok")
    // Emails are normalized: the same account.
    const again = await signIn("  new@example.COM ")
    expect(again.ent.accountId).toBe(ent.accountId)
  })

  it("wrong code is 401, codes are single use and expire after 10 minutes", async () => {
    const start = await call("POST", "/v1/auth/start", { email: "code@example.com" })
    const wrong = start.json.testCode === "000000" ? "111111" : "000000"
    expect((await call("POST", "/v1/auth/verify", { email: "code@example.com", code: wrong, machine: MACHINE_A })).status).toBe(401)
    const ok = await call("POST", "/v1/auth/verify", { email: "code@example.com", code: start.json.testCode, machine: MACHINE_A })
    expect(ok.status).toBe(200)
    const reuse = await call("POST", "/v1/auth/verify", { email: "code@example.com", code: start.json.testCode, machine: MACHINE_A })
    expect(reuse.status).toBe(401)

    const s2 = await call("POST", "/v1/auth/start", { email: "late@example.com" })
    await advance(11 / (24 * 60))
    const late = await call("POST", "/v1/auth/verify", { email: "late@example.com", code: s2.json.testCode, machine: MACHINE_A })
    expect(late.status).toBe(401)
    expect((await call("POST", "/v1/auth/start", { email: "not-an-email" })).status).toBe(400)
  })

  it("a second account on the same machine gets 0 signup AND 0 monthly free minutes; another machine gets 300", async () => {
    await signIn("first@example.com", MACHINE_A)
    const second = await signIn("second@example.com", MACHINE_A)
    expect(second.ent.signupMinutesLeft).toBe(0)
    expect(second.ent.monthlyMinutesLeft).toBe(0)
    expect(second.ent.allowanceThisPeriod).toBe(0)
    const other = await signIn("third@example.com", MACHINE_B)
    expect(other.ent.signupMinutesLeft).toBe(300)
  })

  it("signing in again after a reinstall (new token, same email) keeps the balance, never refreshes", async () => {
    const first = await signIn("reinstall@example.com")
    await useMinutes(first.token, 150)
    const again = await signIn("reinstall@example.com", MACHINE_A)
    expect(again.token).not.toBe(first.token)
    expect(again.ent.accountId).toBe(first.ent.accountId)
    expect(again.ent.monthlyMinutesLeft).toBe(0)
    expect(again.ent.signupMinutesLeft).toBe(270)
    expect(again.ent.usedThisPeriod).toBe(150)
    // Even from a "new" machine hash: still the existing balance.
    const moved = await signIn("reinstall@example.com", MACHINE_B)
    expect(minutesLeft(moved.ent)).toBe(270)
  })

  it("unauthorized requests are 401", async () => {
    for (const [m, p] of [
      ["GET", "/v1/entitlement"],
      ["POST", "/v1/usage"],
      ["POST", "/v1/checkout"],
      ["POST", "/v1/cancel"],
      ["POST", "/v1/chat/completions"]
    ] as const) {
      expect((await call(m, p, m === "POST" ? {} : undefined)).status).toBe(401)
      expect((await call(m, p, m === "POST" ? {} : undefined, "f".repeat(64))).status).toBe(401)
    }
    const { token } = await signIn("auth@example.com")
    const ent = await call("GET", "/v1/entitlement", undefined, token)
    expect(ent.status).toBe(200)
    verify(ent.json.entitlement)
  })
})

describe("usage", () => {
  it("spends monthly minutes first, then signup minutes, clamps minutes to 1..5, floors at 0", async () => {
    const { token } = await signIn("spend@example.com")
    let ent = await useMinutes(token, 100)
    expect(ent.monthlyMinutesLeft).toBe(20)
    expect(ent.signupMinutesLeft).toBe(300)
    ent = await useMinutes(token, 30)
    expect(ent.monthlyMinutesLeft).toBe(0)
    expect(ent.signupMinutesLeft).toBe(290)
    expect(ent.usedThisPeriod).toBe(130)

    const r = await call("POST", "/v1/usage", { events: [...events(1, 99), ...events(1, 0), ...events(1, 2.7)] }, token)
    expect(r.json.accepted).toBe(3)
    ent = verify(r.json.entitlement)
    expect(ent.signupMinutesLeft).toBe(290 - 5 - 1 - 2)

    ent = await useMinutes(token, 400)
    expect(ent.signupMinutesLeft).toBe(0)
    expect(ent.monthlyMinutesLeft).toBe(0)
    expect(minutesLeft(ent)).toBe(0)
    expect(statusOf(ent)).toBe("exhausted")
  })

  it("duplicate event ids are counted as duplicates and do not change the balance", async () => {
    const { token } = await signIn("dup@example.com")
    const [e] = events(1, 5)
    const batch = [e, { ...e }, { ...e, minutes: 1 }]
    const r = await call("POST", "/v1/usage", { events: batch }, token)
    expect(r.json).toMatchObject({ accepted: 1, duplicates: 2 })
    expect(verify(r.json.entitlement).monthlyMinutesLeft).toBe(115)
  })

  it("replaying a whole batch changes nothing (also across accounts and a restart)", async () => {
    const { token } = await signIn("replay@example.com")
    const batch = events(10, 5)
    const first = await call("POST", "/v1/usage", { events: batch }, token)
    expect(first.json).toMatchObject({ accepted: 10, duplicates: 0 })
    const before = verify(first.json.entitlement)
    const replay = await call("POST", "/v1/usage", { events: batch }, token)
    expect(replay.json).toMatchObject({ accepted: 0, duplicates: 10 })
    const after = verify(replay.json.entitlement)
    expect(after.monthlyMinutesLeft).toBe(before.monthlyMinutesLeft)
    expect(after.signupMinutesLeft).toBe(before.signupMinutesLeft)
    expect(after.usedThisPeriod).toBe(50)

    const other = await signIn("replay2@example.com", MACHINE_B)
    const cross = await call("POST", "/v1/usage", { events: batch }, other.token)
    expect(cross.json).toMatchObject({ accepted: 0, duplicates: 10 })

    await srv.close()
    srv = await boot()
    const restarted = await call("POST", "/v1/usage", { events: batch }, token)
    expect(restarted.status).toBe(200)
    expect(restarted.json).toMatchObject({ accepted: 0, duplicates: 10 })
  })

  it("rejects a non-array events body", async () => {
    const { token } = await signIn("bad@example.com")
    expect((await call("POST", "/v1/usage", { events: "x" }, token)).status).toBe(400)
  })
})

describe("signature", () => {
  it("verifies with publicKeyB64 and fails if the payload is edited", async () => {
    const start = await call("POST", "/v1/auth/start", { email: "sig@example.com" })
    const v = await call("POST", "/v1/auth/verify", { email: "sig@example.com", code: start.json.testCode, machine: MACHINE_A })
    const signed = v.json.entitlement as SignedEntitlement
    const key = crypto.createPublicKey({ key: Buffer.from(srv.publicKeyB64, "base64"), format: "der", type: "spki" })
    expect(key.asymmetricKeyType).toBe("ed25519")
    expect(crypto.verify(null, Buffer.from(signed.payload), key, Buffer.from(signed.sig, "base64"))).toBe(true)
    const edited = signed.payload.replace('"signupMinutesLeft":300', '"signupMinutesLeft":99999')
    expect(edited).not.toBe(signed.payload)
    expect(crypto.verify(null, Buffer.from(edited), key, Buffer.from(signed.sig, "base64"))).toBe(false)
    // Another server's key does not verify it either.
    const other = crypto.generateKeyPairSync("ed25519").publicKey
    expect(crypto.verify(null, Buffer.from(signed.payload), other, Buffer.from(signed.sig, "base64"))).toBe(false)
  })

  it("keeps the same key and state across a restart", async () => {
    const pub = srv.publicKeyB64
    const { token } = await signIn("persist@example.com")
    await useMinutes(token, 40)
    await srv.close()
    srv = await boot()
    expect(srv.publicKeyB64).toBe(pub)
    const r = await call("GET", "/v1/entitlement", undefined, token)
    expect(r.status).toBe(200)
    const ent = verify(r.json.entitlement)
    expect(ent.monthlyMinutesLeft).toBe(80)
    expect(ent.origin).toBe(srv.origin)
    // State file holds no raw token.
    expect(fs.readFileSync(path.join(dir, "state.json"), "utf8")).not.toContain(token)
  })
})

describe("periods (server clock)", () => {
  it("advance 30 days resets monthly to 120 without rollover and keeps signup minutes", async () => {
    const { token, ent: e0 } = await signIn("period@example.com")
    await useMinutes(token, 150) // monthly 0, signup 270
    await advance(29)
    let ent = verify((await call("GET", "/v1/entitlement", undefined, token)).json.entitlement)
    expect(ent.periodStart).toBe(e0.periodStart)
    expect(ent.monthlyMinutesLeft).toBe(0)
    await advance(1)
    ent = verify((await call("GET", "/v1/entitlement", undefined, token)).json.entitlement)
    expect(ent.periodStart).toBe(e0.periodStart + mod.PERIOD_MS)
    expect(ent.monthlyMinutes).toBe(120)
    expect(ent.monthlyMinutesLeft).toBe(120)
    expect(ent.signupMinutesLeft).toBe(270)
    expect(ent.usedThisPeriod).toBe(0)
    expect(ent.allowanceThisPeriod).toBe(390)

    // Unused monthly minutes do not roll over.
    await advance(30)
    ent = verify((await call("GET", "/v1/entitlement", undefined, token)).json.entitlement)
    expect(ent.monthlyMinutesLeft).toBe(120)
    expect(ent.signupMinutesLeft).toBe(270)
  })

  it("the server clock offset survives a restart", async () => {
    await advance(5)
    const offset = srv.state().clockOffsetMs
    expect(offset).toBe(5 * 24 * 60 * 60 * 1000)
    await srv.close()
    srv = await boot()
    expect(srv.state().clockOffsetMs).toBe(offset)
  })
})

describe("checkout, cancel, renewal", () => {
  it("success card sets pro 1800; a repeated idempotencyKey records exactly one payment", async () => {
    const { token } = await signIn("buy@example.com")
    await useMinutes(token, 10)
    const body = { plan: "pro", card: TEST_CARDS.success, idempotencyKey: "idem-1" }
    const a = await call("POST", "/v1/checkout", body, token)
    expect(a.status).toBe(200)
    expect(a.json.paymentId).toMatch(/^pay_/)
    const ent = verify(a.json.entitlement)
    expect(ent.plan).toBe("pro")
    expect(ent.subscription).toBe("active")
    expect(ent.monthlyMinutes).toBe(PLAN_RULES.pro.monthlyMinutes)
    expect(ent.monthlyMinutesLeft).toBe(1800)
    expect(ent.signupMinutesLeft).toBe(300)
    expect(ent.usedThisPeriod).toBe(0)
    expect(ent.allowanceThisPeriod).toBe(2100)

    await useMinutes(token, 5)
    const b = await call("POST", "/v1/checkout", body, token)
    expect(b.status).toBe(200)
    expect(b.json.paymentId).toBe(a.json.paymentId)
    expect(verify(b.json.entitlement).monthlyMinutesLeft).toBe(1795) // replay does not re-grant

    const pays = await call("GET", "/v1/test/payments")
    expect(pays.json.payments).toHaveLength(1)
    expect(pays.json.payments[0]).toMatchObject({ paymentId: a.json.paymentId, plan: "pro", amountUsd: 15, kind: "checkout" })
    expect(JSON.stringify(pays.json)).not.toContain(TEST_CARDS.success)

    // Same key from another account is a conflict, not a second payment.
    const other = await signIn("other-buyer@example.com", MACHINE_B)
    expect((await call("POST", "/v1/checkout", body, other.token)).status).toBe(409)
    expect((await call("GET", "/v1/test/payments")).json.payments).toHaveLength(1)
  })

  it("declined card is 402, an unknown card is 400, and neither records a payment", async () => {
    const { token } = await signIn("declined@example.com")
    const d = await call("POST", "/v1/checkout", { plan: "pro", card: TEST_CARDS.declined, idempotencyKey: "k-d" }, token)
    expect(d.status).toBe(402)
    expect(d.json).toEqual({ error: "declined" })
    const u = await call("POST", "/v1/checkout", { plan: "pro", card: "5555555555554444", idempotencyKey: "k-u" }, token)
    expect(u.status).toBe(400)
    expect((await call("POST", "/v1/checkout", { plan: "free", card: TEST_CARDS.success, idempotencyKey: "k-f" }, token)).status).toBe(400)
    expect((await call("GET", "/v1/test/payments")).json.payments).toHaveLength(0)
    expect(verify((await call("GET", "/v1/entitlement", undefined, token)).json.entitlement).plan).toBe("free")
  })

  it("cancel then advance past period end degrades to free with subscription none", async () => {
    const { token } = await signIn("cancel@example.com")
    await call("POST", "/v1/checkout", { plan: "pro", card: TEST_CARDS.success, idempotencyKey: "k-c" }, token)
    const c = await call("POST", "/v1/cancel", undefined, token)
    expect(c.status).toBe(200)
    let ent = verify(c.json.entitlement)
    expect(ent.cancelAtPeriodEnd).toBe(true)
    expect(ent.plan).toBe("pro")
    await advance(30)
    ent = verify((await call("GET", "/v1/entitlement", undefined, token)).json.entitlement)
    expect(ent.plan).toBe("free")
    expect(ent.subscription).toBe("none")
    expect(ent.cancelAtPeriodEnd).toBe(false)
    expect(ent.monthlyMinutesLeft).toBe(120)
    expect(ent.signupMinutesLeft).toBe(300)
    expect((await call("GET", "/v1/test/payments")).json.payments).toHaveLength(1) // no renewal charge
  })

  it("a successful renewal records one renewal payment and refills the month", async () => {
    const { token } = await signIn("renew@example.com")
    await call("POST", "/v1/checkout", { plan: "pro", card: TEST_CARDS.success, idempotencyKey: "k-r" }, token)
    await useMinutes(token, 500)
    await advance(30)
    const ent = verify((await call("GET", "/v1/entitlement", undefined, token)).json.entitlement)
    expect(ent.plan).toBe("pro")
    expect(ent.subscription).toBe("active")
    expect(ent.monthlyMinutesLeft).toBe(1800)
    const kinds = (await call("GET", "/v1/test/payments")).json.payments.map((p: { kind: string }) => p.kind)
    expect(kinds).toEqual(["checkout", "renewal"])
  })

  it("failsRenewal card succeeds now, then renewal makes it past-due until a new checkout", async () => {
    const { token } = await signIn("pastdue@example.com")
    const a = await call("POST", "/v1/checkout", { plan: "pro", card: TEST_CARDS.failsRenewal, idempotencyKey: "k-p" }, token)
    expect(a.status).toBe(200)
    expect(verify(a.json.entitlement).subscription).toBe("active")
    await advance(30)
    let ent = verify((await call("GET", "/v1/entitlement", undefined, token)).json.entitlement)
    expect(ent.subscription).toBe("past-due")
    expect(ent.plan).toBe("pro")
    expect(statusOf(ent)).toBe("payment-failed")
    expect((await call("POST", "/v1/chat/completions", { model: RELAY_MODELS.fast, messages: [{ role: "user", content: "hi" }] }, token)).status).toBe(402)

    const fix = await call("POST", "/v1/checkout", { plan: "pro", card: TEST_CARDS.success, idempotencyKey: "k-p2" }, token)
    ent = verify(fix.json.entitlement)
    expect(ent.subscription).toBe("active")
    expect(ent.monthlyMinutesLeft).toBe(1800)
    expect(statusOf(ent)).toBe("ok")
  })

  it("unlimited is a soft cap: minutes can reach 0 and status is warning, not exhausted", async () => {
    const { token } = await signIn("unl@example.com", MACHINE_B)
    const c = await call("POST", "/v1/checkout", { plan: "unlimited", card: TEST_CARDS.success, idempotencyKey: "k-unl" }, token)
    expect(verify(c.json.entitlement).monthlyMinutesLeft).toBe(PLAN_RULES.unlimited.monthlyMinutes)
    const ent = await useMinutes(token, 12000 + 300 + 50)
    expect(minutesLeft(ent)).toBe(0)
    expect(ent.monthlyMinutesLeft).toBe(0)
    expect(ent.usedThisPeriod).toBe(12350)
    expect(statusOf(ent)).toBe("warning")
    await advance(1) // out of the chat grace window
    const chat = await call("POST", "/v1/chat/completions", { model: RELAY_MODELS.fast, messages: [{ role: "user", content: "still?" }] }, token)
    expect(chat.status).toBe(200)
  })
})

describe("revoke", () => {
  it("a revoked account gets 403 {error:'revoked'} on usage, and a signed revoked entitlement", async () => {
    const { token } = await signIn("revoke@example.com")
    const r = await call("POST", "/v1/test/revoke", { email: "REVOKE@example.com" })
    expect(r.status).toBe(200)
    const u = await call("POST", "/v1/usage", { events: events(1) }, token)
    expect(u.status).toBe(403)
    expect(u.json).toEqual({ error: "revoked" })
    const ent = verify((await call("GET", "/v1/entitlement", undefined, token)).json.entitlement)
    expect(ent.revoked).toBe(true)
    expect(statusOf(ent)).toBe("revoked")
    expect((await call("POST", "/v1/chat/completions", { model: RELAY_MODELS.fast, messages: [] }, token)).status).toBe(403)
    expect((await call("POST", "/v1/test/revoke", { email: "nobody@example.com" })).status).toBe(404)
  })
})

function parseSse(text: string): { data: any[]; done: boolean } {
  const data: any[] = []
  let done = false
  for (const block of text.split("\n\n")) {
    const line = block.trim()
    if (!line.startsWith("data: ")) continue
    const v = line.slice(6)
    if (v === "[DONE]") done = true
    else data.push(JSON.parse(v))
  }
  return { data, done }
}

describe("chat/completions relay", () => {
  const question = "What did we decide about the Q3 launch timeline and who owns the follow-up with legal?"

  it("streams OpenAI-style chunks from the fake upstream, then usage, then [DONE]", async () => {
    const { token } = await signIn("chat@example.com")
    const t0 = Date.now()
    const res = await fetch(srv.url + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: RELAY_MODELS.fast, stream: true, messages: [{ role: "system", content: "sys" }, { role: "user", content: question }] })
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    const { data, done } = parseSse(await res.text())
    expect(Date.now() - t0).toBeGreaterThanOrEqual(15)
    expect(done).toBe(true)
    const contentChunks = data.filter((d) => d.choices?.[0]?.delta?.content)
    expect(contentChunks.length).toBeGreaterThanOrEqual(4)
    expect(contentChunks.length).toBeLessThanOrEqual(6)
    const text = contentChunks.map((d) => d.choices[0].delta.content).join("")
    expect(text).toContain(question.slice(0, 60))
    expect(text).not.toContain(question.slice(0, 61))
    expect(data.some((d) => d.choices?.[0]?.finish_reason === "stop")).toBe(true)
    const usageChunk = data.find((d) => d.usage)
    expect(usageChunk.usage.total_tokens).toBeGreaterThan(0)

    // Chat does not meter: minutes only move via /v1/usage.
    const ent = verify((await call("GET", "/v1/entitlement", undefined, token)).json.entitlement)
    expect(ent.usedThisPeriod).toBe(0)
  })

  it("answers as one JSON when stream is false; same deterministic text; multimodal user content works", async () => {
    const { token } = await signIn("chat2@example.com")
    const msg = { role: "user", content: [{ type: "text", text: "look at this" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }
    const a = await call("POST", "/v1/chat/completions", { model: RELAY_MODELS.accurate, messages: [msg] }, token)
    expect(a.status).toBe(200)
    expect(a.json.object).toBe("chat.completion")
    expect(a.json.choices[0].message.content).toContain('"look at this"')
    const b = await call("POST", "/v1/chat/completions", { model: RELAY_MODELS.accurate, messages: [msg] }, token)
    expect(b.json.choices[0].message.content).toBe(a.json.choices[0].message.content)
    expect((await call("POST", "/v1/chat/completions", { model: "gpt-4o", messages: [msg] }, token)).status).toBe(400)
  })

  it("exhausted free account is refused (402) except during a meeting that is still metering", async () => {
    const { token } = await signIn("broke@example.com", MACHINE_B)
    await useMinutes(token, 420)
    const body = { model: RELAY_MODELS.fast, messages: [{ role: "user", content: "q" }] }
    expect((await call("POST", "/v1/chat/completions", body, token)).status).toBe(200) // grace: meeting in progress
    await advance(1)
    const r = await call("POST", "/v1/chat/completions", body, token)
    expect(r.status).toBe(402)
    expect(r.json).toEqual({ error: "exhausted" })
  })

  it("forwards to a configured upstream, mapping meetmax-fast/accurate to the upstream's models", async () => {
    const seen: Array<{ auth: string | undefined; model: string; path: string | undefined }> = []
    const up = http.createServer((req, res) => {
      let raw = ""
      req.on("data", (c) => (raw += c))
      req.on("end", () => {
        const body = JSON.parse(raw)
        seen.push({ auth: req.headers.authorization, model: body.model, path: req.url })
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "from upstream" } }] })}\n\ndata: [DONE]\n\n`)
      })
    })
    await new Promise<void>((r) => up.listen(0, "127.0.0.1", () => r()))
    extra.push(() => new Promise<void>((r) => up.close(() => r())))
    const upUrl = `http://127.0.0.1:${(up.address() as AddressInfo).port}/v1`

    await srv.close()
    srv = await boot({ upstream: { url: upUrl, key: "upstream-key", fastModel: "fast-x", accurateModel: "accurate-y" } })
    const { token } = await signIn("relay@example.com")
    for (const model of [RELAY_MODELS.fast, RELAY_MODELS.accurate]) {
      const res = await fetch(srv.url + "/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] })
      })
      expect(res.status).toBe(200)
      const { data, done } = parseSse(await res.text())
      expect(done).toBe(true)
      expect(data[0].choices[0].delta.content).toBe("from upstream")
    }
    expect(seen).toEqual([
      { auth: "Bearer upstream-key", model: "fast-x", path: "/v1/chat/completions" },
      { auth: "Bearer upstream-key", model: "accurate-y", path: "/v1/chat/completions" }
    ])
  })
})

describe("CLI", () => {
  it("prints one JSON line {url, publicKey} and serves on loopback", async () => {
    const child = spawn(process.execPath, [fileURLToPath(SCRIPT), "--port", "0", "--data", path.join(dir, "cli-state.json"), "--key", path.join(dir, "cli-key.pem")], {
      stdio: ["ignore", "pipe", "pipe"]
    })
    extra.push(async () => {
      child.kill()
    })
    const line = await new Promise<string>((resolve, reject) => {
      let buf = ""
      child.stdout.on("data", (c) => {
        buf += c
        const i = buf.indexOf("\n")
        if (i >= 0) resolve(buf.slice(0, i))
      })
      child.on("exit", (code) => reject(new Error(`cli exited ${code}`)))
    })
    const info = JSON.parse(line) as { url: string; publicKey: string }
    expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(Buffer.from(info.publicKey, "base64").length).toBe(44) // Ed25519 SPKI DER
    const health = await fetch(info.url + "/v1/health")
    expect(await health.json()).toMatchObject({ ok: true, mode: "test", origin: info.url })
  })
})

describe("hardening after review: one free allowance per machine", () => {
  it("(a) uninstall/reinstall of the same account (also after a server restart) keeps the same balance", async () => {
    const first = await signIn("keep@example.com", MACHINE_A)
    await useMinutes(first.token, 100)
    await srv.close()
    srv = await boot()
    const again = await signIn("keep@example.com", MACHINE_A)
    expect(again.ent.accountId).toBe(first.ent.accountId)
    expect(minutesLeft(again.ent)).toBe(420 - 100)
    expect(again.ent.signupMinutesLeft + again.ent.monthlyMinutesLeft).toBe(320)
  })

  it("(b) a new email on a machine that already has an account gets 0 free minutes, now and every month; paid still works", async () => {
    await signIn("owner@example.com", MACHINE_A)
    const fresh = await signIn("farm@example.com", MACHINE_A)
    expect(minutesLeft(fresh.ent)).toBe(0)
    expect(fresh.ent.monthlyMinutes).toBe(0)
    const body = { model: RELAY_MODELS.fast, messages: [{ role: "user", content: "q" }] }
    expect((await call("POST", "/v1/chat/completions", body, fresh.token)).status).toBe(402)
    await advance(31)
    const next = verify((await call("GET", "/v1/entitlement", undefined, fresh.token)).json.entitlement)
    expect(minutesLeft(next)).toBe(0)
    const paid = await call("POST", "/v1/checkout", { plan: "pro", card: TEST_CARDS.success, idempotencyKey: "k-farm" }, fresh.token)
    expect(minutesLeft(verify(paid.json.entitlement))).toBe(1800)
    expect((await call("POST", "/v1/chat/completions", body, fresh.token)).status).toBe(200)
  })

  it("(c) the same email from a different machine never gets new signup minutes", async () => {
    const first = await signIn("move@example.com", MACHINE_A)
    await useMinutes(first.token, 420)
    const moved = await signIn("move@example.com", MACHINE_B)
    expect(moved.ent.accountId).toBe(first.ent.accountId)
    expect(minutesLeft(moved.ent)).toBe(0)
    expect(moved.ent.signupMinutesLeft).toBe(0)
  })
})

describe("hardening after review: chat grace", () => {
  const fast = { model: RELAY_MODELS.fast, messages: [{ role: "user", content: "q" }] }
  const accurate = { model: RELAY_MODELS.accurate, messages: [{ role: "user", content: "notes" }] }
  const MIN_DAYS = 1 / 1440
  const post = (token: string, meetingKey: string, minutes = 1) =>
    call("POST", "/v1/usage", { events: [{ id: `g-${++evSeq}-${crypto.randomUUID()}`, meetingKey, minutes, at: Date.now() }] }, token)

  it("an exhausted account posting fresh 1-minute events every 9 minutes cannot keep the relay open", async () => {
    await signIn("first@example.com", MACHINE_B) // someone else owns machine B's allowance
    const { token } = await signIn("drain@example.com", MACHINE_A)
    await useMinutes(token, 420) // real meeting "mk-1" ends the account's hours; it started with minutes
    await advance(11 * MIN_DAYS)
    expect((await call("POST", "/v1/chat/completions", fast, token)).status).toBe(402)
    for (let i = 0; i < 12; i++) {
      await advance(9 * MIN_DAYS)
      expect((await post(token, `fresh-${i}`)).status).toBe(200)
      expect((await call("POST", "/v1/chat/completions", fast, token)).status, `round ${i}`).toBe(402)
      expect((await call("POST", "/v1/chat/completions", accurate, token)).status, `notes ${i}`).toBe(402)
    }
  })

  it("the grace of a meeting that started with minutes is capped at 4 hours", async () => {
    const { token } = await signIn("cap@example.com", MACHINE_A)
    await useMinutes(token, 420) // exhausts; mk-1 started with minutes
    let blockedAt = -1
    for (let i = 0; i < 40 && blockedAt < 0; i++) {
      await advance(9 * MIN_DAYS)
      await call("POST", "/v1/usage", { events: [{ id: `cap-${i}-${crypto.randomUUID()}`, meetingKey: "mk-1", minutes: 1, at: 0 }] }, token)
      if ((await call("POST", "/v1/chat/completions", fast, token)).status === 402) blockedAt = i
    }
    expect(blockedAt).toBeGreaterThan(20) // open for most of 4 h (9 min steps)
    expect(blockedAt).toBeLessThanOrEqual(29) // closed by ~4.5 h
  })

  it("end-of-meeting notes: the accurate model answers for 15 minutes after the last event, the fast model does not", async () => {
    const { token } = await signIn("notes@example.com", MACHINE_A)
    await useMinutes(token, 420)
    await advance(11 * MIN_DAYS) // out of the live-meeting grace
    expect((await call("POST", "/v1/chat/completions", fast, token)).status).toBe(402)
    expect((await call("POST", "/v1/chat/completions", accurate, token)).status).toBe(200)
    await advance(5 * MIN_DAYS) // 16 min after the last event
    expect((await call("POST", "/v1/chat/completions", accurate, token)).status).toBe(402)
  })
})

