import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { prewarmProvider, providerFetch } from "../electron/services/transport"

/**
 * The point of the shared transport is that a second question costs no new TCP/TLS handshake.
 * These tests assert that on a real socket: the server counts connections, not requests.
 */
let server: http.Server
let base = ""
let connections = 0
const paths: string[] = []
const auths: (string | undefined)[] = []

beforeAll(async () => {
  server = http.createServer((req, res) => {
    paths.push(req.url ?? "")
    auths.push(req.headers.authorization)
    req.resume()
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ data: [] }))
    })
  })
  server.on("connection", () => connections++)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`
})
afterAll(() => server.close())

describe("provider transport", () => {
  it("reuses one connection across sequential requests", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await providerFetch(`${base}models`)
      await res.text() // a socket returns to the pool only once its body is read
    }
    expect(paths.filter((p) => p === "/v1/models")).toHaveLength(3)
    expect(connections).toBe(1)
  })

  it("warms the endpoint in the background, with the key, and never throws", async () => {
    paths.length = 0
    auths.length = 0
    prewarmProvider(base, "sk-warm")
    await new Promise((r) => setTimeout(r, 300))
    expect(paths).toContain("/v1/models")
    expect(auths[0]).toBe("Bearer sk-warm")
    // A dead endpoint is not a crash: the first real question reports the failure instead.
    expect(() => prewarmProvider("http://127.0.0.1:1/v1", "k")).not.toThrow()
    expect(() => prewarmProvider("not a url", "k")).not.toThrow()
  })
})
