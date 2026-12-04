/**
 * Worker environment bindings, shared caches, rate limits, security headers, and admin/logging helpers.
 */

import {
  PLATFORM_MAP,
  SharedMediaReleaseLink,
  DEFAULT_USER_HOME_REGION,
} from '../shared/queries';
import {
  normalizeLegacyPlatformId,
  registerIgdbAliasPlatforms,
} from '../shared/igdb_platforms';
import { normalizeAutoSeekReleaseScope } from '../shared/tracking_rules';
import {
  SessionUser,
  isLoopbackRequest,
  resolveStrongSecret,
  buildCspHeader,
  kitWithSecurityHeaders,
  timingSafeEqualStrings,
  ALLOWED_HOME_REGIONS,
} from './auth';
import {
  KIT_DEGRADED_HEADER,
  KIT_SNAPSHOT_TIMESTAMP_HEADER,
  resetR2SnapshotCache,
} from '@wesdizzle/app-kit/worker';
import { resetEbayTokenCache } from './ebay_client';

export interface Env {
  DB: D1Database;
  ASSETS: { fetch: typeof fetch };
  BACKUP_BUCKET?: R2Bucket;
  ADMIN_EMAIL?: string;
  ADMIN_KEY?: string;
  SESSION_SECRET?: string;
  DEV_AUTH_EMAIL?: string;
  OIDC_ISSUER?: string;
  OIDC_ISSUER_URL?: string;
  OIDC_CLIENT_ID?: string;
  APP_REPO_URL?: string;
  TWITCH_CLIENT_ID?: string;
  TWITCH_CLIENT_SECRET?: string;
  EBAY_CLIENT_ID?: string;
  EBAY_CLIENT_SECRET?: string;
  MARKET_PRICING_ACCESS?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  APP_NAME?: string;
  APP_SHORT_NAME?: string;
  APP_TAGLINE?: string;
  APP_AUTHOR?: string;
  CUSTOM_FAVICON_SVG?: string;
  ADMIN_SESSION_DAYS?: string;
}

export const DEFAULT_ADMIN_SESSION_DAYS = 30;

// 30 days

export interface DbGame {
  stable_id: number;
  id: string;
  title?: string;
  base_title?: string;
  raw_title?: string | null;
  platform_id?: number;
  region?: string | null;
  variants?: string | null;
  rom_name?: string | null;
  rom_crc?: string | null;
  has_media?: number;
  ownership_status?: number;
  release_date?: string | null;
  metadata_json?: string | null;
  igdb_id?: number | string | null;
  version_parent_igdb_id?: number | null;
  version_title?: string | null;
  canonical_series?: string | null;
  releases?: Array<Record<string, unknown>>;
  other_releases?: Array<Record<string, unknown>>;
  bundled_games?: unknown[];
  compatible_toys?: Array<Record<string, unknown>>;
  shared_media_releases?: SharedMediaReleaseLink[];
}

/**
 * Safely accesses the Cloudflare Workers Edge Cache API (caches.default).
 * Returns null if not running in an environment with the Cache API.
 */
export async function getEdgeCache(): Promise<Cache | null> {
  if (typeof caches !== 'undefined') {
    const cfCaches = caches as unknown as { default?: Cache };
    if (cfCaches.default) {
      return cfCaches.default;
    }
  }
  return null;
}

const trackedEdgeCacheUrls = new Set<string>();

export async function putEdgeCacheEntry(
  edgeCache: Cache,
  cacheKey: Request,
  response: Response,
  isNoCache: boolean,
  skipTracking = false,
): Promise<void> {
  if (isNoCache) {
    await edgeCache.delete(cacheKey).catch(() => {});
  }
  if (!skipTracking && trackedEdgeCacheUrls.size < 250) {
    trackedEdgeCacheUrls.add(cacheKey.url);
  }
  await edgeCache.put(cacheKey, response.clone()).catch(() => {});
}

