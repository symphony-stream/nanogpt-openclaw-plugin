/**
 * Model catalogs.
 *
 * - Text catalog fetcher: reads the live chat model list from nano-gpt.com and
 *   maps each model to OpenClaw's internal model schema.
 * - Full catalog: one cached snapshot of every model list NanoGPT publishes
 *   (text, video, image, audio, embedding), used by the video provider and the
 *   status tool.
 */

import type { ProviderCatalogContext } from "openclaw/plugin-sdk/plugin-entry";
import { nanoGptRequest } from "./api.js";
import type {
  NanoGPTEmbeddingModel,
  NanoGPTListResponse,
  NanoGPTMediaModel,
  NanoGPTModel,
  NanoGPTModelsResponse,
  NanoGPTVideoModel,
} from "./types.js";

export const NANOGPT_API_BASE = "https://nano-gpt.com/api/v1";

// ---------------------------------------------------------------------------
// Model field mapper
// ---------------------------------------------------------------------------

/**
 * Maps a raw NanoGPT model object to OpenClaw's internal model representation.
 * Defensively handles null / missing fields with safe defaults.
 */
export function mapNanoModelToOpenClaw(raw: NanoGPTModel): {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  compat: { supportsUsageInStreaming: true };
} {
  // Pricing is in $/million tokens — convert to per-token cost
  const promptPrice = raw.pricing?.prompt ?? 0;
  const completionPrice = raw.pricing?.completion ?? 0;

  return {
    // Prepend "nano-gpt/" so the model ID is namespaced to this provider
    id: raw.id.startsWith("nano-gpt/") ? raw.id : `nano-gpt/${raw.id}`,
    name: raw.name ?? raw.id,
    reasoning: raw.capabilities?.reasoning ?? false,
    input: (raw.capabilities?.vision ? ["text", "image"] : ["text"]) as ("text" | "image")[],
    cost: {
      input: promptPrice / 1_000_000,
      output: completionPrice / 1_000_000,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: raw.context_length ?? 128_000,
    maxTokens: raw.max_output_tokens ?? 8_192,
    compat: { supportsUsageInStreaming: true },
  };
}

// ---------------------------------------------------------------------------
// Text catalog fetcher
// ---------------------------------------------------------------------------

export interface DynamicCatalogResult {
  api: "openai-completions";
  baseUrl: string;
  models: ReturnType<typeof mapNanoModelToOpenClaw>[];
}

/**
 * Fetches the live text model catalog from nano-gpt.com.
 *
 * Returns null if no API key is available (catalog is skipped gracefully).
 * Throws on network or HTTP errors so the caller can handle them explicitly.
 */
export async function fetchDynamicCatalog(
  ctx: ProviderCatalogContext & { signal?: AbortSignal },
): Promise<DynamicCatalogResult | null> {
  const { resolveProviderApiKey, signal } = ctx;
  const { apiKey } = resolveProviderApiKey("nano-gpt");

  if (!apiKey) return null;

  const response = await fetch(`${NANOGPT_API_BASE}/models?detailed=true`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    signal,
  });

  if (!response.ok) {
    throw new Error(`NanoGPT catalog fetch failed: ${response.status} ${response.statusText}`);
  }

  const body = (await response.json()) as NanoGPTModelsResponse;
  const models = (body.data ?? []).map((m) => mapNanoModelToOpenClaw(m));

  return {
    api: "openai-completions",
    baseUrl: NANOGPT_API_BASE,
    models,
  };
}

// ---------------------------------------------------------------------------
// Full catalog — every model list NanoGPT publishes
// ---------------------------------------------------------------------------

export const NANO_GPT_MODEL_KINDS = ["text", "video", "image", "audio", "embedding"] as const;
export type NanoGptModelKind = (typeof NANO_GPT_MODEL_KINDS)[number];

const MODEL_LIST_PATHS: Record<NanoGptModelKind, string> = {
  text: "/api/v1/models?detailed=true",
  video: "/api/v1/video-models",
  image: "/api/v1/image-models",
  audio: "/api/v1/audio-models",
  embedding: "/api/v1/embedding-models",
};

