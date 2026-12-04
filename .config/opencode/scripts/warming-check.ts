#!/usr/bin/env bun
// Did prompt-cache warming save the cache? Read-only report over the local
// OpenCode store and log. Usage: bun warming-check.ts [days] (default 3).
//
// The question it answers: between two prompts in one session, did the first
// prompt back hit the cache? A warmed idle gap reads the whole prefix
// (cache.read ≈ context, cache.write small); a cold one reads almost nothing
// and writes the prefix again, which costs 1.25x the input price.
import { Database } from "bun:sqlite"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const days = Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 3
const since = Date.now() - days * 86_400_000
const data = process.env.OPENCODE_DATA ?? join(homedir(), ".local/share/opencode")
const config = process.env.OPENCODE_CONFIG ?? join(homedir(), ".config/opencode/opencode.json")

// Warming covers top-level sessions of cache-capable models only.
const cacheCapable = (id: string) => /claude/i.test(id)
const MIN_GAP = 6 * 60_000 // below this, warming has nothing to do
const HOLE = 15 * 60_000 // keep-alives are due every 4-4.5 min; OpenCode may wait for a running request
const WINDOW_MAX = 35 * 60_000 // warming runs 30 min past the last real request, plus one due interval

const local = (ms: number) => new Date(ms).toLocaleString("sv-SE", { hour12: false }).slice(0, 16)
const day = (ms: number) => new Date(ms).toLocaleDateString("sv-SE")
const money = (value: number) => `$${value.toFixed(2)}`
const pct = (value: number, total: number) => (total ? `${Math.round((value / total) * 100)}%` : "–")

type Turn = {
  session: string
  at: number
  model: string
  cost: number
  input: number
  read: number
  write: number
  top: boolean
}

const open = (path: string) => {
  try {
    return new Database(path, { readonly: true })
  } catch (error) {
    console.error(`cannot open ${path}: ${String(error).slice(0, 120)}`)
    process.exit(1)
  }
}

const db = open(join(data, "opencode.db"))

const topLevel = new Set<string>()
for (const table of ["session", "session_v2"]) {
  try {
    for (const row of db.query(`select id from ${table} where parent_id is null`).all() as { id: string }[]) {
      topLevel.add(row.id)
    }
  } catch {
    // older or newer schema, the other table still answers
  }
}

const rows = db
  .query("select session_id, seq, time_created, data from session_message where type = 'assistant' and time_created > ? order by session_id, seq")
  .all(since) as { session_id: string; seq: number; time_created: number; data: string }[]

// A forked session stores copies of the parent's messages, with the original
// timestamps and token counts. Counting them twice doubles spend and invents
// cold gaps; ccusage skips them too. Claim each timestamp from the non-fork
// session first.
const forked = new Set<string>()
try {
  for (const row of db.query("select id from session_v2 where fork_session_id is not null").all() as { id: string }[]) {
    forked.add(row.id)
  }
} catch {
  // no fork column in this schema
}
rows.sort(
  (a, b) =>
    Number(forked.has(a.session_id)) - Number(forked.has(b.session_id)) ||
    a.session_id.localeCompare(b.session_id) ||
    a.seq - b.seq,
)

const turns: Turn[] = []
const seen = new Set<number>()
let copies = 0
for (const row of rows) {
  let message: any
  try {
    message = JSON.parse(row.data)
  } catch {
    continue
  }
  if (!message.model || !cacheCapable(message.model.id)) continue
  const stamp = (message.time?.created as number | undefined) ?? row.time_created
  if (seen.has(stamp)) {
    copies++
    continue
  }
  seen.add(stamp)
  const tokens = message.tokens ?? {}
  const cache = tokens.cache ?? {}
  turns.push({
    session: row.session_id,
    at: row.time_created,
    model: message.model.id as string,
    cost: message.cost ?? 0,
    input: tokens.input ?? 0,
    read: cache.read ?? 0,
    write: cache.write ?? 0,
    top: topLevel.has(row.session_id),
  })
}

// --- settings -------------------------------------------------------------

