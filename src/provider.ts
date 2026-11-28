import { createHash } from "node:crypto";
import {
  definePluginEntry,
  type OpenClawPluginApi,
  type ProviderCatalogContext,
  type ProviderCatalogResult,
  type UnifiedModelCatalogProviderPlugin,
} from "openclaw/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-auth";
import { NanoGptApiError, PROVIDER_ENV_VARS, usableApiKey } from "./api.js";
import {
  checkApiKey,
  DEFAULT_MAX_OUTPUT_TOKENS,
  fetchDynamicCatalog,
  type DynamicCatalogResult,
  mapNanoModelToOpenClaw,
  NANOGPT_API_BASE,
  type MappedTextModel,
} from "./catalog.js";
import { buildStatusTool, STATUS_TOOL_NAME } from "./status-tool.js";
import { fetchUsageSnapshot, PROVIDER_ID, PROVIDER_LABEL, resolveUsageAuth } from "./usage.js";
import { buildVideoGenerationProvider, resolveVideoApiKey, warmVideoCatalog, type VideoRequestBodyOptions } from "./video.js";

/** A catalog hook answers with one provider or a map of them; this plugin always returns one. */
type ModelProviderConfig = Extract<ProviderCatalogResult, { provider: unknown }>["provider"];
/** The discovery outcomes a catalog hook reports next to its rows. */
type CatalogOutcome = NonNullable<NonNullable<ProviderCatalogResult> extends { outcomes?: infer O } ? O : never>[number];

/** Context window assumed for a model the listing did not describe. */
const ESTIMATED_CONTEXT_WINDOW = 128_000;

/** Reads the provider entries out of a catalog result, whichever shape it has. */
function catalogProviders(result: ProviderCatalogResult | null | undefined): ModelProviderConfig[] {
  if (!result) return [];
  if ("provider" in result && result.provider) return [result.provider];
  if ("providers" in result && result.providers) return Object.values(result.providers);
  return [];
}

// ---------------------------------------------------------------------------
// Static catalog — offline baseline
// Two well-known models with the facts NanoGPT published for them. It keeps
// setup, docs, and typed references working before any listing has been
// accepted; the live listing decides which models exist.
// ---------------------------------------------------------------------------

let cachedDynamicModels: MappedTextModel[] | null = null;

const STATIC_MODELS: ModelProviderConfig["models"] = [
  {
    id: "nano-gpt/openai/gpt-5.2",
    name: "GPT-5.2 (via NanoGPT)",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
    contextWindow: 400_000,
    maxTokens: 128_000,
    compat: { supportsUsageInStreaming: true },
  },
  {
    id: "nano-gpt/anthropic/claude-opus-4.6",
    name: "Claude Opus 4.6 (via NanoGPT)",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    compat: { supportsUsageInStreaming: true },
  },
];

// ---------------------------------------------------------------------------
// Exported for unit testing — call these directly without booting OpenClaw
// ---------------------------------------------------------------------------

/** Static catalog builder: needs no credentials and makes no requests. */
export function buildProvider(): ModelProviderConfig {
  return {
    api: "openai-completions",
    baseUrl: NANOGPT_API_BASE,
    models: STATIC_MODELS,
  };
}

type ResolvedTextModel = MappedTextModel & {
  provider: string;
  api: "openai-completions";
  baseUrl: string;
  contextWindow: number;
  /** Marks the context window as an estimate for a model the listing did not describe. */
  contextWindowSource?: "synthetic";
};

