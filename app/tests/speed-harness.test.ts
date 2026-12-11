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
    req.resume()
    req.on("end", () => {
      requests++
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

function makeChat(opts: { transcript?: string; history?: number } = {}) {
  const settings = new SettingsStore(path.join(tmpDir, `settings-${Math.random().toString(36).slice(2)}.json`), {
    version: "1.12.0-harness",
    platform: process.platform
  })
  settings.update({
    ownKey: { baseUrl, model: "fake-fast", key: "" },
    autoAnswer: "questions",
    suggestions: false,
    requestTracking: false,
    voiceMatch: false
  })
  const llm = new Llm(settings, PLAIN_BOX)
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
    canAutoAnswer: () => true,
    projectContext: () => "",
    voiceBlock: () => ""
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
