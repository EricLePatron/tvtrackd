import { describe, expect, it } from "vitest";
import {
  buildCacheKey,
  getEdgeCachePolicy,
  getFreshness,
  isRequestCacheable,
  isResponseCacheable,
} from "./edge-cache";

const req = (path: string, init?: RequestInit) => new Request(`https://tvtrackd.com${path}`, init);

describe("getEdgeCachePolicy", () => {
  it("fiches et personnes : 6 h", () => {
    expect(getEdgeCachePolicy("/show/tv/1399")?.maxAge).toBe(6 * 3600);
    expect(getEdgeCachePolicy("/show/movie/603/")?.maxAge).toBe(6 * 3600);
    expect(getEdgeCachePolicy("/person/287")?.maxAge).toBe(6 * 3600);
  });
  it("calendrier : 30 min ; accueil et pages listées : 1 h", () => {
    expect(getEdgeCachePolicy("/calendar")?.maxAge).toBe(1800);
    expect(getEdgeCachePolicy("/")?.maxAge).toBe(3600);
    expect(getEdgeCachePolicy("/alternative-tv-time")?.maxAge).toBe(3600);
    expect(getEdgeCachePolicy("/legal/cgu")?.maxAge).toBe(3600);
  });
  it("jamais pour auth, routes authentifiées, recherche, sitemap, formes invalides", () => {
    for (const p of [
      "/auth",
      "/library",
      "/profile",
      "/import",
      "/import-run/abc",
      "/admin",
      "/search",
      "/sitemap.xml",
      "/show/tv/abc",
      "/show/anime/1",
      "/_serverFn/x",
      "/api/x",
    ]) {
      expect(getEdgeCachePolicy(p), p).toBeNull();
    }
  });
});

describe("isRequestCacheable", () => {
  it("GET anonyme sur chemin éligible", () => {
    expect(isRequestCacheable(req("/show/tv/1"))).toBe(true);
  });
  it("refuse non-GET, cookie, Authorization, Range, chemin non éligible", () => {
    expect(isRequestCacheable(req("/show/tv/1", { method: "POST" }))).toBe(false);
    expect(isRequestCacheable(req("/show/tv/1", { headers: { cookie: "a=b" } }))).toBe(false);
    expect(isRequestCacheable(req("/show/tv/1", { headers: { authorization: "Bearer x" } }))).toBe(
      false,
    );
    expect(isRequestCacheable(req("/show/tv/1", { headers: { range: "bytes=0-1" } }))).toBe(false);
    expect(isRequestCacheable(req("/auth"))).toBe(false);
  });
});

describe("isResponseCacheable", () => {
  const html = { "content-type": "text/html; charset=utf-8" };
  it("accepte un 200 HTML", () => {
    expect(isResponseCacheable(new Response("x", { status: 200, headers: html }))).toBe(true);
  });
  it("refuse 404/500, non-HTML, Set-Cookie, no-store/private", () => {
    expect(isResponseCacheable(new Response("x", { status: 404, headers: html }))).toBe(false);
    expect(isResponseCacheable(new Response("x", { status: 500, headers: html }))).toBe(false);
    expect(
      isResponseCacheable(
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
      ),
    ).toBe(false);
    expect(
      isResponseCacheable(
        new Response("x", { status: 200, headers: { ...html, "set-cookie": "a=b" } }),
      ),
    ).toBe(false);
    expect(
      isResponseCacheable(
        new Response("x", { status: 200, headers: { ...html, "cache-control": "no-store" } }),
      ),
    ).toBe(false);
    expect(
      isResponseCacheable(
        new Response("x", { status: 200, headers: { ...html, "cache-control": "private" } }),
      ),
    ).toBe(false);
  });
});

describe("buildCacheKey", () => {
  it("ignore tracking, fragment, slash final ; trie la query ; isole par version", () => {
    const a = buildCacheKey("https://tvtrackd.com/show/tv/1/?utm_source=x&fbclid=1#top", "v1");
    const b = buildCacheKey("https://tvtrackd.com/show/tv/1", "v1");
    expect(a).toBe(b);
    expect(buildCacheKey("https://tvtrackd.com/show/tv/1", "v2")).not.toBe(b);
    expect(buildCacheKey("https://tvtrackd.com/?b=2&a=1", "v")).toBe(
      buildCacheKey("https://tvtrackd.com/?a=1&b=2", "v"),
    );
  });
});

describe("getFreshness", () => {
  const policy = { maxAge: 100, staleWhileRevalidate: 200 };
  it("fresh / stale / expired", () => {
    expect(getFreshness(0, policy, 50_000)).toBe("fresh");
    expect(getFreshness(0, policy, 150_000)).toBe("stale");
    expect(getFreshness(0, policy, 300_000)).toBe("expired");
  });
});
