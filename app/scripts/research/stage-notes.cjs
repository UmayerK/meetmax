// Stage "notes": generates end-of-meeting notes for every test transcript, per arm, with the same
// request shape the app sends (system line, user prompt, max_tokens/reasoning from the app's own
// helpers, OpenRouter latency routing). Writes private outputs to the scratch folder only.
//   args: [arm,...]  default all arms
const fs = require("node:fs")
const path = require("node:path")
const { client, outDir, pool } = require("./openrouter.cjs")
const { notesItems } = require("./data.cjs")
const { buildReportPromptV2 } = require("./notes-prompts.cjs")

const OLD_MODEL = "openai/gpt-oss-120b"
const NEW_MODEL = process.env.MM_NOTES_NEW_MODEL ?? "anthropic/claude-sonnet-5.5"

const ARMS = {
  OLD: { model: OLD_MODEL, prompt: "v1" },
  NEW: { model: NEW_MODEL, prompt: "v2" },
  // Ablations: which half of NEW does the work.
  PROMPT_ONLY: { model: OLD_MODEL, prompt: "v2" },
  MODEL_ONLY: { model: NEW_MODEL, prompt: "v1" }
}

exports.ARMS = ARMS
exports.run = async ({ key, args }) => {
  const lib = require(process.env.MM_RESEARCH_LIB)
  const or = client(key)
  const { items, split, notes, distinctMeetings } = notesItems()
  const arms = args.length ? args : Object.keys(ARMS)
  const file = path.join(outDir(), "notes-gen.json")
  const done = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { outputs: {} }
  done.meta = { split, notes, distinctMeetings, items: items.map((i) => ({ id: i.id, primary: i.primary, stats: i.stats })), arms: ARMS }

  const jobs = []
  for (const arm of arms) for (const item of items) if (!done.outputs[`${arm}|${item.id}`]) jobs.push({ arm, item })
  console.log(`notes: ${jobs.length} generations (${distinctMeetings} distinct meetings, ${items.length} items)`)

  await pool(jobs, 4, async ({ arm, item }) => {
    const { model, prompt } = ARMS[arm]
    const userPrompt = prompt === "v1" ? lib.buildReportPrompt(item.meeting) : buildReportPromptV2(item.meeting)
    const messages = [
      { role: "system", content: `You are an expert meeting analyst. ${lib.getLanguage("en").instruction}` },
      { role: "user", content: userPrompt }
    ]
    const maxTokens = lib.maxTokensFor("report", model)
    const params = {
      model,
      messages,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      ...lib.reasoningFor(model),
      provider: { sort: "latency", allow_fallbacks: true }
    }
    const res = await or.chat(params, `notes:${arm}:${item.id}`)
    const summary = lib.parseReport(res.text, "en")
    done.outputs[`${arm}|${item.id}`] = {
      arm,
      item: item.id,
      model,
      prompt,
      raw: res.text,
      summary,
      usage: { prompt_tokens: res.prompt_tokens, completion_tokens: res.completion_tokens, reasoning_tokens: res.reasoning_tokens, cost: res.cost, finish: res.finish, ms: res.ms, provider: res.provider }
    }
    fs.writeFileSync(file, JSON.stringify(done, null, 1))
    console.log(`  ${arm} ${item.id}: ${res.completion_tokens} out (${res.reasoning_tokens} reasoning), finish=${res.finish}, $${res.cost.toFixed(5)}`)
  })
  console.log(`spent so far: $${or.spent().toFixed(4)}`)
}
