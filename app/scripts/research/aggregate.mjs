// Aggregates the private stage outputs (scratch folder) into the committed results files.
// Plain Node, no key, no model calls. Writes only scores, counts, token/cost numbers and the
// judges' abstract rationales: no transcript text, no generated notes or answers.
//   node scripts/research/aggregate.mjs <scratchOutDir> <repoRoot>
import fs from "node:fs"
import path from "node:path"

const [outDir, repo] = process.argv.slice(2)
const read = (f) => JSON.parse(fs.readFileSync(path.join(outDir, f), "utf8"))
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN)
const r2 = (x) => Math.round(x * 100) / 100
const r5 = (x) => Math.round(x * 1e5) / 1e5

const ledger = fs.readFileSync(path.join(outDir, "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))

// Judges sometimes name a person or a thing from the call. Any word that appears capitalised
// mid-sentence in the real transcripts (names, products) is replaced before anything is written.
const transcripts = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, "Meetmax", "meetings.json"), "utf8"))
const COMMON = new Set(["I", "You", "Them", "Okay", "OK", "Yeah", "Oh", "No", "Yes", "So", "And", "But", "Like", "Well", "The", "A", "It", "That", "This", "What", "English", "Friday", "Monday", "Tuesday", "Wednesday", "Thursday", "Saturday", "Sunday", "AI", "UI", "GUI", "DLC", "DPS", "C"])
const properWords = new Set()
for (const m of transcripts) {
  for (const s of m.transcript ?? []) {
    for (const w of s.text.split(/\s+/).slice(1)) {
      const word = w.replace(/[^\p{L}\p{N}'-]/gu, "").replace(/'s$/, "")
      if (/^\p{Lu}/u.test(word) && !COMMON.has(word)) properWords.add(word)
    }
  }
}
const redact = (text) =>
  String(text ?? "").replace(/[\p{L}\p{N}'-]+/gu, (w) => (properWords.has(w.replace(/'s$/, "")) ? "[redacted]" : w))
const costBy = (prefix) => r5(ledger.filter((l) => l.tag.startsWith(prefix)).reduce((s, l) => s + l.cost, 0))
const total = r5(ledger.reduce((s, l) => s + l.cost, 0))
const keyBefore = fs.existsSync(path.join(outDir, "key-before.json")) ? read("key-before.json") : null
const keyAfter = fs.existsSync(path.join(outDir, "key-after.json")) ? read("key-after.json") : null

// ---------- notes ----------
const gen = read("notes-gen.json")
const nj = read("notes-judge.json").judgements
const CRIT = ["c1", "c2", "c3", "c4", "c5", "c6"]
const weighted = (s) => (s.c1 + s.c2 + s.c3 + s.c4 + s.c6 + 3 * s.c5) / 8
const primaryIds = gen.meta.items.filter((i) => i.primary).map((i) => i.id)
const allIds = gen.meta.items.map((i) => i.id)

