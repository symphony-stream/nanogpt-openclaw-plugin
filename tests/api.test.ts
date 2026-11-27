import { describe, expect, it } from "vitest";
import { NanoGptApiError, PROVIDER_ENV_VARS, readApiError, readDeclaredEnvApiKey } from "../src/api";

describe("readApiError", () => {
  it("reads the documented { error: { message, type } } shape", () => {
    expect(readApiError({ error: { message: "Slow down", type: "RATE_LIMITED" } })).toEqual({ message: "Slow down", code: "RATE_LIMITED" });
    expect(readApiError({ error: { message: "gone", code: "model_unavailable" } })).toEqual({ message: "gone", code: "model_unavailable" });
  });

  it("accepts alternate shapes: string error, numeric error, top-level message, userFriendlyError", () => {
    expect(readApiError({ error: "Content policy violation" })).toEqual({ message: "Content policy violation" });
    expect(readApiError({ error: 402, message: "Not enough credits" })).toEqual({ message: "Not enough credits", code: "402" });
    expect(readApiError({ message: "plain", type: "invalid_request" })).toEqual({ message: "plain", code: "invalid_request" });
    expect(readApiError({ error: { message: "raw provider text" }, userFriendlyError: "friendly" })).toEqual({ message: "raw provider text" });
    expect(readApiError({ data: { userFriendlyError: "friendly" } })).toEqual({});
  });

  it("handles text bodies, including a JSON document serialized as a string", () => {
    expect(readApiError("down")).toEqual({ message: "down" });
    expect(readApiError('{"error":{"message":"wrapped","type":"T"}}')).toEqual({ message: "wrapped", code: "T" });
    expect(readApiError("x".repeat(1000))).toEqual({ message: "x".repeat(300) });
  });

  it("returns nothing for empty or unhelpful bodies instead of inventing a message", () => {
    for (const body of [null, undefined, "", "   ", 42, [], ["nope"]]) {
      expect(readApiError(body)).toEqual({});
    }
  });

  it("keeps the HTTP status and vendor code on the thrown error", () => {
    const error = new NanoGptApiError("NanoGPT video generation failed: HTTP 402 — Not enough credits", 402, "INSUFFICIENT_BALANCE");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("NanoGptApiError");
    expect(error.status).toBe(402);
    expect(error.code).toBe("INSUFFICIENT_BALANCE");
    expect(String(error)).toContain("NanoGptApiError");
  });
});

describe("readDeclaredEnvApiKey", () => {
  it("declares exactly the env var the manifest advertises", () => {
    expect(PROVIDER_ENV_VARS).toEqual(["NANOGPT_API_KEY"]);
  });

  it("returns the trimmed value of the first non-blank declared variable", () => {
    expect(readDeclaredEnvApiKey({ NANOGPT_API_KEY: "  sk-nano-test \n" })).toBe("sk-nano-test");
  });

  it("returns undefined when the variable is missing or blank", () => {
    expect(readDeclaredEnvApiKey({})).toBeUndefined();
    expect(readDeclaredEnvApiKey({ NANOGPT_API_KEY: "" })).toBeUndefined();
    expect(readDeclaredEnvApiKey({ NANOGPT_API_KEY: " \t " })).toBeUndefined();
  });

  it("ignores unrelated variables", () => {
    expect(readDeclaredEnvApiKey({ OPENAI_API_KEY: "sk-other", NANO_GPT_API_KEY: "typo" })).toBeUndefined();
  });
});
