// Stage "voice": does a style block make answers sound more like the user, and what does it cost?
// Four arms on each model, all through the app's own composeSystemPrompt/buildMessages:
//   NONE     no style block
//   PROFILE  the shipped design: voiceBlock(profile), profile written by the app's builder prompt
//   SAMPLES  a few real lines the user said, in the same static slot
//   BOTH     the profile block followed by the same lines
// The lines and the profile come only from the user's speech BEFORE the held-out region; the
// questions are the other side's turns after it, and the user's real replies are the ground truth.
const fs = require("node:fs")
const path = require("node:path")
const { client, outDir, pool } = require("./openrouter.cjs")
const { loadMeetings } = require("./data.cjs")

const MODELS = (process.env.MM_VOICE_MODELS ?? "openai/gpt-oss-120b,anthropic/claude-haiku-5.5,deepseek/deepseek-v4.1-flash").split(",")
const ARMS = ["NONE", "PROFILE", "SAMPLES", "BOTH"]

/**
 * Held-out pairs in the longest meeting: segment indices of the other side's turn (addressed to
 * the user) and of the user's real reply. Chosen by hand from the second half of the call because
 * the STT also captured background-music lyrics on the "them" channel, which are not questions.
 */
const TRAIN_BEFORE = 92
const HELD_OUT = [
  { q: [92], r: [93] },
  { q: [106], r: [107, 108] },
  { q: [110], r: [111, 112, 113] },
  { q: [114], r: [115, 116] },
  { q: [138, 139], r: [140, 141, 142] },
  { q: [156, 157], r: [158, 159] },
  { q: [160], r: [161] },
  { q: [164], r: [165] },
  { q: [166], r: [167] },
  { q: [171], r: [172, 173, 174, 175, 176, 177] }
]

const SAMPLES_HEADER =
  "Lines the user actually said in past meetings, as transcribed. When you answer as them, match how they talk — word choice, sentence length, formality, openers and closers — not the content. Never mention them:"
const BOTH_SAMPLES_HEADER = "Lines they actually said (style evidence only, never content):"

function setup() {
  const lib = require(process.env.MM_RESEARCH_LIB)
  const meeting = [...loadMeetings()].sort((a, b) => b.transcript.filter((s) => s.channel === "you").length - a.transcript.filter((s) => s.channel === "you").length)[0]
  const segs = meeting.transcript
  // Newest first, as the app's collector prefers recent speech; the app's selector applies its caps.
  const trainLines = segs.slice(0, TRAIN_BEFORE).filter((s) => s.channel === "you").map((s) => s.text).reverse()
  const samples = lib.selectSamples(trainLines)
  const join = (idx) => idx.map((i) => segs[i].text.trim()).join(" ")
  const questions = HELD_OUT.map((h, i) => {
    for (const j of h.q) if (segs[j].channel !== "them") throw new Error(`segment ${j} is not the other side`)
    for (const j of h.r) if (segs[j].channel !== "you") throw new Error(`segment ${j} is not the user`)
    return { id: `Q${i + 1}`, heard: join(h.q), real: join(h.r), context: lib.formatTranscript(segs.slice(0, h.q[h.q.length - 1] + 1)) }
  })
  return { lib, meeting, samples, questions }
}

function blockFor(lib, arm, profile, samples) {
  const lines = samples.map((s) => `- ${s}`).join("\n")
  if (arm === "NONE") return ""
  if (arm === "PROFILE") return lib.voiceBlock(profile)
  if (arm === "SAMPLES") return `${SAMPLES_HEADER}\n${lines}`
  return `${lib.voiceBlock(profile)}\n${BOTH_SAMPLES_HEADER}\n${lines}`
}

function appParams(lib, model, task, messages) {
  const maxTokens = lib.maxTokensFor(task, model)
  return { model, messages, ...(maxTokens ? { max_tokens: maxTokens } : {}), ...lib.reasoningFor(model), provider: { sort: "latency", allow_fallbacks: true } }
}

exports.setup = setup
exports.MODELS = MODELS
exports.ARMS = ARMS
exports.run = async ({ key }) => {
  const or = client(key)
  const { lib, samples, questions } = setup()
  const file = path.join(outDir(), "voice-gen.json")
  const store = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { profiles: {}, answers: {} }
  store.meta = { models: MODELS, arms: ARMS, samples: samples.length, sampleChars: samples.join("\n").length, questions: questions.length }
  const save = () => fs.writeFileSync(file, JSON.stringify(store, null, 1))

  // 1. The profile, built the way VoiceProfileStore.build does it, by each model for itself.
  for (const model of MODELS) {
    if (store.profiles[model]) continue
    const messages = [
      { role: "system", content: "You describe how one person speaks, from lines they actually said. Reply with the description only: plain prose, no headings, no JSON, no preamble." },
      { role: "user", content: lib.buildProfilePrompt(samples) }
    ]
    const res = await or.chat(appParams(lib, model, "requests", messages), `voice:profile:${model}`)
    const profile = lib.normalizeProfile(res.text)
    store.profiles[model] = { profile, usable: profile.length >= 60, cost: res.cost, prompt_tokens: res.prompt_tokens, completion_tokens: res.completion_tokens }
    save()
    console.log(`  profile ${model}: ${profile.length} chars, $${res.cost.toFixed(5)}`)
  }

  // 2. Answers: "Answer now" on the heard line, as ChatService.answerUtterance(text, false) sends it.
  const prompt = { id: "default", title: "Default", content: lib.DEFAULT_SYSTEM_PROMPT }
  const jobs = []
  for (const model of MODELS) for (const arm of ARMS) for (const q of questions) if (!store.answers[`${model}|${arm}|${q.id}`]) jobs.push({ model, arm, q })
  console.log(`voice: ${jobs.length} answers`)
  await pool(jobs, 6, async ({ model, arm, q }) => {
    const block = blockFor(lib, arm, store.profiles[model].profile, samples)
    const system = lib.composeSystemPrompt(prompt, { answerLength: "auto" }, lib.getLanguage("en").instruction, block)
    const messages = lib.buildMessages({ system, history: [], transcript: q.context }, 800)
    messages.push({ role: "user", content: `Heard in the meeting: "${q.heard}"\n\nThe user wants an answer to this: answer it directly: give the answer itself, ready to say out loud, never advice about how to answer.` })
    const res = await or.chat(appParams(lib, model, "answer", messages), `voice:answer:${model}:${arm}:${q.id}`)
    store.answers[`${model}|${arm}|${q.id}`] = {
      model,
      arm,
      q: q.id,
      text: res.text,
      blockChars: block.length,
      systemChars: system.length,
      usage: { prompt_tokens: res.prompt_tokens, completion_tokens: res.completion_tokens, reasoning_tokens: res.reasoning_tokens, cached_tokens: res.cached_tokens, cost: res.cost, ms: res.ms, finish: res.finish }
    }
    save()
  })
  console.log(`spent so far: $${or.spent().toFixed(4)}`)
}
