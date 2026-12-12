// Stage "judge-notes": blind pairwise judging of one arm against OLD. Each item is judged twice
// with the two notes swapped; which arm sits in slot A first is drawn from a seeded shuffle.
//   args: <challenger arm> [maxItems]
const fs = require("node:fs")
const path = require("node:path")
const { client, outDir, pool, seeded } = require("./openrouter.cjs")
const { notesItems } = require("./data.cjs")
const { renderSummary, judgePrompt } = require("./notes-prompts.cjs")

const JUDGE_MODEL = process.env.MM_NOTES_JUDGE ?? "google/gemini-4-neon"

function parseJudge(text) {
  const m = String(text).match(/\{[\s\S]*\}/)
  if (!m) throw new Error("judge reply has no JSON")
  return JSON.parse(m[0])
}

exports.JUDGE_MODEL = JUDGE_MODEL
exports.run = async ({ key, args }) => {
  const [challenger = "NEW", maxItems] = args
  const or = client(key)
  const gen = JSON.parse(fs.readFileSync(path.join(outDir(), "notes-gen.json"), "utf8"))
  const { items } = notesItems()
  const file = path.join(outDir(), "notes-judge.json")
  const store = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { judgements: {} }
  const rand = seeded(20261211)
  const jobs = []
  for (const item of items.slice(0, maxItems ? Number(maxItems) : items.length)) {
    const oldOut = gen.outputs[`OLD|${item.id}`]
    const chOut = gen.outputs[`${challenger}|${item.id}`]
    if (!oldOut || !chOut) throw new Error(`missing generation for ${item.id}`)
    const challengerFirst = rand() < 0.5
    for (const run of [0, 1]) {
      const challengerInA = run === 0 ? challengerFirst : !challengerFirst
      const k = `${challenger}|${item.id}|${run}`
      if (store.judgements[k]) continue
      jobs.push({ k, item, run, challengerInA, oldOut, chOut })
    }
  }
  console.log(`judge-notes ${challenger} vs OLD: ${jobs.length} calls with ${JUDGE_MODEL}`)
  await pool(jobs, 4, async ({ k, item, run, challengerInA, oldOut, chOut }) => {
    const a = challengerInA ? chOut : oldOut
    const b = challengerInA ? oldOut : chOut
    const prompt = judgePrompt(item.meeting.fullTranscriptText, renderSummary(a.summary), renderSummary(b.summary))
    const params = {
      model: JUDGE_MODEL,
      messages: [
        { role: "system", content: "You are a strict, impartial evaluator of meeting notes. You reply with JSON only." },
        { role: "user", content: prompt }
      ],
      temperature: 0,
      max_tokens: 6000,
      reasoning: { effort: "low" }
    }
    let res
    let parsed
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      res = await or.chat(params, `judge-notes:${k}`)
      try {
        parsed = parseJudge(res.text)
      } catch (err) {
        console.warn(`  ${k}: unparseable judge reply (${err.message}), retrying`)
      }
    }
    if (!parsed) throw new Error(`judge failed for ${k}`)
    store.judgements[k] = {
      challenger,
      item: item.id,
      run,
      slotA: challengerInA ? challenger : "OLD",
      slotB: challengerInA ? "OLD" : challenger,
      judge: JUDGE_MODEL,
      verdict: parsed,
      usage: { prompt_tokens: res.prompt_tokens, completion_tokens: res.completion_tokens, reasoning_tokens: res.reasoning_tokens, cost: res.cost }
    }
    fs.writeFileSync(file, JSON.stringify(store, null, 1))
    console.log(`  ${k}: A=${store.judgements[k].slotA} winner=${parsed.winner} $${res.cost.toFixed(4)}`)
  })
  console.log(`spent so far: $${or.spent().toFixed(4)}`)
}
