// Launches one research stage inside Electron (for safeStorage) without a window.
//   node scripts/research/run.mjs <stage> [args...]     stage = models | notes | judge-notes | voice | judge-voice
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const app = path.resolve(here, "../..")
const scratch = process.env.MM_RESEARCH_SCRATCH ?? path.join(process.env.LOCALAPPDATA, "hermes", "cache", "scratch")
const userData = path.join(scratch, "mm-research-ud")
const original = path.join(process.env.APPDATA, "Meetmax", "Local State")

// A copy, never the original: Chromium may rewrite Local State on exit.
fs.mkdirSync(userData, { recursive: true })
if (!fs.existsSync(path.join(userData, "Local State"))) fs.copyFileSync(original, path.join(userData, "Local State"))

const [stage, ...args] = process.argv.slice(2)
const stageFile = path.join(here, `stage-${stage}.cjs`)
if (!fs.existsSync(stageFile)) {
  console.error(`unknown stage ${stage}`)
  process.exit(2)
}
const electron = path.join(app, "node_modules", "electron", "dist", "electron.exe")
const child = spawn(electron, [path.join(here, "key-runner.cjs"), stageFile, ...args], {
  cwd: app,
  windowsHide: true,
  stdio: "inherit",
  env: {
    ...process.env,
    MM_RESEARCH_USERDATA: userData,
    MM_RESEARCH_OUT: process.env.MM_RESEARCH_OUT ?? path.join(scratch, "mm-research-out"),
    MM_RESEARCH_LIB: process.env.MM_RESEARCH_LIB ?? path.join(scratch, "mm-research-build", "lib.cjs"),
    ELECTRON_ENABLE_LOGGING: ""
  }
})
child.on("exit", (code) => process.exit(code ?? 1))
