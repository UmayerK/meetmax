/**
 * Speed harness (contract 1.12.0, invariant 1).
 *
 * Measures time-to-first-visible-word through the REAL answer path — SettingsStore, Llm,
 * ChatService, the shared undici transport — against a fixed-delay fake OpenAI-compatible
 * provider on loopback. The provider's delay is a constant, so everything above it is the
 * app's own cost. No product code is imported differently than main.ts wires it.
 *
 * Run:  MEETMAX_SPEED=1 npx vitest run tests/speed-harness.test.ts
 *       MEETMAX_SPEED_DELAY_MS=300 (default) MEETMAX_SPEED_RUNS=25 (default)
 * Raw runs are written to docs/plans/speed/<label>-<timestamp>.json and committed.
 * Without MEETMAX_SPEED=1 every test here is skipped, so the normal suite is unchanged.
 */
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { execSync } from "node:child_process"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { voiceBlock } from "../shared/voice"
import { BillingService } from "../electron/services/billing"
import { UsageMeter } from "../electron/services/usageMeter"
import { planBlocked, type RelayAuth } from "../electron/services/llm"
import { ChatService } from "../electron/services/chat"
import { Llm } from "../electron/services/llm"
import { SettingsStore } from "../electron/services/settings"
import { PLAIN_BOX } from "../electron/services/ownKey"
import type { RecordingSession } from "../electron/services/session"
import type { TranscriptSegment, Utterance } from "../shared/types"

const RUN = process.env.MEETMAX_SPEED === "1"
const DELAY_MS = Number(process.env.MEETMAX_SPEED_DELAY_MS ?? 300)
const RUNS = Number(process.env.MEETMAX_SPEED_RUNS ?? 25)
const LABEL = process.env.MEETMAX_SPEED_LABEL ?? "baseline"

/** Fixed provider behaviour: think DELAY_MS, then stream one word every 15 ms. */
let delayMs = DELAY_MS
/** When true the server closes the socket after each response: every question pays a fresh
 * TCP connect (a provider that does not keep idle connections alive). */
let closeAfterResponse = false
let connections = 0
let requests = 0
/** System text of every completion request, so the A/B test can prove the "on" arm really carried the block. */
const systemTexts: string[] = []
/** Bearer of every completion request: proves which route (own key or plan relay) each arm really took. */
const bearers: string[] = []

const WORDS = ["**Kafka", "is", "a", "distributed", "commit", "log", "for", "event", "streams.**"]

function sseChunk(content: string | null, finish: string | null, usage?: { total_tokens: number }): string {
  const body = {
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: 1,
    model: "fake-fast",
    choices: content === null && finish === null ? [] : [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }],
    ...(usage ? { usage } : {})
  }
  return `data: ${JSON.stringify(body)}\n\n`
}

let server: http.Server
let baseUrl = ""
let tmpDir = ""

beforeAll(async () => {
  if (!RUN) return
  server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (d) => (body += d))
    req.on("end", () => {
      requests++
      if (req.url?.endsWith("/chat/completions")) bearers.push(String(req.headers.authorization ?? ""))
      if (body) {
        try {
          const json = JSON.parse(body) as { messages?: { role: string; content: string }[] }
          systemTexts.push((json.messages ?? []).filter((m) => m.role === "system").map((m) => m.content).join("\n"))
        } catch { /* not JSON */ }
      }
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ data: [{ id: "fake-fast" }] }))
        return
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const headers: Record<string, string> = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" }
        if (closeAfterResponse) headers.Connection = "close"
        setTimeout(() => {
          res.writeHead(200, headers)
          let i = 0
          const tick = () => {
            if (i < WORDS.length) {
              res.write(sseChunk(WORDS[i] + (i < WORDS.length - 1 ? " " : ""), null))
              i++
              setTimeout(tick, 15)
            } else {
              res.write(sseChunk(null, "stop"))
              res.write(sseChunk(null, null, { total_tokens: 42 }))
              res.write("data: [DONE]\n\n")
              res.end()
              if (closeAfterResponse) res.socket?.destroy()
            }
          }
          tick()
        }, delayMs)
        return
      }
      res.writeHead(404).end()
    })
  })
  server.on("connection", () => connections++)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-speed-"))
})

