import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NanoGptApiError } from "../src/api";
import { PROVIDER_ID, describeError, fetchAccountStatus, fetchUsageSnapshot, resolveUsageAuth, toUsageSnapshot } from "../src/usage";
import { jsonResponse, requestHeaders, requestPath } from "./helpers";

// Shapes captured from the live API.
const USAGE = {
  active: true,
  provider: "balance",
  state: "active",
  limits: { weeklyInputTokens: 60_000_000, dailyInputTokens: null, dailyImages: 100 },
  allowOverage: false,
  paygoOverflow: false,
  period: { currentPeriodEnd: "2026-12-27T19:44:15.679Z" },
  dailyImages: { used: 4, remaining: 96, percentUsed: 0.04, resetAt: 1795824000000 },
  dailyInputTokens: null,
  weeklyInputTokens: { used: 3_426_410, remaining: 56_573_590, percentUsed: 0.057106833333333336, resetAt: 1795996800000 },
  graceUntil: null,
  routing: {
    scope: "text",
    recommendedMode: "subscription",
    reason: "included_quota_available",
    subscriptionQuotaAvailable: true,
    paidSpendPolicyAllowsBalance: true,
  },
};
const BALANCE = {
  usd_balance: "12.12190915",
  usd_pending_usage: 0,
  usd_spendable_balance: 12.12190915,
  nano_balance: "0.00000000",
};

function accountFetch(usage: unknown = USAGE, usageStatus = 200, balance: unknown = BALANCE, balanceStatus = 200) {
  return vi.fn(async (input: string | URL | Request) => {
    if (requestPath(input) === "/api/subscription/v1/usage") return jsonResponse(usage, { status: usageStatus });
    if (requestPath(input) === "/api/check-balance") return jsonResponse(balance, { status: balanceStatus });
    return new Response("nf", { status: 404 });
  });
}

describe("fetchAccountStatus", () => {
  it("normalizes quotas, routing and balance", async () => {
    const status = await fetchAccountStatus("test-key", { fetchFn: accountFetch() });

    expect(status.active).toBe(true);
    expect(status.state).toBe("active");
    expect(status.degraded).toBe(false);
    expect(status.periodEnd).toBe("2026-12-27T19:44:15.679Z");
    expect(status.quotas).toEqual([
      {
        key: "weeklyInputTokens",
        label: "Weekly input tokens",
        unit: "tokens",
        limit: 60_000_000,
        used: 3_426_410,
        remaining: 56_573_590,
        percentUsed: 5.710683333333334,
        resetAt: 1795996800000,
      },
      {
        key: "dailyImages",
        label: "Daily images",
        unit: "images",
        limit: 100,
        used: 4,
        remaining: 96,
        percentUsed: 4,
        resetAt: 1795824000000,
      },
    ]);
    expect(status.routing).toEqual({
      recommendedMode: "subscription",
      reason: "included_quota_available",
      subscriptionQuotaAvailable: true,
      paidSpendPolicyAllowsBalance: true,
    });
    expect(status.balance).toEqual({ usd: 12.12190915, usdSpendable: 12.12190915, usdPendingUsage: 0, nano: 0 });
    expect(status.balanceError).toBeUndefined();
  });

  it("reads usage with GET and the balance with POST, both authenticated", async () => {
    const fetchFn = accountFetch();
    await fetchAccountStatus("test-key", { fetchFn });

    const [usageUrl, usageInit] = fetchFn.mock.calls[0];
    const [balanceUrl, balanceInit] = fetchFn.mock.calls[1];
    expect(String(usageUrl)).toBe("https://nano-gpt.com/api/subscription/v1/usage");
    expect(usageInit?.method ?? "GET").toBe("GET");
    expect(String(balanceUrl)).toBe("https://nano-gpt.com/api/check-balance");
    expect(balanceInit?.method).toBe("POST");
    for (const [, init] of fetchFn.mock.calls) {
      expect(requestHeaders(init as RequestInit).authorization).toBe("Bearer test-key");
    }
  });

  it("degrades to a missing balance when the balance lookup fails", async () => {
    const status = await fetchAccountStatus("test-key", { fetchFn: accountFetch(USAGE, 200, { error: "nope" }, 500) });
    expect(status.balance).toBeNull();
    expect(status.balanceError).toContain("500");
    expect(status.quotas).toHaveLength(2);
  });

  it("throws when the usage lookup fails", async () => {
    const fetchFn = accountFetch({ error: { message: "Missing or invalid inference API key", type: "unauthorized" } }, 401);
    const error = await fetchAccountStatus("bad-key", { fetchFn }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NanoGptApiError);
    expect((error as NanoGptApiError).status).toBe(401);
    expect((error as NanoGptApiError).code).toBe("unauthorized");
    expect((error as NanoGptApiError).message).toBe(
      "NanoGPT subscription check failed: HTTP 401 — Missing or invalid inference API key",
    );
  });

  it("omits a quota window whose lookup is degraded and flags the snapshot", async () => {
    const status = await fetchAccountStatus(
      "test-key",
      { fetchFn: accountFetch({ ...USAGE, weeklyInputTokens: { used: null, remaining: null, percentUsed: null, resetAt: null, degraded: true } }) },
    );
    expect(status.degraded).toBe(true);
    expect(status.quotas.map((quota) => quota.key)).toEqual(["dailyImages"]);
  });

  it("reports a grace subscription", async () => {
    const status = await fetchAccountStatus("test-key", {
      fetchFn: accountFetch({ ...USAGE, state: "grace", graceUntil: "2026-12-01T00:00:00.000Z", routing: { recommendedMode: "paygo", reason: "quota_exhausted" } }),
    });
    expect(status.state).toBe("grace");
    expect(status.graceUntil).toBe("2026-12-01T00:00:00.000Z");
    expect(status.routing.recommendedMode).toBe("paygo");
  });
});

