import { beforeEach, describe, expect, it, vi } from "vitest";
import { lookup } from "node:dns/promises";
import {
  isProviderApiKeyConfiguredAsync,
  resolveEnvApiKey,
  resolveProviderAuthProfileApiKey,
} from "openclaw/plugin-sdk/provider-auth";
import { getModelCatalog, peekModelCatalog, type NanoGptModelCatalog } from "../src/catalog";
import type { VideoGenerationRequest } from "../src/sdk";
import type { NanoGPTVideoModel } from "../src/types";
import {
  assertPublicHttpUrl,
  assertRequestSupported,
  buildVideoRequestBody,
  buildVideoGenerationProvider,
  DEFAULT_VIDEO_MODEL,
  downloadVideo,
  generateVideo,
  readVideoJobState,
  resolveVideoApiKey,
  supportedDurations,
  VIDEO_FALLBACK_MODELS,
  videoModelCapabilities,
  videoModelModes,
  waitForVideo,
} from "../src/video";
import { H3_MODEL, jsonResponse, requestHeaders, requestPath, SEEDANCE_MODEL, UPSCALER_MODEL, WAN_MODEL } from "./helpers";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
vi.mock("openclaw/plugin-sdk/provider-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth")>();
  return {
    ...actual,
    isProviderApiKeyConfiguredAsync: vi.fn(),
    resolveEnvApiKey: vi.fn(),
    resolveProviderAuthProfileApiKey: vi.fn(),
  };
});
vi.mock("../src/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/catalog")>();
  return { ...actual, getModelCatalog: vi.fn(), peekModelCatalog: vi.fn(() => null) };
});

const mockedLookup = vi.mocked(lookup);
const mockedProfileKey = vi.mocked(resolveProviderAuthProfileApiKey);
const mockedEnvKey = vi.mocked(resolveEnvApiKey);
const mockedIsConfigured = vi.mocked(isProviderApiKeyConfiguredAsync);
const mockedGetCatalog = vi.mocked(getModelCatalog);
const mockedPeekCatalog = vi.mocked(peekModelCatalog);

const PUBLIC_DNS = [{ address: "93.184.216.34", family: 4 }];
const CATALOG: NanoGptModelCatalog = {
  fetchedAt: 1,
  counts: { text: 0, video: 4, image: 0, audio: 0, embedding: 0 },
  failedKinds: [],
  text: [],
  video: [SEEDANCE_MODEL, H3_MODEL, WAN_MODEL, UPSCALER_MODEL],
  image: [],
  audio: [],
  embedding: [],
};

function request(overrides: Partial<VideoGenerationRequest> = {}): VideoGenerationRequest {
  return {
    provider: "nano-gpt",
    model: SEEDANCE_MODEL.id,
    prompt: "A lobster surfing at sunset",
    cfg: {} as VideoGenerationRequest["cfg"],
    ...overrides,
  };
}

/** Serves NanoGPT video routes from a queue of per-path responders. */
function videoFetch(routes: Record<string, Array<() => Response>>, extra: (path: string, init?: RequestInit) => Response | undefined = () => undefined) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = requestPath(input);
    const queue = routes[path];
    if (queue?.length) return (queue.length > 1 ? queue.shift()! : queue[0])();
    return extra(path, init) ?? new Response("not found", { status: 404 });
  });
}

const submit = (body: unknown = { runId: "vid_1", status: "pending", model: SEEDANCE_MODEL.id, cost: 0.06 }) => () =>
  jsonResponse(body, { status: 202 });
const status = (state: string, extra: Record<string, unknown> = {}) => () =>
  jsonResponse({ requestId: "vid_1", model: SEEDANCE_MODEL.id, data: { status: state, requestId: "vid_1", ...extra } });
const VIDEO_URL = "https://cdn.example.com/out/vid_1.mp4";
/** Download routes are keyed by path, like the API routes. */
const VIDEO_PATH = "/out/vid_1.mp4";
const videoBytes = () => new Response(new Uint8Array([0, 0, 0, 1, 0x66, 0x74, 0x79, 0x70]), { headers: { "content-type": "video/mp4" } });