afterAll(() => {
  if (!RUN) return
  server?.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

interface RunRow {
  scenario: string
  run: number
  firstWordMs: number
  overheadMs: number
  totalMs: number
}
const allRuns: RunRow[] = []

function makeChat(opts: { transcript?: string; history?: number; voice?: string; canAutoAnswer?: () => boolean; relay?: () => RelayAuth | null } = {}) {
  const settings = new SettingsStore(path.join(tmpDir, `settings-${Math.random().toString(36).slice(2)}.json`), {
    version: "1.12.0-harness",
    platform: process.platform
  })
  settings.update({
    // The plans arm has no key of its own: every answer goes through the plan gate and the relay route.
    ownKey: opts.relay ? null : { baseUrl, model: "fake-fast", key: "" },
    autoAnswer: "questions",
    suggestions: false,
    requestTracking: false,
    voiceMatch: Boolean(opts.voice)
  })
  const llm = new Llm(settings, PLAIN_BOX, opts.relay)
  const segments: TranscriptSegment[] = []
  if (opts.transcript === "long") {
    // ~2 h of meeting: 20 000 finished segments, alternating channels.
    for (let i = 0; i < 20000; i++) {
      segments.push({
        text: `Segment ${i} talks about the migration plan and the Kafka consumer lag we saw yesterday.`,
        timestamp: i * 360,
        confidence: 1,
        speaker: i % 2,
        channel: i % 2 ? "them" : "you"
      })
    }
  }
  const session = {
    transcriptText: () => formatSegments(segments),
    getLastUtterance: (): Utterance | null =>
      segments.length ? { text: "Can you explain what Kafka is?", speaker: 1, channel: "them", timestamp: Date.now() } : null
  } as unknown as RecordingSession
  const chat = new ChatService({
    settings,
    llm,
    session,
    capture: async () => { throw new Error("not used") },
    canAutoAnswer: opts.canAutoAnswer ?? (() => true),
    projectContext: () => "",
    voiceBlock: () => opts.voice ?? ""
  })
  return { chat, llm, settings }
}

/** Same shape as session.formatTranscript without importing the private helper. */
function formatSegments(segments: TranscriptSegment[]): string {
  const parts: string[] = []
  let lastSpeaker: number | null | undefined
  for (const s of segments) {
    if (s.speaker !== lastSpeaker) {
      parts.push(`\nSpeaker ${(s.speaker ?? 0) + 1}: ${s.text}`)
      lastSpeaker = s.speaker
    } else {
      parts.push(` ${s.text}`)
    }
  }
  return parts.join("").trim()
}

async function measureTyped(chat: ChatService, run: number, scenario: string): Promise<RunRow> {
  let first = 0
  const onChunk = ({ text }: { text: string }) => {
    if (!first && text.trim()) first = performance.now()
  }
  chat.on("chunk", onChunk)
  const t0 = performance.now()
  await chat.send("What is Kafka?")
  const total = performance.now() - t0
  chat.off("chunk", onChunk)
  if (!first) throw new Error("no visible chunk arrived")
  const firstWordMs = first - t0
  return { scenario, run, firstWordMs, overheadMs: firstWordMs - delayMs, totalMs: total }
}

async function measureAuto(chat: ChatService, run: number, scenario: string): Promise<RunRow> {
  let first = 0
  const onChunk = ({ text }: { text: string }) => {
    if (!first && text.trim()) first = performance.now()
  }
  chat.on("chunk", onChunk)
  const t0 = performance.now()
  await chat.autoAnswer({ text: "Can you explain what Kafka is?", speaker: 1, channel: "them", timestamp: Date.now() })
  const total = performance.now() - t0
  chat.off("chunk", onChunk)
  if (!first) throw new Error("no visible auto-answer chunk arrived")
  const firstWordMs = first - t0
  return { scenario, run, firstWordMs, overheadMs: firstWordMs - delayMs, totalMs: total }
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

function summarize(scenario: string, rows: RunRow[]) {
  const fw = rows.map((r) => r.firstWordMs).sort((a, b) => a - b)
  const ov = rows.map((r) => r.overheadMs).sort((a, b) => a - b)
  return {
    scenario,
    runs: rows.length,
    firstWordMs: { p50: percentile(fw, 50), p90: percentile(fw, 90), min: fw[0], max: fw[fw.length - 1] },
    overheadMs: { p50: percentile(ov, 50), p90: percentile(ov, 90), min: ov[0], max: ov[ov.length - 1] }
  }
}

function commitRaw(rows: RunRow[]) {
  const dir = path.resolve(import.meta.dirname, "../../docs/plans/speed")
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const file = path.join(dir, `${LABEL}-${stamp}.json`)
  let commit = "unknown"
  try {
    commit = execSync("git rev-parse HEAD", { cwd: path.resolve(import.meta.dirname, "../..") }).toString().trim()
  } catch { /* not a git checkout */ }
  const summaries = [...new Set(rows.map((r) => r.scenario))].map((s) => summarize(s, rows.filter((r) => r.scenario === s)))
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        meta: {
          label: LABEL,
          commit,
          date: new Date().toISOString(),
          node: process.version,
          platform: `${os.platform()} ${os.release()}`,
          fixedDelayMs: DELAY_MS,
          runsPerScenario: RUNS,
          provider: "fixed-delay fake, loopback, OpenAI-compatible SSE"
        },
        summaries,
        runs: rows
      },
      null,
      2
    )
  )
  console.info(`[speed] raw data: ${file}`)
  for (const s of summaries) {
    console.info(
      `[speed] ${s.scenario}: first-word p50=${s.firstWordMs.p50.toFixed(1)}ms p90=${s.firstWordMs.p90.toFixed(1)}ms | app overhead p50=${s.overheadMs.p50.toFixed(1)}ms p90=${s.overheadMs.p90.toFixed(1)}ms (n=${s.runs})`
    )
  }
}

