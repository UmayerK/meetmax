import { EventEmitter } from "node:events"
import type { PlanState } from "../../shared/types"
import type { SettingsStore } from "./settings"

interface Deps {
  settings: Pick<SettingsStore, "get">
}

/**
 * What answers cost, asked of nobody. There is no server to count usage: a connected provider means answers
 * are available ("own-key"), and without one there is nothing to answer with yet ("signed-out"). Kept as a
 * service because the panel and the tray listen to it and expect it to change when the key changes.
 *
 * Events: "state" (PlanState)
 */
export class PlanService extends EventEmitter {
  private state: PlanState = { status: "unknown" }

  constructor(private readonly deps: Deps) {
    super()
  }

  getState(): PlanState {
    return this.state
  }

  start(): void {
    void this.refresh()
  }

  stop(): void {}

  /**
   * Anything that changes the provider calls this; there is no polling and no request behind it, so the
   * debounce delay callers still pass (costs are read, not fetched) is ignored.
   */
  refreshSoon(_delayMs?: number): void {
    void this.refresh()
  }

  async refresh(): Promise<PlanState> {
    this.set(this.deps.settings.get().ownKey ? { status: "own-key" } : { status: "signed-out" })
    return this.state
  }

  private set(next: PlanState): void {
    if (next.status === this.state.status) return
    this.state = next
    this.emit("state", this.state)
  }
}
