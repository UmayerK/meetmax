import os from "node:os"
import { app, ipcMain, shell, type IpcMainInvokeEvent } from "electron"
import type { InvokeChannel, InvokeMap } from "../../shared/ipc"
import type { AgentsStore } from "../services/agents"
import type { WarmSessions } from "../services/warm"
import { prefetchRepoDigest } from "../services/repo"
import { resolveMcpServer, type AgentBridge } from "../services/bridge"
import type { ChatService } from "../services/chat"
import type { CloudSync } from "../services/cloud"
import type { PlanService } from "../services/plan"
import type { OwnKeyService } from "../services/ownKey"
import type { Logger } from "../services/logger"
import type { MeetingStore } from "../services/meetings"
import type { ReportGenerator } from "../services/reports"
import type { RequestTracker } from "../services/requests"
import type { VoiceProfileStore } from "../services/voiceProfile"
import type { ProjectStore } from "../services/projects"
import type { RecordingSession } from "../services/session"
import type { SettingsStore } from "../services/settings"
import type { SuggestionService } from "../services/suggestions"
import type { BillingService } from "../services/billing"
import { AGENT_KINDS, mcpConfigSnippet, type AgentKind } from "../../shared/bridge"
import { suggestionsVisible } from "../../shared/types"
import { SUGGESTIONS_WIDTH } from "../windows/config"
import { recordsIn, type Recorder } from "../services/recorder"
import type { WindowManager } from "../windows/WindowManager"
import { rendererSettingsPatch, trustedFrame } from "./guard"

export interface IpcDeps {
  settings: SettingsStore
  windows: WindowManager
  session: RecordingSession
  chat: ChatService
  suggestions: SuggestionService
  meetings: MeetingStore
  reports: ReportGenerator
  requests: RequestTracker
  voice: VoiceProfileStore
  projects: ProjectStore
  logger: Logger
  cloud: CloudSync
  plan: PlanService
  ownKey: OwnKeyService
  transcripts: { reveal: () => void }
  bridge: AgentBridge
  agents: AgentsStore
  warm: WarmSessions
  billing: BillingService
  /** Optional meeting recording (recorder.ts); absent in tests. */
  recorder?: Recorder
}

type Handler<K extends InvokeChannel> = (
  event: IpcMainInvokeEvent,
  ...args: Parameters<InvokeMap[K]>
) => ReturnType<InvokeMap[K]> | Promise<ReturnType<InvokeMap[K]>>

