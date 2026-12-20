import { describe, expect, it, vi } from "vitest";
import { isRetryableError, retry } from "./retry";

describe("retry", () => {
  it("returns the result immediately when the first attempt succeeds", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    await expect(retry(fn, 2, 1)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries and eventually succeeds", async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce("ok");
    await expect(retry(fn, 2, 1)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("throws the last error once attempts are exhausted", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("boom"));
    await expect(retry(fn, 2, 1)).rejects.toThrow("boom");
    // 1 tentative initiale + 2 retries = 3 appels au total.
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("does not retry when shouldRetry returns false", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("boom"));
    await expect(retry(fn, 2, 1, () => false)).rejects.toThrow("boom");
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("isRetryableError", () => {
  it("returns false for 4xx (402, 429 included), read from context.status or status", () => {
    expect(isRetryableError({ context: { status: 429 } })).toBe(false);
    expect(isRetryableError({ context: { status: 402 } })).toBe(false);
    expect(isRetryableError({ status: 404 })).toBe(false);
  });
  it("returns true for 5xx, network errors and unknown shapes", () => {
    expect(isRetryableError({ context: { status: 500 } })).toBe(true);
    expect(isRetryableError(new Error("network"))).toBe(true);
    expect(isRetryableError(null)).toBe(true);
  });
});
