/**
 * Logique pure d'éligibilité / de politique du cache Worker (Cache API) pour
 * les pages publiques SSR. Aucune dépendance Workers ici : testable avec
 * vitest. L'orchestration (lecture/écriture de `caches.default`) vit dans
 * `src/server.ts`.
 *
 * Pourquoi : chaque rendu SSR d'une fiche déclenche des invocations d'edge
 * functions Supabase (quota 500 k/mois). Le HTML SSR des pages publiques ne
 * dépend pas de l'utilisateur (la session Supabase vit dans localStorage,
 * jamais dans un cookie ; les données perso se chargent côté client), il peut
 * donc être partagé entre visiteurs.
 */

export type EdgeCachePolicy = {
  /** Durée pendant laquelle l'entrée est servie sans revalidation (s). */
  maxAge: number;
  /** Fenêtre supplémentaire où l'entrée périmée est servie pendant qu'on la rafraîchit (s). */
  staleWhileRevalidate: number;
};

const HOUR = 3600;

/** Retourne la politique de cache d'un chemin, ou null s'il ne doit jamais être mis en cache. */
export function getEdgeCachePolicy(pathname: string): EdgeCachePolicy | null {
  if (/^\/show\/(tv|movie)\/\d+\/?$/.test(pathname)) {
    return { maxAge: 6 * HOUR, staleWhileRevalidate: 24 * HOUR };
  }
  if (/^\/person\/\d+\/?$/.test(pathname)) {
    return { maxAge: 6 * HOUR, staleWhileRevalidate: 24 * HOUR };
  }
  if (pathname === "/calendar") {
    return { maxAge: 30 * 60, staleWhileRevalidate: 2 * HOUR };
  }
  if (pathname === "/" || pathname === "/alternative-tv-time" || pathname.startsWith("/legal/")) {
    return { maxAge: HOUR, staleWhileRevalidate: 6 * HOUR };
  }
  // /auth, /library, /profile, /import*, /admin, /search, /api, sitemap… : jamais.
  return null;
}

/** Paramètres de tracking sans effet sur le rendu : retirés de la clé de cache. */
const IGNORED_PARAMS = /^(utm_[a-z_]+|fbclid|gclid|msclkid|igshid|ref|ref_src)$/i;

export function hasAuthMaterial(headers: Headers): boolean {
  return headers.has("cookie") || headers.has("authorization");
}

export function isRequestCacheable(request: Request): boolean {
  if (request.method !== "GET") return false;
  if (hasAuthMaterial(request.headers)) return false;
  // Requêtes conditionnelles / Range : laissées au rendu normal.
  if (request.headers.has("range")) return false;
  const url = new URL(request.url);
  return getEdgeCachePolicy(url.pathname) !== null;
}

/** Seules les réponses 200 HTML sans Set-Cookie ni `no-store` explicite sont stockables. */
export function isResponseCacheable(response: Response): boolean {
  if (response.status !== 200) return false;
  if (response.headers.has("set-cookie")) return false;
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/html")) return false;
  const cc = (response.headers.get("cache-control") ?? "").toLowerCase();
  if (cc.includes("no-store") || cc.includes("private")) return false;
  return true;
}

/**
 * Clé de cache normalisée : sans fragment ni paramètres de tracking, query
 * triée. `version` (identifiant de déploiement du Worker) isole les
 * générations : un nouveau déploiement ne ressert pas du HTML pointant vers
 * d'anciens chunks JS.
 */
export function buildCacheKey(requestUrl: string, version: string): string {
  const url = new URL(requestUrl);
  const kept = [...url.searchParams.entries()]
    .filter(([k]) => !IGNORED_PARAMS.test(k))
    .sort(([a], [b]) => a.localeCompare(b));
  const search = new URLSearchParams(kept).toString();
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  return `${url.origin}/__edge-cache/${encodeURIComponent(version)}${path}${search ? `?${search}` : ""}`;
}

export type CacheFreshness = "fresh" | "stale" | "expired";

export function getFreshness(
  storedAtMs: number,
  policy: EdgeCachePolicy,
  nowMs: number = Date.now(),
): CacheFreshness {
  const age = (nowMs - storedAtMs) / 1000;
  if (age < 0 || age < policy.maxAge) return "fresh";
  if (age < policy.maxAge + policy.staleWhileRevalidate) return "stale";
  return "expired";
}

/** En-tête Cache-Control stocké (rétention physique = maxAge + SWR). */
export function storedCacheControl(policy: EdgeCachePolicy): string {
  return `public, max-age=${policy.maxAge + policy.staleWhileRevalidate}`;
}

/** En-tête Cache-Control renvoyé au navigateur : toujours revalidé, jamais figé côté client. */
export const BROWSER_CACHE_CONTROL = "public, max-age=0, must-revalidate";
