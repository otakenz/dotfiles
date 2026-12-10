import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

export const ANTHROPIC_PACKAGE = "@opencode/ai/providers/anthropic-compatible"
export const RESPONSES_PACKAGE = "@opencode/ai/providers/openai-compatible/responses"

type JsonObject = Record<string, any>

export interface DiscoveredModel {
  id: string
  modelID: string
  name: string
  package?: string
  /**
   * Chat Completions: prompt_cache_key lets LiteLLM route a session to the same warm cache.
   * Claude: Azure behind the gateway rejects thinking.block_binding, which OpenCode adds for Claude 5.1+.
   */
  compatibility?: { supportsPromptCacheKey: true } | { supportsThinkingBlockBinding: false }
  /** Claude only: other protocols would receive the TTL as prompt_cache_options, which the gateway may not accept. */
  settings?: { cache: { ttl: "5m" } }
  capabilities: { tools: boolean; input: string[]; output: string[] }
  variants: never[]
  time: { released: number }
  cost: Array<{ input: number; output: number; cache: { read: number; write: number } }>
  status: "active"
  enabled: boolean
  limit: { context: number; input?: number; output: number }
}

export function runtimePackage(id: string): string | undefined {
  if (/^claude[-_]/i.test(id) || /\/claude[-_]/i.test(id)) return ANTHROPIC_PACKAGE
  if (/^gpt[-_]/i.test(id) || /^o[134][-_]/i.test(id)) return RESPONSES_PACKAGE
  return undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** Stable identity of an OpenCode connection, so an account switch can be detected. */
export function connectionKey(
  connection: { type: "credential"; id: string } | { type: "env"; name: string },
): string {
  return connection.type === "credential" ? `credential:${connection.id}` : `env:${connection.name}`
}

/**
 * Delay before retrying a failed catalog refresh: 30s, doubling per failure, and none once
 * the regular refresh (or 15 minutes when it is off) would come first.
 */
export function retryDelay(failures: number, refreshSeconds: number): number | undefined {
  const delay = 30_000 * 2 ** (failures - 1)
  const limit = (refreshSeconds > 0 ? refreshSeconds : 900) * 1000
  return delay < limit ? delay : undefined
}

function isModel(value: unknown): value is DiscoveredModel {
  const model = value as JsonObject
  return (
    !!model &&
    typeof model === "object" &&
    typeof model.id === "string" &&
    typeof model.modelID === "string" &&
    typeof model.name === "string" &&
    !!model.capabilities &&
    typeof model.capabilities === "object" &&
    !!model.limit &&
    typeof model.limit === "object" &&
    Array.isArray(model.cost)
  )
}

/** The last good catalog of this connection, so a reload while the gateway fails keeps the provider. */
export async function loadCatalog(file: string, connection: string): Promise<DiscoveredModel[] | undefined> {
  try {
    const saved = JSON.parse(await readFile(file, "utf8"))
    if (saved?.connection !== connection || !Array.isArray(saved.models) || saved.models.length === 0) return undefined
    return saved.models.every(isModel) ? saved.models : undefined
  } catch {
    return undefined
  }
}

/** Written whole (temp file, then rename): every location's instance saves to the same file. */
export async function saveCatalog(file: string, connection: string, models: DiscoveredModel[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify({ connection, savedAt: new Date().toISOString(), models }), { mode: 0o600 })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

function perMillion(value: unknown): number {
  return Math.round((finite(value) ?? 0) * 1e12) / 1e6
}

/** Maps only public model metadata. Never copy litellm_params or model_info wholesale. */
export function toInventory(models: JsonObject, info: JsonObject): DiscoveredModel[] {
  const details = new Map<string, JsonObject>()
  for (const entry of Array.isArray(info.data) ? info.data : []) {
    if (typeof entry?.model_name === "string" && entry.model_info && typeof entry.model_info === "object") {
      details.set(entry.model_name, entry.model_info)
    }
  }

  const inventory: DiscoveredModel[] = []
  for (const model of Array.isArray(models.data) ? models.data : []) {
    if (typeof model?.id !== "string") continue
    const detail = details.get(model.id) ?? {}
    const mode = detail.mode ?? model.mode
    if (mode !== "chat" || detail.blocked === true) continue

    const context = finite(detail.max_input_tokens) ?? finite(model.max_input_tokens) ?? 200_000
    const output = finite(detail.max_output_tokens) ?? finite(model.max_output_tokens) ?? 32_000
    const hasPrice = finite(detail.input_cost_per_token) !== undefined || finite(detail.output_cost_per_token) !== undefined

    const runtime = runtimePackage(model.id)
    inventory.push({
      id: model.id,
      modelID: model.id,
      name: model.id,
      package: runtime,
      ...(runtime === ANTHROPIC_PACKAGE
        ? { compatibility: { supportsThinkingBlockBinding: false as const }, settings: { cache: { ttl: "5m" as const } } }
        : runtime
          ? {}
          : { compatibility: { supportsPromptCacheKey: true as const } }),
      capabilities: {
        tools: detail.supports_function_calling !== false,
        input: detail.supports_vision === true ? ["text", "image"] : ["text"],
        output: ["text"],
      },
      variants: [],
      time: { released: (finite(model.created) ?? 0) * 1000 },
      cost: hasPrice
        ? [
            {
              input: perMillion(detail.input_cost_per_token),
              output: perMillion(detail.output_cost_per_token),
              cache: {
                read: perMillion(detail.cache_read_input_token_cost),
                write: perMillion(detail.cache_creation_input_token_cost),
              },
            },
          ]
        : [],
      status: "active",
      enabled: true,
      limit: { context, input: context, output },
    })
  }
  return inventory
}
