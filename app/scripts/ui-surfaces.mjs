// Exercises every surface of the app that can be clicked, typed into or opened as a dialog, in the real
// Electron build: the toolbar, both panel tabs, the connect-a-provider dialog, the remove-key and
// discard-meeting confirmations, the settings rows, a live (fake-microphone) session, and the setup window.
//
// Run it on the machine that builds the app:
//   npm run build
//   xvfb-run -a node scripts/ui-surfaces.mjs
// Linux needs a keyring for Electron's safeStorage; CI-style runs use
//   dbus-run-session -- bash -c 'printf "\n" | gnome-keyring-daemon --unlock --components=secrets; xvfb-run -a node scripts/ui-surfaces.mjs'
import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import WebSocket from "ws"

const APP = path.resolve(import.meta.dirname, "..")
const OUT = path.join(os.tmpdir(), "meetmax-ui")
const PROFILE = path.join(OUT, "profile")
const SHOTS = path.join(OUT, "shots")
const CDP_PORT = 9161
const API_PORT = 8124
const KEY = "sk-ui-test-0000000000000000"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`)
}

// ---- a stand-in OpenAI-compatible endpoint ----------------------------------
const seen = []
const server = http.createServer((req, res) => {
  let body = ""
  req.on("data", (d) => (body += d))
  req.on("end", () => {
    const json = body ? JSON.parse(body) : {}
    seen.push({ url: req.url, auth: req.headers.authorization, model: json.model })
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "invalid api key" } }))
      return
    }
    if (req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ object: "list", data: [{ id: "ui-model-a" }, { id: "ui-model-b" }] }))
      return
    }
    if (json.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      for (const piece of "The answer is forty-two.".match(/.{1,7}/g)) {
        res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: piece } }] })}\n\n`)
      }
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ id: "x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "The answer is forty-two." } }] }))
  })
})
await new Promise((r) => server.listen(API_PORT, "127.0.0.1", r))

// ---- the app ---------------------------------------------------------------
fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(path.join(PROFILE, "config"), { recursive: true })
fs.mkdirSync(SHOTS, { recursive: true })
const logPath = path.join(OUT, "app.log")
const log = fs.openSync(logPath, "w")
const child = spawn(
  process.execPath,
  [
    path.join(APP, "node_modules/electron/cli.js"),
    APP,
    "--no-sandbox",
    "--inspect=9233",
    "--password-store=gnome-libsecret",
    // A microphone without hardware, so the session surfaces can be driven on a build machine.
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--remote-debugging-port=${CDP_PORT}`
  ],
  { env: { ...process.env, XDG_CONFIG_HOME: path.join(PROFILE, "config"), LANG: "en_US.UTF-8" }, stdio: ["ignore", log, log] }
)

async function targets() {
  try {
    return await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
  } catch {
    return []
  }
}
async function findTarget(pred, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const found = (await targets()).find(pred)
    if (found?.webSocketDebuggerUrl) return found
    await sleep(250)
  }
  return null
}
function connect(url) {
  const ws = new WebSocket(url)
  let id = 0
  const pending = new Map()
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString())
    const p = pending.get(msg.id)
    if (p) {
      pending.delete(msg.id)
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
    }
  })
  const ready = new Promise((resolve, reject) => {
    ws.on("open", resolve)
    ws.on("error", reject)
  })
  const send = async (method, params = {}) => {
    await ready
    const myId = ++id
    return new Promise((resolve, reject) => {
      pending.set(myId, { resolve, reject })
      ws.send(JSON.stringify({ id: myId, method, params }))
    })
  }
  return { send, close: () => ws.close() }
}
async function evaluate(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text ?? "evaluate failed")
  return res.result?.value
}
async function shot(cdp, name) {
  try {
    const result = await Promise.race([
      cdp.send("Page.captureScreenshot", { format: "png" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 4000))
    ])
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(result.data, "base64"))
  } catch (err) {
    // A hidden window has no frame to capture; that is not a failed check.
    console.log(`SKIP  screenshot ${name} — ${err.message}`)
  }
}
const clickText = (cdp, text) =>
  evaluate(
    cdp,
    `(() => { const b = [...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text)}); if (!b) return false; b.click(); return true })()`
  )
const clickAria = (cdp, label) =>
  evaluate(cdp, `(() => { const b = document.querySelector('button[aria-label=${JSON.stringify(label)}]'); if (!b) return false; b.click(); return true })()`)
async function typeInto(cdp, selector, text) {
  const ok = await evaluate(cdp, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.select?.(); return true })()`)
  if (!ok) return false
  await cdp.send("Input.insertText", { text })
  return true
}
/** A real Esc key press, delivered by the browser the way a keyboard delivers it. */
async function pressEscape(cdp) {
  const event = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event })
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...event })
}
const setSelect = (cdp, ariaLabel, value) =>
  evaluate(
    cdp,
    `(() => { const s = document.querySelector('select[aria-label=${JSON.stringify(ariaLabel)}]'); if (!s) return false; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true })()`
  )
