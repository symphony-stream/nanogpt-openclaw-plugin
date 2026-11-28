/**
 * Subscription check.
 *
 * Reads the subscription quota windows and billing-routing advice from
 * `/api/subscription/v1/usage` plus the pay-as-you-go balance from
 * `/api/check-balance`. Exposed two ways: as the provider usage hooks behind
 * `openclaw status`, and as the normalized `NanoGptAccountStatus` the agent
 * tool returns.
 */

import type {
  ProviderFetchUsageSnapshotContext,
  ProviderResolveUsageAuthContext,
  ProviderResolvedUsageAuth,
} from "openclaw/plugin-sdk/plugin-entry";
import { nanoGptRequest, readDeclaredEnvApiKey, usableApiKey, type NanoGptRequestOptions } from "./api.js";
import type { ProviderUsageSnapshot } from "./sdk.js";
import type { NanoGPTBalance, NanoGPTQuotaWindow, NanoGPTSubscriptionUsage } from "./types.js";

export const PROVIDER_ID = "nano-gpt";
export const PROVIDER_LABEL = "NanoGPT";

const USAGE_PATH = "/api/subscription/v1/usage";
const BALANCE_PATH = "/api/check-balance";

export interface NanoGptQuota {
  key: "dailyInputTokens" | "weeklyInputTokens" | "dailyImages";
  label: string;
  unit: "tokens" | "images";
  limit: number | null;
  used: number | null;
  remaining: number | null;
  /** 0-100. */
  percentUsed: number | null;
  /** Epoch ms, or null when the window does not reset. */
  resetAt: number | null;
}

export interface NanoGptBalance {
  usd: number | null;
  usdSpendable: number | null;
  usdPendingUsage: number | null;
  nano: number | null;
}

export interface NanoGptAccountStatus {
  active: boolean;
  /** `active` | `grace` | `inactive`. */
  state: string;
  /** Configured quota windows; windows whose lookup is unavailable are omitted. */
  quotas: NanoGptQuota[];
  /** True when a quota counter could not be read, so the snapshot may under-report usage. */
  degraded: boolean;
  periodEnd: string | null;
  graceUntil: string | null;
  routing: {
    recommendedMode: string | null;
    reason: string | null;
    subscriptionQuotaAvailable: boolean | null;
    paidSpendPolicyAllowsBalance: boolean | null;
  };
  /** Null when the balance lookup failed; see `balanceError`. */
  balance: NanoGptBalance | null;
  balanceError?: string;
}

export type AccountStatusOptions = Omit<NanoGptRequestOptions, "errorLabel">;

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toQuota(
  key: NanoGptQuota["key"],
  label: string,
  unit: "tokens" | "images",
  window: NanoGPTQuotaWindow | null | undefined,
  limit: number | null | undefined,
): NanoGptQuota | null {
  if (!window || window.degraded) return null;
  const used = finiteNumber(window.used);
  const remaining = finiteNumber(window.remaining);
  const percent = finiteNumber(window.percentUsed);
  return {
    key,
    label,
    unit,
    limit: finiteNumber(limit),
    used,
    remaining,
    percentUsed: percent !== null ? percent * 100 : null,
    resetAt: finiteNumber(window.resetAt),
  };
}

export async function fetchSubscriptionUsage(opts: AccountStatusOptions & { apiKey: string }): Promise<NanoGPTSubscriptionUsage> {
  return nanoGptRequest<NanoGPTSubscriptionUsage>(USAGE_PATH, {}, { ...opts, errorLabel: "NanoGPT subscription check" });
}

export async function fetchBalance(opts: AccountStatusOptions & { apiKey: string }): Promise<NanoGPTBalance> {
  // The balance route only answers POST; a GET is rejected with 405.
  return nanoGptRequest<NanoGPTBalance>(BALANCE_PATH, { method: "POST" }, { ...opts, errorLabel: "NanoGPT balance check" });
}

/**
 * Fetches subscription usage and balance. A failed balance lookup degrades to
 * `balance: null` with `balanceError`; a failed usage lookup throws, because
 * without it there is nothing meaningful to report.
 */
