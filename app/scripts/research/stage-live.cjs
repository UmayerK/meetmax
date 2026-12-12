// Stage "live": speed and quality of candidate models for Meetmax's live answers.
//   node scripts/research/run.mjs live gen [N=5] [filterSubstring]   streaming timings, resumable
//   node scripts/research/run.mjs live judge                          blind listwise judging, 2 shuffled passes
//   node scripts/research/run.mjs live report                         tables -> live-report.json / .md
// Requests mirror electron/services/llm.ts: streaming chat completions, stream_options.include_usage,
// max_tokens 900 (maxTokensFor "answer"), provider {sort:"latency", allow_fallbacks:true} on OpenRouter.
// The key is only used in the Authorization header and never printed or written.
const fs = require("node:fs")
const path = require("node:path")
const { outDir, spent, pool, seeded, BUDGET_USD } = require("./openrouter.cjs")

const BASE = "https://openrouter.ai/api/v1"
const MARGIN = 0.05
const JUDGE_MODEL = process.env.MM_LIVE_JUDGE ?? "google/gemini-4-neon"

const SYSTEM =
  "You are Meetmax, answering live for the user during a call. Reply in 1-3 short sentences that the user can say aloud right now. No preamble, no markdown, no lists."

const MEMORY = `Project memory (notes from earlier meetings):
- Project Atlas: migration of the billing service from a Rails monolith to Go microservices. Kickoff was 3 March; target cutover is 14 September. Owner: Priya Raman (engineering), sponsor: Daniel Okafor (VP Finance).
- Decisions: use Postgres 15 with logical replication for the dual-write phase; Kafka for the invoice events topic; no big-bang cutover, customers move in four waves of 25 percent starting with the internal tenants.
- Risks: the tax-calculation module has no tests and depends on a vendor SDK pinned to version 2.3; Priya estimated three weeks to wrap it. Reconciliation drift above 0.1 percent was seen in the staging replay on 9 June, root cause was rounding in currency conversion, fix merged 12 June.
- Budget: 1.2 million dollars approved, 640 thousand spent through June. Two contractors from Northwind join in July for the load-test work.
- Open items: decide on the rollback plan for wave three (owner: Marcus Lee, due 30 June); confirm SOC 2 evidence collection for the new service (owner: Aisha Khan); the status page text for the cutover weekend is not drafted.
- Previous meeting (24 June): the team agreed to freeze new features in the Rails billing code from 1 August, and to run the nightly reconciliation job against production data read-only starting next week.
- Stakeholder notes: Daniel wants a one-slide weekly status every Friday with percent of customers migrated, reconciliation drift, and spend versus budget. Support lead Hannah Cole asked for a list of customers in wave one at least two weeks before it starts.`

const QUESTIONS = [
  { id: "q01", kind: "short-fact", text: "What does DNS stand for and what does it do?" },
  { id: "q02", kind: "short-fact", text: "What's the difference between TCP and UDP?" },
  { id: "q03", kind: "zeros-ones", text: "Can you explain how a computer stores a number in terms of zeros and ones?" },
  { id: "q04", kind: "zeros-ones", text: "Explain what an API is in terms of zeros and ones, like I'm not technical." },
  { id: "q05", kind: "memory", ctx: MEMORY, text: "When is the Atlas cutover and who owns the rollback plan for wave three?" },
  { id: "q06", kind: "memory", ctx: MEMORY, text: "How much of the budget have we spent, and what was the root cause of the reconciliation drift?" },
  { id: "q07", kind: "behavioural", text: "Tell me about a time you disagreed with a teammate and how you handled it." },
  { id: "q08", kind: "behavioural", text: "Describe a project that failed. What did you learn?" },
  { id: "q09", kind: "technical", text: "How would you explain the CAP theorem to a product manager?" },
  { id: "q10", kind: "technical", text: "What is the difference between a process and a thread?" },
  {
    id: "q11",
    kind: "long-60w",
    text: "So we have been looking at our onboarding funnel and a lot of people drop between creating an account and connecting their first data source, which might be a UX problem or might be a permissions problem, and I was wondering how you would go about figuring out which one it is before we spend a quarter fixing the wrong thing?"
  },
  { id: "q12", kind: "short-fact", text: "Roughly how many people live in Canada, and what's its capital?" }
]

