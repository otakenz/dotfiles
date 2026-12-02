import { Plugin } from "@opencode/plugin"

// Built-in warming sends a "generate" request, which skips the context hooks
// that add to the system prompt on agent turns (opencode-mem's memory block).
// The changed prefix makes every keep-alive a cache miss, so reuse the system
// prompt of the session's last agent turn.
export default Plugin.define({
  id: "warm-fix",
  async setup(ctx) {
    const systems = new Map<string, unknown>()
    await ctx.session.hook("context", async (event) => {
      systems.set(event.sessionID, structuredClone(event.system))
    })
    await ctx.session.hook("generate", async (event) => {
      const system = systems.get(event.sessionID)
      if (system) event.system = structuredClone(system) as typeof event.system
    })
  },
})