export interface EdgeCacheInvalidationOptions {
  userId?: number;
  username?: string;
  previousUsername?: string;
  invalidateCatalog?: boolean;
}

/**
 * Invalidates Cloudflare Edge Cache entries for public collection endpoints,
 * public user profiles (`/api/u/<username>*`), and authenticated user-scoped
 * `?__uid=` cache keys across isolates whenever a mutation occurs.
 */
export async function invalidateEdgeApiCache(
  originUrl?: string,
  options?: EdgeCacheInvalidationOptions,
): Promise<void> {
  const edgeCache = await getEdgeCache();
  if (!edgeCache) return;
  try {
    const rawOrigin = originUrl || workerCacheState.lastKnownOrigin;
    if (!rawOrigin) return;
    const origin = new URL(rawOrigin).origin;
    const isPersonalOnly =
      Boolean(options?.userId) && !options?.invalidateCatalog;

    if (!isPersonalOnly) {
      const paths = [
        '/api/games',
        '/api/toys',
        '/api/platforms',
        '/api/platforms?__v=2',
        '/api/platforms?__v=3',
      ];
      for (const p of paths) {
        await edgeCache.delete(new Request(`${origin}${p}`));
        try {
          await edgeCache.delete(new Request(`${origin}${p}`), {
            ignoreSearch: true,
          });
        } catch {
          // ignoreSearch may not be supported in all environments
        }
      }
    }

    // Deterministically purge user-scoped edge cache keys across isolates
    const userIds = isPersonalOnly
      ? [options!.userId!]
      : Array.from(new Set([1, ...(options?.userId ? [options.userId] : [])]));
    for (const uid of userIds) {
      await edgeCache
        .delete(new Request(`https://edge-cache.internal/auth-me/user:${uid}`))
        .catch(() => {});
      await edgeCache
        .delete(new Request(`https://edge-cache.internal/journal/user:${uid}`))
        .catch(() => {});
      await edgeCache
        .delete(new Request(`${origin}/api/toys?__uid=${uid}`))
        .catch(() => {});
      await edgeCache
        .delete(new Request(`${origin}/api/games?__uid=${uid}`))
        .catch(() => {});
      for (const reg of ALLOWED_HOME_REGIONS) {
        await edgeCache
          .delete(new Request(`${origin}/api/games?__uid=${uid}&__reg=${reg}`))
          .catch(() => {});
        await edgeCache
          .delete(
            new Request(
              `${origin}/api/games?__uid=${uid}&__reg=${reg}&include_unowned=1`,
            ),
          )
          .catch(() => {});
      }
    }

    // Deterministically purge public profile `/api/u/<username>*` keys across isolates
    const usernames = Array.from(
      new Set(
        [
          options?.username,
          options?.username?.toLowerCase(),
          options?.previousUsername,
          options?.previousUsername?.toLowerCase(),
        ].filter((u): u is string => Boolean(u && u.trim().length > 0)),
      ),
    );
    for (const u of usernames) {
      const encoded = encodeURIComponent(u.trim());
      const profilePaths = [
        `/api/u/${encoded}`,
        `/api/u/${encoded}/games`,
        `/api/u/${encoded}/toys`,
      ];
      for (const up of profilePaths) {
        await edgeCache.delete(new Request(`${origin}${up}`)).catch(() => {});
        try {
          await edgeCache.delete(new Request(`${origin}${up}`), {
            ignoreSearch: true,
          });
        } catch {
          // ignoreSearch may not be supported in all environments
        }
      }
    }

    if (isPersonalOnly) {
      const targetUid = String(options!.userId!);
      const encodedUsernames = usernames.map((u) =>
        encodeURIComponent(u.trim()).toLowerCase(),
      );
      for (const urlStr of Array.from(trackedEdgeCacheUrls)) {
        try {
          const parsed = new URL(urlStr);
          const urlUid = parsed.searchParams.get('__uid');
          const matchesTargetUid = urlUid === targetUid;
          const lowerPath = parsed.pathname.toLowerCase();
          const matchesTargetProfile = encodedUsernames.some(
            (eu) =>
              lowerPath === `/api/u/${eu}` ||
              lowerPath.startsWith(`/api/u/${eu}/`),
          );
          if (matchesTargetUid || matchesTargetProfile) {
            await edgeCache.delete(new Request(urlStr)).catch(() => {});
            trackedEdgeCacheUrls.delete(urlStr);
          }
        } catch {
          // Ignore malformed tracked URL
        }
      }
    } else {
      for (const urlStr of trackedEdgeCacheUrls) {
        await edgeCache.delete(new Request(urlStr)).catch(() => {});
      }
      trackedEdgeCacheUrls.clear();
    }

    if (options?.invalidateCatalog) {
      workerCacheState.cachedCatalogDeltaGames = null;
      for (const catalogPath of ['/api/catalog/games', '/api/catalog/toys']) {
        await edgeCache
          .delete(new Request(`${origin}${catalogPath}`))
          .catch(() => {});
        await edgeCache
          .delete(new Request(`${origin}${catalogPath}?manifest=1`))
          .catch(() => {});
        try {
          await edgeCache.delete(new Request(`${origin}${catalogPath}`), {
            ignoreSearch: true,
          });
        } catch {
          // ignoreSearch may not be supported in all environments
        }
      }
    }
  } catch (err) {
    console.warn('[invalidateEdgeApiCache] Failed to purge edge cache:', err);
  }
}

