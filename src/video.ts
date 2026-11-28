/**
 * Video generation provider for OpenClaw's `video_generate` tool.
 *
 * NanoGPT renders videos asynchronously:
 *   POST /api/generate-video           -> { runId: "vid_..." } (202, job accepted)
 *   GET  /api/video/status?requestId=  -> IN_QUEUE | IN_PROGRESS | COMPLETED | FAILED | CANCELED
 *
 * Finished videos are only hosted for about a day, so the result is downloaded
 * and returned as bytes alongside the signed URL. What each model accepts
 * (modes, durations, resolutions, aspect ratios) is read from the live
 * video-models catalog instead of hardcoded tables.
 */

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import {
  isProviderApiKeyConfiguredAsync,
  resolveEnvApiKey,
  resolveProviderAuthProfileApiKey,
} from "openclaw/plugin-sdk/provider-auth";
import { NANOGPT_BASE_URL, NanoGptApiError, nanoGptRequest, readDeclaredEnvApiKey, usableApiKey } from "./api.js";
import { findVideoModel, getModelCatalog, peekModelCatalog, type NanoGptModelCatalog } from "./catalog.js";
import type {
  VideoGenerationCapabilities,
  VideoGenerationCatalogEntry,
  VideoGenerationProvider,
  VideoGenerationRequest,
  VideoGenerationResult,
  VideoGenerationSourceAsset,
} from "./sdk.js";
import { PROVIDER_ID, PROVIDER_LABEL } from "./usage.js";
import type { NanoGPTVideoModel, NanoGPTVideoParameter, NanoGPTVideoStatusResponse } from "./types.js";

const SUBMIT_PATH = "/api/generate-video";
const STATUS_PATH = "/api/video/status";

/** Text- and image-to-video, 2-12s, 480p-1080p; among the cheapest per second. */
export const DEFAULT_VIDEO_MODEL = "bytedance-seedance-v1-pro-fast";
/** Covers submit + polling + download; slow queue-backed models can take minutes. */
export const VIDEO_DEFAULT_TIMEOUT_MS = 600_000;
const SUBMIT_TIMEOUT_MS = 60_000;
const STATUS_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 5_000;
/** Matches OpenClaw's default cap for persisted generated video (agents.defaults.mediaMaxMb). */
const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
/** Base64 uploads sent through the API must be 4 MB or smaller. */
const MAX_INLINE_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/** `video_generate providerOptions` keys that are forwarded, with their expected types. */
export const VIDEO_PROVIDER_OPTIONS = { seed: "number", negative_prompt: "string" } as const;

/** Model ids listed before the live catalog has been fetched. */
export const VIDEO_FALLBACK_MODELS = [
  DEFAULT_VIDEO_MODEL,
  "ltx-2-19b",
  "grok-imagine-video",
  "minimax/h3-lite",
  "veo3-video",
  "veo3-fast-video",
  "veo2-video",
  "kling-video-v2",
  "kling-v21-pro",
  "seedance-video",
  "seedance-lite-video",
  "wan-video-22",
  "wan-video-image-to-video",
  "minimax-video",
  "minimax-hailuo-02",
  "hunyuan-video",
  "pixverse-v5",
  "lightricks/ltx-2-fast",
  "lightricks/ltx-2-pro",
  "vidu-video",
];

// ---------------------------------------------------------------------------
// Capabilities — derived from the live video-models catalog
// ---------------------------------------------------------------------------

type Mode = "generate" | "imageToVideo" | "videoToVideo";
type ModeCapabilities = NonNullable<VideoGenerationCapabilities[Mode]>;

function parametersOf(model: NanoGPTVideoModel | undefined): Record<string, NanoGPTVideoParameter> {
  return model?.supported_parameters?.parameters ?? {};
}

function optionValues(param: NanoGPTVideoParameter | undefined): string[] {
  const values = [...(param?.options ?? []).map((option) => String(option.value)), ...(param?.enum ?? []).map(String)];
  return values.filter((value, index) => value && values.indexOf(value) === index);
}

