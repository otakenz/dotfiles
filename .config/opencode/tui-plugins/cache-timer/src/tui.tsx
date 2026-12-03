import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { classifyUsage, isClaude, onKeepAlive, onStart, onTurn, render, ttlFor, type Cache, type Usage } from "./format.ts"

const MAX_TICK = 24 * 3_600_000

export default Plugin.define({
  id: "cache-timer.countdown",
  setup(context) {
    const [caches, setCaches] = createSignal(new Map<string, Cache>())
    const [now, setNow] = createSignal(Date.now())
    const usage = new Map<string, Usage>()
    const started = new Map<string, { at: number; before: Cache | undefined }>()
    const synced = new Set<string>()
    let timer: ReturnType<typeof setInterval> | undefined

    const location = (sessionID: string) => context.data.session.get(sessionID)?.location
    const sync = (directory: string) => {
      if (synced.has(directory)) return
      synced.add(directory)
      void context.data.location.model.sync({ directory }).catch(() => {})
      void context.data.location.provider.sync({ directory }).catch(() => {})
    }

    // The prompt's model, so a model picked but not yet sent already counts.
    const model = (sessionID: string) => {
      const ref = context.ui.model.current() ?? context.data.session.get(sessionID)?.model
      const where = location(sessionID)
      if (!ref || !where) return undefined
      sync(where.directory)
      const modelID = "modelID" in ref ? ref.modelID : ref.id
      const info = context.data.location.model
        .list(where)
        ?.find((m) => m.providerID === ref.providerID && (m.id === modelID || m.modelID === modelID))
      const provider = context.data.location.provider.list(where)?.find((p) => p.id === ref.providerID)
      return info && { info, ttl: ttlFor(info, provider) }
    }

    // Tick while a countdown runs; a session whose TTL isn't known yet (catalog still loading) keeps it ticking.
    const tick = () => {
      const at = Date.now()
      setNow(at)
      const running = [...caches()].some(([id, cache]) => at < cache.touched + (model(id)?.ttl ?? MAX_TICK))
      if (!running) {
        clearInterval(timer)
        timer = undefined
      }
    }
    const update = (sessionID: string, next: Cache | undefined) => {
      if (next === caches().get(sessionID)) return
      const copy = new Map(caches())
      if (next) copy.set(sessionID, next)
      else copy.delete(sessionID)
      setCaches(copy)
      setNow(Date.now())
      timer ??= setInterval(tick, 1000)
    }
    const expectUsage = (sessionID: string) => {
      const track = usage.get(sessionID) ?? { pending: 0 }
      usage.set(sessionID, { ...track, pending: track.pending + 1 })
    }
    const guard =
      <E,>(handler: (event: E) => void) =>
      (event: E) => {
        try {
          handler(event)
        } catch {}
      }

    const off = [
      // The cache lifetime starts when the request is sent: show it now, confirm it when the step ends.
      context.data.on(
        "session.step.started",
        guard((event) => {
          const { sessionID } = event.data
          const before = caches().get(sessionID)
          started.set(sessionID, { at: event.created, before })
          update(sessionID, onStart(before, event.created))
        }),
      ),
      context.data.on(
        "session.step.ended",
        guard((event) => {
          const { sessionID, tokens } = event.data
          expectUsage(sessionID)
          const start = started.get(sessionID)
          started.delete(sessionID)
          const prev = start ? start.before : caches().get(sessionID)
          update(sessionID, onTurn(prev, tokens, start?.at ?? event.created))
        }),
      ),
      context.data.on(
        "session.step.failed",
        guard((event) => {
          const { sessionID } = event.data
          if (event.data.cost !== undefined && event.data.tokens !== undefined) expectUsage(sessionID)
          // A failed request may not have reached the cache: back to the countdown before it.
          const start = started.get(sessionID)
          started.delete(sessionID)
          if (start) update(sessionID, start.before)
        }),
      ),
      context.data.on("session.compaction.ended", guard((event) => expectUsage(event.data.sessionID))),
      context.data.on(
        "session.usage.updated",
        guard((event) => {
          const { sessionID, tokens } = event.data
          const running = context.data.session.status(sessionID) === "running"
          const result = classifyUsage(usage.get(sessionID) ?? { pending: 0 }, tokens, running)
          usage.set(sessionID, result.track)
          if (result.keepAlive) update(sessionID, onKeepAlive(caches().get(sessionID), result.keepAlive, event.created))
        }),
      ),
      // Another model has its own cache.
      context.data.on(
        "session.model.selected",
        guard((event) => {
          const { sessionID, model: next, previous } = event.data
          if (previous && (previous.id !== next.id || previous.providerID !== next.providerID)) update(sessionID, undefined)
        }),
      ),
    ]

    context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const id = input.sessionID
        const current = id ? model(id) : undefined
        if (!id || !current || !isClaude(current.info)) return null
        const line = render(caches().get(id), current.ttl, now())
        if (!line) return null
        return <text fg={line === "cache cold" ? context.theme.text.muted : context.theme.text.base}>{line}</text>
      },
    })

    return () => {
      for (const stop of off) stop()
      clearInterval(timer)
    }
  },
})
