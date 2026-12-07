import type { UpdateState } from "../shared/types"
import type { Logger } from "./services/logger"

interface Deps {
  logger: Logger
  /** True while a listening session runs: an update never restarts the app in the middle of a meeting. */
  isBusy: () => boolean
  onState: (state: UpdateState) => void
}

/** Auto-update is off in this fork: its builds must never pull (or be replaced by) the upstream feed. */
export function startAutoUpdates({ logger }: Deps): void {
  logger.info("updater", "disabled in this fork")
}
