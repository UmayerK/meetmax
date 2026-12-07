import { Agent, fetch as undiciFetch } from "undici"

/**
 * HTTP transport for the user's model endpoint.
 *
 * A fresh TLS handshake costs a whole round trip before the request even leaves the machine, and
 * Meetmax asks a question every few seconds during a meeting. One long-lived agent keeps the
 * connection warm for two minutes between questions, so the next answer starts at the provider
 * rather than at the handshake. Node's default dispatcher closes an idle socket after four
 * seconds, which is shorter than a typical gap between questions.
 */
const agent = new Agent({
  keepAliveTimeout: 120_000,
  keepAliveMaxTimeout: 120_000,
  // A queue depth of one makes undici open a second socket whenever the pooled one is still
  // busy settling, which costs exactly the handshake this file exists to avoid.
  connections: 4,
  pipelining: 10,
  connect: { timeout: 10_000 }
})

/** Drop-in `fetch` for the OpenAI SDK that uses the warm pool. */
export const providerFetch: typeof fetch = (input, init) =>
  undiciFetch(input as never, Object.assign({}, init, { dispatcher: agent }) as never) as unknown as Promise<Response>

/**
 * Open a connection (DNS + TCP + TLS) before it is needed: at startup, when a key is saved, and
 * when a recording starts. Fire and forget — a provider that answers slowly or not at all must
 * never delay the app.
 */
export function prewarmProvider(baseURL: string, key: string): void {
  let url: URL
  try {
    url = new URL("models", baseURL.endsWith("/") ? baseURL : `${baseURL}/`)
  } catch {
    return
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8_000)
  timer.unref?.()
  void providerFetch(url, {
    method: "GET",
    headers: key ? { authorization: `Bearer ${key}` } : {},
    signal: controller.signal
  })
    .then((res) => res.body?.cancel())
    .catch(() => {})
    .finally(() => clearTimeout(timer))
}

export function closeProviderConnections(): void {
  void agent.close()
}
