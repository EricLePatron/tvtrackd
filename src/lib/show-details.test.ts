import { beforeEach, describe, expect, it, vi } from "vitest";

type Result = { data: unknown; error: unknown };

const state = vi.hoisted(() => ({
  show: { data: null, error: null } as Result,
  seasons: { data: [], error: null } as Result,
  episodePages: [] as Result[],
  invoke: vi.fn(),
  rangeCalls: [] as Array<[number, number]>,
}));

vi.mock("@/integrations/supabase/client", () => {
  const builder = (table: string) => {
    const b: Record<string, unknown> = {};
    b.select = () => b;
    b.eq = () => b;
    b.order = () => (table === "seasons" ? Promise.resolve(state.seasons) : b);
    b.maybeSingle = () => Promise.resolve(state.show);
    b.range = (from: number, to: number) => {
      state.rangeCalls.push([from, to]);
      return Promise.resolve(state.episodePages.shift() ?? { data: [], error: null });
    };
    return b;
  };
  return {
    supabase: {
      from: (t: string) => builder(t),
      functions: { invoke: state.invoke },
    },
  };
});

import { EPISODES_PAGE_SIZE, fetchShowDetails, fetchShowRow, readShowForSsr } from "./show-details";

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600 * 1000).toISOString();
const showRow = (over: Record<string, unknown> = {}) => ({
  id: 7,
  tmdb_id: 1,
  media_type: "tv",
  title: "T",
  cached_at: hoursAgo(1),
  providers_cached_at: hoursAgo(1),
  ...over,
});
const eps = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: i, episode_number: i, season_number: 1 }));

beforeEach(() => {
  state.show = { data: null, error: null };
  state.seasons = { data: [{ id: 1, season_number: 1 }], error: null };
  state.episodePages = [{ data: eps(3), error: null }];
  state.rangeCalls = [];
  state.invoke.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("fetchShowDetails", () => {
  it("cache frais : 0 invocation d'edge function", async () => {
    state.show = { data: showRow(), error: null };
    const res = await fetchShowDetails(1, "tv");
    expect(state.invoke).not.toHaveBeenCalled();
    expect(res.show.id).toBe(7);
    expect(res.seasons).toHaveLength(1);
    expect(res.episodes).toHaveLength(3);
  });

  it("absent : invoque l'edge function", async () => {
    const payload = { show: showRow(), seasons: [], episodes: [] };
    state.invoke.mockResolvedValue({ data: payload, error: null });
    await expect(fetchShowDetails(1, "tv")).resolves.toBe(payload);
    expect(state.invoke).toHaveBeenCalledTimes(1);
  });

  it("fiche > 48 h ou providers > 8 h : invoque l'edge function", async () => {
    state.invoke.mockResolvedValue({
      data: { show: showRow(), seasons: [], episodes: [] },
      error: null,
    });
    state.show = { data: showRow({ cached_at: hoursAgo(49) }), error: null };
    await fetchShowDetails(1, "tv");
    state.show = { data: showRow({ providers_cached_at: hoursAgo(9) }), error: null };
    await fetchShowDetails(1, "tv");
    state.show = { data: showRow({ providers_cached_at: null }), error: null };
    await fetchShowDetails(1, "tv");
    expect(state.invoke).toHaveBeenCalledTimes(3);
  });

  it("erreur PostgREST : repli sur l'edge function", async () => {
    state.show = { data: null, error: new Error("pgrst") };
    state.invoke.mockResolvedValue({
      data: { show: showRow(), seasons: [], episodes: [] },
      error: null,
    });
    await fetchShowDetails(1, "tv");
    expect(state.invoke).toHaveBeenCalledTimes(1);
  });

  it("erreur de lecture des épisodes : repli sur l'edge function", async () => {
    state.show = { data: showRow(), error: null };
    state.episodePages = [{ data: null, error: new Error("boom") }];
    state.invoke.mockResolvedValue({
      data: { show: showRow(), seasons: [], episodes: [] },
      error: null,
    });
    await fetchShowDetails(1, "tv");
    expect(state.invoke).toHaveBeenCalledTimes(1);
  });

  it("pagine les épisodes au-delà de 1000 lignes", async () => {
    state.show = { data: showRow(), error: null };
    state.episodePages = [
      { data: eps(EPISODES_PAGE_SIZE), error: null },
      { data: eps(5), error: null },
    ];
    const res = await fetchShowDetails(1, "tv");
    expect(res.episodes).toHaveLength(EPISODES_PAGE_SIZE + 5);
    expect(state.rangeCalls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
    expect(state.invoke).not.toHaveBeenCalled();
  });

  it("propage l'erreur de l'edge function", async () => {
    state.invoke.mockResolvedValue({ data: null, error: new Error("edge") });
    await expect(fetchShowDetails(1, "tv")).rejects.toThrow("edge");
  });
});

describe("fetchShowRow", () => {
  it("cache frais : 0 invocation ; absent : invoque", async () => {
    state.show = { data: showRow(), error: null };
    await expect(fetchShowRow(1, "tv")).resolves.toMatchObject({ id: 7 });
    expect(state.invoke).not.toHaveBeenCalled();
    state.show = { data: null, error: null };
    state.invoke.mockResolvedValue({ data: { show: showRow({ id: 9 }) }, error: null });
    await expect(fetchShowRow(1, "tv")).resolves.toMatchObject({ id: 9 });
    expect(state.invoke).toHaveBeenCalledTimes(1);
  });
});

describe("readShowForSsr", () => {
  it("n'invoque jamais l'edge function : absent -> details null", async () => {
    await expect(readShowForSsr(1, "tv")).resolves.toEqual({ details: null, fresh: false });
    expect(state.invoke).not.toHaveBeenCalled();
  });
  it("cache périmé : sert les données, fresh=false", async () => {
    state.show = { data: showRow({ cached_at: hoursAgo(100) }), error: null };
    const res = await readShowForSsr(1, "tv");
    expect(res.details?.show.id).toBe(7);
    expect(res.fresh).toBe(false);
    expect(state.invoke).not.toHaveBeenCalled();
  });
  it("cache frais : fresh=true ; erreur de lecture : details null", async () => {
    state.show = { data: showRow(), error: null };
    expect((await readShowForSsr(1, "tv")).fresh).toBe(true);
    state.show = { data: null, error: new Error("x") };
    await expect(readShowForSsr(1, "tv")).resolves.toEqual({ details: null, fresh: false });
    expect(state.invoke).not.toHaveBeenCalled();
  });
});
