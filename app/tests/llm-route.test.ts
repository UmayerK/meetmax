import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { isNotesTask, Llm, type RelayAuth } from "../electron/services/llm"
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

  it("without a key and without a plan there is nothing to ask, and it says so", async () => {
    const llm = new Llm(settingsWith(null))
    await expect(ask(llm, "answer")).rejects.toThrow(/Connect a provider/)
  })
})