/** Typed `ipcMain.handle`. Errors are logged once and rejected to the renderer as plain messages. */
function registerHandler<K extends InvokeChannel>(channel: K, fn: Handler<K>, windows: WindowManager): void {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      if (!trustedFrame(Boolean(windows.kindOf(event.sender)), event.senderFrame, event.sender.mainFrame)) {
        throw new Error("Untrusted IPC sender")
      }
      return await fn(event, ...(args as Parameters<InvokeMap[K]>))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[ipc] ${channel}: ${message}`)
      throw new Error(message)
    }
  })
}

let ownKeyFormPending = false

/** The tray's "Use your own API key…": the panel on Answers with the own-key form open. */
export function openOwnKeyForm(windows: WindowManager): void {
  ownKeyFormPending = true
  windows.showPanel("answers")
  windows.send("chat", "ownkey:open", undefined)
}

export function registerIpc(deps: IpcDeps): void {
  const { settings, windows, session, chat, suggestions, meetings, logger, cloud, plan, ownKey, transcripts, bridge, agents, warm, requests, projects, voice, billing, recorder } = deps
  const handle = <K extends InvokeChannel>(channel: K, fn: Handler<K>) => registerHandler(channel, fn, windows)

  // Settings
  handle("settings:get", () => settings.view())
  handle("settings:update", (_e, patch) => {
    settings.update(rendererSettingsPatch(patch))
    return settings.view()
  })

  // Windows
  handle("windows:state", () => windows.state())
  handle("windows:show", (_e, kind) => windows.show(kind))
  handle("windows:hide", (_e, kind) => windows.hide(kind))
  handle("windows:toggle", (_e, kind) => windows.toggle(kind))
  handle("windows:toggle-all", () => windows.toggleAll())
  handle("panel:show", (_e, tab) => windows.showPanel(tab))
  handle("panel:toggle", (_e, tab) => windows.togglePanel(tab))
  handle("panel:set-tab", (_e, tab) => windows.setPanelTab(tab))
  handle("windows:fit", (e, size) => {
    const kind = windows.kindOf(e.sender)
    if (kind) windows.fit(kind, size.width, size.height)
  })
  handle("windows:drag", (_e, step) => {
    const ok = (n: unknown) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) < 20_000
    if (!step || !["start", "move", "end"].includes(step.phase) || !ok(step.dx) || !ok(step.dy)) return
    windows.dragMain(step.phase, step.dx, step.dy)
  })
  handle("transcripts:reveal", () => transcripts.reveal())
  // The toolbar's power button closes every window without ending the meeting: the session
  // keeps recording and the tray keeps the app alive, so relaunching restores the panes.
  handle("app:sleep", () => windows.hideAll())
  handle("app:quit", () => app.quit())
  handle("app:open-logs", () => {
    shell.showItemInFolder(logger.file)
  })
  handle("app:log", (_e, entry) => {
    // Renderer-side diagnostics land in the same file, in order.
    logger[entry.level]?.(`ui:${entry.scope}`, entry.message, entry.data)
  })

  // Recording session
  handle("session:state", () => session.state())
  handle("session:start", () => {
    // The first question of a meeting comes seconds from now: start the provider handshake with it.
    chat.warmProvider()
    return session.start()
  })
  // The start-of-meeting picker (toolbar and shortcut come here; the panel's own button opens it directly).
  handle("session:pick", () => windows.requestStartPicker())
  handle("session:pick-pending", () => windows.consumePickRequest())
  handle("session:pause", () => session.pause())
  handle("session:resume", () => session.resume())
  handle("session:finish", () => session.finish())
  handle("session:cancel", () => session.cancel())
  // Audio arrives as a one-way message, several times a second; nothing waits on it.
  ipcMain.on("session:audio", (event, pcm16: ArrayBuffer) => {
    if (!trustedFrame(Boolean(windows.kindOf(event.sender)), event.senderFrame, event.sender.mainFrame)) return
    // The recording copy is queued, not awaited: the ASR path below it is untouched. Paused audio is not kept.
    if (recordsIn(session.state().status)) recorder?.write(pcm16)
    session.sendAudio(pcm16)
  })
  handle("session:transcript", () => session.transcriptText())
  handle("session:last-utterance", () => session.getLastUtterance())

  // Recordings: only a URL for the privileged meetmax-audio protocol, and a reveal in the file manager.
  handle("meetings:audio", (_e, id) => (recorder?.resolve(id) ? `meetmax-audio://${id}` : null))
  handle("meetings:reveal-audio", (_e, id) => {
    const file = recorder?.resolve(id)
    if (!file) return false
    shell.showItemInFolder(file)
    return true
  })

  // Chat
  handle("chat:history", () => chat.getHistory())
  handle("chat:send", (_e, text) => {
    // Fire and forget: the reply streams back through events.
    void chat.send(text)
  })
  handle("chat:answer-last", () => chat.answerLast())
  handle("chat:clear", () => chat.clear())
  handle("chat:screenshot", (_e, prompt) => chat.screenshot(prompt))

  // Suggestions rail
  handle("suggestions:state", () => suggestions.state())
  handle("suggestions:refresh", () => {
    void suggestions.refresh()
  })
  handle("suggestions:use", (_e, id) => {
    // The answer lands in the Answers tab: show it, even when the transcript tab was open.
    if (suggestions.use(id)) windows.showPanel("answers")
  })

  // Account / sync
  handle("cloud:state", () => cloud.state())
  handle("cloud:link-start", () => cloud.linkStart())
  handle("cloud:link-cancel", () => cloud.linkCancel())
  handle("cloud:unlink", () => cloud.unlink())
  handle("cloud:open-web", (_e, page) => cloud.openWeb(page))
  handle("cloud:sync-now", () => cloud.syncNow())

  // Plan and usage
  handle("plan:state", () => plan.getState())
  handle("plan:refresh", () => plan.refresh())
  handle("plan:upgrade", () => cloud.openWeb("billing"))

  // Plans. With billing off each call returns the "billing-off" view and makes no request.
  const email = (v: unknown) => {
    if (typeof v !== "string" || v.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) throw new Error("Enter a valid email address.")
    return v.trim()
  }
  // The panel asks often: answer from memory at once, and re-read the entitlement in the background.
  handle("billing:view", () => {
    billing.revalidate()
    return billing.view()
  })
  handle("billing:refresh", () => billing.refresh())
  handle("billing:sign-in-start", (_e, address) => billing.signInStart(email(address)))
  handle("billing:sign-in-verify", (_e, address, code) => {
    if (typeof code !== "string" || !/^\d{4,8}$/.test(code.trim())) throw new Error("Enter the code from the email.")
    return billing.signInVerify(email(address), code.trim())
  })
  handle("billing:sign-out", () => billing.signOut())
  handle("billing:checkout", (_e, planId, card) => {
    if (planId !== "pro" && planId !== "unlimited") throw new Error("Unknown plan.")
    if (typeof card !== "string" || !/^\d{12,19}$/.test(card)) throw new Error("Enter the card number.")
    return billing.checkout(planId, card)
  })
  handle("billing:cancel", () => billing.cancel())

  // Your own API key
  handle("ownkey:models", (_e, input) => ownKey.models(input))
  handle("ownkey:save", async (_e, input) => {
    await ownKey.save(input)
    // The key is about to be used for the first time: warm the connection while the form closes.
    chat.warmProvider()
    // Answers go to the user's endpoint, so the plan state no longer gates anything: re-read it here so
    // anything still looking at it (the panel's status line, the status bar) sees the new provider at once.
    await plan.refresh()
    return settings.view()
  })
  handle("ownkey:request", () => openOwnKeyForm(windows))

  handle("ownkey:pending", () => {
    const pending = ownKeyFormPending
    ownKeyFormPending = false
    return pending
  })
  handle("ownkey:clear", async () => {
    ownKey.clear()
    await plan.refresh()
    return settings.view()
  })

  // Local agent bridge and the agents it can reach
  const agentId = (value: unknown): string => {
    if (typeof value !== "string" || !value) throw new Error("Invalid agent id")
    return value
  }
  handle("bridge:status", () => bridge.status())
  handle("bridge:set-enabled", async (_e, enabled) => {
    if (typeof enabled !== "boolean") throw new Error("Invalid bridge setting: expected a boolean")
    settings.update({ bridgeEnabled: enabled })
    await bridge.apply()
    // The change event fired before the server settled; windows showing its state need the final one.
    windows.broadcast("settings:changed", settings.view())
    return bridge.status()
  })
  handle("bridge:rotate-token", () => bridge.rotateToken())
  handle("bridge:copy-config", (_e, id) => {
    // The panel passes an agent id; the setup window passes a kind, because the agent does not exist yet there.
    const requested = id === undefined ? "" : String(id)
    const agent = requested ? agents.list().find((a) => a.id === requested) : undefined
    const kind = agent?.kind ?? (AGENT_KINDS.includes(requested as AgentKind) ? (requested as AgentKind) : null)
    const server = resolveMcpServer(app.getAppPath(), process.resourcesPath)
    return { snippet: mcpConfigSnippet(kind, server.path ?? server.guess), path: server.path }
  })
  handle("agents:list", () => agents.list())
  handle("agents:add", (_e, input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid agent")
    return agents.add(input)
  })
  handle("agents:update", (_e, id, patch) => {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Invalid agent")
    return agents.update(agentId(id), patch)
  })
  handle("agents:remove", (_e, id) => agents.remove(agentId(id)))
  handle("agents:test", (_e, id) => agents.test(agentId(id)))
  handle("agents:push-now", async (_e, input) => {
    const target = input?.agentId === undefined ? undefined : agentId(input.agentId)
    const payload = bridge.currentPayload()
    if (!payload) throw new Error("There is no meeting to share yet")
    return bridge.share(payload, target)
  })
  handle("agents:jobs", () => bridge.runningJobs())
  handle("agents:ask", (_e, input) => {
    if (!input || typeof input.prompt !== "string") throw new Error("Invalid question")
    return bridge.askAgent(agentId(input.agentId), input.prompt)
  })
  agents.on("changed", () => windows.broadcast("agents:changed", undefined))

  // What the other side asked for, across meetings.
  handle("requests:view", () => requests.view())
  handle("requests:set-status", (_e, id, status) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid request id")
    if (status !== "open" && status !== "done" && status !== "dropped") throw new Error("Invalid status")
    return requests.setStatus(id, status)
  })
  handle("requests:remove", (_e, id) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid request id")
    return requests.remove(id)
  })
  requests.on("changed", (view) => windows.broadcast("requests:changed", view))

  // How the user talks. Building a profile is a model pass and runs only here (or after a meeting),
  // never inside an answer.
  handle("voice:get", () => voice.view())
  handle("voice:set-enabled", (_e, enabled) => {
    if (typeof enabled !== "boolean") throw new Error("Invalid voice setting: expected a boolean")
    const view = voice.setEnabled(enabled)
    // Turned on with nothing learned yet: read the archive now, in the background, so the first
    // answer with the feature on already has a profile. The panel hears about it through voice:changed.
    if (enabled && !view.profile.profile) void voice.rebuildFromMeetings()
    return view
  })
  handle("voice:rebuild", async () => {
    const built = await voice.rebuildFromMeetings()
    return built ? voice.view() : null
  })
  handle("voice:set-manual", async (_e, input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid voice input")
    if (input.text !== undefined && typeof input.text !== "string") throw new Error("Invalid voice text")
    if (input.sample !== undefined && typeof input.sample !== "string") throw new Error("Invalid voice sample")
    if (!input.text?.trim() && !input.sample?.trim()) throw new Error("Nothing to use for the profile")
    return voice.setManual(input)
  })
  handle("voice:update-text", (_e, text) => {
    if (typeof text !== "string" || !text.trim()) throw new Error("Invalid voice text")
    return voice.updateText(text)
  })
  handle("voice:delete", () => voice.remove())
  voice.on("changed", (view) => windows.broadcast("voice:changed", view))

  // Projects: long-lived memory per thread of work. Every mutation returns the fresh list so the
  // renderer never has to re-read after a write.
  handle("projects:list", () => projects.list())
  handle("projects:active", () => projects.activeId())
  handle("projects:view", (_e, id) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid project id")
    return projects.view(id)
  })
  handle("projects:create", (_e, name) => {
    if (typeof name !== "string") throw new Error("Invalid project name")
    return projects.create(name)
  })
  handle("projects:rename", (_e, id, name) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid project id")
    if (typeof name !== "string") throw new Error("Invalid project name")
    return projects.rename(id, name)
  })
  handle("projects:remove", (_e, id) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid project id")
    return projects.remove(id)
  })
  handle("projects:set-active", (_e, id) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid project id")
    return projects.setActive(id)
  })
  handle("projects:clear-active", () => projects.clearActive())
  handle("projects:set-repos", (_e, id, repos) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid project id")
    if (!Array.isArray(repos) || repos.some((r) => typeof r !== "string")) throw new Error("Invalid repos")
    return projects.setRepos(id, repos)
  })
  handle("projects:set-ask-status", (_e, id, askId, status) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid project id")
    if (typeof askId !== "string" || !askId) throw new Error("Invalid ask id")
    if (status !== "open" && status !== "done" && status !== "dropped") throw new Error("Invalid status")
    return projects.setAskStatus(id, askId, status)
  })
  handle("projects:remove-ask", (_e, id, askId) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid project id")
    if (typeof askId !== "string" || !askId) throw new Error("Invalid ask id")
    return projects.removeAsk(id, askId)
  })
  handle("projects:assign-meeting", (_e, meetingId, projectId) => {
    if (typeof meetingId !== "string" || !meetingId) throw new Error("Invalid meeting id")
    if (projectId !== null && (typeof projectId !== "string" || !projectId)) throw new Error("Invalid project id")
    return projects.assignMeeting(meetingId, projectId)
  })
  handle("projects:rebuild", (_e, id) => {
    if (typeof id !== "string" || !id) throw new Error("Invalid project id")
    return projects.rebuildBrief(id)
  })
  projects.on("changed", (list) => windows.broadcast("projects:changed", list))

  /** The panel is wider while the suggestions rail shows (during a session, setting on). */
  const fitPanel = () => windows.setPanelExtra(suggestionsVisible(settings.get(), session.state().status) ? SUGGESTIONS_WIDTH : 0)

  // Push events from services to every window.
  let prewarmed = false
  session.on("state", (state) => {
    fitPanel()
    // The agents a meeting will use start loading now, not when the first question arrives.
    if (state.status !== "idle" && !prewarmed) {
      prewarmed = true
      const cwd = process.env.MEETMAX_AGENT_CWD ?? os.homedir()
      prefetchRepoDigest(cwd)
      warm.prewarm(agents.list().filter((a) => a.autoShare || agents.list().length === 1), cwd)
    }
    if (state.status === "idle") prewarmed = false
    // Audio capture lives in the panel: it must exist (shown or not) whenever a session runs.
    if (state.status !== "idle") windows.ensure("chat")
    else suggestions.reset()
    windows.broadcast("session:state", state)
  })
  session.on("transcript", (event) => windows.broadcast("session:transcript", event))
  session.on("utterance", (utterance) => {
    windows.broadcast("session:utterance", utterance)
    void chat.autoAnswer(utterance)
    suggestions.onUtterance()
  })
  suggestions.on("state", (state) => windows.broadcast("suggestions:state", state))
  chat.on("message", (message) => windows.broadcast("chat:message", message))
  // A hands-free answer is useless if the chat window is hidden.
  // Background: never un-hides the app on its own; the answer waits in chat until the user shows it.
  chat.on("auto-answer", () => windows.showPanel("answers", { background: true }))
  chat.on("chunk", (chunk) => windows.send("chat", "chat:chunk", chunk))
  chat.on("busy", (busy) => windows.broadcast("chat:busy", busy))
  chat.on("cleared", () => windows.broadcast("chat:cleared", undefined))
  meetings.on("changed", () => windows.broadcast("meetings:changed", undefined))
  meetings.on("changed-quiet", () => windows.broadcast("meetings:changed", undefined))
  cloud.on("state", (state) => windows.broadcast("cloud:state", state))
  plan.on("state", (state) => windows.broadcast("plan:state", state))
  billing.on("view", (view) => windows.broadcast("billing:view", view))
  // Connecting or removing an own key changes the plan status without any request.
  let lastBillingStatus = billing.view().status
  settings.onChange(() => {
    const view = billing.view()
    if (view.status === lastBillingStatus) return
    lastBillingStatus = view.status
    windows.broadcast("billing:view", view)
  })
  // Usage moves with every answer and every limit error; linking or unlinking changes the plan itself.
  chat.on("message", (message) => {
    if (message.role === "assistant") plan.refreshSoon()
  })
  const identity = (s: ReturnType<SettingsStore["get"]>) => `${s.cloud?.token ?? ""}|${s.ownKey ? "own" : ""}`
  let lastIdentity = identity(settings.get())
  settings.onChange((s) => {
    if (identity(s) !== lastIdentity) {
      lastIdentity = identity(s)
      plan.refreshSoon(500)
    }
  })
  windows.on("state", (state) => windows.broadcast("windows:state", state))
  settings.onChange(() => {
    fitPanel()
    // Turned on mid-session: start from what was said so far.
    if (suggestionsVisible(settings.get(), session.state().status)) suggestions.onUtterance()
    windows.broadcast("settings:changed", settings.view())
    // Session state carries the audio source, so the recording window restarts
    // its capture when the source or device changes mid-session.
    windows.broadcast("session:state", session.state())
  })
  settings.on("conflicts", () => windows.broadcast("settings:changed", settings.view()))
}
