/** Shared NanoGPT HTTP plumbing: base URL, auth headers, error decoding. */

export const NANOGPT_BASE_URL = "https://nano-gpt.com";

/** Error with the HTTP status and the vendor error type (`RATE_LIMITED`, ...) attached. */
export class NanoGptApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "NanoGptApiError";
    this.status = status;
    this.code = code;
  }
}

export function authHeaders(apiKey?: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Extracts the vendor's message and error type from the error body shapes NanoGPT uses, if any. */
export function readApiError(body: unknown): { message?: string; code?: string } {
  if (body === null || body === undefined || body === "") return {};
  if (typeof body === "string") {
    const text = body.trim();
    // Some routes answer with a JSON document serialized as a plain string.
    if (text.startsWith("{")) {
      try {
        return readApiError(JSON.parse(text));
      } catch {
        // fall through to the raw text
      }
    }
    return { message: text.slice(0, 300) };
  }

  const root = asRecord(body);
  if (!root) return {};

  const error = root.error;
  let message: string | undefined;
  let code: string | undefined;
  if (typeof error === "string") {
    message = error;
  } else if (typeof error === "number") {
    code = String(error);
  } else if (asRecord(error)) {
    const detail = asRecord(error)!;
    if (typeof detail.message === "string") message = detail.message;
    if (typeof detail.type === "string") code = detail.type;
    else if (typeof detail.code === "string") code = detail.code;
  }
  if (!message && typeof root.message === "string") message = root.message;
  if (!message && typeof root.userFriendlyError === "string") message = root.userFriendlyError;
  if (!code && typeof root.type === "string") code = root.type;

  return { ...(message ? { message: message.slice(0, 500) } : {}), ...(code ? { code } : {}) };
}

export interface NanoGptRequestOptions {
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  /** Prefix for thrown errors, e.g. "NanoGPT video generation". */
  errorLabel: string;
}

/** Sends one JSON request to nano-gpt.com and decodes vendor errors into `NanoGptApiError`. */
export async function nanoGptRequest<T>(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
  opts: NanoGptRequestOptions,
): Promise<T> {
  const { apiKey, signal, timeoutMs = 30_000, fetchFn = fetch, errorLabel } = opts;
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetchFn(`${NANOGPT_BASE_URL}${path}`, {
    method: init.method ?? "GET",
    headers: authHeaders(apiKey),
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });

  if (!response.ok) {
    let body: unknown = null;
    try {
      body = await response.text();
    } catch {
      body = null;
    }
    // The status always stays in the message; a plain-text body is no substitute for it.
    const status = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
    const { message, code } = readApiError(body);
    throw new NanoGptApiError(`${errorLabel} failed: ${status}${message ? ` — ${message}` : ""}`, response.status, code);
  }

  return (await response.json()) as T;
}
