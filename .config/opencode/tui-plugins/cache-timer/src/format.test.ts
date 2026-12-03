import { describe, expect, test } from "bun:test"
import { classifyUsage, clock, isClaude, onKeepAlive, onStart, onTurn, parseTtl, render, ttlFor, type Tokens } from "./format.ts"

const t = (read: number, write: number): Tokens => ({ cache: { read, write } })

describe("parseTtl", () => {
  test("minutes and hours", () => {
    expect(parseTtl("5m")).toBe(300_000)
    expect(parseTtl("1h")).toBe(3_600_000)
  })
  test("seconds, milliseconds and days", () => {
    expect(parseTtl("90s")).toBe(90_000)
    expect(parseTtl("500ms")).toBe(500)
    expect(parseTtl("1d")).toBe(86_400_000)
  })
  test("decimals, as warming accepts", () => expect(parseTtl("1.5h")).toBe(5_400_000))
  test("too large to be finite is undefined", () => expect(parseTtl("9".repeat(400) + "d")).toBeUndefined())
  test("anything else is undefined", () => {
    expect(parseTtl("5 minutes")).toBeUndefined()
    expect(parseTtl("")).toBeUndefined()
    expect(parseTtl(undefined)).toBeUndefined()
  })
})

describe("ttlFor", () => {
  test("model setting wins", () =>
    expect(ttlFor({ settings: { cache: { ttl: "1h" } } }, { settings: { cache: { ttl: "5m" } } })).toBe(3_600_000))
  test("falls back to the provider", () => expect(ttlFor({}, { settings: { cache: { ttl: "1h" } } })).toBe(3_600_000))
  test("defaults to 5m", () => expect(ttlFor(undefined, undefined)).toBe(300_000))
  test("invalid setting defaults to 5m", () => expect(ttlFor({ settings: { cache: { ttl: "bogus" } } }, undefined)).toBe(300_000))
})

describe("isClaude", () => {
  test("by model ID", () => expect(isClaude({ modelID: "claude-opus-5-5" })).toBe(true))
  test("by family, any case", () => expect(isClaude({ modelID: "anthropic.x", family: "Claude" })).toBe(true))
  test("other models", () => expect(isClaude({ modelID: "gpt-5.5" })).toBe(false))
  test("no model", () => expect(isClaude(undefined)).toBe(false))
})

describe("onTurn", () => {
  test("cached turn starts the countdown", () => expect(onTurn(undefined, t(100, 20), 1000)).toEqual({ touched: 1000, kept: 0, hits: 0 }))
  test("cached turn resets keep-alives", () =>
    expect(onTurn({ touched: 1, kept: 3, hits: 2 }, t(0, 50), 9)).toEqual({ touched: 9, kept: 0, hits: 0 }))
  test("uncached turn changes nothing", () => {
    const prev = { touched: 1, kept: 1, hits: 1 }
    expect(onTurn(prev, t(0, 0), 9)).toBe(prev)
    expect(onTurn(undefined, t(0, 0), 9)).toBeUndefined()
  })
})

describe("onStart", () => {
  test("a request restarts a running countdown at once", () =>
    expect(onStart({ touched: 1, kept: 2, hits: 2 }, 50)).toEqual({ touched: 50, kept: 0, hits: 0 }))
  test("nothing before the first cached turn", () => expect(onStart(undefined, 50)).toBeUndefined())
})

describe("onKeepAlive", () => {
  test("hit", () => expect(onKeepAlive({ touched: 1, kept: 0, hits: 0 }, t(900, 10), 5)).toEqual({ touched: 5, kept: 1, hits: 1 }))
  test("miss", () => expect(onKeepAlive({ touched: 1, kept: 1, hits: 1 }, t(0, 900), 5)).toEqual({ touched: 5, kept: 2, hits: 1 }))
  test("without a turn seen", () => expect(onKeepAlive(undefined, t(900, 0), 5)).toEqual({ touched: 5, kept: 1, hits: 1 }))
  test("equal read and write is a hit, as warming counts it", () =>
    expect(onKeepAlive(undefined, t(50, 50), 5)).toEqual({ touched: 5, kept: 1, hits: 1 }))
  test("no cache tokens changes nothing", () => {
    const prev = { touched: 1, kept: 1, hits: 1 }
    expect(onKeepAlive(prev, t(0, 0), 5)).toBe(prev)
    expect(onKeepAlive(undefined, t(0, 0), 5)).toBeUndefined()
  })
})

describe("clock", () => {
  test("m:ss, seconds rounded up", () => {
    expect(clock(222_000, false)).toBe("3:42")
    expect(clock(221_001, false)).toBe("3:42")
    expect(clock(5_000, false)).toBe("0:05")
  })
  test("h:mm:ss", () => expect(clock(3_552_000, true)).toBe("0:59:12"))
})

describe("render", () => {
  test("nothing before a cached turn", () => expect(render(undefined, 300_000, 0)).toBe(""))
  test("countdown only", () => expect(render({ touched: 0, kept: 0, hits: 0 }, 300_000, 78_000)).toBe("cache 3:42"))
  test("all hits", () =>
    expect(render({ touched: 0, kept: 2, hits: 2 }, 300_000, 78_000)).toBe("cache 3:42 · kept alive 2× (2 hits)"))
  test("hits and misses", () =>
    expect(render({ touched: 0, kept: 2, hits: 1 }, 300_000, 78_000)).toBe("cache 3:42 · kept alive 2× (1 hit, 1 miss)"))
  test("one miss", () => expect(render({ touched: 0, kept: 1, hits: 0 }, 300_000, 78_000)).toBe("cache 3:42 · kept alive 1× (1 miss)"))
  test("two misses", () =>
    expect(render({ touched: 0, kept: 2, hits: 0 }, 300_000, 78_000)).toBe("cache 3:42 · kept alive 2× (2 misses)"))
  test("1h TTL uses h:mm:ss", () =>
    expect(render({ touched: 0, kept: 1, hits: 1 }, 3_600_000, 48_000)).toBe("cache 0:59:12 · kept alive 1× (1 hit)"))
  test("cold when the TTL has passed", () => expect(render({ touched: 0, kept: 5, hits: 5 }, 300_000, 300_000)).toBe("cache cold"))
})

describe("classifyUsage", () => {
  test("first totals are only a baseline", () =>
    expect(classifyUsage({ pending: 0 }, t(100, 10), false)).toEqual({ track: { totals: t(100, 10), pending: 0 } }))
  test("totals after a step are the turn's", () =>
    expect(classifyUsage({ totals: t(100, 10), pending: 1 }, t(200, 20), false)).toEqual({
      track: { totals: t(200, 20), pending: 0 },
    }))
  test("totals while running are not a keep-alive (title)", () =>
    expect(classifyUsage({ totals: t(100, 10), pending: 0 }, t(100, 10), true)).toEqual({
      track: { totals: t(100, 10), pending: 0 },
    }))
  test("totals while idle with nothing pending are a keep-alive, as a delta", () =>
    expect(classifyUsage({ totals: t(100, 10), pending: 0 }, t(190, 15), false)).toEqual({
      track: { totals: t(190, 15), pending: 0 },
      keepAlive: t(90, 5),
    }))
  test("baseline consumes a pending step", () =>
    expect(classifyUsage({ pending: 1 }, t(100, 10), false)).toEqual({ track: { totals: t(100, 10), pending: 0 } }))
})