function comparison(challenger) {
  const rows = Object.values(nj).filter((j) => j.challenger === challenger)
  const perItem = {}
  for (const id of allIds) {
    const runs = rows.filter((j) => j.item === id)
    if (!runs.length) continue
    const picks = runs.map((j) => {
      const v = j.verdict
      const ch = j.slotA === challenger ? v.A : v.B
      const old = j.slotA === challenger ? v.B : v.A
      const diff = weighted(ch) - weighted(old)
      const judgePick = v.winner === "tie" ? "tie" : (v.winner === "A") === (j.slotA === challenger) ? challenger : "OLD"
      // The rubric: a pick with weighted totals closer than 0.25 counts as a tie.
      const rulePick = Math.abs(diff) < 0.25 ? "tie" : judgePick
      return { run: j.run, slotA: j.slotA, judgePick, rulePick, challenger: ch, old, weightedDiff: r2(diff) }
    })
    const both = picks.length === 2 && picks.every((p) => p.rulePick === challenger) ? "win" : picks.length === 2 && picks.every((p) => p.rulePick === "OLD") ? "loss" : "tie"
    perItem[id] = { outcome: both, picks }
  }
  const tally = (ids) => {
    const outs = ids.filter((id) => perItem[id]).map((id) => perItem[id].outcome)
    return { win: outs.filter((o) => o === "win").length, tie: outs.filter((o) => o === "tie").length, loss: outs.filter((o) => o === "loss").length, n: outs.length }
  }
  const crit = (ids, side) => {
    const scores = ids.filter((id) => perItem[id]).flatMap((id) => perItem[id].picks.map((p) => p[side]))
    return Object.fromEntries([...CRIT.map((c) => [c, r2(mean(scores.map((s) => s[c])))]), ["weighted", r2(mean(scores.map(weighted)))]])
  }
  const primary = tally(primaryIds)
  const c5ch = crit(primaryIds, "challenger").c5
  const c5old = crit(primaryIds, "old").c5
  return {
    challenger,
    primary,
    full: perItem[allIds.find((id) => id.endsWith("-FULL"))]?.outcome ?? null,
    clearWin: primary.win > primary.loss && primary.win >= primary.n / 2 && c5ch >= c5old,
    criterionMeans: { challenger: crit(primaryIds, "challenger"), OLD: crit(primaryIds, "old") },
    positionConsistency: r2(mean(Object.values(perItem).map((p) => (p.picks[0]?.judgePick === p.picks[1]?.judgePick ? 1 : 0)))),
    perItem
  }
}

const genSummary = {}
for (const o of Object.values(gen.outputs)) {
  const g = (genSummary[o.arm] ??= { model: o.model, prompt: o.prompt, items: {} })
  g.items[o.item] = { ...o.usage, actionItems: o.summary.actionItems.length, decisions: o.summary.decisions.length, nextSteps: o.summary.nextSteps.length, followUpQuestions: o.summary.followUpQuestions.length, keyPoints: o.summary.keyPoints.length }
}
for (const g of Object.values(genSummary)) {
  const its = Object.values(g.items)
  g.totalCost = r5(its.reduce((s, i) => s + i.cost, 0))
  g.meanPromptTokens = Math.round(mean(its.map((i) => i.prompt_tokens)))
  g.meanCompletionTokens = Math.round(mean(its.map((i) => i.completion_tokens)))
}

const judgeModel = Object.values(nj)[0]?.judge
const notes = {
  generatedAt: new Date().toISOString(),
  rubric: "docs/plans/notes-rubric.md",
  data: { distinctMeetings: gen.meta.distinctMeetings, split: gen.meta.split, items: gen.meta.items, notes: gen.meta.notes },
  arms: gen.meta.arms,
  judge: judgeModel,
  comparisons: ["NEW", "PROMPT_ONLY", "MODEL_ONLY"].map(comparison),
  generation: genSummary,
  judgeCalls: Object.entries(nj).map(([k, j]) => ({ key: k, challenger: j.challenger, item: j.item, run: j.run, slotA: j.slotA, slotB: j.slotB, judge: j.judge, verdict: { ...j.verdict, reason: redact(j.verdict.reason) }, usage: j.usage })),
  cost: { generation: costBy("notes:"), judging: costBy("judge-notes:") }
}

