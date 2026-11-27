import {
  definePluginEntry,
  type OpenClawPluginApi,
  type ProviderCatalogContext,
  type ProviderCatalogResult,
  type UnifiedModelCatalogProviderPlugin,
} from "openclaw/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-auth";
import { PROVIDER_ENV_VARS } from "./api.js";
import { fetchDynamicCatalog, mapNanoModelToOpenClaw, NANOGPT_API_BASE } from "./catalog.js";
import { buildStatusTool, STATUS_TOOL_NAME } from "./status-tool.js";
import { fetchUsageSnapshot, PROVIDER_ID, PROVIDER_LABEL, resolveUsageAuth } from "./usage.js";
import { buildVideoGenerationProvider, warmVideoCatalog, type VideoRequestBodyOptions } from "./video.js";

/** A catalog hook answers with one provider or a map of them; this plugin always returns one. */
type ModelProviderConfig = Extract<ProviderCatalogResult, { provider: unknown }>["provider"];

/** Reads the provider entries out of a catalog result, whichever shape it has. */
function catalogProviders(result: ProviderCatalogResult | null | undefined): ModelProviderConfig[] {
  if (!result) return [];
  if ("provider" in result && result.provider) return [result.provider];
  if ("providers" in result && result.providers) return Object.values(result.providers);
  return [];
}

// ---------------------------------------------------------------------------
// Hardcoded catalog — Phase 1 static baseline
// These models are representative of what NanoGPT actually serves. It is only
// used when the live catalog cannot be fetched.
// ---------------------------------------------------------------------------

let cachedDynamicModels: ReturnType<typeof mapNanoModelToOpenClaw>[] | null = null;

const STATIC_MODELS: ModelProviderConfig["models"] = [
  {
    id: "nano-gpt/openai/gpt-5.2",
    name: "GPT-5.2 (via NanoGPT)",
    reasoning: false,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 1.25, output: 10, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 32_768,
    compat: { supportsUsageInStreaming: true },
  },
  {
    id: "nano-gpt/anthropic/claude-opus-4.6",
    name: "Claude Opus 4.6 (via NanoGPT)",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 6, output: 30, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_768,
    compat: { supportsUsageInStreaming: true },
  },
];

// ---------------------------------------------------------------------------
// Exported for unit testing — call these directly without booting OpenClaw
// ---------------------------------------------------------------------------

/** Phase 1 static catalog builder */
export function buildProvider(): ModelProviderConfig {
  return {
    api: "openai-completions",
    baseUrl: NANOGPT_API_BASE,
    models: STATIC_MODELS,
  };
}

/** Phase 3 dynamic model resolution */
export function resolveDynamicModel(ctx: { modelId: string }): ReturnType<typeof mapNanoModelToOpenClaw> & { provider: string; api: "openai-completions"; baseUrl: string } {
  const normalizedId = ctx.modelId.startsWith("nano-gpt/") ? ctx.modelId : `nano-gpt/${ctx.modelId}`;
  const cached = cachedDynamicModels?.find((m) => m.id === ctx.modelId || m.id === normalizedId);
  if (cached) {
    return {
      id: cached.id,
      name: cached.name,
      provider: "nano-gpt",
      api: "openai-completions" as const,
      baseUrl: "https://nano-gpt.com/api/v1",
      reasoning: cached.reasoning,
      input: cached.input,
      cost: cached.cost,
      contextWindow: cached.contextWindow,
      maxTokens: cached.maxTokens,
      compat: { supportsUsageInStreaming: true },
    };
  }
  const modelId = ctx.modelId.replace(/^nano-gpt\//, "");
  return {
    id: ctx.modelId,
    name: modelId,
    provider: "nano-gpt",
    api: "openai-completions" as const,
    baseUrl: "https://nano-gpt.com/api/v1",
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
    compat: { supportsUsageInStreaming: true },
  };
}

/** Live text catalog — Phase 2. NanoGPT's model list when a key is available, else the static baseline. */
async function runTextCatalog(ctx: ProviderCatalogContext): Promise<ProviderCatalogResult> {
  const { apiKey } = ctx.resolveProviderApiKey(PROVIDER_ID);
  if (!apiKey) {
    return { provider: buildProvider() };
  }
  try {
    const dynamic = await fetchDynamicCatalog(ctx);
    if (dynamic) {
      cachedDynamicModels = dynamic.models;
      return {
        provider: {
          ...dynamic,
          apiKey,
        },
      };
    }
  } catch (e) {
    console.warn("Failed to fetch dynamic NanoGPT catalog, falling back to static:", e);
  }
  return { provider: buildProvider() };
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