const workerRateLimitBuckets = new Map<string, number[]>();

export function resetWorkerRateLimits(): void {
  workerRateLimitBuckets.clear();
  workerCacheState.cachedCatalogManifest = null;
  workerCacheState.cachedCatalogToys = null;
  workerCacheState.cachedCatalogDeltaGames = null;
  resetEbayTokenCache();
  resetR2SnapshotCache();
}

export function getRateLimitClientKey(
  request: Request,
  sessionUser?: SessionUser | null,
): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp) return `ip:${cfIp}`;
  const xff = request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim();
  if (xff) return `ip:${xff}`;
  if (sessionUser) return `user:${sessionUser.id}`;
  return 'anon';
}

export function checkWorkerRateLimit(
  bucket: string,
  clientKey: string,
  maxRequests: number,
  windowMs: number,
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const compositeKey = `${bucket}:${clientKey}`;
  const existing = workerRateLimitBuckets.get(compositeKey) || [];
  const active = existing.filter((ts) => now - ts < windowMs);
  if (active.length >= maxRequests) {
    workerRateLimitBuckets.set(compositeKey, active);
    const oldest = active[0] ?? now;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((windowMs - (now - oldest)) / 1000),
    );
    return { allowed: false, retryAfterSec };
  }
  active.push(now);
  if (workerRateLimitBuckets.size > 2000) {
    for (const [k, timestamps] of workerRateLimitBuckets) {
      if (timestamps.every((ts) => now - ts >= windowMs)) {
        workerRateLimitBuckets.delete(k);
      }
    }
  }
  workerRateLimitBuckets.set(compositeKey, active);
  return { allowed: true, retryAfterSec: 0 };
}

export function invalidateSeriesScanCache() {
  workerCacheState.cachedPlatformMetadata = null;
  workerCacheState.cachedCatalogManifest = null;
  workerCacheState.cachedCatalogToys = null;
  resetR2SnapshotCache();
}

