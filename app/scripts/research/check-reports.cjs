// Offline check, no model call: (1) the prompt now in reports.ts is byte-identical to the V2
// prompt that was judged; (2) re-parses every stored reply with the old and the new parseReport
// and counts parser debris (header text or prose fragments landing in a list section).
//   ELECTRON_RUN_AS_NODE=1 electron.exe scripts/research/check-reports.cjs <oldLib.cjs> <newLib.cjs> <scratchOut>
const fs = require("node:fs")
const path = require("node:path")

const [oldLibPath, newLibPath, out] = process.argv.slice(2)
// Run as plain Node: the bundles import electron at the top (session.ts) without using it here.
const Module = require("node:module")
const load = Module._load
Module._load = function (request, ...rest) {
  return request === "electron" ? {} : load.call(this, request, ...rest)
}
process.env.MM_RESEARCH_LIB = newLibPath
const oldLib = require(path.resolve(oldLibPath))
const newLib = require(path.resolve(newLibPath))
const { buildReportPromptV2 } = require("./notes-prompts.cjs")
const { notesItems } = require("./data.cjs")

let same = 0
const { items } = notesItems()
for (const item of items) if (newLib.buildReportPrompt(item.meeting) === buildReportPromptV2(item.meeting)) same++
console.log(`prompt identical to judged V2: ${same}/${items.length}`)

const gen = JSON.parse(fs.readFileSync(path.join(out, "notes-gen.json"), "utf8"))
const LISTS = ["keyPoints", "decisions", "actionItems", "nextSteps", "followUpQuestions", "topics"]
const debris = (s) => LISTS.flatMap((f) => s[f].filter((x) => /^[A-Z][A-Z \-\u2010-\u2015]{2,}:?\**$|:\*\*$|^were |^\*+$/.test(x)).map((x) => `${f}`))
const result = { old: 0, new: 0, replies: 0, changedFields: 0 }
for (const o of Object.values(gen.outputs)) {
  const a = oldLib.parseReport(o.raw, "en")
  const b = newLib.parseReport(o.raw, "en")
  result.replies++
  result.old += debris(a).length
  result.new += debris(b).length
  for (const f of ["title", "overview", ...LISTS]) if (JSON.stringify(a[f]) !== JSON.stringify(b[f])) result.changedFields++
}
console.log(JSON.stringify(result))
