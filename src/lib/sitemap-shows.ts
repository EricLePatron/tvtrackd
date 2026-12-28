import { supabase } from "@/integrations/supabase/client";

// Pas un plafond dur (un sitemap XML classique supporte jusqu'à 50 000 URLs)
// — juste un garde-fou de log pour être prévenu bien avant d'approcher cette
// limite, plutôt que de la découvrir le jour où Google refuse le fichier.
// Cf. étude SEO §P0-2 : au stade actuel du produit le volume réel est
// vraisemblablement de quelques milliers de lignes, très en dessous.
export const SITEMAP_ELIGIBLE_WARN_THRESHOLD = 40_000;

export type SitemapShow = {
  tmdb_id: number;
  media_type: string;
  cached_at: string;
};

type SitemapRpcRow = {
  tmdb_id: number;
  media_type: string;
  cached_at: string;
  has_overview: boolean;
  has_providers: boolean;
  has_seasons: boolean;
};

/**
 * T6 (thin content, cf. étude SEO §2) : une fiche n'est éligible au sitemap
 * que si elle porte au moins une des preuves de contenu réel — un synopsis,
 * une disponibilité streaming connue, ou (pour une série) au moins une
 * saison déjà en cache. Un simple squelette TMDb (titre + poster, rien
 * d'autre) ne mérite pas d'être soumis au crawl.
 */
export function isEligibleForSitemap(
  show: Pick<SitemapRpcRow, "has_overview" | "has_providers" | "has_seasons" | "media_type">,
): boolean {
  if (show.has_overview || show.has_providers) return true;
  return show.media_type === "tv" && show.has_seasons;
}

/**
 * Fiches listées au sitemap : uniquement celles suivies par un nombre
 * minimal d'utilisateurs distincts (seuil dans la fonction SQL
 * `sitemap_followed_shows`, SECURITY DEFINER — `user_shows` est sous RLS).
 * Ce qui n'est suivi par personne n'est plus exposé aux crawlers : cela
 * coupe la boucle « un bot visite une fiche -> elle entre au sitemap ».
 */
export async function fetchSitemapShows(): Promise<SitemapShow[]> {
  const { data, error } = await supabase.rpc("sitemap_followed_shows");
  if (error) throw error;

  const eligible = ((data ?? []) as SitemapRpcRow[]).filter(isEligibleForSitemap);

  if (eligible.length > SITEMAP_ELIGIBLE_WARN_THRESHOLD) {
    console.warn(
      `[sitemap] ${eligible.length} fiches éligibles dépassent le seuil de vigilance ` +
        `(${SITEMAP_ELIGIBLE_WARN_THRESHOLD}) — envisager un sitemap-index paginé avant ` +
        "d'approcher la limite de 50 000 URLs par fichier sitemap.",
    );
  }

  return eligible.map((s) => ({
    tmdb_id: s.tmdb_id,
    media_type: s.media_type,
    cached_at: s.cached_at,
  }));
}
