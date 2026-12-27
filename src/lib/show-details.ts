import { supabase } from "@/integrations/supabase/client";
import type { NetworkRef, WatchProviders } from "@/lib/watch-providers";

/**
 * Types + fetch function shared between the show/movie detail route's
 * client-side `useQuery` and its SSR `loader` (cf. P0-1 SEO chantier —
 * un `loader` de route rejoue exactement le même appel `get-show-details`
 * plus tôt dans le cycle de vie de la route, sans dupliquer la logique de
 * cache TMDb qui reste entièrement côté edge function).
 */
export type ShowRow = {
  id: number;
  tmdb_id: number;
  media_type: string;
  title: string;
  overview: string | null;
  poster_path: string | null;
  backdrop_path: string | null;
  first_air_date: string | null;
  status: string | null;
  genres: string[] | null;
  vote_average: number | null;
  tagline: string | null;
  watch_providers: WatchProviders | null;
  networks: NetworkRef[] | null;
};

export type SeasonRow = {
  id: number;
  show_id: number;
  season_number: number;
  episode_count: number | null;
};

export type EpisodeRow = {
  id: number;
  show_id: number;
  season_number: number;
  episode_number: number;
  title: string | null;
  air_date: string | null;
  overview: string | null;
  still_path?: string | null;
};

export type ShowDetails = {
  show: ShowRow;
  seasons: SeasonRow[];
  episodes: EpisodeRow[];
};

export function showDetailsQueryKey(mediaType: string, tmdbId: string | number) {
  return ["show-details", mediaType, tmdbId] as const;
}

/** TTL du cache `shows` (identique à `CACHE_MS` de l'edge function `get-show-details`). */
export const SHOW_CACHE_TTL_MS = 48 * 60 * 60 * 1000;
/** TTL des `watch_providers` (identique à `PROVIDERS_TTL_MS` de l'edge function). */
export const PROVIDERS_CACHE_TTL_MS = 8 * 60 * 60 * 1000;
/** Taille de page PostgREST (`db-max-rows` par défaut = 1000). */
export const EPISODES_PAGE_SIZE = 1000;

type CachedShowRow = ShowRow & { cached_at: string; providers_cached_at: string | null };

function isCacheFresh(row: CachedShowRow, now: number = Date.now()): boolean {
  if (!row.cached_at || !row.providers_cached_at) return false;
  return (
    now - new Date(row.cached_at).getTime() < SHOW_CACHE_TTL_MS &&
    now - new Date(row.providers_cached_at).getTime() < PROVIDERS_CACHE_TTL_MS
  );
}

async function invokeShowDetails(tmdbId: number, mediaType: string): Promise<ShowDetails> {
  const { data, error } = await supabase.functions.invoke("get-show-details", {
    body: { tmdb_id: tmdbId, media_type: mediaType },
  });
  if (error) throw error;
  return data as ShowDetails;
}

async function readCachedShow(tmdbId: number, mediaType: string): Promise<CachedShowRow | null> {
  const { data, error } = await supabase
    .from("shows")
    .select("*")
    .eq("tmdb_id", tmdbId)
    .eq("media_type", mediaType)
    .maybeSingle();
  if (error) throw error;
  return (data as unknown as CachedShowRow | null) ?? null;
}

/**
 * Lecture directe du cache en base (PostgREST, policies `*_public_read`) :
 * ne compte pas dans le quota d'invocations d'edge functions. Même forme et
 * même tri que la réponse de `get-show-details`.
 */
async function readCachedDetails(show: CachedShowRow): Promise<ShowDetails> {
  const { data: seasons, error: sErr } = await supabase
    .from("seasons")
    .select("*")
    .eq("show_id", show.id)
    .order("season_number");
  if (sErr) throw sErr;

  const episodes: EpisodeRow[] = [];
  for (let from = 0; ; from += EPISODES_PAGE_SIZE) {
    const { data, error } = await supabase
      .from("episodes")
      .select("*")
      .eq("show_id", show.id)
      .order("season_number")
      .order("episode_number")
      .range(from, from + EPISODES_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as unknown as EpisodeRow[];
    episodes.push(...page);
    if (page.length < EPISODES_PAGE_SIZE) break;
  }

  return { show, seasons: (seasons ?? []) as SeasonRow[], episodes };
}

/**
 * Détails d'un titre : lit d'abord le cache en base (0 invocation d'edge
 * function) ; n'appelle `get-show-details` que si le titre est absent, périmé
 * (fiche > 48 h ou providers > 8 h) ou si la lecture directe échoue.
 */
export async function fetchShowDetails(tmdbId: number, mediaType: string): Promise<ShowDetails> {
  try {
    const cached = await readCachedShow(tmdbId, mediaType);
    if (cached && isCacheFresh(cached)) return await readCachedDetails(cached);
  } catch (err) {
    console.error("[fetchShowDetails] lecture du cache impossible, repli edge function", err);
  }
  return invokeShowDetails(tmdbId, mediaType);
}

/**
 * Ligne `shows` seule (id interne) — suffisant pour suivre un titre sans
 * charger saisons/épisodes. Même logique de cache que `fetchShowDetails`.
 */
export async function fetchShowRow(tmdbId: number, mediaType: string): Promise<ShowRow> {
  try {
    const cached = await readCachedShow(tmdbId, mediaType);
    if (cached && isCacheFresh(cached)) return cached;
  } catch (err) {
    console.error("[fetchShowRow] lecture du cache impossible, repli edge function", err);
  }
  return (await invokeShowDetails(tmdbId, mediaType)).show;
}

export type ShowSsrResult = {
  /** `null` si le titre n'est pas (ou plus lisible) en cache : le client le chargera. */
  details: ShowDetails | null;
  /** `false` si les données lues sont périmées (TTL dépassé) : le client doit les rafraîchir. */
  fresh: boolean;
};

/**
 * Lecture SSR : JAMAIS d'appel à l'edge function (donc jamais d'appel TMDb ni
 * d'écriture en base déclenchés par un crawler). Un titre déjà en cache est
 * servi tel quel, même périmé (meilleur pour le SEO qu'une page vide, le
 * client rafraîchit) ; un titre inconnu donne `details: null` et c'est le
 * navigateur (JS exécuté) qui déclenchera le chargement. Rompt la boucle
 * « bot -> fiche inconnue -> mise en cache + entrée au sitemap -> nouveaux
 * liens -> bot ».
 */
export async function readShowForSsr(tmdbId: number, mediaType: string): Promise<ShowSsrResult> {
  try {
    const cached = await readCachedShow(tmdbId, mediaType);
    if (!cached) return { details: null, fresh: false };
    return { details: await readCachedDetails(cached), fresh: isCacheFresh(cached) };
  } catch (err) {
    console.error("[readShowForSsr] lecture du cache impossible", err);
    return { details: null, fresh: false };
  }
}