export interface NanoGptModelCatalog {
  /** Epoch ms of the refresh that produced this snapshot. */
  fetchedAt: number;
  counts: Record<NanoGptModelKind, number>;
  /** Kinds whose list request failed; their arrays are empty in this snapshot. */
  failedKinds: NanoGptModelKind[];
  text: NanoGPTModel[];
  video: NanoGPTVideoModel[];
  image: NanoGPTMediaModel[];
  audio: NanoGPTMediaModel[];
  embedding: NanoGPTEmbeddingModel[];
}

export interface ModelCatalogOptions {
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Custom transport; always hits the network instead of the cache. */
  fetchFn?: typeof fetch;
}

/** How long a snapshot is reused before the next caller refreshes it. */
export const MODEL_CATALOG_TTL_MS = 5 * 60_000;

function readModelList<T>(body: unknown, kind: NanoGptModelKind): T[] {
  const root = body as NanoGPTListResponse<T> | null;
  if (!root || !Array.isArray(root.data)) {
    throw new Error(`NanoGPT ${kind} model list is missing data[]`);
  }
  return root.data.filter((model): model is T => Boolean(model) && typeof (model as { id?: unknown }).id === "string");
}

/**
 * Fetches all five model lists in parallel. A list that fails is recorded in
 * `failedKinds` and left empty so one broken endpoint does not hide the rest;
 * the fetch only throws when every list fails.
 */
export async function fetchModelCatalog(opts: ModelCatalogOptions = {}): Promise<NanoGptModelCatalog> {
  const request = (kind: NanoGptModelKind) =>
    nanoGptRequest<unknown>(MODEL_LIST_PATHS[kind], {}, {
      apiKey: opts.apiKey,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      fetchFn: opts.fetchFn,
      errorLabel: `NanoGPT ${kind} model catalog`,
    });

  const results = await Promise.all(
    NANO_GPT_MODEL_KINDS.map((kind) =>
      request(kind)
        .then((body) => ({ kind, ok: true as const, models: readModelList<unknown>(body, kind) }))
        .catch((error: unknown) => ({ kind, ok: false as const, error })),
    ),
  );

  const failed = results.filter((result) => !result.ok);
  if (failed.length === NANO_GPT_MODEL_KINDS.length) {
    throw failed[0].error;
  }

  const lists = Object.fromEntries(
    results.filter((result) => result.ok).map((result) => [result.kind, result.models]),
  ) as Partial<Record<NanoGptModelKind, unknown[]>>;

  return {
    fetchedAt: Date.now(),
    counts: {
      text: lists.text?.length ?? 0,
      video: lists.video?.length ?? 0,
      image: lists.image?.length ?? 0,
      audio: lists.audio?.length ?? 0,
      embedding: lists.embedding?.length ?? 0,
    },
    failedKinds: failed.map((result) => result.kind),
    text: (lists.text ?? []) as NanoGPTModel[],
    video: (lists.video ?? []) as NanoGPTVideoModel[],
    image: (lists.image ?? []) as NanoGPTMediaModel[],
    audio: (lists.audio ?? []) as NanoGPTMediaModel[],
    embedding: (lists.embedding ?? []) as NanoGPTEmbeddingModel[],
  };
}

let cachedCatalog: { catalog: NanoGptModelCatalog; expiresAt: number } | null = null;
let inflightCatalog: Promise<NanoGptModelCatalog> | null = null;
let lastFailure: { at: number; error: unknown } | null = null;

/** After a failed refresh, wait this long before trying the model lists again. */
export const MODEL_CATALOG_FAILURE_RETRY_MS = 30_000;

/**
 * Returns the model catalog, refreshing it when older than `MODEL_CATALOG_TTL_MS`.
 * Concurrent callers share one in-flight request, and a failed refresh is not
 * retried for `MODEL_CATALOG_FAILURE_RETRY_MS`. The model lists are readable
 * without a key, so the cached refresh is never authenticated.
 */
