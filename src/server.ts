import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import {
  BROWSER_CACHE_CONTROL,
  buildCacheKey,
  getEdgeCachePolicy,
  getFreshness,
  isRequestCacheable,
  isResponseCacheable,
  storedCacheControl,
} from "./lib/edge-cache";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

type WorkerCtx = { waitUntil?: (p: Promise<unknown>) => void } | undefined;

const STORED_AT_HEADER = "x-edge-cache-stored-at";

async function renderSsr(request: Request, env: unknown, ctx: unknown): Promise<Response> {
  try {
    const handler = await getServerEntry();
    const response = await handler.fetch(request, env, ctx);
    return await normalizeCatastrophicSsrResponse(response);
  } catch (error) {
    console.error(error);
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
}

// Identifiant du déploiement (binding `version_metadata`, cf. wrangler.jsonc) :
// change à chaque `wrangler deploy`, ce qui invalide d'office tout le HTML en
// cache (sinon il pourrait référencer des chunks JS d'un build précédent).
function getCacheVersion(env: unknown): string {
  const id = (env as { CF_VERSION_METADATA?: { id?: string } } | undefined)?.CF_VERSION_METADATA
    ?.id;
  return id || "dev";
}

function withHeaders(response: Response, extra: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  headers.delete(STORED_AT_HEADER);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Cache Worker (Cache API) des pages publiques SSR pour visiteurs anonymes :
 * évite de refaire le SSR (et ses invocations d'edge functions Supabase) pour
 * chaque hit de bot. Voir `src/lib/edge-cache.ts` pour la politique.
 */
async function handleWithEdgeCache(
  request: Request,
  env: unknown,
  ctx: unknown,
): Promise<Response> {
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (!cache || !isRequestCacheable(request)) return renderSsr(request, env, ctx);

  const url = new URL(request.url);
  const policy = getEdgeCachePolicy(url.pathname);
  if (!policy) return renderSsr(request, env, ctx);

  const cacheKey = new Request(buildCacheKey(request.url, getCacheVersion(env)), { method: "GET" });
  const waitUntil = (ctx as WorkerCtx)?.waitUntil?.bind(ctx);

  const refresh = async (): Promise<Response> => {
    const fresh = await renderSsr(request, env, ctx);
    if (isResponseCacheable(fresh)) {
      const toStore = withHeaders(fresh.clone(), {
        "cache-control": storedCacheControl(policy),
        [STORED_AT_HEADER]: String(Date.now()),
      });
      // `withHeaders` retire l'en-tête interne : on le remet pour le stockage.
      toStore.headers.set(STORED_AT_HEADER, String(Date.now()));
      const put = cache
        .put(cacheKey, toStore)
        .catch((e) => console.error("[edge-cache] put failed", e));
      if (waitUntil) waitUntil(put);
    }
    return fresh;
  };

  try {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const storedAt = Number(hit.headers.get(STORED_AT_HEADER));
      const freshness =
        Number.isFinite(storedAt) && storedAt > 0 ? getFreshness(storedAt, policy) : "expired";
      if (freshness === "fresh") {
        return withHeaders(hit, { "cache-control": BROWSER_CACHE_CONTROL, "x-edge-cache": "HIT" });
      }
      if (freshness === "stale") {
        if (waitUntil)
          waitUntil(refresh().catch((e) => console.error("[edge-cache] refresh failed", e)));
        return withHeaders(hit, {
          "cache-control": BROWSER_CACHE_CONTROL,
          "x-edge-cache": "STALE",
        });
      }
    }
  } catch (e) {
    console.error("[edge-cache] match failed", e);
  }

  const response = await refresh();
  return withHeaders(response, { "x-edge-cache": "MISS" });
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    return handleWithEdgeCache(request, env, ctx);
  },
};