export async function getCachedPlatformMetadata(env: Env): Promise<{
  parentMap: Map<number, number>;
  igdbToPlatformId: Map<
    number,
    { id: number; displayName: string; launchDate: string | null }
  >;
}> {
  if (
    workerCacheState.cachedPlatformMetadata &&
    workerCacheState.cachedPlatformMetadata.expiresAt > Date.now()
  ) {
    return workerCacheState.cachedPlatformMetadata;
  }

  const { results: allPlatformRows } = await env.DB.prepare(
    `SELECT id, display_name, name, launch_date FROM platforms`,
  ).all();

  const parentMap = new Map<number, number>();
  const igdbToPlatformId = new Map<
    number,
    { id: number; displayName: string; launchDate: string | null }
  >();

  (allPlatformRows || []).forEach((p) => {
    const row = p as {
      id: number;
      display_name: string;
      name: string;
      launch_date: string | null;
    };
    if (normalizeLegacyPlatformId(row.id) !== row.id) {
      return;
    }
    const igdbId = PLATFORM_MAP[row.display_name] || PLATFORM_MAP[row.name];
    if (igdbId) {
      igdbToPlatformId.set(igdbId, {
        id: row.id,
        displayName: row.display_name || row.name,
        launchDate: row.launch_date,
      });
    }
  });

  // Map regional/VR IGDB platform IDs to unified parent local platforms
  registerIgdbAliasPlatforms(igdbToPlatformId);

  workerCacheState.cachedPlatformMetadata = {
    parentMap,
    igdbToPlatformId,
    expiresAt: Date.now() + 60 * 60 * 1000,
  };
  return workerCacheState.cachedPlatformMetadata;
}

export const LOOPBACK_DEV_ORIGINS = new Set([
  'http://localhost:4200',
  'http://127.0.0.1:4200',
]);

const WORKER_HTML_CSP = buildCspHeader({
  scriptSrc: "'self'",
  styleSrc: "'self' 'unsafe-inline' https://fonts.googleapis.com",
  fontSrc: "'self' https://fonts.gstatic.com data:",
  imgSrc: "'self' https: data: blob:",
  connectSrc: "'self' https:",
  workerSrc: "'self' blob:",
});

export const JSON_BODY_MUTATION_PATHS = new Set([
  '/api/user/profile',
  '/api/user/tracking-rules',
  '/api/admin/catalog-seed',
  '/api/admin/plan-tier',
  '/api/collection/toggle',
  '/api/admin/verify-ownership/apply',
  '/api/collection/sort',
  '/api/journal',
  '/api/prices/live',
  '/api/prices/live-batch',
  '/api/prices/override',
  '/api/prices/cache/clear',
  '/api/notifications/subscribe',
  '/api/notifications/preferences',
  '/api/notifications/unsubscribe',
  '/api/notifications/test',
]);

export const BACKUP_TABLES = [
  'platforms',
  'toy_series',
  'ignored_items',
  'games',
  'toys',
  'toy_game_compatibility',
  'game_releases',
  'push_subscriptions',
  'sync_state',
  'journal_entries',
  'price_query_overrides',
  'users',
  'user_tracking_rules',
  'user_game_releases',
  'user_games',
  'user_toys',
] as const;

export const R2_META_LITE_KEY = 'snapshots/meta-lite.json';

export const R2_TOYS_LITE_KEY = 'snapshots/toys-lite.json';

export const R2_TOY_COMPAT_LITE_KEY = 'snapshots/toy-compat-lite.json';

export const R2_GAMES_ACTIVE_LITE_KEY = 'snapshots/games-active-lite.json';

export const R2_BACKUP_CHUNK_PREFIX = 'snapshots/chunks/';

export const R2_BACKUP_CATALOG_MANIFEST_KEY =
  'snapshots/chunks/catalog-manifest.json';

export const R2_BACKUP_CANONICAL_MANIFEST_KEY =
  'snapshots/chunks/canonical-manifest.json';

export const BACKUP_CATALOG_CHUNKS_STATE_KEY = 'backup_catalog_chunks_state';

export const BACKUP_CANONICAL_CHUNKS_STATE_KEY =
  'backup_canonical_chunks_state';

export const BACKUP_GAMES_CHUNK_SIZE = 10_000;

export const BACKUP_RELEASES_CHUNK_SIZE = 15_000;

export const BACKUP_CANONICAL_CHUNK_SIZE = 15_000;

export const CATALOG_MANIFEST_STATE_KEY = 'catalog_manifest_v1';

