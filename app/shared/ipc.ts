// Single source of truth for IPC channel names and their signatures.
// The preload only forwards channels listed here; the renderer gets full typing.

import type { AgentInput, AgentRecord, AgentTestResult, BridgeConfigSnippet, BridgeJob, BridgeStatus } from "./bridge"
import type { LedgerView, RequestUserStatus } from "./requests"
import type { VoiceManualInput, VoiceView } from "./voice"
import type { CloudState } from "./cloud"
import type { PlanId, PlanView } from "./plans"
import type { ProjectSummary, ProjectTimeline, ProjectView } from "./projects"
import type {
  ChatChunk,
  ChatMessage,
  Meeting,
  ScreenshotResult,
  SessionState,
  OwnKeyInput,
  Settings,
  SettingsView,
  PlanState,
  SuggestionsState,
  TranscriptEvent,
  UpdateState,
  Utterance,
  WindowKind,
  WindowsState,
  PanelTab
} from "./types"

/** Renderer -> main request/response. */
export interface InvokeMap {
  "settings:get": () => SettingsView
  "settings:update": (patch: Partial<Settings>) => SettingsView

  "requests:view": () => LedgerView
  /** Mark a request open/done/dropped by hand; null when the id is unknown. */
  "requests:set-status": (id: string, status: RequestUserStatus) => LedgerView | null
  /** Remove a request the user says was never real. */
  "requests:remove": (id: string) => LedgerView | null

  /** How the user talks: learned from their own microphone in past meetings, kept on this computer. */
  "voice:get": () => VoiceView
  /** Turn style matching on or off; the profile itself is not touched. */
  "voice:set-enabled": (enabled: boolean) => VoiceView
  /** Rebuild from recent meetings now (one background model pass); null when nothing usable came back. */
  "voice:rebuild": () => VoiceView | null
  /** Write the description by hand, or hand in one line the user actually said. */
  "voice:set-manual": (input: VoiceManualInput) => VoiceView | null
  /** Correct the model's wording, keeping the samples it read. */
  "voice:update-text": (text: string) => VoiceView | null
  /** Forget the profile; the file is removed. */
  "voice:delete": () => VoiceView

  /** Projects: one long-lived memory per thread of work. */
  "projects:list": () => ProjectSummary[]
  /** The project a new meeting will be filed under. */
  "projects:active": () => string | null
  "projects:view": (id: string) => ProjectView | null
  "projects:create": (name: string) => ProjectSummary
  "projects:rename": (id: string, name: string) => ProjectSummary[] | null
  "projects:remove": (id: string) => ProjectSummary[] | null
  "projects:set-active": (id: string) => string | null
  /** "No project" for the next meeting (the picker's choice); projects:set-active only ever selects one. */
  "projects:clear-active": () => null
  /** Repositories this project may read while answering. */
  "projects:set-repos": (id: string, repos: string[]) => ProjectSummary[] | null
  "projects:set-ask-status": (id: string, askId: string, status: "open" | "done" | "dropped") => ProjectView | null
  "projects:remove-ask": (id: string, askId: string) => ProjectView | null
  /** File an existing meeting under a project, or null to unfile it. */
  "projects:assign-meeting": (meetingId: string, projectId: string | null) => boolean
  /** Rebuild the rolling state line from stored digests. */
  "projects:rebuild": (id: string) => string | null
  /** Every project with its calls as dots on a line (oldest first); meetings filed under no project come under id "none". */
  "projects:timeline": () => ProjectTimeline[]
  /** The prompt only the fast (live answer) model reads for this project: facts to remember, personality. */
  "projects:set-fast-prompt": (id: string, text: string) => boolean
  /** A URL the renderer can play (meetmax-audio://<meetingId>) or null when no recording exists. */
  "meetings:audio": (meetingId: string) => string | null
  /** Open the folder holding the recording, with the file selected. */
  "meetings:reveal-audio": (meetingId: string) => boolean

  "windows:state": () => WindowsState
  "windows:show": (kind: WindowKind) => void
  "windows:hide": (kind: WindowKind) => void
  "windows:toggle": (kind: WindowKind) => boolean
  "windows:toggle-all": () => void
  /** Show the panel on a tab; toggle hides it when it is already showing that tab. */
  "panel:show": (tab: PanelTab) => void
  "panel:toggle": (tab: PanelTab) => void
  /** The user switched tabs inside the panel. */
  "panel:set-tab": (tab: PanelTab) => void
  /** Resize the calling window to fit its content. */
  "windows:fit": (size: { width: number; height: number }) => void
  /** Dragging the panel's header moves the toolbar (the panel follows): offsets from where the drag started. */
  "windows:drag": (step: { phase: "start" | "move" | "end"; dx: number; dy: number }) => void
  /** Show the last saved transcript (.txt) in the file manager, or the transcripts folder when there is none. */
  "transcripts:reveal": () => void
  /**
   * Close every window but keep running: a live meeting must not end because the panes were
   * closed. The tray (and relaunching the app) brings them back.
   */
  "app:sleep": () => void
  /** Really exit the app. Only the tray menu and the macOS menu use this. */
  "app:quit": () => void
  /** Reveal the log file in the OS file manager. */
  "app:open-logs": () => void
  /** Write a renderer diagnostic into the app log. */
  "app:log": (entry: { level: "debug" | "info" | "warn" | "error"; scope: string; message: string; data?: unknown }) => void

