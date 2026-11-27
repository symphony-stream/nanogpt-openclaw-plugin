/**
 * `nano_gpt_status` — lets the agent check the NanoGPT subscription and look
 * up models across every catalog NanoGPT publishes.
 */

import type { AnyAgentTool, OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import {
  getModelCatalog,
  NANO_GPT_MODEL_KINDS,
  summarizePricing,
  type NanoGptModelCatalog,
  type NanoGptModelKind,
} from "./catalog.js";
import { fetchAccountStatus, type NanoGptAccountStatus, type NanoGptQuota } from "./usage.js";
import { resolveVideoApiKey } from "./video.js";

export const STATUS_TOOL_NAME = "nano_gpt_status";
const DEFAULT_MODEL_LIMIT = 20;
const MAX_MODEL_LIMIT = 100;

const PARAMETERS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["status", "models"],
      description: '"status" reports the subscription quotas and balance; "models" lists available models.',
      default: "status",
    },
    kind: {
      type: "string",
      enum: [...NANO_GPT_MODEL_KINDS],
      description: "Model catalog to list (action=models). Defaults to every catalog.",
    },
    query: {
      type: "string",
      description: "Case-insensitive substring matched against the model id, name and vendor.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_MODEL_LIMIT,
      description: `Maximum models to return (default ${DEFAULT_MODEL_LIMIT}).`,
    },
  },
  additionalProperties: false,
} as const;

export interface StatusToolContext {
  /** Runtime config of the current run; the API key is resolved through it. */
  getConfig?: () => OpenClawConfig | undefined;
}

export interface ModelRow {
  kind: NanoGptModelKind;
  id: string;
  name: string;
  vendor: string;
  /** What the model does, e.g. "text→video, image→video". */
  modes: string[];
  pricing: string;
  subscription: "included" | "pay-as-you-go" | "unknown";
}

type Capabilities = Record<string, boolean | undefined> | null | undefined;

function capabilityText(caps: Capabilities, kind: NanoGptModelKind): string[] {
  const on = (flag: string) => caps?.[flag] === true;
  if (kind === "video") {
    const modes = [
      on("text_to_video") && "text→video",
      on("image_to_video") && "image→video",
      on("video_to_video") && "video→video",
    ];
    if (on("audio_generation")) modes.push("audio");
    return modes.filter(Boolean) as string[];
  }
  if (kind === "image") {
    return [on("image_generation") && "generate", on("image_to_image") && "edit", on("inpainting") && "inpaint"].filter(Boolean) as string[];
  }
  if (kind === "audio") {
    return [
      on("text_to_speech") && "text→speech",
      on("text_to_music") && "text→music",
      on("speech_to_text") && "speech→text",
      on("audio_to_audio") && "audio→audio",
      on("voice_cloning") && "voice cloning",
    ].filter(Boolean) as string[];
  }
  return [];
}

function subscriptionOf(model: { subscription?: { included?: boolean } | null }): ModelRow["subscription"] {
  if (!model.subscription) return "unknown";
  return model.subscription.included === true ? "included" : "pay-as-you-go";
}

/** Flattens every catalog into rows the tool can filter and render. */
export function listCatalogModels(catalog: NanoGptModelCatalog): ModelRow[] {
  const media = (kind: "video" | "image" | "audio") =>
    catalog[kind].map((model) => ({
      kind,
      id: model.id,
      name: model.name ?? model.id,
      vendor: model.owned_by ?? "",
      modes: capabilityText(model.capabilities, kind),
      pricing: summarizePricing(kind, model.pricing),
      subscription: subscriptionOf(model),
    }));

  return [
    ...catalog.text.map((model) => ({
      kind: "text" as const,
      id: model.id,
      name: model.name ?? model.id,
      vendor: model.owned_by ?? model.provider ?? "",
      modes: [model.capabilities?.reasoning ? "reasoning" : "text", ...(model.capabilities?.vision ? ["vision"] : [])],
      pricing: summarizePricing("text", model.pricing as Record<string, unknown> | null),
      subscription: subscriptionOf(model),
    })),
    ...media("video"),
    ...media("image"),
    ...media("audio"),
    ...catalog.embedding.map((model) => ({
      kind: "embedding" as const,
      id: model.id,
      name: model.name ?? model.id,
      vendor: model.owned_by ?? "",
      modes: [model.dimensions ? `${model.dimensions} dimensions` : "embeddings"],
      pricing: summarizePricing("embedding", model.pricing as Record<string, unknown> | null),
      subscription: "unknown" as const,
    })),
  ];
}

function formatNumber(value: number | null): string {
  return value === null ? "unknown" : value.toLocaleString("en-US");
}

function formatMoment(value: string | number | null): string {
  if (value === null) return "n/a";
  return typeof value === "number" ? new Date(value).toISOString() : value;
}