describe.skipIf(!RUN)("speed harness: time to first visible word", () => {
  it("cold connection: every question opens a fresh socket, no prewarm", async () => {
    closeAfterResponse = true
    delayMs = DELAY_MS
    const { chat } = makeChat()
    const rows: RunRow[] = []
    for (let i = 0; i < RUNS; i++) rows.push(await measureTyped(chat, i, "cold-conn"))
    allRuns.push(...rows)
    const s = summarize("cold-conn", rows)
    expect(s.firstWordMs.p90).toBeLessThan(850)
  }, 120_000)

  it("warm: prewarmed keep-alive connection, typed question", async () => {
    closeAfterResponse = false
    delayMs = DELAY_MS
    const { chat, llm } = makeChat()
    llm.prewarm()
    await new Promise((r) => setTimeout(r, 200))
    const rows: RunRow[] = []
    for (let i = 0; i < RUNS; i++) rows.push(await measureTyped(chat, i, "warm-typed"))
    allRuns.push(...rows)
    const s = summarize("warm-typed", rows)
    expect(s.firstWordMs.p50).toBeLessThan(600)
    expect(s.firstWordMs.p90).toBeLessThan(850)
  }, 120_000)

  it("auto-answer: gated hands-free reply, warm connection", async () => {
    closeAfterResponse = false
    delayMs = DELAY_MS
    const { chat, llm } = makeChat()
    llm.prewarm()
    await new Promise((r) => setTimeout(r, 200))
    const rows: RunRow[] = []
    for (let i = 0; i < RUNS; i++) rows.push(await measureAuto(chat, i, "warm-auto"))
    allRuns.push(...rows)
    const s = summarize("warm-auto", rows)
    expect(s.firstWordMs.p50).toBeLessThan(600)
    expect(s.firstWordMs.p90).toBeLessThan(850)
  }, 120_000)

  it("long meeting: 20k-segment transcript and full history, warm connection", async () => {
    closeAfterResponse = false
    const { chat, llm } = makeChat({ transcript: "long" })
    llm.prewarm()
    // Fill the history to its cap (40 messages) with zero-delay provider answers.
    delayMs = 0
    for (let i = 0; i < 20; i++) await chat.send(`Warm-up question ${i}?`)
    delayMs = DELAY_MS
    const rows: RunRow[] = []
    for (let i = 0; i < RUNS; i++) rows.push(await measureTyped(chat, i, "long-meeting"))
    allRuns.push(...rows)
    const s = summarize("long-meeting", rows)
    expect(s.firstWordMs.p50).toBeLessThan(600)
    expect(s.firstWordMs.p90).toBeLessThan(850)
  }, 180_000)

  it("writes the raw data and summary", () => {
    expect(allRuns.length).toBeGreaterThanOrEqual(4 * RUNS)
    commitRaw(allRuns)
  })
})

/**
 * Two-sided Mann-Whitney U with the normal approximation and tie correction. Returns U, z and p.
 * Small, dependency-free, and checked against a known textbook case in the test below.
 */
export function mannWhitney(a: number[], b: number[]): { u: number; z: number; p: number } {
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((x, y) => x.v - y.v)
  const ranks = new Array<number>(all.length)
  let tieTerm = 0
  for (let i = 0; i < all.length; ) {
    let j = i
    while (j + 1 < all.length && all[j + 1].v === all[i].v) j++
    const r = (i + j + 2) / 2
    for (let k = i; k <= j; k++) ranks[k] = r
    const t = j - i + 1
    tieTerm += t * t * t - t
    i = j + 1
  }
  const n1 = a.length
  const n2 = b.length
  const r1 = all.reduce((sum, x, i) => (x.g === 0 ? sum + ranks[i] : sum), 0)
  const u1 = r1 - (n1 * (n1 + 1)) / 2
  const u = Math.min(u1, n1 * n2 - u1)
  const n = n1 + n2
  const sigma = Math.sqrt(((n1 * n2) / 12) * (n + 1 - tieTerm / (n * (n - 1))))
  const z = sigma === 0 ? 0 : (u - (n1 * n2) / 2) / sigma
  // Two-sided p from the standard normal (Abramowitz-Stegun 7.1.26 erf).
  const x = Math.abs(z) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * x)
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)
  return { u, z, p: Math.min(1, 1 - erf) }
}

