#!/usr/bin/env node
/**
 * Meetmax test-mode billing server (1.12.0). TEST MODE ONLY: loopback, test cards, no payment provider.
 *
 * Implements every route of `BillingApi` in app/shared/plans.ts, plus the test hooks from
 * docs/plans/1.12.0-design.md ("Contract details"):
 *   POST /v1/auth/start  POST /v1/auth/verify  GET /v1/entitlement  POST /v1/usage
 *   POST /v1/checkout    POST /v1/cancel       POST /v1/chat/completions
 *   POST /v1/test/advance {days}  POST /v1/test/revoke {email}  GET /v1/test/payments  GET /v1/health
 *
 * Dependency-free (node:http, node:crypto). Binds 127.0.0.1 only. Every entitlement is Ed25519-signed;
 * the key and the state live in files OUTSIDE the repository and survive a restart.
 *
 * Never logs tokens, sign-in codes or message content.
 *
 * As a module:  const s = await startBillingServer({ port: 0, dataFile, keyFile })
 * As a CLI:     node scripts/test-billing-server.mjs --port 8790 --data <file> --key <file>
 *               prints one JSON line {url, publicKey} on stdout.
 *
 * Env: MEETMAX_TEST_DELAY_MS (fake answer delay, default 300); MEETMAX_TEST_UPSTREAM_URL +
 * MEETMAX_TEST_UPSTREAM_KEY (forward chat to a real OpenAI-compatible upstream instead of the fake),
 * MEETMAX_TEST_FAST_MODEL / MEETMAX_TEST_ACCURATE_MODEL (what meetmax-fast / meetmax-accurate map to).
 */
import http from "node:http"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"

// ---- Plan rules: the same numbers as app/shared/plans.ts (tests assert they are equal). ----

export const PLAN_RULES = {
  free: { id: "free", priceUsd: 0, signupMinutes: 5 * 60, monthlyMinutes: 2 * 60, softCap: false },
  pro: { id: "pro", priceUsd: 15, signupMinutes: 0, monthlyMinutes: 30 * 60, softCap: false },
  unlimited: { id: "unlimited", priceUsd: 30, signupMinutes: 0, monthlyMinutes: 200 * 60, softCap: true }
}

export const TEST_CARDS = {
  success: "4242424242424242",
  declined: "4000000000000002",
  failsRenewal: "4000000000000341"
}

export const RELAY_MODELS = { fast: "meetmax-fast", accurate: "meetmax-accurate" }

const DAY_MS = 24 * 60 * 60 * 1000
/** One billing period, on the server clock. */
export const PERIOD_MS = 30 * DAY_MS
const CODE_TTL_MS = 10 * 60 * 1000
const CODE_MAX_ATTEMPTS = 5
/** A meeting that started with minutes left keeps relay answers while its usage is this fresh (never cut a meeting off). */
export const CHAT_GRACE_MS = 10 * 60 * 1000
/** ...but never longer than this after the meeting started. */
export const MEETING_GRACE_CAP_MS = 4 * 60 * 60 * 1000
/** After such a meeting's last usage event, the accurate model still answers (end-of-meeting notes). */
export const NOTES_GRACE_MS = 15 * 60 * 1000
const MAX_GRACE_MEETINGS = 50
const MAX_BODY = 1024 * 1024
const MAX_CHAT_BODY = 32 * 1024 * 1024
const MAX_EVENTS = 10_000

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

// ---- Pure helpers (mirror plans.ts) ----

function minutesLeft(a) {
  return Math.max(0, a.signupMinutesLeft) + Math.max(0, a.monthlyMinutesLeft)
}

/** Same order as plans.ts spend(): this month's minutes first, then signup minutes; never below 0. */
function spend(a, minutes) {
  const m = Math.max(0, Math.floor(minutes))
  const fromMonthly = Math.min(Math.max(0, a.monthlyMinutesLeft), m)
  const fromSignup = Math.min(Math.max(0, a.signupMinutesLeft), m - fromMonthly)
  a.monthlyMinutesLeft -= fromMonthly
  a.signupMinutesLeft -= fromSignup
  a.usedThisPeriod += m
}

