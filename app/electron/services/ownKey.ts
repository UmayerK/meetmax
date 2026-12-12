import OpenAI from "openai"
import type { OwnKey, OwnKeyInput } from "../../shared/types"
import { t } from "../../shared/i18n"
import type { SettingsStore } from "./settings"

/** Keeps the API key encrypted at rest: Electron's safeStorage (the OS keychain) in the app. */
export interface SecretBox {
  encrypt(plain: string): string
  decrypt(stored: string): string
}

/** In-memory/test adapter. Production uses the guarded OS keychain implementation. */
export const PLAIN_BOX: SecretBox = { encrypt: (s) => s, decrypt: (s) => s }

/** The base URL as people paste it: with or without a trailing slash or /chat/completions. */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "")
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** The request fields that turn a model's thinking off (or as low as it goes). */
export type ReasoningParams = { reasoning_effort?: "none" | "minimal" | "low"; reasoning?: { effort?: string; enabled?: boolean; max_tokens?: number } }

interface ReasoningRule {
  /** Matched against the model name without its vendor prefix. First matching rule wins. */
  match: RegExp
  /** OpenRouter-only form: the unified `reasoning` object (https://openrouter.ai/docs/use-cases/reasoning-tokens). */
  openrouter: ReasoningParams
  /** OpenAI-compatible form for OpenAI direct, Ollama, LM Studio and vLLM; omitted when none is known. */
  direct?: ReasoningParams
}

/**
 * Thinking OFF per model family, so the first visible word is not preceded by hidden reasoning.
 * Measured in docs/plans/1.13.0/model-research.md (reasoning tokens reported by the provider):
 * - gpt-oss cannot be disabled ("Reasoning is mandatory", 400). `low` cuts first-word time ~3x.
 * - Qwen3 *-instruct-2507 / next-instruct never think; hybrid qwen3.5+ models are switched off.
 * - Gemini 2.5 takes a zero thinking budget; Gemini 3.x takes effort "none" (2.5 Pro cannot be fully off).
 * - Claude and DeepSeek chat answer without thinking unless asked, so they need no field.
 */
const REASONING_RULES: ReasoningRule[] = [
  { match: /^gpt-oss/i, openrouter: { reasoning: { effort: "low" } }, direct: { reasoning_effort: "low" } },
  { match: /^gpt-5\.\d/i, openrouter: { reasoning: { effort: "none" } }, direct: { reasoning_effort: "none" } },
  { match: /^gpt-5/i, openrouter: { reasoning: { effort: "minimal" } }, direct: { reasoning_effort: "minimal" } },
  { match: /^o[1-9]/i, openrouter: { reasoning: { effort: "low" } }, direct: { reasoning_effort: "low" } },
  { match: /^gemini-2\.5-pro/i, openrouter: { reasoning: { effort: "low" } } },
  { match: /^gemini-2\.5/i, openrouter: { reasoning: { max_tokens: 0 } } },
  { match: /^gemini-[3-9]/i, openrouter: { reasoning: { effort: "none" } } },
  // Dedicated instruct / thinking / coder variants: nothing to switch.
  { match: /^qwen3.*(instruct|thinking|coder|next|2507)/i, openrouter: {} },
  { match: /^qwen3/i, openrouter: { reasoning: { enabled: false } } },
  { match: /^deepseek-(v3\.[1-9]|v4)/i, openrouter: { reasoning: { enabled: false } } }
]

export function isOpenRouter(baseUrl?: string): boolean {
  return !!baseUrl && /(^|\/\/|\.)openrouter\.ai(\/|:|$)/i.test(baseUrl)
}

/**
 * The params that make `model` answer without (or with minimal) thinking. OpenRouter gets its unified
 * `reasoning` object; other endpoints only ever get OpenAI's `reasoning_effort`, and only for the
 * families that take it. Anything unknown gets nothing. If a provider still rejects a field, the
 * caller retries once without it (see isUnknownParamError).
 */
export function reasoningFor(model: string, baseUrl?: string): ReasoningParams {
  const name = model.split("/").pop() ?? model
  const rule = REASONING_RULES.find((r) => r.match.test(name))
  if (!rule) return {}
  return (isOpenRouter(baseUrl) ? rule.openrouter : rule.direct) ?? {}
}

