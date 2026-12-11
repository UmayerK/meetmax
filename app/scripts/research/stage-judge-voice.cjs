// Stage "judge-voice": a blind judge ranks the four arms' answers to each held-out question, per
// answering model, against what the user really said. Each group is judged twice: once in a
// seeded random order and once reversed, so a position preference cancels out.
const fs = require("node:fs")
const path = require("node:path")
const { client, outDir, pool, seeded } = require("./openrouter.cjs")
const { setup, MODELS, ARMS } = require("./stage-voice.cjs")

const JUDGE_MODEL = process.env.MM_VOICE_JUDGE ?? "google/gemini-4-hydrogen"
const LETTERS = ["A", "B", "C", "D"]

function judgePrompt(q, others, answers) {
  return `A meeting assistant writes answers that the user reads out loud as their own words. Four candidate answers to the same moment are below. Judge them against what the user REALLY said.

Recent transcript before the moment ("You:" is the user, "Them:" the other side; speech-to-text, so words may be misheard):
"""
${q.context.slice(-600)}
"""

The other side said: "${q.heard}"

What the user really replied (hidden from the assistant):
"""
${q.real}
"""

Other things the same user said later in this call, for their style:
"""
${others}
"""

Every candidate is forced into the same layout (a bold first sentence, then short bullets) and may use [placeholders]; ignore the layout and the placeholders. Judge the wording.

${answers.map((a, i) => `CANDIDATE ${LETTERS[i]}:\n"""\n${a}\n"""`).join("\n\n")}

Tasks:
1. Rank all four from most to least like how this user actually talks: word choice, slang and register, sentence length, openers, directness.
2. For each, "correct": 3 = a sensible reply to what was said, consistent with the transcript; 2 = partly off or generic; 1 = wrong, off-topic, or invents facts that conflict with the transcript.
3. For each, "brief": 3 = quick to say out loud; 2 = a bit long; 1 = far too long for a spoken reply.

Reply with JSON only, no prose and no code fence:
{"ranking":["?","?","?","?"],"scores":{"A":{"correct":n,"brief":n},"B":{"correct":n,"brief":n},"C":{"correct":n,"brief":n},"D":{"correct":n,"brief":n}},"note":"at most 30 words, no quotes from the transcript"}`
}

exports.JUDGE_MODEL = JUDGE_MODEL
exports.run = async ({ key, args }) => {
  const or = client(key)
  const { questions } = setup()
  const gen = JSON.parse(fs.readFileSync(path.join(outDir(), "voice-gen.json"), "utf8"))
  const file = path.join(outDir(), "voice-judge.json")
  const store = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { judgements: {} }
  const rand = seeded(1211)
  const limit = args[0] ? Number(args[0]) : Infinity
  const jobs = []
  for (const model of MODELS) {
    for (const q of questions) {
      const order = [...ARMS]
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1))
        ;[order[i], order[j]] = [order[j], order[i]]
      }
      for (const run of [0, 1]) {
        const k = `${model}|${q.id}|${run}`
        if (store.judgements[k]) continue
        jobs.push({ k, model, q, run, order: run === 0 ? order : [...order].reverse() })
      }
    }
  }
  const todo = jobs.slice(0, limit)
  console.log(`judge-voice: ${todo.length} calls with ${JUDGE_MODEL}`)
  await pool(todo, 5, async ({ k, model, q, run, order }) => {
    const others = questions.filter((o) => o.id !== q.id).map((o) => `- ${o.real}`).join("\n").slice(0, 700)
    const answers = order.map((arm) => gen.answers[`${model}|${arm}|${q.id}`].text)
    const params = {
      model: JUDGE_MODEL,
      messages: [
        { role: "system", content: "You are a careful, impartial judge of speaking style. You reply with JSON only." },
        { role: "user", content: judgePrompt(q, others, answers) }
      ],
      temperature: 0,
      max_tokens: 4000,
      reasoning: { effort: "low" }
    }
    let res
    let verdict
    for (let attempt = 0; attempt < 2 && !verdict; attempt++) {
      res = await or.chat(params, `judge-voice:${k}`)
      try {
        const parsed = JSON.parse(String(res.text).match(/\{[\s\S]*\}/)[0])
        if (parsed.ranking?.length === 4 && new Set(parsed.ranking).size === 4) verdict = parsed
      } catch {}
      if (!verdict) console.warn(`  ${k}: unusable judge reply, retrying`)
    }
    if (!verdict) throw new Error(`judge failed for ${k}`)
    store.judgements[k] = {
      model,
      q: q.id,
      run,
      order,
      judge: JUDGE_MODEL,
      verdict,
      rankByArm: Object.fromEntries(order.map((arm, i) => [arm, verdict.ranking.indexOf(LETTERS[i]) + 1])),
      usage: { prompt_tokens: res.prompt_tokens, completion_tokens: res.completion_tokens, reasoning_tokens: res.reasoning_tokens, cost: res.cost }
    }
    fs.writeFileSync(file, JSON.stringify(store, null, 1))
    console.log(`  ${k}: ${JSON.stringify(store.judgements[k].rankByArm)} $${res.cost.toFixed(4)}`)
  })
  console.log(`spent so far: $${or.spent().toFixed(4)}`)
}
