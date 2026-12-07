import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const NOT_RUNNING =
  "Meetmax is not running, or its agent bridge is off. Open Meetmax and turn on Settings → Agents."
const BAD_TOKEN = "Meetmax rejected the bridge token. Regenerate it in Settings → Agents."

export class BridgeError extends Error {
  constructor(message, status) {
    super(message)
    this.name = "BridgeError"
    if (status !== undefined) this.status = status
  }
}

function readFileConfig(path) {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"))
    return data && typeof data === "object" ? data : {}
  } catch {
    return {}
  }
}

/** The bridge is meant to be local, so the token only ever goes to a loopback URL. */
function assertLoopback(url) {
  let host
  try {
    host = new URL(url).hostname
  } catch {
    throw new BridgeError(`The bridge URL is not valid: ${url}`)
  }
  if (host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1") return
  throw new BridgeError(
    `Refusing to send the bridge token to ${host}: the Meetmax bridge only listens on 127.0.0.1. Set MEETMAX_BRIDGE_URL to a loopback address.`
  )
}

/** Env overrides win field by field; the discovery file fills in the rest. */
export function readBridgeConfig({ env = process.env, file } = {}) {
  const path = file || env.MEETMAX_BRIDGE_FILE || join(homedir(), ".meetmax", "bridge.json")
  const needsFile = !(env.MEETMAX_BRIDGE_URL && env.MEETMAX_BRIDGE_TOKEN)
  const fromFile = needsFile ? readFileConfig(path) : {}
  const url = env.MEETMAX_BRIDGE_URL || fromFile.url
  const token = env.MEETMAX_BRIDGE_TOKEN || fromFile.token
  if (typeof url !== "string" || !url || typeof token !== "string" || !token) {
    throw new BridgeError(NOT_RUNNING)
  }
  assertLoopback(url)
  return { url, token }
}

function buildQuery(query) {
  if (!query) return ""
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue
    params.set(key, String(value))
  }
  const text = params.toString()
  return text ? `?${text}` : ""
}

function errorMessageFrom(text, status) {
  try {
    const body = JSON.parse(text)
    if (body && typeof body.error === "string" && body.error) return body.error
  } catch {
    // not JSON: fall through to the generic message
  }
  return `Meetmax bridge returned HTTP ${status}.`
}

export function createBridge({ url, token, fetchImpl = fetch, timeoutMs = 5000 }) {
  const base = String(url).replace(/\/+$/, "")

  async function request(method, path, { query, body, timeoutMs: perCall } = {}) {
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" }
    const init = { method, headers, signal: AbortSignal.timeout(perCall ?? timeoutMs) }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json"
      init.body = JSON.stringify(body)
    }

    let response
    try {
      response = await fetchImpl(`${base}${path}${buildQuery(query)}`, init)
    } catch (err) {
      if (err && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new BridgeError("Meetmax did not answer in time. Try again in a moment.")
      }
      throw new BridgeError(NOT_RUNNING)
    }

    let text
    try {
      text = await response.text()
    } catch {
      throw new BridgeError(NOT_RUNNING)
    }

    if (response.status === 401) throw new BridgeError(BAD_TOKEN, 401)
    if (!response.ok) throw new BridgeError(errorMessageFrom(text, response.status), response.status)
    try {
      return text ? JSON.parse(text) : {}
    } catch {
      throw new BridgeError("Meetmax bridge returned an unreadable response.", response.status)
    }
  }

  return {
    get: (path, options = {}) => request("GET", path, { query: options.query, timeoutMs: options.timeoutMs }),
    // `options.timeoutMs` lets slow calls such as /agents/:id/ask outlive the default
    post: (path, body, options = {}) => request("POST", path, { body: body ?? {}, timeoutMs: options.timeoutMs }),
    health: () => request("GET", "/health")
  }
}

/**
 * Bridge that re-reads the discovery file on every call, so the server can start before
 * Meetmax does and survives token regeneration.
 */
export function createLazyBridge({ env = process.env, file, fetchImpl, timeoutMs } = {}) {
  const make = () => createBridge({ ...readBridgeConfig({ env, file }), fetchImpl, timeoutMs })
  return {
    get: async (path, options) => make().get(path, options),
    post: async (path, body, options) => make().post(path, body, options),
    health: async () => make().health()
  }
}
