import OpenAI from "openai"
import { getLanguage, type LanguageCode, type OwnKey } from "../../shared/types"
import { describeOwnKeyError, isUnknownParamError, PLAIN_BOX, reasoningFor, stripExtras, type SecretBox } from "./ownKey"
import type { SettingsStore } from "./settings"
import { prewarmProvider, providerFetch } from "./transport"
import { RELAY_MODELS } from "../../shared/plans"
import { t } from "../../shared/i18n"

type ChatNonStream = OpenAI.Chat.ChatCompletionCreateParamsNonStreaming
type ChatStream = OpenAI.Chat.ChatCompletionCreateParamsStreaming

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

/** End-of-meeting work: accuracy matters, speed does not (contract 1.12.0, invariant 6). */
export function isNotesTask(task: LlmTask): boolean {
  return task === "report" || task === "requests"
}

/** Where a plan's answers go when the user has no key of their own (billing on, signed in). */
export interface RelayAuth {
  baseUrl: string
  token: string
}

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
  private relayClient: { signature: string; client: OpenAI } | null = null

  constructor(
    private readonly settings: Pick<SettingsStore, "get" | "deviceId" | "appVersion">,
    private readonly box: SecretBox = PLAIN_BOX,
    /**
     * A synchronous in-memory read (BillingService.relayAuth); null when billing is off or signed out.
     * Given the task, so the gate can let a finished meeting's notes through while live answers stay blocked.
     */
    private readonly relay: (task: LlmTask) => RelayAuth | null = () => null
  ) {}

  languageInstruction(code?: LanguageCode): string {
    return getLanguage(code ?? this.settings.get().outputLanguage).instruction
  }

  /** Read per request: the provider can be set or removed at any time. */
  private route(task: LlmTask): Route {
    const settings = this.settings.get()
    const own = settings.ownKey
    if (!own?.key && !own?.baseUrl) return this.relayRoute(task)
    const key = own.key ? this.box.decrypt(own.key) : ""
    const signature = `${own.baseUrl}
${key}`
    if (this.own?.signature !== signature) {
      this.own = { signature, client: this.openClient(own.baseUrl, key) }
      // A saved key only pays off once its connection is warm: start the handshake now, in the
      // background, so the first real question never waits for it.
      prewarmProvider(own.baseUrl, key)
    }
    // Live answers stay on the model the user picked; notes may use a more accurate one on the same endpoint.
    const model = isNotesTask(task) && settings.notesModel ? settings.notesModel : own.model
    return { client: this.own.client, model, headers: { "X-Meetmax-Task": task }, own }
  }

  /** The plan's relay: one map lookup and a cached client, nothing awaited (invariant 1). */
  private relayRoute(task: LlmTask): Route {
    const relay = this.relay(task)
    if (!relay) throw new Error(NO_PROVIDER)
    const baseUrl = `${relay.baseUrl.replace(/\/+$/, "")}/v1`
    const signature = `${baseUrl}\n${relay.token}`
    if (this.relayClient?.signature !== signature) {
      this.relayClient = { signature, client: this.openClient(baseUrl, relay.token) }
      prewarmProvider(baseUrl, relay.token)
    }
    const model = isNotesTask(task) ? RELAY_MODELS.accurate : RELAY_MODELS.fast
    return { client: this.relayClient.client, model, headers: { "X-Meetmax-Task": task }, own: null }
  }

  /** Open the provider connection ahead of the first question (startup, saved key, recording start). */
  prewarm(): void {
    const own = this.settings.get().ownKey
    if (!own?.key && !own?.baseUrl) {
      // Signed out, out of hours or revoked: the relay closure throws the plan's message. Warming is
      // best effort and must never take startup or "Start listening" down with it.
      let relay: RelayAuth | null = null
      try {
        relay = this.relay("answer")
      } catch {
        return
      }
      if (relay) prewarmProvider(`${relay.baseUrl.replace(/\/+$/, "")}/v1`, relay.token)
      return
    }
    prewarmProvider(own.baseUrl, own.key ? this.box.decrypt(own.key) : "")
  }

  private openClient(baseUrl: string, key: string): OpenAI {
    return new OpenAI({ apiKey: key || "none", baseURL: baseUrl, maxRetries: 1, timeout: 90_000, fetch: providerFetch })
  }

  /** Chat completion; streams through `onChunk` when provided. */
  async chat(messages: LlmMessage[], onChunk?: (delta: string) => void, task: LlmTask = "answer", signal?: AbortSignal): Promise<LlmResult> {
    const route = this.route(task)
    let params: Record<string, unknown> & { model: string; messages: LlmMessage[] } = {
      model: route.model,
      messages,
      max_tokens: maxTokensFor(task, route.model),
      ...(route.own && !this.plainModels.has(route.model) ? reasoningFor(route.model, route.own.baseUrl) : {}),
      // OpenRouter answers from whichever upstream is fastest for this request instead of its
      // default ranking. Other OpenAI-compatible endpoints ignore the extra field.
      ...(route.own && !this.plainModels.has(route.model) && /openrouter\.ai/i.test(route.own.baseUrl) ? { provider: { sort: "latency" as const, allow_fallbacks: true } } : {})
    }
    // One retry without the extra fields (reasoning, provider sort) when an endpoint rejects them as
    // unknown, so a local server never breaks on a hint it does not understand. Remembered per model.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.runChat(route, params, onChunk, signal)
      } catch (err) {
        if (attempt === 0 && route.own && isUnknownParamError(err) && Object.keys(stripExtras(params)).length < Object.keys(params).length) {
          this.plainModels.add(route.model)
          params = stripExtras(params)
          continue
        }
        throw route.own ? describeOwnKeyError(err, route.own) : markRelay(err)
      }
    }
  }

  /** Models whose endpoint rejected the reasoning/provider fields once; they are sent plain from then on. */
  private readonly plainModels = new Set<string>()

  private async runChat(route: Route, params: Record<string, unknown>, onChunk: ((delta: string) => void) | undefined, signal?: AbortSignal): Promise<LlmResult> {
    {
      if (!onChunk) {
        const res = await route.client.chat.completions.create(params as unknown as ChatNonStream, { headers: route.headers, signal })
        return { text: res.choices[0]?.message?.content ?? "", tokens: res.usage?.total_tokens ?? 0 }
      }
      const stream = await route.client.chat.completions.create(
        {
          ...params,
          stream: true,
          // Usage comes back on the last chunk so the app can count tokens. Obfuscation padding costs
          // a little latency on OpenAI streams and nothing reads it (dropped on the plain retry).
          stream_options: route.own && this.plainModels.has(route.model) ? { include_usage: true } : { include_usage: true, include_obfuscation: false }
        } as unknown as ChatStream,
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
    }
  }

  /** Describe a JPEG screenshot. */
  async vision(base64Jpeg: string, prompt: string, system?: string): Promise<LlmResult> {
    const route = this.route("vision")
    try {
      const res = await route.client.chat.completions.create(
        {
          model: route.model,
          ...(route.own ? reasoningFor(route.model, route.own.baseUrl) : {}),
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
      if (route.own && imageUnsupported(err)) {
        throw Object.assign(
          new Error(t("{model} can't read images, so it can't analyze the screen. Pick a model that accepts images under Settings → Provider.", { model: route.model })),
          { ownKey: true }
        )
      }
      throw route.own ? describeOwnKeyError(err, route.own) : markRelay(err)
    }
  }
}

/**
 * A text-only model refusing a screenshot. OpenRouter answers 404 ("no endpoints that support image
 * input") for a model that answers text fine on the same address; OpenAI-style servers answer 400
 * naming image input. Only called for the vision request.
 */
export function imageUnsupported(err: unknown): boolean {
  const status = (err as { status?: number })?.status
  const raw = (err as { error?: { message?: string } })?.error?.message ?? (err instanceof Error ? err.message : String(err))
  return status === 404 || (status === 400 && /image|vision|multimodal|image_url/i.test(raw))
}

/**
 * A ceiling on what a request may generate, so a provider never runs long after the useful words
 * have streamed. Reasoning models report their thinking inside the same budget and truncate at a
 * low ceiling, so they are left uncapped.
 */
export function maxTokensFor(task: LlmTask, model = ""): number | undefined {
  const name = model.split("/").pop() ?? model
  // Reasoning models spend the cap on thinking before the first visible word (measured: deepseek-v4.1-flash
  // returned empty answers at 900, docs/voice-match/RESEARCH.md), so they get no cap at all.
  if (/^(gpt-5|o[1-9])|deepseek|qwq|-r1\b|thinking|reasoner/i.test(name)) return undefined
  // End-of-meeting notes run once, after the call, where accuracy matters and speed does not
  // (contract 1.12.0, invariant 6). A cap there cut gpt-oss-120b's report off after DECISIONS on a
  // real meeting (its hidden reasoning shares the budget), losing every action item.
  if (isNotesTask(task)) return undefined
  switch (task) {
    case "auto":
      return 180
    case "suggest":
      return 120
    case "vision":
      return 400
    default:
      return 900
  }
}

/** Turn provider and network failures into something a person can act on. */
/** Thrown by the plan gate before any request: already worded for the user, with a way out. */
export function planBlocked(message: string): Error {
  return Object.assign(new Error(message), { ownKey: true })
}

const OUT_OF_HOURS = t("Out of AI hours. Transcription keeps working. Upgrade in Settings or connect your own key for answers.")
const PAYMENT_FAILED = t("Your last payment failed. Update your card in Settings to keep your plan.")

/** Tag an error that came from the plan's relay, so its message speaks about Meetmax AI, not a provider. */
function markRelay(err: unknown): unknown {
  if (err && typeof err === "object") (err as { relay?: boolean }).relay = true
  return err
}

const RELAY_UNREACHABLE = "Cannot reach Meetmax AI. Check your internet connection. Transcription keeps working."
const RELAY_DOWN = "Meetmax AI is not answering right now. Try again in a moment. Transcription keeps working."
const RELAY_SIGNED_OUT = "Your Meetmax sign-in has expired. Sign in again under Settings → Plan."

export function describeRelayError(err: unknown): string {
  // Errors from the provider are already worded (see describeOwnKeyError).
  if (err instanceof Error && (err as { ownKey?: boolean }).ownKey) return err.message
  const status = (err as { status?: number })?.status
  if ((err as { relay?: boolean })?.relay) {
    const text = err instanceof Error ? err.message : String(err)
    if (status === 401 || status === 403) return t(RELAY_SIGNED_OUT)
    if (status === undefined && /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|network|Connection error|timed out/i.test(text)) return t(RELAY_UNREACHABLE)
    if (status !== undefined && status >= 500) return t(RELAY_DOWN)
  }
  // The plan relay says why it refused (scripts/test-billing-server.mjs): hours or payment, never "no provider".
  if (status === 402) {
    const body = (err as { error?: { error?: string } | string })?.error
    const reason = typeof body === "string" ? body : body?.error
    if (reason === "exhausted") return OUT_OF_HOURS
    if (reason === "payment-failed") return PAYMENT_FAILED
  }
  const message = err instanceof Error ? err.message : String(err)
  if (message === NO_PROVIDER) return NO_PROVIDER
  if (status === 401 || status === 402 || (status !== undefined && status >= 500)) return NO_PROVIDER
  if (status === 429) return t("The provider is rate-limiting requests. Try again in a moment.")
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|network|Connection error/i.test(message))
    return t("Cannot reach the provider. Check your internet connection and the API address in Settings.")
  return message
}
