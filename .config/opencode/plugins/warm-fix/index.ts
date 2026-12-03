import { Plugin } from "@opencode/plugin"

// Built-in warming sends a "generate" request, which skips the context hooks
// that add to the system prompt on agent turns (opencode-mem's memory block).
// The changed prefix makes every keep-alive a cache miss, so reuse the system
// prompt of the session's last agent turn. Local plugins load before npm ones,
// so this context hook runs before opencode-mem adds its block: keep the event
// and copy its system prompt only when the keep-alive is built.
export default Plugin.define({
  id: "warm-fix",
  async setup(ctx) {
    const contexts = new Map<string, { readonly system: unknown }>()
    await ctx.session.hook("context", async (event) => {
      contexts.set(event.sessionID, event)
    })
    await ctx.session.hook("generate", async (event) => {
      const context = contexts.get(event.sessionID)
      if (context) event.system = structuredClone(context.system) as typeof event.system
    })
  },
})