// Thinking-off switch per model, from the OpenRouter reasoning docs; "default" = no extra param.
const CONFIGS = [
  { id: "oss120-default", model: "openai/gpt-oss-120b", extra: {}, note: "today's request (no param)" },
  { id: "oss120-low", model: "openai/gpt-oss-120b", extra: { reasoning: { effort: "low" } } },
  { id: "oss120-low-nosort", model: "openai/gpt-oss-120b", extra: { reasoning: { effort: "low" } }, noSort: true },
  { id: "oss120-disabled", model: "openai/gpt-oss-120b", extra: { reasoning: { enabled: false } } },
  { id: "oss20-low", model: "openai/gpt-oss-20b", extra: { reasoning: { effort: "low" } } },
  { id: "q3-235b", model: "qwen/qwen3-235b-a22b-2507", extra: {} },
  { id: "q3-235b-nosort", model: "qwen/qwen3-235b-a22b-2507", extra: {}, noSort: true },
  { id: "q3-30b-inst", model: "qwen/qwen3-30b-a3b-instruct-2507", extra: {} },
  { id: "q3-next-80b", model: "qwen/qwen3-next-80b-a3b-instruct", extra: {} },
  { id: "q37-flash-default", model: "qwen/qwen3.7-flash", extra: {} },
  { id: "q37-flash-off", model: "qwen/qwen3.7-flash", extra: { reasoning: { enabled: false } } },
  { id: "q38-flash-default", model: "qwen/qwen3.8-flash", extra: {} },
  { id: "q38-flash-off", model: "qwen/qwen3.8-flash", extra: { reasoning: { enabled: false } } },
  { id: "q36-35b-off", model: "qwen/qwen3.6-35b-a3b", extra: { reasoning: { enabled: false } } },
  { id: "gem25-lite-default", model: "google/gemini-2.5-flash-lite", extra: {} },
  { id: "gem25-lite-off", model: "google/gemini-2.5-flash-lite", extra: { reasoning: { max_tokens: 0 } } },
  { id: "gem31-lite-default", model: "google/gemini-3.1-flash-lite", extra: {} },
  { id: "gem31-lite-off", model: "google/gemini-3.1-flash-lite", extra: { reasoning: { effort: "none" } } },
  { id: "llama4-mav", model: "meta-llama/llama-4-maverick", extra: {} },
  { id: "dsv32-off", model: "deepseek/deepseek-v3.2", extra: { reasoning: { enabled: false } } },
  { id: "deepseek-chat", model: "deepseek/deepseek-chat", extra: {} },
  { id: "mistral-small-2603", model: "mistralai/mistral-small-2603", extra: {} },
  { id: "mistral-small-3.2", model: "mistralai/mistral-small-3.2-24b-instruct", extra: {} },
  { id: "haiku55", model: "anthropic/claude-haiku-5.5", extra: {} },
  { id: "gpt41-mini", model: "openai/gpt-4.1-mini", extra: {} },
  { id: "gpt5-nano-min", model: "openai/gpt-5-nano", extra: { reasoning: { effort: "minimal" } } },
  { id: "gpt5-mini-min", model: "openai/gpt-5-mini", extra: { reasoning: { effort: "minimal" } } },
  { id: "gpt54-nano-none", model: "openai/gpt-5.4-nano", extra: { reasoning: { effort: "none" } } }
]

function pct(arr, p) {
  const a = arr.filter((x) => typeof x === "number").sort((x, y) => x - y)
  if (!a.length) return null
  const i = (a.length - 1) * p
  const lo = Math.floor(i)
  return Math.round(a[lo] + (a[Math.ceil(i)] - a[lo]) * (i - lo))
}
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null)

function headers(key) {
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "HTTP-Referer": "https://github.com/UmayerK/meetmax", "X-Title": "Meetmax research" }
}

function ledger(line) {
  fs.appendFileSync(path.join(outDir(), "ledger.jsonl"), `${JSON.stringify(line)}\n`)
}