const settings: string[] = []
if (copies) settings.push(`skipped ${copies} copied turns from forked sessions`)
try {
  const json = JSON.parse(readFileSync(config, "utf8"))
  const warming = typeof json.warming === "object" ? json.warming : json.warming === true ? {} : undefined
  if (warming) {
    settings.push(
      `warming duration=${warming.duration ?? "30 minutes"} interval=${warming.interval ?? "auto"}`,
    )
  } else {
    settings.push("warming disabled")
  }
  for (const [id, provider] of Object.entries<any>(json.providers ?? {})) {
    const cache = provider?.settings?.cache
    if (!cache) continue
    settings.push(`${id}: ttl=${cache.ttl ?? "unset"} warming=${cache.warming ?? "top-level"}`)
  }
} catch {
  settings.push(`settings unreadable (${config})`)
}

// --- per day --------------------------------------------------------------

type Stats = { spend: number; prompt: number; read: number; colds: number; coldCost: number; turns: number }
const daysMap = new Map<string, Stats>()
for (const turn of turns.filter((t) => t.top)) {
  const key = day(turn.at)
  const stats = daysMap.get(key) ?? { spend: 0, prompt: 0, read: 0, colds: 0, coldCost: 0, turns: 0 }
  stats.spend += turn.cost
  stats.prompt += turn.input + turn.read + turn.write
  stats.read += turn.read
  stats.turns++
  daysMap.set(key, stats)
}

// --- idle gaps ------------------------------------------------------------

type Gap = { session: string; at: number; minutes: number; hit: boolean; cost: number; read: number; write: number; model: string; top: boolean }
const gaps: Gap[] = []
const bySession = new Map<string, Turn[]>()
for (const turn of turns) {
  const list = bySession.get(turn.session) ?? []
  list.push(turn)
  bySession.set(turn.session, list)
}
for (const list of bySession.values()) {
  list.sort((a, b) => a.at - b.at)
  for (let i = 1; i < list.length; i++) {
    const minutes = (list[i].at - list[i - 1].at) / 60_000
    if (minutes * 60_000 < MIN_GAP) continue
    gaps.push({
      session: list[i].session,
      at: list[i].at,
      minutes,
      // OpenCode counts a warming request as a miss when it reads less than it writes.
      hit: list[i].read >= list[i].write,
      cost: list[i].cost,
      read: list[i].read,
      write: list[i].write,
      model: list[i].model,
      top: list[i].top,
    })
  }
}

for (const gap of gaps.filter((g) => g.top && !g.hit)) {
  const stats = daysMap.get(day(gap.at))
  if (stats) {
    stats.colds++
    stats.coldCost += gap.cost
  }
}

// --- warming log ----------------------------------------------------------

type Warm = { session: string; at: number; model?: string; read?: number; write?: number; miss?: boolean }
const warms: Warm[] = []
try {
  const decoder = new TextDecoder()
  let pending = ""
  let last: Warm | undefined
  const consume = (line: string) => {
    if (line.includes("sending session generation request")) {
      const session = /sessionID=([^ ]+)/.exec(line)?.[1]
      const model = /modelID=([^ ]+)/.exec(line)?.[1]
      if (last && model && session === last.session) last.model = model
      return
    }
    if (!line.includes("warming session") && !line.includes("stopped warming session")) return
    const stamp = /timestamp=([^ ]+)/.exec(line)?.[1]
    const session = /sessionID=([^ ]+)/.exec(line)?.[1]
    if (!stamp || !session) return
    const at = Date.parse(stamp)
    if (!(at > since)) return
    const miss = line.includes("stopped warming session")
    const warm: Warm = {
      session,
      at,
      miss,
      read: miss ? Number(/read=(\d+)/.exec(line)?.[1] ?? 0) : undefined,
      write: miss ? Number(/write=(\d+)/.exec(line)?.[1] ?? 0) : undefined,
    }
    warms.push(warm)
    last = warm
  }
  for await (const chunk of Bun.file(join(data, "log/opencode.log")).stream()) {
    pending += decoder.decode(chunk, { stream: true })
    const lines = pending.split("\n")
    pending = lines.pop() ?? ""
    for (const line of lines) consume(line)
  }
  if (pending) consume(pending)
} catch (error) {
  console.error(`log unreadable: ${String(error).slice(0, 120)}`)
}

const byModel = new Map<string, number>()
for (const warm of warms.filter((w) => !w.miss && w.model)) {
  byModel.set(warm.model!, (byModel.get(warm.model!) ?? 0) + 1)
}

