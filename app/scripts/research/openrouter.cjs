// OpenRouter client for the research stages: one fetch per call, cost taken from the response's
// usage, every call appended to a ledger so the total spend survives across runs, and a hard stop
// before the budget is reached. The key lives only in this closure.
const fs = require("node:fs")
const path = require("node:path")

const BASE = "https://openrouter.ai/api/v1"
const BUDGET_USD = Number(process.env.MM_RESEARCH_BUDGET ?? 1.5)
/** Stop this far below the budget so the next call cannot cross it. */
const MARGIN_USD = 0.04

function outDir() {
  const dir = process.env.MM_RESEARCH_OUT
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function ledgerFile() {
  return path.join(outDir(), "ledger.jsonl")
}

function spent() {
  const file = ledgerFile()
  if (!fs.existsSync(file)) return 0
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => sum + (JSON.parse(line).cost || 0), 0)
}

function client(key) {
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    "HTTP-Referer": "https://github.com/UmayerK/meetmax",
    "X-Title": "Meetmax research"
  }

  async function get(p) {
    const res = await fetch(`${BASE}${p}`, { headers })
    if (!res.ok) throw new Error(`GET ${p} -> ${res.status} ${(await res.text()).slice(0, 200)}`)
    return res.json()
  }

  /** One chat completion. `tag` labels the ledger line. Retries once on 429/5xx/network. */
  async function chat(params, tag) {
    const already = spent()
    if (already + MARGIN_USD >= BUDGET_USD) throw new Error(`BUDGET: $${already.toFixed(4)} spent of $${BUDGET_USD}`)
    const body = JSON.stringify({ ...params, usage: { include: true } })
    let lastErr
    for (let attempt = 0; attempt < 3; attempt++) {
      const t0 = Date.now()
      try {
        const res = await fetch(`${BASE}/chat/completions`, { method: "POST", headers, body, signal: AbortSignal.timeout(240_000) })
        const text = await res.text()
        if (!res.ok) {
          lastErr = new Error(`${params.model} -> ${res.status} ${text.slice(0, 300)}`)
          if (res.status === 429 || res.status >= 500) {
            await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)))
            continue
          }
          throw lastErr
        }
        const json = JSON.parse(text)
        if (json.error) {
          lastErr = new Error(`${params.model} -> ${JSON.stringify(json.error).slice(0, 300)}`)
          await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)))
          continue
        }
        const usage = json.usage ?? {}
        const choice = json.choices?.[0] ?? {}
        const line = {
          ts: new Date().toISOString(),
          tag,
          model: params.model,
          servedModel: json.model,
          provider: json.provider,
          prompt_tokens: usage.prompt_tokens ?? 0,
          completion_tokens: usage.completion_tokens ?? 0,
          reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? 0,
          cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
          cost: typeof usage.cost === "number" ? usage.cost : 0,
          costReported: typeof usage.cost === "number",
          finish: choice.finish_reason,
          ms: Date.now() - t0
        }
        fs.appendFileSync(ledgerFile(), `${JSON.stringify(line)}\n`)
        return { text: choice.message?.content ?? "", ...line }
      } catch (err) {
        lastErr = err
        if (String(err.message).startsWith("BUDGET")) throw err
        if (/-> 4\d\d /.test(String(err.message)) && !/-> 429 /.test(String(err.message))) throw err
        await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)))
      }
    }
    throw lastErr
  }

  return { chat, get, spent }
}

/** Run async jobs with a small concurrency limit, keeping order. */
async function pool(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

/** Deterministic shuffle so a rerun presents the same orders. */
function seeded(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

module.exports = { client, spent, outDir, pool, seeded, BUDGET_USD }
