import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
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
      context_length: 128000,
      max_output_tokens: 32768,
      pricing: { prompt: 1.25, completion: 10 },
      capabilities: { vision: true, reasoning: false },
    };
    const mapped = mapNanoModelToOpenClaw(raw);
    expect(mapped.id).toBe("nano-gpt/openai/gpt-5.2");
    expect(mapped.name).toBe("GPT-5.2");
    expect(mapped.reasoning).toBe(false);
    expect(mapped.input).toEqual(["text", "image"]);
    expect(mapped.cost.input).toBe(1.25 / 1_000_000);
    expect(mapped.cost.output).toBe(10 / 1_000_000);
    expect(mapped.contextWindow).toBe(128_000);
    expect(mapped.maxTokens).toBe(32_768);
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
  });

  it("handles null context_length and max_output_tokens (uses defaults)", () => {
    const raw = {
      id: "openai/gpt-5.2",
      name: "GPT-5.2",
      context_length: null,
      max_output_tokens: null,
      pricing: { prompt: 0, completion: 0 },
      capabilities: { vision: false, reasoning: false },
    };
    const mapped = mapNanoModelToOpenClaw(raw);
    expect(mapped.contextWindow).toBe(128_000);
    expect(mapped.maxTokens).toBe(8_192);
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
    expect(mapped.cost.input).toBe(0);
    expect(mapped.cost.output).toBe(0);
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
    } as any);
    expect(result).toBeNull();
  });

  it("returns catalog when API key is available", async () => {
    const mockResponse = {
      object: "list",
      data: [
        {
          id: "openai/gpt-5.2",
          name: "GPT-5.2",
          context_length: 128000,
          max_output_tokens: 32768,
          pricing: { prompt: 1.25, completion: 10 },
          capabilities: { vision: true, reasoning: false },
        },
        {
          id: "anthropic/claude-opus-4.6",
          name: "Claude Opus 4.6",
          context_length: 200000,
          max_output_tokens: 32768,
          pricing: { prompt: 6, completion: 30 },
          capabilities: { vision: true, reasoning: true },
        },
      ],
    };

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(mockResponse),
    });

    const result = await fetchDynamicCatalog({
      resolveProviderApiKey: () => ({ apiKey: "test-key" }),
    } as any);

    expect(result).not.toBeNull();
    expect(result?.api).toBe("openai-completions");
    expect(result?.baseUrl).toBe("https://nano-gpt.com/api/v1");
    expect(result?.models).toHaveLength(2);

    // Check first model
    const model1 = result?.models[0];
    expect(model1.id).toBe("nano-gpt/openai/gpt-5.2");
    expect(model1.reasoning).toBe(false);
    expect(model1.input).toEqual(["text", "image"]);
    expect(model1.contextWindow).toBe(128_000);
    expect(model1.maxTokens).toBe(32_768);

    // Check second model
    const model2 = result?.models[1];
    expect(model2.id).toBe("nano-gpt/anthropic/claude-opus-4.6");
    expect(model2.reasoning).toBe(true);
    expect(model2.input).toEqual(["text", "image"]);
    expect(model2.contextWindow).toBe(200_000);
    expect(model2.maxTokens).toBe(32_768);
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
    });

    await expect(
      fetchDynamicCatalog({
        resolveProviderApiKey: () => ({ apiKey: "bad-key" }),
      } as any)
    ).rejects.toThrow("NanoGPT catalog fetch failed: 401 Unauthorized");
  });

  it("handles missing/null fields in API response", async () => {
    const mockResponse = {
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
    };

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(mockResponse),
    });

    const result = await fetchDynamicCatalog({
      resolveProviderApiKey: () => ({ apiKey: "test-key" }),
    } as any);

    expect(result?.models).toHaveLength(1);
    const model = result?.models[0];
    expect(model.id).toBe("nano-gpt/openai/gpt-5.2");
    expect(model.name).toBe("openai/gpt-5.2"); // falls back to id
    expect(model.contextWindow).toBe(128_000); // default for null
    expect(model.maxTokens).toBe(32_768);
    expect(model.cost.input).toBe(0); // null pricing -> 0
    expect(model.cost.output).toBe(10 / 1_000_000);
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
