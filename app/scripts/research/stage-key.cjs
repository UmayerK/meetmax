// Stage "key": the key's cumulative usage now (a free GET), to cross-check the ledger total.
const fs = require("node:fs")
const path = require("node:path")
const { client, outDir } = require("./openrouter.cjs")

exports.run = async ({ key }) => {
  const d = (await client(key).get("/key")).data ?? {}
  fs.writeFileSync(path.join(outDir(), "key-after.json"), JSON.stringify({ at: new Date().toISOString(), usage: d.usage, limit_remaining: d.limit_remaining }))
  console.log(`key usage now $${d.usage}`)
}
