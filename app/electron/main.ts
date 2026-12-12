import { app, BrowserWindow, desktopCapturer, protocol, safeStorage, session as electronSession, shell } from "electron"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { openOwnKeyForm, registerIpc } from "./ipc"
import { Logger, type LogLevel } from "./services/logger"
import { AgentsStore } from "./services/agents"
import { WarmSessions } from "./services/warm"
import { AgentBridge } from "./services/bridge"
import { captureScreen } from "./services/capture"
import { ChatService } from "./services/chat"
import { CloudSync } from "./services/cloud"
import { Llm } from "./services/llm"
import { MeetingStore } from "./services/meetings"
import { ReportGenerator } from "./services/reports"
import { RequestTracker } from "./services/requests"
import { ProjectStore } from "./services/projects"
import { VoiceProfileStore } from "./services/voiceProfile"
import { RecordingSession } from "./services/session"
import { AsrModel } from "./services/asrModel"
import { RefineModels } from "./services/refine"
import { Readable } from "node:stream"
import { Recorder, parseRange } from "./services/recorder"
import { SettingsStore } from "./services/settings"
import { TranscriptAutosave } from "./services/transcriptFiles"
import { setLocale } from "../shared/i18n"
import { AGENTS_FILE, BRIDGE_FILE } from "../shared/bridge"
import { autoAnswerAllowed, type Meeting } from "../shared/types"
import { SuggestionService } from "./services/suggestions"
import { PlanService } from "./services/plan"
import { BillingService, billingConfigFromEnv } from "./services/billing"
import { UsageMeter } from "./services/usageMeter"
import { machineHash } from "./services/machineId"
import { isNotesTask, planBlocked, type LlmTask } from "./services/llm"
import { OwnKeyService } from "./services/ownKey"
import { keychainBox, sealLegacyOwnKey } from "./services/secretBox"
import { ShortcutManager } from "./shortcuts"
import { createTray } from "./tray"
import { WindowManager } from "./windows/WindowManager"
import { runRefineSmoke, runSmokeTest } from "./smoke"
import { startAutoUpdates } from "./updater"

// Smoke runs use their own profile so they neither collide with a running install
// (single-instance lock) nor touch its settings and meetings.
if (process.env.MEETMAX_SMOKE) app.setPath("userData", path.join(app.getPath("temp"), "meetmax-smoke"))

