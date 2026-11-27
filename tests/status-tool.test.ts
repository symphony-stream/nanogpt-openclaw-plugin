import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveEnvApiKey, resolveProviderAuthProfileApiKey } from "openclaw/plugin-sdk/provider-auth";
import { getModelCatalog, type NanoGptModelCatalog } from "../src/catalog";
import { fetchAccountStatus, type NanoGptAccountStatus } from "../src/usage";
import { buildStatusTool, formatAccountStatus, formatQuota, listCatalogModels, STATUS_TOOL_NAME } from "../src/status-tool";

vi.mock("openclaw/plugin-sdk/provider-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth")>();
  return { ...actual, resolveEnvApiKey: vi.fn(), resolveProviderAuthProfileApiKey: vi.fn() };
});
vi.mock("../src/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/catalog")>();
  return { ...actual, getModelCatalog: vi.fn() };
});
vi.mock("../src/usage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/usage")>();
  return { ...actual, fetchAccountStatus: vi.fn() };
});

const mockedProfileKey = vi.mocked(resolveProviderAuthProfileApiKey);
const mockedEnvKey = vi.mocked(resolveEnvApiKey);
const mockedGetCatalog = vi.mocked(getModelCatalog);
const mockedFetchStatus = vi.mocked(fetchAccountStatus);

const CATALOG: NanoGptModelCatalog = {
  fetchedAt: 1,
  counts: { text: 2, video: 2, image: 1, audio: 1, embedding: 1 },
  failedKinds: [],
  text: [
    { id: "openai/gpt-5.2", name: "GPT 5.2", owned_by: "openai", pricing: { prompt: 1.75, completion: 14 }, capabilities: { vision: true, reasoning: true }, subscription: { included: true } },
    { id: "qwen/qwen3-coder", owned_by: "qwen", pricing: { prompt: 0.4, completion: 1.6 }, subscription: { included: false } },
  ],
  video: [
    {
      id: "veo3-fast-video",
      name: "Veo 3 Fast",
      owned_by: "google",
      pricing: { with_audio: 1.6 },
      capabilities: { text_to_video: true, image_to_video: true, video_to_video: false, audio_generation: true },
    },
    {
      id: "video-upscaler",
      owned_by: "topaz",
      pricing: { per_second: 0.02 },
      capabilities: { text_to_video: false, image_to_video: false, video_to_video: true },
    },
  ],
  image: [{ id: "kling-image-v4", owned_by: "kling", pricing: { per_image: { small: 0.04, large: 0.063 } }, capabilities: { image_generation: true, image_to_image: true } }],
  audio: [{ id: "eleven-v2", owned_by: "elevenlabs", pricing: { per_thousand_chars: 0.02 }, capabilities: { text_to_speech: true } }],
  embedding: [{ id: "text-embedding-3-small", owned_by: "openai", dimensions: 1536, pricing: { per_million_tokens: 0.02 } }],
};

const STATUS: NanoGptAccountStatus = {
  active: true,
  state: "active",
  degraded: false,
  periodEnd: "2026-12-27T19:44:15.679Z",
  graceUntil: null,
  quotas: [
    { key: "weeklyInputTokens", label: "Weekly input tokens", unit: "tokens", limit: 60_000_000, used: 3_426_410, remaining: 56_573_590, percentUsed: 5.71, resetAt: 1795996800000 },
    { key: "dailyImages", label: "Daily images", unit: "images", limit: 100, used: 4, remaining: 96, percentUsed: 4, resetAt: 1795824000000 },
  ],
  routing: { recommendedMode: "subscription", reason: "included_quota_available", subscriptionQuotaAvailable: true, paidSpendPolicyAllowsBalance: true },
  balance: { usd: 12.12, usdSpendable: 12.12, usdPendingUsage: 0, nano: 0 },
};

async function runTool(params: unknown) {
  const tool = buildStatusTool({ getConfig: () => ({}) as never });
  return tool.execute("call-1", params);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetCatalog.mockResolvedValue(CATALOG);
  mockedProfileKey.mockResolvedValue("test-key");
  mockedEnvKey.mockReturnValue(null);
  mockedFetchStatus.mockResolvedValue(STATUS);
});

describe("listCatalogModels", () => {
  it("flattens every catalog into searchable rows", () => {
    const rows = listCatalogModels(CATALOG);
    expect(rows.map((row) => row.id)).toEqual(["openai/gpt-5.2", "qwen/qwen3-coder", "veo3-fast-video", "video-upscaler", "kling-image-v4", "eleven-v2", "text-embedding-3-small"]);
    expect(rows[0]).toMatchObject({ kind: "text", vendor: "openai", modes: ["reasoning", "vision"], pricing: "$1.75 in / $14 out per 1M tokens", subscription: "included" });
    expect(rows[1]).toMatchObject({ modes: ["text"], subscription: "pay-as-you-go" });
    expect(rows[2]).toMatchObject({ kind: "video", modes: ["text→video", "image→video", "audio"], pricing: "see catalog", subscription: "unknown" });
    expect(rows[3]).toMatchObject({ modes: ["video→video"], pricing: "from $0.02/s" });
    expect(rows[4]).toMatchObject({ kind: "image", modes: ["generate", "edit"], pricing: "from $0.04 per image" });
    expect(rows[5]).toMatchObject({ kind: "audio", modes: ["text→speech"], pricing: "$0.02 per 1k chars" });
    expect(rows[6]).toMatchObject({ kind: "embedding", modes: ["1536 dimensions"], pricing: "$0.02 per 1M tokens", subscription: "unknown" });
  });
});