class HttpError extends Error {
  constructor(status, error) {
    super(error)
    this.status = status
    this.body = { error }
  }
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex")
const normEmail = (e) => (typeof e === "string" ? e.trim().toLowerCase() : "")
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function isInsideRepo(p) {
  const a = path.resolve(p).toLowerCase()
  const root = REPO_ROOT.toLowerCase()
  const rel = path.relative(root, a)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function loadOrCreateKey(keyFile) {
  if (fs.existsSync(keyFile)) {
    const key = crypto.createPrivateKey(fs.readFileSync(keyFile, "utf8"))
    if (key.asymmetricKeyType !== "ed25519") throw new Error("keyFile is not an Ed25519 private key")
    return key
  }
  const { privateKey } = crypto.generateKeyPairSync("ed25519")
  fs.mkdirSync(path.dirname(keyFile), { recursive: true })
  fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" })
  return privateKey
}

function emptyState() {
  return { version: 1, clockOffsetMs: 0, accounts: {}, tokens: {}, machinesGranted: [], machineOwners: {}, seenEventIds: [], payments: {} }
}

function loadState(dataFile) {
  if (!fs.existsSync(dataFile)) return emptyState()
  const raw = JSON.parse(fs.readFileSync(dataFile, "utf8"))
  return { ...emptyState(), ...raw }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text)
  try {
    fs.renameSync(tmp, file)
  } catch {
    fs.writeFileSync(file, text)
    fs.rmSync(tmp, { force: true })
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let failed = false
    req.on("data", (c) => {
      if (failed) return
      size += c.length
      if (size > limit) {
        failed = true
        reject(new HttpError(413, "body too large"))
        req.resume()
        return
      }
      chunks.push(c)
    })
    req.on("end", () => {
      if (failed) return
      const text = Buffer.concat(chunks).toString("utf8").trim()
      if (!text) return resolve(null)
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new HttpError(400, "invalid json"))
      }
    })
    req.on("error", reject)
  })
}

function sendJson(res, status, obj) {
  if (res.headersSent) return res.end()
  const body = JSON.stringify(obj)
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(body) })
  res.end(body)
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== "user") continue
    if (typeof m.content === "string") return m.content
    if (Array.isArray(m.content)) {
      return m.content
        .filter((p) => p && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join(" ")
    }
    return ""
  }
  return ""
}

/** The fake upstream's deterministic answer for a request. */
export function fakeAnswer(messages) {
  const quote = lastUserText(messages).replace(/\s+/g, " ").trim().slice(0, 60)
  return `Test mode answer. You said: "${quote}". This reply comes from the Meetmax test billing server.`
}