// Recordings are played through meetmax-audio://<meetingId>; the scheme must be declared before the app is ready.
protocol.registerSchemesAsPrivileged([{ scheme: "meetmax-audio", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  bootstrap()
}

function bootstrap(): void {
  app.commandLine.appendSwitch("disable-background-timer-throttling")
  process.on("uncaughtException", (err) => console.error("[main] uncaught:", err))
  process.on("unhandledRejection", (reason) => console.error("[main] unhandled rejection:", reason))


  const userData = app.getPath("userData")
  const logger = new Logger(path.join(userData, "logs", "meetmax.log"), (process.env.MEETMAX_LOG_LEVEL as LogLevel) || "info")
  captureConsole(logger)
  logger.info("app", "starting", { version: app.getVersion(), platform: process.platform, electron: process.versions.electron, packaged: app.isPackaged })

  const settings = new SettingsStore(path.join(userData, "settings.json"), {
    version: app.getVersion(),
    platform: process.platform,
    // Smoke runs can render another interface language (MEETMAX_SMOKE_LOCALE=ru) to check that the labels fit.
    locale: (process.env.MEETMAX_SMOKE && process.env.MEETMAX_SMOKE_LOCALE) || app.getLocale()
  })
  setLocale(settings.uiLocale())
  const box = keychainBox(safeStorage)
  // Plans (docs/plans/1.12.0.md): off unless this run is pointed at a test-mode billing server. Off means
  // status "billing-off", no request of any kind, and today's own-key behaviour exactly.
  const billingConfig = billingConfigFromEnv()
  const hasOwnKey = () => {
    const own = settings.get().ownKey
    return Boolean(own?.key || own?.baseUrl)
  }
  const billing = new BillingService({ config: billingConfig, file: path.join(userData, "billing.json"), box, hasOwnKey, machine: machineHash })
  // The answer-path gate: a synchronous read of the in-memory view, nothing awaited (invariant 1).
  // A meeting that started with hours keeps its end-of-meeting notes for a while after it ends,
  // even if the hours ran out during it: the meeting finishes, notes included (never cut it off).
  let notesUntil = 0
  const relay = (task: LlmTask) => {
    if (!billingConfig) return null
    const notesForFinishedMeeting = isNotesTask(task) && Date.now() < notesUntil
    if (!billing.aiAllowed() && !notesForFinishedMeeting) throw planBlocked(billing.view().message || "Sign in under Settings → Plan to get answers.")
    const auth = billing.relayAuth()
    if (!auth) throw planBlocked(billing.view().message || "Sign in under Settings → Plan to get answers.")
    return { baseUrl: auth.baseUrl.replace(/\/v1\/?$/, ""), token: auth.token }
  }
  const llm = new Llm(settings, box, relay)
  const meetings = new MeetingStore(path.join(userData, "meetings.json"))
  const requests = new RequestTracker({ llm, meetings, settings, file: path.join(userData, "requests.json") })
  // Projects own long-term memory: one per thread of work, fed by a digest of each finished meeting.
  // The old global ledger still runs (its tab is gone but its history is migrated on first start).
  const projects = new ProjectStore({ llm, meetings, settings, dir: userData })
  // How the user talks: learned on this computer, read by answers as one prepared string.
  const voice = new VoiceProfileStore({ llm, meetings, settings, file: path.join(userData, "voice-profile.json") })
  const reports = new ReportGenerator({
    llm,
    meetings,
    settings,
    onGenerated: (meeting) => {
      void requests.extractForMeeting(meeting.id)
      void projects.processMeeting(meeting.id)
    }
  })
  const modelDir = process.env.MEETMAX_MODEL_DIR || path.join(userData, "models")
  const asrModel = new AsrModel(modelDir)
  // The second pass: a more accurate model writes each finished utterance again (refine.ts).
  const refineModels = new RefineModels(modelDir)
  // Transcription always runs on this computer.
  // Each session is also a .txt in Documents/Meetmax (a temp folder for smoke runs): readable without an account.
  const transcriptDir = process.env.MEETMAX_SMOKE ? path.join(userData, "transcripts") : path.join(app.getPath("documents"), "Meetmax")
  let lastTranscript: string | null = null
  // Filled in once the bridge exists (below); the session is built first, so a finished meeting goes through this.
  let shareFinishedMeeting: (meeting: Meeting) => void = () => {}
  // While listening, the transcript so far is saved every minute into the file Finish completes.
  const autosave = new TranscriptAutosave(transcriptDir, () => session.draft())
  const openTranscripts = () => {
    fs.mkdirSync(transcriptDir, { recursive: true })
    void shell.openPath(transcriptDir)
  }
  // After Finish without an account: the file manager opens with the new .txt selected.
  const transcripts = {
    reveal: () => (lastTranscript && fs.existsSync(lastTranscript) ? shell.showItemInFolder(lastTranscript) : openTranscripts())
  }
  // Opt-in recording (Settings.keepAudio): a WAV per meeting in <userData>/recordings, on this computer only.
  const recorder = new Recorder(path.join(userData, "recordings"), { enabled: () => settings.get().keepAudio })
  meetings.on("deleted", (id: string) => recorder.remove(id))
  const session = new RecordingSession({
    settings,
    sealRecording: (meetingId) => recorder.finalize(meetingId),
    meetings,
    reports,
    asrModel,
    projectId: () => projects.activeId(),
    refine: (language) => refineModels.forLanguage(language),
    // On-device only: the cloud speech service went with the relay, and the model ships with the app.
    cloudTranscription: () => false,
    onFinished: (meeting) => {
      try {
        lastTranscript = autosave.finish(meeting)
        logger.info("session", `transcript saved to ${lastTranscript}`)
      } catch (err) {
        logger.warn("session", `could not save the transcript file: ${(err as Error).message}`)
      }
      shareFinishedMeeting(meeting)
      // The ledger catches up on startup too; this covers the meeting that just ended.
      void requests.extractForMeeting(meeting.id)
      // And the project's memory: digest the transcript, fold it into the rolling state line.
      void projects.processMeeting(meeting.id)
      // The style profile learns from the meeting that just ended, in the background and only
      // when the user turned voice matching on. A meeting kept on this computer starts nothing:
      // it must not even cause a network call.
      if (settings.get().voiceMatch && !meeting.localOnly) void voice.refreshAfterMeeting()
    },
    // Discard keeps nothing, including the minute-by-minute copy.
    onDiscarded: () => {
      autosave.discard()
      recorder.discard()
    }
  })
  setInterval(() => {
    try {
      autosave.save()
    } catch (err) {
      logger.warn("session", `could not save the transcript so far: ${(err as Error).message}`)
    }
  }, 60_000)
  const windows = new WindowManager(path.join(__dirname, "preload.js"))
  const chat = new ChatService({
    settings,
    llm,
    session,
    capture: captureScreen,
    hideForCapture: () => windows.hideForCapture(),
    canAutoAnswer: () => autoAnswerAllowed(plan.getState()) || (billingConfig !== null && !hasOwnKey() && billing.aiAllowed() && billing.relayAuth() !== null),
    // What the current project already knows, bounded and picked for what is being discussed.
    projectContext: (focus) => {
      try {
        return projects.contextFor(projects.activeId(), focus)
      } catch {
        return ""
      }
    },
    // Read from memory: the profile is built after meetings, never while answering.
    voiceBlock: () => voice.block()
  })
  const suggestions = new SuggestionService({ settings, llm, session, chat })
  // MCP clients find the bridge through ~/.meetmax/bridge.json; a copy stays in the app's own data folder.
  // One live CLI per agent: follow-up questions skip the start-up cost and keep the conversation.
  const warm = new WarmSessions()
  const agents = new AgentsStore(path.join(userData, AGENTS_FILE), warm)
  const bridge = new AgentBridge({
    settings,
    session,
    meetings,
    agents,
    chat,
    logger,
    version: app.getVersion(),
    pid: process.pid,
    file: process.env.MEETMAX_BRIDGE_FILE || path.join(os.homedir(), ".meetmax", BRIDGE_FILE),
    mirrorFile: path.join(userData, BRIDGE_FILE),
    requests,
    projects,
    voice
  })
  settings.setBridgeStatusSource(() => bridge.status())
  // Every finished meeting lands in the memory file of each agent set to auto-share, before the next one starts.
  shareFinishedMeeting = (meeting) => {
    void bridge.shareMeeting(meeting).catch((err) => logger.warn("bridge", `could not share the meeting: ${(err as Error).message}`))
  }

  const cloud = new CloudSync({
    settings,
    meetings,
    appVersion: app.getVersion(),
    // Smoke runs must never pop a browser on the desktop.
    openExternal: process.env.MEETMAX_SMOKE ? async () => {} : (url) => shell.openExternal(url),
  })
  const shortcuts = new ShortcutManager({ settings, windows, session, chat, openWeb: () => void cloud.openWeb() })
  cloud.on("state", (s) => logger.info("cloud", `status ${s.status}`, { email: s.email, error: s.error }))
  const plan = new PlanService({ settings })
  const ownKey = new OwnKeyService({ settings, box })
  plan.on("state", (s) => logger.info("plan", `${s.status} ${s.plan ?? ""}`, { answers: s.used?.answers, limit: s.limits?.answers }))

  let lastShortcuts = JSON.stringify(settings.get().shortcuts)
  const applySettings = () => {
    const s = settings.get()
    setLocale(settings.uiLocale())
    windows.setStealth(s.stealth)
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: s.autoLaunch })
    const serialized = JSON.stringify(s.shortcuts)
    if (serialized !== lastShortcuts) {
      lastShortcuts = serialized
      shortcuts.register()
    }
  }

  app.whenReady().then(() => {
    // The second pass, end to end on recordings: no windows, nothing on screen (smoke.ts).
    if (process.env.MEETMAX_SMOKE === "refine") return void runRefineSmoke({ asrModel, refineModels })
    try {
      sealLegacyOwnKey(settings, box)
    } catch {
      logger.warn("settings", "The existing API key needs an available OS keychain; the saved setting was retained.")
    }
    if (process.platform === "darwin") app.dock?.hide()
    installSystemAudioHandler()
    recorder.sweepOrphans()
    protocol.handle("meetmax-audio", (request) => serveRecording(recorder, request))
    registerIpc({ settings, windows, session, chat, suggestions, meetings, reports, requests, voice, projects, logger, cloud, plan, ownKey, transcripts, bridge, agents, warm, billing, recorder })
    if (billingConfig) {
      logger.info("billing", "test mode", { origin: billingConfig.origin })
      void billing.start()
      // Meeting minutes, not answers: one event per recorded minute, queued on disk, sent off the answer path.
      const meter = new UsageMeter({ billing, file: path.join(userData, "usage-queue.json") })
      session.on("state", (s) => meter.onSessionState(s.status))
      // Remember whether the meeting in progress had AI (hours left, or the in-meeting grace); when it
      // ends, its notes may still go through the relay for 15 minutes.
      let meetingHadAi = false
      let lastStatus = "idle"
      session.on("state", (s) => {
        if (s.status !== "idle") meetingHadAi = meetingHadAi || billing.aiAllowed()
        else if (lastStatus !== "idle") {
          if (meetingHadAi) notesUntil = Date.now() + 15 * 60_000
          meetingHadAi = false
        }
        lastStatus = s.status
      })
      meter.start()
      app.on("will-quit", () => {
        meter.stop()
        void meter.flush().catch(() => {})
      })
      billing.on("view", (v) => logger.info("billing", `status ${v.status}`, { plan: v.plan, minutesLeft: v.minutesLeft, queued: v.queued, estimated: v.estimated }))
    }
    instrument({ logger, settings, session, chat, windows })
    // Warm the model endpoint while the app settles, so the first question is not also the first handshake.
    chat.warmProvider()
    applySettings()
    settings.onChange(applySettings)
    // A new meeting language applies at once, mid-session too.
    settings.onChange(() => session.syncEngine())
    // Smoke runs never open a port unless the bridge smoke test asks for one (MEETMAX_SMOKE_BRIDGE=1).
    if (!process.env.MEETMAX_SMOKE || process.env.MEETMAX_SMOKE_BRIDGE) {
      void bridge.apply()
      settings.onChange(() => void bridge.apply())
    }
    // A meeting left mid-report by a crash or a quit would sit on "processing" forever.
    void reports.resumeUnfinished()
    // Meetings saved before the ledger existed (or while tracking was off) join the tally.
    void requests.resumeUnfinished()
    try {
      projects.importLedger(requests.view())
    } catch (err) {
      logger.warn("projects", `could not import the requests ledger: ${(err as Error).message}`)
    }
    void projects.resumeUnfinished()
    // Reconnect to the linked account, if any. Never blocks startup.
    void cloud.start().catch((err) => logger.warn("cloud", "start failed", err))
    if (!process.env.MEETMAX_SMOKE) plan.start()
    windows.createMain()
    const openSetup = () => windows.show("welcome")
    createTray(windows, settings, {
      openLogs: () => shell.showItemInFolder(logger.file),
      openTranscripts,
      ownKey: () => openOwnKeyForm(windows),
      setup: openSetup
    })
    shortcuts.register()
    // Closing the setup window counts as finishing it: the tray item can reopen it, but a later launch should not.
    windows.on("hidden", (kind: string) => {
      if (kind === "welcome") settings.update({ onboardingDone: true })
    })
    // The installer's last page starts Meetmax: open the setup window instead of dropping the user on a silent tray
    // icon. It is marked shown at once so a crash mid-setup cannot make every later launch open it again; the tray
    // keeps it reachable. Smoke runs never open it.
    if (!process.env.MEETMAX_SMOKE && !settings.get().onboardingDone) {
      settings.update({ onboardingDone: true })
      openSetup()
    }
    if (!process.env.MEETMAX_SMOKE) {
      startAutoUpdates({
        logger,
        isBusy: () => session.state().status !== "idle",
        onState: (state) => windows.broadcast("update:state", state)
      })
    }
    // The meeting language's second-pass model comes after the live one (which the first Listen needs), and again
    // whenever the meeting language changes.
    const prefetchRefine = () => {
      const s = settings.get()
      // Speech recognition runs on this computer, so the second pass is always worth prefetching.
      if (asrModel.isReady() && !process.env.MEETMAX_SMOKE) refineModels.prefetch(s.audioLanguage)
    }
    settings.onChange(prefetchRefine)
    // Fetch the on-device speech model in the background so the first Listen does not wait for it.
    if (settings.get().transcriptionEngine === "local" && !asrModel.isReady() && !process.env.MEETMAX_SMOKE) {
      let last = -10
      asrModel.on("progress", (p: number) => {
        if (p >= last + 10) {
          last = p
          logger.info("asr", `model download ${p}%`)
        }
      })
      void asrModel.ensure().then(
        () => {
          logger.info("asr", "model ready")
          prefetchRefine()
        },
        (err) => logger.warn("asr", "model download failed", err)
      )
    } else {
      prefetchRefine()
    }

    // MEETMAX_AUTOSTART=listen opens the live transcript and starts recording once the windows are up
    // (manual testing; the user stops it from the toolbar).
    if (process.env.MEETMAX_AUTOSTART === "listen" && !process.env.MEETMAX_SMOKE) {
      setTimeout(() => {
        windows.showPanel("transcript")
        session.start().then(
          () => logger.info("app", "autostart: recording"),
          (err) => logger.warn("app", "autostart failed", err)
        )
      }, 2500)
    }
    if (process.env.MEETMAX_SMOKE) void runSmokeTest(process.env.MEETMAX_SMOKE, { windows, chat, session, settings, cloud, meetings, asrModel })
  })

  app.on("second-instance", () => windows.centerMain())
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) windows.createMain()
    else windows.centerMain()
  })
  // Closing or hiding every pane does not end the app: a meeting may still be recording and
  // the tray is the only way back. Quit lives in the tray menu (and the macOS app menu).
  app.on("window-all-closed", () => {
    /* stay running in the tray */
  })
  app.on("will-quit", () => {
    logger.info("app", "quitting")
    warm.close()
    logger.close()
    shortcuts.unregister()
    void bridge.stop()
    // Quitting mid-session saves it like Finish: the meeting and its .txt now, the report on the next start
    // (reports.resumeUnfinished). Smoke runs end with a quit and must leave nothing behind.
    if (process.env.MEETMAX_SMOKE) session.cancel()
    else void session.finish()
  })
}