/** Seconds a model accepts: its discrete options, or the bounds of its numeric range. */
export function supportedDurations(param: NanoGPTVideoParameter | undefined): number[] {
  if (!param) return [];
  const isDuration = (value: number) => Number.isFinite(value) && value > 0;
  const options = [...(param.options ?? []).map((option) => Number(option.value)), ...(param.enum ?? []).map(Number)].filter(
    isDuration,
  );
  if (options.length) return [...new Set(options)].sort((a, b) => a - b);

  const { min, max, step } = param;
  if (typeof min === "number" && typeof max === "number" && max > min) {
    const increment = typeof step === "number" && step > 0 ? step : 1;
    const steps = Math.round((max - min) / increment);
    // Wide or fractional ranges (e.g. 0.01s steps) are not worth enumerating.
    if (steps <= 60) return Array.from({ length: steps + 1 }, (_, index) => min + index * increment);
    const fallback = Number(param.default);
    return [...new Set([min, ...(isDuration(fallback) ? [fallback] : []), max])].sort((a, b) => a - b);
  }
  return [];
}

/** OpenClaw spells resolutions `480P`; NanoGPT uses `480p` but also sizes like `2K`. */
function toResolutionLabel(value: string): string {
  return /^\d+p$/i.test(value) ? value.toUpperCase() : value;
}

/** "auto" makes the model follow the input media; it is not a selectable ratio or size. */
function isConcreteOption(value: string): boolean {
  return value.toLowerCase() !== "auto";
}

function maxItems(params: Record<string, NanoGPTVideoParameter>, name: string): number {
  const limit = params[name]?.max_items;
  return typeof limit === "number" && limit >= 1 ? Math.floor(limit) : 1;
}

function modeCapabilities(model: NanoGPTVideoModel): ModeCapabilities {
  const params = parametersOf(model);
  const durations = supportedDurations(params.duration);
  const resolutions = optionValues(params.resolution).filter(isConcreteOption);
  const aspectRatios = optionValues(params.aspect_ratio).filter(isConcreteOption);
  return {
    maxVideos: 1,
    ...(durations.length ? { maxDurationSeconds: Math.max(...durations), supportedDurationSeconds: durations } : {}),
    ...(resolutions.length ? { resolutions: resolutions.map(toResolutionLabel), supportsResolution: true } : {}),
    ...(aspectRatios.length ? { aspectRatios, supportsAspectRatio: true } : {}),
    supportsAudio: model.capabilities.audio_generation === true,
    supportsSize: false,
    supportsWatermark: false,
    providerOptions: VIDEO_PROVIDER_OPTIONS,
  };
}

/** Maps a NanoGPT video model to OpenClaw's mode-aware capability blocks. */
export function videoModelCapabilities(model: NanoGPTVideoModel): VideoGenerationCapabilities {
  const params = parametersOf(model);
  const base = modeCapabilities(model);
  return {
    ...(model.capabilities.text_to_video ? { generate: base } : {}),
    imageToVideo: { ...base, enabled: model.capabilities.image_to_video === true, maxInputImages: maxItems(params, "reference_images") },
    videoToVideo: { ...base, enabled: model.capabilities.video_to_video === true, maxInputVideos: maxItems(params, "reference_videos") },
  };
}

/** Modes a model can run, in the order `video_generate` resolves them from the inputs. */
export function videoModelModes(capabilities: VideoGenerationCapabilities): Mode[] {
  const modes: Mode[] = [];
  if (capabilities.generate) modes.push("generate");
  if (capabilities.imageToVideo?.enabled) modes.push("imageToVideo");
  if (capabilities.videoToVideo?.enabled) modes.push("videoToVideo");
  return modes;
}

function catalogEntry(model: NanoGPTVideoModel): VideoGenerationCatalogEntry {
  const capabilities = videoModelCapabilities(model);
  return { capabilities, modes: videoModelModes(capabilities) };
}

