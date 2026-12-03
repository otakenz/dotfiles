export type Tokens = { cache: { read: number; write: number } }
export type Cache = { touched: number; kept: number; hits: number }
export type Settings = { settings?: { cache?: { ttl?: string } } } | undefined

export const DEFAULT_TTL = 300_000
const HOUR = 3_600_000
const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: HOUR, d: 24 * HOUR }

// Same format as the built-in warming plugin, which reads the same setting.
export function parseTtl(ttl: string | undefined): number | undefined {
  const match = ttl?.match(/^([\d.]+)(ms|s|m|h|d)$/)
  const ms = match ? Number(match[1]) * UNITS[match[2]] : NaN
  return Number.isFinite(ms) ? ms : undefined
}

export function ttlFor(model: Settings, provider: Settings): number {
  return parseTtl(model?.settings?.cache?.ttl) ?? parseTtl(provider?.settings?.cache?.ttl) ?? DEFAULT_TTL
}

export function isClaude(model: { modelID: string; family?: string } | undefined): boolean {
  return !!model && /claude/i.test(`${model.modelID} ${model.family ?? ""}`)
}

// A request resends the cached prefix, so its start already restarts the cache lifetime; the step's end confirms it.
export function onStart(prev: Cache | undefined, at: number): Cache | undefined {
  return prev && { touched: at, kept: 0, hits: 0 }
}

// An agent turn that used the cache restarts the countdown; keep-alives count from there.
export function onTurn(prev: Cache | undefined, tokens: Tokens, at: number): Cache | undefined {
  return tokens.cache.read + tokens.cache.write > 0 ? { touched: at, kept: 0, hits: 0 } : prev
}

// Warming counts a keep-alive that wrote more than it read as a miss (and stops); one without cache use never touched it.
export function onKeepAlive(prev: Cache | undefined, tokens: Tokens, at: number): Cache | undefined {
  if (tokens.cache.read + tokens.cache.write === 0) return prev
  const hit = tokens.cache.read >= tokens.cache.write
  return { touched: at, kept: (prev?.kept ?? 0) + 1, hits: (prev?.hits ?? 0) + (hit ? 1 : 0) }
}

export function clock(ms: number, long: boolean): string {
  const total = Math.ceil(ms / 1000)
  const pad = (n: number) => String(n).padStart(2, "0")
  const s = pad(total % 60)
  if (!long) return `${Math.floor(total / 60)}:${s}`
  return `${Math.floor(total / 3600)}:${pad(Math.floor(total / 60) % 60)}:${s}`
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function render(cache: Cache | undefined, ttl: number, now: number): string {
  if (!cache) return ""
  const remaining = cache.touched + ttl - now
  if (remaining <= 0) return "cache cold"
  const line = `cache ${clock(remaining, ttl >= HOUR)}`
  if (cache.kept === 0) return line
  const misses = cache.kept - cache.hits
  const parts = [cache.hits && count(cache.hits, "hit", "hits"), misses && count(misses, "miss", "misses")].filter(Boolean)
  return `${line} · kept alive ${cache.kept}× (${parts.join(", ")})`
}

export type Usage = { totals?: Tokens; pending: number }

// Keep-alive usage reaches clients only as new session totals (`session.usage.updated`), which also follow every step
// and compaction (counted in `pending`) and title request (while running). What's left is a keep-alive.
export function classifyUsage(track: Usage, totals: Tokens, running: boolean): { track: Usage; keepAlive?: Tokens } {
  const next = { totals, pending: Math.max(0, track.pending - 1) }
  if (!track.totals || track.pending > 0 || running) return { track: next }
  const delta = { cache: { read: totals.cache.read - track.totals.cache.read, write: totals.cache.write - track.totals.cache.write } }
  return { track: next, keepAlive: delta }
}
