import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { describeRelayError, imageUnsupported, isNotesTask, Llm, maxTokensFor, planBlocked, type RelayAuth } from "../electron/services/llm"
import { RELAY_MODELS } from "../shared/plans"

/** What the endpoint saw: model and bearer per request, so routing is asserted on the wire. */
const seen: { url: string; model: string; auth: string | undefined }[] = []
let server: http.Server
let base = ""

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (d) => (body += d))
    req.on("end", () => {
      const json = body ? JSON.parse(body) : {}
      // The connection prewarm (GET /models) is expected; only completions carry a routing decision.
      if (req.url?.endsWith("/chat/completions")) seen.push({ url: req.url, model: json.model, auth: req.headers.authorization })
      // A text-only model asked to read a screenshot, the way OpenRouter refuses it.
      if (req.url?.endsWith("/chat/completions") && json.model === "text-only" && JSON.stringify(json.messages).includes("image_url")) {
        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: "No endpoints found that support image input", code: 404 } }))
        return
      }
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 3 } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => server.close())

const settingsWith = (ownKey: object | null, notesModel = "") => ({
  get: () => ({ ownKey, notesModel, outputLanguage: "en" }) as never,
  deviceId: () => "device1234",
  appVersion: () => "1.12.0"
})
const ask = (llm: Llm, task: Parameters<Llm["chat"]>[2]) => llm.chat([{ role: "user", content: "hi" }], undefined, task)