export const CATALOG_CHUNKS_DIRTY_KEY = 'catalog_chunks_dirty';

export const MAINTENANCE_PAUSE_CRONS_KEY = 'maintenance_pause_crons';

export const WORKER_PLAN_TIER_KEY = 'worker_plan_tier';

export type WorkerPlanTier = 'paid' | 'free';

export const WORKER_DAT_SYNC_META_PREFIX = 'dat_sync_meta:';

export const WORKER_DAT_RETRO_CURSOR_KEY = 'worker_dat_retro_cursor';

export const WORKER_DAT_SYNC_STATS_KEY = 'worker_dat_sync_stats';

export async function resolveWorkerPlanTier(env: Env): Promise<WorkerPlanTier> {
  try {
    const row = await env.DB.prepare(
      'SELECT value FROM sync_state WHERE key = ?',
    )
      .bind(WORKER_PLAN_TIER_KEY)
      .first<{ value: string }>();
    if (row?.value === 'free') return 'free';
  } catch {
    // Default to 'paid' if sync_state unavailable
  }
  return 'paid';
}

export const X_CATALOG_PARTIAL_HEADER = 'X-Catalog-Partial';

export const X_CATALOG_VERSION_HEADER = 'X-Catalog-Version';

export const X_CATALOG_TOTAL_ROWS_HEADER = 'X-Catalog-Total-Rows';

export const X_CATALOG_CHUNK_SIZE_HEADER = 'X-Catalog-Chunk-Size';

export const X_CATALOG_CHUNK_COUNT_HEADER = 'X-Catalog-Chunk-Count';

export const X_CATALOG_SOURCE_HEADER = 'X-Catalog-Source';

export const MAX_FALLBACK_SNAPSHOT_BYTES = 5_000_000;

export const MAX_GAMES_LITE_SNAPSHOT_BYTES = 16_000_000;

export interface CatalogManifest {
  version: string;
  timestamp: string;
  totalRows: number;
  chunkSize: number;
  chunkCount: number;
  maxStableId: number;
  maxToyStableId?: number;
  toysTotalRows: number;
  toysChunkCount: number;
  schemaVersion?: string;
  chunkPrefix?: string;
  chunkBounds?: number[];
  source?: 'd1-edge-cache' | 'r2-backup';
}

export const workerCacheState: {
  cachedTwitchToken: { token: string; expiresAt: number } | null;
  lastKnownOrigin: string | null;
  cachedPlatformMetadata: {
    parentMap: Map<number, number>;
    igdbToPlatformId: Map<
      number,
      { id: number; displayName: string; launchDate: string | null }
    >;
    expiresAt: number;
  } | null;
  cachedCatalogManifest: {
    manifest: CatalogManifest;
    expiresAt: number;
  } | null;
  cachedCatalogToys: {
    rows: Array<Record<string, unknown>>;
    rowCount: number;
    maxStableId: number;
    timestamp: string;
    expiresAt: number;
  } | null;
  cachedCatalogDeltaGames: {
    key: string;
    rows: Array<Record<string, unknown>>;
    expiresAt: number;
  } | null;
} = {
  cachedTwitchToken: null,
  lastKnownOrigin: null,
  cachedPlatformMetadata: null,
  cachedCatalogManifest: null,
  cachedCatalogToys: null,
  cachedCatalogDeltaGames: null,
};

/**
 * Resolves the session signing secret.
 * On non-loopback requests, requires a strong (>= 32 char, non-placeholder) SESSION_SECRET binding.
 * On loopback requests, allows fallback to ADMIN_KEY or a local dev secret.
 */
export function getSessionSecret(env: Env, url: URL): string | null {
  const isLoopback = isLoopbackRequest(url);
  const raw = env.SESSION_SECRET?.trim();
  if (!isLoopback) {
    if (!raw || raw === 'dev-insecure-session-secret-change-me') {
      return null;
    }
    try {
      return resolveStrongSecret(raw, 'SESSION_SECRET', false);
    } catch {
      return null;
    }
  }
  if (raw && raw.length > 0) {
    return raw;
  }
  return (
    env.ADMIN_KEY || 'dev-only-collection-tracker-local-session-secret-32c'
  );
}

