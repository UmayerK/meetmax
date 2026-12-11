// Electron main script: opens the user's sealed OpenRouter key with safeStorage and hands it, in
// memory only, to one research stage. Never prints, logs or writes the key.
//
//   electron.exe scripts/research/key-runner.cjs <stage.cjs> [args...]
//
// userData points at a scratch folder holding a COPY of Meetmax's "Local State" (the os_crypt key
// safeStorage needs), so the real profile folder is never written to and the running app's
// single-instance lock is never involved. No window is created.
const { app, safeStorage } = require("electron")
const fs = require("node:fs")
const path = require("node:path")

const scratchUserData = process.env.MM_RESEARCH_USERDATA
if (!scratchUserData || !fs.existsSync(path.join(scratchUserData, "Local State"))) {
  console.error("[key-runner] MM_RESEARCH_USERDATA must point at a folder holding a copy of Meetmax's Local State")
  process.exit(2)
}
app.setPath("userData", scratchUserData)
app.disableHardwareAcceleration()
app.on("window-all-closed", () => {})

/** Same decode as electron/services/secretBox.ts: "enc:" + base64 of safeStorage.encryptString. */
function openKey(stored) {
  if (!stored) throw new Error("no ownKey.key in settings.json")
  if (!stored.startsWith("enc:")) return stored
  if (!safeStorage.isEncryptionAvailable()) throw new Error("safeStorage.isEncryptionAvailable() is false")
  return safeStorage.decryptString(Buffer.from(stored.slice(4), "base64"))
}

app.whenReady().then(async () => {
  let code = 0
  try {
    const settingsFile = path.join(process.env.APPDATA, "Meetmax", "settings.json")
    const own = JSON.parse(fs.readFileSync(settingsFile, "utf8")).ownKey ?? {}
    const key = openKey(own.key)
    if (!/^sk-or-/.test(key)) console.warn("[key-runner] decrypted key does not look like an OpenRouter key (prefix check only)")
    const [stageFile, ...args] = process.argv.slice(2).filter((a) => !a.startsWith("--"))
    const stage = require(path.resolve(stageFile))
    await stage.run({ key, own: { baseUrl: own.baseUrl, model: own.model }, args })
  } catch (err) {
    // Messages only: an error object could carry request details.
    console.error(`[key-runner] FAILED: ${err && err.message ? err.message : String(err)}`)
    code = 1
  }
  app.exit(code)
})
