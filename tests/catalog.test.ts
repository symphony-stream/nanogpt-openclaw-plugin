import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NanoGptApiError } from "../src/api";
import {
  checkApiKey,
  DEFAULT_MAX_OUTPUT_TOKENS,
  fetchDynamicCatalog,
  fetchModelCatalog,
  getModelCatalog,
  mapNanoModelToOpenClaw,
  MODEL_CATALOG_FAILURE_RETRY_MS,
  MODEL_CATALOG_TTL_MS,
  peekModelCatalog,
  resetModelCatalogCache,
  summarizePricing,
} from "../src/catalog";
import { jsonResponse, requestHeaders, requestPath } from "./helpers";

// ---------------------------------------------------------------------------
// Model mapping tests
// ---------------------------------------------------------------------------

describe("mapNanoModelToOpenClaw", () => {
  it("maps a complete NanoGPT model correctly", () => {
    const raw = {
      id: "openai/gpt-5.2",
      name: "GPT-5.2",
      context_length: 400000,
      max_output_tokens: 128000,
      pricing: { prompt: 1.75, completion: 14, cacheReadInputPer1kTokens: 0.000175 },
      capabilities: { vision: true, reasoning: true },
    };
    const mapped = mapNanoModelToOpenClaw(raw);
    expect(mapped.id).toBe("nano-gpt/openai/gpt-5.2");
    expect(mapped.name).toBe("GPT-5.2");
    expect(mapped.reasoning).toBe(true);
    expect(mapped.input).toEqual(["text", "image"]);
    expect(mapped.contextWindow).toBe(400_000);
    expect(mapped.maxTokens).toBe(128_000);
    expect(mapped.compat).toEqual({ supportsUsageInStreaming: true });
    expect(mapped.cost.input).toBe(1.75);
    expect(mapped.cost.output).toBe(14);
    expect(mapped.cost.cacheRead).toBeCloseTo(0.175, 12);
    expect(mapped.cost.cacheWrite).toBe(0);
  });

  it("reports prices per million tokens, the unit OpenClaw's catalog and usage accounting use", () => {
    // NanoGPT quotes prompt and completion per million tokens and cache prices per thousand.
    const claude = mapNanoModelToOpenClaw({
      id: "anthropic/claude-opus-4.6",
      pricing: { prompt: 5, completion: 25, cacheReadInputPer1kTokens: 0.0005, cacheWriteInputPer1kTokens: 0.00625 },
    });
    expect(claude.cost.input).toBe(5);
    expect(claude.cost.output).toBe(25);
    expect(claude.cost.cacheRead).toBeCloseTo(0.5, 12);
    expect(claude.cost.cacheWrite).toBeCloseTo(6.25, 12);
  });

  it("handles missing name (falls back to id)", () => {
    const raw = {
      id: "openai/gpt-5.2",
      context_length: 128000,
      max_output_tokens: 32768,
      pricing: { prompt: 1.25, completion: 10 },
      capabilities: { vision: false, reasoning: true },
    };
    const mapped = mapNanoModelToOpenClaw(raw);
    expect(mapped.name).toBe("openai/gpt-5.2");
    expect(mapped.reasoning).toBe(true);
    expect(mapped.input).toEqual(["text"]);
    expect(mapped.cost.input).toBe(1.25);
    expect(mapped.cost.output).toBe(10);
  });

  it("leaves the context window out when NanoGPT does not report it", () => {
    const raw = {
      id: "openai/gpt-5.2",
      name: "GPT-5.2",
      context_length: null,
      max_output_tokens: null,
      pricing: { prompt: 0, completion: 0 },
      capabilities: { vision: false, reasoning: false },
    };
    const mapped = mapNanoModelToOpenClaw(raw);
    // The runtime supplies its own estimate instead of trusting an invented limit.
    expect("contextWindow" in mapped).toBe(false);
    // A catalog row still needs an output budget.
    expect(mapped.maxTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
  });

  it("handles null pricing (sets cost to 0)", () => {
    const raw = {
      id: "openai/gpt-5.2",
      name: "GPT-5.2",
      context_length: 128000,
      max_output_tokens: 32768,
      pricing: null,
      capabilities: { vision: false, reasoning: false },
    };
    const mapped = mapNanoModelToOpenClaw(raw);
    expect(mapped.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("handles missing capabilities (defaults to text-only, no reasoning)", () => {
    const raw = {
      id: "openai/gpt-5.2",
      name: "GPT-5.2",
      context_length: 128000,
      max_output_tokens: 32768,
      pricing: { prompt: 1.25, completion: 10 },
    };
    const mapped = mapNanoModelToOpenClaw(raw);
    expect(mapped.reasoning).toBe(false);
    expect(mapped.input).toEqual(["text"]);
  });

  it("ignores prices and limits that are not usable numbers and never prefixes an id twice", () => {
    const mapped = mapNanoModelToOpenClaw({
      id: "nano-gpt/m",
      context_length: 0,
      max_output_tokens: -5,
      pricing: { prompt: "1.5" as unknown as number, completion: -2, cacheReadInputPer1kTokens: Number.NaN },
    });
    expect(mapped.id).toBe("nano-gpt/m");
    expect(mapped.name).toBe("nano-gpt/m"); // no name: falls back to the raw id
    expect(mapped.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect("contextWindow" in mapped).toBe(false);
    expect(mapped.maxTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
  });
});

// ---------------------------------------------------------------------------
// Text catalog fetcher tests (mocked network)
// ---------------------------------------------------------------------------

describe("fetchDynamicCatalog", () => {
  const realFetch = globalThis.fetch;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    globalThis.fetch = mockFetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it("returns null when no API key is available", async () => {
    const result = await fetchDynamicCatalog({
      resolveProviderApiKey: () => ({ apiKey: undefined }),
    } as never);
    expect(result).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns the catalog with the ids exactly as the server listed them", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        object: "list",
        data: [
          {
            id: "openai/gpt-5.2",
            name: "GPT-5.2",
            context_length: 400000,
            max_output_tokens: 128000,
            pricing: { prompt: 1.75, completion: 14 },
            capabilities: { vision: true, reasoning: true },
          },
          {
            id: "anthropic/claude-opus-4.6",
            name: "Claude Opus 4.6",
            context_length: 1000000,
            max_output_tokens: 128000,
            pricing: { prompt: 5, completion: 25 },
            capabilities: { vision: true, reasoning: true },
          },
          { name: "row without an id is dropped" },
        ],
      }),
    );

    const result = await fetchDynamicCatalog({
      resolveProviderApiKey: () => ({ apiKey: "test-key" }),
    } as never);

    expect(result?.api).toBe("openai-completions");
    expect(result?.baseUrl).toBe("https://nano-gpt.com/api/v1");
    expect(result?.modelIds).toEqual(["openai/gpt-5.2", "anthropic/claude-opus-4.6"]);
    expect(result?.models).toHaveLength(2);

    const model1 = result?.models[0];
    expect(model1.id).toBe("nano-gpt/openai/gpt-5.2");
    expect(model1.reasoning).toBe(true);
    expect(model1.input).toEqual(["text", "image"]);
    expect(model1.contextWindow).toBe(400_000);
    expect(model1.maxTokens).toBe(128_000);

    const model2 = result?.models[1];
    expect(model2.id).toBe("nano-gpt/anthropic/claude-opus-4.6");
    expect(model2.reasoning).toBe(true);
    expect(model2.input).toEqual(["text", "image"]);
    expect(model2.contextWindow).toBe(1_000_000);
    expect(model2.maxTokens).toBe(128_000);
  });

  it("keeps an empty successful listing empty", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ object: "list", data: [] }));
    const result = await fetchDynamicCatalog({ resolveProviderApiKey: () => ({ apiKey: "test-key" }) } as never);
    expect(result).toMatchObject({ models: [], modelIds: [] });
  });

  it("authenticates with the bearer key and bounds the request with a timeout signal", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ data: [] }));
    await fetchDynamicCatalog({ resolveProviderApiKey: () => ({ apiKey: "test-key" }) } as never);

    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toBe("https://nano-gpt.com/api/v1/models?detailed=true");
    expect(requestHeaders(init as RequestInit)).toMatchObject({
      authorization: "Bearer test-key",
      "content-type": "application/json",
    });
    expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it("follows the caller's abort signal so shutdown can cancel the listing", async () => {
    const controller = new AbortController();
    mockFetch.mockResolvedValueOnce(jsonResponse({ data: [] }));
    await fetchDynamicCatalog({
      resolveProviderApiKey: () => ({ apiKey: "test-key" }),
      signal: controller.signal,
    } as never);
    controller.abort();
    expect((mockFetch.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
  });

  it("reports a rejected listing with the HTTP status and the vendor message", async () => {
    mockFetch.mockResolvedValueOnce(new Response('{"error":"Incorrect API key"}', { status: 401 }));
    const error = await fetchDynamicCatalog({
      resolveProviderApiKey: () => ({ apiKey: "bad-key" }),
    } as never).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NanoGptApiError);
    expect(error).toMatchObject({ status: 401, message: "NanoGPT catalog fetch failed: HTTP 401 — Incorrect API key" });
  });

  it("handles missing/null fields in API response", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        object: "list",
        data: [
          {
            id: "openai/gpt-5.2",
            // missing name
            context_length: null, // null
            max_output_tokens: 32768,
            pricing: { prompt: null, completion: 10 }, // null prompt
            capabilities: { vision: false, reasoning: null }, // null reasoning
          },
        ],
      }),
    );

    const result = await fetchDynamicCatalog({
      resolveProviderApiKey: () => ({ apiKey: "test-key" }),
    } as never);

    expect(result?.models).toHaveLength(1);
    const model = result?.models[0];
    expect(model.id).toBe("nano-gpt/openai/gpt-5.2");
    expect(model.name).toBe("openai/gpt-5.2"); // falls back to id
    expect("contextWindow" in model).toBe(false); // not reported, so not invented
    expect(model.maxTokens).toBe(32_768);
    expect(model.cost.input).toBe(0); // null pricing -> 0
    expect(model.cost.output).toBe(10); // per million tokens, as quoted
    expect(model.reasoning).toBe(false); // null reasoning -> false
    expect(model.input).toEqual(["text"]); // no vision -> text-only
  });
});