const holes: { session: string; from: number; to: number }[] = []
const warmBySession = new Map<string, number[]>()
for (const warm of warms.filter((w) => !w.miss)) {
  const list = warmBySession.get(warm.session) ?? []
  list.push(warm.at)
  warmBySession.set(warm.session, list)
}
const activity = new Map<string, number[]>()
for (const turn of turns) {
  const list = activity.get(turn.session) ?? []
  list.push(turn.at)
  activity.set(turn.session, list)
}
for (const [session, times] of warmBySession) {
  const prompts = activity.get(session) ?? []
  for (let i = 1; i < times.length; i++) {
    if (times[i] - times[i - 1] < HOLE) continue
    // A break only counts if prompt activity fell inside the window that should
    // still have been warming. Later prompts open a new window, so the idle
    // tail before them is not a break.
    const close = Math.min(times[i], times[i - 1] + WINDOW_MAX)
    const active = prompts.some((at) => at > times[i - 1] && at <= close)
    if (active) holes.push({ session, from: times[i - 1], to: times[i] })
  }
}

// --- report ---------------------------------------------------------------

console.log(`warming check — last ${days} days, top-level Claude sessions`)
console.log(`since ${local(since)}`)
for (const setting of settings) console.log(`  ${setting}`)

console.log("\nper day")
console.log(`  ${"day".padEnd(11)}${"spend".padStart(8)}${"prompt".padStart(10)}${"read".padStart(7)}${"colds".padStart(7)}${"cold$".padStart(8)}${"cold share".padStart(12)}`)
for (const [key, stats] of [...daysMap].sort()) {
  console.log(
    `  ${key.padEnd(11)}${money(stats.spend).padStart(8)}${`${Math.round(stats.prompt / 1e6)}M`.padStart(10)}${pct(stats.read, stats.prompt).padStart(7)}${String(stats.colds).padStart(7)}${money(stats.coldCost).padStart(8)}${pct(stats.coldCost, stats.spend).padStart(12)}`,
  )
}

const top = gaps.filter((g) => g.top)
const hit = top.filter((g) => g.hit)
const cold = top.filter((g) => !g.hit)
const coldCost = cold.reduce((sum, gap) => sum + gap.cost, 0)
const children = gaps.filter((g) => !g.top && !g.hit)
console.log(`\nidle gaps >= ${MIN_GAP / 60_000} min, top-level: ${top.length}, hit ${hit.length}, cold ${cold.length} (${money(coldCost)})`)
for (const gap of [...cold].sort((a, b) => b.cost - a.cost).slice(0, 12)) {
  const label = `${String(Math.round(gap.minutes)).padStart(3)}m ${local(gap.at).slice(5)}`
  console.log(`  COLD ${label}  ${gap.model.padEnd(18)} ${money(gap.cost).padStart(6)}  read=${gap.read} write=${gap.write}`)
}
if (children.length) {
  const spent = children.reduce((sum, gap) => sum + gap.cost, 0)
  console.log(`  note: ${children.length} more cold gaps in subagent sessions (${money(spent)}); warming never covers those`)
}

const misses = warms.filter((w) => w.miss)
console.log(`\nwarming log: ${warms.length - misses.length} keep-alives, ${misses.length} stopped after a cache miss, ${holes.length} broken chains`)
for (const miss of misses.slice(-8)) {
  console.log(`  MISS ${local(miss.at)}  ${miss.session.slice(0, 12)} read=${miss.read} write=${miss.write}`)
}
for (const hole of holes.slice(-8)) {
  const minutes = Math.round((hole.to - hole.from) / 60_000)
  console.log(`  HOLE ${local(hole.from).slice(5)} -> ${local(hole.to).slice(5)}  ${hole.session.slice(0, 12)} (${minutes} min, a prompt happened inside)`)
}
if (byModel.size) {
  console.log(`\nkeep-alives by model: ${[...byModel].sort((a, b) => b[1] - a[1]).map(([id, n]) => `${id} ${n}`).join(", ")}`)
}
const spend = [...daysMap.values()].reduce((sum, stats) => sum + stats.spend, 0)
console.log(
  `\nverdict: ${hit.length}/${top.length} idle gaps stayed warm; cold rewrites cost ${money(coldCost)} of ${money(spend)} Claude spend (${pct(coldCost, spend)})`,
)
console.log("keep-alive cost is not in ccusage: warming requests are not stored as messages.")
