import { describe, expect, it } from "vitest"
import { isOpenRouter, isUnknownParamError, reasoningFor, stripExtras } from "../electron/services/ownKey"

const OR = "https://openrouter.ai/api/v1"

describe("reasoningFor: thinking off per model family", () => {
  it("recognises OpenRouter hosts only", () => {
    expect(isOpenRouter(OR)).toBe(true)
    expect(isOpenRouter("https://api.openai.com/v1")).toBe(false)
    expect(isOpenRouter("http://localhost:11434/v1")).toBe(false)
    expect(isOpenRouter("https://notopenrouter.ai.example.com/v1")).toBe(false)
    expect(isOpenRouter(undefined)).toBe(false)
  })

  it.each([
    ["openai/gpt-oss-120b", { reasoning: { effort: "low" } }],
    ["openai/gpt-oss-20b", { reasoning: { effort: "low" } }],
    ["openai/gpt-5-mini", { reasoning: { effort: "minimal" } }],
    ["openai/gpt-5.4-nano", { reasoning: { effort: "none" } }],
    ["openai/o4-mini", { reasoning: { effort: "low" } }],
    ["google/gemini-2.5-flash-lite", { reasoning: { max_tokens: 0 } }],
    ["google/gemini-2.5-pro", { reasoning: { effort: "low" } }],
    ["google/gemini-3.1-flash-lite", { reasoning: { effort: "none" } }],
    ["qwen/qwen3.8-flash", { reasoning: { enabled: false } }],
    ["qwen/qwen3-32b", { reasoning: { enabled: false } }],
    ["qwen/qwen3-235b-a22b-2507", {}],
    ["qwen/qwen3-30b-a3b-instruct-2507", {}],
    ["qwen/qwen3-next-80b-a3b-instruct", {}],
    ["deepseek/deepseek-v3.2", { reasoning: { enabled: false } }],
    ["deepseek/deepseek-chat", {}],
    ["anthropic/claude-haiku-5.5", {}],
    ["meta-llama/llama-4-maverick", {}],
    ["openai/gpt-4.1-mini", {}]
  ])("OpenRouter %s", (model, want) => {
    expect(reasoningFor(model, OR)).toEqual(want)
  })

  it("other endpoints only get OpenAI's reasoning_effort, never the reasoning object", () => {
    for (const base of ["https://api.openai.com/v1", "http://localhost:11434/v1", "http://127.0.0.1:1234/v1"]) {
      for (const m of ["qwen3:8b", "gemini-2.5-flash", "claude-haiku", "deepseek-v3.2", "llama3.2"]) expect(reasoningFor(m, base)).toEqual({})
    }
    expect(reasoningFor("gpt-oss:20b", "http://localhost:11434/v1")).toEqual({ reasoning_effort: "low" })
    expect(reasoningFor("gpt-5-mini", "https://api.openai.com/v1")).toEqual({ reasoning_effort: "minimal" })
    expect(reasoningFor("gpt-5.2", "https://api.openai.com/v1")).toEqual({ reasoning_effort: "none" })
  })

  it("spots a 400 about an unknown field and strips the extras", () => {
    expect(isUnknownParamError({ status: 400, error: { message: "Unknown parameter: reasoning_effort" } })).toBe(true)
    expect(isUnknownParamError({ status: 400, error: { message: "Reasoning is mandatory for this endpoint" } })).toBe(true)
    expect(isUnknownParamError({ status: 401, error: { message: "unknown" } })).toBe(false)
    expect(isUnknownParamError({ status: 400, error: { message: "context length exceeded" } })).toBe(false)
    expect(stripExtras({ model: "m", messages: [], max_tokens: 5, reasoning: {}, reasoning_effort: "low", provider: {} })).toEqual({ model: "m", messages: [], max_tokens: 5 })
  })
})
