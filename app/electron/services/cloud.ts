import { EventEmitter } from "node:events"
import type { MeetingStore } from "./meetings"
import type { SettingsStore } from "./settings"
import type { CloudAccount, CloudState } from "../../shared/cloud"

/**
 * Accounts are gone. Answers come from a provider the user connects, meetings live on this computer, and
 * nothing is uploaded anywhere. This class keeps the shape the rest of the app talks to, so anything that
 * still asks about an account gets a calm "off" instead of an error. It opens no connections.
 *
 * Events: "state" (CloudState) — emitted once on start, never after.
 */
interface Deps {
  settings: SettingsStore
  meetings: MeetingStore
  appVersion: string
  openExternal: (url: string) => Promise<void>
}

export class CloudSync extends EventEmitter {
  private readonly offState: CloudState = { status: "off" }

  constructor(deps: Deps) {
    super()
    // Nothing to subscribe to: the stores are deliberately left untouched.
    void deps
  }

  /** The account this computer was linked to before accounts were removed. */
  account(): CloudAccount | null {
    return null
  }

  state(): CloudState {
    return this.offState
  }

  async start(): Promise<void> {
    this.emit("state", this.offState)
  }

  stop(): void {}

  linkStart(): CloudState {
    return this.offState
  }

  linkCancel(): CloudState {
    return this.offState
  }

  async unlink(): Promise<CloudState> {
    return this.offState
  }

  async syncNow(): Promise<CloudState> {
    return this.offState
  }

  /** There is no web dashboard to open. */
  async openWeb(_page?: string): Promise<void> {}
}