beforeEach(() => {
  vi.clearAllMocks();
  mockedLookup.mockResolvedValue(PUBLIC_DNS as never);
  mockedProfileKey.mockResolvedValue("test-key");
  mockedEnvKey.mockReturnValue(null);
  mockedGetCatalog.mockResolvedValue(CATALOG);
  mockedPeekCatalog.mockReturnValue(null);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

describe("supportedDurations", () => {
  it("reads discrete options and enums, sorted", () => {
    expect(supportedDurations(SEEDANCE_MODEL.supported_parameters!.parameters!.duration)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(supportedDurations({ type: "integer", enum: [10, 5] })).toEqual([5, 10]);
    expect(supportedDurations({ type: "select", options: [{ value: "auto" }, { value: "5" }] })).toEqual([5]);
  });

  it("expands a short numeric range and collapses a wide fractional one", () => {
    expect(supportedDurations(WAN_MODEL.supported_parameters!.parameters!.duration)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(supportedDurations({ type: "number", min: 0.92, max: 15, step: 0.01, default: 6 })).toEqual([0.92, 6, 15]);
    expect(supportedDurations(undefined)).toEqual([]);
  });
});

describe("videoModelCapabilities", () => {
  it("maps modes, durations, resolutions and ratios from the catalog entry", () => {
    const caps = videoModelCapabilities(SEEDANCE_MODEL);

    expect(caps.generate).toMatchObject({
      maxVideos: 1,
      supportedDurationSeconds: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      maxDurationSeconds: 12,
      resolutions: ["480P", "720P", "1080P"],
      supportsResolution: true,
      aspectRatios: ["16:9", "9:16", "1:1", "3:4", "4:3", "21:9"],
      supportsAspectRatio: true,
      supportsAudio: false,
      providerOptions: { seed: "number", negative_prompt: "string" },
    });
    expect(caps.imageToVideo).toMatchObject({ enabled: true, maxInputImages: 1 });
    expect(caps.videoToVideo).toMatchObject({ enabled: false });
    expect(videoModelModes(caps)).toEqual(["generate", "imageToVideo"]);
  });

  it("widens reference limits and enables every mode on a multi-reference model", () => {
    const caps = videoModelCapabilities(H3_MODEL);
    expect(caps.imageToVideo).toMatchObject({ enabled: true, maxInputImages: 9 });
    expect(caps.videoToVideo).toMatchObject({ enabled: true, maxInputVideos: 3 });
    expect(caps.generate?.supportsAudio).toBe(true);
    // "auto" follows the input media and is not a selectable ratio.
    expect(caps.generate?.aspectRatios).toEqual(["16:9", "9:16"]);
    expect(videoModelModes(caps)).toEqual(["generate", "imageToVideo", "videoToVideo"]);
  });

  it("leaves out controls the model does not declare", () => {
    const caps = videoModelCapabilities(WAN_MODEL);
    expect(caps.generate?.supportsAspectRatio).toBeUndefined();
    expect(caps.generate?.aspectRatios).toBeUndefined();
    expect(caps.generate?.resolutions).toEqual(["480P", "720P"]);
  });

  it("does not advertise text-to-video or image-to-video on a video-only model", () => {
    const caps = videoModelCapabilities(UPSCALER_MODEL);
    expect(caps.generate).toBeUndefined();
    expect(caps.imageToVideo?.enabled).toBe(false);
    expect(caps.videoToVideo?.enabled).toBe(true);
    expect(videoModelModes(caps)).toEqual(["videoToVideo"]);
  });
});

// ---------------------------------------------------------------------------
// API key
// ---------------------------------------------------------------------------

describe("resolveVideoApiKey", () => {
  it("prefers an inline config key, then the saved profile, then the env var", async () => {
    const cfg = { models: { providers: { "nano-gpt": { apiKey: "  inline-key  " } } } } as never;
    expect(await resolveVideoApiKey({ cfg })).toBe("inline-key");
    expect(mockedProfileKey).not.toHaveBeenCalled();

    expect(await resolveVideoApiKey({ cfg: {} as never, agentDir: "/agent" })).toBe("test-key");
    expect(mockedProfileKey).toHaveBeenCalledWith(expect.objectContaining({ provider: "nano-gpt", agentDir: "/agent", profileTypes: ["api_key"] }));

    mockedProfileKey.mockResolvedValue(undefined);
    mockedEnvKey.mockReturnValue({ apiKey: "env-key", source: "env" } as never);
    expect(await resolveVideoApiKey({ cfg: {} as never, env: { NANOGPT_API_KEY: "env-key" } as never })).toBe("env-key");
    expect(mockedEnvKey).toHaveBeenCalledWith("nano-gpt", { NANOGPT_API_KEY: "env-key" }, { config: {} });

    mockedEnvKey.mockReturnValue(null);
    expect(await resolveVideoApiKey({ cfg: {} as never, env: {} })).toBeUndefined();
  });

  it("falls through to the env var when the profile lookup throws", async () => {
    mockedProfileKey.mockRejectedValue(new Error("store unavailable"));
    mockedEnvKey.mockReturnValue({ apiKey: "env-key", source: "env" } as never);
    expect(await resolveVideoApiKey({ cfg: {} as never })).toBe("env-key");
  });

  it("reads the declared env var itself when the SDK lookup cannot see it", async () => {
    // Reproduces an env-only key in a short-lived host process: the host loaded
    // ~/.openclaw/.env, but the SDK's metadata snapshot has no external plugins.
    mockedProfileKey.mockResolvedValue(undefined);
    mockedEnvKey.mockReturnValue(null);

    expect(await resolveVideoApiKey({ cfg: {} as never, env: { NANOGPT_API_KEY: "  env-only-key \n" } as never })).toBe("env-only-key");
    // The configured flag follows the same resolution, so the provider is selectable.
    await expect(buildVideoGenerationProvider().isConfiguredAsync({ cfg: {} as never, env: { NANOGPT_API_KEY: "env-only-key" } as never })).resolves.toBe(true);

    // Missing or blank means not configured, never an empty bearer token.
    for (const env of [{}, { NANOGPT_API_KEY: "" }, { NANOGPT_API_KEY: "   " }]) {
      expect(await resolveVideoApiKey({ cfg: {} as never, env: env as never })).toBeUndefined();
      await expect(buildVideoGenerationProvider().isConfiguredAsync({ cfg: {} as never, env: env as never })).resolves.toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

describe("buildVideoRequestBody", () => {
  it("sends only the model and prompt when nothing else is asked for", async () => {
    expect(await buildVideoRequestBody(request(), SEEDANCE_MODEL)).toEqual({
      model: SEEDANCE_MODEL.id,
      prompt: "A lobster surfing at sunset",
    });
  });

  it("snaps duration to the nearest supported value and matches options case-insensitively", async () => {
    const body = await buildVideoRequestBody(request({ durationSeconds: 7.4, resolution: "1080P", aspectRatio: "9:16" }), SEEDANCE_MODEL);
    expect(body).toMatchObject({ duration: "7", resolution: "1080p", aspect_ratio: "9:16" });
  });

  it("falls back to the model default for an unsupported option and omits undeclared fields", async () => {
    const body = await buildVideoRequestBody(request({ resolution: "2K", aspectRatio: "21:9" }), WAN_MODEL);
    expect(body.resolution).toBe("720p");
    expect(body).not.toHaveProperty("aspect_ratio");
    expect(body).not.toHaveProperty("orientation");
  });

  it("sends duration as a string of seconds from a numeric range", async () => {
    const body = await buildVideoRequestBody(request({ durationSeconds: 20 }), WAN_MODEL);
    expect(body.duration).toBe("15");
  });

  it("leaves the mode alone when the model detects it, and pins it when it cannot", async () => {
    expect(await buildVideoRequestBody(request({ inputImages: [{ url: "https://img.example.com/a.png" }] }), H3_MODEL)).not.toHaveProperty("mode");

    const kling: NanoGPTVideoModel = {
      ...H3_MODEL,
      id: "kling-4.0",
      supported_parameters: {
        parameters: {
          mode: {
            type: "select",
            default: "image-to-video",
            options: ["text-to-video", "image-to-video", "reference-to-video", "video-edit"].map((value) => ({ value })),
          },
          reference_images: { type: "text", max_items: 4 },
        },
      },
    };
    expect((await buildVideoRequestBody(request(), kling)).mode).toBe("text-to-video");
    expect((await buildVideoRequestBody(request({ inputImages: [{ url: "https://img.example.com/a.png" }] }), kling)).mode).toBe("image-to-video");
    expect(
      (await buildVideoRequestBody(request({ inputImages: [{ url: "https://i.example.com/a.png" }, { url: "https://i.example.com/b.png" }] }), kling)).mode,
    ).toBe("reference-to-video");
    expect((await buildVideoRequestBody(request({ inputVideos: [{ url: "https://v.example.com/a.mp4" }] }), kling)).mode).toBe("video-edit");
  });

  it("maps generated audio to the field the model declares", async () => {
    expect((await buildVideoRequestBody(request({ audio: true }), H3_MODEL)).generateAudio).toBe(true);
    expect(await buildVideoRequestBody(request({ audio: false }), H3_MODEL)).not.toHaveProperty("generateAudio");
    expect(await buildVideoRequestBody(request({ audio: true }), SEEDANCE_MODEL)).not.toHaveProperty("generateAudio");
  });

  it("forwards typed provider options and drops anything else", async () => {
    const body = await buildVideoRequestBody(
      request({ providerOptions: { seed: 42, negative_prompt: "blur", camera_fixed: true, draft: "yes" } }),
      SEEDANCE_MODEL,
    );
    expect(body).toMatchObject({ seed: 42, negative_prompt: "blur" });
    expect(body).not.toHaveProperty("camera_fixed");
    expect(body).not.toHaveProperty("draft");
  });

  it("passes an image URL through and inlines image bytes as a data URL", async () => {
    const remote = await buildVideoRequestBody(request({ inputImages: [{ url: "https://img.example.com/a.png", mimeType: "image/png" }] }), SEEDANCE_MODEL);
    expect(remote.imageUrl).toBe("https://img.example.com/a.png");
    expect(remote).not.toHaveProperty("imageDataUrl");

    const bytes = Buffer.from("png-bytes");
    const inline = await buildVideoRequestBody(request({ inputImages: [{ buffer: bytes, mimeType: "image/webp" }] }), SEEDANCE_MODEL);
    expect(inline.imageDataUrl).toBe(`data:image/webp;base64,${bytes.toString("base64")}`);

    const untyped = await buildVideoRequestBody(request({ inputImages: [{ buffer: bytes }] }), SEEDANCE_MODEL);
    expect(untyped.imageDataUrl).toMatch(/^data:image\/png;base64,/);
  });

  it("resizes an oversized image, or refuses it when resizing cannot help", async () => {
    const big = Buffer.alloc(4 * 1024 * 1024, 1);
    await expect(buildVideoRequestBody(request({ inputImages: [{ buffer: big, fileName: "photo.jpg" }] }), SEEDANCE_MODEL)).rejects.toThrow(
      /The image "photo\.jpg" is too large to upload.*4 MB.*public URL/,
    );

    const resizeImage = vi.fn(async () => Buffer.from("small-jpeg"));
    const body = await buildVideoRequestBody(request({ inputImages: [{ buffer: big, mimeType: "image/jpeg" }] }), SEEDANCE_MODEL, { resizeImage });
    // Identity check: a deep comparison of a 4 MB buffer takes vitest several seconds.
    expect(resizeImage).toHaveBeenCalledTimes(1);
    expect(resizeImage.mock.calls[0][0]).toBe(big);
    expect(body.imageDataUrl).toBe(`data:image/jpeg;base64,${Buffer.from("small-jpeg").toString("base64")}`);

    const hopeless = vi.fn(async () => big);
    await expect(buildVideoRequestBody(request({ inputImages: [{ buffer: big }] }), SEEDANCE_MODEL, { resizeImage: hopeless })).rejects.toThrow(/4 MB/);
  });

  it("pairs a start image with a last_frame image on models that take an end frame", async () => {
    const body = await buildVideoRequestBody(
      request({
        inputImages: [
          { url: "https://img.example.com/first.png", role: "first_frame" },
          { url: "https://img.example.com/last.png", role: "last_frame" },
        ],
      }),
      H3_MODEL,
    );
    expect(body.imageUrl).toBe("https://img.example.com/first.png");
    expect(body.lastImageUrl).toBe("https://img.example.com/last.png");
    expect(body).not.toHaveProperty("referenceImages");
  });

  it("sends several images to the reference slot, which only takes URLs", async () => {
    const images = ["a", "b", "c"].map((name) => ({ url: `https://img.example.com/${name}.png`, role: "reference_image" as const }));
    const body = await buildVideoRequestBody(request({ inputImages: images }), H3_MODEL);
    expect(body.referenceImages).toEqual(images.map((image) => image.url));

    await expect(buildVideoRequestBody(request({ inputImages: [{ url: images[0].url }, { buffer: Buffer.from("x") }] }), H3_MODEL)).rejects.toThrow(
      /Reference images must be public URLs/,
    );
    await expect(buildVideoRequestBody(request({ inputImages: images }), SEEDANCE_MODEL)).rejects.toThrow(/at most 1 image reference/);
  });

  it("sends a source video URL, and refuses video bytes that cannot be uploaded", async () => {
    const body = await buildVideoRequestBody(request({ inputVideos: [{ url: "https://vid.example.com/a.mp4" }] }), UPSCALER_MODEL);
    expect(body.videoUrl).toBe("https://vid.example.com/a.mp4");
    expect(body.mode).toBe("video-edit");

    const references = await buildVideoRequestBody(
      request({ inputVideos: [{ url: "https://v.example.com/a.mp4", role: "reference_video" }, { url: "https://v.example.com/b.mp4" }] }),
      H3_MODEL,
    );
    expect(references.referenceVideos).toEqual(["https://v.example.com/a.mp4", "https://v.example.com/b.mp4"]);

    await expect(buildVideoRequestBody(request({ inputVideos: [{ buffer: Buffer.alloc(5 * 1024 * 1024) }] }), H3_MODEL)).rejects.toThrow(/public URL/);
    await expect(buildVideoRequestBody(request({ inputVideos: [{ fileName: "clip.mp4" }] }), H3_MODEL)).rejects.toThrow(/Reference videos must be public URLs/);
  });

  it("rejects audio references and references without any content", async () => {
    await expect(buildVideoRequestBody(request({ inputAudios: [{ url: "https://a.example.com/x.mp3" }] }), H3_MODEL)).rejects.toThrow(/audio references/);
    await expect(buildVideoRequestBody(request({ inputImages: [{}] }), SEEDANCE_MODEL)).rejects.toThrow(/neither a URL nor readable bytes/);
  });
});

describe("assertRequestSupported", () => {
  const image = { url: "https://img.example.com/a.png" };

  it("accepts what the model supports", () => {
    expect(() => assertRequestSupported(request({ inputImages: [image] }), H3_MODEL.id, videoModelCapabilities(H3_MODEL))).not.toThrow();
  });

  it("rejects unsupported modes before anything is billed", () => {
    expect(() => assertRequestSupported(request({ inputImages: [image] }), UPSCALER_MODEL.id, videoModelCapabilities(UPSCALER_MODEL))).toThrow(
      /does not support image-to-video/,
    );
    expect(() => assertRequestSupported(request({ inputVideos: [{ url: "https://v.example.com/a.mp4" }] }), SEEDANCE_MODEL.id, videoModelCapabilities(SEEDANCE_MODEL))).toThrow(
      /does not support video-to-video/,
    );
    expect(() => assertRequestSupported(request(), UPSCALER_MODEL.id, videoModelCapabilities(UPSCALER_MODEL))).toThrow(/image-to-video only/);
    expect(() =>
      assertRequestSupported(
        request({ inputImages: [image, image, image] }),
        SEEDANCE_MODEL.id,
        videoModelCapabilities(SEEDANCE_MODEL),
      ),
    ).toThrow(/at most 1 reference image/);
  });
});

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

describe("readVideoJobState", () => {
  it("reads the nested completed shape", () => {
    expect(
      readVideoJobState({ data: { status: "COMPLETED", output: { video: { url: VIDEO_URL } }, cost: 0.06, seed: 42 } }),
    ).toEqual({ phase: "completed", status: "COMPLETED", url: VIDEO_URL, cost: 0.06, seed: 42 });
  });

  it("reads the flat shape too", () => {
    expect(readVideoJobState({ status: "completed", videoUrl: VIDEO_URL })).toEqual({ phase: "completed", status: "COMPLETED", url: VIDEO_URL });
  });

  it("absolutizes the signed content-route path NanoGPT really returns and reads the root seed", () => {
    // Shape captured from GET /api/video/status for a completed bytedance-seedance-v1-pro-fast job.
    const real = {
      data: {
        status: "COMPLETED",
        request_id: "vid_1",
        output: {
          video: { url: "/api/generate-video/content?runId=vid_1&model=m&variant=video&expires=1&sig=abc" },
          videoUrls: ["/api/generate-video/content?runId=vid_1&model=m&variant=video&expires=1&sig=abc"],
          expiresAt: "2026-11-28T22:10:50.161Z",
        },
        video_url: "/api/generate-video/content?runId=vid_1&model=m&variant=video&expires=1&sig=abc",
        videoUrl: "/api/generate-video/content?runId=vid_1&model=m&variant=video&expires=1&sig=abc",
      },
      seed: 1626011827,
    };
    expect(readVideoJobState(real)).toEqual({
      phase: "completed",
      status: "COMPLETED",
      url: "https://nano-gpt.com/api/generate-video/content?runId=vid_1&model=m&variant=video&expires=1&sig=abc",
      seed: 1626011827,
    });
    // Without the nested block the duplicated fields still carry the location.
    expect(readVideoJobState({ data: { status: "COMPLETED", video_url: "/api/generate-video/content?runId=vid_2" } }).url).toBe(
      "https://nano-gpt.com/api/generate-video/content?runId=vid_2",
    );
    // Anything that is neither a path nor an http(s) URL is dropped rather than guessed at.
    expect(readVideoJobState({ data: { status: "COMPLETED", videoUrl: "not a url" } }).url).toBeUndefined();
  });

  it("surfaces the vendor's failure message", () => {
    expect(readVideoJobState({ data: { status: "FAILED", error: { message: "Content policy violation", type: "CONTENT_POLICY_VIOLATION" } } })).toMatchObject({
      phase: "failed",
      error: "Content policy violation",
    });
    expect(readVideoJobState({ data: { status: "FAILED", error: "queued job was dropped" } })).toMatchObject({ phase: "failed", error: "queued job was dropped" });
    expect(readVideoJobState({ data: { status: "FAILED", error: { message: "raw provider text" }, userFriendlyError: "Please modify your prompt" } }).error).toBe(
      "raw provider text",
    );
    expect(readVideoJobState({ data: { status: "CANCELED" } })).toMatchObject({ phase: "failed", error: "Video generation failed" });
  });

  it("treats every other status as still running", () => {
    for (const state of ["IN_QUEUE", "IN_PROGRESS", "generating", undefined]) {
      expect(readVideoJobState({ data: { status: state } }).phase).toBe("pending");
    }
  });
});

describe("waitForVideo", () => {
  it("polls until the job completes and authenticates every request", async () => {
    const fetchFn = videoFetch({
      "/api/video/status?requestId=vid_1": [status("IN_QUEUE"), status("IN_PROGRESS"), status("COMPLETED", { output: { video: { url: VIDEO_URL } }, cost: 0.06 })],
    });
    const sleep = vi.fn(async () => {});

    const state = await waitForVideo({ apiKey: "test-key", runId: "vid_1", deadline: Date.now() + 60_000, fetchFn, sleep, pollIntervalMs: 5_000 });

    expect(state).toMatchObject({ phase: "completed", url: VIDEO_URL, cost: 0.06 });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(5_000);
    for (const [, init] of fetchFn.mock.calls) {
      expect(requestHeaders(init as RequestInit).authorization).toBe("Bearer test-key");
    }
  });

  it("stops on failure", async () => {
    const fetchFn = videoFetch({ "/api/video/status?requestId=vid_1": [status("FAILED", { error: "nope" })] });
    await expect(waitForVideo({ apiKey: "k", runId: "vid_1", deadline: Date.now() + 60_000, fetchFn, sleep: async () => {} })).resolves.toMatchObject({
      phase: "failed",
      error: "nope",
    });
  });

  it("gives up at the deadline without polling", async () => {
    const fetchFn = videoFetch({});
    await expect(waitForVideo({ apiKey: "k", runId: "vid_1", deadline: Date.now() - 1, fetchFn })).rejects.toThrow(/vid_1 did not finish before the timeout/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("gives up when the deadline passes while waiting", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetchFn = videoFetch({ "/api/video/status?requestId=vid_1": [status("IN_PROGRESS")] });
    const sleep = vi.fn(async () => {
      now += 60_000;
    });
    await expect(waitForVideo({ apiKey: "k", runId: "vid_1", deadline: now + 5_000, fetchFn, sleep })).rejects.toThrow(/did not finish before the timeout/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(5_000);
  });
});

// ---------------------------------------------------------------------------
// Result download
// ---------------------------------------------------------------------------

describe("assertPublicHttpUrl", () => {
  it("accepts a public http(s) URL", async () => {
    await expect(assertPublicHttpUrl("https://cdn.example.com/a.mp4?sig=1")).resolves.toHaveProperty("protocol", "https:");
    expect(mockedLookup).toHaveBeenCalledWith("cdn.example.com", { all: true });
  });

  it.each([
    "http://127.0.0.1/a.mp4",
    "http://10.0.0.5/a.mp4",
    "http://192.168.1.20/a.mp4",
    "http://172.16.0.1/a.mp4",
    "http://169.254.169.254/latest/meta-data",
    "http://0.0.0.0/a.mp4",
    "http://100.64.0.1/a.mp4",
    "http://[::1]/a.mp4",
    "http://[fd00::1]/a.mp4",
    "http://[fe80::1]/a.mp4",
    "http://[::ffff:10.0.0.5]/a.mp4",
  ])("rejects the local or private target %s without a DNS lookup", async (url) => {
    await expect(assertPublicHttpUrl(url)).rejects.toThrow(/private or local network/);
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  it("rejects a hostname that resolves to a private address", async () => {
    mockedLookup.mockResolvedValue([{ address: "10.1.2.3", family: 4 }] as never);
    await expect(assertPublicHttpUrl("https://evil.example.com/a.mp4")).rejects.toThrow(/private or local network/);
  });

  it("rejects other schemes and unparsable URLs", async () => {
    await expect(assertPublicHttpUrl("file:///etc/passwd")).rejects.toThrow(/unsupported protocol/);
    await expect(assertPublicHttpUrl("ftp://cdn.example.com/a.mp4")).rejects.toThrow(/unsupported protocol/);
    await expect(assertPublicHttpUrl("not a url")).rejects.toThrow(/invalid video URL/);
  });
});

describe("downloadVideo", () => {
  it("returns the video bytes and MIME type", async () => {
    const result = await downloadVideo(VIDEO_URL, { fetchFn: videoFetch({ [VIDEO_PATH]: [videoBytes] }) });
    expect(result?.buffer).toEqual(Buffer.from([0, 0, 0, 1, 0x66, 0x74, 0x79, 0x70]));
    expect(result?.mimeType).toBe("video/mp4");
  });

  it("does not follow redirects blindly: each hop is validated", async () => {
    const fetchFn = videoFetch({}, (path) =>
      path === VIDEO_PATH ? new Response(null, { status: 302, headers: { location: "http://192.168.1.5/secret.mp4" } }) : undefined,
    );
    expect(await downloadVideo(VIDEO_URL, { fetchFn })).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("follows a redirect to another public host", async () => {
    const fetchFn = videoFetch(
      { "/a.mp4": [videoBytes] },
      (path) => (path === VIDEO_PATH ? new Response(null, { status: 302, headers: { location: "https://mirror.example.com/a.mp4" } }) : undefined),
    );
    expect((await downloadVideo(VIDEO_URL, { fetchFn }))?.mimeType).toBe("video/mp4");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("drops the bytes when the body exceeds the cap", async () => {
    const stream = (chunks: Uint8Array[]) =>
      new Response(ReadableStream.from(chunks) as ReadableStream<Uint8Array>, { headers: { "content-type": "video/mp4" } });
    const fetchFn = videoFetch({ [VIDEO_PATH]: [() => stream([new Uint8Array(600), new Uint8Array(600)])] });
    expect(await downloadVideo(VIDEO_URL, { fetchFn, maxBytes: 1_024 })).toBeNull();
    expect((await downloadVideo(VIDEO_URL, { fetchFn, maxBytes: 2_048 }))?.buffer).toHaveLength(1_200);
  });

  it("refuses to inline a response that is not a video", async () => {
    const fetchFn = videoFetch({ [VIDEO_PATH]: [() => jsonResponse({ error: "expired" })] });
    expect(await downloadVideo(VIDEO_URL, { fetchFn })).toBeNull();
  });

  it("returns null instead of throwing when the host cannot be reached", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    expect(await downloadVideo(VIDEO_URL, { fetchFn: fetchFn as unknown as typeof fetch })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// End-to-end generation (mock transport)
// ---------------------------------------------------------------------------

describe("generateVideo", () => {
  it("runs submit -> poll -> download and returns bytes plus the hosted URL", async () => {
    const fetchFn = videoFetch(
      {
        "/api/generate-video": [submit()],
        "/api/video/status?requestId=vid_1": [status("IN_PROGRESS"), status("COMPLETED", { output: { video: { url: VIDEO_URL } }, cost: 0.06, seed: 42 })],
        [VIDEO_PATH]: [videoBytes],
      },
    );

    const result = await generateVideo(request({ durationSeconds: 5, resolution: "480P" }), { fetchFn, sleep: async () => {} });

    const [submitUrl, submitInit] = fetchFn.mock.calls[0];
    expect(String(submitUrl)).toBe("https://nano-gpt.com/api/generate-video");
    expect((submitInit as RequestInit).method).toBe("POST");
    expect(requestHeaders(submitInit as RequestInit).authorization).toBe("Bearer test-key");
    expect(JSON.parse(String((submitInit as RequestInit).body))).toEqual({
      model: SEEDANCE_MODEL.id,
      prompt: "A lobster surfing at sunset",
      duration: "5",
      resolution: "480p",
    });

    expect(result.model).toBe(SEEDANCE_MODEL.id);
    expect(result.videos).toHaveLength(1);
    expect(result.videos[0]).toMatchObject({ url: VIDEO_URL, mimeType: "video/mp4", fileName: "nano-gpt-vid_1.mp4" });
    expect(result.videos[0].buffer).toHaveLength(8);
    expect(result.metadata).toEqual({ runId: "vid_1", cost: 0.06, seed: 42 });
  });

  it("returns only the hosted URL when the download cannot be inlined", async () => {
    const fetchFn = videoFetch(
      {
        "/api/generate-video": [submit()],
        "/api/video/status?requestId=vid_1": [status("COMPLETED", { output: { video: { url: "http://127.0.0.1/a.mp4" } } })],
      },
      () => {
        throw new Error("must not fetch a private URL");
      },
    );
    const result = await generateVideo(request(), { fetchFn, sleep: async () => {} });
    expect(result.videos[0]).toEqual({ url: "http://127.0.0.1/a.mp4", mimeType: "video/mp4", fileName: "nano-gpt-vid_1.mp4" });
  });

  it("refuses to start without an API key", async () => {
    mockedProfileKey.mockResolvedValue(undefined);
    const fetchFn = videoFetch({});
    await expect(generateVideo(request(), { fetchFn })).rejects.toThrow(/NanoGPT API key missing/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects an unsupported mode before submitting", async () => {
    const fetchFn = videoFetch({});
    await expect(generateVideo(request({ model: UPSCALER_MODEL.id }), { fetchFn })).rejects.toThrow(/image-to-video only/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("still submits a model the catalog does not list and lets NanoGPT answer", async () => {
    const fetchFn = videoFetch({ "/api/generate-video": [() => jsonResponse({ error: { message: "Unknown model", type: "invalid_model" } }, { status: 400 })] });
    await expect(generateVideo(request({ model: "brand-new-model" }), { fetchFn })).rejects.toThrow(/Unknown model/);
    expect(JSON.parse(String((fetchFn.mock.calls[0][1] as RequestInit).body)).model).toBe("brand-new-model");
  });

  it("explains billing, rate-limit, retirement and auth failures", async () => {
    const cases: Array<[unknown, number, RegExp]> = [
      [{ error: { message: "Not enough credits", type: "INSUFFICIENT_BALANCE" } }, 402, /pay-as-you-go balance, not the subscription/],
      [{ error: { message: "Slow down", type: "RATE_LIMITED" } }, 429, /rate limited/],
      [{ error: { message: "gone", code: "model_unavailable" } }, 410, /retired/],
      [{ error: { message: "bad key", type: "unauthorized" } }, 401, /API key was rejected/],
      [{ error: { message: "Content flagged", type: "CONTENT_POLICY_VIOLATION" } }, 400, /^NanoGPT video generation failed: HTTP 400 — Content flagged$/],
    ];
    for (const [body, httpStatus, pattern] of cases) {
      const fetchFn = videoFetch({ "/api/generate-video": [() => jsonResponse(body, { status: httpStatus })] });
      await expect(generateVideo(request(), { fetchFn })).rejects.toThrow(pattern);
    }
  });

  it("fails clearly when the job fails, never reports a run id, or yields no video", async () => {
    const fail = videoFetch({
      "/api/generate-video": [submit()],
      "/api/video/status?requestId=vid_1": [status("FAILED", { error: "Content policy violation" })],
    });
    await expect(generateVideo(request(), { fetchFn: fail, sleep: async () => {} })).rejects.toThrow(/failed: Content policy violation/);

    const noRunId = videoFetch({ "/api/generate-video": [submit({ status: "pending" })] });
    await expect(generateVideo(request(), { fetchFn: noRunId })).rejects.toThrow(/no runId/);

    const noVideo = videoFetch({
      "/api/generate-video": [submit()],
      "/api/video/status?requestId=vid_1": [status("COMPLETED")],
    });
    await expect(generateVideo(request(), { fetchFn: noVideo, sleep: async () => {} })).rejects.toThrow(/completed without a video/);
  });
});

// ---------------------------------------------------------------------------
// Provider object
// ---------------------------------------------------------------------------

describe("buildVideoGenerationProvider", () => {
  it("lists the built-in models until the live catalog is available", () => {
    const provider = buildVideoGenerationProvider();
    expect(provider.id).toBe("nano-gpt");
    expect(provider.defaultModel).toBe(DEFAULT_VIDEO_MODEL);
    expect(provider.defaultTimeoutMs).toBe(600_000);
    expect(provider.models).toEqual(VIDEO_FALLBACK_MODELS);
    expect(provider.catalogByModel).toEqual({});
    expect(provider.capabilities).toMatchObject({ generate: { supportedDurationSeconds: [5] }, imageToVideo: { enabled: true }, videoToVideo: { enabled: false } });
  });

  it("switches to the live catalog once it has been fetched", () => {
    mockedPeekCatalog.mockReturnValue(CATALOG);
    const provider = buildVideoGenerationProvider();

    expect(provider.models).toEqual([SEEDANCE_MODEL.id, H3_MODEL.id, WAN_MODEL.id, UPSCALER_MODEL.id]);
    expect(Object.keys(provider.catalogByModel!)).toEqual(provider.models);
    expect(provider.catalogByModel![H3_MODEL.id]).toEqual({
      capabilities: videoModelCapabilities(H3_MODEL),
      modes: ["generate", "imageToVideo", "videoToVideo"],
    });
    expect(provider.capabilities).toEqual(videoModelCapabilities(SEEDANCE_MODEL));
  });

  it("resolves capabilities per model through the cached catalog", async () => {
    const ctx = (model: string) => ({ provider: "nano-gpt", model, cfg: {} as never });
    const { resolveModelCapabilities } = buildVideoGenerationProvider();

    await expect(resolveModelCapabilities!(ctx(` ${UPSCALER_MODEL.id} `))).resolves.toEqual(videoModelCapabilities(UPSCALER_MODEL));
    await expect(resolveModelCapabilities!(ctx(DEFAULT_VIDEO_MODEL))).resolves.toEqual(videoModelCapabilities(SEEDANCE_MODEL));
    await expect(resolveModelCapabilities!(ctx("   "))).resolves.toEqual(videoModelCapabilities(SEEDANCE_MODEL));
    await expect(resolveModelCapabilities!(ctx("not-in-catalog"))).resolves.toEqual(videoModelCapabilities(SEEDANCE_MODEL));
    expect(mockedGetCatalog).toHaveBeenCalledWith();
  });

  it("falls back to the conservative shape when the catalog is unavailable", async () => {
    mockedGetCatalog.mockRejectedValue(new Error("offline"));
    const caps = await buildVideoGenerationProvider().resolveModelCapabilities!({ provider: "nano-gpt", model: H3_MODEL.id, cfg: {} as never });
    expect(caps).toMatchObject({ generate: { supportedDurationSeconds: [5] }, videoToVideo: { enabled: false } });
  });

  it("asks the SDK whether an API key is configured for this provider", async () => {
    mockedIsConfigured.mockResolvedValue(true);
    const ctx = { cfg: {} as never, agentDir: "/agents/main" };
    await expect(buildVideoGenerationProvider().isConfiguredAsync!(ctx)).resolves.toBe(true);
    expect(mockedIsConfigured).toHaveBeenCalledWith({ provider: "nano-gpt", profileTypes: ["api_key"], ...ctx });
  });
});

// ---------------------------------------------------------------------------
// Unresolved credential references
// ---------------------------------------------------------------------------

describe("resolveVideoApiKey with credential references", () => {
  it("never returns an unresolved reference from config or a saved profile", async () => {
    const markerCfg = { models: { providers: { "nano-gpt": { apiKey: "NANOGPT_API_KEY" } } } } as never;
    mockedEnvKey.mockReturnValue(null);

    // The reference is resolved through the environment instead.
    mockedProfileKey.mockResolvedValue(undefined);
    expect(await resolveVideoApiKey({ cfg: markerCfg, env: { NANOGPT_API_KEY: "env-only-key" } as never })).toBe("env-only-key");
    // With nothing behind the reference there is no key at all.
    expect(await resolveVideoApiKey({ cfg: markerCfg, env: {} })).toBeUndefined();

    // A saved profile that only holds the reference is skipped the same way.
    mockedProfileKey.mockResolvedValue("NANOGPT_API_KEY");
    expect(await resolveVideoApiKey({ cfg: {} as never, env: { NANOGPT_API_KEY: "env-only-key" } as never })).toBe("env-only-key");
  });
});