/** Resolves any `nano-gpt/<id>` reference: a listed model from its catalog row, any other id from safe defaults. */
export function resolveDynamicModel(ctx: { modelId: string }): ResolvedTextModel {
  const normalizedId = ctx.modelId.startsWith("nano-gpt/") ? ctx.modelId : `nano-gpt/${ctx.modelId}`;
  const cached = cachedDynamicModels?.find((m) => m.id === ctx.modelId || m.id === normalizedId);
  if (cached) {
    return {
      ...cached,
      provider: PROVIDER_ID,
      api: "openai-completions",
      baseUrl: NANOGPT_API_BASE,
      contextWindow: cached.contextWindow ?? ESTIMATED_CONTEXT_WINDOW,
    };
  }
  const modelId = ctx.modelId.replace(/^nano-gpt\//, "");
  return {
    id: ctx.modelId,
    name: modelId,
    provider: PROVIDER_ID,
    api: "openai-completions",
    baseUrl: NANOGPT_API_BASE,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // An estimate for a model the listing did not describe, not a curated limit.
    contextWindow: ESTIMATED_CONTEXT_WINDOW,
    contextWindowSource: "synthetic",
    maxTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    compat: { supportsUsageInStreaming: true },
  };
}

/** How long one account's model list is reused before the hook asks NanoGPT again. */
export const TEXT_CATALOG_TTL_MS = 60_000;

let textCatalogMemo: { key: string; expiresAt: number; catalog: DynamicCatalogResult } | null = null;

/** Keys are hashed so the memo never holds the credential itself. */
function memoKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

export function resetTextCatalogCache(): void {
  cachedDynamicModels = null;
  textCatalogMemo = null;
}

/** An accepted listing: the rows plus the evidence that lets OpenClaw treat them as live. */
function listingResult(apiKey: string, catalog: DynamicCatalogResult): ProviderCatalogResult {
  cachedDynamicModels = catalog.models;
  return {
    provider: { api: catalog.api, baseUrl: catalog.baseUrl, models: catalog.models, apiKey },
    outcomes: [
      {
        provider: PROVIDER_ID,
        status: "ready",
        modelIdCatalog: { baseUrl: catalog.baseUrl, modelIds: catalog.modelIds },
      },
    ],
  };
}

/**
 * A failed listing. OpenClaw takes whatever rows the hook returns, so the rows
 * have to carry the right message themselves: a rejected credential has no
 * account listing and yields none, while a transient failure keeps showing what
 * this process last accepted for the same key (or the offline baseline), so a
 * short outage never empties the picker. The outcome says which one it was.
 */
function failedListing(error: unknown, apiKey: string): ProviderCatalogResult {
  const rejected = error instanceof NanoGptApiError && (error.status === 401 || error.status === 403);
  const outcome: CatalogOutcome = { provider: PROVIDER_ID, status: rejected ? "auth-rejected" : "unavailable" };
  if (rejected) outcome.rejectionScope = "catalog";

  const retained = textCatalogMemo?.key === memoKey(apiKey) ? textCatalogMemo.catalog : null;
  const provider = rejected
    ? { ...buildProvider(), models: [] }
    : retained
      ? { api: retained.api, baseUrl: retained.baseUrl, models: retained.models, apiKey }
      : buildProvider();
  return { provider, outcomes: [outcome] };
}

/**
 * Live text catalog. Auth-gated: without a usable key it returns `null` and
 * leaves the offline rows to `staticCatalog`. A successful listing is reported
 * as a `ready` outcome so the Gateway saves it as this provider's model list.
 */
async function runTextCatalog(ctx: ProviderCatalogContext): Promise<ProviderCatalogResult> {
  // Scoped callers name the providers they need; resolve no credentials and make no requests for the rest.
  if (ctx.providerIds && !ctx.providerIds.includes(PROVIDER_ID)) return null;

  // The host owns config keys and saved profiles, but can hand back an unresolved
  // reference; the plugin's own resolution covers that and an env-only key.
  const resolved = ctx.resolveProviderApiKey(PROVIDER_ID).apiKey;
  const apiKey = (typeof resolved === "string" ? usableApiKey(resolved) : undefined) ??
    (await resolveVideoApiKey({ cfg: ctx.config, agentDir: ctx.agentDir, env: ctx.env }));
  if (!apiKey) return null;

  const key = memoKey(apiKey);
  if (textCatalogMemo?.key === key && Date.now() < textCatalogMemo.expiresAt) {
    return listingResult(apiKey, textCatalogMemo.catalog);
  }

  try {
    const request = { ...ctx, resolveProviderApiKey: () => ({ apiKey }) };
    // `/models` lists models for any key, so the credential is verified alongside it.
    const [catalog, credential] = await Promise.all([fetchDynamicCatalog(request), checkApiKey(apiKey, { signal: ctx.signal })]);
    if (credential === "rejected") return failedListing(new NanoGptApiError("NanoGPT rejected the API key", 401), apiKey);
    if (catalog) {
      textCatalogMemo = { key, expiresAt: Date.now() + TEXT_CATALOG_TTL_MS, catalog };
      return listingResult(apiKey, catalog);
    }
  } catch (error) {
    console.warn("NanoGPT text model listing failed:", error instanceof Error ? error.message : error);
    return failedListing(error, apiKey);
  }
  return failedListing(new Error("NanoGPT returned no model list"), apiKey);
}

/** Prepare extra params for requests — adds stream_options with include_usage for token tracking */
export function prepareExtraParams(ctx: { extraParams?: Record<string, unknown> }) {
  const input = ctx.extraParams || {};
  return { ...input, stream_options: { include_usage: true } };
}

// ---------------------------------------------------------------------------
// Plugin entry — wires the above into OpenClaw's plugin system
// ---------------------------------------------------------------------------

function apiKeyAuthMethod() {
  return createProviderApiKeyAuthMethod({
    providerId: PROVIDER_ID,
    methodId: "api-key",
    label: "NanoGPT API key",
    hint: "API key from your nano-gpt.com dashboard",
    optionKey: "nanoGptApiKey",
    flagName: "--nano-gpt-api-key",
    envVar: PROVIDER_ENV_VARS[0],
    promptMessage: "Enter your NanoGPT API key",
    wizard: {
      choiceId: "nano-gpt-api-key",
      choiceLabel: "NanoGPT API key",
      groupId: "nano-gpt",
      groupLabel: "NanoGPT",
      groupHint: "API key from your nano-gpt.com dashboard",
      methodId: "api-key",
      onboardingScopes: ["text-inference"],
    },
  });
}

const plugin = definePluginEntry({
  id: PROVIDER_ID,
  name: PROVIDER_LABEL,
  description:
    "NanoGPT provider plugin — text models, video generation, and subscription/usage tracking via nano-gpt.com",

  register(api: OpenClawPluginApi) {
    // Text inference: catalog, onboarding auth, dynamic model ids, usage tracking.
    api.registerProvider({
      id: PROVIDER_ID,
      label: PROVIDER_LABEL,
      docsPath: "/providers/nano-gpt",
      envVars: [...PROVIDER_ENV_VARS],
      auth: [apiKeyAuthMethod()],
      catalog: { order: "simple", run: runTextCatalog },
      // Offline rows for setup, docs, and typed references; never touches the network.
      staticCatalog: { order: "simple", run: async () => ({ provider: buildProvider() }) },
      resolveDynamicModel,
      prepareExtraParams,
      wrapStreamFn: (ctx) => {
        if (!ctx.streamFn) return undefined;
        const inner = ctx.streamFn;
        return (model, context, options) => {
          const originalOnPayload = options?.onPayload;
          return inner(model, context, {
            ...options,
            onPayload: (payload) => {
              if (payload && typeof payload === "object" && !Array.isArray(payload)) {
                const p = payload as Record<string, unknown>;
                if (!p.stream_options) {
                  p.stream_options = { include_usage: true };
                }
              }
              return originalOnPayload?.(payload, model);
            },
          });
        };
      },
      resolveUsageAuth,
      fetchUsageSnapshot,
    });

    // Lists the text models in `openclaw models list` and the model picker.
    api.registerModelCatalogProvider({
      provider: PROVIDER_ID,
      kinds: ["text"],
      liveCatalog: async (ctx) => {
        const models = catalogProviders(await runTextCatalog(ctx)).flatMap((provider) => provider.models ?? []);
        return models.map((model) => ({
          kind: "text",
          provider: PROVIDER_ID,
          model: model.id,
          ...(model.name ? { label: model.name } : {}),
          source: "live",
        }));
      },
    } satisfies UnifiedModelCatalogProviderPlugin);

    // Video: plugs NanoGPT's video models into `video_generate`.
    api.registerVideoGenerationProvider(buildVideoGenerationProvider({ resizeImage: imageResizer(api) }));

    // Subscription check + model lookup for the agent.
    api.registerTool(buildStatusTool({ getConfig: () => api.config }), { name: STATUS_TOOL_NAME });

    warmVideoCatalog();
  },
});

/** Lets local reference images be shrunk to NanoGPT's 4 MB upload cap. */
function imageResizer(api: OpenClawPluginApi): VideoRequestBodyOptions["resizeImage"] {
  const resizeToJpeg = api.runtime?.media?.resizeToJpeg;
  if (!resizeToJpeg) return undefined;
  return async (buffer) => Buffer.from(await resizeToJpeg({ buffer, maxSide: 1920, quality: 85 }));
}

export default plugin;
export { fetchUsageSnapshot, resolveUsageAuth };
