import { createServer, type Server } from "node:http"
import { timingSafeEqual } from "node:crypto"

type JsonObject = Record<string, unknown>

/** One quota-v1 row: opencode-quota shows exactly these, so no gateway metadata reaches it. */
type Entry =
  | { kind: "percent"; name: string; resultType: string; label: string; percentRemaining: number }
  | { kind: "value"; name: string; resultType: string; label: string; value: string }

/** The last good row of one gateway call, and why the latest call failed (if it did). */
type Part = { row?: Entry; at?: number; error?: string }

export interface BridgeOptions {
  baseURL: string
  userID: string
  /** Bridge-only secret. Never the gateway key: whoever owns the port receives it. */
  token: string
  getAuthorization: () => Promise<string | undefined>
  cacheMs?: number
  now?: () => number
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })

async function fetchObject(url: string, authorization: string): Promise<JsonObject> {
  let result: Response
  try {
    result = await fetch(url, {
      headers: { Authorization: authorization },
      // Stay under opencode-quota's 5 s requestTimeoutMs so it gets an answer, not a timeout.
      signal: AbortSignal.timeout(4_000),
    })
  } catch (error) {
    throw new Error((error as Error).name === "TimeoutError" ? "timeout" : "unreachable")
  }
  if (!result.ok) throw new Error(`gateway ${result.status}`)
  const body = await result.json().catch(() => undefined)
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad reply")
  return body as JsonObject
}

function budgetRow(body: JsonObject): Entry {
  const { spend, max_budget: max } = body
  if (typeof spend !== "number" || typeof max !== "number" || !Number.isFinite(spend) || !(max > 0)) {
    throw new Error("bad reply")
  }
  return { kind: "percent", name: "Budget", resultType: "budget", label: "Budget:", percentRemaining: ((max - spend) / max) * 100 }
}

function spendRow(body: JsonObject): Entry {
  const cost = body.cost_usd
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) throw new Error("bad reply")
  return { kind: "value", name: "Spend 7d", resultType: "spend", label: "7d spend:", value: usd.format(cost) }
}

function age(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`
  return `${Math.floor(minutes / (24 * 60))}d`
}

function problem(label: string, part: Part, now: number): string | undefined {
  if (!part.error) return undefined
  return part.row && part.at !== undefined
    ? `${label} from ${age(now - part.at)} ago (${part.error})`
    : `${label} unavailable (${part.error})`
}

export function tokenMatches(header: string | undefined, token: string): boolean {
  if (!token) return false
  const given = Buffer.from(header ?? "")
  const expected = Buffer.from(`Bearer ${token}`)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/**
 * Local-only adapter for opencode-quota: it allows one definition per provider and rejects URLs
 * with query strings, while LLMi needs `?user_id=` and two endpoints. Answers in quota-v1 so a
 * failing endpoint keeps its last good row and adds a Status row instead of hiding everything.
 */
export function startBridge(port: number, options: BridgeOptions): Server {
  const cacheMs = options.cacheMs ?? 60_000
  const now = options.now ?? Date.now
  const budget: Part = {}
  const cost: Part = {}
  let cached: { at: number; body: Promise<Entry[]> } | undefined

  const update = async (part: Part, load: () => Promise<Entry>) => {
    try {
      part.row = await load()
      part.at = now()
      part.error = undefined
    } catch (error) {
      part.error = (error as Error).message
    }
  }

  const entries = async (): Promise<Entry[]> => {
    const authorization = await options.getAuthorization().catch(() => undefined)
    if (!authorization) return [{ kind: "value", name: "Status", resultType: "status", label: "Status:", value: "no LLMi key" }]
    await Promise.all([
      update(budget, async () =>
        budgetRow(await fetchObject(`${options.baseURL}/v1/budget/status?user_id=${encodeURIComponent(options.userID)}`, authorization)),
      ),
      update(cost, async () => spendRow(await fetchObject(`${options.baseURL}/v1/cost/summary`, authorization))),
    ])
    const rows = [budget.row, cost.row].filter((row): row is Entry => row !== undefined)
    const problems = [problem("budget", budget, now()), problem("7d spend", cost, now())].filter(Boolean)
    if (problems.length > 0) rows.push({ kind: "value", name: "Status", resultType: "status", label: "Status:", value: problems.join("; ") })
    return rows
  }

  const quota = () => {
    if (cached && now() - cached.at < cacheMs) return cached.body
    cached = { at: now(), body: entries() }
    return cached.body
  }

  const server = createServer(async (request, response) => {
    const host = request.headers.host ?? ""
    const { port: own } = server.address() as { port: number }
    if (host !== `127.0.0.1:${own}` && host !== `localhost:${own}`) {
      response.writeHead(403).end()
      return
    }
    if (!tokenMatches(request.headers.authorization, options.token)) {
      response.writeHead(401).end()
      return
    }
    if (request.method !== "GET" || request.url !== "/quota") {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ version: "quota-v1", entries: await quota() }))
  })
  return server.listen(port, "127.0.0.1")
}
