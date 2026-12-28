# Infrastructure — référence technique

État de la production. Aucun secret dans ce fichier : les valeurs publiques
(URL Supabase, clé `sb_publishable_…`, `SITE_URL`) sont dans [`.env.example`](../.env.example)
et `wrangler.jsonc`.

## Parcours d'une requête

```
Navigateur
   │  tvtrackd.com
   ▼
OVH (registrar : nom de domaine, renouvellement annuel ; MX email mx1/2/3.mail.ovh.net)
   │  serveurs DNS délégués à Cloudflare
   ▼
Cloudflare
   ├─ DNS (zone tvtrackd.com, DNSSEC)
   ├─ Sécurité (AI Crawl Control, règle WAF « Bloquer scanners », Redirect Rule www → racine)
   └─ Worker `tvtrackd` (TanStack Start SSR, plan gratuit)
          │  clé publishable (navigateur) / clé sb_secret (serveur)
          ▼
      Supabase (projet wrzexhpjsmddsbimvqaw)
          ├─ Postgres + RLS, Auth, Storage
          └─ Edge Functions ──► TMDb API (métadonnées, cache en base 24-48h)

Connexion Google : navigateur ─► Google OAuth ─► https://wrzexhpjsmddsbimvqaw.supabase.co/auth/v1/callback
                   ─► Supabase Auth ─► retour sur le Site URL (https://tvtrackd.com)
```

## Services

| Service                      | Rôle                                                                                                                                                                 | Où se règle quoi                                                                                                     | Coût                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| OVH                          | Registrar de `tvtrackd.com`, emails `@tvtrackd.com` éventuels (MX OVH)                                                                                               | Manager OVH : serveurs DNS (Cloudflare : `melody` / `weston.ns.cloudflare.com`), onglet DS Records                   | Renouvellement annuel du domaine    |
| Cloudflare DNS               | Zone `tvtrackd.com`. CNAME email OVH en « DNS only ». `AAAA www → 100::` proxied                                                                                     | Dashboard → DNS ; DNSSEC activé côté Cloudflare                                                                      | Gratuit                             |
| Cloudflare Worker `tvtrackd` | App SSR. Custom domain `tvtrackd.com`. `tvtrackd.ericlepatron.workers.dev` reste actif pour les tests                                                                | Worker → Domains ; `wrangler.jsonc` (vars publiques) ; secrets via `wrangler secret put`                             | Plan gratuit, 100 000 requêtes/jour |
| Cloudflare Rules / Bots      | Redirect Rule `www` → racine (301, query string conservée). `Meta-ExternalAgent` et `Bytespider` bloqués. Bot Fight Mode volontairement désactivé (aperçus de liens) | Dashboard → Rules ; AI Crawl Control                                                                                 | Gratuit                             |
| Supabase                     | Postgres, Auth, Edge Functions, Storage                                                                                                                              | Dashboard projet `wrzexhpjsmddsbimvqaw` ; `supabase/` dans le repo                                                   | Plan gratuit                        |
| Google Cloud                 | Client OAuth Web pour la connexion Google                                                                                                                            | Console → APIs & Services → Credentials / écran de consentement (scopes de base, app publiée « En production »)      | Gratuit                             |
| TMDb                         | Source des métadonnées                                                                                                                                               | Clé API côté edge functions                                                                                          | Gratuit                             |
| Notion                       | Feedback utilisateur (`api.notion.com`)                                                                                                                              | `NOTION_API_KEY` **pas encore configuré**, volontairement remis à plus tard                                          | Gratuit                             |
| GitHub                       | Code source. L'app lovable.dev n'a plus accès au repo                                                                                                                | Repo                                                                                                                 | Gratuit                             |

## Données et historique

- Le schéma a été appliqué depuis `docs/migration/schema-consolidated.sql`, et non en
  rejouant `supabase/migrations/`.
- Aucune donnée n'a été migrée depuis Lovable Cloud (ancien projet inaccessible).
  `scripts/migrate/*` et `docs/migration/RUNBOOK.md` sont historiques.

## Procédures

### Déployer le front

```bash
bun install
bun run deploy        # bun run build && wrangler deploy
```

`bunx wrangler login` une première fois. Les `VITE_*` sont injectées au build depuis `.env`.

- **Un `.env` est requis pour builder** : `cp .env.example .env` suffit pour déployer (les valeurs
  publiques sont préremplies ; les secrets du Worker vivent dans `wrangler secret`, `vars` dans
  `wrangler.jsonc`). Sans `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` ou `VITE_SITE_URL`,
  `vite build` (donc `bun run deploy`) échoue avec un message explicite ; `bun dev` n'affiche qu'un
  avertissement.
