// Bundles lib.ts (the app's real prompt code) into one CommonJS file outside the repo.
// Usage: node scripts/research/build.mjs <outDir>
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "rolldown"

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = process.argv[2] ?? path.join(process.env.TMPDIR ?? here, "mm-research-build")

await build({
  input: path.join(here, "lib.ts"),
  platform: "node",
  external: ["electron"],
  output: { file: path.join(outDir, "lib.cjs"), format: "cjs" },
  logLevel: "warn"
})
console.log(`built ${path.join(outDir, "lib.cjs")}`)
