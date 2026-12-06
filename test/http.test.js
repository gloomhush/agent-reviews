import { describe, it, expect, vi } from "vitest";
import { createHttpClient } from "../lib/http.js";

describe("HTTP client", () => {
  it("retries 5xx and rate limits using Retry-After seconds and dates", async () => {
    const time = Date.parse("2026-01-01T00:00:00Z");
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { "Retry-After": "2" } }))
      .mockResolvedValueOnce(new Response(null, { status: 403, headers: { "Retry-After": new Date(time + 4000).toUTCString() } }))
      .mockResolvedValueOnce(new Response("{}"));
    const sleep = vi.fn();
    const request = createHttpClient(fetch, { sleep, now: () => time });

    expect((await request("https://example.test")).ok).toBe(true);
    expect(sleep.mock.calls).toEqual([[2000], [4000]]);
  });

  it("does not repeat writes or a forbidden read", async () => {
    const write = vi.fn(async () => new Response(null, { status: 503 }));
    const denied = vi.fn(async () => new Response(null, { status: 403 }));
    expect((await createHttpClient(write)("https://example.test", { method: "POST" })).status).toBe(503);
    expect((await createHttpClient(denied)("https://example.test")).status).toBe(403);
    expect(write).toHaveBeenCalledTimes(1);
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it("bounds each attempt with a timeout signal", async () => {
    const fetch = vi.fn((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const request = createHttpClient(fetch, { timeout: 5, attempts: 2, sleep: async () => {} });
    await expect(request("https://example.test")).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps a cached page and its link after a 304", async () => {
    const url = "https://example.test";
    const link = '<https://example.test/?page=2>; rel="next"';
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response("[1]", { headers: { etag: '"p1"', link } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const request = createHttpClient(fetch, { cache: true });
    await request(url);
    const response = await request(url);
    expect(response.headers.get("link")).toBe(link);
    expect(await response.json()).toEqual([1]);
    expect(fetch.mock.calls[1][1].headers["If-None-Match"]).toBe('"p1"');
  });
});