// ---------- voice ----------
const vg = read("voice-gen.json")
const vj = Object.values(read("voice-judge.json").judgements)
const CONTRACTION = /\b\w+['\u2019](?:s|re|ve|ll|d|m|t)\b/gi
const words = (t) => t.replace(/\[[^\]]*\]/g, " ").replace(/[*_#>-]/g, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w))
const ngrams = (t, n) => {
  const w = words(t.toLowerCase())
  const out = new Set()
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(" "))
  return out
}
// The training lines and real replies come from the private scratch file (stage "voicemeta");
// they are used in memory and only counts are stored.
const priv = fs.existsSync(path.join(outDir, "voice-private.json")) ? read("voice-private.json") : null
const trainSamples = priv?.samples ?? null

const voiceRows = []
for (const model of vg.meta.models) {
  for (const arm of vg.meta.arms) {
    const answers = Object.values(vg.answers).filter((a) => a.model === model && a.arm === arm)
    const judged = vj.filter((j) => j.model === model)
    const ranks = judged.map((j) => j.rankByArm[arm])
    const letter = (j) => ["A", "B", "C", "D"][j.order.indexOf(arm)]
    const correct = judged.map((j) => j.verdict.scores?.[letter(j)]?.correct).filter((x) => typeof x === "number")
    const brief = judged.map((j) => j.verdict.scores?.[letter(j)]?.brief).filter((x) => typeof x === "number")
    const w = answers.map((a) => words(a.text).length)
    const contractions = answers.reduce((s, a) => s + (a.text.match(CONTRACTION) ?? []).length, 0)
    const placeholders = answers.reduce((s, a) => s + (a.text.match(/\[[^\]]+\]/g) ?? []).length, 0)
    let leak4 = null
    if (trainSamples) {
      const sampleGrams = new Set(trainSamples.flatMap((s) => [...ngrams(s, 4)]))
      leak4 = answers.filter((a) => [...ngrams(a.text, 4)].some((g) => sampleGrams.has(g))).length
    }
    voiceRows.push({
      model,
      arm,
      n: answers.length,
      judgements: ranks.length,
      meanRank: r2(mean(ranks)),
      firstPlace: ranks.filter((r) => r === 1).length,
      meanCorrect: r2(mean(correct)),
      meanBrief: r2(mean(brief)),
      blockChars: answers[0]?.blockChars ?? 0,
      meanPromptTokens: Math.round(mean(answers.map((a) => a.usage.prompt_tokens))),
      meanCompletionTokens: Math.round(mean(answers.map((a) => a.usage.completion_tokens))),
      meanReasoningTokens: Math.round(mean(answers.map((a) => a.usage.reasoning_tokens))),
      lengthStops: answers.filter((a) => a.usage.finish === "length").length,
      emptyAnswers: answers.filter((a) => a.text.trim().length < 5).length,
      costPerAnswer: r5(mean(answers.map((a) => a.usage.cost))),
      meanMs: Math.round(mean(answers.map((a) => a.usage.ms))),
      meanWords: r2(mean(w)),
      contractionsPer100Words: r2((100 * contractions) / Math.max(1, w.reduce((a, b) => a + b, 0))),
      placeholdersPerAnswer: r2(placeholders / Math.max(1, answers.length)),
      answersSharing4gramWithSamples: leak4
    })
  }
}
const overall = vg.meta.arms.map((arm) => {
  const rows = voiceRows.filter((r) => r.arm === arm)
  const ranks = vj.map((j) => j.rankByArm[arm])
  return {
    arm,
    meanRank: r2(mean(ranks)),
    firstPlace: ranks.filter((r) => r === 1).length,
    judgements: ranks.length,
    meanCorrect: r2(mean(rows.map((r) => r.meanCorrect))),
    meanBrief: r2(mean(rows.map((r) => r.meanBrief))),
    meanPromptTokens: Math.round(mean(rows.map((r) => r.meanPromptTokens))),
    meanCompletionTokens: Math.round(mean(rows.map((r) => r.meanCompletionTokens)))
  }
})
// Same top arm in both orders of a group?
const groups = {}
for (const j of vj) (groups[`${j.model}|${j.q}`] ??= []).push(j)
const top = (j) => Object.entries(j.rankByArm).find(([, r]) => r === 1)[0]
const consistency = r2(mean(Object.values(groups).filter((g) => g.length === 2).map((g) => (top(g[0]) === top(g[1]) ? 1 : 0))))
// Head-to-head per (model, question) group, using the mean rank over its two orders, so each group
// counts once: X better / tie / worse than Y.
function headToHead(x, y, model) {
  const gs = Object.values(groups).filter((g) => !model || g[0].model === model)
  let better = 0
  let tie = 0
  let worse = 0
  for (const g of gs) {
    const rx = mean(g.map((j) => j.rankByArm[x]))
    const ry = mean(g.map((j) => j.rankByArm[y]))
    if (rx < ry) better++
    else if (rx > ry) worse++
    else tie++
  }
  return { better, tie, worse, groups: gs.length }
}
const PAIRS = [["PROFILE", "NONE"], ["SAMPLES", "NONE"], ["BOTH", "NONE"], ["BOTH", "PROFILE"], ["PROFILE", "SAMPLES"], ["BOTH", "SAMPLES"]]
const pairwise = Object.fromEntries(
  ["ALL", ...vg.meta.models].map((m) => [m, Object.fromEntries(PAIRS.map(([x, y]) => [`${x}>${y}`, headToHead(x, y, m === "ALL" ? null : m)]))])
)

