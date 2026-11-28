/**
 * NanoGPT Provider Plugin — Unit tests
 *
 * Tests the plugin entry and its exported helpers directly (no live OpenClaw
 * instance needed). The usage snapshot lives in usage.test.ts.
 * Run: pnpm test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  isProviderApiKeyConfiguredAsync,
  resolveEnvApiKey,
  resolveProviderAuthProfileApiKey,
} from "openclaw/plugin-sdk/provider-auth";
import type { ModelProviderDefinition, VideoGenerationProvider } from "../src/sdk";
import { getModelCatalog } from "../src/catalog";
import plugin, {
  buildProvider,
  prepareExtraParams,
  resetTextCatalogCache,
  resolveDynamicModel,
  TEXT_CATALOG_TTL_MS,
} from "../src/provider";
import { DEFAULT_VIDEO_MODEL, VIDEO_FALLBACK_MODELS } from "../src/video";
import { STATUS_TOOL_NAME } from "../src/status-tool";
import { jsonResponse, recordingApi, requestHeaders } from "./helpers";

vi.mock("openclaw/plugin-sdk/provider-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth")>();
  return {
    ...actual,
    isProviderApiKeyConfiguredAsync: vi.fn(),
    // Mocked so no test reads a real auth store or environment.
    resolveEnvApiKey: vi.fn(() => null),
    resolveProviderAuthProfileApiKey: vi.fn(async () => undefined),
  };
});
// The plugin warms the video catalog when it registers; keep that off the network.
vi.mock("../src/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/catalog")>();
  return { ...actual, getModelCatalog: vi.fn(async () => null) };
});

const mockedIsConfigured = vi.mocked(isProviderApiKeyConfiguredAsync);
const mockedEnvKey = vi.mocked(resolveEnvApiKey);
const mockedProfileKey = vi.mocked(resolveProviderAuthProfileApiKey);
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
  let now: number;

  beforeEach(() => {
    resetTextCatalogCache();
    mockedIsConfigured.mockResolvedValue(true);
    mockedProfileKey.mockResolvedValue(undefined);
    mockedEnvKey.mockReturnValue(null);
    now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
    resetTextCatalogCache();
  });

  const registeredProvider = () => {
    const { api, registered } = recordingApi();
    plugin.register(api);
    return registered.providers[0] as ModelProviderDefinition;
  };

  /** A catalog context: the host's key resolver and an environment with no NanoGPT key unless given. */
  const catalogCtx = (apiKey: string | undefined, extra: Record<string, unknown> = {}) =>
    ({ resolveProviderApiKey: vi.fn(() => ({ apiKey })), env: {}, ...extra }) as never;

  /** One accepted listing of a single model, as NanoGPT's detailed `/models` answers. */
  const liveListing = () =>
    vi.fn(async () =>
      jsonResponse({
        object: "list",
        data: [
          {
            id: "openai/gpt-5.2",
            name: "GPT 5.2",
            context_length: 400000,
            max_output_tokens: 128000,
            pricing: { prompt: 1.75, completion: 14 },
            capabilities: { vision: true, reasoning: true },
          },
        ],
      }),
    ) as unknown as typeof fetch;

  const GPT_ROW = {
    id: "nano-gpt/openai/gpt-5.2",
    name: "GPT 5.2",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1.75, output: 14, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 400_000,
    maxTokens: 128_000,
    compat: { supportsUsageInStreaming: true },
  };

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
    expect(provider.staticCatalog).toMatchObject({ order: "simple" });
    for (const hook of ["resolveDynamicModel", "prepareExtraParams", "wrapStreamFn", "resolveUsageAuth", "fetchUsageSnapshot"] as const) {
      expect(typeof provider[hook], hook).toBe("function");
    }
  });

  it("answers the catalog with null without a key and keeps the offline rows network-free in staticCatalog", async () => {
    const provider = registeredProvider();
    globalThis.fetch = vi.fn(async () => {
      throw new Error("no network without a key");
    }) as unknown as typeof fetch;

    expect(await provider.catalog!.run(catalogCtx(undefined))).toBeNull();
    expect(await provider.staticCatalog!.run(catalogCtx(undefined))).toEqual({ provider: buildProvider() });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("reports an accepted listing as a ready outcome with the ids the server listed", async () => {
    const provider = registeredProvider();
    globalThis.fetch = liveListing();

    const result = await provider.catalog!.run(catalogCtx("test-key"));

    expect(result).toEqual({
      provider: { api: "openai-completions", baseUrl: "https://nano-gpt.com/api/v1", apiKey: "test-key", models: [GPT_ROW] },
      outcomes: [
        {
          provider: "nano-gpt",
          status: "ready",
          modelIdCatalog: { baseUrl: "https://nano-gpt.com/api/v1", modelIds: ["openai/gpt-5.2"] },
        },
      ],
    });
    expect(requestHeaders(globalThis.fetch.mock.calls[0][1] as RequestInit).authorization).toBe("Bearer test-key");
    // The accepted listing now feeds dynamic model resolution.
    const resolved = resolveDynamicModel({ modelId: "nano-gpt/openai/gpt-5.2" });
    expect(resolved).toMatchObject({ name: "GPT 5.2", reasoning: true, contextWindow: 400_000 });
    expect(resolved.contextWindowSource).toBeUndefined();
  });

  it("marks the context window of a model the listing did not describe as an estimate", () => {
    resetTextCatalogCache();
    expect(resolveDynamicModel({ modelId: "nano-gpt/brand-new-model" })).toMatchObject({
      name: "brand-new-model",
      provider: "nano-gpt",
      contextWindow: 128_000,
      contextWindowSource: "synthetic",
      maxTokens: 8_192,
    });
  });

  it("lists no models for a rejected key and reports it as a catalog-scoped auth problem", async () => {
    const provider = registeredProvider();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => new Response('{"error":"Incorrect API key"}', { status: 401 })) as unknown as typeof fetch;

    const result = await provider.catalog!.run(catalogCtx("bad-key"));

    // A rejected credential has no account listing; two seed rows would only hide the failure.
    expect(result).toEqual({
      provider: { ...buildProvider(), models: [] },
      outcomes: [{ provider: "nano-gpt", status: "auth-rejected", rejectionScope: "catalog" }],
    });
    expect(warn).toHaveBeenCalled();
  });

  it("falls back to the offline rows before any listing was accepted and reports other failures as unavailable", async () => {
    const provider = registeredProvider();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => new Response("down", { status: 503 })) as unknown as typeof fetch;

    const result = await provider.catalog!.run(catalogCtx("test-key"));

    expect(result).toEqual({ provider: buildProvider(), outcomes: [{ provider: "nano-gpt", status: "unavailable" }] });
  });

  it("keeps showing the last accepted listing through a later outage", async () => {
    const provider = registeredProvider();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = liveListing();
    await provider.catalog!.run(catalogCtx("test-key"));

    // Long after the memo expired, NanoGPT becomes unreachable.
    now += TEXT_CATALOG_TTL_MS * 10;
    globalThis.fetch = vi.fn(async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const result = await provider.catalog!.run(catalogCtx("test-key"));

    expect(result).toEqual({
      provider: { api: "openai-completions", baseUrl: "https://nano-gpt.com/api/v1", apiKey: "test-key", models: [GPT_ROW] },
      outcomes: [{ provider: "nano-gpt", status: "unavailable" }],
    });

    // Another key never inherits a listing that was accepted for a different account.
    expect(await provider.catalog!.run(catalogCtx("another-key"))).toEqual({
      provider: buildProvider(),
      outcomes: [{ provider: "nano-gpt", status: "unavailable" }],
    });
  });

  /** Requests that fetched the model list itself; the credential check is a separate request. */
  const listingCalls = (fetchFn: ReturnType<typeof vi.fn>) =>
    fetchFn.mock.calls.filter(([url]) => String(url).includes("/api/v1/models?detailed=true"));

  it("reuses one listing until the TTL expires or the key changes", async () => {
    const provider = registeredProvider();
    const fetchFn = liveListing();
    globalThis.fetch = fetchFn;

    await provider.catalog!.run(catalogCtx("test-key"));
    await provider.catalog!.run(catalogCtx("test-key"));
    expect(listingCalls(fetchFn)).toHaveLength(1);
    // Each listing verifies the credential alongside it, with the same key.
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(String(fetchFn.mock.calls[1][0])).toContain("/api/subscription/v1/usage");
    expect(requestHeaders(fetchFn.mock.calls[1][1] as RequestInit).authorization).toBe("Bearer test-key");

    // Nothing is cached across expiry or a key change, so each asks again.
    now += TEXT_CATALOG_TTL_MS;
    await provider.catalog!.run(catalogCtx("test-key"));
    expect(listingCalls(fetchFn)).toHaveLength(2);

    await provider.catalog!.run(catalogCtx("another-key"));
    expect(listingCalls(fetchFn)).toHaveLength(3);
    const last = listingCalls(fetchFn).at(-1)!;
    expect(requestHeaders(last[1] as RequestInit).authorization).toBe("Bearer another-key");
  });

  it("reports a rejected key even though the public model list still answers", async () => {
    const provider = registeredProvider();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = vi.fn(async (url: string | URL | Request) =>
      String(url).includes("/subscription/v1/usage")
        ? new Response('{"error":"Missing or invalid inference API key"}', { status: 401 })
        : jsonResponse({ object: "list", data: [{ id: "openai/gpt-5.2" }] }),
    ) as unknown as typeof fetch;

    const result = await provider.catalog!.run(catalogCtx("bad-key"));

    expect(result).toEqual({
      provider: { ...buildProvider(), models: [] },
      outcomes: [{ provider: "nano-gpt", status: "auth-rejected", rejectionScope: "catalog" }],
    });
  });

  it("still accepts the listing when only the credential check is unavailable", async () => {
    const provider = registeredProvider();
    globalThis.fetch = vi.fn(async (url: string | URL | Request) =>
      String(url).includes("/subscription/v1/usage") ? new Response("down", { status: 500 }) : liveListing()(),
    ) as unknown as typeof fetch;

    await expect(provider.catalog!.run(catalogCtx("test-key"))).resolves.toMatchObject({ outcomes: [{ status: "ready" }] });
  });

  it("resolves an env var reference from the host instead of sending it as a token", async () => {
    const provider = registeredProvider();
    globalThis.fetch = liveListing();

    const result = await provider.catalog!.run(catalogCtx("NANOGPT_API_KEY", { env: { NANOGPT_API_KEY: "env-only-key" } }));

    expect(result).toMatchObject({ provider: { apiKey: "env-only-key" }, outcomes: [{ status: "ready" }] });
    for (const [, init] of (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls) {
      expect(requestHeaders(init as RequestInit).authorization).toBe("Bearer env-only-key");
    }

    // A reference with nothing behind it is no credential at all.
    resetTextCatalogCache();
    expect(await provider.catalog!.run(catalogCtx("NANOGPT_API_KEY", { env: {} }))).toBeNull();
  });

  it("does not resolve credentials or touch the network for a scoped caller that excludes nano-gpt", async () => {
    const provider = registeredProvider();
    globalThis.fetch = vi.fn(async () => {
      throw new Error("must not fetch");
    }) as unknown as typeof fetch;
    const ctx = catalogCtx("test-key", { providerIds: ["openai", "anthropic"] });

    expect(await provider.catalog!.run(ctx)).toBeNull();
    expect((ctx as { resolveProviderApiKey: ReturnType<typeof vi.fn> }).resolveProviderApiKey).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();

    // The same hook serves a scope that names this provider.
    globalThis.fetch = liveListing();
    await expect(provider.catalog!.run(catalogCtx("test-key", { providerIds: ["openai", "nano-gpt"] }))).resolves.toMatchObject({
      outcomes: [{ status: "ready" }],
    });
  });

  it("lists models for an env-only key when the host resolver has none", async () => {
    const provider = registeredProvider();
    globalThis.fetch = liveListing();

    const result = await provider.catalog!.run(catalogCtx(undefined, { env: { NANOGPT_API_KEY: "env-only-key" } }));

    expect(result).toMatchObject({ provider: { apiKey: "env-only-key" }, outcomes: [{ status: "ready" }] });
    expect(requestHeaders(globalThis.fetch.mock.calls[0][1] as RequestInit).authorization).toBe("Bearer env-only-key");
  });

  it("lists the text models in the unified model catalog", async () => {
    const { api, registered } = recordingApi();
    plugin.register(api);

    const catalog = registered.modelCatalogs[0] as { provider: string; kinds: string[]; liveCatalog: (ctx: unknown) => Promise<unknown[]> };
    expect(catalog.provider).toBe("nano-gpt");
    expect(catalog.kinds).toEqual(["text"]);

    expect(await catalog.liveCatalog(catalogCtx(undefined))).toEqual([]);

    globalThis.fetch = liveListing();
    expect(await catalog.liveCatalog(catalogCtx("test-key"))).toEqual([
      { kind: "text", provider: "nano-gpt", model: "nano-gpt/openai/gpt-5.2", label: "GPT 5.2", source: "live" },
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

describe("buildProvider (offline baseline)", () => {
  it("returns a provider object with api and baseUrl", () => {
    const result = buildProvider();
    expect(result.api).toBe("openai-completions");
    expect(result.baseUrl).toBe("https://nano-gpt.com/api/v1");
  });

  it("returns 2 hardcoded models", () => {
    const result = buildProvider();
    expect(result.models).toHaveLength(2);
  });

  it("includes gpt-5.2 model with vision and reasoning", () => {
    const gpt = buildProvider().models.find((m) => m.id === "nano-gpt/openai/gpt-5.2");
    expect(gpt).toBeDefined();
    expect(gpt!.reasoning).toBe(true);
    expect(gpt!.input).toContain("image");
  });

  it("includes claude-opus-4.6 model with reasoning", () => {
    const claude = buildProvider().models.find((m) => m.id === "nano-gpt/anthropic/claude-opus-4.6");
    expect(claude).toBeDefined();
    expect(claude!.reasoning).toBe(true);
    expect(claude!.input).toContain("image");
  });

  it("quotes both models per million tokens, as OpenClaw's catalog does, with their current limits", () => {
    const gpt = buildProvider().models.find((m) => m.id === "nano-gpt/openai/gpt-5.2");
    expect(gpt!.cost).toEqual({ input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 });
    expect(gpt!.contextWindow).toBe(400_000);
    expect(gpt!.maxTokens).toBe(128_000);

    const claude = buildProvider().models.find((m) => m.id === "nano-gpt/anthropic/claude-opus-4.6");
    expect(claude!.cost).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(claude!.contextWindow).toBe(1_000_000);
    expect(claude!.maxTokens).toBe(128_000);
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
