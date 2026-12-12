import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { loadTools } from "../server.mjs"
import { NOT_SHARED, voiceProfileTool } from "../tools/voice.mjs"

const ctx = (get) => ({ bridge: { get } })
const httpError = (status, message = "nope") => Object.assign(new Error(message), { status })

describe("meetmax_voice_profile", () => {
  test("returns the profile only when the bridge says it is shared", async () => {
    const calls = []
    const out = await voiceProfileTool.handler({}, ctx(async (path) => (calls.push(path), { shared: true, profile: "Short sentences, starts with 'yeah so'." })))
    assert.deepEqual(calls, ["/voice"])
    assert.equal(out.shared, true)
    assert.match(out.text, /How the user talks/)
    assert.match(out.text, /yeah so/)
  })

  test("sharing off: says so and carries no profile text", async () => {
    const out = await voiceProfileTool.handler({}, ctx(async () => ({ shared: false })))
    assert.equal(out.shared, false)
    assert.equal(out.text, NOT_SHARED)
  })

  test("a shared flag with an empty profile is treated as not shared", async () => {
    const out = await voiceProfileTool.handler({}, ctx(async () => ({ shared: true, profile: "  " })))
    assert.equal(out.text, NOT_SHARED)
  })

  test("an older app without the route answers softly; other errors surface", async () => {
    assert.match((await voiceProfileTool.handler({}, ctx(async () => { throw httpError(503) }))).text, /not available/)
    await assert.rejects(() => voiceProfileTool.handler({}, ctx(async () => { throw httpError(500, "boom") })), /boom/)
  })

  test("the server loads it from mcp/tools", async () => {
    const names = (await loadTools()).map((t) => t.name)
    assert.ok(names.includes("meetmax_voice_profile"))
  })
})
