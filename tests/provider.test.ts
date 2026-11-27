/**
 * NanoGPT Provider Plugin — Unit tests
 *
 * Tests the plugin entry and its exported helpers directly (no live OpenClaw
 * instance needed). The usage snapshot lives in usage.test.ts.
 * Run: pnpm test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import type { ModelProviderDefinition, VideoGenerationProvider } from "../src/sdk";
import { getModelCatalog } from "../src/catalog";
import plugin, { buildProvider, prepareExtraParams, resolveDynamicModel } from "../src/provider";
import { DEFAULT_VIDEO_MODEL, VIDEO_FALLBACK_MODELS } from "../src/video";
import { STATUS_TOOL_NAME } from "../src/status-tool";
import { jsonResponse, recordingApi } from "./helpers";

vi.mock("openclaw/plugin-sdk/provider-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth")>();
  return { ...actual, isProviderApiKeyConfiguredAsync: vi.fn() };
});
// The plugin warms the video catalog when it registers; keep that off the network.
vi.mock("../src/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/catalog")>();
  return { ...actual, getModelCatalog: vi.fn(async () => null) };
});

const mockedIsConfigured = vi.mocked(isProviderApiKeyConfiguredAsync);
const mockedGetCatalog = vi.mocked(getModelCatalog);

// ---------------------------------------------------------------------------
// Plugin export shape
// ---------------------------------------------------------------------------

describe("nano-gpt provider plugin", () => {
  it("should export a plugin object", () => {
    expect(plugin).toBeDefined();
    expect(typeof plugin).toBe("object");
  });

  it("should have id 'nano-gpt'", () => {
    expect(plugin.id).toBe("nano-gpt");
  });
});

// ---------------------------------------------------------------------------
// Plugin registration
// ---------------------------------------------------------------------------

describe("plugin registration", () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    mockedIsConfigured.mockResolvedValue(true);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it("registers the text provider with auth, catalog and usage hooks", () => {
    const { api, registered, spies } = recordingApi();
    plugin.register(api);

    expect(spies.registerProvider).toHaveBeenCalledTimes(1);
    const provider = registered.providers[0] as ModelProviderDefinition;
    expect(provider.id).toBe("nano-gpt");
    expect(provider.label).toBe("NanoGPT");
    expect(provider.envVars).toEqual(["NANOGPT_API_KEY"]);
    expect(provider.auth).toHaveLength(1);
    expect(provider.auth?.[0]).toMatchObject({
      id: "api-key",
      kind: "api_key",
      label: "NanoGPT API key",
      wizard: { choiceId: "nano-gpt-api-key", groupId: "nano-gpt", groupLabel: "NanoGPT", methodId: "api-key", onboardingScopes: ["text-inference"] },
    });
    expect(provider.catalog).toMatchObject({ order: "simple" });
    for (const hook of ["resolveDynamicModel", "prepareExtraParams", "wrapStreamFn", "resolveUsageAuth", "fetchUsageSnapshot"] as const) {
      expect(typeof provider[hook], hook).toBe("function");
    }
  });

  it("answers the catalog with the static baseline without a key and with live models for a key", async () => {
    const { api, registered } = recordingApi();
    plugin.register(api);
    const provider = registered.providers[0] as ModelProviderDefinition;

    const anonymous = await provider.catalog!.run({ resolveProviderApiKey: () => ({ apiKey: undefined }) } as never);
    expect(anonymous).toEqual({ provider: buildProvider() });

    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        object: "list",
        data: [{ id: "openai/gpt-5.2", name: "GPT 5.2", pricing: { prompt: 1.75, completion: 14 }, capabilities: { vision: true, reasoning: true } }],
      }),
    ) as unknown as typeof fetch;
    const live = await provider.catalog!.run({ resolveProviderApiKey: () => ({ apiKey: "test-key" }) } as never);

    expect(live).toMatchObject({
      provider: { api: "openai-completions", apiKey: "test-key", models: [expect.objectContaining({ id: "nano-gpt/openai/gpt-5.2" })] },
    });
    // The live catalog now feeds dynamic model resolution.
    expect(resolveDynamicModel({ modelId: "nano-gpt/openai/gpt-5.2" })).toMatchObject({ name: "GPT 5.2", reasoning: true });
  });

  it("falls back to the static baseline when the live catalog fails", async () => {
    const { api, registered } = recordingApi();
    plugin.register(api);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch;

    const result = await (registered.providers[0] as ModelProviderDefinition).catalog!.run({
      resolveProviderApiKey: () => ({ apiKey: "bad-key" }),
    } as never);

    expect(result).toEqual({ provider: buildProvider() });
    expect(warn).toHaveBeenCalled();
  });

  it("lists the text models in the unified model catalog", async () => {
    const { api, registered } = recordingApi();
    plugin.register(api);

    const catalog = registered.modelCatalogs[0] as { provider: string; kinds: string[]; liveCatalog: (ctx: unknown) => Promise<unknown[]> };
    expect(catalog.provider).toBe("nano-gpt");
    expect(catalog.kinds).toEqual(["text"]);

    const rows = await catalog.liveCatalog({ resolveProviderApiKey: () => ({ apiKey: undefined }) });
    expect(rows).toEqual([
      { kind: "text", provider: "nano-gpt", model: "nano-gpt/openai/gpt-5.2", label: "GPT-5.2 (via NanoGPT)", source: "live" },
      { kind: "text", provider: "nano-gpt", model: "nano-gpt/anthropic/claude-opus-4.6", label: "Claude Opus 4.6 (via NanoGPT)", source: "live" },
    ]);
  });

  it("registers NanoGPT as a video generation provider and warms its catalog", async () => {
    const { api, registered } = recordingApi();
    plugin.register(api);

    const video = registered.videoProviders[0] as VideoGenerationProvider;
    expect(video.id).toBe("nano-gpt");
    expect(video.label).toBe("NanoGPT");
    expect(video.defaultModel).toBe(DEFAULT_VIDEO_MODEL);
    expect(video.models).toEqual(VIDEO_FALLBACK_MODELS);
    expect(typeof video.generateVideo).toBe("function");

    await expect(video.isConfiguredAsync!({} as never)).resolves.toBe(true);
    expect(mockedIsConfigured).toHaveBeenCalledWith(expect.objectContaining({ provider: "nano-gpt" }));
    expect(mockedGetCatalog).toHaveBeenCalled();
  });

  it("registers the status tool under its own name", () => {
    const { api, registered } = recordingApi();
    plugin.register(api);

    expect(registered.tools).toHaveLength(1);
    expect(registered.tools[0].tool).toMatchObject({ name: STATUS_TOOL_NAME });
    expect(registered.tools[0].options).toEqual({ name: STATUS_TOOL_NAME });
  });
});

// ---------------------------------------------------------------------------
// Static catalog — buildProvider
// ---------------------------------------------------------------------------

describe("buildProvider (Phase 1 — static catalog)", () => {
  it("returns a provider object with api and baseUrl", () => {
    const result = buildProvider();
    expect(result.api).toBe("openai-completions");
    expect(result.baseUrl).toBe("https://nano-gpt.com/api/v1");
  });

  it("returns 2 hardcoded models", () => {
    const result = buildProvider();
    expect(result.models).toHaveLength(2);
  });

  it("includes gpt-5.2 model with vision", () => {
    const result = buildProvider();
    const gpt = result.models.find((m) => m.id === "nano-gpt/openai/gpt-5.2");
    expect(gpt).toBeDefined();
    expect(gpt!.reasoning).toBe(false);
    expect(gpt!.input).toContain("image");
  });

  it("includes claude-opus-4.6 model with reasoning", () => {
    const result = buildProvider();
    const claude = result.models.find((m) => m.id === "nano-gpt/anthropic/claude-opus-4.6");
    expect(claude).toBeDefined();
    expect(claude!.reasoning).toBe(true);
    expect(claude!.input).toContain("image");
  });

  it("both models have correct cost and contextWindow", () => {
    const result = buildProvider();
    const gpt = result.models.find((m) => m.id === "nano-gpt/openai/gpt-5.2");
    expect(gpt!.cost.input).toBe(1.25);
    expect(gpt!.cost.output).toBe(10);
    expect(gpt!.contextWindow).toBe(128_000);
    expect(gpt!.maxTokens).toBe(32_768);
  });
});

// ---------------------------------------------------------------------------
// Dynamic model resolution — resolveDynamicModel
// ---------------------------------------------------------------------------

describe("resolveDynamicModel (Phase 3)", () => {
  it("returns correct shape for arbitrary model ID", () => {
    const model = resolveDynamicModel({ modelId: "nano-gpt/qwen/qwen3-coder" });
    expect(model.id).toBe("nano-gpt/qwen/qwen3-coder");
    expect(model.provider).toBe("nano-gpt");
    expect(model.api).toBe("openai-completions");
    expect(model.baseUrl).toBe("https://nano-gpt.com/api/v1");
  });

  it("strips leading nano-gpt/ prefix from name", () => {
    const model = resolveDynamicModel({ modelId: "nano-gpt/qwen/qwen3-coder" });
    expect(model.name).toBe("qwen/qwen3-coder");
  });

  it("defaults to text-only input", () => {
    const model = resolveDynamicModel({ modelId: "nano-gpt/qwen/qwen3-coder" });
    expect(model.input).toEqual(["text"]);
  });

  it("defaults reasoning to false for unknown models", () => {
    const model = resolveDynamicModel({ modelId: "nano-gpt/qwen/qwen3-coder" });
    expect(model.reasoning).toBe(false);
  });

  it("defaults to safe context window and maxTokens", () => {
    const model = resolveDynamicModel({ modelId: "nano-gpt/qwen/qwen3-coder" });
    expect(model.contextWindow).toBe(128_000);
    expect(model.maxTokens).toBe(8_192);
  });

  it("defaults cost to zero for unknown models", () => {
    const model = resolveDynamicModel({ modelId: "nano-gpt/qwen/qwen3-coder" });
    expect(model.cost.input).toBe(0);
    expect(model.cost.output).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// prepareExtraParams
// ---------------------------------------------------------------------------

describe("prepareExtraParams", () => {
  it("adds stream_options with include_usage: true to extraParams", () => {
    const ctx = { extraParams: { foo: "bar" } };
    const result = prepareExtraParams(ctx);
    expect(result).toEqual({ foo: "bar", stream_options: { include_usage: true } });
  });

  it("returns { stream_options: { include_usage: true } } when extraParams is undefined", () => {
    const ctx = { extraParams: undefined };
    const result = prepareExtraParams(ctx);
    expect(result).toEqual({ stream_options: { include_usage: true } });
  });

  it("returns { stream_options: { include_usage: true } } when extraParams is null", () => {
    const ctx = { extraParams: null };
    const result = prepareExtraParams(ctx);
    expect(result).toEqual({ stream_options: { include_usage: true } });
  });
});
