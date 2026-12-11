// Stage "voicemeta": no model call. Writes the training lines and the real held-out replies to the
// PRIVATE scratch folder so aggregate.mjs can compute leak overlap and real-reply stats locally.
const fs = require("node:fs")
const path = require("node:path")
const { outDir } = require("./openrouter.cjs")
const { setup } = require("./stage-voice.cjs")

exports.run = async () => {
  const { samples, questions } = setup()
  fs.writeFileSync(path.join(outDir(), "voice-private.json"), JSON.stringify({ samples, real: questions.map((q) => ({ id: q.id, real: q.real })) }))
  console.log(`voice-private.json: ${samples.length} samples, ${questions.length} replies`)
}