const realStats = priv
  ? (() => {
      const w = priv.real.map((r) => words(r.real).length)
      const c = priv.real.reduce((s, r) => s + (r.real.match(CONTRACTION) ?? []).length, 0)
      return { replies: w.length, meanWords: r2(mean(w)), contractionsPer100Words: r2((100 * c) / Math.max(1, w.reduce((a, b) => a + b, 0))) }
    })()
  : null

const voice = {
  generatedAt: new Date().toISOString(),
  design: {
    meeting: "longest stored meeting (M3), the only one with microphone ('you') speech",
    trainSegmentsBefore: 92,
    heldOutQuestions: vg.meta.questions,
    samples: vg.meta.samples,
    sampleChars: vg.meta.sampleChars,
    arms: vg.meta.arms,
    answerPath: "ChatService 'Answer now' request: composeSystemPrompt(default prompt, auto length, English) + buildMessages(transcript, 800 chars) + answerUtterance user message; max_tokens/reasoning from maxTokensFor/reasoningFor",
    judge: vj[0]?.judge,
    judgeRuns: "each (model, question) group ranked twice: seeded random order, then reversed"
  },
  profiles: Object.fromEntries(Object.entries(vg.profiles).map(([m, p]) => [m, { chars: p.profile.length, usable: p.usable, cost: p.cost, prompt_tokens: p.prompt_tokens, completion_tokens: p.completion_tokens }])),
  realReplyStats: realStats,
  overall,
  perModel: voiceRows,
  topArmSameInBothOrders: consistency,
  pairwise,
  judgeCalls: vj.map((j) => ({ model: j.model, q: j.q, run: j.run, order: j.order, ranking: j.verdict.ranking, rankByArm: j.rankByArm, scores: j.verdict.scores, note: redact(j.verdict.note), usage: j.usage })),
  cost: { profiles: costBy("voice:profile"), answers: costBy("voice:answer"), judging: costBy("judge-voice:") }
}

const spend = { totalUsd: total, calls: ledger.length, costReportedOnAllCalls: ledger.every((l) => l.costReported), keyUsageBefore: keyBefore?.usage ?? null, keyUsageAfter: keyAfter?.usage ?? null }
notes.spend = spend
voice.spend = spend

fs.writeFileSync(path.join(repo, "docs/plans/notes-quality-raw.json"), `${JSON.stringify(notes, null, 1)}\n`)
fs.writeFileSync(path.join(repo, "docs/voice-match/research-raw.json"), `${JSON.stringify(voice, null, 1)}\n`)

console.log(JSON.stringify({ spend, notes: notes.comparisons.map(({ perItem, ...c }) => c), notesCost: notes.cost, generation: Object.fromEntries(Object.entries(genSummary).map(([k, g]) => [k, { model: g.model, prompt: g.prompt, totalCost: g.totalCost, meanPromptTokens: g.meanPromptTokens, meanCompletionTokens: g.meanCompletionTokens }])), voiceOverall: overall, consistency, pairwise, realStats, voiceCost: voice.cost }, null, 1))
console.log("PER MODEL")
for (const r of voiceRows) console.log(JSON.stringify(r))