  "session:state": () => SessionState
  "session:start": () => SessionState
  /** Toolbar/tray/shortcut start: raises the panel with the project picker instead of starting at once. */
  "session:pick": () => void
  /** True once when a pick was requested before the panel could hear the event (consumed by the read). */
  "session:pick-pending": () => boolean
  "session:pause": () => SessionState
  "session:resume": () => SessionState
  /** Stops transcription, saves the meeting, returns it (null when nothing was said). */
  "session:finish": () => Meeting | null
  "session:cancel": () => SessionState
  "session:transcript": () => string
  /** The most recent finished utterance, if any. */
  "session:last-utterance": () => Utterance | null

  "chat:history": () => ChatMessage[]
  /** Streams the reply through chat:chunk / chat:message events. */
  "chat:send": (text: string) => void
  /** Answer the last thing heard in the meeting right now, whatever the hands-free setting. */
  "chat:answer-last": () => boolean
  "chat:clear": () => void
  "chat:screenshot": (prompt?: string) => ScreenshotResult

  "suggestions:state": () => SuggestionsState
  /** Regenerate the suggestions from the conversation now. */
  "suggestions:refresh": () => void
  /** Ask a suggestion (its id) or a quick action (QuickActionId); the answer streams into chat. */
  "suggestions:use": (id: string) => void

  "cloud:state": () => CloudState
  /** Starts device linking: returns the code and opens the browser. */
  "cloud:link-start": () => CloudState
  "cloud:link-cancel": () => CloudState
  "cloud:unlink": () => CloudState
  /** Opens the web dashboard signed in as this device. */
  "cloud:open-web": (page?: "billing" | "meetings" | "guide") => void
  "cloud:sync-now": () => CloudState

  "plan:state": () => PlanState
  "plan:refresh": () => PlanState
  /** Open the account's plan page in the browser (signed in when the account is linked). */
  "plan:upgrade": () => void

  /** Plans (docs/plans/1.12.0.md). With billing off every call returns status "billing-off" and makes no request. */
  "billing:view": () => PlanView
  "billing:refresh": () => PlanView
  /** Email sign-in, step 1: the server sends a code (test mode returns it so QA can type it). */
  "billing:sign-in-start": (email: string) => { ok: true; testCode?: string }
  "billing:sign-in-verify": (email: string, code: string) => PlanView
  "billing:sign-out": () => PlanView
  /** Test-mode checkout with a test card number; never a live charge. */
  "billing:checkout": (plan: Exclude<PlanId, "free">, card: string) => PlanView
  "billing:cancel": () => PlanView

  /** The models an OpenAI-compatible endpoint offers (empty key: the saved one, or none). */
  "ownkey:models": (input: OwnKeyInput) => string[]
  /** Check the endpoint, key and model with one tiny request, then use them for every AI request. */
  "ownkey:save": (input: OwnKeyInput) => SettingsView
  "ownkey:clear": () => SettingsView
  /** True once after the tray asked for the own-key form (the panel takes it when it loads). */
  "ownkey:pending": () => boolean
  // Opens the connect-a-provider form: the panel switches to Answers and the form mounts there.
  "ownkey:request": () => void

  "bridge:status": () => BridgeStatus
  /** Turns the local agent bridge on or off and saves the choice; returns the status once it has settled. */
  "bridge:set-enabled": (enabled: boolean) => BridgeStatus
  /** Replaces the bridge token. Returns the bridge URL: the token itself never reaches the renderer. */
  "bridge:rotate-token": () => string
  /** The MCP client config for the running bridge (in `agentId`'s own format when given) and where mcp/server.mjs is. */
  "bridge:copy-config": (agentId?: string) => BridgeConfigSnippet

  "agents:list": () => AgentRecord[]
  /** Questions a coding agent has asked in the background, so the panel can show a timer. */
  "agents:jobs": () => BridgeJob[]
  "agents:add": (input: AgentInput) => AgentRecord
  "agents:update": (id: string, patch: Partial<AgentInput>) => AgentRecord
  /** False when there was no such agent. */
  "agents:remove": (id: string) => boolean
  /** Runs `command --version`. */
  "agents:test": (id: string) => AgentTestResult
  /** Hands the running meeting (else the last one) to one agent, or to every auto-share agent. */
  "agents:push-now": (input?: { agentId?: string }) => { delivered: string[] }
  "agents:ask": (input: { agentId: string; prompt: string }) => { text: string }
}

