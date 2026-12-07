import OpenAI from "openai"
import { getLanguage, type LanguageCode, type OwnKey } from "../../shared/types"
import { describeOwnKeyError, PLAIN_BOX, reasoningFor, type SecretBox } from "./ownKey"
import type { SettingsStore } from "./settings"
import { prewarmProvider, providerFetch } from "./transport"
import { t } from "../../shared/i18n"

/** Everything that needs a model ends here when no provider is connected. */
const NO_PROVIDER = t("Connect a provider in Settings to get answers. Meetmax does not answer through its own server.")

export interface LlmMessage {
  role: "system" | "user" | "assistant"
  content: string
}

export interface LlmResult {
  text: string
  tokens: number
}

/** What a request is for: the caller picks the prompt, the user's model does the rest. */
export type LlmTask = "answer" | "auto" | "suggest" | "vision" | "report" | "requests"

interface Route {
  client: OpenAI
  model: string
  headers: Record<string, string>
  /** Set when the request goes to the user's own endpoint. */
  own: OwnKey | null
}

/**
 * Chat and vision straight to the OpenAI-compatible endpoint the user connected. There is no server in the
 * middle: without a provider there is nothing to ask, and the error says so.
 */
export class Llm {
  private own: { signature: string; client: OpenAI } | null = null

  constructor(
    private readonly settings: Pick<SettingsStore, "get" | "deviceId" | "appVersion">,
    private readonly box: SecretBox = PLAIN_BOX
  ) {}

  languageInstruction(code?: LanguageCode): string {
    return getLanguage(code ?? this.settings.get().outputLanguage).instruction
  }

  /** Read per request: the provider can be set or removed at any time. */
  private route(task: LlmTask): Route {
    const own = this.settings.get().ownKey
    if (!own?.key && !own?.baseUrl) throw new Error(NO_PROVIDER)
    const key = own.key ? this.box.decrypt(own.key) : ""
    const signature = `${own.baseUrl}
${key}`
    if (this.own?.signature !== signature) {
      this.own = { signature, client: this.openClient(own.baseUrl, key) }
      // A saved key only pays off once its connection is warm: start the handshake now, in the
      // background, so the first real question never waits for it.
      prewarmProvider(own.baseUrl, key)
    }
    return { client: this.own.client, model: own.model, headers: { "X-Meetmax-Task": task }, own }
  }

  /** Open the provider connection ahead of the first question (startup, saved key, recording start). */
  prewarm(): void {
    const own = this.settings.get().ownKey
    if (!own?.key && !own?.baseUrl) return
    prewarmProvider(own.baseUrl, own.key ? this.box.decrypt(own.key) : "")
  }

  private openClient(baseUrl: string, key: string): OpenAI {
    return new OpenAI({ apiKey: key || "none", baseURL: baseUrl, maxRetries: 1, timeout: 90_000, fetch: providerFetch })
  }

  /** Chat completion; streams through `onChunk` when provided. */
  async chat(messages: LlmMessage[], onChunk?: (delta: string) => void, task: LlmTask = "answer", signal?: AbortSignal): Promise<LlmResult> {
    const route = this.route(task)
    const params = {
      model: route.model,
      messages,
      max_tokens: maxTokensFor(task, route.model),
      ...(route.own ? reasoningFor(route.model) : {}),
      // OpenRouter answers from whichever upstream is fastest for this request instead of its
      // default ranking. Other OpenAI-compatible endpoints ignore the extra field.
      ...(route.own && /openrouter\.ai/i.test(route.own.baseUrl) ? { provider: { sort: "latency" as const, allow_fallbacks: true } } : {})
    }
    try {
      if (!onChunk) {
        const res = await route.client.chat.completions.create(params, { headers: route.headers, signal })
        return { text: res.choices[0]?.message?.content ?? "", tokens: res.usage?.total_tokens ?? 0 }
      }
      const stream = await route.client.chat.completions.create(
        {
          ...params,
          stream: true,
          // Usage comes back on the last chunk so the app can count tokens. Obfuscation padding costs
          // a little latency on OpenAI streams and nothing reads it.
          stream_options: { include_usage: true, include_obfuscation: false }
        },
        { headers: route.headers, signal }
      )
      let text = ""
      let tokens = 0
      for await (const chunk of stream) {
        const delta = chunk.choices[0]?.delta?.content
        if (delta) {
          text += delta
          onChunk(delta)
        }
        if (chunk.usage?.total_tokens) tokens = chunk.usage.total_tokens
      }
      return { text, tokens }
    } catch (err) {
      throw route.own ? describeOwnKeyError(err, route.own) : err
    }
  }

  /** Describe a JPEG screenshot. */
  async vision(base64Jpeg: string, prompt: string, system?: string): Promise<LlmResult> {
    const route = this.route("vision")
    try {
      const res = await route.client.chat.completions.create(
        {
          model: route.model,
          ...(route.own ? reasoningFor(route.model) : {}),
          messages: [
            ...(system ? [{ role: "system" as const, content: system }] : []),
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Jpeg}` } }
              ]
            }
          ]
        },
        { headers: route.headers }
      )
      return { text: res.choices[0]?.message?.content ?? "", tokens: res.usage?.total_tokens ?? 0 }
    } catch (err) {
      throw route.own ? describeOwnKeyError(err, route.own) : err
    }
  }
}

/**
 * A ceiling on what a request may generate, so a provider never runs long after the useful words
 * have streamed. Reasoning models report their thinking inside the same budget and truncate at a
 * low ceiling, so they are left uncapped.
 */
export function maxTokensFor(task: LlmTask, model = ""): number | undefined {
  const name = model.split("/").pop() ?? model
  if (/^(gpt-5|o[1-9])/i.test(name)) return undefined
  switch (task) {
    case "auto":
      return 180
    case "suggest":
      return 120
    case "vision":
      return 400
    case "report":
      return 1400
    case "requests":
      return 1200
    default:
      return 900
  }
}

/** Turn provider and network failures into something a person can act on. */
export function describeRelayError(err: unknown): string {
  // Errors from the provider are already worded (see describeOwnKeyError).
  if (err instanceof Error && (err as { ownKey?: boolean }).ownKey) return err.message
  const status = (err as { status?: number })?.status
  const message = err instanceof Error ? err.message : String(err)
  if (message === NO_PROVIDER) return NO_PROVIDER
  if (status === 401 || status === 402 || (status !== undefined && status >= 500)) return NO_PROVIDER
  if (status === 429) return t("The provider is rate-limiting requests. Try again in a moment.")
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|network|Connection error/i.test(message))
    return t("Cannot reach the provider. Check your internet connection and the API address in Settings.")
  return message
}
