/**
 * Types for the account the app used to sync with. Accounts are gone (cloud.ts is inert), but the shapes stay
 * so stored settings and older renderers keep type-checking.
 */
export interface CloudAccount {
  url: string
  /** The device's own token (revoked when the device is unlinked); never shown in the UI. */
  token: string
  userId: string
  email: string
  name?: string
  linkedAt: number
}

export type CloudStatus = "off" | "linking" | "online" | "offline" | "error"

export interface CloudState {
  status: CloudStatus
  email?: string
  /** While linking: the code the user must see in the browser. */
  code?: string
  linkUrl?: string
  lastSync?: number
  error?: string
}

/** Keys of Settings that follow the account across devices. */
export const CLOUD_SETTING_KEYS = [
  "outputLanguage",
  "audioLanguage",
  "audioSource",
  "autoAnswer",
  "answerLength",
  "stealth",
  "autoLaunch",
  "shortcuts",
  "suggestions",
  "transcriptionEngine"
] as const
export type CloudSettingKey = (typeof CLOUD_SETTING_KEYS)[number]