/** A 400 that is about a request field the provider does not know, so one retry without extras is worth it. */
export function isUnknownParamError(err: unknown): boolean {
  const status = (err as { status?: number })?.status
  if (status !== 400 && status !== 422) return false
  const raw = (err as { error?: { message?: string } })?.error?.message ?? (err instanceof Error ? err.message : String(err))
  return /unknown|unrecognized|unsupported|not supported|unexpected|extra|additional|invalid.*(param|field|argument)|reasoning|provider|stream_options/i.test(raw)
}

/** Drop every optional request field this module or the router adds, keeping the plain chat request. */
export function stripExtras<T extends Record<string, unknown>>(params: T): T {
  const { reasoning: _r, reasoning_effort: _e, provider: _p, ...rest } = params as Record<string, unknown>
  return rest as T
}

/** A provider error in words a person can act on. Marked so the relay's wording is never applied to it. */
export function describeOwnKeyError(err: unknown, own: Pick<OwnKey, "baseUrl" | "model">): Error {
  const status = (err as { status?: number })?.status
  const host = hostOf(own.baseUrl)
  const raw = (err as { error?: { message?: string } })?.error?.message ?? (err instanceof Error ? err.message : String(err))
  const detail = raw.replace(/\s+/g, " ").slice(0, 200)
  let message: string
  if (status === 401 || status === 403) message = t("{host} rejected the API key. Check the key and try again.", { host })
  else if (status === 404) message = t("{host} answered 404: check the API address and the model name ({model}).", { host, model: own.model })
  else if (status === 429) message = t("{host} says you are over your rate limit or out of credits.", { host })
  else if (status) message = t("{host} answered with an error ({status}): {detail}", { host, status, detail })
  else message = t("Cannot reach {host}: {detail}", { host, detail })
  return Object.assign(new Error(message), { ownKey: true })
}

interface Deps {
  settings: Pick<SettingsStore, "get" | "update">
  box: SecretBox
  fetch?: typeof fetch
}

/**
 * The "use your own API key" setup: list the endpoint's models, check a choice with one tiny request,
 * save it. The key never reaches the renderer and never syncs to the account.
 */
export class OwnKeyService {
  constructor(private readonly deps: Deps) {}

  /** The key to use: the one typed now, else the saved one when the endpoint is unchanged. */
  private keyFor(input: OwnKeyInput): string {
    if (input.key.trim()) return input.key.trim()
    const saved = this.deps.settings.get().ownKey
    return saved?.key && normalizeBaseUrl(saved.baseUrl) === normalizeBaseUrl(input.baseUrl) ? this.deps.box.decrypt(saved.key) : ""
  }

  async models(input: OwnKeyInput): Promise<string[]> {
    const base = normalizeBaseUrl(input.baseUrl)
    const key = this.keyFor(input)
    const res = await (this.deps.fetch ?? fetch)(`${base}/models`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(15_000)
    })
    if (!res.ok) throw describeOwnKeyError({ status: res.status, message: await res.text().catch(() => "") }, { baseUrl: base, model: "" })
    const body = (await res.json()) as { data?: { id?: unknown }[] }
    return (body.data ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === "string")
      .sort()
  }

  /** Checks the address, key and model with a one-word request, then saves them. */
  async save(input: OwnKeyInput): Promise<void> {
    const baseUrl = normalizeBaseUrl(input.baseUrl)
    if (!/^https?:\/\/[^/]+/i.test(baseUrl)) throw new Error(t("Enter the API address, starting with https://"))
    const model = (input.model ?? "").trim()
    if (!model) throw new Error(t("Choose a model."))
    const key = this.keyFor(input)
    // Check storage before making a billable validation request. An unavailable
    // keychain must not silently persist the secret as plaintext.
    const storedKey = key ? this.deps.box.encrypt(key) : ""
    const client = new OpenAI({ apiKey: key || "none", baseURL: baseUrl, maxRetries: 0, timeout: 30_000, fetch: this.deps.fetch })
    try {
      await client.chat.completions.create({ model, messages: [{ role: "user", content: "Reply with the word OK." }], ...reasoningFor(model, baseUrl) })
    } catch (err) {
      throw describeOwnKeyError(err, { baseUrl, model })
    }
    this.deps.settings.update({ ownKey: { baseUrl, model, key: storedKey } })
  }

  clear(): void {
    this.deps.settings.update({ ownKey: null })
  }
}