function splitChunks(text, n) {
  const words = text.split(/(?<= )/)
  const per = Math.ceil(words.length / n)
  const out = []
  for (let i = 0; i < words.length; i += per) out.push(words.slice(i, i + per).join(""))
  return out
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Start the test-mode billing server.
 * @param {{ port?: number, dataFile: string, keyFile: string, now?: () => number,
 *   upstream?: { url: string, key?: string, fastModel?: string, accurateModel?: string } | null,
 *   delayMs?: number }} opts
 */
export async function startBillingServer(opts = {}) {
  const { port = 0, dataFile, keyFile } = opts
  if (!dataFile || !keyFile) throw new Error("dataFile and keyFile are required")
  if (isInsideRepo(dataFile) || isInsideRepo(keyFile)) throw new Error("dataFile and keyFile must live outside the repository")
  const baseNow = typeof opts.now === "function" ? opts.now : Date.now
  const env = process.env
  const delayMs = Number.isFinite(opts.delayMs) ? opts.delayMs : Number(env.MEETMAX_TEST_DELAY_MS ?? 300) || 0

  let upstream = null
  if (opts.upstream && opts.upstream.url) {
    upstream = {
      url: opts.upstream.url,
      key: opts.upstream.key ?? "",
      fastModel: opts.upstream.fastModel ?? env.MEETMAX_TEST_FAST_MODEL ?? "",
      accurateModel: opts.upstream.accurateModel ?? env.MEETMAX_TEST_ACCURATE_MODEL ?? ""
    }
  } else if (opts.upstream !== null && env.MEETMAX_TEST_UPSTREAM_URL && env.MEETMAX_TEST_UPSTREAM_KEY) {
    upstream = {
      url: env.MEETMAX_TEST_UPSTREAM_URL,
      key: env.MEETMAX_TEST_UPSTREAM_KEY,
      fastModel: env.MEETMAX_TEST_FAST_MODEL ?? "",
      accurateModel: env.MEETMAX_TEST_ACCURATE_MODEL ?? ""
    }
  }

  const privateKey = loadOrCreateKey(keyFile)
  const publicKeyB64 = crypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64")

  const state = loadState(dataFile)
  const machines = new Set(state.machinesGranted)
  const seen = new Set(state.seenEventIds)
  /** Sign-in codes: memory only (a restart simply needs a new code). */
  const codes = new Map()

  const now = () => baseNow() + state.clockOffsetMs

  const serialize = () => ({ ...state, machinesGranted: [...machines], seenEventIds: [...seen] })
  const persist = () => writeAtomic(dataFile, JSON.stringify(serialize(), null, 2))

  let origin = ""
  let listenPort = 0

  function recordPayment(acct, idempotencyKey, plan, card, kind) {
    const payment = {
      paymentId: `pay_${crypto.randomBytes(8).toString("hex")}`,
      idempotencyKey,
      kind,
      accountId: acct.accountId,
      plan,
      amountUsd: PLAN_RULES[plan].priceUsd,
      cardLast4: card.slice(-4),
      at: now(),
      test: true
    }
    state.payments[idempotencyKey] = payment
    return payment
  }

  /** Monthly minutes of the account's plan; a free account without a free allowance (reused machine) gets 0. */
  function periodMinutes(acct) {
    if (acct.plan === "free" && acct.noFreeAllowance) return 0
    return PLAN_RULES[acct.plan].monthlyMinutes
  }

  function startPeriod(acct, start, monthlyLeft) {
    const rule = PLAN_RULES[acct.plan]
    acct.periodStart = start
    acct.periodEnd = start + PERIOD_MS
    acct.monthlyMinutes = periodMinutes(acct)
    acct.monthlyMinutesLeft = monthlyLeft
    acct.usedThisPeriod = 0
    acct.allowanceThisPeriod = acct.monthlyMinutesLeft + Math.max(0, acct.signupMinutesLeft)
  }

  /** Apply every period end that has passed on the server clock. Returns true when anything changed. */
  function rollover(acct) {
    let changed = false
    const t = now()
    while (t >= acct.periodEnd) {
      changed = true
      const start = acct.periodEnd
      let paid = true
      if (acct.plan !== "free") {
        if (acct.cancelAtPeriodEnd) {
          acct.plan = "free"
          acct.subscription = "none"
          acct.cancelAtPeriodEnd = false
          acct.card = null
        } else if (acct.subscription === "past-due") {
          paid = false
        } else if (acct.card === TEST_CARDS.failsRenewal) {
          acct.subscription = "past-due"
          paid = false
        } else {
          recordPayment(acct, `renewal:${acct.accountId}:${start}`, acct.plan, acct.card ?? TEST_CARDS.success, "renewal")
        }
      }
      // An unpaid (past-due) period grants no new minutes; signup minutes are untouched.
      startPeriod(acct, start, paid ? periodMinutes(acct) : 0)
    }
    return changed
  }

  function signed(acct) {
    const ent = {
      accountId: acct.accountId,
      origin,
      plan: acct.plan,
      signupMinutesLeft: acct.signupMinutesLeft,
      monthlyMinutes: acct.monthlyMinutes,
      monthlyMinutesLeft: acct.monthlyMinutesLeft,
      usedThisPeriod: acct.usedThisPeriod,
      allowanceThisPeriod: acct.allowanceThisPeriod,
      periodStart: acct.periodStart,
      periodEnd: acct.periodEnd,
      cancelAtPeriodEnd: acct.cancelAtPeriodEnd,
      subscription: acct.subscription,
      revoked: acct.revoked,
      issuedAt: now()
    }
    const payload = JSON.stringify(ent)
    return { payload, sig: crypto.sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64") }
  }

  function issueToken(acct) {
    const token = crypto.randomBytes(32).toString("hex")
    state.tokens[sha256(token)] = acct.email
    return token
  }

  function authed(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")
    const email = m ? state.tokens[sha256(m[1])] : undefined
    const acct = email ? state.accounts[email] : undefined
    if (!acct) throw new HttpError(401, "unauthorized")
    if (rollover(acct)) persist()
    return acct
  }

  function notRevoked(acct) {
    if (acct.revoked) throw new HttpError(403, "revoked")
  }

  // ---- Routes ----

  function authStart(body) {
    const email = normEmail(body?.email)
    if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, "invalid email")
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0")
    codes.set(email, { code, expiresAt: now() + CODE_TTL_MS, attempts: 0 })
    return { ok: true, testCode: code }
  }

  function authVerify(body) {
    const email = normEmail(body?.email)
    const code = typeof body?.code === "string" ? body.code.trim() : ""
    const machine = typeof body?.machine === "string" ? body.machine.trim() : ""
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "invalid email")
    if (!machine || machine.length > 200) throw new HttpError(400, "invalid machine")
    const pending = codes.get(email)
    if (!pending) throw new HttpError(401, "invalid code")
    if (now() > pending.expiresAt) {
      codes.delete(email)
      throw new HttpError(401, "code expired")
    }
    const ok = code.length === pending.code.length && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(pending.code))
    if (!ok) {
      pending.attempts += 1
      if (pending.attempts >= CODE_MAX_ATTEMPTS) codes.delete(email)
      throw new HttpError(401, "invalid code")
    }
    codes.delete(email)

    let acct = state.accounts[email]
    if (!acct) {
      // One free allowance per machine hash: a new account on a machine that already belongs to another
      // account gets neither signup minutes nor monthly free minutes (paid plans still work). The hash is an
      // unattested client hint (see the design doc), not proof of a device.
      const reused = machines.has(machine)
      const signup = reused ? 0 : PLAN_RULES.free.signupMinutes
      acct = {
        accountId: `acct_${crypto.randomUUID()}`,
        email,
        createdAt: now(),
        plan: "free",
        signupMinutesLeft: signup,
        monthlyMinutes: 0,
        monthlyMinutesLeft: 0,
        usedThisPeriod: 0,
        allowanceThisPeriod: 0,
        periodStart: 0,
        periodEnd: 0,
        cancelAtPeriodEnd: false,
        subscription: "none",
        revoked: false,
        card: null,
        graceMeetings: {},
        noFreeAllowance: reused
      }
      if (!reused) {
        machines.add(machine)
        state.machineOwners[machine] = acct.accountId
      }
      startPeriod(acct, now(), periodMinutes(acct))
      state.accounts[email] = acct
    } else {
      // Signing in again (reinstall, new device): the existing balance, never a refresh.
      rollover(acct)
    }
    const token = issueToken(acct)
    persist()
    return { token, entitlement: signed(acct) }
  }

  function usage(req, body) {
    const acct = authed(req)
    notRevoked(acct)
    const events = body?.events
    if (!Array.isArray(events)) throw new HttpError(400, "events must be an array")
    if (events.length > MAX_EVENTS) throw new HttpError(413, "too many events")
    let accepted = 0
    let duplicates = 0
    const grace = (acct.graceMeetings ??= {})
    for (const ev of events) {
      if (!ev || typeof ev.id !== "string" || ev.id.length === 0 || ev.id.length > 200) continue
      if (seen.has(ev.id)) {
        duplicates++
        continue
      }
      seen.add(ev.id)
      let m = Math.floor(Number(ev.minutes))
      if (!Number.isFinite(m)) m = 1
      // Grace belongs to a meeting that STARTED while the account still had minutes. An event of an
      // exhausted account never opens or refreshes grace, and a meeting's grace ends 4 h after it started.
      const hadMinutes = minutesLeft(acct) > 0 || PLAN_RULES[acct.plan].softCap
      const key = typeof ev.meetingKey === "string" ? ev.meetingKey.slice(0, 200) : ""
      if (key) {
        const g = grace[key]
        const t = now()
        if (g) {
          if (t - g.startedAt <= MEETING_GRACE_CAP_MS) g.lastAt = t
        } else if (hadMinutes) {
          grace[key] = { startedAt: t, lastAt: t }
        }
      }
      spend(acct, Math.min(5, Math.max(1, m)))
      accepted++
    }
    const keys = Object.keys(grace)
    if (keys.length > 0) {
      const t = now()
      for (const k of keys) if (t - grace[k].lastAt > NOTES_GRACE_MS + CHAT_GRACE_MS) delete grace[k]
      const left = Object.keys(grace)
      if (left.length > MAX_GRACE_MEETINGS) {
        left.sort((a, b) => grace[a].lastAt - grace[b].lastAt)
        for (const k of left.slice(0, left.length - MAX_GRACE_MEETINGS)) delete grace[k]
      }
    }
    persist()
    return { accepted, duplicates, entitlement: signed(acct) }
  }

  function checkout(req, body) {
    const acct = authed(req)
    notRevoked(acct)
    const plan = body?.plan
    if (plan !== "pro" && plan !== "unlimited") throw new HttpError(400, "invalid plan")
    const key = body?.idempotencyKey
    if (typeof key !== "string" || key.length === 0 || key.length > 200 || key.startsWith("renewal:")) {
      throw new HttpError(400, "invalid idempotencyKey")
    }
    const existing = state.payments[key]
    if (existing) {
      if (existing.accountId !== acct.accountId) throw new HttpError(409, "idempotencyKey already used")
      return { paymentId: existing.paymentId, entitlement: signed(acct) }
    }
    const card = typeof body?.card === "string" ? body.card.replace(/[\s-]/g, "") : ""
    if (card === TEST_CARDS.declined) throw new HttpError(402, "declined")
    if (card !== TEST_CARDS.success && card !== TEST_CARDS.failsRenewal) throw new HttpError(400, "unknown test card")
    const payment = recordPayment(acct, key, plan, card, "checkout")
    acct.plan = plan
    acct.subscription = "active"
    acct.cancelAtPeriodEnd = false
    acct.card = card
    startPeriod(acct, now(), PLAN_RULES[plan].monthlyMinutes)
    persist()
    return { paymentId: payment.paymentId, entitlement: signed(acct) }
  }

  function cancel(req) {
    const acct = authed(req)
    notRevoked(acct)
    if (acct.plan !== "free") {
      acct.cancelAtPeriodEnd = true
      persist()
    }
    return { entitlement: signed(acct) }
  }

  function testAdvance(body) {
    const days = Number(body?.days)
    if (!Number.isFinite(days) || days <= 0 || days > 3650) throw new HttpError(400, "days must be in (0, 3650]")
    state.clockOffsetMs += Math.round(days * DAY_MS)
    for (const acct of Object.values(state.accounts)) rollover(acct)
    persist()
    return { ok: true, now: now(), clockOffsetMs: state.clockOffsetMs }
  }

  function testRevoke(body) {
    const acct = state.accounts[normEmail(body?.email)]
    if (!acct) throw new HttpError(404, "no such account")
    acct.revoked = true
    persist()
    return { ok: true }
  }

  function testPayments() {
    const payments = Object.values(state.payments).sort((a, b) => a.at - b.at)
    return { payments }
  }

  function chatAllowed(acct, model) {
    const t = now()
    const meetings = Object.values(acct.graceMeetings ?? {})
    // Live meeting that started with minutes: any model. Just after it: the accurate model only (notes).
    if (meetings.some((g) => t - g.lastAt <= CHAT_GRACE_MS && t - g.startedAt <= MEETING_GRACE_CAP_MS)) return null
    if (model === RELAY_MODELS.accurate && meetings.some((g) => t - g.lastAt <= NOTES_GRACE_MS)) return null
    if (acct.subscription === "past-due") return "payment-failed"
    if (acct.subscription === "expired") return "expired"
    if (minutesLeft(acct) <= 0 && !PLAN_RULES[acct.plan].softCap) return "exhausted"
    return null
  }

  async function chat(req, res, body) {
    const acct = authed(req)
    notRevoked(acct)
    const model = body?.model
    const blocked = chatAllowed(acct, model)
    if (blocked) throw new HttpError(402, blocked)
    if (!body || typeof body !== "object" || !Array.isArray(body.messages)) throw new HttpError(400, "messages required")
    if (model !== RELAY_MODELS.fast && model !== RELAY_MODELS.accurate) throw new HttpError(400, "unknown model")
    const stream = body.stream === true

    const ac = new AbortController()
    res.on("close", () => {
      if (!res.writableEnded) ac.abort()
    })

    if (upstream) return forward(res, body, model, stream, ac.signal)

    if (delayMs > 0) await sleep(delayMs)
    if (ac.signal.aborted) return
    const answer = fakeAnswer(body.messages)
    const id = `chatcmpl-test-${crypto.randomBytes(6).toString("hex")}`
    const created = Math.floor(now() / 1000)
    const promptChars = JSON.stringify(body.messages).length
    const usageInfo = {
      prompt_tokens: Math.ceil(promptChars / 4),
      completion_tokens: Math.ceil(answer.length / 4),
      total_tokens: Math.ceil(promptChars / 4) + Math.ceil(answer.length / 4)
    }
    if (!stream) {
      return sendJson(res, 200, {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
        usage: usageInfo
      })
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
    const write = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    const base = { id, object: "chat.completion.chunk", created, model }
    const parts = splitChunks(answer, 5)
    for (let i = 0; i < parts.length; i++) {
      if (ac.signal.aborted) return
      const delta = i === 0 ? { role: "assistant", content: parts[i] } : { content: parts[i] }
      write({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })
      await new Promise((r) => setImmediate(r))
    }
    write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
    write({ ...base, choices: [], usage: usageInfo })
    res.end("data: [DONE]\n\n")
  }

  async function forward(res, body, model, stream, signal) {
    const mapped = model === RELAY_MODELS.fast ? upstream.fastModel : upstream.accurateModel
    if (!mapped) throw new HttpError(502, `upstream model for ${model} not configured`)
    const base = upstream.url.replace(/\/+$/, "")
    const endpoint = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`
    let up
    try {
      up = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: stream ? "text/event-stream" : "application/json",
          ...(upstream.key ? { authorization: `Bearer ${upstream.key}` } : {})
        },
        body: JSON.stringify({ ...body, model: mapped }),
        signal
      })
    } catch {
      if (signal.aborted) return
      throw new HttpError(502, "upstream unreachable")
    }
    res.writeHead(up.status, {
      "content-type": up.headers.get("content-type") ?? (stream ? "text/event-stream" : "application/json"),
      "cache-control": "no-cache"
    })
    try {
      if (up.body) for await (const chunk of up.body) res.write(chunk)
    } catch {
      // upstream or client went away; nothing to log (no content is ever logged)
    }
    res.end()
  }

  async function handle(req, res) {
    const host = req.headers.host ?? ""
    if (host !== `127.0.0.1:${listenPort}` && host !== `localhost:${listenPort}`) throw new HttpError(403, "loopback only")
    const pathname = new URL(req.url ?? "/", origin).pathname
    const route = `${req.method} ${pathname}`
    const isChat = route === "POST /v1/chat/completions"
    const body = req.method === "POST" ? await readBody(req, isChat ? MAX_CHAT_BODY : MAX_BODY) : null
    switch (route) {
      case "GET /v1/health":
        return sendJson(res, 200, { ok: true, mode: "test", origin })
      case "POST /v1/auth/start":
        return sendJson(res, 200, authStart(body))
      case "POST /v1/auth/verify":
        return sendJson(res, 200, authVerify(body))
      case "GET /v1/entitlement":
        return sendJson(res, 200, { entitlement: signed(authed(req)) })
      case "POST /v1/usage":
        return sendJson(res, 200, usage(req, body))
      case "POST /v1/checkout":
        return sendJson(res, 200, checkout(req, body))
      case "POST /v1/cancel":
        return sendJson(res, 200, cancel(req))
      case "POST /v1/chat/completions":
        return chat(req, res, body)
      case "POST /v1/test/advance":
        return sendJson(res, 200, testAdvance(body))
      case "POST /v1/test/revoke":
        return sendJson(res, 200, testRevoke(body))
      case "GET /v1/test/payments":
        return sendJson(res, 200, testPayments())
      default:
        throw new HttpError(404, "not found")
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (err instanceof HttpError) return sendJson(res, err.status, err.body)
      process.stderr.write(`[test-billing-server] internal error on ${req.method} ${(req.url ?? "").split("?")[0]}\n`)
      sendJson(res, 500, { error: "internal" })
    })
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address()
  listenPort = address.port
  origin = `http://127.0.0.1:${listenPort}`
  persist()

  return {
    url: origin,
    origin,
    publicKeyB64,
    address: { address: address.address, port: address.port, family: address.family },
    now,
    state: () => JSON.parse(JSON.stringify(serialize())),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
  }
}

// ---- CLI ----

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--port") out.port = Number(argv[++i])
    else if (a === "--data") out.dataFile = argv[++i]
    else if (a === "--key") out.keyFile = argv[++i]
    else if (a === "--help" || a === "-h") out.help = true
  }
  return out
}

function isMain() {
  if (!process.argv[1]) return false
  const self = path.resolve(fileURLToPath(import.meta.url))
  const argv1 = path.resolve(process.argv[1])
  return process.platform === "win32" ? self.toLowerCase() === argv1.toLowerCase() : self === argv1
}

if (isMain()) {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write("usage: node scripts/test-billing-server.mjs --port 8790 --data <state.json> --key <key.pem>\n")
    process.exit(0)
  }
  const home = path.join(os.homedir(), ".meetmax-test-billing")
  startBillingServer({
    port: Number.isFinite(args.port) ? args.port : 8790,
    dataFile: args.dataFile ?? path.join(home, "state.json"),
    keyFile: args.keyFile ?? path.join(home, "key.pem")
  }).then(
    (s) => {
      process.stdout.write(JSON.stringify({ url: s.url, publicKey: s.publicKeyB64 }) + "\n")
      const stop = () => s.close().then(() => process.exit(0))
      process.on("SIGINT", stop)
      process.on("SIGTERM", stop)
    },
    (err) => {
      process.stderr.write(`[test-billing-server] ${err.message}\n`)
      process.exit(1)
    }
  )
}
