// Builds the Windows installer without wine: electron-builder packages app/release/win-unpacked, then makensis
// compiles build/installer.nsi around that folder. electron-builder's own NSIS target runs the installer once to
// bake the uninstaller, which needs wine on macOS/Linux (and cannot work at all on an ARM host), so this script
// keeps the same payload and only swaps the compiler step.
//
//   npm run dist:win
//
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import path from "node:path"

const app = path.resolve(import.meta.dirname, "..")
const { version } = JSON.parse(readFileSync(path.join(app, "package.json"), "utf8"))
const unpacked = path.join(app, "release", "win-unpacked")
const outFile = path.join(app, "release", `Meetmax-Setup-${version}.exe`)

const run = (command, args, extra = {}) => {
  const result = spawnSync(command, args, { cwd: app, stdio: "inherit", ...extra })
  if (result.error?.code === "ENOENT") return false
  if (result.status !== 0) process.exit(result.status ?? 1)
  return true
}

console.log("packaging release/win-unpacked (electron-builder --dir)")
if (!run(process.execPath, [path.join(app, "node_modules", "electron-builder", "cli.js"), "--win", "--x64", "--dir"])) {
  console.error("electron-builder not found: run npm ci first")
  process.exit(1)
}
if (!existsSync(path.join(unpacked, "Meetmax.exe"))) {
  console.error(`electron-builder did not produce ${unpacked}/Meetmax.exe`)
  process.exit(1)
}

// Packaged builds load the on-device speech library from resources/transcribe (electron/services/localAsr.ts).
// electron-builder cannot copy it because vendor/ is gitignored, so it goes into the payload after packaging
// and before the installer is compiled.
const libSrc = path.join(app, "vendor", "transcribe", "win-x64")
if (!existsSync(libSrc) || readdirSync(libSrc).length === 0) {
  console.error(
    `vendor/transcribe/win-x64 is missing: this installer would ship without on-device transcription.\n` +
      `Run "npm run fetch:asr" first.`
  )
  process.exit(1)
}
const libDest = path.join(unpacked, "resources", "transcribe")
rmSync(libDest, { recursive: true, force: true })
cpSync(libSrc, libDest, { recursive: true, verbatimSymlinks: true })
console.log(`copied vendor/transcribe/win-x64 -> resources/transcribe`)

const candidates = [
  process.env.MAKENSIS,
  "makensis",
  "C:\\Program Files (x86)\\NSIS\\makensis.exe",
  "C:\\Program Files\\NSIS\\makensis.exe",
  "/usr/bin/makensis",
  "/opt/homebrew/bin/makensis",
  "/usr/local/bin/makensis"
].filter(Boolean)

const makensis = candidates.find((candidate) => {
  if (path.isAbsolute(candidate) || /^[A-Za-z]:\\/.test(candidate)) return existsSync(candidate)
  const probe = spawnSync(candidate, ["-VERSION"], { stdio: "ignore" })
  return !probe.error && probe.status === 0
})
if (!makensis) {
  console.error("makensis not found. Install NSIS (apt install nsis, brew install makensis, or nsis.sourceforge.io) and re-run.")
  process.exit(1)
}

console.log(`compiling ${path.relative(app, outFile)} with ${makensis}`)
const args = [
  "-V2",
  `-DSRC=${unpacked}`,
  `-DOUT=${outFile}`,
  `-DVERSION=${version}`,
  path.join(app, "build", "installer.nsi")
]
if (!run(makensis, args)) {
  console.error(`makensis could not be started: ${makensis}`)
  process.exit(1)
}

const mb = (statSync(outFile).size / 1024 / 1024).toFixed(1)
console.log(`\n${outFile}\n${mb} MB`)