describe("formatAccountStatus", () => {
  it("renders each quota with used, limit, percent and reset time", () => {
    expect(formatQuota(STATUS.quotas[0])).toBe("Weekly input tokens: 3,426,410 / 60,000,000 used (5.7%), resets 2026-11-30T00:00:00.000Z");
    expect(formatQuota({ ...STATUS.quotas[1], used: null, percentUsed: null, resetAt: null })).toBe("Daily images: unknown / 100 used (unknown), resets n/a");
  });

  it("summarizes the subscription, billing advice and balance", () => {
    expect(formatAccountStatus(STATUS)).toBe(
      [
        "NanoGPT subscription: active (period ends 2026-12-27T19:44:15.679Z)",
        "Weekly input tokens: 3,426,410 / 60,000,000 used (5.7%), resets 2026-11-30T00:00:00.000Z",
        "Daily images: 4 / 100 used (4.0%), resets 2026-11-28T00:00:00.000Z",
        "Recommended billing: included subscription quota (included_quota_available)",
        "Pay-as-you-go balance: $12.12",
        "Video generation is not part of the subscription: it is billed to the pay-as-you-go balance.",
      ].join("\n"),
    );
  });

  it("calls out degraded counters, pay-as-you-go advice and a failed balance lookup", () => {
    const text = formatAccountStatus({
      ...STATUS,
      degraded: true,
      routing: { ...STATUS.routing, recommendedMode: "paygo", reason: "quota_exhausted" },
      balance: null,
      balanceError: "HTTP 500",
    });
    expect(text).toContain("A quota counter is unavailable right now");
    expect(text).toContain("Recommended billing: pay-as-you-go balance (quota_exhausted)");
    expect(text).toContain("Pay-as-you-go balance: unavailable (HTTP 500)");
  });
});

describe("nano_gpt_status tool", () => {
  it("is registered under a stable name with a closed parameter schema", () => {
    const tool = buildStatusTool();
    expect(tool.name).toBe(STATUS_TOOL_NAME);
    expect(tool.parameters).toMatchObject({ type: "object", additionalProperties: false });
    expect((tool.parameters as { properties: Record<string, { enum?: string[] }> }).properties.kind.enum).toEqual(["text", "video", "image", "audio", "embedding"]);
  });

  it("reports the subscription and resolves the key through the runtime config", async () => {
    const result = await runTool({ action: "status" });

    expect(mockedProfileKey).toHaveBeenCalledWith(expect.objectContaining({ provider: "nano-gpt", cfg: {} }));
    expect(mockedFetchStatus).toHaveBeenCalledWith("test-key", expect.objectContaining({ signal: undefined }));
    expect(result.content).toEqual([{ type: "text", text: formatAccountStatus(STATUS) }]);
    expect(result.details).toEqual({ action: "status", status: STATUS });
  });

  it("defaults to the status action when none is given", async () => {
    await runTool({});
    expect(mockedFetchStatus).toHaveBeenCalledTimes(1);
  });

  it("fails with setup advice when NanoGPT has no API key", async () => {
    mockedProfileKey.mockResolvedValue(undefined);
    await expect(runTool({ action: "status" })).rejects.toThrow(/not configured.*openclaw onboard --nano-gpt-api-key/);
    expect(mockedFetchStatus).not.toHaveBeenCalled();
  });

  it("lists models across every catalog without needing a key", async () => {
    mockedProfileKey.mockResolvedValue(undefined);
    const result = await runTool({ action: "models" });

    expect(mockedProfileKey).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ action: "models", total: 7 });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text.split("\n")[0]).toBe("7 models");
    expect(text).toContain("- veo3-fast-video — Veo 3 Fast (video, google): text→video, image→video, audio");
    expect(text).toContain("- openai/gpt-5.2 — GPT 5.2 (text, openai): reasoning, vision; $1.75 in / $14 out per 1M tokens; included");
  });

  it("narrows models by kind and query and caps the output", async () => {
    const video = await runTool({ action: "models", kind: "video" });
    expect((video.details as { models: unknown[] }).models).toHaveLength(2);

    const qwen = await runTool({ action: "models", query: "QWEN" });
    expect(qwen.details).toMatchObject({ total: 1, models: [expect.objectContaining({ id: "qwen/qwen3-coder" })] });
    expect((qwen.content as Array<{ text: string }>)[0].text.split("\n")[0]).toBe('1 model matching "qwen"');

    const topaz = await runTool({ action: "models", query: "topaz" });
    expect((topaz.details as { total: number }).total).toBe(1);

    const capped = await runTool({ action: "models", limit: 2 });
    const lines = (capped.content as Array<{ text: string }>)[0].text.split("\n");
    expect(capped.details).toMatchObject({ total: 7 });
    expect((capped.details as { models: unknown[] }).models).toHaveLength(2);
    expect(lines).toHaveLength(4);
    expect(lines[3]).toMatch(/…and 5 more/);
  });

  it("ignores an unknown kind and an out-of-range limit", async () => {
    const result = await runTool({ action: "models", kind: "hologram", limit: 10_000 });
    expect(result.details).toMatchObject({ total: 7 });
    expect((result.details as { models: unknown[] }).models).toHaveLength(7);
  });

  it("mentions catalogs that could not be refreshed", async () => {
    mockedGetCatalog.mockResolvedValue({ ...CATALOG, failedKinds: ["audio", "embedding"] });
    const result = await runTool({ action: "models" });
    expect((result.content as Array<{ text: string }>)[0].text.split("\n")[0]).toBe("7 models (could not refresh: audio, embedding)");
  });
});