/**
 * Applies standard security headers (HSTS on HTTPS, Permissions-Policy, XFO, nosniff,
 * Referrer-Policy, and strict Content-Security-Policy without 'unsafe-inline' in script-src)
 * to outgoing Worker responses.
 */
export function withSecurityHeaders(
  res: Response,
  includeHsts: boolean = true,
): Response {
  return kitWithSecurityHeaders(res, {
    htmlCsp: WORKER_HTML_CSP,
    includeHsts,
  });
}

export function getOidcIssuer(env: Env): string | null {
  const raw = (env.OIDC_ISSUER || env.OIDC_ISSUER_URL || '').trim();
  if (!raw) return null;
  // Safe regex boundary: strips trailing forward slashes when canonicalizing configured OIDC issuer URL.
  return raw.replace(/\/+$/, '');
}

export function getOidcClientId(env: Env): string {
  const raw = (env.OIDC_CLIENT_ID || '').trim();
  return raw || 'collection-tracker';
}

export function getAccountHubUrl(env: Env): string | null {
  const issuer = getOidcIssuer(env);
  if (!issuer) return null;
  const clientId = getOidcClientId(env);
  return `${issuer}/account?client_id=${encodeURIComponent(clientId)}`;
}

export interface DbUserRow {
  id: number;
  username: string;
  oidc_sub?: string | null;
  is_public: number;
  home_region: string | null;
  display_name: string | null;
  bio: string | null;
  auto_track_series_on_add?: number | null;
  auto_seek_release_scope?: string | null;
  auto_seek_region_scope?: string | null;
  track_individual_media?: number | null;
}

export type SnapshotTables = Record<string, Array<Record<string, unknown>>>;

export function buildR2DegradedHeaders(
  timestamp: string | null | undefined,
  baseHeaders: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    ...baseHeaders,
    [KIT_DEGRADED_HEADER]: 'r2-backup',
  };
  if (timestamp) {
    headers[KIT_SNAPSHOT_TIMESTAMP_HEADER] = timestamp;
  }
  return headers;
}

export function buildD1QuotaExceededResponse(
  baseHeaders: Record<string, string> = {},
): Response {
  return Response.json(
    {
      error: 'Database read quota exceeded',
      degraded: true,
    },
    {
      status: 503,
      headers: {
        'Cache-Control': 'no-store, private',
        ...baseHeaders,
      },
    },
  );
}

export function normalizeAutoSeekRegionScope(value: unknown): 'home' | 'any' {
  return value === 'any' ? 'any' : 'home';
}

export function toUserProfileResponsePayload(
  profile: DbUserRow,
  role: SessionUser['role'],
  ignoredPlatformIds: number[] = [],
) {
  return {
    id: profile.id,
    username: profile.username,
    role,
    isPublic: Boolean(profile.is_public),
    homeRegion: profile.home_region || DEFAULT_USER_HOME_REGION,
    displayName: profile.display_name,
    bio: profile.bio,
    autoTrackSeriesOnAdd:
      profile.auto_track_series_on_add !== undefined &&
      profile.auto_track_series_on_add !== null
        ? Boolean(profile.auto_track_series_on_add)
        : true,
    autoSeekReleaseScope: normalizeAutoSeekReleaseScope(
      profile.auto_seek_release_scope,
    ),
    autoSeekRegionScope: normalizeAutoSeekRegionScope(
      profile.auto_seek_region_scope,
    ),
    trackIndividualMedia: Boolean(profile.track_individual_media),
    ignoredPlatformIds,
  };
}