- **Après un `git pull`, lancer `bun install` avant de déployer.**

`bun run preview` exécute le build dans workerd en local (secrets via `.dev.vars`, gitignoré).

### Déployer les edge functions

```bash
bunx supabase functions deploy --project-ref wrzexhpjsmddsbimvqaw          # toutes les fonctions
bunx supabase functions deploy <noms> --project-ref wrzexhpjsmddsbimvqaw   # seulement certaines
```

`verify_jwt` est lu par fonction dans `supabase/config.toml`.

Les fonctions lisent la clé secrète via `SUPABASE_SECRET_KEYS` (injecté par Supabase) ou
`SB_SECRET_KEY` (voir `supabase/functions/_shared/admin.ts`).

Authentification de la CLI : `bunx supabase login` (ouvre le navigateur) crée un access token
personnel `cli_<user>@<machine>_…`, stocké sur le Mac. C'est le seul jeton actif utilisé pour
déployer ; il a un accès complet au compte (badge LEGACY) et n'expire pas — à remplacer à terme
par un jeton limité au projet (Account → Access Tokens → Generate new token, scope projet). Les
anciens jetons exposés dans des captures (`sbp_fc5f7c08…`) ont été supprimés. Si la CLI répond
par une erreur d'authentification, relancer `bunx supabase login`.

### Poser ou faire tourner un secret

- **Worker** : `bunx wrangler secret put SUPABASE_SERVICE_ROLE_KEY` (valeur `sb_secret_…`),
  idem `NOTION_API_KEY` le moment venu. Un secret n'a pas besoin de redéploiement du code.
- **Supabase** : créer la nouvelle clé `sb_secret_…` dans Project Settings → API Keys, la poser
  dans le Worker, redéployer les fonctions si elles utilisent `SB_SECRET_KEY`
  (`bunx supabase secrets set SB_SECRET_KEY=… --project-ref wrzexhpjsmddsbimvqaw`), vérifier, puis
  révoquer l'ancienne.
- Les clés legacy JWT (anon / service_role) sont désactivées et le legacy JWT secret est révoqué,
  après rotation vers une clé de signature ECC P-256 (cause : fuite de l'ancienne clé service_role
  dans une capture d'écran). Les edge functions n'ont plus de repli legacy.
- Ne jamais committer de secret ; `.env` et `.dev.vars` sont gitignorés.

### Changer de domaine ou ajouter une URL

1. `VITE_SITE_URL` (`.env`, injectée au build) et `SITE_URL` (`wrangler.jsonc` → `vars`).
2. Supabase → Auth → URL Configuration : Site URL (actuellement `https://tvtrackd.com`) et Redirect
   URLs (actuellement `https://tvtrackd.com/**`, `https://tvtrackd.ericlepatron.workers.dev/**`,
   `http://localhost:5173/**`).
3. Google Cloud → client OAuth → Authorized JavaScript origins (actuellement `localhost:5173`,
   l'URL workers.dev, `https://tvtrackd.com`). La Redirect URI reste
   `https://wrzexhpjsmddsbimvqaw.supabase.co/auth/v1/callback`.
4. Cloudflare : ajouter le Custom domain au Worker (Worker → Domains), vérifier la Redirect Rule `www`.
5. `bun run deploy`.

### Bloquer un crawler

Cloudflare → AI Crawl Control : passer le crawler en « Block ». Déjà bloqués : `Meta-ExternalAgent`
(150 000 requêtes/jour, a déclenché l'alerte de quota) et `Bytespider`. Ne pas activer Bot Fight Mode
(casse les aperçus de liens).

Scanners de vulnérabilités (requêtes vers `/.env`, `/.git`, `/wp-login.php`…) : règle WAF gratuite
« Bloquer scanners » (domaine `tvtrackd.com` → Security → WAF / Security rules → Custom rules,
action **Block**) :

```
(starts_with(http.request.uri.path, "/.") and not starts_with(http.request.uri.path, "/.well-known/")) or (http.request.uri.path contains ".php") or starts_with(http.request.uri.path, "/wp-")
```

Aucune route de l'app ne correspond (pas de chemin commençant par `/.`, pas de PHP, pas de
WordPress) : sans effet sur le SEO ni sur le trafic réel. Les requêtes bloquées ne consomment pas
le quota du Worker. Ne pas créer cette règle au niveau du compte (WAF « Account-level », payant).

### Cache Worker des pages publiques (quota edge functions Supabase)

Le plan gratuit Supabase plafonne à 500 000 invocations d'edge functions/mois (au-delà, tout le
projet est restreint, Auth comprise). Le SSR d'une fiche appelle 3 edge functions (`get-show-details`,
`show-credits`, `similar-media`) : les bots qui crawlent le sitemap consommaient l'essentiel du quota.