/** A realistic style block: about the size the profile builder produces (shared/voice.ts caps it). */
const VOICE_SAMPLE = voiceBlock(
  "Talks in short, direct sentences and starts answers with \"yeah, so\" or \"honestly\". Casual, first person, " +
    "rarely formal. Uses concrete examples from his own projects, avoids buzzwords, and ends with a quick next step " +
    "like \"I can send that over after\". Says \"kind of\" and \"pretty much\" often; numbers stated plainly."
)

const AB_RUNS = Number(process.env.MEETMAX_SPEED_AB_RUNS ?? 30)

describe("mannWhitney", () => {
  it("matches a textbook case and finds no difference between identical samples", () => {
    // Siegel & Castellan style example: clearly separated groups give a small p.
    expect(mannWhitney([1, 2, 3, 4, 5], [6, 7, 8, 9, 10]).u).toBe(0)
    expect(mannWhitney([1, 2, 3, 4, 5], [6, 7, 8, 9, 10]).p).toBeLessThan(0.02)
    expect(mannWhitney([1, 2, 3, 4], [1, 2, 3, 4]).p).toBeGreaterThan(0.9)
  })
})

describe.skipIf(!RUN)("voice match: first word with the feature on vs off (Mann-Whitney)", () => {
  it("interleaves on/off runs over a warm connection and finds no real difference", async () => {
    closeAfterResponse = false
    delayMs = DELAY_MS
    const off = makeChat()
    const on = makeChat({ voice: VOICE_SAMPLE })
    off.llm.prewarm()
    on.llm.prewarm()
    await new Promise((r) => setTimeout(r, 200))
    // Warm-up pair, not recorded: the first request of each client pays JIT and pool setup.
    await measureTyped(off.chat, -1, "warm-up")
    await measureTyped(on.chat, -1, "warm-up")
    const rows: RunRow[] = []
    systemTexts.length = 0
    for (let i = 0; i < AB_RUNS; i++) {
      // Alternate which arm goes first so drift cannot favour one of them.
      const order = i % 2 ? [on, off] : [off, on]
      for (const arm of order) rows.push(await measureTyped(arm.chat, i, arm === on ? "voice-on" : "voice-off"))
    }
    // Every "on" request carried the style block and no "off" request did, or the comparison proves nothing.
    const marker = "pretty much"
    expect(systemTexts.length).toBe(2 * AB_RUNS)
    expect(systemTexts.filter((t) => t.includes(marker)).length).toBe(AB_RUNS)
    const a = rows.filter((r) => r.scenario === "voice-off").map((r) => r.firstWordMs)
    const b = rows.filter((r) => r.scenario === "voice-on").map((r) => r.firstWordMs)
    const test = mannWhitney(a, b)
    const sOff = summarize("voice-off", rows.filter((r) => r.scenario === "voice-off"))
    const sOn = summarize("voice-on", rows.filter((r) => r.scenario === "voice-on"))
    console.info(`[speed] voice off p50=${sOff.firstWordMs.p50.toFixed(1)} on p50=${sOn.firstWordMs.p50.toFixed(1)} | U=${test.u} z=${test.z.toFixed(3)} p=${test.p.toFixed(4)} (n=${a.length}/${b.length})`)
    const dir = path.resolve(import.meta.dirname, "../../docs/voice-match")
    fs.writeFileSync(
      path.join(dir, `speed-proof-${new Date().toISOString().replace(/[:.]/g, "-")}.json`),
      JSON.stringify({ meta: { fixedDelayMs: DELAY_MS, runsPerArm: AB_RUNS, node: process.version, voiceBlockChars: VOICE_SAMPLE.length }, mannWhitney: test, summaries: [sOff, sOn], runs: rows }, null, 2)
    )
    expect(a.length).toBeGreaterThanOrEqual(20)
    // Passes only when there is no real difference (alpha 0.05).
    expect(test.p).toBeGreaterThan(0.05)
  }, 180_000)
})

