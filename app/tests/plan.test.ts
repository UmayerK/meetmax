import { describe, expect, it } from "vitest"
import { PlanService } from "../electron/services/plan"
import { relayIdentity } from "../electron/services/relayAuth"
import { describeRelayError } from "../electron/services/llm"

function settings(token?: string) {
  return {
    get: () => ({ cloud: token ? { token } : null }) as never,
    deviceId: () => "device1234",
    appVersion: () => "1.1.0"
  }
}

describe("relayIdentity", () => {
  it("always says which build is calling; adds the account only when one is linked", () => {
    expect(relayIdentity(settings())).toEqual({ "X-Device-Id": "device1234", "X-Meetmax-Client": "1.1.0" })
    expect(relayIdentity(settings("tok"))["X-Meetmax-Account"]).toBe("tok")
  })
})

describe("PlanService", () => {
  const withKey = (key: object | null) => ({ get: () => ({ ownKey: key }) as never })

  it("answers are available exactly when a provider is connected", async () => {
    const plan = new PlanService({ settings: withKey({ baseUrl: "https://api.openai.com/v1", model: "gpt", key: "enc" }) })
    expect((await plan.refresh()).status).toBe("own-key")
    const none = new PlanService({ settings: withKey(null) })
    expect((await none.refresh()).status).toBe("signed-out")
  })

  it("tells its listeners once, when the state changes", async () => {
    const seen: string[] = []
    const plan = new PlanService({ settings: withKey(null) })
    plan.on("state", (s) => seen.push(s.status))
    await plan.refresh()
    await plan.refresh()
    expect(seen).toEqual(["signed-out"])
    expect(plan.getState().status).toBe("signed-out")
  })

  it("opens no connections: refresh is synchronous state derivation", async () => {
    const original = globalThis.fetch
    let called = false
    globalThis.fetch = (async () => ((called = true), new Response("{}"))) as never
    try {
      await new PlanService({ settings: withKey({ baseUrl: "https://x", model: "m", key: "k" }) }).refresh()
      expect(called).toBe(false)
    } finally {
      globalThis.fetch = original
    }
  })
})

describe("describeRelayError", () => {
  // This build answers only through the user's own endpoint, so a missing or rejected provider says one thing.
  const noProvider = /Connect a provider/
  it("points at the missing provider when the key is rejected", () => {
    const wrongKey = Object.assign(new Error("401 x"), { status: 401 })
    expect(describeRelayError(wrongKey)).toMatch(noProvider)
    const unpaid = Object.assign(new Error("402 x"), { status: 402 })
    expect(describeRelayError(unpaid)).toMatch(noProvider)
    const down = Object.assign(new Error("503 x"), { status: 503 })
    expect(describeRelayError(down)).toMatch(noProvider)
  })

  it("words a rate limit as the provider's, and never as a plan", () => {
    const limited = Object.assign(new Error("429 x"), { status: 429 })
    expect(describeRelayError(limited)).toMatch(/rate-limiting/)
    expect(describeRelayError(limited)).not.toMatch(/Lite|Upgrade|Sign up|account|Daily limit/i)
  })

  it("keeps a message it does not recognise", () => {
    expect(describeRelayError(new Error("boom"))).toBe("boom")
  })
})