`src/server.ts` met donc en cache (Cache API Workers, `caches.default`) le HTML SSR des pages
publiques pour les visiteurs anonymes. Politique dans `src/lib/edge-cache.ts` (testée) :

| Chemin | Fraîcheur | Puis stale-while-revalidate |
| --- | --- | --- |
| `/show/{tv,movie}/:id`, `/person/:id` | 6 h | 24 h |
| `/calendar` | 30 min | 2 h |
| `/`, `/alternative-tv-time`, `/legal/*` | 1 h | 6 h |

- Jamais mis en cache : requêtes non-GET, avec `Cookie` ou `Authorization`, `/auth`, `/library`,
  `/profile`, `/import*`, `/admin`, `/search`, sitemap, et toute réponse autre que 200 HTML (ou avec
  `Set-Cookie` / `no-store` / `private`).
- Pourquoi c'est sûr : la session Supabase est dans `localStorage` (jamais dans un cookie) et le HTML
  SSR ne dépend pas de l'utilisateur ; les données personnelles se chargent côté client.
- Clé de cache = URL normalisée (sans paramètres `utm_*`, `fbclid`, `gclid`…) préfixée par l'id de
  version du Worker (binding `version_metadata` → `CF_VERSION_METADATA`) : **chaque
  `bun run deploy` invalide tout le cache** (nécessaire pour ne pas servir du HTML pointant vers
  d'anciens chunks JS). C'est aussi la façon de purger : redéployer, ou « Purge Everything » dans
  Cloudflare. Pour une URL précise : Caching → Configuration → Purge → Custom purge.
- Debug : en-tête de réponse `x-edge-cache: HIT | STALE | MISS`. Le cache est sans effet sur
  `*.workers.dev` (Cache API non supportée hors domaine personnalisé) : tester sur `tvtrackd.com`.
- Limite : un visiteur qui envoie un cookie (ex. cookie tiers posé sur le domaine) contourne le
  cache ; c'est volontaire (sécurité d'abord), les bots n'en envoient pas.

### Recommandations Cloudflare / Supabase (réglages dashboard, non versionnés)

- **AI Crawl Control** : sur la période relevée, 213 k requêtes de crawlers IA (+112 %), dont 196 k
  bloquées (160,9 k en 403, surtout `Meta-ExternalAgent`, déjà bloqué). Chemin le plus visé :
  `/auth` (151 k), via les liens `/auth?redirect=<chemin>` (une URL unique par page) — d'où
  `Disallow: /auth` dans `robots.txt` et `noindex, nofollow` sur la route. À bloquer en plus si ce
  n'est pas déjà fait : GPTBot, ClaudeBot, Amazonbot, PetalBot, SemrushBot, AhrefsBot.
- **Applebot** (17,3 k requêtes autorisées, +28 %) : le principal crawler encore autorisé. Le laisser
  autorisé garde la visibilité Siri/Spotlight/Safari ; le bloquer supprime ce trafic. **Décision à
  prendre** (le cache Worker rend son coût en invocations négligeable pour les fiches).
- **Rate limiting** : une règle gratuite sur `/show/*` (ex. 60 req/min/IP, action Block ou Managed
  Challenge pour les non-bots vérifiés).
- **Supabase** : activer l'alerte d'usage (80 % du quota) ; le plan Pro lève la limite (2 M
  d'invocations) si besoin.
- `robots.txt` (`public/robots.txt`) : `Crawl-delay: 10` (ignoré par Google) et `Disallow` sur
  `/auth`, `/library`, `/profile`, `/import`, `/import-run`, `/admin`. Ne jamais y bloquer `/show`,
  `/person`, `/calendar` ni le sitemap.

### Hygiène du cache TMDb (base de données)

Les tables `shows` / `seasons` / `episodes` sont un cache TMDb. Des crawlers l'avaient fait grossir
jusqu'à 362 592 séries / 3,66 M d'épisodes (1,1 Go pour une limite gratuite de 0,5 Go) ; nettoyé à la
main à 56 séries. La migration `supabase/migrations/20261228090000_show_cache_hygiene.sql` empêche la
recroissance :

- **Sitemap** : `public.sitemap_followed_shows()` (SECURITY DEFINER, ne renvoie que des métadonnées de
  titres TMDb, jamais de donnée utilisateur) ne liste que les titres suivis par **au moins 3
  utilisateurs distincts** (constante `v_min_followers` dans la fonction). Tant que personne n'atteint
  ce seuil, le sitemap ne contient que les pages statiques : c'est voulu (confidentialité + fin de la
  boucle « un bot visite une fiche -> elle entre au sitemap »).