/** Main -> renderer push events. */
export interface EventMap {
  "session:state": SessionState
  "session:transcript": TranscriptEvent
  "session:utterance": Utterance
  "windows:state": WindowsState
  "panel:tab": PanelTab
  "settings:changed": SettingsView
  "chat:message": ChatMessage
  "chat:chunk": ChatChunk
  "chat:busy": boolean
  "chat:cleared": undefined
  "suggestions:state": SuggestionsState
  "meetings:changed": undefined
  /** Show the start-of-meeting project picker. */
  "session:pick-open": undefined
  "cloud:state": CloudState
  "plan:state": PlanState
  "billing:view": PlanView
  "update:state": UpdateState
  /** The tray asked for the own-key form. */
  "ownkey:open": undefined
  "agents:changed": undefined
  /** The requests ledger changed (a meeting was folded in, or the user edited it). */
  "requests:changed": LedgerView
  /** The voice profile, or the switch that uses it, changed. */
  "voice:changed": VoiceView
  /** A project was created, renamed, removed, or its memory changed. */
  "projects:changed": ProjectSummary[]
}

export type InvokeChannel = keyof InvokeMap
export type EventChannel = keyof EventMap

/**
 * Renderer -> main messages that never wait for a reply. Audio goes this way: a round trip
 * per 32 ms chunk would queue hundreds of promises and add jitter to the whole capture path.
 */
export interface SendMap {
  "session:audio": ArrayBuffer
}

export type SendChannel = keyof SendMap
export const SEND_CHANNELS: SendChannel[] = ["session:audio"]

export const INVOKE_CHANNELS: InvokeChannel[] = [
  "settings:get",
  "settings:update",
  "windows:state",
  "windows:show",
  "windows:hide",
  "windows:toggle",
  "windows:toggle-all",
  "panel:show",
  "panel:toggle",
  "panel:set-tab",
  "windows:fit",
  "windows:drag",
  "transcripts:reveal",
  "app:sleep",
  "app:quit",
  "app:open-logs",
  "app:log",
  "session:state",
  "session:start",
  "session:pause",
  "session:resume",
  "session:finish",
  "session:cancel",
  "session:transcript",
  "session:last-utterance",
  "chat:history",
  "chat:send",
  "chat:answer-last",
  "chat:clear",
  "chat:screenshot",
  "suggestions:state",
  "suggestions:refresh",
  "suggestions:use",
  "cloud:state",
  "cloud:link-start",
  "cloud:link-cancel",
  "cloud:unlink",
  "cloud:open-web",
  "cloud:sync-now",
  "plan:state",
  "plan:refresh",
  "plan:upgrade",
  "billing:view",
  "billing:refresh",
  "billing:sign-in-start",
  "billing:sign-in-verify",
  "billing:sign-out",
  "billing:checkout",
  "billing:cancel",
  "ownkey:models",
  "ownkey:save",
  "ownkey:clear",
  "ownkey:pending",
  "ownkey:request",
  "bridge:status",
  "bridge:set-enabled",
  "bridge:rotate-token",
  "bridge:copy-config",
  "agents:list",
  "agents:jobs",
  "agents:add",
  "agents:update",
  "agents:remove",
  "agents:test",
  "agents:push-now",
  "agents:ask",
  "requests:view",
  "requests:set-status",
  "requests:remove",
  "voice:get",
  "voice:set-enabled",
  "voice:rebuild",
  "voice:set-manual",
  "voice:update-text",
  "voice:delete",
  "projects:list",
  "projects:active",
  "projects:view",
  "projects:create",
  "projects:rename",
  "projects:remove",
  "projects:set-active",
  "projects:clear-active",
  "session:pick",
  "session:pick-pending",
  "meetings:audio",
  "meetings:reveal-audio",
  "projects:set-repos",
  "projects:set-ask-status",
  "projects:remove-ask",
  "projects:assign-meeting",
  "projects:rebuild"
]

export const EVENT_CHANNELS: EventChannel[] = [
  "session:state",
  "session:transcript",
  "session:utterance",
  "windows:state",
  "panel:tab",
  "settings:changed",
  "chat:message",
  "chat:chunk",
  "chat:busy",
  "chat:cleared",
  "suggestions:state",
  "meetings:changed",
  "session:pick-open",
  "cloud:state",
  "plan:state",
  "billing:view",
  "update:state",
  "ownkey:open",
  "agents:changed",
  "requests:changed",
  "voice:changed",
  "projects:changed"
]

/** Shape exposed on `window.api` by the preload script. */
export interface RendererApi {
  invoke<K extends InvokeChannel>(
    channel: K,
    ...args: Parameters<InvokeMap[K]>
  ): Promise<Awaited<ReturnType<InvokeMap[K]>>>
  on<K extends EventChannel>(channel: K, listener: (payload: EventMap[K]) => void): () => void
  send<K extends SendChannel>(channel: K, payload: SendMap[K]): void
  platform: string
}
