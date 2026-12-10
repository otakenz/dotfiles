import { afterEach, describe, expect, test } from "bun:test"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { startBridge, tokenMatches } from "./bridge.ts"

describe("tokenMatches", () => {
  test("never matches when no token is configured", () => {
    expect(tokenMatches("Bearer ", "")).toBe(false)
    expect(tokenMatches(undefined, "")).toBe(false)
  })

  test("matches only the exact bearer token", () => {
    expect(tokenMatches("Bearer abc", "abc")).toBe(true)
    expect(tokenMatches("Bearer abd", "abc")).toBe(false)
    expect(tokenMatches("abc", "abc")).toBe(false)
  })
})

describe("quota bridge server", () => {
  const servers: Server[] = []
  afterEach(() => {
    servers.splice(0).forEach((server) => server.close())
  })

  async function listen(server: Server): Promise<number> {
    servers.push(server)
    if (!server.listening) await new Promise((resolve) => server.once("listening", resolve))
    return (server.address() as AddressInfo).port
  }

  // Mirrors the real gateway replies, including the fields the bridge must not pass on.
  const budgetOK = { user_id: "me", spend: 50, max_budget: 200, pct_used: 25, budget_reset_at: null }
  const costOK = {
    key_prefix: "secret-prefix",
    from: "2026-12-03T06:15:41Z",
    to: "2026-12-10T06:15:41Z",
    input_tokens: 1125307,
    output_tokens: 100919,
    cost_usd: 41.2,
    request_count: 312,
    currency: "USD",
  }
  const platformDown = { error: { code: "platform_error", message: "platform error 503" } }
  type Reply = [number, unknown]

  async function setup(options: { authorization?: string | undefined; cacheMs?: number } = {}) {
    const upstream = {
      calls: 0,
      authorization: [] as (string | undefined)[],
      budget: [200, budgetOK] as Reply,
      cost: [200, costOK] as Reply,
    }
    const clock = { now: Date.parse("2026-12-10T14:00:00Z") }
    const gateway = createServer((request, response) => {
      upstream.calls++
      upstream.authorization.push(request.headers.authorization)
      const [status, body] = request.url?.startsWith("/v1/budget/status") ? upstream.budget : upstream.cost
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(body))
    }).listen(0, "127.0.0.1")
    const gatewayPort = await listen(gateway)
    const bridge = startBridge(0, {
      baseURL: `http://127.0.0.1:${gatewayPort}`,
      userID: "me",
      token: "bridge-token",
      getAuthorization: async () => ("authorization" in options ? options.authorization : "Bearer gateway-key"),
      cacheMs: options.cacheMs ?? 0,
      now: () => clock.now,
    })
    const port = await listen(bridge)
    const url = `http://127.0.0.1:${port}/quota`
    const get = async () => {
      const response = await fetch(url, { headers: { Authorization: "Bearer bridge-token" } })
      return { status: response.status, text: await response.text() }
    }
    return { upstream, clock, url, get }
  }

  const budgetRow = { kind: "percent", name: "Budget", resultType: "budget", label: "Budget:", percentRemaining: 75 }
  const spendRow = { kind: "value", name: "Spend 7d", resultType: "spend", label: "7d spend:", value: "$41.20" }
  const statusRow = (value: string) => ({ kind: "value", name: "Status", resultType: "status", label: "Status:", value })

  test("rejects every request when no bridge token is configured", async () => {
    const bridge = startBridge(0, {
      baseURL: "http://127.0.0.1:9",
      userID: "me",
      token: "",
      getAuthorization: async () => "Bearer gateway-key",
    })
    const port = await listen(bridge)
    const url = `http://127.0.0.1:${port}/quota`
    expect((await fetch(url, { headers: { Authorization: "Bearer " } })).status).toBe(401)
    expect((await fetch(url, { headers: { Authorization: "Bearer gateway-key" } })).status).toBe(401)
  })

  test("rejects requests without the bridge token", async () => {
    const { upstream, url } = await setup()
    expect((await fetch(url)).status).toBe(401)
    expect((await fetch(url, { headers: { Authorization: "Bearer gateway-key" } })).status).toBe(401)
    expect(upstream.calls).toBe(0)
  })

  test("rejects foreign Host headers (DNS rebinding)", async () => {
    const { upstream, url } = await setup()
    const { request } = await import("node:http")
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(url, { headers: { Host: "evil.example", Authorization: "Bearer bridge-token" } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on("error", reject)
      req.end()
    })
    expect(status).toBe(403)
    expect(upstream.calls).toBe(0)
  })

  test("serves budget and 7d spend as quota-v1 rows without gateway metadata", async () => {
    const { upstream, get } = await setup()
    const { status, text } = await get()
    expect(status).toBe(200)
    expect(JSON.parse(text)).toEqual({ version: "quota-v1", entries: [budgetRow, spendRow] })
    expect(text).not.toContain("secret-prefix")
    expect(upstream.authorization).toEqual(["Bearer gateway-key", "Bearer gateway-key"])
  })

  test("caches upstream calls", async () => {
    const { upstream, get } = await setup({ cacheMs: 60_000 })
    await get()
    await get()
    expect(upstream.calls).toBe(2)
  })

  test("keeps the 7d spend row and shows the error when the budget platform is down", async () => {
    const { upstream, get } = await setup()
    upstream.budget = [502, platformDown]
    const { status, text } = await get()
    expect(status).toBe(200)
    expect(JSON.parse(text).entries).toEqual([spendRow, statusRow("budget unavailable (gateway 502)")])
  })

  test("keeps the last good budget and says how old it is", async () => {
    const { upstream, clock, get } = await setup()
    await get()
    upstream.budget = [502, platformDown]
    clock.now += 12 * 60_000
    expect(JSON.parse((await get()).text).entries).toEqual([
      budgetRow,
      spendRow,
      statusRow("budget from 12m ago (gateway 502)"),
    ])
    clock.now += 3 * 60 * 60_000
    expect(JSON.parse((await get()).text).entries[2]).toEqual(statusRow("budget from 3h ago (gateway 502)"))
  })

  test("drops the status row once the gateway answers again", async () => {
    const { upstream, get } = await setup()
    upstream.budget = [502, platformDown]
    await get()
    upstream.budget = [200, budgetOK]
    expect(JSON.parse((await get()).text).entries).toEqual([budgetRow, spendRow])
  })

  test("shows both errors when nothing is known", async () => {
    const { upstream, get } = await setup()
    upstream.budget = [502, platformDown]
    upstream.cost = [401, { error: { code: "invalid_key" } }]
    expect(JSON.parse((await get()).text).entries).toEqual([
      statusRow("budget unavailable (gateway 502); 7d spend unavailable (gateway 401)"),
    ])
  })

  test("treats a budget reply without a positive max_budget as an error", async () => {
    const { upstream, get } = await setup()
    upstream.budget = [200, { ...budgetOK, max_budget: 0 }]
    expect(JSON.parse((await get()).text).entries).toEqual([spendRow, statusRow("budget unavailable (bad reply)")])
  })

  test("asks nothing upstream without an LLMi key", async () => {
    const { upstream, get } = await setup({ authorization: undefined })
    expect(JSON.parse((await get()).text).entries).toEqual([statusRow("no LLMi key")])
    expect(upstream.calls).toBe(0)
  })
})
