import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { BridgeError, createBridge, createLazyBridge, readBridgeConfig } from "../bridge-client.mjs"

const dir = mkdtempSync(join(tmpdir(), "meetmax-bridge-test-"))
after(() => rmSync(dir, { recursive: true, force: true }))

const NOT_RUNNING = "Meetmax is not running, or its agent bridge is off. Open Meetmax and turn on Settings → Agents."
const BAD_TOKEN = "Meetmax rejected the bridge token. Regenerate it in Settings → Agents."

function bridgeFile(contents) {
  const file = join(dir, `bridge-${Math.random().toString(16).slice(2)}.json`)
  writeFileSync(file, JSON.stringify(contents))
  return file
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function recordingFetch(respond) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return respond(url, init)
  }
  return { fetchImpl, calls }
}

describe("readBridgeConfig", () => {
  test("reads url and token from the discovery file, ignoring extra fields", () => {
    const file = bridgeFile({ url: "http://127.0.0.1:47913", token: "abc123", app: "meetmax", version: "1.4.0", pid: 42 })
    assert.deepEqual(readBridgeConfig({ env: {}, file }), { url: "http://127.0.0.1:47913", token: "abc123" })
  })

  test("uses MEETMAX_BRIDGE_FILE when no explicit file is given", () => {
    const file = bridgeFile({ url: "http://127.0.0.1:1", token: "from-env-file" })
    assert.deepEqual(readBridgeConfig({ env: { MEETMAX_BRIDGE_FILE: file } }), {
      url: "http://127.0.0.1:1",
      token: "from-env-file"
    })
  })

  test("env overrides beat the file", () => {
    const file = bridgeFile({ url: "http://127.0.0.1:1", token: "file-token" })
    const env = { MEETMAX_BRIDGE_URL: "http://127.0.0.1:2", MEETMAX_BRIDGE_TOKEN: "env-token" }
    assert.deepEqual(readBridgeConfig({ env, file }), { url: "http://127.0.0.1:2", token: "env-token" })
  })

  test("a single env override is merged with the file", () => {
    const file = bridgeFile({ url: "http://127.0.0.1:1", token: "file-token" })
    assert.deepEqual(readBridgeConfig({ env: { MEETMAX_BRIDGE_TOKEN: "env-token" }, file }), {
      url: "http://127.0.0.1:1",
      token: "env-token"
    })
  })

  test("refuses to send the token anywhere but loopback", () => {
    const file = bridgeFile({ url: "http://127.0.0.1:1", token: "tok" })
    for (const url of ["http://example.com:47913", "https://10.0.0.5:47913", "http://0.0.0.0:47913"]) {
      assert.throws(() => readBridgeConfig({ env: { MEETMAX_BRIDGE_URL: url }, file }), /only listens on 127\.0\.0\.1/)
    }
    for (const url of ["http://localhost:1", "http://127.0.0.1:1", "http://[::1]:1"]) {
      assert.equal(readBridgeConfig({ env: { MEETMAX_BRIDGE_URL: url }, file }).url, url)
    }
  })

  test("a missing file gives the friendly not-running error", () => {
    assert.throws(
      () => readBridgeConfig({ env: {}, file: join(dir, "does-not-exist.json") }),
      (err) => err instanceof BridgeError && err.message === NOT_RUNNING
    )
  })

  test("a corrupt or incomplete file gives the same friendly error", () => {
    const corrupt = join(dir, "corrupt.json")
    writeFileSync(corrupt, "{not json")
    assert.throws(() => readBridgeConfig({ env: {}, file: corrupt }), { message: NOT_RUNNING })
    const partial = bridgeFile({ url: "http://127.0.0.1:1" })
    assert.throws(() => readBridgeConfig({ env: {}, file: partial }), { message: NOT_RUNNING })
  })
})