- **Purge hebdomadaire** (`pg_cron`, dimanche 03:00 UTC) : `private.purge_orphan_show_cache()` supprime
  par lots (episodes -> seasons -> shows) les séries dont `cached_at` a plus de 14 jours **et** qui ne
  sont ni dans `user_shows`, ni dans `show_ratings`, ni liées à un `watch_status`. Le job tourne dans
  Postgres : aucune edge function invoquée.
- **Index** `watch_status(episode_id)` et `user_shows(show_id)` : sans eux, les cascades et la purge
  sont extrêmement lentes (les uniques existants commencent par `user_id`).

**Application manuelle** (SQL Editor, l'intégration GitHub « Deploy to production » reste désactivée).
Coller les blocs A, B, C, D de la migration un par un, dans cet ordre, puis déployer le front **après**
le bloc B (sinon le sitemap perd ses fiches : la route attrape l'erreur et sert les pages statiques).
Avant le bloc A : `select indexname, indexdef from pg_indexes where tablename in ('watch_status','user_shows');`
pour éviter un doublon si des index équivalents ont été créés à la main.

Vérifications :

```sql
-- Après A : les deux index existent
select indexname from pg_indexes where indexname in ('watch_status_episode_id_idx','user_shows_show_id_idx');
-- Après B : vide tant qu'aucun titre n'est suivi par 3 utilisateurs distincts
select * from public.sitemap_followed_shows();
-- Test à blanc de la purge (ne supprime rien) : nombre de séries qui seraient supprimées
select count(*) from public.shows s
where s.cached_at < now() - interval '14 days'
  and not exists (select 1 from public.user_shows us where us.show_id = s.id)
  and not exists (select 1 from public.show_ratings sr where sr.show_id = s.id)
  and not exists (select 1 from public.episodes e join public.watch_status ws on ws.episode_id = e.id where e.show_id = s.id);
-- Séries protégées (doit rester intact après purge)
select (select count(*) from public.user_shows) as user_shows,
       (select count(*) from public.watch_status) as watch_status,
       (select count(*) from public.show_ratings) as show_ratings;
-- Purge manuelle d'un lot (borné) ; relancer tant que le résultat > 0
select private.purge_orphan_show_cache(interval '14 days', 200, 1);
-- Après D : le job est planifié, puis historique des exécutions
select jobname, schedule, command from cron.job where jobname = 'purge-orphan-show-cache';
select status, return_message, start_time from cron.job_run_details order by start_time desc limit 5;
-- Suivi mensuel de la taille
select pg_size_pretty(pg_database_size(current_database())), (select count(*) from public.shows);
```

Point en suite : `get-show-details` (`verify_jwt = false`) écrit encore en base pour tout appelant ayant
la clé anon publique (navigateur avec JS, ou appel direct à l'API). La purge hebdomadaire plafonne la
croissance ; l'authentification de l'écriture (ou ne pas écrire les épisodes pour un visiteur anonyme)
reste à évaluer, une fois le quota d'invocations rétabli (modification d'edge function = redéploiement).

## Points de vigilance

- **Build sans `.env` = site cassé en prod.** Sans les `VITE_*`, le SSR répond 200 mais le client
  plante (« This page didn't load »). Le build est désormais gardé (`vite.config.ts`).
- **Ne pas placer le dépôt dans un dossier synchronisé par iCloud** (Bureau / Documents avec
  « Optimiser le stockage ») : iCloud décharge les gros binaires de `node_modules` (ex.
  `@rolldown/binding-darwin-x64`) et l'on obtient « Cannot find native binding ». Utiliser par
  exemple `~/dev/tvtrackd`.

- **Worker gratuit : 100 000 requêtes/jour.** Surveiller le trafic bot ; au-delà, le service est
  dégradé. Un passage au plan payant est la solution de repli.
- **Supabase gratuit** : 500 000 invocations d'edge functions par mois, base limitée à 500 Mo.
- **Deploy to production (intégration GitHub Supabase) : à laisser désactivé** tant que l'historique
  de migrations n'est pas aligné avec la base (le schéma vient de `schema-consolidated.sql`).
- **DNSSEC** : désactivé chez OVH avant la bascule des serveurs DNS, réactivé côté Cloudflare, avec un
  DS record déclaré chez OVH (onglet DS Records). DS publié (key tag 2371, algorithme 13, digest
  SHA-256 ; vérifier avec `dig +short DS tvtrackd.com @8.8.8.8`). Ne pas désactiver DNSSEC côté Cloudflare sans retirer d'abord le DS chez OVH, sous peine de rendre
  le domaine non résolvable.