function capabilitiesFor(modelId: string, catalog: NanoGptModelCatalog | null): VideoGenerationCapabilities {
  const model = findVideoModel(catalog, modelId) ?? findVideoModel(catalog, DEFAULT_VIDEO_MODEL);
  // Unknown ids get the default model's shape; NanoGPT validates the id itself.
  return model ? videoModelCapabilities(model) : fallbackCapabilities();
}

/** Conservative shape used until the catalog is available. */
function fallbackCapabilities(): VideoGenerationCapabilities {
  const base: ModeCapabilities = {
    maxVideos: 1,
    supportedDurationSeconds: [5],
    maxDurationSeconds: 5,
    resolutions: ["480P"],
    supportsResolution: true,
    aspectRatios: ["16:9", "9:16"],
    supportsAspectRatio: true,
    supportsAudio: false,
    supportsSize: false,
    supportsWatermark: false,
    providerOptions: VIDEO_PROVIDER_OPTIONS,
  };
  return {
    generate: base,
    imageToVideo: { ...base, enabled: true, maxInputImages: 1 },
    videoToVideo: { ...base, enabled: false },
  };
}

/** Fetches the catalog once at registration so `video_generate action=list` is accurate early. */
export function warmVideoCatalog(): void {
  void getModelCatalog().catch((error: unknown) => {
    console.warn("NanoGPT video model catalog warm-up failed:", error instanceof Error ? error.message : error);
  });
}

// ---------------------------------------------------------------------------
// API key
// ---------------------------------------------------------------------------