// ---------------------------------------------------------------------------
// Full model catalog (text + video + image + audio + embedding)
// ---------------------------------------------------------------------------

const LISTS: Record<string, unknown[]> = {
  "/api/v1/models?detailed=true": [{ id: "openai/gpt-5.2", name: "GPT 5.2" }],
  "/api/v1/video-models": [{ id: "veo3-video", capabilities: { text_to_video: true } }],
  "/api/v1/image-models": [{ id: "kling-image-v4" }, { name: "no id, dropped" }],
  "/api/v1/audio-models": [{ id: "elevenlabs-multilingual-v2" }],
  "/api/v1/embedding-models": [{ id: "text-embedding-3-small", dimensions: 1536 }],
};

/** Serves the five model lists; `overrides` replaces individual responses by path. */
function catalogFetch(overrides: Record<string, () => Response> = {}) {
  return vi.fn(async (input: string | URL | Request) => {
    const path = requestPath(input);
    if (overrides[path]) return overrides[path]();
    const items = LISTS[path];
    return items ? jsonResponse({ object: "list", data: items, meta: { count: items.length } }) : new Response("nf", { status: 404 });
  });
}

describe("fetchModelCatalog", () => {
  it("fetches all five model lists in parallel", async () => {
    const fetchFn = catalogFetch();
    const catalog = await fetchModelCatalog({ fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(5);
    expect(catalog.counts).toEqual({ text: 1, video: 1, image: 1, audio: 1, embedding: 1 });
    expect(catalog.failedKinds).toEqual([]);
    expect(catalog.text[0].id).toBe("openai/gpt-5.2");
    expect(catalog.video[0].id).toBe("veo3-video");
    expect(catalog.image.map((model) => model.id)).toEqual(["kling-image-v4"]);
    expect(catalog.audio[0].id).toBe("elevenlabs-multilingual-v2");
    expect(catalog.embedding[0].dimensions).toBe(1536);
    expect(catalog.fetchedAt).toBeGreaterThan(0);
  });

  it("reads the lists without a key and authenticates when one is given", async () => {
    const anonymous = catalogFetch();
    await fetchModelCatalog({ fetchFn: anonymous });
    expect(requestHeaders(anonymous.mock.calls[0][1] as RequestInit).authorization).toBeUndefined();

    const authenticated = catalogFetch();
    await fetchModelCatalog({ fetchFn: authenticated, apiKey: "test-key" });
    for (const call of authenticated.mock.calls) {
      expect(requestHeaders(call[1] as RequestInit).authorization).toBe("Bearer test-key");
    }
  });

  it("keeps the lists that succeed when one endpoint fails", async () => {
    const fetchFn = catalogFetch({ "/api/v1/video-models": () => new Response("boom", { status: 500 }) });
    const catalog = await fetchModelCatalog({ fetchFn });

    expect(catalog.failedKinds).toEqual(["video"]);
    expect(catalog.video).toEqual([]);
    expect(catalog.counts.video).toBe(0);
    expect(catalog.text).toHaveLength(1);
    expect(catalog.embedding).toHaveLength(1);
  });

  it("treats a list without data[] as a failed kind", async () => {
    const fetchFn = catalogFetch({ "/api/v1/audio-models": () => jsonResponse({ object: "list" }) });
    const catalog = await fetchModelCatalog({ fetchFn });
    expect(catalog.failedKinds).toEqual(["audio"]);
  });

  it("throws the first error when every list fails", async () => {
    const fetchFn = vi.fn(async () => new Response("down", { status: 503 }));
    await expect(fetchModelCatalog({ fetchFn })).rejects.toThrow("503");
  });
});

describe("getModelCatalog cache", () => {
  const realFetch = globalThis.fetch;
  let now: number;

  beforeEach(() => {
    resetModelCatalogCache();
    now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    resetModelCatalogCache();
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it("is empty until the first fetch settles", () => {
    expect(peekModelCatalog()).toBeNull();
  });

  it("reuses a snapshot until the TTL expires, then refreshes", async () => {
    const fetchFn = catalogFetch();
    globalThis.fetch = fetchFn;

    const first = await getModelCatalog();
    expect(peekModelCatalog()).toBe(first);
    expect(fetchFn).toHaveBeenCalledTimes(5);

    now += MODEL_CATALOG_TTL_MS - 1;
    expect(await getModelCatalog()).toBe(first);
    expect(fetchFn).toHaveBeenCalledTimes(5);

    now += 2;
    const refreshed = await getModelCatalog();
    expect(refreshed).not.toBe(first);
    expect(fetchFn).toHaveBeenCalledTimes(10);
  });

  it("shares one in-flight request between concurrent callers", async () => {
    const fetchFn = catalogFetch();
    globalThis.fetch = fetchFn;

    const [a, b, c] = await Promise.all([getModelCatalog(), getModelCatalog(), getModelCatalog()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(fetchFn).toHaveBeenCalledTimes(5);
  });

  it("does not retry a failed refresh immediately", async () => {
    let fail = true;
    const fetchFn = vi.fn(async () => (fail ? new Response("down", { status: 503 }) : jsonResponse({ data: [] })));
    globalThis.fetch = fetchFn;

    await expect(getModelCatalog()).rejects.toThrow("503");
    expect(fetchFn).toHaveBeenCalledTimes(5);
    expect(peekModelCatalog()).toBeNull();

    await expect(getModelCatalog()).rejects.toThrow("503");
    expect(fetchFn).toHaveBeenCalledTimes(5);

    fail = false;
    now += MODEL_CATALOG_FAILURE_RETRY_MS;
    await getModelCatalog();
    expect(fetchFn).toHaveBeenCalledTimes(10);
  });

  it("always hits the network for a caller-supplied transport", async () => {
    const fetchFn = catalogFetch();
    await getModelCatalog({ fetchFn });
    await getModelCatalog({ fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(10);
    expect(peekModelCatalog()).toBeNull();
  });
});

describe("summarizePricing", () => {
  it("describes text and embedding prices per million tokens", () => {
    expect(summarizePricing("text", { prompt: 1.75, completion: 14 })).toBe("$1.75 in / $14 out per 1M tokens");
    expect(summarizePricing("embedding", { per_million_tokens: 0.005 })).toBe("$0.005 per 1M tokens");
  });

  it("describes video prices per second or per video", () => {
    expect(summarizePricing("video", { per_second_by_resolution: { "480p": 0.012, "720p": 0.024 } })).toBe("from $0.012/s");
    expect(summarizePricing("video", { per_second: 0.05 })).toBe("from $0.05/s");
    expect(summarizePricing("video", { per_video: 0.5 })).toBe("$0.50 per video");
    expect(summarizePricing("video", { minimum: 0.17 })).toBe("min $0.17");
  });

  it("describes image and audio prices", () => {
    expect(summarizePricing("image", { per_image: { "2048x2048": 0.063, "1024x1024": 0.04 } })).toBe("from $0.04 per image");
    expect(summarizePricing("audio", { per_thousand_chars: 0.02 })).toBe("$0.02 per 1k chars");
    expect(summarizePricing("audio", { per_minute: 0.1 })).toBe("$0.10/min");
    expect(summarizePricing("audio", { per_generation: { voice: 0.05 } })).toBe("from $0.05 per generation");
  });

  it("says so when the pricing shape is unknown or missing", () => {
    expect(summarizePricing("video", null)).toBe("unknown");
    expect(summarizePricing("image", { tariffs: [] })).toBe("see catalog");
  });
});

// ---------------------------------------------------------------------------
// Credential check alongside the public model list
// ---------------------------------------------------------------------------

describe("checkApiKey", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  const respond = (status: number, body: unknown) =>
    vi.fn(async () => jsonResponse(body, { status })) as unknown as typeof fetch;

  it("accepts a key the usage endpoint answers", async () => {
    const fetchFn = respond(200, { active: true });
    await expect(checkApiKey("sk-nano-test", { fetchFn })).resolves.toBe("ok");

    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(String(url)).toBe("https://nano-gpt.com/api/subscription/v1/usage");
    expect(requestHeaders(init as RequestInit).authorization).toBe("Bearer sk-nano-test");
  });

  it("rejects a key the usage endpoint refuses with 401 or 403", async () => {
    await expect(checkApiKey("bad", { fetchFn: respond(401, { error: "Missing or invalid inference API key" }) })).resolves.toBe("rejected");
    await expect(checkApiKey("bad", { fetchFn: respond(403, {}) })).resolves.toBe("rejected");
  });

  it("stays unknown on any other failure, so a broken check never blocks a listing", async () => {
    await expect(checkApiKey("k", { fetchFn: respond(500, {}) })).resolves.toBe("unknown");
    const offline = vi.fn(async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(checkApiKey("k", { fetchFn: offline })).resolves.toBe("unknown");
  });
});