/** One streaming completion shaped like llm.ts's answer request. */
async function streamOnce(key, cfg, q) {
  const system = q.ctx ? `${SYSTEM}\n\n${q.ctx}` : SYSTEM
  const body = {
    model: cfg.model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: q.text }
    ],
    max_tokens: 900,
    ...cfg.extra,
    ...(cfg.noSort ? {} : { provider: { sort: "latency", allow_fallbacks: true } }),
    stream: true,
    stream_options: { include_usage: true }
  }
  const t0 = performance.now()
  const res = await fetch(`${BASE}/chat/completions`, { method: "POST", headers: headers(key), body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) })
  if (!res.ok) return { error: `${res.status} ${(await res.text()).slice(0, 200)}` }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let text = ""
  let reasoningChars = 0
  let ttfAny = null
  let ttft = null
  let usage = null
  let provider = null
  let finish = null
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let nl
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (!data || data === "[DONE]") continue
      let j
      try {
        j = JSON.parse(data)
      } catch {
        continue
      }
      if (j.error) return { error: JSON.stringify(j.error).slice(0, 200) }
      provider = j.provider ?? provider
      const d = j.choices?.[0]?.delta
      const now = performance.now() - t0
      if (d) {
        const r = d.reasoning ?? d.reasoning_content
        if (typeof r === "string" && r) {
          reasoningChars += r.length
          ttfAny ??= now
        }
        if (Array.isArray(d.reasoning_details) && d.reasoning_details.length) ttfAny ??= now
        if (typeof d.content === "string" && d.content.trim()) {
          ttfAny ??= now
          ttft ??= now
          text += d.content
        } else if (typeof d.content === "string") text += d.content
      }
      if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason
      if (j.usage) usage = j.usage
    }
  }
  const total = performance.now() - t0
  const cost = typeof usage?.cost === "number" ? usage.cost : 0
  ledger({ ts: new Date().toISOString(), tag: `live:${cfg.id}`, model: cfg.model, cost, completion_tokens: usage?.completion_tokens ?? 0 })
  return {
    ttft: ttft === null ? null : Math.round(ttft),
    ttfAny: ttfAny === null ? null : Math.round(ttfAny),
    total: Math.round(total),
    text: text.trim(),
    reasoningChars,
    promptTokens: usage?.prompt_tokens ?? 0,
    completionTokens: usage?.completion_tokens ?? 0,
    reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? 0,
    cost,
    provider,
    finish
  }
}

function loadJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback
}

async function gen(key, [nArg, filter]) {
  const N = Number(nArg ?? 5)
  const file = path.join(outDir(), "live-gen.json")
  const store = loadJson(file, { runs: {}, failed: {} })
  const configs = CONFIGS.filter((c) => !filter || c.id.includes(filter))
  const save = () => fs.writeFileSync(file, JSON.stringify(store))
  console.log(`live gen: ${configs.length} configs x ${QUESTIONS.length} q x ${N} runs, spent so far $${spent().toFixed(3)} of $${BUDGET_USD}`)
  // Configs in parallel (3 at a time); a config's own calls stay sequential so its timings are clean.
  await pool(configs, 3, async (cfg) => {
    for (const q of QUESTIONS) {
      for (let r = 0; r < N; r++) {
        const k = `${cfg.id}|${q.id}|${r}`
        if (store.runs[k] || store.failed[cfg.id] >= 2) continue
        if (spent() + MARGIN >= BUDGET_USD) {
          console.log("BUDGET reached, stopping")
          return
        }
        let out
        try {
          out = await streamOnce(key, cfg, q)
        } catch (e) {
          out = { error: String(e.message).slice(0, 150) }
        }
        if (out.error) {
          store.failed[cfg.id] = (store.failed[cfg.id] ?? 0) + 1
          store.errors = { ...(store.errors ?? {}), [cfg.id]: out.error }
          console.log(`  ${cfg.id} error: ${out.error.slice(0, 120)}`)
          if (/^40[12] /.test(out.error)) throw new Error(`stop: ${out.error.slice(0, 80)}`)
          continue
        }
        store.runs[k] = out
      }
      save()
    }
    console.log(`  done ${cfg.id}`)
  })
  save()
  console.log(`spent $${spent().toFixed(3)}`)
}

function parseJson(text) {
  const m = String(text).match(/\{[\s\S]*\}/)
  if (!m) throw new Error("no json")
  return JSON.parse(m[0])
}

