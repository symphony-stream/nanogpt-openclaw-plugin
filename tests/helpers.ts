/**
 * Shared fixtures and helpers for the unit tests. Nothing here talks to the network.
 */

import { vi } from "vitest";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { NanoGPTVideoModel } from "../src/types";

export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}

export function textResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, init);
}

/** Request paths as NanoGPT sees them, e.g. `/api/video/status?requestId=vid_1`. */
export function requestPath(input: string | URL | Request): string {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  return `${url.pathname}${url.search}`;
}

export function requestHeaders(init?: RequestInit): Record<string, string> {
  const headers = new Headers(init?.headers);
  return Object.fromEntries(headers.entries());
}

export function requestBody(init?: RequestInit): Record<string, unknown> {
  return typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
}

// ---------------------------------------------------------------------------
// Video model fixtures, modeled on live catalog entries
// ---------------------------------------------------------------------------

const options = (values: string[]) => values.map((value) => ({ value }));

/** Text- and image-to-video with discrete duration/resolution/aspect options. */
export const SEEDANCE_MODEL: NanoGPTVideoModel = {
  id: "bytedance-seedance-v1-pro-fast",
  name: "Seedance 1.0 Pro Fast",
  owned_by: "doubao",
  capabilities: {
    video_generation: true,
    text_to_video: true,
    image_to_video: true,
    video_to_video: false,
    audio_generation: false,
    audio_input: false,
    nsfw: true,
  },
  supported_parameters: {
    max_prompt_characters: 2500,
    parameters: {
      aspect_ratio: { type: "select", default: "16:9", options: options(["16:9", "9:16", "1:1", "3:4", "4:3", "21:9"]) },
      camera_fixed: { type: "switch", default: false },
      duration: { type: "integer", default: "5", options: options(["2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"]) },
      resolution: { type: "select", default: "480p", options: options(["480p", "720p", "1080p"]) },
      seed: { type: "number", default: -1, min: -1, step: 1 },
    },
  },
  pricing: { currency: "USD", per_second_by_resolution: { "480p": 0.012, "720p": 0.024, "1080p": 0.048 } },
};

/** Multi-reference model with an auto mode, start/end frames and generated audio. */
export const H3_MODEL: NanoGPTVideoModel = {
  id: "minimax/h3-lite",
  name: "MiniMax H3 Lite",
  owned_by: "minimax",
  capabilities: {
    video_generation: true,
    text_to_video: true,
    image_to_video: true,
    video_to_video: true,
    audio_generation: true,
    audio_input: true,
    nsfw: false,
  },
  supported_parameters: {
    parameters: {
      mode: { type: "select", default: "auto", options: options(["auto", "text-to-video", "image-to-video", "reference-to-video"]) },
      duration: { type: "integer", default: "5", options: options(["4", "5", "6"]) },
      resolution: { type: "select", default: "480p", options: options(["480p", "768p"]) },
      aspect_ratio: { type: "select", default: "16:9", options: options(["auto", "16:9", "9:16"]) },
      generateAudio: { type: "boolean", default: true },
      imageUrl: { type: "string" },
      lastImageUrl: { type: "string", format: "uri" },
      reference_images: { type: "text", max_items: 9, aliases: ["referenceImages"] },
      reference_videos: { type: "text", max_items: 3 },
      seed: { type: "number", default: -1 },
    },
  },
  pricing: { currency: "USD", minimum: 0.17 },
};

/** Numeric duration range and `orientation` instead of an aspect ratio. */
export const WAN_MODEL: NanoGPTVideoModel = {
  id: "wan-video-22",
  name: "Wan 2.2",
  owned_by: "wan",
  capabilities: {
    video_generation: true,
    text_to_video: true,
    image_to_video: true,
    video_to_video: false,
    audio_generation: false,
  },
  supported_parameters: {
    parameters: {
      duration: { type: "integer", min: 4, max: 15, step: 1 },
      resolution: { type: "select", default: "720p", options: options(["480p", "720p"]) },
      orientation: { type: "select", default: "landscape", options: options(["landscape", "portrait"]) },
      seed: { type: "number" },
    },
  },
  pricing: { currency: "USD", per_second_by_resolution: { "480p": 0.04, "720p": 0.08 } },
};

/** Video-to-video only, with a required source video and a pinned edit mode. */
export const UPSCALER_MODEL: NanoGPTVideoModel = {
  id: "video-upscaler",
  name: "Video Upscaler",
  owned_by: "topaz",
  capabilities: {
    video_generation: true,
    text_to_video: false,
    image_to_video: false,
    video_to_video: true,
    audio_generation: false,
  },
  supported_parameters: {
    parameters: {
      mode: { type: "select", default: "video-edit", options: options(["video-edit"]) },
      videoUrl: { type: "string", required: true },
      target_resolution: { type: "select", default: "1080p", options: options(["1080p", "4k"]) },
    },
  },
};

// ---------------------------------------------------------------------------
// Plugin API recorder
// ---------------------------------------------------------------------------

/** Minimal `OpenClawPluginApi` stand-in that records what the plugin registers. */
export function recordingApi(overrides: Partial<OpenClawPluginApi> = {}) {
  const registered = {
    providers: [] as unknown[],
    modelCatalogs: [] as unknown[],
    videoProviders: [] as unknown[],
    tools: [] as Array<{ tool: unknown; options: unknown }>,
  };
  const api = {
    config: {},
    runtime: { media: { resizeToJpeg: vi.fn(async () => Buffer.from("resized-jpeg")) } },
    registerProvider: vi.fn((provider: unknown) => {
      registered.providers.push(provider);
    }),
    registerModelCatalogProvider: vi.fn((catalog: unknown) => {
      registered.modelCatalogs.push(catalog);
    }),
    registerVideoGenerationProvider: vi.fn((provider: unknown) => {
      registered.videoProviders.push(provider);
    }),
    registerTool: vi.fn((tool: unknown, options?: unknown) => {
      registered.tools.push({ tool, options });
    }),
    ...overrides,
  };
  return { api: api as unknown as OpenClawPluginApi, registered, spies: api };
}