/** Everything already written with console.* lands in the log file too. */
function captureConsole(logger: Logger): void {
  const scopeOf = (args: unknown[]): { scope: string; message: string } => {
    const first = typeof args[0] === "string" ? args[0] : ""
    const match = first.match(/^\[([a-z-]+)\]\s*(.*)$/i)
    const rest = args.slice(1).map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === "string" ? a : safeJson(a)))
    if (match) return { scope: match[1], message: [match[2], ...rest].filter(Boolean).join(" ") }
    return { scope: "main", message: [first || safeJson(args[0]), ...rest].filter(Boolean).join(" ") }
  }
  for (const level of ["log", "info", "warn", "error"] as const) {
    const original = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      const { scope, message } = scopeOf(args)
      logger[level === "log" ? "info" : level](scope, message)
      original(...args)
    }
  }
}

interface InstrumentDeps {
  logger: Logger
  settings: SettingsStore
  session: RecordingSession
  chat: ChatService
  windows: WindowManager
}

/** Log the lifecycle events that matter when diagnosing a session afterwards. */
function instrument({ logger, settings, session, chat, windows }: InstrumentDeps): void {
  let lastStatus = ""
  session.on("state", (state) => {
    if (state.status === lastStatus) return
    lastStatus = state.status
    logger.info("session", `status ${state.status}`, {
      connected: state.connected,
      source: state.audioSource,
      device: state.audioDeviceId || "default",
      notice: state.notice
    })
  })
  session.on("utterance", (u) => logger.info("session", "utterance", { speaker: u.speaker, chars: u.text.length }))
  chat.on("message", (m) => logger.info("chat", `${m.role}/${m.kind}`, { chars: m.text.length }))
  // Time to the first visible word, measured in this process from the moment the answer turns busy.
  // Logged after the chunk has already gone to the windows, and deferred, so it never delays it.
  let answerStart = 0
  chat.on("busy", (busy) => {
    logger.debug("chat", `busy ${busy}`)
    answerStart = busy ? performance.now() : 0
  })
  chat.on("chunk", () => {
    if (!answerStart) return
    const ms = Math.round(performance.now() - answerStart)
    answerStart = 0
    setImmediate(() => logger.info("chat", "first word", { ms, voice: settings.get().voiceMatch }))
  })
  settings.onChange((s) =>
    logger.info("settings", "changed", {
      source: s.audioSource,
      device: s.audioDeviceId || "default",
      autoAnswer: s.autoAnswer,
      answerLength: s.answerLength,
      audioLanguage: s.audioLanguage,
      outputLanguage: s.outputLanguage,
      stealth: s.stealth
    })
  )

  // Renderer console output (audio capture warnings live there) goes to the same file.
  const attach = (kind: string, contents: Electron.WebContents) => {
    contents.on("console-message", (event) => {
      const line = `${event.message} (${path.basename(event.sourceId)}:${event.lineNumber})`
      if (event.level === "error") logger.error(`renderer:${kind}`, line)
      else if (event.level === "warning") logger.warn(`renderer:${kind}`, line)
      else if (/\[(audio|session|chat)\]/.test(event.message)) logger.info(`renderer:${kind}`, event.message)
    })
    contents.on("render-process-gone", (_e, details) => logger.error(`renderer:${kind}`, "process gone", details))
  }
  windows.on("created", (kind: string, contents: Electron.WebContents) => attach(kind, contents))
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Answers the renderer's getDisplayMedia({audio: true}) with system audio, without
 * showing a picker. The "video" half is the requesting window's own frame: we never
 * use the video, and a screen source would go through Windows Graphics Capture,
 * which refuses elevated processes and exclusive-fullscreen sessions (E_ACCESSDENIED).
 * Windows: Chromium loopback. macOS 13+: CoreAudio tap (needs the
 * NSAudioCaptureUsageDescription plist key, set in package.json build.mac.extendInfo).
 * Linux: no loopback here; the renderer uses PulseAudio monitor devices instead.
 */
function installSystemAudioHandler(): void {
  electronSession.defaultSession.setDisplayMediaRequestHandler(
    (request, callback) => {
      const frame = request.frame && !request.frame.isDestroyed?.() ? request.frame : null
      if (frame) {
        callback({ video: frame, audio: "loopback" })
        return
      }
      desktopCapturer
        .getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } })
        .then((sources) => callback(sources.length ? { video: sources[0], audio: "loopback" } : {}))
        .catch((err) => {
          console.warn("[audio] display media request failed:", err)
          callback({})
        })
    },
    { useSystemPicker: false }
  )
}

/** meetmax-audio://<meetingId>: the recording of one meeting, with Range support so <audio> can seek. */
function serveRecording(recorder: Recorder, request: Request): Response {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 })
  let id = ""
  try {
    const url = new URL(request.url)
    id = decodeURIComponent(url.hostname || url.pathname.replace(/^\/+/, ""))
  } catch {
    return new Response(null, { status: 400 })
  }
  const file = recorder.resolve(id)
  if (!file) return new Response(null, { status: 404 })
  const size = fs.statSync(file).size
  const range = parseRange(request.headers.get("range"), size)
  const base = { "Content-Type": "audio/wav", "Accept-Ranges": "bytes", "Cache-Control": "no-store" }
  if (range === "invalid") return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${size}` } })
  const [start, end] = range ? [range.start, range.end] : [0, size - 1]
  const headers = { ...base, "Content-Length": String(end - start + 1), ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}) }
  const status = range ? 206 : 200
  if (request.method === "HEAD" || size === 0) return new Response(null, { status, headers })
  return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })) as unknown as ReadableStream, { status, headers })
}
