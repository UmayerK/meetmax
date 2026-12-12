// Stage "models": the key's spend so far and the OpenRouter catalogue (ids, prices, context), saved
// to the scratch output folder for choosing the NEW notes model and the judges.
const fs = require("node:fs")
const path = require("node:path")
const { client, outDir } = require("./openrouter.cjs")

exports.run = async ({ key }) => {
  const or = client(key)
  const info = await or.get("/key")
  const d = info.data ?? {}
  console.log(`key: usage $${d.usage} limit ${d.limit} limit_remaining ${d.limit_remaining} free_tier ${d.is_free_tier}`)
  const models = (await or.get("/models")).data
  const slim = models.map((m) => ({
    id: m.id,
    created: m.created,
    ctx: m.context_length,
    in: Number(m.pricing?.prompt) * 1e6,
    out: Number(m.pricing?.completion) * 1e6
  }))
  fs.writeFileSync(path.join(outDir(), "models.json"), JSON.stringify(slim, null, 1))
  fs.writeFileSync(path.join(outDir(), "key-before.json"), JSON.stringify({ at: new Date().toISOString(), usage: d.usage, limit: d.limit, limit_remaining: d.limit_remaining }))
  console.log(`${slim.length} models saved`)
}