export async function fetchAccountStatus(
  apiKey: string,
  opts: Omit<AccountStatusOptions, "apiKey"> = {},
): Promise<NanoGptAccountStatus> {
  const request = { ...opts, apiKey };
  const [usage, balance] = await Promise.all([
    fetchSubscriptionUsage(request),
    fetchBalance(request).catch((error: unknown): NanoGPTBalance | Error => toError(error)),
  ]);

  const degraded = [usage.dailyInputTokens, usage.weeklyInputTokens, usage.dailyImages].some(
    (window) => window?.degraded === true,
  );
  const quotas = [
    toQuota("dailyInputTokens", "Daily input tokens", "tokens", usage.dailyInputTokens, usage.limits?.dailyInputTokens),
    toQuota("weeklyInputTokens", "Weekly input tokens", "tokens", usage.weeklyInputTokens, usage.limits?.weeklyInputTokens),
    toQuota("dailyImages", "Daily images", "images", usage.dailyImages, usage.limits?.dailyImages),
  ].filter((quota): quota is NanoGptQuota => quota !== null);

  return {
    active: usage.active === true,
    state: typeof usage.state === "string" ? usage.state : "unknown",
    quotas,
    degraded,
    periodEnd: usage.period?.currentPeriodEnd ?? null,
    graceUntil: usage.graceUntil ?? null,
    routing: {
      recommendedMode: usage.routing?.recommendedMode ?? null,
      reason: usage.routing?.reason ?? null,
      subscriptionQuotaAvailable: usage.routing?.subscriptionQuotaAvailable ?? null,
      paidSpendPolicyAllowsBalance: usage.routing?.paidSpendPolicyAllowsBalance ?? null,
    },
    balance: balance instanceof Error ? null : {
      usd: finiteNumber(balance.usd_balance),
      usdSpendable: finiteNumber(balance.usd_spendable_balance) ?? finiteNumber(balance.usd_balance),
      usdPendingUsage: finiteNumber(balance.usd_pending_usage),
      nano: finiteNumber(balance.nano_balance),
    },
    ...(balance instanceof Error ? { balanceError: describeError(balance) } : {}),
  };
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when NanoGPT advises billing this key's next request to the included subscription. */
export function recommendsSubscription(status: NanoGptAccountStatus): boolean | null {
  if (status.routing.recommendedMode === "subscription") return true;
  if (status.routing.recommendedMode === "paygo") return false;
  return null;
}

// ---------------------------------------------------------------------------
// Provider usage hooks (`openclaw status`)
// ---------------------------------------------------------------------------

/**
 * Hands the NanoGPT API key to the usage snapshot as its bearer token. Host-owned
 * resolvers come first; the declared env var is the last resort, as for video.
 */
export async function resolveUsageAuth(
  ctx: ProviderResolveUsageAuthContext,
): Promise<ProviderResolvedUsageAuth | null> {
  const providerIds = [PROVIDER_ID];
  const candidates = ctx.resolveApiKeyCandidatesFromConfigAndStore
    ? await ctx.resolveApiKeyCandidatesFromConfigAndStore({ providerIds })
    : [];
  // An unresolved reference such as `NANOGPT_API_KEY` is not a token; skip it.
  const apiKey =
    candidates.map(usableApiKey).find(Boolean) ??
    usableApiKey(ctx.resolveApiKeyFromConfigAndStore({ providerIds })) ??
    readDeclaredEnvApiKey(ctx.env);
  return apiKey ? { token: apiKey } : null;
}

/**
 * Turns the account status into the snapshot shape `openclaw status` renders.
 * The host prints each window with its reset countdown and the billing entries,
 * so the summary only carries what those lines do not.
 */
export function toUsageSnapshot(status: NanoGptAccountStatus): ProviderUsageSnapshot {
  const windows = status.quotas.map((quota) => ({
    label: quota.label,
    usedPercent: quota.percentUsed ?? 0,
    resetAt: quota.resetAt ?? undefined,
  }));

  const billing: NonNullable<ProviderUsageSnapshot["billing"]> = [];
  if (typeof status.balance?.usd === "number") {
    billing.push({ type: "balance", label: "Pay-as-you-go balance", amount: status.balance.usd, unit: "USD" });
  }

  const billingMode =
    status.routing.recommendedMode === "subscription"
      ? "subscription"
      : status.routing.recommendedMode === "paygo"
        ? "pay-as-you-go"
        : "unavailable";
  const notes = [`recommended billing: ${billingMode}${status.routing.reason ? ` (${status.routing.reason})` : ""}`];
  if (!status.balance) notes.push(`balance unavailable${status.balanceError ? ` (${status.balanceError})` : ""}`);
  if (status.degraded) notes.push("a quota lookup is unavailable");
  if (status.graceUntil) notes.push(`grace until ${status.graceUntil}`);

  return {
    provider: PROVIDER_ID,
    displayName: PROVIDER_LABEL,
    windows,
    ...(billing.length ? { billing } : {}),
    plan: `Subscription ${status.state}`,
    summary: notes.join("; "),
  };
}

/** Usage snapshot hook: quota windows + balance, or an empty snapshot carrying the error. */
export async function fetchUsageSnapshot(ctx: ProviderFetchUsageSnapshotContext): Promise<ProviderUsageSnapshot> {
  try {
    return toUsageSnapshot(
      await fetchAccountStatus(ctx.token, { signal: ctx.signal, timeoutMs: ctx.timeoutMs, fetchFn: ctx.fetchFn }),
    );
  } catch (error) {
    const message = describeError(error);
    console.warn("NanoGPT usage snapshot failed:", message);
    return {
      provider: PROVIDER_ID,
      displayName: PROVIDER_LABEL,
      windows: [],
      error: message,
    };
  }
}
