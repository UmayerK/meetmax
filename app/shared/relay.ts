/**
 * Optional cloud transcription. The app can send audio to an HTTP relay that
 * holds the provider key, instead of transcribing on this computer.
 *
 * There is no relay built into this app: set MEETMAX_RELAY_URL (for example
 * http://127.0.0.1:8090, while developing one) to switch cloud transcription
 * on. With no relay configured, every session stays on this computer.
 */
export const RELAY_URL = process.env.MEETMAX_RELAY_URL ?? ""

export function relayHttpUrl(base?: string): string {
  return (base || RELAY_URL).replace(/\/+$/, "")
}

export function relayWsUrl(base?: string): string {
  return relayHttpUrl(base).replace(/^http/, "ws")
}