describe("toUsageSnapshot", () => {
  it("renders quota windows, the balance and a billing summary", async () => {
    const snapshot = toUsageSnapshot(await fetchAccountStatus("test-key", { fetchFn: accountFetch() }));

    expect(snapshot.provider).toBe(PROVIDER_ID);
    expect(snapshot.displayName).toBe("NanoGPT");
    expect(snapshot.windows).toEqual([
      { label: "Weekly input tokens", usedPercent: 5.710683333333334, resetAt: 1795996800000 },
      { label: "Daily images", usedPercent: 4, resetAt: 1795824000000 },
    ]);
    expect(snapshot.billing).toEqual([{ type: "balance", label: "Pay-as-you-go balance", amount: 12.12190915, unit: "USD" }]);
    expect(snapshot.plan).toBe("Subscription active");
    // Windows and billing get their own lines in `openclaw status`; the summary must not repeat them.
    expect(snapshot.summary).toBe("recommended billing: subscription (included_quota_available)");
    expect(snapshot.error).toBeUndefined();
  });

  it("keeps the quota windows and only notes a failed balance lookup", async () => {
    const snapshot = toUsageSnapshot(await fetchAccountStatus("test-key", { fetchFn: accountFetch(USAGE, 200, { error: "nope" }, 500) }));
    expect(snapshot.windows).toHaveLength(2);
    expect(snapshot.billing).toBeUndefined();
    expect(snapshot.summary).toBe(
      "recommended billing: subscription (included_quota_available); balance unavailable (NanoGPT balance check failed: HTTP 500 — nope)",
    );
    // `error` would make the host drop the windows, so it is reserved for a total failure.
    expect(snapshot.error).toBeUndefined();
  });
});