describe.skipIf(!RUN)("plans: first word with billing on (gate + relay + live meter) vs off (own key)", () => {
  it("costs at most 2 % of first-word time, interleaved runs, Mann-Whitney reported", async () => {
    closeAfterResponse = false
    delayMs = DELAY_MS
    // A real test-mode billing server and a real BillingService signed in to it. Only the relay's base URL is
    // pointed at the harness's fixed-delay server, so both arms wait on the exact same fake provider.
    const billingDir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-plans-speed-"))
    const mod = (await import(/* @vite-ignore */ new URL("../scripts/test-billing-server.mjs", import.meta.url).href)) as {
      startBillingServer(o: object): Promise<{ url: string; origin: string; publicKeyB64: string; close(): Promise<void> }>
    }
    const srv = await mod.startBillingServer({ port: 0, dataFile: path.join(billingDir, "state.json"), keyFile: path.join(billingDir, "key.pem"), delayMs: 0, upstream: null })
    const billing = new BillingService({
      config: { url: srv.url.replace(/\/$/, ""), origin: srv.origin, publicKeyB64: srv.publicKeyB64 },
      file: path.join(billingDir, "billing.json"),
      box: PLAIN_BOX,
      hasOwnKey: () => false,
      machine: () => "f".repeat(64)
    })
    await billing.start()
    const { testCode } = await billing.signInStart("speed@example.com")
    await billing.signInVerify("speed@example.com", testCode!)
    expect(billing.view().status).toBe("ok")
    // The same gate main.ts installs.
    const relay = (): RelayAuth => {
      if (!billing.aiAllowed()) throw planBlocked("blocked")
      const auth = billing.relayAuth()
      if (!auth) throw planBlocked("signed out")
      return { baseUrl: baseUrl.replace(/\/v1\/?$/, ""), token: auth.token }
    }
    const meter = new UsageMeter({ billing, file: path.join(billingDir, "usage-queue.json") })
    meter.onSessionState("recording")
    meter.start()

    const off = makeChat()
    const on = makeChat({ relay })
    off.llm.prewarm()
    on.llm.prewarm()
    await new Promise((r) => setTimeout(r, 200))
    await measureTyped(off.chat, -1, "warm-up")
    await measureTyped(on.chat, -1, "warm-up")
    const rows: RunRow[] = []
    bearers.length = 0
    for (let i = 0; i < AB_RUNS; i++) {
      const order = i % 2 ? [on, off] : [off, on]
      for (const arm of order) rows.push(await measureTyped(arm.chat, i, arm === on ? "plans-on" : "plans-off"))
    }
    meter.stop()
    await srv.close()
    // The on arm carried the plan's token every time (relay route), the off arm never did.
    const planToken = billing.relayAuth()!.token
    expect(bearers.length).toBe(2 * AB_RUNS)
    expect(bearers.filter((b) => b === `Bearer ${planToken}`).length).toBe(AB_RUNS)
    const a = rows.filter((r) => r.scenario === "plans-off").map((r) => r.firstWordMs)
    const b = rows.filter((r) => r.scenario === "plans-on").map((r) => r.firstWordMs)
    const test = mannWhitney(a, b)
    const sOff = summarize("plans-off", rows.filter((r) => r.scenario === "plans-off"))
    const sOn = summarize("plans-on", rows.filter((r) => r.scenario === "plans-on"))
    const slowdown = (sOn.firstWordMs.p50 - sOff.firstWordMs.p50) / sOff.firstWordMs.p50
    console.info(`[speed] plans off p50=${sOff.firstWordMs.p50.toFixed(1)} p90=${sOff.firstWordMs.p90.toFixed(1)} | on p50=${sOn.firstWordMs.p50.toFixed(1)} p90=${sOn.firstWordMs.p90.toFixed(1)} | slowdown ${(slowdown * 100).toFixed(2)}% | U=${test.u} p=${test.p.toFixed(4)}`)
    fs.writeFileSync(
      path.resolve(import.meta.dirname, `../../docs/plans/speed/plans-ab-${new Date().toISOString().replace(/[:.]/g, "-")}.json`),
      JSON.stringify({ meta: { fixedDelayMs: DELAY_MS, runsPerArm: AB_RUNS, node: process.version, note: "on = real BillingService signed in to the test-mode server, gate + relay route + live UsageMeter; off = own key" }, slowdownP50: slowdown, mannWhitney: test, summaries: [sOff, sOn], runs: rows }, null, 2)
    )
    expect(a.length).toBeGreaterThanOrEqual(20)
    expect(slowdown).toBeLessThanOrEqual(0.02)
  }, 180_000)
})
