import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));

import { fetchSitemapShows, isEligibleForSitemap } from "./sitemap-shows";

const row = (over: Record<string, unknown> = {}) => ({
  tmdb_id: 1,
  media_type: "tv",
  cached_at: "2026-12-01T00:00:00Z",
  has_overview: false,
  has_providers: false,
  has_seasons: false,
  ...over,
});

describe("isEligibleForSitemap", () => {
  it("série avec synopsis est éligible même sans providers ni saisons", () => {
    expect(isEligibleForSitemap(row({ has_overview: true }))).toBe(true);
  });
  it("série avec providers est éligible même sans synopsis ni saisons", () => {
    expect(isEligibleForSitemap(row({ has_providers: true }))).toBe(true);
  });
  it("série sans synopsis ni providers mais avec saison en cache est éligible", () => {
    expect(isEligibleForSitemap(row({ has_seasons: true }))).toBe(true);
  });
  it("série sans rien est exclue (thin content)", () => {
    expect(isEligibleForSitemap(row())).toBe(false);
  });
  it("film sans synopsis ni providers est exclu — les saisons ne s'appliquent pas aux films", () => {
    expect(isEligibleForSitemap(row({ media_type: "movie", has_seasons: true }))).toBe(false);
  });
  it("film avec synopsis est éligible", () => {
    expect(isEligibleForSitemap(row({ media_type: "movie", has_overview: true }))).toBe(true);
  });
});

describe("fetchSitemapShows", () => {
  beforeEach(() => rpc.mockReset());

  it("aucune série suivie par assez d'utilisateurs : sitemap sans fiche", async () => {
    rpc.mockResolvedValue({ data: [], error: null });
    await expect(fetchSitemapShows()).resolves.toEqual([]);
    expect(rpc).toHaveBeenCalledWith("sitemap_followed_shows");
  });

  it("data null traité comme vide", async () => {
    rpc.mockResolvedValue({ data: null, error: null });
    await expect(fetchSitemapShows()).resolves.toEqual([]);
  });

  it("mappe les champs et écarte le thin content", async () => {
    rpc.mockResolvedValue({
      data: [
        row({ tmdb_id: 10, has_overview: true }),
        row({ tmdb_id: 11 }),
        row({ tmdb_id: 12, media_type: "movie", has_providers: true }),
      ],
      error: null,
    });
    await expect(fetchSitemapShows()).resolves.toEqual([
      { tmdb_id: 10, media_type: "tv", cached_at: "2026-12-01T00:00:00Z" },
      { tmdb_id: 12, media_type: "movie", cached_at: "2026-12-01T00:00:00Z" },
    ]);
  });

  it("propage l'erreur RPC (la route sitemap la rattrape et sert les pages statiques)", async () => {
    rpc.mockResolvedValue({ data: null, error: new Error("function does not exist") });
    await expect(fetchSitemapShows()).rejects.toThrow("function does not exist");
  });
});