describe("usage hooks", () => {
  const realFetch = globalThis.fetch;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // The hooks must go through ctx.fetchFn only.
    globalThis.fetch = vi.fn(async () => {
      throw new Error("global fetch must not be used");
    }) as unknown as typeof fetch;
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it("resolveUsageAuth hands over the first API-key candidate", async () => {
    const resolveApiKeyCandidatesFromConfigAndStore = vi.fn(async () => ["key-a", "key-b"]);
    const resolveApiKeyFromConfigAndStore = vi.fn(() => "unused");
    const auth = await resolveUsageAuth({
      provider: PROVIDER_ID,
      env: {},
      resolveApiKeyCandidatesFromConfigAndStore,
      resolveApiKeyFromConfigAndStore,
    } as never);

    expect(resolveApiKeyCandidatesFromConfigAndStore).toHaveBeenCalledWith({ providerIds: [PROVIDER_ID] });
    expect(resolveApiKeyFromConfigAndStore).not.toHaveBeenCalled();
    expect(auth).toEqual({ token: "key-a" });
  });

  it("resolveUsageAuth falls back to the legacy resolver and then to null", async () => {
    const legacy = await resolveUsageAuth({
      provider: PROVIDER_ID,
      env: {},
      resolveApiKeyFromConfigAndStore: () => "legacy-key",
    } as never);
    expect(legacy).toEqual({ token: "legacy-key" });

    const none = await resolveUsageAuth({
      provider: PROVIDER_ID,
      env: {},
      resolveApiKeyCandidatesFromConfigAndStore: async () => [],
      resolveApiKeyFromConfigAndStore: () => undefined,
    } as never);
    expect(none).toBeNull();
  });

  it("resolveUsageAuth uses the declared env var when the host resolvers find nothing", async () => {
    const hostResolvers = { resolveApiKeyCandidatesFromConfigAndStore: async () => [], resolveApiKeyFromConfigAndStore: () => undefined };
    expect(await resolveUsageAuth({ provider: PROVIDER_ID, env: { NANOGPT_API_KEY: " env-only-key " }, ...hostResolvers } as never)).toEqual({
      token: "env-only-key",
    });
    expect(await resolveUsageAuth({ provider: PROVIDER_ID, env: { NANOGPT_API_KEY: "  " }, ...hostResolvers } as never)).toBeNull();
  });

  it("fetchUsageSnapshot uses the context transport and follows the caller's signal", async () => {
    const fetchFn = accountFetch();
    const controller = new AbortController();
    const snapshot = await fetchUsageSnapshot({
      token: "test-key",
      fetchFn,
      signal: controller.signal,
      timeoutMs: 5_000,
      provider: PROVIDER_ID,
    } as never);

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    // Each request carries its own deadline signal, and each one follows the caller's signal.
    controller.abort();
    for (const [, init] of fetchFn.mock.calls) {
      expect((init as RequestInit).signal?.aborted).toBe(true);
    }
    expect(snapshot.windows).toHaveLength(2);
    expect(snapshot.billing?.[0]).toMatchObject({ type: "balance", amount: 12.12190915 });
  });

  it("fetchUsageSnapshot returns an error snapshot instead of throwing", async () => {
    const fetchFn = accountFetch({ error: { message: "bad key", type: "unauthorized" } }, 401);
    const snapshot = await fetchUsageSnapshot({ token: "bad-key", fetchFn, timeoutMs: 5_000 } as never);

    expect(snapshot).toEqual({
      provider: PROVIDER_ID,
      displayName: "NanoGPT",
      windows: [],
      error: "NanoGPT subscription check failed: HTTP 401 — bad key",
    });
    expect(warn).toHaveBeenCalled();
  });

  it("describeError keeps Error messages and stringifies everything else", () => {
    expect(describeError(new Error("boom"))).toBe("boom");
    expect(describeError("plain")).toBe("plain");
  });
});

describe("resolveUsageAuth with credential references", () => {
  it("skips a candidate that is only an env var reference", async () => {
    const legacy = vi.fn(() => undefined);
    expect(
      await resolveUsageAuth({
        provider: PROVIDER_ID,
        env: { NANOGPT_API_KEY: "env-only-key" },
        resolveApiKeyCandidatesFromConfigAndStore: async () => ["NANOGPT_API_KEY"],
        resolveApiKeyFromConfigAndStore: legacy,
      } as never),
    ).toEqual({ token: "env-only-key" });

    expect(legacy).toHaveBeenCalledWith({ providerIds: [PROVIDER_ID] });
    expect(await resolveUsageAuth({ provider: PROVIDER_ID, env: {}, resolveApiKeyCandidatesFromConfigAndStore: async () => ["NANOGPT_API_KEY"], resolveApiKeyFromConfigAndStore: () => "NANOGPT_API_KEY" } as never)).toBeNull();
  });
});