export async function getModelCatalog(opts: ModelCatalogOptions = {}): Promise<NanoGptModelCatalog> {
  if (opts.fetchFn) return fetchModelCatalog(opts);

  const now = Date.now();
  if (cachedCatalog && now < cachedCatalog.expiresAt) return cachedCatalog.catalog;
  if (lastFailure && now - lastFailure.at < MODEL_CATALOG_FAILURE_RETRY_MS) {
    throw lastFailure.error;
  }

  inflightCatalog ??= fetchModelCatalog()
    .then((catalog) => {
      cachedCatalog = { catalog, expiresAt: Date.now() + MODEL_CATALOG_TTL_MS };
      lastFailure = null;
      return catalog;
    })
    .catch((error: unknown) => {
      lastFailure = { at: Date.now(), error };
      throw error;
    })
    .finally(() => {
      inflightCatalog = null;
    });
  return inflightCatalog;
}

/** The cached snapshot without triggering a refresh; null until the first fetch settles. */
export function peekModelCatalog(): NanoGptModelCatalog | null {
  return cachedCatalog?.catalog ?? null;
}

export function resetModelCatalogCache(): void {
  cachedCatalog = null;
  inflightCatalog = null;
  lastFailure = null;
}

export function findVideoModel(
  catalog: NanoGptModelCatalog | null | undefined,
  modelId: string,
): NanoGPTVideoModel | undefined {
  const wanted = modelId.trim();
  return catalog?.video.find((model) => model.id === wanted);
}

// ---------------------------------------------------------------------------
// Pricing summaries for agent-facing output
// ---------------------------------------------------------------------------

type Pricing = Record<string, unknown> | null | undefined;

function lowestNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    const nums = value.map(lowestNumber).filter((n): n is number => n !== undefined);
    return nums.length ? Math.min(...nums) : undefined;
  }
  if (value && typeof value === "object") {
    const nums = Object.values(value as Record<string, unknown>)
      .map(lowestNumber)
      .filter((n): n is number => n !== undefined);
    return nums.length ? Math.min(...nums) : undefined;
  }
  return undefined;
}

/** `$1.75`, `$0.012` — sub-dollar prices keep the decimals that carry the digits. */
function money(value: number): string {
  if (value >= 1) return `$${value.toFixed(2)}`;
  const trimmed = value.toFixed(4).replace(/(\.\d*?)0+$/, "$1");
  const decimals = trimmed.split(".")[1]?.length ?? 0;
  return `$${decimals < 2 ? value.toFixed(2) : trimmed}`;
}

/** One-line price hint; NanoGPT's pricing shapes vary per model, so unknown shapes say so. */
export function summarizePricing(kind: NanoGptModelKind, pricing: Pricing): string {
  if (!pricing) return "unknown";
  const p = pricing;

  if (kind === "text" || kind === "embedding") {
    if (typeof p.prompt === "number" || typeof p.completion === "number") {
      return `$${p.prompt ?? 0} in / $${p.completion ?? 0} out per 1M tokens`;
    }
    if (typeof p.per_million_tokens === "number") return `${money(p.per_million_tokens)} per 1M tokens`;
  }

  if (kind === "video") {
    const perSecond = lowestNumber(p.per_second_by_resolution) ?? (typeof p.per_second === "number" ? p.per_second : undefined);
    if (perSecond !== undefined) return `from ${money(perSecond)}/s`;
    const perVideo = lowestNumber(p.per_video) ?? (typeof p.fixed_per_request === "number" ? p.fixed_per_request : undefined);
    if (perVideo !== undefined) return `${money(perVideo)} per video`;
    if (typeof p.minimum === "number") return `min ${money(p.minimum)}`;
  }

  if (kind === "image") {
    const perImage = lowestNumber(p.per_image);
    if (perImage !== undefined) return `from ${money(perImage)} per image`;
  }

  if (kind === "audio") {
    if (typeof p.per_thousand_chars === "number") return `${money(p.per_thousand_chars)} per 1k chars`;
    const perSecond = typeof p.per_second === "number" ? p.per_second : undefined;
    if (perSecond !== undefined) return `${money(perSecond)}/s`;
    const perMinute = typeof p.per_minute === "number" ? p.per_minute : undefined;
    if (perMinute !== undefined) return `${money(perMinute)}/min`;
    const perGeneration = lowestNumber(p.per_generation);
    if (perGeneration !== undefined) return `from ${money(perGeneration)} per generation`;
  }

  return "see catalog";
}
