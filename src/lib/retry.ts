/**
 * Retry léger avec petit backoff linéaire, pour les fetch critiques appelés
 * depuis un `loader` de route TanStack Router. Un `loader` ne bénéficie PAS
 * du retry par défaut de react-query (3 tentatives) qu'avait le `useQuery`
 * équivalent avant le passage en SSR (cf. QA P0-1, majeur #3) — sans ce
 * filet, une erreur TMDb transitoire qui était auparavant absorbée
 * silencieusement devient un écran d'erreur immédiat. Volontairement
 * minimal : pas de jitter, pas de backoff exponentiel, pas de configuration
 * par erreur — juste de quoi retrouver la résilience perdue.
 */
/**
 * Une erreur 4xx (dont 402 quota et 429 rate limit) ne se règle pas en
 * réessayant : rejouer ne ferait que consommer des invocations d'edge
 * functions pour rien. Lit le statut sur `err.context.status` (FunctionsHttpError
 * de supabase-js) ou `err.status`.
 */
export function isRetryableError(err: unknown): boolean {
  const e = err as { status?: unknown; context?: { status?: unknown } } | null;
  const status = typeof e?.context?.status === "number" ? e.context.status : e?.status;
  if (typeof status === "number" && status >= 400 && status < 500) return false;
  return true;
}

export async function retry<T>(
  fn: () => Promise<T>,
  attempts = 2,
  baseDelayMs = 300,
  shouldRetry: (err: unknown) => boolean = () => true,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt === attempts || !shouldRetry(err)) break;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
    }
  }
  throw lastError;
}
