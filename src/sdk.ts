/**
 * SDK contract types the plugin implements.
 *
 * OpenClaw's npm package stopped shipping declarations for `plugin-sdk/video-generation`
 * and the usage snapshot, so those shapes are derived from the typed registration
 * functions on `OpenClawPluginApi` instead of imported by name.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

/** The model provider definition `api.registerProvider(...)` accepts. */
export type ModelProviderDefinition = Parameters<OpenClawPluginApi["registerProvider"]>[0];

type UsageSnapshotHook = NonNullable<ModelProviderDefinition["fetchUsageSnapshot"]>;
/** Normalized quota/billing snapshot returned to `openclaw status`. */
export type ProviderUsageSnapshot = NonNullable<Awaited<ReturnType<UsageSnapshotHook>>>;

export type VideoGenerationProvider = Parameters<OpenClawPluginApi["registerVideoGenerationProvider"]>[0];
export type VideoGenerationRequest = Parameters<VideoGenerationProvider["generateVideo"]>[0];
export type VideoGenerationResult = Awaited<ReturnType<VideoGenerationProvider["generateVideo"]>>;
export type VideoGenerationCapabilities = VideoGenerationProvider["capabilities"];
export type VideoGenerationCatalogEntry = NonNullable<VideoGenerationProvider["catalogByModel"]>[string];
export type VideoGenerationConfiguredContext = Parameters<NonNullable<VideoGenerationProvider["isConfiguredAsync"]>>[0];
/** One image/video/audio reference handed to `generateVideo`. */
export type VideoGenerationSourceAsset = NonNullable<VideoGenerationRequest["inputImages"]>[number];
export type GeneratedVideoAsset = VideoGenerationResult["videos"][number];