describe("Llm routing (plans + notes model)", () => {
  it("classifies only the end-of-meeting tasks as notes", () => {
    expect(["report", "requests"].every((t) => isNotesTask(t as never))).toBe(true)
    expect(["answer", "auto", "suggest", "vision"].some((t) => isNotesTask(t as never))).toBe(false)
  })

  it("own key without a notes model uses the answer model for everything (today's behaviour)", async () => {
    seen.length = 0
    const llm = new Llm(settingsWith({ baseUrl: `${base}/v1`, model: "fast-1", key: "sk-own" }))
    await ask(llm, "answer")
    await ask(llm, "report")
    expect(seen.map((s) => s.model)).toEqual(["fast-1", "fast-1"])
    expect(seen.every((s) => s.auth === "Bearer sk-own")).toBe(true)
  })

  it("own key with a notes model sends notes to it and keeps live answers on the fast one", async () => {
    seen.length = 0
    const llm = new Llm(settingsWith({ baseUrl: `${base}/v1`, model: "fast-1", key: "sk-own" }, "accurate-1"))
    for (const t of ["answer", "auto", "suggest", "report", "requests"] as const) await ask(llm, t)
    expect(seen.map((s) => s.model)).toEqual(["fast-1", "fast-1", "fast-1", "accurate-1", "accurate-1"])
  })

  it("an own key always wins over the relay: own-key users are never routed through a plan", async () => {
    seen.length = 0
    const relay = (): RelayAuth => ({ baseUrl: base, token: "plan-token" })
    const llm = new Llm(settingsWith({ baseUrl: `${base}/v1`, model: "fast-1", key: "sk-own" }), undefined, relay)
    await ask(llm, "answer")
    expect(seen[0].auth).toBe("Bearer sk-own")
  })

  it("without a key, a signed-in plan answers through the relay with the task's relay model", async () => {
    seen.length = 0
    const relay = (): RelayAuth => ({ baseUrl: base, token: "plan-token" })
    const llm = new Llm(settingsWith(null), undefined, relay)
    await ask(llm, "answer")
    await ask(llm, "report")
    expect(seen.map((s) => [s.url, s.model, s.auth])).toEqual([
      ["/v1/chat/completions", RELAY_MODELS.fast, "Bearer plan-token"],
      ["/v1/chat/completions", RELAY_MODELS.accurate, "Bearer plan-token"]
    ])
  })

  it("reasoning models get no token cap; ordinary models keep theirs", () => {
    expect(maxTokensFor("answer", "deepseek/deepseek-v4.1-flash")).toBeUndefined()
    expect(maxTokensFor("report", "openai/o3-mini")).toBeUndefined()
    expect(maxTokensFor("answer", "openai/gpt-oss-120b")).toBe(900)
    // End-of-meeting notes are never capped: a cap truncated gpt-oss-120b reports on a real meeting.
    expect(maxTokensFor("report", "anthropic/claude-sonnet-5.5")).toBeUndefined()
    expect(maxTokensFor("report", "openai/gpt-oss-120b")).toBeUndefined()
    expect(maxTokensFor("requests", "openai/gpt-oss-120b")).toBeUndefined()
    expect(maxTokensFor("auto", "openai/gpt-oss-120b")).toBe(180)
  })

  it("the plan gate's message reaches the user as written, and relay refusals say why", () => {
    expect(describeRelayError(planBlocked("Out of hours, upgrade."))).toBe("Out of hours, upgrade.")
    expect(describeRelayError(Object.assign(new Error("402"), { status: 402, error: { error: "exhausted" } }))).toMatch(/Out of AI hours/)
    expect(describeRelayError(Object.assign(new Error("402"), { status: 402, error: { error: "payment-failed" } }))).toMatch(/payment failed/)
  })

  it("a relay that cannot be reached or fails says so in plan words, never 'the API address in Settings'", async () => {
    const llm = new Llm(settingsWith(null), undefined, () => ({ baseUrl: "http://127.0.0.1:9", token: "t" }) as RelayAuth)
    const err = await llm.chat([{ role: "user", content: "hi" }]).catch((e: unknown) => e)
    expect(describeRelayError(err)).toMatch(/Cannot reach Meetmax AI/)
    expect(describeRelayError(err)).not.toMatch(/API address/)
    const down = Object.assign(new Error("503"), { status: 503, relay: true })
    expect(describeRelayError(down)).toMatch(/not answering right now/)
    expect(describeRelayError(Object.assign(new Error("401"), { status: 401, relay: true }))).toMatch(/Sign in again/)
  })

  it("a blocked plan stops the request before anything is sent", async () => {
    seen.length = 0
    const llm = new Llm(settingsWith(null), undefined, () => {
      throw planBlocked("Out of AI hours.")
    })
    await expect(ask(llm, "answer")).rejects.toThrow("Out of AI hours.")
    expect(seen).toHaveLength(0)
  })

  it("prewarm with a blocked plan does nothing and never throws (startup and Start listening call it)", () => {
    seen.length = 0
    const llm = new Llm(settingsWith(null), undefined, () => {
      throw planBlocked("Sign in under Settings → Plan to get answers.")
    })
    expect(() => llm.prewarm()).not.toThrow()
    expect(seen).toHaveLength(0)
  })

  it("analyze screen on a text-only model says the model can't read images, not '404, check the address'", async () => {
    const llm = new Llm(settingsWith({ baseUrl: `${base}/v1`, model: "text-only", key: "sk-own" }))
    await expect(llm.vision("aGk=", "what is on screen?")).rejects.toThrow(/text-only can't read images/)
    expect(imageUnsupported({ status: 400, error: { message: "image input is not supported" } })).toBe(true)
    expect(imageUnsupported({ status: 400, error: { message: "bad request" } })).toBe(false)
    expect(imageUnsupported({ status: 401 })).toBe(false)
  })

  it("without a key and without a plan there is nothing to ask, and it says so", async () => {
    const llm = new Llm(settingsWith(null))
    await expect(ask(llm, "answer")).rejects.toThrow(/Connect a provider/)
  })
})

describe("Llm drops reasoning fields an endpoint rejects", () => {
  const bodies: Record<string, unknown>[] = []
  let strict: http.Server
  let strictBase = ""
  beforeAll(async () => {
    strict = http.createServer((req, res) => {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", () => {
        if (!req.url?.endsWith("/chat/completions")) {
          res.writeHead(200, { "Content-Type": "application/json" })
          return res.end("{}")
        }
        const json = JSON.parse(body)
        bodies.push(json)
        if ("reasoning_effort" in json) {
          res.writeHead(400, { "Content-Type": "application/json" })
          return res.end(JSON.stringify({ error: { message: "Unknown parameter: reasoning_effort", code: 400 } }))
        }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 3 } }))
      })
    })
    await new Promise<void>((resolve) => strict.listen(0, "127.0.0.1", resolve))
    strictBase = `http://127.0.0.1:${(strict.address() as AddressInfo).port}`
  })
  afterAll(() => strict.close())

  it("retries once without the field, then remembers it for that model", async () => {
    bodies.length = 0
    const llm = new Llm(settingsWith({ baseUrl: `${strictBase}/v1`, model: "gpt-oss-20b", key: "sk-own" }))
    expect((await ask(llm, "answer")).text).toBe("ok")
    expect(bodies).toHaveLength(2)
    expect(bodies[0].reasoning_effort).toBe("low")
    expect("reasoning_effort" in bodies[1]).toBe(false)
    await ask(llm, "answer")
    expect(bodies).toHaveLength(3)
    expect("reasoning_effort" in bodies[2]).toBe(false)
  })

  it("never sends OpenRouter's reasoning object to another host", async () => {
    bodies.length = 0
    const llm = new Llm(settingsWith({ baseUrl: `${strictBase}/v1`, model: "qwen/qwen3.8-flash", key: "sk-own" }))
    await ask(llm, "answer")
    expect(bodies).toHaveLength(1)
    expect("reasoning" in bodies[0]).toBe(false)
    expect("provider" in bodies[0]).toBe(false)
  })
})