async function judge(key) {
  const store = loadJson(path.join(outDir(), "live-gen.json"), { runs: {} })
  const file = path.join(outDir(), "live-judge.json")
  const js = loadJson(file, { passes: {} })
  const ids = [...new Set(Object.keys(store.runs).map((k) => k.split("|")[0]))]
  for (const pass of [0, 1]) {
    for (const q of QUESTIONS) {
      const pk = `${pass}|${q.id}`
      if (js.passes[pk]) continue
      if (spent() + MARGIN >= BUDGET_USD) {
        console.log("BUDGET reached, stopping judge")
        return
      }
      // Two answers per config (runs 0 and 1) shuffled together under opaque labels.
      const items = []
      for (const id of ids) for (const r of [0, 1]) if (store.runs[`${id}|${q.id}|${r}`]) items.push({ id, r, text: store.runs[`${id}|${q.id}|${r}`].text })
      const rand = seeded(7000 + pass * 131 + Number(q.id.slice(1)))
      for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1))
        ;[items[i], items[j]] = [items[j], items[i]]
      }
      items.forEach((it, i) => (it.label = `A${String(i + 1).padStart(2, "0")}`))
      const prompt =
        `Question heard in a live call: "${q.text}"\n` +
        (q.ctx ? `\nThe assistant had this project memory (ground truth for this question):\n${q.ctx}\n` : "") +
        `\nBelow are ${items.length} candidate answers, each meant to be read aloud by the user within a few seconds. Score EVERY answer from 1 to 5 on:\n` +
        `- correct: factually right and faithful to the memory if given (1 = wrong or invented, 5 = fully right)\n` +
        `- direct: answers the question first, speakable aloud, no preamble or markdown (1 = rambling/unspeakable, 5 = ideal)\n` +
        `- brief: right length for a live call, 1-3 sentences (1 = far too long or too thin, 5 = ideal)\n` +
        `Judge each answer on its own. Do not reward length. Reply with JSON only: {"scores":{"A01":[correct,direct,brief],...}} covering all labels.\n\n` +
        items.map((it) => `[${it.label}] ${it.text || "(empty)"}`).join("\n\n")
      const body = {
        model: JUDGE_MODEL,
        messages: [
          { role: "system", content: "You are a strict, impartial evaluator. You reply with JSON only." },
          { role: "user", content: prompt }
        ],
        temperature: 0,
        max_tokens: 8000,
        reasoning: { effort: "low" },
        usage: { include: true }
      }
      let parsed
      for (let a = 0; a < 2 && !parsed; a++) {
        const res = await fetch(`${BASE}/chat/completions`, { method: "POST", headers: headers(key), body: JSON.stringify(body), signal: AbortSignal.timeout(240_000) })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(`judge ${res.status} ${JSON.stringify(json).slice(0, 150)}`)
        ledger({ ts: new Date().toISOString(), tag: `live-judge:${pk}`, model: JUDGE_MODEL, cost: json.usage?.cost ?? 0 })
        try {
          parsed = parseJson(json.choices?.[0]?.message?.content)
        } catch {
          /* retry once */
        }
      }
      if (!parsed) throw new Error(`judge gave no JSON for ${pk}`)
      js.passes[pk] = items.map((it) => ({ id: it.id, r: it.r, s: parsed.scores?.[it.label] ?? null }))
      fs.writeFileSync(file, JSON.stringify(js))
      console.log(`judged ${pk} (spent $${spent().toFixed(3)})`)
    }
  }
}