/** One quota per line: used / limit, percent used, reset time. */
export function formatQuota(quota: NanoGptQuota): string {
  const percent = quota.percentUsed === null ? "unknown" : `${quota.percentUsed.toFixed(1)}%`;
  return `${quota.label}: ${formatNumber(quota.used)} / ${formatNumber(quota.limit)} used (${percent}), resets ${formatMoment(quota.resetAt)}`;
}

export function formatAccountStatus(status: NanoGptAccountStatus): string {
  const lines = [
    `NanoGPT subscription: ${status.state}${status.periodEnd ? ` (period ends ${status.periodEnd})` : ""}`,
    ...status.quotas.map(formatQuota),
  ];
  if (status.degraded) lines.push("A quota counter is unavailable right now, so usage may be under-reported.");

  const billing =
    status.routing.recommendedMode === "subscription"
      ? "included subscription quota"
      : status.routing.recommendedMode === "paygo"
        ? "pay-as-you-go balance"
        : "unavailable";
  lines.push(`Recommended billing: ${billing}${status.routing.reason ? ` (${status.routing.reason})` : ""}`);

  if (status.balance) {
    const spendable =
      status.balance.usdSpendable !== null && status.balance.usdSpendable !== status.balance.usd
        ? ` ($${status.balance.usdSpendable.toFixed(2)} spendable)`
        : "";
    const usd = status.balance.usd === null ? "unknown" : `$${status.balance.usd.toFixed(2)}`;
    lines.push(`Pay-as-you-go balance: ${usd}${spendable}`);
  } else {
    lines.push(`Pay-as-you-go balance: unavailable${status.balanceError ? ` (${status.balanceError})` : ""}`);
  }
  lines.push("Video generation is not part of the subscription: it is billed to the pay-as-you-go balance.");
  return lines.join("\n");
}

function formatModelRow(row: ModelRow): string {
  const title = `${row.id}${row.name !== row.id ? ` — ${row.name}` : ""}`;
  // Most media models carry no subscription flag at all, so "unknown" says nothing.
  const traits = [row.modes.join(", "), row.pricing, row.subscription].filter(
    (trait) => trait && trait !== "see catalog" && trait !== "unknown",
  );
  return `- ${title} (${[row.kind, row.vendor].filter(Boolean).join(", ")}): ${traits.join("; ")}`;
}

function readArgs(params: unknown): { action: "status" | "models"; kind?: NanoGptModelKind; query: string; limit: number } {
  const args = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const requestedLimit = Number(args.limit);
  return {
    action: args.action === "models" ? "models" : "status",
    kind: NANO_GPT_MODEL_KINDS.includes(args.kind as NanoGptModelKind) ? (args.kind as NanoGptModelKind) : undefined,
    query: typeof args.query === "string" ? args.query.trim().toLowerCase() : "",
    limit:
      Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, MAX_MODEL_LIMIT) : DEFAULT_MODEL_LIMIT,
  };
}

function filterModels(rows: ModelRow[], args: { kind?: NanoGptModelKind; query: string }): ModelRow[] {
  return rows.filter((row) => {
    if (args.kind && row.kind !== args.kind) return false;
    if (!args.query) return true;
    return [row.id, row.name, row.vendor].some((field) => field.toLowerCase().includes(args.query));
  });
}

export function buildStatusTool(context: StatusToolContext = {}): AnyAgentTool {
  return {
    name: STATUS_TOOL_NAME,
    label: "NanoGPT Status",
    description:
      "Check the NanoGPT subscription (token and image quotas, recommended billing, pay-as-you-go balance) or list the models NanoGPT offers across text, video, image, audio and embedding catalogs.",
    parameters: PARAMETERS as unknown as AnyAgentTool["parameters"],
    async execute(_toolCallId, params, signal) {
      const args = readArgs(params);

      if (args.action === "models") {
        const catalog = await getModelCatalog();
        const rows = filterModels(listCatalogModels(catalog), args);
        const shown = rows.slice(0, args.limit);
        const header =
          `${rows.length} model${rows.length === 1 ? "" : "s"}${args.query ? ` matching "${args.query}"` : ""}` +
          (catalog.failedKinds.length ? ` (could not refresh: ${catalog.failedKinds.join(", ")})` : "");
        const text = [
          header,
          ...shown.map(formatModelRow),
          ...(rows.length > shown.length ? [`…and ${rows.length - shown.length} more; narrow it down with "kind" or "query".`] : []),
        ].join("\n");
        return { content: [{ type: "text", text }], details: { action: "models", total: rows.length, models: shown } };
      }

      signal?.throwIfAborted();
      const apiKey = await resolveVideoApiKey({ cfg: context.getConfig?.(), env: process.env });
      if (!apiKey) {
        throw new Error("NanoGPT is not configured: run `openclaw onboard --nano-gpt-api-key <key>` or set NANOGPT_API_KEY.");
      }
      const status = await fetchAccountStatus(apiKey, { signal });
      return { content: [{ type: "text", text: formatAccountStatus(status) }], details: { action: "status", status } };
    },
  };
}