describe("createBridge", () => {
  const base = { url: "http://127.0.0.1:47913", token: "secret-token" }

  test("get sends the bearer token and parses JSON", async () => {
    const { fetchImpl, calls } = recordingFetch(() => json({ app: "meetmax", agents: 2 }))
    const bridge = createBridge({ ...base, fetchImpl })
    assert.deepEqual(await bridge.get("/health"), { app: "meetmax", agents: 2 })
    assert.equal(calls[0].url, "http://127.0.0.1:47913/health")
    assert.equal(calls[0].init.method, "GET")
    assert.equal(calls[0].init.headers.Authorization, "Bearer secret-token")
  })

  test("health() hits /health", async () => {
    const { fetchImpl, calls } = recordingFetch(() => json({ app: "meetmax" }))
    await createBridge({ ...base, fetchImpl }).health()
    assert.equal(calls[0].url, "http://127.0.0.1:47913/health")
  })

  test("post sends a JSON body with a content type", async () => {
    const { fetchImpl, calls } = recordingFetch(() => json({ text: "hi" }))
    const result = await createBridge({ ...base, fetchImpl }).post("/agents/a1/ask", { prompt: "hello" })
    assert.deepEqual(result, { text: "hi" })
    assert.equal(calls[0].init.method, "POST")
    assert.equal(calls[0].init.headers["Content-Type"], "application/json")
    assert.deepEqual(JSON.parse(calls[0].init.body), { prompt: "hello" })
  })

  test("builds query strings with URLSearchParams and skips empty values", async () => {
    const { fetchImpl, calls } = recordingFetch(() => json({ meetings: [] }))
    const bridge = createBridge({ ...base, fetchImpl })
    await bridge.get("/meetings", { query: { q: "a b&c", limit: 5, skip: undefined, empty: "" } })
    assert.equal(calls[0].url, "http://127.0.0.1:47913/meetings?q=a+b%26c&limit=5")
    await bridge.get("/meetings", { query: {} })
    assert.equal(calls[1].url, "http://127.0.0.1:47913/meetings")
  })

  test("trailing slashes on the base url are tolerated", async () => {
    const { fetchImpl, calls } = recordingFetch(() => json({}))
    await createBridge({ url: "http://127.0.0.1:47913/", token: "t", fetchImpl }).get("/health")
    assert.equal(calls[0].url, "http://127.0.0.1:47913/health")
  })

  test("401 maps to the token message with status", async () => {
    const { fetchImpl } = recordingFetch(() => json({ error: "bad token" }, 401))
    await assert.rejects(createBridge({ ...base, fetchImpl }).get("/health"), (err) => {
      assert.ok(err instanceof BridgeError)
      assert.equal(err.message, BAD_TOKEN)
      assert.equal(err.status, 401)
      return true
    })
  })

  test("other non-2xx responses surface the bridge's error text and status", async () => {
    const { fetchImpl } = recordingFetch(() => json({ error: "No meeting yet" }, 404))
    await assert.rejects(createBridge({ ...base, fetchImpl }).get("/meeting/last"), (err) => {
      assert.ok(err instanceof BridgeError)
      assert.equal(err.message, "No meeting yet")
      assert.equal(err.status, 404)
      return true
    })
  })

  test("a non-JSON error body falls back to a generic message", async () => {
    const { fetchImpl } = recordingFetch(() => new Response("<html>oops</html>", { status: 502 }))
    await assert.rejects(createBridge({ ...base, fetchImpl }).get("/health"), {
      message: "Meetmax bridge returned HTTP 502.",
      status: 502
    })
  })

  test("network errors map to the not-running message", async () => {
    const fetchImpl = async () => {
      throw new TypeError("fetch failed")
    }
    await assert.rejects(createBridge({ ...base, fetchImpl }).get("/health"), (err) => {
      assert.ok(err instanceof BridgeError)
      assert.equal(err.message, NOT_RUNNING)
      return true
    })
  })

  test("errors never contain the token", async () => {
    const fetchImpl = async () => {
      throw new TypeError("fetch failed for Bearer secret-token")
    }
    await assert.rejects(createBridge({ ...base, fetchImpl }).get("/health"), (err) => {
      assert.ok(!err.message.includes("secret-token"))
      return true
    })
  })

  test("a request that exceeds the timeout fails with a BridgeError", async () => {
    // AbortSignal.timeout() unrefs its timer, so a fetch that just waits for "abort" leaves the
    // event loop empty and node:test cancels the pending promise. Hold the loop open with a
    // ref'd timer, clear it on abort, and fail loudly if the bridge timeout never fires.
    const fetchImpl = (_url, init) =>
      new Promise((_resolve, reject) => {
        let settled = false
        const fail = (reason) => {
          if (settled) return
          settled = true
          clearTimeout(watchdog)
          reject(reason)
        }
        const watchdog = setTimeout(
          () => fail(new Error("bridge timeout never fired: the request was still pending after 5s")),
          5000
        )
        if (init.signal.aborted) return fail(init.signal.reason)
        init.signal.addEventListener("abort", () => fail(init.signal.reason), { once: true })
      })
    await assert.rejects(createBridge({ ...base, fetchImpl, timeoutMs: 20 }).get("/health"), (err) => {
      assert.ok(err instanceof BridgeError)
      assert.match(err.message, /did not answer in time/)
      return true
    })
  })
})

describe("createLazyBridge", () => {
  test("re-reads the discovery file on every call", async () => {
    const file = join(dir, "lazy.json")
    const { fetchImpl, calls } = recordingFetch(() => json({ ok: true }))
    const bridge = createLazyBridge({ env: {}, file, fetchImpl })

    await assert.rejects(bridge.get("/health"), { message: NOT_RUNNING })

    writeFileSync(file, JSON.stringify({ url: "http://127.0.0.1:9", token: "one" }))
    await bridge.get("/health")
    writeFileSync(file, JSON.stringify({ url: "http://127.0.0.1:9", token: "two" }))
    await bridge.get("/health")

    assert.equal(calls[0].init.headers.Authorization, "Bearer one")
    assert.equal(calls[1].init.headers.Authorization, "Bearer two")
  })
})