function report() {
  const store = loadJson(path.join(outDir(), "live-gen.json"), { runs: {} })
  const js = loadJson(path.join(outDir(), "live-judge.json"), { passes: {} })
  const ids = [...new Set(Object.keys(store.runs).map((k) => k.split("|")[0]))]
  const rows = []
  for (const id of ids) {
    const cfg = CONFIGS.find((c) => c.id === id)
    const runs = Object.entries(store.runs).filter(([k]) => k.startsWith(`${id}|`)).map(([, v]) => v)
    const ok = runs.filter((r) => r.ttft !== null)
    const sc = { c: [], d: [], b: [] }
    const perPass = [[], []]
    for (const [pk, arr] of Object.entries(js.passes)) {
      for (const e of arr) {
        if (e.id !== id || !Array.isArray(e.s)) continue
        sc.c.push(e.s[0]); sc.d.push(e.s[1]); sc.b.push(e.s[2])
        perPass[Number(pk[0])].push(mean(e.s))
      }
    }
    const reasoningRuns = runs.filter((r) => r.reasoningTokens > 0 || r.reasoningChars > 0).length
    rows.push({
      id,
      model: cfg.model,
      extra: JSON.stringify(cfg.extra) + (cfg.noSort ? " (no provider sort)" : ""),
      n: runs.length,
      empty: runs.length - ok.length,
      ttftMed: pct(ok.map((r) => r.ttft), 0.5),
      ttftP90: pct(ok.map((r) => r.ttft), 0.9),
      totalMed: pct(runs.map((r) => r.total), 0.5),
      totalP90: pct(runs.map((r) => r.total), 0.9),
      reasoningRunsPct: runs.length ? Math.round((100 * reasoningRuns) / runs.length) : 0,
      reasoningTokMean: Math.round(mean(runs.map((r) => r.reasoningTokens)) ?? 0),
      outTokMean: Math.round(mean(runs.map((r) => r.completionTokens)) ?? 0),
      correct: mean(sc.c), direct: mean(sc.d), brief: mean(sc.b),
      quality: mean([...sc.c, ...sc.d, ...sc.b]),
      judged: sc.c.length,
      pass0: mean(perPass[0]), pass1: mean(perPass[1]),
      costPer1k: (mean(runs.map((r) => r.cost)) ?? 0) * 1000,
      providers: [...new Set(runs.map((r) => (r.provider && (r.provider.name ?? r.provider)) || "?"))].slice(0, 4).join("/")
    })
  }
  // Judge agreement between the two shuffled passes: Pearson over per-(config, question) means.
  const a = []
  const b = []
  for (const q of QUESTIONS) {
    const m0 = js.passes[`0|${q.id}`]
    const m1 = js.passes[`1|${q.id}`]
    if (!m0 || !m1) continue
    for (const id of ids) {
      const x = m0.filter((e) => e.id === id && Array.isArray(e.s)).map((e) => mean(e.s))
      const y = m1.filter((e) => e.id === id && Array.isArray(e.s)).map((e) => mean(e.s))
      if (x.length && y.length) { a.push(mean(x)); b.push(mean(y)) }
    }
  }
  const ma = mean(a), mb = mean(b)
  const cov = a.reduce((s, x, i) => s + (x - ma) * (b[i] - mb), 0)
  const va = Math.sqrt(a.reduce((s, x) => s + (x - ma) ** 2, 0)), vb = Math.sqrt(b.reduce((s, x) => s + (x - mb) ** 2, 0))
  const agreement = { pearson: va && vb ? cov / (va * vb) : null, within1: a.length ? a.filter((x, i) => Math.abs(x - b[i]) <= 1).length / a.length : null, pairs: a.length }
  fs.writeFileSync(path.join(outDir(), "live-report.json"), JSON.stringify({ judge: JUDGE_MODEL, questions: QUESTIONS.map((q) => ({ id: q.id, kind: q.kind })), agreement, rows }, null, 1))
  rows.sort((x, y) => (x.ttftMed ?? 1e9) - (y.ttftMed ?? 1e9))
  const f = (x, d = 2) => (x === null || x === undefined ? "-" : Number(x).toFixed(d))
  console.log(`judge ${JUDGE_MODEL}; agreement pearson ${f(agreement.pearson)} within1 ${f(agreement.within1)} (${agreement.pairs} pairs)`)
  console.log("id | ttft med/p90 | total med/p90 | reasoning runs% / tok | quality (c/d/b) | $/1k")
  for (const r of rows)
    console.log(`${r.id} | ${r.ttftMed}/${r.ttftP90} | ${r.totalMed}/${r.totalP90} | ${r.reasoningRunsPct}% / ${r.reasoningTokMean} | ${f(r.quality)} (${f(r.correct)}/${f(r.direct)}/${f(r.brief)}) | $${f(r.costPer1k)} | n=${r.n} empty=${r.empty}`)
}

exports.CONFIGS = CONFIGS
exports.QUESTIONS = QUESTIONS
exports.run = async ({ key, args }) => {
  const [cmd = "report", ...rest] = args
  if (!process.env.MM_RESEARCH_BUDGET) process.env.MM_RESEARCH_BUDGET = "2.5"
  const info = await (await fetch(`${BASE}/key`, { headers: headers(key) })).json()
  const left = info.data?.limit_remaining
  console.log(`key limit_remaining ${left}`)
  if (typeof left !== "number" || left < 1) throw new Error("not enough key budget; stopping without spending")
  if (cmd === "gen") await gen(key, rest)
  else if (cmd === "judge") await judge(key)
  else report()
}
