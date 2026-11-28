/** Subscription flags NanoGPT attaches to models that have a subscription entry. */
export interface NanoGPTSubscription {
  included?: boolean;
  inputTokenMultiplier?: number;
  note?: string;
}

/** Text (chat) model from `GET /api/v1/models?detailed=true`. */
export interface NanoGPTModel {
  id: string;
  provider?: string;
  name?: string;
  owned_by?: string;
  context_length?: number | null;
  max_output_tokens?: number | null;
  pricing?: {
    /** USD per million tokens (`unit: "per_million_tokens"`). */
    prompt?: number | null;
    completion?: number | null;
    /** USD per thousand tokens. */
    cacheReadInputPer1kTokens?: number | null;
    cacheWriteInputPer1kTokens?: number | null;
    currency?: string | null;
    unit?: string | null;
  } | null;
  capabilities?: {
    vision?: boolean;
    reasoning?: boolean;
  } | null;
  subscription?: NanoGPTSubscription | null;
}

export interface NanoGPTModelsResponse {
  object?: string;
  data?: NanoGPTModel[];
  meta?: { count?: number; generated_at?: string };
}

// ---------------------------------------------------------------------------
// Media catalogs — GET /api/v1/{video,image,audio}-models
// ---------------------------------------------------------------------------

export interface NanoGPTMediaCapabilities {
  [flag: string]: boolean | undefined;
}

/** Fields shared by every media model-list entry. Pricing shapes vary per model. */
export interface NanoGPTMediaModel {
  id: string;
  name?: string;
  description?: string;
  owned_by?: string;
  capabilities: NanoGPTMediaCapabilities;
  pricing?: Record<string, unknown> | null;
  subscription?: NanoGPTSubscription | null;
}

export interface NanoGPTVideoCapabilities extends NanoGPTMediaCapabilities {
  video_generation?: boolean;
  text_to_video?: boolean;
  image_to_video?: boolean;
  video_to_video?: boolean;
  audio_generation?: boolean;
  audio_input?: boolean;
  nsfw?: boolean;
  start_end_frames?: boolean;
}

/** One request field a video model accepts; key in `parameters` is the wire name. */
export interface NanoGPTVideoParameter {
  type?: string;
  label?: string;
  description?: string;
  default?: unknown;
  required?: boolean;
  options?: Array<{ value: string | number; label?: string }>;
  enum?: Array<string | number>;
  min?: number;
  max?: number;
  step?: number;
  max_items?: number;
  aliases?: string[];
  [field: string]: unknown;
}

export interface NanoGPTVideoModel extends NanoGPTMediaModel {
  capabilities: NanoGPTVideoCapabilities;
  supported_parameters?: {
    parameters?: Record<string, NanoGPTVideoParameter>;
    max_prompt_characters?: number | null;
    defaults?: Record<string, unknown>;
  } | null;
}

export interface NanoGPTEmbeddingModel {
  id: string;
  name?: string;
  owned_by?: string;
  dimensions?: number;
  supports_dimensions?: boolean;
  pricing?: { per_million_tokens?: number; currency?: string } | null;
}

export interface NanoGPTListResponse<T> {
  object?: string;
  data?: T[];
  meta?: { count?: number; generated_at?: string };
}

// ---------------------------------------------------------------------------
// Subscription + balance
// ---------------------------------------------------------------------------

/** One quota window. `percentUsed` is a fraction (may exceed 1); `resetAt` is epoch ms. */
export interface NanoGPTQuotaWindow {
  used: number | null;
  remaining: number | null;
  percentUsed: number | null;
  resetAt: number | null;
  degraded?: boolean;
}

export interface NanoGPTSubscriptionUsage {
  active: boolean;
  state?: string;
  provider?: string | null;
  limits?: {
    dailyInputTokens?: number | null;
    weeklyInputTokens?: number | null;
    dailyImages?: number | null;
  };
  dailyInputTokens?: NanoGPTQuotaWindow | null;
  weeklyInputTokens?: NanoGPTQuotaWindow | null;
  dailyImages?: NanoGPTQuotaWindow | null;
  period?: { currentPeriodEnd?: string | null };
  graceUntil?: string | null;
  allowOverage?: boolean;
  paygoOverflow?: boolean;
  routing?: {
    scope?: string;
    recommendedMode?: string;
    reason?: string;
    subscriptionQuotaAvailable?: boolean | null;
    paidSpendPolicyAllowsBalance?: boolean;
    [field: string]: unknown;
  };
}

/** `POST /api/check-balance` — amounts arrive as strings. */
export interface NanoGPTBalance {
  usd_balance?: string | number;
  usd_spendable_balance?: string | number;
  usd_pending_usage?: string | number;
  nano_balance?: string | number;
}

// ---------------------------------------------------------------------------
// Video jobs — POST /api/generate-video, GET /api/video/status
// ---------------------------------------------------------------------------

export interface NanoGPTVideoSubmitResponse {
  runId?: string;
  id?: string;
  status?: string;
  model?: string;
  cost?: number;
  seed?: number;
  paymentSource?: string;
  remainingBalance?: number;
}

export interface NanoGPTVideoErrorShape {
  message?: string;
  type?: string;
  code?: string;
  [field: string]: unknown;
}

/**
 * Status payload. The job is nested under `data`, where the finished video's
 * signed content-route path is repeated as `video_url`, `videoUrl` and
 * `output.video.url`; `seed` arrives at the root. Some routes flatten the job
 * fields onto the root instead, so both placements are read.
 */
export interface NanoGPTVideoStatusResponse {
  requestId?: string;
  model?: string;
  status?: string;
  videoUrl?: string | null;
  cost?: number;
  seed?: number;
  error?: string | NanoGPTVideoErrorShape | null;
  data?: {
    status?: string;
    video_url?: string | null;
    videoUrl?: string | null;
    output?: {
      video?: { url?: string } | null;
      /** One path per variant; the first is the video itself. */
      videoUrls?: string[] | null;
      expiresAt?: string | null;
    } | null;
    cost?: number;
    seed?: number;
    progress?: number;
    error?: string | NanoGPTVideoErrorShape | null;
    userFriendlyError?: string | null;
    isNSFWError?: boolean;
  } | null;
}