async function waitFor(cdp, expression, timeoutMs = 6000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await evaluate(cdp, expression)) return true
    await sleep(200)
  }
  return false
}
const bodyText = (cdp) => evaluate(cdp, "document.body.innerText")

let mainCdp = null
async function mainEval(expression) {
  if (!mainCdp) {
    let target = null
    for (let i = 0; i < 60 && !target; i++) {
      try {
        target = (await (await fetch("http://127.0.0.1:9233/json/list")).json()).find((t) => t.webSocketDebuggerUrl)
      } catch {}
      if (!target) await sleep(250)
    }
    if (!target) throw new Error("the app's main process is not debuggable")
    mainCdp = connect(target.webSocketDebuggerUrl)
  }
  const res = await mainCdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
  return res.result?.value
}
const UPSELL = /\bLite\b|Upgrade|Subscribe|free plan|Sign up|Sign in|pricing/i

async function main() {
  // The setup window is the first thing a new install shows; finish it the way the wizard expects.
  const welcome = await findTarget((t) => t.type === "page" && /welcome/i.test(t.url || ""))
  if (!welcome) throw new Error("welcome window never appeared")
  const w = connect(welcome.webSocketDebuggerUrl)
  await w.send("Page.enable")
  await sleep(1500)
  check("setup window opens on step 1", await waitFor(w, `/step 1 of 4/i.test(document.body.innerText)`))
  check("setup window lists every step in its sidebar", await evaluate(w, `['Answers','Listening','Agents','Ready'].every(s => document.body.innerText.includes(s))`))
  for (let i = 0; i < 3; i++) {
    await evaluate(w, `document.querySelector('footer .btn-mac-primary')?.click()`)
    await sleep(500)
  }
  check("setup window reaches the last step", await waitFor(w, `/step 4 of 4/i.test(document.body.innerText)`), await evaluate(w, `document.body.innerText.match(/step \\d of \\d/i)?.[0] ?? ''`))
  check(
    "setup window ends with Finish",
    await waitFor(w, `/finish/i.test(document.body.innerText)`, 6000),
    await evaluate(w, `[...document.querySelectorAll('footer .btn-mac-primary')].map(b => b.textContent.trim()).join(' | ')`)
  )
  await clickText(w, "Finish")
  check("setup window closes after Finish", await waitFor(w, `window.api.invoke('windows:toggle', 'welcome').then(v => v === false)`, 8000))
  w.close()

  const mainTarget = await findTarget((t) => t.type === "page" && /\/main/i.test(t.url || ""), 15000)
  if (!mainTarget) throw new Error("toolbar window never appeared")
  const m = connect(mainTarget.webSocketDebuggerUrl)
  await m.send("Page.enable")
  await sleep(500)

  // ---- toolbar ------------------------------------------------------------
  const buttons = await evaluate(
    m,
    `[...document.querySelectorAll('.tb')].map(b => ({ label: b.getAttribute('aria-label') || b.textContent.trim(), title: b.title }))`
  )
  const names = buttons.map((b) => b.label)
  check("toolbar: Listen", names.some((n) => /listen/i.test(n)), names.join(" | "))
  check("toolbar: Answers", names.some((n) => /Answers and chat/.test(n)))
  check("toolbar: Analyze screen", names.some((n) => /Analyze screen/.test(n)))
  check("toolbar: Settings", names.some((n) => /^Settings$/.test(n)))
  check("toolbar: Hide all windows", names.some((n) => /Hide all windows/.test(n)))
  check("toolbar: Quit", names.some((n) => /Quit Meetmax/.test(n)))
  check(
    "toolbar: every button is named for screen readers",
    buttons.every((b) => b.label.length > 0 && b.title.length > 0),
    JSON.stringify(buttons.filter((b) => !b.label || !b.title))
  )
  check("toolbar: no plan or upgrade copy", !UPSELL.test(await evaluate(m, "document.body.innerText")))
  await shot(m, "01-toolbar")

  // ---- panel: answers, no provider ---------------------------------------
  check("Answers button opens the panel", (await clickAria(m, "Answers and chat")) === true)
  const panelTarget = await findTarget((t) => t.type === "page" && /\/chat/i.test(t.url || ""), 10000)
  if (!panelTarget) throw new Error("panel window never appeared")
  const p = connect(panelTarget.webSocketDebuggerUrl)
  await p.send("Page.enable")
  await sleep(900)
  const visible = await evaluate(p, `window.api.invoke('windows:state').then(s => s.chat)`)
  check("the panel is actually on screen", visible === true)
  if (!visible) await evaluate(p, `window.api.invoke('panel:show', 'answers')`)
  const noKey = await bodyText(p)
  check(
    "panel opens on the answers tab",
    (await evaluate(p, `document.querySelector('input[placeholder="Type a message"]') !== null`)),
    await evaluate(p, `document.querySelector('input')?.placeholder ?? 'no input'`)
  )
  check("panel without a provider asks to connect one", /Connect a provider to get answers/.test(noKey))
  check("panel without a provider offers Add a key", noKey.includes("Add a key"))
  check("panel without a provider has no plan copy", !UPSELL.test(noKey))
  check("empty conversation: Clear is disabled", await evaluate(p, `document.querySelector('button[title="Clear conversation"]')?.disabled === true`))
  await shot(p, "02-panel-no-key")

  // ---- connect-a-provider dialog -----------------------------------------
  // A real mouse press focuses the button before it clicks; do the same so the dialog can restore focus.
  check(
    "Add a key opens the provider dialog",
    (await evaluate(p, `(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Add a key'); if (!b) return false; b.focus(); b.click(); return true })()`)) === true
  )
  check("provider dialog is a labelled dialog", await waitFor(p, `Boolean(document.querySelector('[role=dialog][aria-labelledby=provider-form-title]'))`))
  check(
    "provider dialog puts the cursor in the first field",
    await waitFor(p, `document.activeElement?.getAttribute('aria-label') === 'API address'`),
    await evaluate(p, `document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName`)
  )
  await shot(p, "03-provider-dialog")
  await pressEscape(p)
  check("Esc closes the provider dialog", await waitFor(p, `!document.querySelector('[role=dialog]')`))
  const afterEsc = await evaluate(
    p,
    `window.api.invoke('windows:state').then(s => JSON.stringify({ chat: s.chat, text: document.body.innerText.length }))`
  )
  check("Esc does not close the panel as well", !afterEsc.includes('"chat":false'), afterEsc)
  check(
    "closing the dialog returns focus to Add a key",
    await waitFor(p, `document.activeElement?.textContent?.trim() === 'Add a key'`),
    await evaluate(p, `JSON.stringify({ tag: document.activeElement?.tagName, text: document.activeElement?.textContent?.trim().slice(0, 40), aria: document.activeElement?.getAttribute('aria-label') })`)
  )

  await clickText(p, "Add a key")
  await waitFor(p, `Boolean(document.querySelector('[role=dialog]'))`)
  const options = await evaluate(p, `[...document.querySelectorAll('select[aria-label="Provider"] option')].map(o => o.value)`)
  check("provider picker lists 12 presets plus Other", options.length === 13, String(options.length))
  check("choosing a preset fills its address", await evaluate(p, `(() => { const s = document.querySelector('select[aria-label="Provider"]'); s.value = 'OpenRouter'; s.dispatchEvent(new Event('change', { bubbles: true })); return true })()`) &&
    (await waitFor(p, `document.querySelector('input[aria-label="API address"]').value.includes('openrouter.ai')`)))
  check("typing an address switches the picker to Other", await typeInto(p, 'input[aria-label="API address"]', `http://127.0.0.1:${API_PORT}/v1`) &&
    (await waitFor(p, `document.querySelector('select[aria-label="Provider"]').value === 'custom'`)))
  await typeInto(p, 'input[aria-label="API address"]', "api.example.com/v1")
  await typeInto(p, 'input[aria-label="Model"]', "ui-model-a")
  await sleep(250)
  await clickText(p, "Connect")
  check(
    "an address without http:// is refused with an explanation",
    await waitFor(p, `/http/i.test(document.querySelector('[role=dialog]')?.innerText ?? '')`),
    await evaluate(p, `JSON.stringify({ dialog: Boolean(document.querySelector('[role=dialog]')), text: (document.querySelector('[role=dialog]')?.innerText ?? '').slice(-260) })`)
  )
  check("the dialog stays open on a validation error", await evaluate(p, `Boolean(document.querySelector('[role=dialog]'))`))

  await typeInto(p, 'input[aria-label="API address"]', `http://127.0.0.1:${API_PORT}/v1`)
  await typeInto(p, 'input[aria-label="API key"]', KEY)
  await sleep(250)
  check("Load models is offered", (await clickText(p, "Load models")) === true)
  check(
    "Load models fills the model list from the endpoint",
    await waitFor(p, `[...document.querySelectorAll('#own-key-models option')].map(o => o.value).includes('ui-model-a')`),
    await evaluate(p, `[...document.querySelectorAll('#own-key-models option')].map(o => o.value).join(',')`)
  )
  await typeInto(p, 'input[aria-label="Model"]', "ui-model-a")
  await sleep(200)
  check("Connect saves and closes the dialog", (await clickText(p, "Connect")) === true && (await waitFor(p, `!document.querySelector('[role=dialog]')`)))
  check(
    "the bar names the connected model and host",
    await waitFor(p, `document.body.innerText.includes('ui-model-a') && document.body.innerText.includes('127.0.0.1')`),
    (await bodyText(p)).split("\n").slice(-3).join(" | ")
  )
  check("connected: still no plan copy", !UPSELL.test(await bodyText(p)))
  await shot(p, "04-connected")

  // ---- remove-key confirmation -------------------------------------------
  check("Remove asks first", (await clickText(p, "Remove")) === true && (await waitFor(p, `Boolean(document.querySelector('[role=alertdialog]'))`)))
  check("the confirmation names the provider", await evaluate(p, `/Remove the key for 127\\.0\\.0\\.1/.test(document.querySelector('[role=alertdialog]').innerText)`))
  check(
    "focus starts on Keep, not on the destructive button",
    await evaluate(p, `document.activeElement?.textContent?.trim() === 'Keep'`)
  )
  await pressEscape(p)
  check("Esc keeps the key", (await waitFor(p, `!document.querySelector('[role=alertdialog]')`)) && (await evaluate(p, `document.body.innerText.includes('ui-model-a')`)))
  await clickText(p, "Remove")
  await waitFor(p, `Boolean(document.querySelector('[role=alertdialog]'))`)
  await clickText(p, "Keep")
  check("Keep keeps the key", (await waitFor(p, `!document.querySelector('[role=alertdialog]')`)) && (await evaluate(p, `document.body.innerText.includes('ui-model-a')`)))
  await clickText(p, "Remove")
  await waitFor(p, `Boolean(document.querySelector('[role=alertdialog]'))`)
  await clickText(p, "Remove")
  check(
    "the second Remove clears the key and the bar goes back to Add a key",
    await waitFor(p, `document.body.innerText.includes('Connect a provider to get answers')`),
    (await bodyText(p)).split("\n").slice(-2).join(" | ")
  )

  // ---- settings -----------------------------------------------------------
  check("toolbar Settings opens the settings tab", (await clickAria(m, "Settings")) === true)
  check("settings shows every group", await waitFor(p, `['Provider','Auto-answer','Answer length','Answer language','Suggested questions','Meeting language'].every(s => document.body.innerText.includes(s))`))
  const labelled = await evaluate(
    p,
    `[...document.querySelectorAll('select')].map(s => ({ label: s.getAttribute('aria-label'), options: s.options.length }))`
  )
  check(
    "every picker in the panel is labelled for screen readers",
    labelled.length >= 4 && labelled.every((s) => s.label && s.options > 0),
    JSON.stringify(labelled.filter((s) => !s.label))
  )
  check("answer length changes and persists", (await setSelect(p, "Answer length", "short")) && (await waitFor(p, `window.api.invoke('settings:get').then(s => s.answerLength === 'short')`)))
  const before = await evaluate(p, `window.api.invoke('settings:get').then(s => s.suggestions)`)
  const toggled = await evaluate(
    p,
    `(() => {
      const b = [...document.querySelectorAll('button[role=switch][aria-label="Suggested questions"]')]
        .find(x => (x.closest('section')?.innerText ?? '').includes('Answer length'))
      if (!b) return false
      b.click()
      return true
    })()`
  )
  check(
    "a toggle changes and persists",
    toggled && (await waitFor(p, `window.api.invoke('settings:get').then(s => s.suggestions === ${!before})`)),
    `before=${before} clicked=${toggled} after=${await evaluate(p, `window.api.invoke('settings:get').then(s => String(s.suggestions))`)}`
  )
  await setSelect(p, "Answer length", "auto")
  await evaluate(
    p,
    `(() => {
      const b = [...document.querySelectorAll('button[role=switch][aria-label="Suggested questions"]')]
        .find(x => (x.closest('section')?.innerText ?? '').includes('Answer length'))
      b?.click()
      return true
    })()`
  )
  await shot(p, "05-settings")

  // ---- transcript tab (idle) --------------------------------------------
  check("panel tabs switch to the transcript", await evaluate(p, `window.api.invoke('panel:set-tab', 'transcript').then(() => true)`) === true)
  check("idle transcript offers Start listening", await waitFor(p, `document.body.innerText.includes('Start listening')`))
  await shot(p, "06-transcript-idle")

  // ---- requests tab -------------------------------------------------------
  check("panel tabs switch to the requests list", await evaluate(p, `window.api.invoke('panel:set-tab', 'requests').then(() => true)`) === true)
  check("empty requests tab explains itself", await waitFor(p, `document.body.innerText.includes('Nothing here yet') || document.body.innerText.includes('Open')`))
  await shot(p, "06b-requests")

  // ---- the audio pipeline the capture path actually uses -------------------
  // Same URL, same page and same policy as src/lib/audio.ts, so this proves the module loads in
  // the packaged app and is not silently replaced by the slower fallback.
  {
    const res = await evaluate(
      p,
      `(async () => {
        const ctx = new AudioContext({ sampleRate: 16000, latencyHint: "interactive" })
        try {
          await ctx.audioWorklet.addModule(new URL("pcm-worklet.js", document.baseURI).href)
          const node = new AudioWorkletNode(ctx, "meetmax-pcm", { numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 1, channelCountMode: "explicit" })
          const got = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve("no audio"), 2500)
            node.port.onmessage = (e) => { clearTimeout(timer); resolve(e.data instanceof ArrayBuffer ? "audio " + e.data.byteLength : "not audio") }
            const osc = ctx.createOscillator()
            osc.connect(node, 0, 0)
            node.connect(ctx.destination)
            osc.start()
          })
          node.port.onmessage = null
          return "ok " + ctx.sampleRate + " " + got
        } catch (err) {
          return "fail " + err.message
        } finally {
          await ctx.close()
        }
      })()`
    )
    check("audio: the worklet module loads and posts 16 kHz PCM", /^ok 16000 audio \d+/.test(String(res)), String(res).slice(0, 160))
  }

  // ---- the discard confirmation, driven by a recording state --------------
  // Audio capture needs a native library this build machine does not have (session:start fails with
  // "Failed to load shared library"), so the main process presents the state the toolbar would get from it.
  const injected = await mainEval(`(() => {
    const { BrowserWindow } = process.mainModule.require("electron")
    const wins = BrowserWindow.getAllWindows()
    for (const w of wins) w.webContents.send("session:state", { status: "recording", startedAt: Date.now(), notice: null, connected: true, audioSource: "mic", audioDeviceId: "" })
    return wins.length
  })()`)
  check("a recording session reaches both windows", injected >= 2, `windows=${injected}`)
  check("the toolbar shows the recording controls", await waitFor(m, `Boolean(document.querySelector('button[aria-label="Discard session"]'))`))
  await shot(m, "07-recording")

  check("Discard asks first", (await clickAria(m, "Discard session")) === true && (await waitFor(m, `Boolean(document.querySelector('[role=alertdialog]'))`)))
  check(
    "the discard dialog fits inside the window",
    await waitFor(
      m,
      `(() => { const d = document.querySelector('[role=alertdialog]'); if (!d) return false; const r = d.getBoundingClientRect(); return r.bottom <= window.innerHeight + 1 && r.left >= 0 && r.right <= window.innerWidth + 1 })()`,
      4000
    )
  )
  check("the discard dialog explains what is lost", await evaluate(m, `/transcript is thrown away/i.test(document.querySelector('[role=alertdialog]').innerText)`))
  check("focus starts on Keep meeting", await evaluate(m, `document.activeElement?.textContent?.trim() === 'Keep meeting'`))
  await shot(m, "08-discard-dialog")
  await pressEscape(m)
  check("Esc returns to the meeting", (await waitFor(m, `!document.querySelector('[role=alertdialog]')`)) && (await evaluate(m, `Boolean(document.querySelector('button[aria-label="Discard session"]'))`)))
  await clickAria(m, "Discard session")
  await waitFor(m, `Boolean(document.querySelector('[role=alertdialog]'))`)
  await clickText(m, "Keep meeting")
  check("Keep meeting keeps it", (await waitFor(m, `!document.querySelector('[role=alertdialog]')`)) && (await evaluate(m, `Boolean(document.querySelector('button[aria-label="Discard session"]'))`)))
  await clickAria(m, "Discard session")
  await waitFor(m, `Boolean(document.querySelector('[role=alertdialog]'))`)
  await clickText(m, "Discard")
  check("Discard ends the session", await waitFor(m, `Boolean(document.querySelector('button[title^="Start listening"]'))`, 10000), (await evaluate(m, "document.body.innerText")).slice(0, 120))
  console.log("SKIP  Pause and Resume — this machine has no audio-capture library, so a session cannot really start; the session state machine is covered by tests/session.test.ts")

  // ---- hide everything, then bring it back ------------------------------
  check("Hide all windows hides the panel", (await clickAria(m, "Hide all windows")) === true &&
    (await waitFor(m, `window.api.invoke('windows:state').then(s => !s.chat)`)))
  await evaluate(m, `window.api.invoke('windows:toggle-all')`)
  check("the shortcut brings it back", await waitFor(m, `window.api.invoke('windows:state').then(s => s.chat)`))

  // ---- nothing sells anything, anywhere ---------------------------------
  const mainText = await bodyText(m)
  const panelText = await bodyText(p)
  check("final: no plan, upgrade or account copy in the toolbar", !UPSELL.test(mainText))
  check("final: no plan, upgrade or account copy in the panel", !UPSELL.test(panelText))
  await shot(p, "08-final-panel")
  try { p.close() } catch {}
  try { m.close() } catch {}
  try { mainCdp?.close() } catch {}
}

try {
  await main()
} catch (err) {
  check("harness finished", false, err.message)
} finally {
  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} checks passed`)
  console.log(`shots: ${SHOTS}`)
  console.log(`app log: ${logPath}`)
  if (seen.length) console.log(`endpoint requests: ${seen.map((s) => s.url).join(", ")}`)
  child.kill("SIGTERM")
  server.close()
  await sleep(600)
  process.exit(passed === results.length ? 0 : 1)
}