/** Inline config key, then the profile saved by `openclaw onboard`, then the provider's env var. */
export async function resolveVideoApiKey(ctx: {
  cfg?: VideoGenerationRequest["cfg"];
  agentDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  // Host sources can hand back an unresolved reference such as `NANOGPT_API_KEY`; keep looking past it.
  const configured = ctx.cfg?.models?.providers?.[PROVIDER_ID]?.apiKey;
  const inline = typeof configured === "string" ? usableApiKey(configured) : undefined;
  if (inline) return inline;

  const profileKey = usableApiKey(
    await resolveProviderAuthProfileApiKey({
      provider: PROVIDER_ID,
      cfg: ctx.cfg,
      agentDir: ctx.agentDir,
      profileTypes: ["api_key"],
    }).catch(() => undefined),
  );
  if (profileKey) return profileKey;

  // Env lookup goes through the SDK first so the host's own resolution rules apply.
  const env = ctx.env ?? process.env;
  return usableApiKey(resolveEnvApiKey(PROVIDER_ID, env, { config: ctx.cfg })?.apiKey) ?? readDeclaredEnvApiKey(env);
}

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

function nearestDuration(seconds: number, param: NanoGPTVideoParameter | undefined): number | undefined {
  const allowed = supportedDurations(param);
  if (!allowed.length) return undefined;
  return allowed.reduce((best, value) => (Math.abs(value - seconds) < Math.abs(best - seconds) ? value : best));
}

/** Exact (case-insensitive) match, else the model's own default for that field. */
function pickOption(requested: string | undefined, param: NanoGPTVideoParameter | undefined): string | undefined {
  const wanted = requested?.trim();
  if (!param || !wanted) return undefined;
  const options = optionValues(param).filter(isConcreteOption);
  const exact = options.find((option) => option.toLowerCase() === wanted.toLowerCase());
  if (exact) return exact;
  const fallback = String(param.default ?? "");
  return options.find((option) => option === fallback) ?? options[0];
}

function firstDeclared(params: Record<string, NanoGPTVideoParameter>, names: string[]): string | undefined {
  return names.find((name) => params[name] !== undefined);
}

/** Pins the mode matching the inputs when the model cannot detect it itself ("auto"). */
function modeFor(params: Record<string, NanoGPTVideoParameter>, images: number, videos: number): string | undefined {
  const param = params.mode;
  if (!param) return undefined;
  const options = optionValues(param);
  if (options.includes("auto") && String(param.default ?? "auto") === "auto") return undefined;
  const wanted = videos > 0 ? "video-edit" : images > 1 ? "reference-to-video" : images > 0 ? "image-to-video" : "text-to-video";
  return options.find((option) => option === wanted);
}

function httpUrlOf(asset: VideoGenerationSourceAsset): string | undefined {
  return asset.url && /^https?:\/\//i.test(asset.url) ? asset.url : undefined;
}

export interface VideoInputMedia {
  /** `imageUrl`/`imageDataUrl`/`videoUrl`/`videoDataUrl` for the primary source. */
  primary?: Record<string, string>;
  /** `lastImageUrl` when the model declares an explicit end frame. */
  lastFrameUrl?: string;
  /** `referenceImages`/`referenceVideos`; these slots only take URLs. */
  references?: Record<string, string[]>;
}

export interface VideoRequestBodyOptions {
  /** Shrinks an oversized local image so it fits NanoGPT's 4 MB upload cap. */
  resizeImage?: (buffer: Buffer) => Promise<Buffer>;
}

/** A source as NanoGPT takes it: its public URL, or its bytes as a data URL. */
async function inlineSource(
  asset: VideoGenerationSourceAsset,
  kind: "image" | "video",
  options: VideoRequestBodyOptions,
): Promise<{ value: string; remote: boolean }> {
  const remote = httpUrlOf(asset);
  if (remote) return { value: remote, remote: true };
  if (!asset.buffer?.length) {
    throw new Error(`The ${kind} reference "${asset.fileName ?? "input"}" has neither a URL nor readable bytes.`);
  }

  // base64 grows the payload by a third, so only what still fits may be inlined.
  const maxRaw = Math.floor((MAX_INLINE_INPUT_BYTES * 3) / 4);
  let buffer = asset.buffer;
  if (buffer.length > maxRaw && options.resizeImage) {
    buffer = await options.resizeImage(buffer).catch(() => buffer);
  }
  if (buffer.length > maxRaw) {
    throw new Error(
      `The ${kind} "${asset.fileName ?? "input"}" is too large to upload: NanoGPT caps API uploads at 4 MB. Host it at a public URL and pass that instead.`,
    );
  }
  const mimeType = asset.mimeType || (kind === "image" ? "image/png" : "video/mp4");
  return { value: `data:${mimeType};base64,${buffer.toString("base64")}`, remote: false };
}

function remoteField(kind: "image" | "video"): "imageUrl" | "videoUrl" {
  return kind === "image" ? "imageUrl" : "videoUrl";
}

function dataField(kind: "image" | "video"): "imageDataUrl" | "videoDataUrl" {
  return kind === "image" ? "imageDataUrl" : "videoDataUrl";
}

/** Normalizes reference images or videos into NanoGPT's wire fields for one model. */
export async function toVideoInputMedia(
  assets: VideoGenerationSourceAsset[],
  kind: "image" | "video",
  params: Record<string, NanoGPTVideoParameter>,
  options: VideoRequestBodyOptions = {},
): Promise<VideoInputMedia> {
  if (!assets.length) return {};

  const referenceParam = kind === "image" ? "reference_images" : "reference_videos";
  const takesReferences = params[referenceParam] !== undefined;
  // Models without a reference slot still take one primary source.
  const maxInputs = takesReferences ? maxItems(params, referenceParam) : 1;
  if (assets.length > maxInputs) {
    throw new Error(
      `NanoGPT accepts at most ${maxInputs} ${kind} reference${maxInputs === 1 ? "" : "s"} for this model, got ${assets.length}.`,
    );
  }

  const [first] = assets;

  // A last_frame image pairs with a start image on models that declare an end frame.
  if (kind === "image" && params.lastImageUrl !== undefined) {
    const lastIndex = assets.findIndex((asset) => asset.role === "last_frame");
    const start = assets.filter((_, index) => index !== lastIndex);
    if (lastIndex !== -1 && start.length === 1) {
      const lead = await inlineSource(start[0], kind, options);
      const last = await inlineSource(assets[lastIndex], kind, options);
      return { primary: { [lead.remote ? remoteField(kind) : dataField(kind)]: lead.value }, lastFrameUrl: last.value };
    }
  }

  // Several sources, an explicit reference role, or a video model with only a
  // reference slot all go to the reference slot.
  const referenceOnly = kind === "video" && params.videoUrl === undefined;
  if (takesReferences && (assets.length > 1 || referenceOnly || first.role === `reference_${kind}`)) {
    const urls = assets.map(httpUrlOf);
    if (urls.some((url) => !url)) {
      throw new Error(`Reference ${kind}s must be public URLs; NanoGPT cannot read uploaded bytes in that slot.`);
    }
    const field = kind === "image" ? "referenceImages" : "referenceVideos";
    return { references: { [field]: urls as string[] } };
  }

  const source = await inlineSource(first, kind, options);
  return { primary: { [source.remote ? remoteField(kind) : dataField(kind)]: source.value } };
}

/** Builds the body for `POST /api/generate-video`, sending only fields the model declares. */
export async function buildVideoRequestBody(
  req: VideoGenerationRequest,
  model: NanoGPTVideoModel | undefined,
  options: VideoRequestBodyOptions = {},
): Promise<Record<string, unknown>> {
  const params = parametersOf(model);
  const body: Record<string, unknown> = { model: req.model.trim() || DEFAULT_VIDEO_MODEL, prompt: req.prompt };

  const seconds = req.durationSeconds;
  const duration =
    typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? nearestDuration(seconds, params.duration) : undefined;
  if (duration !== undefined) body.duration = String(duration);

  const resolution = pickOption(req.resolution, params.resolution);
  if (resolution) body.resolution = resolution;
  const aspectRatio = pickOption(req.aspectRatio, params.aspect_ratio);
  if (aspectRatio) body.aspect_ratio = aspectRatio;

  const images = req.inputImages ?? [];
  const videos = req.inputVideos ?? [];
  if ((req.inputAudios?.length ?? 0) > 0) {
    throw new Error("NanoGPT video generation does not take audio references through this plugin.");
  }

  const mode = modeFor(params, images.length, videos.length);
  if (mode) body.mode = mode;

  const audioField = firstDeclared(params, ["generateAudio", "generate_audio", "enable_audio"]);
  if (req.audio && audioField) body[audioField] = true;

  const supplied = req.providerOptions ?? {};
  for (const [key, type] of Object.entries(VIDEO_PROVIDER_OPTIONS)) {
    if (typeof supplied[key] === type) body[key] = supplied[key];
  }

  const imageMedia = await toVideoInputMedia(images, "image", params, options);
  if (imageMedia.primary) Object.assign(body, imageMedia.primary);
  if (imageMedia.lastFrameUrl) body.lastImageUrl = imageMedia.lastFrameUrl;
  if (imageMedia.references) Object.assign(body, imageMedia.references);

  const videoMedia = await toVideoInputMedia(videos, "video", params, options);
  if (videoMedia.primary) Object.assign(body, videoMedia.primary);
  if (videoMedia.references) Object.assign(body, videoMedia.references);

  return body;
}

/** Rejects a request the selected model cannot serve before any money is spent. */
export function assertRequestSupported(
  req: VideoGenerationRequest,
  modelId: string,
  capabilities: VideoGenerationCapabilities,
): void {
  const images = req.inputImages?.length ?? 0;
  const videos = req.inputVideos?.length ?? 0;
  const maxImages = capabilities.imageToVideo?.maxInputImages ?? 0;
  const maxVideos = capabilities.videoToVideo?.maxInputVideos ?? 0;

  if (images > 0 && !capabilities.imageToVideo?.enabled) {
    throw new Error(`NanoGPT model ${modelId} does not support image-to-video.`);
  }
  if (videos > 0 && !capabilities.videoToVideo?.enabled) {
    throw new Error(`NanoGPT model ${modelId} does not support video-to-video.`);
  }
  if (images === 0 && videos === 0 && !capabilities.generate) {
    throw new Error(`NanoGPT model ${modelId} is image-to-video only; provide a reference image.`);
  }
  if (images > maxImages) {
    throw new Error(`NanoGPT model ${modelId} accepts at most ${maxImages} reference image${maxImages === 1 ? "" : "s"}, got ${images}.`);
  }
  if (videos > maxVideos) {
    throw new Error(`NanoGPT model ${modelId} accepts at most ${maxVideos} reference video${maxVideos === 1 ? "" : "s"}, got ${videos}.`);
  }
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

export type VideoJobPhase = "completed" | "failed" | "pending";

export interface VideoJobState {
  phase: VideoJobPhase;
  /** Raw vendor status, e.g. `IN_PROGRESS`. */
  status: string;
  url?: string;
  cost?: number;
  seed?: number;
  error?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value !== "");
}

/**
 * Videos stored by NanoGPT come back as a signed path on its content route
 * (`/api/generate-video/content?runId=…`), relative to the API origin.
 */
function resolveVideoUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith("/")) return `${NANOGPT_BASE_URL}${raw}`;
  return /^https?:\/\//i.test(raw) ? raw : undefined;
}