/**
 * Determines whether synthetic loopback developer admin auto-elevation is safe:
 * - Must be a loopback host (`localhost`, `127.0.0.1`, `[::1]`)
 * - Disabled whenever `OIDC_ISSUER` is configured
 * - Disabled whenever `Sec-Fetch-Site` or `Origin` indicates a cross-site / drive-by request
 */
export function isSafeLoopbackDevBypass(
  request: Request,
  url: URL,
  env: Env,
): boolean {
  if (!isLoopbackRequest(url)) return false;
  if (getOidcIssuer(env)) return false;
  const secFetchSite = request.headers.get('Sec-Fetch-Site')?.toLowerCase();
  if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
    return false;
  }
  const originHeader = request.headers.get('Origin');
  if (
    originHeader !== null &&
    originHeader !== url.origin &&
    !LOOPBACK_DEV_ORIGINS.has(originHeader)
  ) {
    return false;
  }
  return true;
}

/**
 * Validates whether the incoming request is authorized to execute admin actions.
 * Supports explicit sessionUser role verification, constant-time admin key, and safe loopback dev testing.
 */
export function isAuthorizedAdmin(
  request: Request,
  env: Env,
  sessionUser?: SessionUser | null,
): boolean {
  if (sessionUser) {
    return sessionUser.role === 'admin';
  }
  const url = new URL(request.url);

  // 1. Explicit admin key header (constant-time comparison)
  const adminKey = request.headers.get('x-admin-key');
  if (
    env.ADMIN_KEY &&
    adminKey &&
    timingSafeEqualStrings(adminKey, env.ADMIN_KEY)
  ) {
    return true;
  }

  // 2. Safe loopback local dev bypass (only when OIDC_ISSUER is unset and not cross-site)
  if (isSafeLoopbackDevBypass(request, url, env)) {
    return true;
  }

  return false;
}

export function isMarketPricingAuthorized(
  request: Request,
  env: Env,
  sessionUser?: SessionUser | null,
): boolean {
  if (isAuthorizedAdmin(request, env, sessionUser)) {
    return true;
  }
  const policy = (env.MARKET_PRICING_ACCESS || 'admin').trim().toLowerCase();
  if (policy === 'authenticated' && sessionUser) {
    return true;
  }
  return false;
}

/**
 * Emits a structured background job execution event to Cloudflare Workers Logs.
 */
export function logCronExecution(
  jobName: string,
  status: 'SUCCESS' | 'ERROR' | 'SKIPPED',
  durationMs: number,
  summary?: string,
  details?: unknown,
): void {
  const entry = {
    event: 'cron_execution',
    job_name: jobName,
    status,
    duration_ms: durationMs,
    summary: summary ?? null,
    details: details ?? null,
  };
  if (status === 'ERROR') {
    console.error(entry);
  } else {
    console.log(entry);
  }
}

export const DAILY_CATALOG_WRITE_BUDGET = 60000;

export const PAID_TIER_CATALOG_WRITE_BUDGET = 120000;

export const PAID_TIER_TAILER_SLICE_LIMIT = 400;

export const PAID_TIER_TAILER_TICK_WRITE_BUDGET = 8000;

export const FREE_TIER_TAILER_SLICE_LIMIT = 100;

export const FREE_TIER_TAILER_TICK_WRITE_BUDGET = 1250;

export function getCanonicalTailerConfig(planTier: WorkerPlanTier): {
  dailyWriteBudget: number;
  sliceLimit: number;
  tickWriteBudget: number;
} {
  if (planTier === 'free') {
    return {
      dailyWriteBudget: DAILY_CATALOG_WRITE_BUDGET,
      sliceLimit: FREE_TIER_TAILER_SLICE_LIMIT,
      tickWriteBudget: FREE_TIER_TAILER_TICK_WRITE_BUDGET,
    };
  }
  return {
    dailyWriteBudget: PAID_TIER_CATALOG_WRITE_BUDGET,
    sliceLimit: PAID_TIER_TAILER_SLICE_LIMIT,
    tickWriteBudget: PAID_TIER_TAILER_TICK_WRITE_BUDGET,
  };
}
