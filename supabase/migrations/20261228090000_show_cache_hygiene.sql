-- Hygiène du cache TMDb (shows / seasons / episodes) : empêche la base de
-- regrossir après le nettoyage manuel (362 592 séries / 3,66 M épisodes
-- accumulés par des crawlers). À appliquer À LA MAIN dans le SQL Editor
-- Supabase, bloc par bloc (chaque bloc est idempotent et rapide), dans
-- l'ordre A, B, C, D — voir docs/INFRA.md (« Hygiène du cache TMDb »).
-- Aucune table nouvelle, aucune policy modifiée : RLS inchangé.

-- ============================================================================
-- BLOC A — index sur les clés étrangères (indispensables aux cascades et à la
-- purge : les uniques existants commencent par user_id, inutilisables ici).
-- ============================================================================
CREATE INDEX IF NOT EXISTS watch_status_episode_id_idx ON public.watch_status (episode_id);
CREATE INDEX IF NOT EXISTS user_shows_show_id_idx ON public.user_shows (show_id);

-- ============================================================================
-- BLOC B — liste des fiches pour le sitemap public.
-- SECURITY DEFINER : user_shows est sous RLS (user_id = auth.uid()), la route
-- /sitemap.xml tourne avec la clé publishable. La fonction ne renvoie QUE des
-- métadonnées de titres TMDb (jamais d'user_id, de statut ni de compte).
-- Seuil de confidentialité : un titre n'apparaît que s'il est suivi par au
-- moins v_min_followers utilisateurs DISTINCTS (constante ci-dessous, à
-- augmenter si besoin) — évite de publier la liste d'un utilisateur seul.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.sitemap_followed_shows()
RETURNS TABLE (
  tmdb_id integer,
  media_type text,
  cached_at timestamptz,
  has_overview boolean,
  has_providers boolean,
  has_seasons boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_min_followers CONSTANT integer := 3;
BEGIN
  RETURN QUERY
  SELECT s.tmdb_id,
         s.media_type,
         s.cached_at,
         coalesce(btrim(s.overview), '') <> '',
         coalesce(s.watch_providers, '{}'::jsonb) <> '{}'::jsonb,
         EXISTS (SELECT 1 FROM public.seasons se WHERE se.show_id = s.id)
  FROM public.shows s
  WHERE s.id IN (
    SELECT us.show_id
    FROM public.user_shows us
    GROUP BY us.show_id
    HAVING count(DISTINCT us.user_id) >= v_min_followers
  )
  ORDER BY s.tmdb_id
  LIMIT 50000;
END;
$$;

REVOKE ALL ON FUNCTION public.sitemap_followed_shows() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sitemap_followed_shows() TO anon, authenticated, service_role;

-- ============================================================================
-- BLOC C — purge des séries en cache non référencées par des données
-- utilisateur et non rafraîchies depuis p_min_age (`cached_at` fait office de
-- « dernière consultation » : une fiche vue après 48 h est réécrite).
-- Garde-fou : jamais de série présente dans user_shows, show_ratings, ni dont
-- un épisode est dans watch_status. Suppression par lots bornés, dans l'ordre
-- episodes -> seasons -> shows. Non exposée à l'API (schéma private).
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS private;

CREATE OR REPLACE FUNCTION private.purge_orphan_show_cache(
  p_min_age interval DEFAULT interval '14 days',
  p_batch integer DEFAULT 200,
  p_max_batches integer DEFAULT 10
)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_ids integer[];
  v_total integer := 0;
  i integer;
BEGIN
  FOR i IN 1..p_max_batches LOOP
    SELECT coalesce(array_agg(t.id), '{}') INTO v_ids
    FROM (
      SELECT s.id
      FROM public.shows s
      WHERE s.cached_at < now() - p_min_age
        AND NOT EXISTS (SELECT 1 FROM public.user_shows us WHERE us.show_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM public.show_ratings sr WHERE sr.show_id = s.id)
        AND NOT EXISTS (
          SELECT 1 FROM public.episodes e
          JOIN public.watch_status ws ON ws.episode_id = e.id
          WHERE e.show_id = s.id
        )
      ORDER BY s.cached_at
      LIMIT p_batch
      FOR UPDATE OF s SKIP LOCKED
    ) t;

    EXIT WHEN cardinality(v_ids) = 0;

    DELETE FROM public.episodes WHERE show_id = ANY (v_ids);
    DELETE FROM public.seasons WHERE show_id = ANY (v_ids);
    DELETE FROM public.shows WHERE id = ANY (v_ids);
    v_total := v_total + cardinality(v_ids);
  END LOOP;
  RETURN v_total;
END;
$$;

REVOKE ALL ON FUNCTION private.purge_orphan_show_cache(interval, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.purge_orphan_show_cache(interval, integer, integer)
  TO service_role;

-- ============================================================================
-- BLOC D — planification hebdomadaire (dimanche 03:00 UTC) via pg_cron.
-- Tourne dans Postgres : n'invoque aucune edge function (donc non concerné
-- par le quota d'invocations). Si CREATE EXTENSION échoue faute de droits,
-- activer pg_cron dans Dashboard > Database > Extensions puis rejouer ce bloc.
-- ============================================================================
CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;

SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'purge-orphan-show-cache';
SELECT cron.schedule(
  'purge-orphan-show-cache',
  '0 3 * * 0',
  $cron$SELECT private.purge_orphan_show_cache()$cron$
);