/** Reads the vendor status payload; documented responses nest the job under `data`. */
export function readVideoJobState(payload: NanoGPTVideoStatusResponse): VideoJobState {
  const data: Record<string, unknown> = asRecord(payload.data) ?? {};
  const output = asRecord(data.output);
  const video = asRecord(output?.video);
  const videoUrls = Array.isArray(output?.videoUrls) ? (output.videoUrls as unknown[]) : [];
  const status = String(data.status ?? payload.status ?? "").toUpperCase();
  const url = resolveVideoUrl(firstString(video?.url, videoUrls[0], data.video_url, data.videoUrl, payload.videoUrl));

  const rawError = data.error ?? payload.error;
  const error =
    (typeof rawError === "string" && rawError) ||
    (typeof rawError === "number" && String(rawError)) ||
    asRecord(rawError)?.message ||
    data.userFriendlyError;
  const phase: VideoJobPhase =
    status === "COMPLETED"
      ? "completed"
      : status === "FAILED" || status === "CANCELED" || status === "CANCELLED"
        ? "failed"
        : "pending";

  // `seed` and `cost` sit at the root on some routes and under `data` on others.
  const cost = finite(data.cost) ?? finite(payload.cost);
  const seed = finite(data.seed) ?? finite(payload.seed);
  return {
    phase,
    status,
    ...(url ? { url } : {}),
    ...(cost !== undefined ? { cost } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(phase === "failed" ? { error: typeof error === "string" && error ? error : "Video generation failed" } : {}),
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function videoTimeoutError(runId: string): Error {
  return new Error(
    `NanoGPT video job ${runId} did not finish before the timeout. It may still complete; list recent runs with GET /api/generate-video/recover.`,
  );
}

export interface WaitForVideoOptions {
  apiKey: string;
  runId: string;
  /** Epoch ms after which polling stops and the job is reported as still running. */
  deadline: number;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Polls the unified status endpoint until the job completes, fails, or the deadline passes. */
export async function waitForVideo(options: WaitForVideoOptions): Promise<VideoJobState> {
  const { apiKey, runId, deadline } = options;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw videoTimeoutError(runId);

    const payload = await nanoGptRequest<NanoGPTVideoStatusResponse>(
      `${STATUS_PATH}?requestId=${encodeURIComponent(runId)}`,
      {},
      {
        apiKey,
        signal: options.signal,
        timeoutMs: Math.min(STATUS_TIMEOUT_MS, remaining),
        fetchFn: options.fetchFn,
        errorLabel: `NanoGPT video status for ${runId}`,
      },
    );
    const state = readVideoJobState(payload);
    if (state.phase !== "pending") return state;

    const wait = Math.min(options.pollIntervalMs ?? POLL_INTERVAL_MS, deadline - Date.now());
    if (wait <= 0) throw videoTimeoutError(runId);
    await (options.sleep ?? sleep)(wait);
  }
}

// ---------------------------------------------------------------------------
// Result download
// ---------------------------------------------------------------------------

const PRIVATE_NETWORKS = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  PRIVATE_NETWORKS.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  PRIVATE_NETWORKS.addSubnet(network, prefix, "ipv6");
}

function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return PRIVATE_NETWORKS.check(mapped[1], "ipv4");
  return PRIVATE_NETWORKS.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

/**
 * Rejects loopback, private and link-local targets. The URL comes from the
 * vendor's status response, and OpenClaw blocks private-network result URLs by
 * default, so the plugin applies the same rule to its own download.
 */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("NanoGPT returned an invalid video URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`NanoGPT returned a video URL with unsupported protocol "${url.protocol}".`);
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname) ? [hostname] : (await lookup(hostname, { all: true })).map((entry) => entry.address);
  if (!addresses.length || addresses.some(isPrivateAddress)) {
    throw new Error("Refusing to download a video from a private or local network address.");
  }
  return url;
}

export interface DownloadOptions {
  maxBytes?: number;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DownloadedVideo {
  buffer: Buffer;
  mimeType: string;
}

function warnAndDrop(error: unknown): null {
  console.warn("NanoGPT video download skipped:", error instanceof Error ? error.message : error);
  return null;
}

/** Opens the URL without following redirects blindly: every hop is re-validated. */
async function openPublicUrl(raw: string, options: DownloadOptions): Promise<Response | null> {
  const fetchFn = options.fetchFn ?? fetch;
  try {
    let current = await assertPublicHttpUrl(raw);
    for (let hop = 0; ; hop++) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
      const response = await fetchFn(current, { redirect: "manual", signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
      if (response.status < 300 || response.status >= 400) return response;
      const location = response.headers.get("location");
      if (!location || hop >= MAX_REDIRECTS) return null;
      current = await assertPublicHttpUrl(new URL(location, current).toString());
    }
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return warnAndDrop(error);
  }
}

/** Downloads the finished video under a byte cap; returns null when it cannot be inlined. */
export async function downloadVideo(rawUrl: string, options: DownloadOptions = {}): Promise<DownloadedVideo | null> {
  const response = await openPublicUrl(rawUrl, options);
  if (!response?.body) return null;

  const maxBytes = options.maxBytes ?? MAX_VIDEO_BYTES;
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const declared = Number(response.headers.get("content-length"));
  const looksLikeVideo = !contentType || contentType.startsWith("video/") || /^(application|binary)\/octet-stream$/.test(contentType);
  if (!looksLikeVideo || (Number.isFinite(declared) && declared > maxBytes)) return null;

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return warnAndDrop(error);
  }

  if (!chunks.length) return null;
  return { buffer: Buffer.concat(chunks), mimeType: contentType || "video/mp4" };
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

export interface VideoGenerateOptions extends VideoRequestBodyOptions {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

function describeSubmitError(error: unknown): Error {
  if (!(error instanceof NanoGptApiError)) return error instanceof Error ? error : new Error(String(error));
  let hint: string | undefined;
  if (error.status === 402 || error.code === "INSUFFICIENT_BALANCE") {
    hint = "video generation is billed to the pay-as-you-go balance, not the subscription — top up at https://nano-gpt.com";
  } else if (error.status === 429 || error.code === "RATE_LIMITED") {
    hint = "rate limited; retry in a minute";
  } else if (error.status === 410 || error.code === "model_unavailable") {
    hint = "this video model was retired; pick another with `video_generate action=list`";
  } else if (error.status === 401) {
    hint = "the NanoGPT API key was rejected";
  }
  return hint ? new Error(`${error.message} (${hint})`) : error;
}

/** Submits one video job, waits for it, and downloads the result. */
export async function generateVideo(req: VideoGenerationRequest, options: VideoGenerateOptions = {}): Promise<VideoGenerationResult> {
  const deadline = Date.now() + (req.timeoutMs ?? VIDEO_DEFAULT_TIMEOUT_MS);

  const apiKey = await resolveVideoApiKey({ cfg: req.cfg, agentDir: req.agentDir });
  if (!apiKey) {
    throw new Error("NanoGPT API key missing. Run `openclaw onboard --nano-gpt-api-key <key>` or set NANOGPT_API_KEY.");
  }

  const modelId = req.model.trim() || DEFAULT_VIDEO_MODEL;
  const catalog = await getModelCatalog().catch(() => null);
  const model = findVideoModel(catalog, modelId);
  // Unknown ids are sent as-is; NanoGPT answers with its own validation error.
  if (model) assertRequestSupported(req, modelId, videoModelCapabilities(model));

  const body = await buildVideoRequestBody(req, model, options);
  const submitted = await nanoGptRequest<{ runId?: string; id?: string }>(SUBMIT_PATH, { method: "POST", body }, {
    apiKey,
    fetchFn: options.fetchFn,
    timeoutMs: Math.min(SUBMIT_TIMEOUT_MS, deadline - Date.now()),
    errorLabel: "NanoGPT video generation",
  }).catch((error: unknown) => {
    throw describeSubmitError(error);
  });

  const runId = submitted.runId ?? submitted.id;
  if (!runId) throw new Error("NanoGPT accepted the video request but returned no runId.");

  const state = await waitForVideo({ apiKey, runId, deadline, fetchFn: options.fetchFn, sleep: options.sleep });
  if (state.phase === "failed") throw new Error(`NanoGPT video generation failed: ${state.error}`);

  const downloaded = state.url ? await downloadVideo(state.url, { fetchFn: options.fetchFn }) : null;
  if (!state.url && !downloaded) throw new Error(`NanoGPT video job ${runId} completed without a video.`);

  return {
    videos: [
      {
        ...(downloaded ? { buffer: downloaded.buffer } : {}),
        ...(state.url ? { url: state.url } : {}),
        mimeType: downloaded?.mimeType ?? "video/mp4",
        fileName: `nano-gpt-${runId}.mp4`,
      },
    ],
    model: modelId,
    metadata: {
      runId,
      ...(state.cost !== undefined ? { cost: state.cost } : {}),
      ...(state.seed !== undefined ? { seed: state.seed } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function buildVideoGenerationProvider(options: VideoRequestBodyOptions = {}): VideoGenerationProvider {
  return {
    id: PROVIDER_ID,
    label: PROVIDER_LABEL,
    defaultModel: DEFAULT_VIDEO_MODEL,
    defaultTimeoutMs: VIDEO_DEFAULT_TIMEOUT_MS,
    // The host reads these synchronously, so they expose the warmed catalog
    // snapshot and fall back to the built-in list until the first fetch lands.
    get models(): string[] {
      const catalog = peekModelCatalog();
      return catalog?.video.length ? catalog.video.map((model) => model.id) : [...VIDEO_FALLBACK_MODELS];
    },
    get capabilities(): VideoGenerationCapabilities {
      return capabilitiesFor(DEFAULT_VIDEO_MODEL, peekModelCatalog());
    },
    get catalogByModel(): Record<string, VideoGenerationCatalogEntry> {
      const catalog = peekModelCatalog();
      if (!catalog?.video.length) return {};
      return Object.fromEntries(catalog.video.map((model) => [model.id, catalogEntry(model)]));
    },
    // The SDK check misses an env-only key in short-lived host processes, so the
    // provider's own resolution decides as well.
    isConfiguredAsync: async (ctx) =>
      (await isProviderApiKeyConfiguredAsync({ provider: PROVIDER_ID, profileTypes: ["api_key"], ...ctx })) ||
      Boolean(await resolveVideoApiKey(ctx)),
    resolveModelCapabilities: async ({ model }) =>
      capabilitiesFor(model.trim() || DEFAULT_VIDEO_MODEL, await getModelCatalog().catch(() => null)),
    generateVideo: (req) => generateVideo(req, options),
  };
}
