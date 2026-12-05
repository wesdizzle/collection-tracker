/**
 * Cloudflare Worker HTTP API and static asset request handler.
 */

import {
  PLATFORMS_LIST_QUERY,
  getRomGroupingKey,
  buildTargetedCompanionByCrcBatchQuery,
  buildTargetedCompanionByGameIdQuery,
  buildTargetedCompanionByTitleQuery,
  buildTargetedCompanionByIgdbIdQuery,
  buildTargetedCompanionByVersionParentQuery,
  buildVersionParentChildrenCompanionQuery,
  getRelatedGameIdsForCompanion,
  getRelatedGameTitlesForCompanion,
  CompanionDiscCandidateRow,
  enrichGameDetailWithCompanionsAndVouchers,
  JournalEntryRow,
  JOURNAL_ENTRY_BY_ID_QUERY,
  JOURNAL_ENTRIES_BY_RELEASE_QUERY,
  JOURNAL_ENTRIES_BY_TOY_QUERY,
  JOURNAL_ENTRIES_ALL_QUERY,
  INSERT_JOURNAL_ENTRY_QUERY,
  UPDATE_JOURNAL_ENTRY_BY_ID_QUERY,
  DELETE_JOURNAL_ENTRY_BY_ID_QUERY,
  DELETE_JOURNAL_ENTRIES_BY_RELEASE_QUERY,
  DELETE_JOURNAL_ENTRIES_BY_TOY_QUERY,
  normalizeJournalDatePayload,
  normalizeMerchantName,
  normalizeReceiptUrl,
  parseGameMetadataOnce,
  postProcessGameListRows,
  postProcessToyListRows,
  buildCatalogGamesChunkQuery,
  CATALOG_GAMES_CHUNK_SIZE,
  CATALOG_GAMES_PER_CHUNK,
  CATALOG_GAMES_CHUNK_BOUND_QUERY,
  buildGameDetailQuery,
  getGameDetailQueryParams,
  buildGameReleasesByGameIdQuery,
  buildBundledGamesByParentQuery,
  buildToysListQuery,
  buildToyDetailQuery,
  buildCompatibleToysForGameQuery,
  buildCompatibleGamesForToyQuery,
  DEFAULT_USER_HOME_REGION,
} from '../shared/queries';
import { normalizeAutoSeekReleaseScope } from '../shared/tracking_rules';
import {
  sendWebPushNotification,
  resolveVapidSubject,
  isAllowedPushEndpoint,
} from './web_push';
import {
  OIDC_STATE_TTL_SECONDS,
  DOWNSTREAM_SESSION_DAYS,
  SessionUser,
  signSession,
  generateRandomBase64Url,
  computePkceCodeChallenge,
  signOidcStateCookie,
  verifyOidcStateCookie,
  verifyOidcIdToken,
  verifyOidcLogoutToken,
  parseCookies,
  isLoopbackRequest,
  isSecureOrigin,
  readSessionCookie,
  readOidcStateCookie,
  serializeSessionCookie,
  serializeClearSessionCookies,
  serializeOidcStateCookie,
  serializeClearOidcStateCookies,
  sanitizeReturnToPath,
  isCrossOriginMutatingRequest,
  timingSafeEqualStrings,
  ALLOWED_HOME_REGIONS,
  normalizeHomeRegion,
} from './auth';
import { isD1QuotaOrReadError } from '@wesdizzle/app-kit/worker';
import {
  EbayNotConfiguredError,
  EbayRateLimitError,
  isEbayConfigured,
} from './ebay_client';
import {
  clearAllEbayPriceShards,
  fetchLiveBatchMarketPrices,
  fetchLiveItemMarketPrice,
  getMarketPricingDiagnostics,
  loadAllPriceQueryOverrides,
  MAX_LIVE_BATCH_ITEMS,
  readAllCachedMarketPrices,
  savePriceQueryOverride,
} from './market_pricing';
import {
  buildD1QuotaExceededResponse,
  buildR2DegradedHeaders,
  checkWorkerRateLimit,
  type DbGame,
  type DbUserRow,
  type Env,
  getAccountHubUrl,
  getEdgeCache,
  getOidcClientId,
  getOidcIssuer,
  getRateLimitClientKey,
  getSessionSecret,
  invalidateEdgeApiCache,
  isAuthorizedAdmin,
  isMarketPricingAuthorized,
  JSON_BODY_MUTATION_PATHS,
  LOOPBACK_DEV_ORIGINS,
  normalizeAutoSeekRegionScope,
  putEdgeCacheEntry,
  resolveWorkerPlanTier,
  toUserProfileResponsePayload,
  WORKER_PLAN_TIER_KEY,
  workerCacheState,
  type WorkerPlanTier,
  X_CATALOG_CHUNK_SIZE_HEADER,
  X_CATALOG_PARTIAL_HEADER,
  X_CATALOG_SOURCE_HEADER,
} from './runtime_env';
import {
  applyGameDetailReleasePartitionAndTitles,
  buildCollectionOverlayPayload,
  buildCompatibleGamesFromSnapshots,
  buildCompatibleToysFromSnapshots,
  buildGameDetailFromSnapshot,
  buildGamesListFromSnapshot,
  buildJournalEntriesFromSnapshot,
  buildPlatformsFromSnapshot,
  buildToyDetailFromSnapshot,
  buildToysListFromSnapshot,
  executeGamesListQuery,
  executeToysListWithR2Catalog,
  findJournalEntriesFromSnapshot,
  getBroadCatalogSeedStatus,
  invalidateToysCatalogChunk,
  loadGamesSnapshotForFallback,
  loadMetaSnapshotForFallback,
  loadOverlaySnapshotForFallback,
  loadToyCompatSnapshotForFallback,
  loadToysSnapshotForFallback,
  markDbDirty,
  performScheduledBackup,
  recomputeCatalogCoverageStats,
  resolveCatalogManifest,
  resolvePublicUserFromSnapshot,
  resolveUserProfileWithFallback,
} from './catalog_snapshots';
import {
  getUserSessionRevokedBeforeMs,
  OidcStorageUnavailableError,
  recordUserSessionRevocation,
  resolveSessionUser,
  syncOrResolveOidcUser,
} from './oidc_users';
import {
  applyReactiveSeriesAutoTracking,
  clearSatisfiedSiblingSeekingReleases,
  clearSeekingReleasesForPlatform,
  clearSeekingReleasesForSeries,
  loadIgnoredPlatformsByUser,
} from './tracking_and_notifications';
import {
  syncWorkerDats,
  syncWorkerNsCollectors,
  syncWorkerPs5Db,
  syncWorkerSerialStation,
} from './sync_canonical_feeds';
import {
  syncWorkerBoutiquePreOrders,
  syncWorkerRetailDeals,
  syncWorkerRetailPreOrders,
} from './sync_storefronts';
import {
  syncWorkerBroadCatalogPopulation,
  syncWorkerIgdbSeriesAndCanonical,
  syncWorkerUnmatchedIgdbRetry,
} from './sync_igdb_catalog';

export async function handleFetch(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  workerCacheState.lastKnownOrigin = url.origin;

  // Direct /robots.txt handler for search engines and crawlers
  if (path === '/robots.txt') {
    const robotsTxt = `# Robots.txt for Collection Tracker
User-agent: *
Disallow: /api/
Disallow: /admin/
Allow: /

# Block aggressive AI scrapers and crawlers from excessive crawling
User-agent: GPTBot
Disallow: /

User-agent: ChatGPT-User
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: anthropic-ai
Disallow: /

User-agent: CCBot
Disallow: /

User-agent: Bytespider
Disallow: /

User-agent: PetalBot
Disallow: /

User-agent: Amazonbot
Disallow: /
`;
    return new Response(robotsTxt, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
      },
    });
  }

  // Handle CORS preflight requests without ever reflecting '*' or arbitrary Origins
  if (request.method === 'OPTIONS') {
    const reqOrigin = request.headers.get('Origin');
    const oidcIssuer = getOidcIssuer(env);
    const allowCredentialedOrigin = Boolean(
      reqOrigin &&
      (reqOrigin === url.origin ||
        (oidcIssuer && reqOrigin === oidcIssuer) ||
        (isLoopbackRequest(url) && LOOPBACK_DEV_ORIGINS.has(reqOrigin))),
    );
    return new Response(null, {
      headers: {
        ...(allowCredentialedOrigin && reqOrigin
          ? {
              'Access-Control-Allow-Origin': reqOrigin,
              'Access-Control-Allow-Credentials': 'true',
              Vary: 'Origin',
            }
          : {}),
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers':
          'Content-Type, Authorization, X-Requested-With, Accept, Cache-Control',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  try {
    // Enforce Fetch Metadata + Origin CSRF protection on all state-mutating requests
    // (exempting server-to-server OIDC Back-Channel Logout authenticated by signed JWT)
    const isBackchannelLogout =
      path === '/api/auth/backchannel-logout' && request.method === 'POST';
    const isLogoutEndpoint =
      path === '/api/auth/logout' ||
      path === '/api/admin/logout' ||
      path === '/admin/logout';
    const isSilentLogout =
      isLogoutEndpoint &&
      (url.searchParams.get('silent') === '1' ||
        url.searchParams.get('frontchannel') === '1');
    const oidcIssuer = getOidcIssuer(env);
    const allowedMutationOrigins: string[] = [];
    if (isLoopbackRequest(url)) {
      allowedMutationOrigins.push(...LOOPBACK_DEV_ORIGINS);
    }
    if (isSilentLogout && oidcIssuer) {
      allowedMutationOrigins.push(oidcIssuer);
    }

    if (
      !isBackchannelLogout &&
      isCrossOriginMutatingRequest(request, url, {
        allowedOrigins: allowedMutationOrigins,
      })
    ) {
      return Response.json(
        { error: 'Forbidden: Cross-origin state mutation blocked.' },
        { status: 403 },
      );
    }

    if (
      (request.method === 'POST' ||
        request.method === 'PUT' ||
        request.method === 'PATCH') &&
      JSON_BODY_MUTATION_PATHS.has(path)
    ) {
      const contentType = (
        request.headers.get('Content-Type') || ''
      ).toLowerCase();
      if (!contentType.includes('application/json')) {
        return Response.json(
          {
            error:
              'Unsupported Media Type: Content-Type must be application/json.',
          },
          { status: 415 },
        );
      }
    }

    const sessionUser = await resolveSessionUser(request, env, ctx);

    // Rate-limit push test endpoint
    if (request.method === 'POST' && path === '/api/notifications/test') {
      const rl = checkWorkerRateLimit(
        'notifications-test',
        getRateLimitClientKey(request, sessionUser),
        5,
        60_000,
      );
      if (!rl.allowed) {
        return Response.json(
          {
            error:
              'Too many test notifications sent. Please wait before trying again.',
          },
          {
            status: 429,
            headers: { 'Retry-After': String(rl.retryAfterSec) },
          },
        );
      }
    } else if (
      request.method === 'POST' &&
      path === '/api/admin/verify-ownership/apply'
    ) {
      const rl = checkWorkerRateLimit(
        'verify-ownership-apply',
        getRateLimitClientKey(request, sessionUser),
        20,
        60_000,
      );
      if (!rl.allowed) {
        return Response.json(
          {
            error:
              'Too many ownership verification requests. Please wait before trying again.',
          },
          {
            status: 429,
            headers: { 'Retry-After': String(rl.retryAfterSec) },
          },
        );
      }
    }

    /**
     * READ-ONLY API ENDPOINTS (Edge-cacheable for anonymous callers, public profiles,
     * and user-scoped internal keys for authenticated sessions on non-loopback origins)
     */
    const isPublicCacheable =
      !sessionUser &&
      request.method === 'GET' &&
      (path === '/api/games' ||
        path === '/api/toys' ||
        path === '/api/platforms' ||
        (path.startsWith('/api/u/') && !path.endsWith('/collection-overlay')));

    const isUserEdgeCacheable =
      Boolean(sessionUser) &&
      !isLoopbackRequest(url) &&
      request.method === 'GET' &&
      (path === '/api/games' ||
        path === '/api/toys' ||
        path === '/api/platforms');

    const isNoCache =
      (url.searchParams.has('bust') ||
        url.searchParams.has('purge') ||
        url.searchParams.has('refresh') ||
        request.headers.get('x-cache-purge') === 'true') &&
      isAuthorizedAdmin(request, env, sessionUser);

    const edgeCache = await getEdgeCache();
    const normalizedCacheUrl = new URL(url.origin + path);
    if (
      path === '/api/games' ||
      (path.startsWith('/api/u/') && path.endsWith('/games'))
    ) {
      const plat =
        url.searchParams.get('platform') || url.searchParams.get('platform_id');
      if (plat) {
        normalizedCacheUrl.searchParams.set('platform_id', plat);
      }
    }
    if (sessionUser && path === '/api/games') {
      normalizedCacheUrl.searchParams.set('__uid', String(sessionUser.id));
      normalizedCacheUrl.searchParams.set(
        '__reg',
        sessionUser.homeRegion || DEFAULT_USER_HOME_REGION,
      );
      if (url.searchParams.get('include_unowned') === '1') {
        normalizedCacheUrl.searchParams.set('include_unowned', '1');
      }
    } else if (sessionUser && path === '/api/toys') {
      normalizedCacheUrl.searchParams.set('__uid', String(sessionUser.id));
    } else if (
      path.startsWith('/api/u/') &&
      path.endsWith('/games') &&
      url.searchParams.get('include_unowned') === '1'
    ) {
      normalizedCacheUrl.searchParams.set('include_unowned', '1');
    } else if (path === '/api/platforms') {
      normalizedCacheUrl.searchParams.set('__v', '3');
    }
    const cacheKey = new Request(normalizedCacheUrl.toString());
    if ((isPublicCacheable || isUserEdgeCacheable) && !isNoCache && edgeCache) {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        if (path === '/api/platforms') {
          return new Response(cached.body, {
            status: cached.status,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=0, must-revalidate',
            },
          });
        }
        if (sessionUser && (path === '/api/games' || path === '/api/toys')) {
          const cachedHeaders = new Headers({
            'Content-Type': 'application/json',
            'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          });
          const partialHdr = cached.headers.get(X_CATALOG_PARTIAL_HEADER);
          if (partialHdr) {
            cachedHeaders.set(X_CATALOG_PARTIAL_HEADER, partialHdr);
            const chunkSizeHdr = cached.headers.get(
              X_CATALOG_CHUNK_SIZE_HEADER,
            );
            if (chunkSizeHdr) {
              cachedHeaders.set(X_CATALOG_CHUNK_SIZE_HEADER, chunkSizeHdr);
            }
          }
          return new Response(cached.body, {
            status: cached.status,
            headers: cachedHeaders,
          });
        }
        return cached;
      }
    }

    const publicCacheHeaders = {
      'Content-Type': 'application/json',
      'Cache-Control':
        'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400',
    };
    const platformsCacheHeaders = {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=0, must-revalidate',
    };

    // Endpoint: GET /api/auth/me
    if (path === '/api/auth/me') {
      const privateHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, private',
      };
      const oidcIssuer = getOidcIssuer(env);
      const oidcClientId = getOidcClientId(env);
      const accountHubUrl = getAccountHubUrl(env);

      if (sessionUser) {
        const authCacheKey = new Request(
          `https://edge-cache.internal/auth-me/user:${sessionUser.id}`,
        );
        if (edgeCache && !isNoCache) {
          const cachedAuth = await edgeCache.match(authCacheKey);
          if (cachedAuth) {
            return new Response(cachedAuth.body, {
              status: cachedAuth.status,
              headers: privateHeaders,
            });
          }
        }

        const resolved = await resolveUserProfileWithFallback(env, sessionUser);
        if (resolved.profile) {
          const ignoredPlatformIds = Array.from(
            (await loadIgnoredPlatformsByUser(env, [resolved.profile.id])).get(
              resolved.profile.id,
            ) ?? [],
          ).sort((a, b) => a - b);
          const payload = {
            authenticated: true,
            oidcIssuer,
            oidcClientId,
            accountHubUrl,
            ...(resolved.degraded
              ? {
                  degraded: true,
                  degradedReason: resolved.degradedReason,
                  snapshotTimestamp: resolved.snapshotTimestamp,
                }
              : {}),
            user: toUserProfileResponsePayload(
              resolved.profile,
              sessionUser.role,
              ignoredPlatformIds,
            ),
          };
          const bodyJson = JSON.stringify(payload);
          if (!resolved.degraded && edgeCache) {
            await putEdgeCacheEntry(
              edgeCache,
              authCacheKey,
              new Response(bodyJson, {
                headers: {
                  'Content-Type': 'application/json',
                  'Cache-Control': 'public, max-age=300',
                },
              }),
              isNoCache,
            );
          }
          const responseHeaders =
            resolved.degradedReason === 'r2_backup'
              ? buildR2DegradedHeaders(
                  resolved.snapshotTimestamp,
                  privateHeaders,
                )
              : privateHeaders;
          return new Response(bodyJson, { headers: responseHeaders });
        }
      }

      return new Response(
        JSON.stringify({
          authenticated: false,
          oidcIssuer,
          oidcClientId,
          accountHubUrl,
          user: null,
        }),
        { headers: privateHeaders },
      );
    }

    // Endpoint: GET /api/user/regions
    else if (path === '/api/user/regions') {
      return Response.json(ALLOWED_HOME_REGIONS, {
        headers: { 'Cache-Control': 'public, max-age=86400' },
      });
    }

    // Endpoint: GET/PUT /api/user/profile
    else if (path === '/api/user/profile') {
      if (!sessionUser) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }

      if (request.method === 'GET') {
        const resolved = await resolveUserProfileWithFallback(env, sessionUser);
        if (!resolved.profile) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }

        const headers =
          resolved.degradedReason === 'r2_backup'
            ? buildR2DegradedHeaders(resolved.snapshotTimestamp, {
                'Cache-Control': 'private, no-cache, no-store',
              })
            : { 'Cache-Control': 'private, no-cache, no-store' };

        const ignoredPlatformIds = Array.from(
          (await loadIgnoredPlatformsByUser(env, [resolved.profile.id])).get(
            resolved.profile.id,
          ) ?? [],
        ).sort((a, b) => a - b);

        return Response.json(
          toUserProfileResponsePayload(
            resolved.profile,
            sessionUser.role,
            ignoredPlatformIds,
          ),
          { headers },
        );
      }

      if (request.method === 'PUT') {
        const body = (await request.json().catch(() => null)) as {
          isPublic?: boolean;
          homeRegion?: string;
          displayName?: unknown;
          bio?: unknown;
          autoTrackSeriesOnAdd?: boolean;
          autoSeekReleaseScope?: unknown;
          autoSeekRegionScope?: unknown;
          trackIndividualMedia?: boolean;
        } | null;

        if (!body || typeof body !== 'object') {
          return Response.json(
            { error: 'Invalid JSON payload' },
            { status: 400 },
          );
        }

        if (
          body.autoSeekReleaseScope !== undefined &&
          body.autoSeekReleaseScope !== 'one_per_game' &&
          body.autoSeekReleaseScope !== 'unique_media' &&
          body.autoSeekReleaseScope !== 'all_releases'
        ) {
          return Response.json(
            {
              error:
                "Invalid autoSeekReleaseScope: expected 'one_per_game', 'unique_media', or 'all_releases'",
            },
            { status: 400 },
          );
        }
        if (
          body.autoSeekRegionScope !== undefined &&
          body.autoSeekRegionScope !== 'home' &&
          body.autoSeekRegionScope !== 'any'
        ) {
          return Response.json(
            {
              error: "Invalid autoSeekRegionScope: expected 'home' or 'any'",
            },
            { status: 400 },
          );
        }

        if (
          body.displayName !== undefined &&
          body.displayName !== null &&
          typeof body.displayName !== 'string'
        ) {
          return Response.json(
            { error: 'displayName must be a string or null' },
            { status: 400 },
          );
        }

        if (
          body.bio !== undefined &&
          body.bio !== null &&
          typeof body.bio !== 'string'
        ) {
          return Response.json(
            { error: 'bio must be a string or null' },
            { status: 400 },
          );
        }

        let normalizedRegion: string | undefined = undefined;
        if (body.homeRegion !== undefined) {
          const matched = normalizeHomeRegion(body.homeRegion);
          if (!matched) {
            return Response.json(
              { error: `Invalid home region: ${body.homeRegion}` },
              { status: 400 },
            );
          }
          normalizedRegion = matched;
        }

        const updates: string[] = ['updated_at = CURRENT_TIMESTAMP'];
        const updateParams: unknown[] = [];

        if (body.isPublic !== undefined) {
          updates.push('is_public = ?');
          updateParams.push(body.isPublic ? 1 : 0);
        }
        if (normalizedRegion !== undefined) {
          updates.push('home_region = ?');
          updateParams.push(normalizedRegion);
        }
        if (body.displayName !== undefined) {
          updates.push('display_name = ?');
          updateParams.push(
            body.displayName ? body.displayName.trim().slice(0, 100) : null,
          );
        }
        if (body.bio !== undefined) {
          updates.push('bio = ?');
          updateParams.push(body.bio ? body.bio.trim().slice(0, 500) : null);
        }
        if (body.autoTrackSeriesOnAdd !== undefined) {
          updates.push('auto_track_series_on_add = ?');
          updateParams.push(body.autoTrackSeriesOnAdd ? 1 : 0);
        }
        if (body.autoSeekReleaseScope !== undefined) {
          updates.push('auto_seek_release_scope = ?');
          updateParams.push(
            normalizeAutoSeekReleaseScope(body.autoSeekReleaseScope),
          );
        }
        if (body.autoSeekRegionScope !== undefined) {
          updates.push('auto_seek_region_scope = ?');
          updateParams.push(
            normalizeAutoSeekRegionScope(body.autoSeekRegionScope),
          );
        }
        if (body.trackIndividualMedia !== undefined) {
          updates.push('track_individual_media = ?');
          updateParams.push(body.trackIndividualMedia ? 1 : 0);
        }

        updateParams.push(sessionUser.id);
        await env.DB.prepare(
          `UPDATE users SET ${updates.join(', ')} WHERE id = ?`,
        )
          .bind(...updateParams)
          .run();

        let profile: DbUserRow | null = null;
        try {
          profile = (await env.DB.prepare(
            "SELECT id, username, is_public, home_region, display_name, bio, COALESCE(auto_track_series_on_add, 1) as auto_track_series_on_add, COALESCE(auto_seek_release_scope, 'one_per_game') as auto_seek_release_scope, COALESCE(auto_seek_region_scope, 'home') as auto_seek_region_scope, COALESCE(track_individual_media, 0) as track_individual_media FROM users WHERE id = ?",
          )
            .bind(sessionUser.id)
            .first()) as DbUserRow | null;
        } catch {
          try {
            profile = (await env.DB.prepare(
              'SELECT id, username, is_public, home_region, display_name, bio, COALESCE(auto_track_series_on_add, 1) as auto_track_series_on_add, COALESCE(track_individual_media, 0) as track_individual_media FROM users WHERE id = ?',
            )
              .bind(sessionUser.id)
              .first()) as DbUserRow | null;
          } catch {
            profile = (await env.DB.prepare(
              'SELECT id, username, is_public, home_region, display_name, bio FROM users WHERE id = ?',
            )
              .bind(sessionUser.id)
              .first()) as DbUserRow | null;
          }
        }

        if (!profile) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }

        await invalidateEdgeApiCache(request.url, {
          userId: profile.id,
          username: profile.username,
          previousUsername: sessionUser.username,
        });
        await markDbDirty(env);

        const ignoredPlatformIds = Array.from(
          (await loadIgnoredPlatformsByUser(env, [profile.id])).get(
            profile.id,
          ) ?? [],
        ).sort((a, b) => a - b);

        const res = Response.json(
          toUserProfileResponsePayload(
            profile,
            sessionUser.role,
            ignoredPlatformIds,
          ),
        );

        // If homeRegion changed, re-mint session cookie
        if (normalizedRegion !== undefined) {
          const secret = getSessionSecret(env, url);
          if (secret) {
            const parsedDays = env.ADMIN_SESSION_DAYS
              ? parseInt(env.ADMIN_SESSION_DAYS, 10)
              : NaN;
            const validDays =
              !isNaN(parsedDays) && parsedDays > 0
                ? parsedDays
                : DOWNSTREAM_SESSION_DAYS;
            const revokedBeforeMs = await getUserSessionRevokedBeforeMs(
              env,
              profile.id,
            );
            const signNowMs = Math.max(Date.now(), revokedBeforeMs + 1);
            const updatedUser: SessionUser = {
              id: profile.id,
              username: profile.username,
              role: sessionUser.role,
              homeRegion: profile.home_region || 'USA',
            };
            const token = await signSession(
              updatedUser,
              secret,
              validDays,
              signNowMs,
            );
            const isSecure = isSecureOrigin(url);
            res.headers.set(
              'Set-Cookie',
              serializeSessionCookie(token, isSecure, validDays * 86400),
            );
          }
        }

        return res;
      }

      return Response.json({ error: 'Method not allowed' }, { status: 405 });
    }

    // Endpoint: GET/POST/DELETE /api/user/tracking-rules
    else if (path === '/api/user/tracking-rules') {
      if (!sessionUser) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }

      if (request.method === 'GET') {
        let rules: unknown[] = [];
        try {
          const res = await env.DB.prepare(
            `SELECT rule_type, match_value, match_value as target_value, target_status, region_scope, is_ignored, created_at
             FROM user_tracking_rules
             WHERE user_id = ?
             ORDER BY is_ignored ASC, rule_type ASC, match_value COLLATE NOCASE ASC`,
          )
            .bind(sessionUser.id)
            .all();
          rules = res.results || [];
        } catch {
          rules = [];
        }
        return Response.json(rules, {
          headers: { 'Cache-Control': 'private, no-cache, no-store' },
        });
      }

      if (request.method === 'POST') {
        const body = (await request.json().catch(() => null)) as {
          rule_type?: string;
          match_value?: string;
          target_value?: string;
          target_status?: number;
          region_scope?: string;
          is_ignored?: number | boolean;
          ignored_platform_ids?: unknown[];
          applyToExisting?: boolean;
          clearExistingSeeking?: boolean;
          clear_existing_seeking?: boolean;
        } | null;

        const shouldClearSeeking =
          body?.clearExistingSeeking === true ||
          body?.clear_existing_seeking === true;

        if (
          body?.rule_type === 'platform' &&
          Array.isArray(body.ignored_platform_ids)
        ) {
          const targetIgnoredIds = Array.from(
            new Set(
              body.ignored_platform_ids
                .map((v) => Number(v))
                .filter((v) => Number.isInteger(v) && v > 0),
            ),
          ).sort((a, b) => a - b);
          const targetSet = new Set<number>(targetIgnoredIds);
          const existingSet =
            (await loadIgnoredPlatformsByUser(env, [sessionUser.id])).get(
              sessionUser.id,
            ) ?? new Set<number>();

          const toRemove = Array.from(existingSet).filter(
            (id) => !targetSet.has(id),
          );
          const toAdd = targetIgnoredIds.filter((id) => !existingSet.has(id));

          let defaultRegionScope: 'home' | 'any' = 'home';
          if (toAdd.length > 0) {
            try {
              const prefRow = await env.DB.prepare(
                "SELECT COALESCE(auto_seek_region_scope, 'home') as auto_seek_region_scope FROM users WHERE id = ?",
              )
                .bind(sessionUser.id)
                .first<{ auto_seek_region_scope: string }>();
              defaultRegionScope = normalizeAutoSeekRegionScope(
                prefRow?.auto_seek_region_scope,
              );
            } catch {
              defaultRegionScope = 'home';
            }
          }

          const statements: D1PreparedStatement[] = [];
          for (const pid of toRemove) {
            statements.push(
              env.DB.prepare(
                `DELETE FROM user_tracking_rules
                 WHERE user_id = ? AND rule_type = 'platform' AND match_value = ? AND is_ignored = 1`,
              ).bind(sessionUser.id, String(pid)),
            );
          }
          for (const pid of toAdd) {
            statements.push(
              env.DB.prepare(
                `INSERT INTO user_tracking_rules (user_id, rule_type, match_value, target_status, region_scope, is_ignored)
                 VALUES (?, 'platform', ?, 2, ?, 1)
                 ON CONFLICT(user_id, rule_type, match_value) DO UPDATE SET
                   is_ignored = 1`,
              ).bind(sessionUser.id, String(pid), defaultRegionScope),
            );
          }

          if (statements.length > 0) {
            for (let i = 0; i < statements.length; i += 100) {
              await env.DB.batch(statements.slice(i, i + 100));
            }
          }

          let clearedCount = 0;
          if (shouldClearSeeking && toAdd.length > 0) {
            for (const pid of toAdd) {
              clearedCount += await clearSeekingReleasesForPlatform(
                env,
                sessionUser.id,
                pid,
              );
            }
          }

          if (statements.length > 0 || clearedCount > 0) {
            await invalidateEdgeApiCache(request.url, {
              userId: sessionUser.id,
              username: sessionUser.username,
            });
            await markDbDirty(env);
          }

          return Response.json({
            success: true,
            ignoredPlatformIds: targetIgnoredIds,
            clearedCount,
          });
        }

        const validRuleTypes = ['series', 'platform', 'toy_line', 'toy_series'];
        const rawMatchVal = body?.match_value ?? body?.target_value;
        if (
          !body ||
          !body.rule_type ||
          !validRuleTypes.includes(body.rule_type) ||
          !rawMatchVal ||
          !String(rawMatchVal).trim()
        ) {
          return Response.json(
            {
              error: 'Valid rule_type and non-empty match_value are required.',
            },
            { status: 400 },
          );
        }

        const ruleType = body.rule_type;
        const matchValue = String(rawMatchVal).trim();
        const targetStatus = body.target_status === 4 ? 4 : 2;
        let regionScope: 'home' | 'any';
        if (body.region_scope === 'any' || body.region_scope === 'home') {
          regionScope = body.region_scope;
        } else {
          try {
            const prefRow = await env.DB.prepare(
              "SELECT COALESCE(auto_seek_region_scope, 'home') as auto_seek_region_scope FROM users WHERE id = ?",
            )
              .bind(sessionUser.id)
              .first<{ auto_seek_region_scope: string }>();
            regionScope = normalizeAutoSeekRegionScope(
              prefRow?.auto_seek_region_scope,
            );
          } catch {
            regionScope = 'home';
          }
        }
        const isIgnored = body.is_ignored ? 1 : 0;

        await env.DB.prepare(
          `INSERT INTO user_tracking_rules (user_id, rule_type, match_value, target_status, region_scope, is_ignored)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, rule_type, match_value) DO UPDATE SET
             target_status = excluded.target_status,
             region_scope = excluded.region_scope,
             is_ignored = excluded.is_ignored`,
        )
          .bind(
            sessionUser.id,
            ruleType,
            matchValue,
            targetStatus,
            regionScope,
            isIgnored,
          )
          .run();

        let autoAddedCount = 0;
        let clearedCount = 0;

        if (
          isIgnored === 0 &&
          body.applyToExisting !== false &&
          ruleType === 'series'
        ) {
          const res = await applyReactiveSeriesAutoTracking(
            env,
            sessionUser.id,
            0,
            matchValue,
          );
          autoAddedCount = res.autoAddedCount;
        } else if (isIgnored === 1 && shouldClearSeeking) {
          if (ruleType === 'series') {
            clearedCount = await clearSeekingReleasesForSeries(
              env,
              sessionUser.id,
              matchValue,
            );
          } else if (ruleType === 'platform') {
            const pid = Number(matchValue);
            if (Number.isInteger(pid) && pid > 0) {
              clearedCount = await clearSeekingReleasesForPlatform(
                env,
                sessionUser.id,
                pid,
              );
            }
          }
        }

        await invalidateEdgeApiCache(request.url, {
          userId: sessionUser.id,
          username: sessionUser.username,
        });
        await markDbDirty(env);

        return Response.json({
          success: true,
          rule: {
            rule_type: ruleType,
            match_value: matchValue,
            target_value: matchValue,
            target_status: targetStatus,
            region_scope: regionScope,
            is_ignored: isIgnored,
          },
          autoAddedCount,
          clearedCount,
        });
      }

      if (request.method === 'DELETE') {
        const ruleType = (url.searchParams.get('rule_type') || '').trim();
        const matchValue = (
          url.searchParams.get('match_value') ||
          url.searchParams.get('target_value') ||
          ''
        ).trim();
        const clearParam = (
          url.searchParams.get('clear_existing_seeking') ||
          url.searchParams.get('clearExistingSeeking') ||
          ''
        )
          .trim()
          .toLowerCase();
        const shouldClearSeeking = clearParam === '1' || clearParam === 'true';

        if (!ruleType || !matchValue) {
          return Response.json(
            { error: 'rule_type and match_value query params are required.' },
            { status: 400 },
          );
        }

        await env.DB.prepare(
          `DELETE FROM user_tracking_rules
           WHERE user_id = ? AND rule_type = ? AND match_value = ?`,
        )
          .bind(sessionUser.id, ruleType, matchValue)
          .run();

        let clearedCount = 0;
        if (shouldClearSeeking) {
          if (ruleType === 'series') {
            clearedCount = await clearSeekingReleasesForSeries(
              env,
              sessionUser.id,
              matchValue,
            );
          } else if (ruleType === 'platform') {
            const pid = Number(matchValue);
            if (Number.isInteger(pid) && pid > 0) {
              clearedCount = await clearSeekingReleasesForPlatform(
                env,
                sessionUser.id,
                pid,
              );
            }
          }
        }

        await invalidateEdgeApiCache(request.url, {
          userId: sessionUser.id,
          username: sessionUser.username,
        });
        await markDbDirty(env);
        return Response.json({ success: true, clearedCount });
      }

      return Response.json({ error: 'Method not allowed' }, { status: 405 });
    }

    // Endpoint: GET/POST /api/admin/plan-tier
    else if (path === '/api/admin/plan-tier') {
      if (!isAuthorizedAdmin(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403 },
        );
      }

      if (request.method === 'GET') {
        const tier = await resolveWorkerPlanTier(env);
        return Response.json(
          { tier },
          { headers: { 'Cache-Control': 'private, no-cache, no-store' } },
        );
      }

      if (request.method === 'POST') {
        const body = (await request.json().catch(() => null)) as {
          tier?: string;
        } | null;
        if (body?.tier !== 'paid' && body?.tier !== 'free') {
          return Response.json(
            { error: "Invalid tier: expected 'paid' or 'free'." },
            { status: 400 },
          );
        }
        const nextTier: WorkerPlanTier = body.tier;
        const updatedAt = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
          .bind(WORKER_PLAN_TIER_KEY, nextTier, updatedAt)
          .run();
        return Response.json({
          success: true,
          tier: nextTier,
          updatedAt,
        });
      }

      return Response.json({ error: 'Method not allowed' }, { status: 405 });
    }

    // Endpoint: GET/POST /api/admin/catalog-seed
    else if (path === '/api/admin/catalog-seed') {
      if (!isAuthorizedAdmin(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403 },
        );
      }

      if (request.method === 'GET') {
        const status = await getBroadCatalogSeedStatus(env);
        return Response.json(status, {
          headers: { 'Cache-Control': 'private, no-cache, no-store' },
        });
      }

      if (request.method === 'POST') {
        const body = (await request.json().catch(() => null)) as {
          runBatchNow?: boolean;
          runRollingRefreshNow?: boolean;
          runUnmatchedIgdbRetryNow?: boolean;
          runNsCollectorsNow?: boolean;
          runRetailPreOrdersNow?: boolean;
          runPs5DbNow?: boolean;
          runSerialStationNow?: boolean;
          runWorkerDatsNow?: boolean;
          workerDatsMode?: 'active' | 'retro' | 'all';
          workerDatsSlugs?: string[];
          recomputeCoverageNow?: boolean;
          runBackupNow?: boolean;
        } | null;

        let batchResult: unknown = undefined;
        let rollingResult: unknown = undefined;
        let unmatchedRetryResult: unknown = undefined;
        let nsCollectorsResult: unknown = undefined;
        let retailPreOrdersResult: unknown = undefined;
        let ps5DbResult: unknown = undefined;
        let serialStationResult: unknown = undefined;
        let workerDatsResult: unknown = undefined;
        let coverageResult: unknown = undefined;
        let backupResult: unknown = undefined;
        if (body?.runBatchNow) {
          batchResult = await syncWorkerBroadCatalogPopulation(env);
          await invalidateEdgeApiCache(request.url, {
            invalidateCatalog: true,
          });
        }
        if (body?.runRollingRefreshNow) {
          rollingResult = await syncWorkerIgdbSeriesAndCanonical(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runUnmatchedIgdbRetryNow) {
          unmatchedRetryResult = await syncWorkerUnmatchedIgdbRetry(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runNsCollectorsNow) {
          nsCollectorsResult = await syncWorkerNsCollectors(env);
          await invalidateEdgeApiCache(request.url, {
            invalidateCatalog: true,
          });
        }
        if (body?.runRetailPreOrdersNow) {
          retailPreOrdersResult = await syncWorkerRetailPreOrders(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runPs5DbNow) {
          ps5DbResult = await syncWorkerPs5Db(env);
          await invalidateEdgeApiCache(request.url, {
            invalidateCatalog: true,
          });
        }
        if (body?.runSerialStationNow) {
          serialStationResult = await syncWorkerSerialStation(env, {
            force: true,
          });
          await invalidateEdgeApiCache(request.url, {
            invalidateCatalog: true,
          });
        }
        if (body?.runWorkerDatsNow) {
          const validMode =
            body.workerDatsMode === 'retro' || body.workerDatsMode === 'all'
              ? body.workerDatsMode
              : 'active';
          const targetSlugs = Array.isArray(body.workerDatsSlugs)
            ? body.workerDatsSlugs.filter(
                (s): s is string =>
                  typeof s === 'string' && s.trim().length > 0,
              )
            : undefined;
          workerDatsResult = await syncWorkerDats(env, {
            force: true,
            mode: validMode,
            ...(targetSlugs && targetSlugs.length > 0 ? { targetSlugs } : {}),
          });
          await invalidateEdgeApiCache(request.url, {
            invalidateCatalog: true,
          });
        }
        if (body?.recomputeCoverageNow) {
          coverageResult = await recomputeCatalogCoverageStats(env);
        }
        if (body?.runBackupNow) {
          backupResult = await performScheduledBackup(env, false, false);
        }

        const status = await getBroadCatalogSeedStatus(env);
        return Response.json({
          success: true,
          status,
          batchResult,
          rollingResult,
          unmatchedRetryResult,
          nsCollectorsResult,
          retailPreOrdersResult,
          ps5DbResult,
          serialStationResult,
          workerDatsResult,
          coverageResult,
          backupResult,
        });
      }

      return Response.json({ error: 'Method not allowed' }, { status: 405 });
    }

    // Endpoint: GET /api/catalog/games (?manifest=1 or ?chunk=<idx>&v=<version>)
    else if (request.method === 'GET' && path === '/api/catalog/games') {
      if (url.searchParams.get('manifest') === '1') {
        const manifestCacheKey = new Request(`${url.origin}${path}?manifest=1`);
        if (edgeCache && !isNoCache) {
          const cached = await edgeCache.match(manifestCacheKey);
          if (cached) {
            const hitHeaders = new Headers(cached.headers);
            hitHeaders.set('X-Cache-Status', 'HIT');
            if (!hitHeaders.has(X_CATALOG_SOURCE_HEADER)) {
              hitHeaders.set(X_CATALOG_SOURCE_HEADER, 'd1-edge-cache');
            }
            return new Response(cached.body, {
              status: cached.status,
              statusText: cached.statusText,
              headers: hitHeaders,
            });
          }
        }
        const manifest = await resolveCatalogManifest(env);
        if (manifest) {
          const manifestRes = Response.json(manifest, {
            headers: {
              'Cache-Control':
                'public, max-age=60, s-maxage=300, stale-while-revalidate=86400',
              [X_CATALOG_SOURCE_HEADER]: manifest.source || 'd1-edge-cache',
              'X-Cache-Status': 'MISS',
            },
          });
          if (edgeCache) {
            await putEdgeCacheEntry(
              edgeCache,
              manifestCacheKey,
              manifestRes,
              isNoCache,
              true,
            );
          }
          return manifestRes;
        }
        return buildD1QuotaExceededResponse();
      }

      const rawChunk = url.searchParams.get('chunk') ?? '0';
      const chunkIndex = Number(rawChunk);
      if (
        !Number.isInteger(chunkIndex) ||
        chunkIndex < 0 ||
        chunkIndex > 1000
      ) {
        return Response.json(
          { error: 'Invalid chunk index parameter.' },
          { status: 400 },
        );
      }

      const versionParam = url.searchParams.get('v') || 'latest';
      const chunkCacheUrl = new URL(`${url.origin}${path}`);
      chunkCacheUrl.searchParams.set('chunk', String(chunkIndex));
      chunkCacheUrl.searchParams.set('v', versionParam);
      const chunkCacheKey = new Request(chunkCacheUrl.toString());

      const immutableCatalogHeaders = {
        'Content-Type': 'application/json',
        'Cache-Control':
          'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800, immutable',
        [X_CATALOG_SOURCE_HEADER]: 'd1-edge-cache',
        'X-Cache-Status': 'MISS',
      };
      const shortCatalogHeaders = {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=60, s-maxage=60',
        [X_CATALOG_SOURCE_HEADER]: 'd1-edge-cache',
        'X-Cache-Status': 'MISS',
      };

      if (edgeCache && !isNoCache) {
        const cached = await edgeCache.match(chunkCacheKey);
        if (cached) {
          const hitHeaders = new Headers(cached.headers);
          hitHeaders.set('X-Cache-Status', 'HIT');
          if (!hitHeaders.has(X_CATALOG_SOURCE_HEADER)) {
            hitHeaders.set(X_CATALOG_SOURCE_HEADER, 'd1-edge-cache');
          }
          return new Response(cached.body, {
            status: cached.status,
            statusText: cached.statusText,
            headers: hitHeaders,
          });
        }
      }

      const activeManifest = await resolveCatalogManifest(env).catch(
        () => null,
      );

      if (activeManifest) {
        try {
          let rows: Array<Record<string, unknown>> = [];
          if (
            Array.isArray(activeManifest.chunkBounds) &&
            activeManifest.chunkBounds.length >= 2
          ) {
            if (chunkIndex < activeManifest.chunkCount) {
              const startStableId = activeManifest.chunkBounds[chunkIndex] ?? 0;
              const endStableId =
                activeManifest.chunkBounds[chunkIndex + 1] ??
                activeManifest.maxStableId;
              if (endStableId > startStableId) {
                const { results } = await env.DB.prepare(
                  buildCatalogGamesChunkQuery(),
                )
                  .bind(startStableId, endStableId)
                  .all();
                rows = (results as Array<Record<string, unknown>>) || [];
              }
            }
          } else {
            let startStableId = 0;
            if (chunkIndex > 0) {
              const startBoundRow = await env.DB.prepare(
                CATALOG_GAMES_CHUNK_BOUND_QUERY,
              )
                .bind(0, chunkIndex * CATALOG_GAMES_PER_CHUNK)
                .first<{ end_stable_id?: number }>();
              startStableId = Number(startBoundRow?.end_stable_id ?? 0);
            }
            if (chunkIndex === 0 || startStableId > 0) {
              const endBoundRow = await env.DB.prepare(
                CATALOG_GAMES_CHUNK_BOUND_QUERY,
              )
                .bind(startStableId, CATALOG_GAMES_PER_CHUNK)
                .first<{ end_stable_id?: number }>();
              const endStableId = Number(endBoundRow?.end_stable_id ?? 0);
              if (endStableId > startStableId) {
                const { results } = await env.DB.prepare(
                  buildCatalogGamesChunkQuery(),
                )
                  .bind(startStableId, endStableId)
                  .all();
                rows = (results as Array<Record<string, unknown>>) || [];
              }
            }
          }

          if (rows.length > 0) {
            postProcessGameListRows(rows, DEFAULT_USER_HOME_REGION);
          }

          const isVersionMatched =
            versionParam !== 'latest' &&
            versionParam === activeManifest.version;
          const d1Res = new Response(JSON.stringify(rows), {
            headers: isVersionMatched
              ? immutableCatalogHeaders
              : shortCatalogHeaders,
          });
          if (edgeCache && isVersionMatched) {
            await putEdgeCacheEntry(
              edgeCache,
              chunkCacheKey,
              d1Res,
              isNoCache,
              true,
            );
          }
          return d1Res;
        } catch {
          // Fall through to 503 D1 outage response
        }
      }

      return buildD1QuotaExceededResponse();
    }

    // Endpoint: GET /api/catalog/toys
    else if (request.method === 'GET' && path === '/api/catalog/toys') {
      const versionParam = url.searchParams.get('v') || 'latest';
      const isImmutableVersion = versionParam !== 'latest';
      const toyCacheUrl = new URL(`${url.origin}${path}`);
      toyCacheUrl.searchParams.set('v', versionParam);
      const toyCacheKey = new Request(toyCacheUrl.toString());
      const immutableCatalogHeaders = {
        'Content-Type': 'application/json',
        'Cache-Control': isImmutableVersion
          ? 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800, immutable'
          : 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600',
        [X_CATALOG_SOURCE_HEADER]: 'd1-edge-cache',
        'X-Cache-Status': 'MISS',
      };

      if (edgeCache && !isNoCache) {
        const cached = await edgeCache.match(toyCacheKey);
        if (cached) {
          const hitHeaders = new Headers(cached.headers);
          hitHeaders.set('X-Cache-Status', 'HIT');
          if (!hitHeaders.has(X_CATALOG_SOURCE_HEADER)) {
            hitHeaders.set(X_CATALOG_SOURCE_HEADER, 'd1-edge-cache');
          }
          return new Response(cached.body, {
            status: cached.status,
            statusText: cached.statusText,
            headers: hitHeaders,
          });
        }
      }

      try {
        const { results } = await env.DB.prepare(
          buildToysListQuery(null),
        ).all();
        const rows = (results as Array<Record<string, unknown>>) || [];
        if (rows.length > 0) {
          postProcessToyListRows(rows, DEFAULT_USER_HOME_REGION);
        }
        const d1Res = new Response(JSON.stringify(rows), {
          headers: immutableCatalogHeaders,
        });
        if (edgeCache) {
          await putEdgeCacheEntry(
            edgeCache,
            toyCacheKey,
            d1Res,
            isNoCache,
            isImmutableVersion,
          );
        }
        return d1Res;
      } catch {
        const snapshot = await loadToysSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const rows = buildToysListFromSnapshot(
          snapshot,
          null,
          DEFAULT_USER_HOME_REGION,
        );
        return new Response(JSON.stringify(rows), {
          headers: buildR2DegradedHeaders(snapshot.timestamp, {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, no-cache, no-store, must-revalidate',
            [X_CATALOG_SOURCE_HEADER]: 'r2-backup',
          }),
        });
      }
    }

    // Endpoint: GET /api/user/collection-overlay
    else if (
      request.method === 'GET' &&
      path === '/api/user/collection-overlay'
    ) {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      const rawSince = url.searchParams.get('since_stable_id');
      const sinceStableId = rawSince !== null ? Number(rawSince) : null;
      const userId = sessionUser ? sessionUser.id : null;
      const effectiveHomeRegion = sessionUser
        ? sessionUser.homeRegion
        : DEFAULT_USER_HOME_REGION;

      try {
        const payload = await buildCollectionOverlayPayload(
          env,
          userId,
          effectiveHomeRegion,
          sinceStableId,
          edgeCache,
        );
        return Response.json(payload, { headers: privateHeaders });
      } catch {
        const snapshot = await loadOverlaySnapshotForFallback(
          env.BACKUP_BUCKET,
        );
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const r2Ugr =
          userId !== null
            ? (snapshot.tables?.['user_game_releases'] || []).filter(
                (r) => Number(r['user_id']) === userId,
              )
            : [];
        const r2Ug =
          userId !== null
            ? (snapshot.tables?.['user_games'] || []).filter(
                (g) => Number(g['user_id']) === userId,
              )
            : [];
        const r2Ut =
          userId !== null
            ? (snapshot.tables?.['user_toys'] || []).filter(
                (t) => Number(t['user_id']) === userId,
              )
            : [];
        return Response.json(
          {
            version: snapshot.timestamp || '',
            timestamp: snapshot.timestamp || '',
            maxStableId: 0,
            ugr: r2Ugr,
            ug: r2Ug,
            ut: r2Ut,
            deltaGames: [],
          },
          {
            headers: buildR2DegradedHeaders(snapshot.timestamp, privateHeaders),
          },
        );
      }
    }

    // Endpoint: GET /api/u/:username/collection-overlay
    else if (
      request.method === 'GET' &&
      path.startsWith('/api/u/') &&
      path.endsWith('/collection-overlay')
    ) {
      const parts = path.split('/');
      const username = decodeURIComponent(parts[3] || '').trim();
      const rawSince = url.searchParams.get('since_stable_id');
      const sinceStableId = rawSince !== null ? Number(rawSince) : null;

      try {
        const user = (await env.DB.prepare(
          'SELECT id, username, home_region, is_public FROM users WHERE username = ? COLLATE NOCASE',
        )
          .bind(username)
          .first()) as {
          id: number;
          username: string;
          home_region: string | null;
          is_public: number;
        } | null;

        if (
          !user ||
          (!user.is_public && (!sessionUser || sessionUser.id !== user.id))
        ) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }

        const payload = await buildCollectionOverlayPayload(
          env,
          user.id,
          user.home_region || DEFAULT_USER_HOME_REGION,
          sinceStableId,
          edgeCache,
        );
        return Response.json(payload, {
          headers: {
            'Cache-Control': user.is_public
              ? 'public, max-age=60, s-maxage=60'
              : 'private, no-cache, no-store, must-revalidate',
          },
        });
      } catch {
        const snapshot = await loadOverlaySnapshotForFallback(
          env.BACKUP_BUCKET,
        );
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const user = resolvePublicUserFromSnapshot(snapshot, username);
        if (
          !user ||
          (!user.is_public && (!sessionUser || sessionUser.id !== user.id))
        ) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }
        const r2Ugr = (snapshot.tables?.['user_game_releases'] || []).filter(
          (r) => Number(r['user_id']) === user.id,
        );
        const r2Ug = (snapshot.tables?.['user_games'] || []).filter(
          (g) => Number(g['user_id']) === user.id,
        );
        const r2Ut = (snapshot.tables?.['user_toys'] || []).filter(
          (t) => Number(t['user_id']) === user.id,
        );
        return Response.json(
          {
            version: snapshot.timestamp || '',
            timestamp: snapshot.timestamp || '',
            maxStableId: 0,
            ugr: r2Ugr,
            ug: r2Ug,
            ut: r2Ut,
            deltaGames: [],
          },
          {
            headers: buildR2DegradedHeaders(snapshot.timestamp, {
              'Cache-Control': 'private, no-cache, no-store, must-revalidate',
            }),
          },
        );
      }
    }

    // Endpoint: GET /api/u/:username/games
    else if (path.startsWith('/api/u/') && path.endsWith('/games')) {
      const parts = path.split('/');
      const username = decodeURIComponent(parts[3] || '').trim();
      const platformId =
        url.searchParams.get('platform') || url.searchParams.get('platform_id');
      const includeUnowned = url.searchParams.get('include_unowned') === '1';

      try {
        const user = (await env.DB.prepare(
          'SELECT id, username, home_region, is_public FROM users WHERE username = ? COLLATE NOCASE',
        )
          .bind(username)
          .first()) as {
          id: number;
          username: string;
          home_region: string | null;
          is_public: number;
        } | null;

        if (
          !user ||
          (!user.is_public && (!sessionUser || sessionUser.id !== user.id))
        ) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }

        const homeRegion = user.home_region || 'USA';
        const { rows: results, isPartial } = await executeGamesListQuery(
          env.DB,
          user.id,
          homeRegion,
          platformId,
          includeUnowned,
        );

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'Cache-Control': user.is_public
            ? 'public, max-age=60, s-maxage=60'
            : 'private, no-cache, no-store, must-revalidate',
        };
        if (isPartial) {
          headers[X_CATALOG_PARTIAL_HEADER] = '1';
          headers[X_CATALOG_CHUNK_SIZE_HEADER] = String(
            CATALOG_GAMES_CHUNK_SIZE,
          );
        }
        const res = Response.json(results, { headers });
        if (user.is_public && isPublicCacheable && edgeCache) {
          await putEdgeCacheEntry(edgeCache, cacheKey, res, isNoCache);
        }
        return res;
      } catch {
        const snapshot = await loadGamesSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const user = resolvePublicUserFromSnapshot(snapshot, username);
        if (
          !user ||
          (!user.is_public && (!sessionUser || sessionUser.id !== user.id))
        ) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }
        const rows = buildGamesListFromSnapshot(
          snapshot,
          user.id,
          user.home_region || DEFAULT_USER_HOME_REGION,
          platformId,
        );
        return Response.json(rows, {
          headers: buildR2DegradedHeaders(snapshot.timestamp, {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, no-cache, no-store, must-revalidate',
            [X_CATALOG_PARTIAL_HEADER]: '1',
            [X_CATALOG_CHUNK_SIZE_HEADER]: String(CATALOG_GAMES_CHUNK_SIZE),
          }),
        });
      }
    }

    // Endpoint: GET /api/u/:username/toys
    else if (path.startsWith('/api/u/') && path.endsWith('/toys')) {
      const parts = path.split('/');
      const username = decodeURIComponent(parts[3] || '').trim();
      try {
        const user = (await env.DB.prepare(
          'SELECT id, username, home_region, is_public FROM users WHERE username = ? COLLATE NOCASE',
        )
          .bind(username)
          .first()) as {
          id: number;
          username: string;
          home_region?: string | null;
          is_public: number;
        } | null;

        if (
          !user ||
          (!user.is_public && (!sessionUser || sessionUser.id !== user.id))
        ) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }

        const homeRegion = user.home_region || 'USA';
        const results = await executeToysListWithR2Catalog(
          env,
          user.id,
          homeRegion,
        );

        const res = Response.json(results || [], {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': user.is_public
              ? 'public, max-age=60, s-maxage=60'
              : 'private, no-cache, no-store, must-revalidate',
          },
        });
        if (user.is_public && isPublicCacheable && edgeCache) {
          await putEdgeCacheEntry(edgeCache, cacheKey, res, isNoCache);
        }
        return res;
      } catch {
        const snapshot = await loadToysSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const user = resolvePublicUserFromSnapshot(snapshot, username);
        if (
          !user ||
          (!user.is_public && (!sessionUser || sessionUser.id !== user.id))
        ) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }
        const rows = buildToysListFromSnapshot(
          snapshot,
          user.id,
          user.home_region || DEFAULT_USER_HOME_REGION,
        );
        return Response.json(rows, {
          headers: buildR2DegradedHeaders(snapshot.timestamp, {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          }),
        });
      }
    }

    // Endpoint: GET /api/u/:username
    else if (path.startsWith('/api/u/') && !path.slice(7).includes('/')) {
      const username = decodeURIComponent(path.slice(7)).trim();
      try {
        const user = (await env.DB.prepare(
          'SELECT id, username, display_name, bio, home_region, is_public FROM users WHERE username = ? COLLATE NOCASE',
        )
          .bind(username)
          .first()) as {
          id: number;
          username: string;
          display_name: string | null;
          bio: string | null;
          home_region: string | null;
          is_public: number;
        } | null;

        if (
          !user ||
          (!user.is_public && (!sessionUser || sessionUser.id !== user.id))
        ) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }

        const res = Response.json(
          {
            username: user.username,
            displayName: user.display_name,
            bio: user.bio,
            homeRegion: user.home_region || 'USA',
          },
          {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': user.is_public
                ? 'public, max-age=60, s-maxage=60'
                : 'private, no-cache, no-store, must-revalidate',
            },
          },
        );
        if (user.is_public && isPublicCacheable && edgeCache) {
          await putEdgeCacheEntry(edgeCache, cacheKey, res, isNoCache);
        }
        return res;
      } catch {
        const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const user = resolvePublicUserFromSnapshot(snapshot, username);
        if (
          !user ||
          (!user.is_public && (!sessionUser || sessionUser.id !== user.id))
        ) {
          return Response.json({ error: 'User not found' }, { status: 404 });
        }
        return Response.json(
          {
            username: user.username,
            displayName: user.display_name,
            bio: user.bio,
            homeRegion: user.home_region || 'USA',
          },
          {
            headers: buildR2DegradedHeaders(snapshot.timestamp, {
              'Content-Type': 'application/json',
              'Cache-Control': 'private, no-cache, no-store, must-revalidate',
            }),
          },
        );
      }
    }

    // Endpoint: GET /api/games
    else if (path === '/api/games') {
      const platformId =
        url.searchParams.get('platform') || url.searchParams.get('platform_id');
      const includeUnowned = url.searchParams.get('include_unowned') === '1';
      const userId = sessionUser ? sessionUser.id : null;
      const effectiveHomeRegion = sessionUser
        ? sessionUser.homeRegion
        : DEFAULT_USER_HOME_REGION;

      try {
        const { rows: results, isPartial } = await executeGamesListQuery(
          env.DB,
          userId,
          effectiveHomeRegion,
          platformId,
          includeUnowned,
        );
        const bodyJson = JSON.stringify(results);
        const partialHeaders: Record<string, string> = isPartial
          ? {
              [X_CATALOG_PARTIAL_HEADER]: '1',
              [X_CATALOG_CHUNK_SIZE_HEADER]: String(CATALOG_GAMES_CHUNK_SIZE),
            }
          : {};
        const cacheableRes = new Response(bodyJson, {
          headers: {
            ...publicCacheHeaders,
            ...partialHeaders,
          },
        });
        if ((isPublicCacheable || isUserEdgeCacheable) && edgeCache) {
          await putEdgeCacheEntry(edgeCache, cacheKey, cacheableRes, isNoCache);
        }
        if (sessionUser) {
          return new Response(bodyJson, {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'private, no-cache, no-store, must-revalidate',
              ...partialHeaders,
            },
          });
        }
        return cacheableRes;
      } catch {
        const snapshot = await loadGamesSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const rows = buildGamesListFromSnapshot(
          snapshot,
          userId,
          effectiveHomeRegion,
          platformId,
        );
        return new Response(JSON.stringify(rows), {
          headers: buildR2DegradedHeaders(snapshot.timestamp, {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, no-cache, no-store, must-revalidate',
            [X_CATALOG_PARTIAL_HEADER]: '1',
            [X_CATALOG_CHUNK_SIZE_HEADER]: String(CATALOG_GAMES_CHUNK_SIZE),
          }),
        });
      }
    }

    // Endpoint: GET /api/games/:id
    else if (path.startsWith('/api/games/')) {
      const id = path.split('/').pop() || '';
      const releaseId = (url.searchParams.get('release') || '').trim() || null;
      const userId = sessionUser ? sessionUser.id : null;
      const effectiveHomeRegion = sessionUser
        ? sessionUser.homeRegion
        : DEFAULT_USER_HOME_REGION;

      try {
        const query = buildGameDetailQuery(userId);
        const params = getGameDetailQueryParams(id, userId, releaseId);
        const game = (await env.DB.prepare(query)
          .bind(...params)
          .first()) as DbGame | null;

        if (!game)
          return Response.json({ error: 'Not found' }, { status: 404 });

        const targetKey = getRomGroupingKey(game.rom_name);
        const isMulti = targetKey.startsWith('multi:');
        const releaseParams = userId
          ? isMulti
            ? [userId, game.stable_id]
            : [userId, game.stable_id, game.region]
          : isMulti
            ? [game.stable_id]
            : [game.stable_id, game.region];
        const releaseQuery = buildGameReleasesByGameIdQuery(userId, isMulti);
        const { results } = await env.DB.prepare(releaseQuery)
          .bind(...releaseParams)
          .all();
        const typedResults = (results || []) as Array<
          Record<string, unknown> & {
            id?: string;
            rom_name?: string | null;
            region?: string | null;
            variants?: string | null;
          }
        >;

        applyGameDetailReleasePartitionAndTitles(
          game,
          typedResults,
          effectiveHomeRegion,
        );

        if (game.platform_id) {
          const candidateReleases: CompanionDiscCandidateRow[] = [];
          const seenCandidateIds = new Set<string>();

          const companionGameIdQuery =
            buildTargetedCompanionByGameIdQuery(userId);
          const companionTitleQuery =
            buildTargetedCompanionByTitleQuery(userId);

          // 1. Target companion releases by rom_crc across all releases in this game in a single batch query
          const releasesToCheck =
            game.releases && game.releases.length > 0 ? game.releases : [game];
          const primaryReleaseIds = new Set<string>();
          const distinctCrcs: string[] = [];
          const seenCrcs = new Set<string>();
          for (const rel of releasesToCheck) {
            const relId = (rel['id'] as string | null) || null;
            if (relId) primaryReleaseIds.add(relId);
            const relCrc = (rel['rom_crc'] as string | null)?.trim() || '';
            if (relCrc && !seenCrcs.has(relCrc)) {
              seenCrcs.add(relCrc);
              distinctCrcs.push(relCrc);
            }
          }
          if (distinctCrcs.length > 0) {
            const companionCrcBatchQuery =
              buildTargetedCompanionByCrcBatchQuery(
                userId,
                distinctCrcs.length,
              );
            const bindParams = userId
              ? [userId, ...distinctCrcs]
              : [...distinctCrcs];
            const { results: crcRows } = await env.DB.prepare(
              companionCrcBatchQuery,
            )
              .bind(...bindParams)
              .all();
            for (const r of (crcRows ||
              []) as unknown as CompanionDiscCandidateRow[]) {
              if (!primaryReleaseIds.has(r.id) && !seenCandidateIds.has(r.id)) {
                seenCandidateIds.add(r.id);
                candidateReleases.push(r);
              }
            }
          }

          // 2. Target companion releases by related game IDs (e.g. Superseded pairs)
          const relatedIds = getRelatedGameIdsForCompanion(game);
          for (const relStableId of relatedIds) {
            const bindParams = userId ? [userId, relStableId] : [relStableId];
            const { results: idRows } = await env.DB.prepare(
              companionGameIdQuery,
            )
              .bind(...bindParams)
              .all();
            for (const r of (idRows ||
              []) as unknown as CompanionDiscCandidateRow[]) {
              if (!seenCandidateIds.has(r.id)) {
                seenCandidateIds.add(r.id);
                candidateReleases.push(r);
              }
            }
          }

          // 3. Target companion releases by related game titles (e.g. Box sets and standalone counterparts)
          const relatedTitles = getRelatedGameTitlesForCompanion(game);
          for (const title of relatedTitles) {
            const bindParams = userId
              ? [userId, game.platform_id, title]
              : [game.platform_id, title];
            const { results: titleRows } = await env.DB.prepare(
              companionTitleQuery,
            )
              .bind(...bindParams)
              .all();
            for (const r of (titleRows ||
              []) as unknown as CompanionDiscCandidateRow[]) {
              if (!seenCandidateIds.has(r.id)) {
                seenCandidateIds.add(r.id);
                candidateReleases.push(r);
              }
            }
          }

          // 4. Target Category B version_parent parent/child companions via indexed IGDB / version_parent / title / series queries
          const parentIgdbId =
            game.version_parent_igdb_id ??
            parseGameMetadataOnce(game.metadata_json)?.version_parent_igdb_id ??
            null;
          if (parentIgdbId) {
            try {
              const parentQuery = buildTargetedCompanionByIgdbIdQuery(userId);
              const parentParams = userId
                ? [userId, parentIgdbId, game.platform_id]
                : [parentIgdbId, game.platform_id];
              const { results: parentRows } = await env.DB.prepare(parentQuery)
                .bind(...parentParams)
                .all();
              for (const r of (parentRows ||
                []) as unknown as CompanionDiscCandidateRow[]) {
                if (!seenCandidateIds.has(r.id)) {
                  seenCandidateIds.add(r.id);
                  candidateReleases.push(r);
                }
              }
            } catch {
              // Minimal test schemas may omit igdb_id/metadata_json columns
            }
          }

          const selfIgdbId = game.igdb_id ? Number(game.igdb_id) : null;
          if (selfIgdbId && Number.isFinite(selfIgdbId) && selfIgdbId > 0) {
            try {
              const vpChildrenQuery =
                buildTargetedCompanionByVersionParentQuery(userId);
              const vpChildrenParams = userId
                ? [userId, selfIgdbId, game.platform_id]
                : [selfIgdbId, game.platform_id];
              const { results: vpChildRows } = await env.DB.prepare(
                vpChildrenQuery,
              )
                .bind(...vpChildrenParams)
                .all();
              for (const r of (vpChildRows ||
                []) as unknown as CompanionDiscCandidateRow[]) {
                if (!seenCandidateIds.has(r.id)) {
                  seenCandidateIds.add(r.id);
                  candidateReleases.push(r);
                }
              }
            } catch {
              // Minimal test schemas may omit version_parent_igdb_id column
            }
            const titlePrefix = (game.base_title || game.title || '')
              .trim()
              .toLowerCase();
            if (titlePrefix.length >= 2) {
              try {
                const childrenByTitleQuery =
                  buildVersionParentChildrenCompanionQuery(userId, false);
                const childTitleParams = userId
                  ? [
                      userId,
                      titlePrefix,
                      `${titlePrefix}\uffff`,
                      game.platform_id,
                    ]
                  : [titlePrefix, `${titlePrefix}\uffff`, game.platform_id];
                const { results: childRows } = await env.DB.prepare(
                  childrenByTitleQuery,
                )
                  .bind(...childTitleParams)
                  .all();
                for (const r of (childRows ||
                  []) as unknown as CompanionDiscCandidateRow[]) {
                  if (!seenCandidateIds.has(r.id)) {
                    seenCandidateIds.add(r.id);
                    candidateReleases.push(r);
                  }
                }
              } catch {
                // Minimal test schemas may omit metadata_json
              }
            }
            if (game.canonical_series) {
              try {
                const childrenBySeriesQuery =
                  buildVersionParentChildrenCompanionQuery(userId, true);
                const childSeriesParams = userId
                  ? [userId, game.canonical_series, game.platform_id]
                  : [game.canonical_series, game.platform_id];
                const { results: seriesRows } = await env.DB.prepare(
                  childrenBySeriesQuery,
                )
                  .bind(...childSeriesParams)
                  .all();
                for (const r of (seriesRows ||
                  []) as unknown as CompanionDiscCandidateRow[]) {
                  if (!seenCandidateIds.has(r.id)) {
                    seenCandidateIds.add(r.id);
                    candidateReleases.push(r);
                  }
                }
              } catch {
                // Minimal test schemas may omit canonical_series
              }
            }
          }

          enrichGameDetailWithCompanionsAndVouchers(game, candidateReleases);
        }

        if (game.stable_id) {
          const bundledQuery = buildBundledGamesByParentQuery(userId);
          const bundledParams = userId
            ? [userId, game.stable_id]
            : [game.stable_id];
          const compatToysQuery = buildCompatibleToysForGameQuery(userId);
          const compatToysParams = userId
            ? [userId, game.stable_id]
            : [game.stable_id];
          const [{ results: bundled }, { results: compatibleToys }] =
            await Promise.all([
              env.DB.prepare(bundledQuery)
                .bind(...bundledParams)
                .all(),
              env.DB.prepare(compatToysQuery)
                .bind(...compatToysParams)
                .all(),
            ]);
          game.bundled_games = (bundled || []).map((row) => ({
            ...row,
            platform_id: (row as { platform_id: number }).platform_id,
          }));
          game.compatible_toys = compatibleToys || [];
        }

        if (sessionUser) {
          return Response.json(game, {
            headers: {
              'Cache-Control': 'private, no-cache, no-store, must-revalidate',
            },
          });
        }

        return new Response(JSON.stringify(game), {
          headers: publicCacheHeaders,
        });
      } catch {
        const [snapshot, compatSnapshot, toysSnapshot] = await Promise.all([
          loadGamesSnapshotForFallback(env.BACKUP_BUCKET),
          loadToyCompatSnapshotForFallback(env.BACKUP_BUCKET),
          loadToysSnapshotForFallback(env.BACKUP_BUCKET),
        ]);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const game = buildGameDetailFromSnapshot(
          snapshot,
          id,
          userId,
          effectiveHomeRegion,
          releaseId,
        );
        if (!game) {
          return Response.json({ error: 'Not found' }, { status: 404 });
        }
        if (game.stable_id) {
          game.compatible_toys = buildCompatibleToysFromSnapshots(
            compatSnapshot,
            toysSnapshot,
            game.stable_id,
            userId,
          );
        }
        return Response.json(game, {
          headers: buildR2DegradedHeaders(snapshot.timestamp, {
            'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          }),
        });
      }
    }

    // Endpoint: GET /api/toys
    else if (path === '/api/toys') {
      const userId = sessionUser ? sessionUser.id : null;
      const effectiveHomeRegion = sessionUser
        ? sessionUser.homeRegion
        : DEFAULT_USER_HOME_REGION;

      try {
        const results = await executeToysListWithR2Catalog(
          env,
          userId,
          effectiveHomeRegion,
        );
        const bodyJson = JSON.stringify(results || []);
        const cacheableRes = new Response(bodyJson, {
          headers: publicCacheHeaders,
        });
        if ((isPublicCacheable || isUserEdgeCacheable) && edgeCache) {
          await putEdgeCacheEntry(edgeCache, cacheKey, cacheableRes, isNoCache);
        }
        if (sessionUser) {
          return new Response(bodyJson, {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'private, no-cache, no-store, must-revalidate',
            },
          });
        }
        return cacheableRes;
      } catch {
        const snapshot = await loadToysSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const rows = buildToysListFromSnapshot(
          snapshot,
          userId,
          effectiveHomeRegion,
        );
        return new Response(JSON.stringify(rows), {
          headers: buildR2DegradedHeaders(snapshot.timestamp, {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          }),
        });
      }
    }

    // Endpoint: GET /api/toys/:id
    else if (path.startsWith('/api/toys/')) {
      const id = path.split('/').pop() || '';
      const userId = sessionUser ? sessionUser.id : null;
      try {
        const query = buildToyDetailQuery(userId);
        const toy = (
          userId
            ? await env.DB.prepare(query).bind(userId, id).first()
            : await env.DB.prepare(query).bind(id).first()
        ) as (Record<string, unknown> & { stable_id?: number }) | null;
        if (!toy) return Response.json({ error: 'Not found' }, { status: 404 });
        if (toy.stable_id) {
          const compatGamesQuery = buildCompatibleGamesForToyQuery(userId);
          const compatGamesParams = userId
            ? [userId, toy.stable_id]
            : [toy.stable_id];
          const { results: compatibleGames } = await env.DB.prepare(
            compatGamesQuery,
          )
            .bind(...compatGamesParams)
            .all();
          toy['compatible_games'] = compatibleGames || [];
        }
        if (sessionUser) {
          return Response.json(toy, {
            headers: {
              'Cache-Control': 'private, no-cache, no-store, must-revalidate',
            },
          });
        }
        return new Response(JSON.stringify(toy), {
          headers: publicCacheHeaders,
        });
      } catch {
        const [snapshot, compatSnapshot, gamesSnapshot] = await Promise.all([
          loadToysSnapshotForFallback(env.BACKUP_BUCKET),
          loadToyCompatSnapshotForFallback(env.BACKUP_BUCKET),
          loadGamesSnapshotForFallback(env.BACKUP_BUCKET),
        ]);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const toy = buildToyDetailFromSnapshot(snapshot, id, userId);
        if (!toy) return Response.json({ error: 'Not found' }, { status: 404 });
        if (toy['stable_id']) {
          toy['compatible_games'] = buildCompatibleGamesFromSnapshots(
            compatSnapshot,
            gamesSnapshot,
            Number(toy['stable_id']),
            userId,
          );
        }
        return Response.json(toy, {
          headers: buildR2DegradedHeaders(snapshot.timestamp, {
            'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          }),
        });
      }
    }

    // Endpoint: GET /api/platforms
    else if (path === '/api/platforms') {
      try {
        const query = PLATFORMS_LIST_QUERY;
        const { results } = await env.DB.prepare(query).all();
        const bodyJson = JSON.stringify(results || []);
        if ((isPublicCacheable || isUserEdgeCacheable) && edgeCache) {
          await putEdgeCacheEntry(
            edgeCache,
            cacheKey,
            new Response(bodyJson, {
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'public, max-age=86400',
              },
            }),
            isNoCache,
          );
        }
        return new Response(bodyJson, {
          headers: platformsCacheHeaders,
        });
      } catch {
        const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const rows = buildPlatformsFromSnapshot(snapshot);
        return new Response(JSON.stringify(rows), {
          headers: buildR2DegradedHeaders(snapshot.timestamp, {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          }),
        });
      }
    }

    // Endpoint: GET /api/auth/login, /api/admin/login, /admin/login
    else if (
      path === '/api/auth/login' ||
      path === '/api/admin/login' ||
      path === '/admin/login'
    ) {
      const returnTo = sanitizeReturnToPath(
        url.searchParams.get('return_to'),
        url.origin,
        '/collection/games',
      );

      const oidcIssuer = getOidcIssuer(env);
      const isSecure = isSecureOrigin(url);
      const prompt = url.searchParams.get('prompt')?.trim() || '';

      if (oidcIssuer && url.searchParams.get('dev_bypass') !== '1') {
        const sessionSecret = getSessionSecret(env, url);
        if (!sessionSecret) {
          return Response.json(
            { error: 'Server session secret not configured.' },
            { status: 500 },
          );
        }

        const codeVerifier = generateRandomBase64Url(32);
        const codeChallenge = await computePkceCodeChallenge(codeVerifier);
        const state = generateRandomBase64Url(24);
        const nonce = generateRandomBase64Url(24);
        const redirectUri = new URL(
          '/api/auth/callback',
          request.url,
        ).toString();

        const stateToken = await signOidcStateCookie(
          {
            state,
            nonce,
            codeVerifier,
            redirectUri,
            returnTo,
            silent: prompt === 'none',
            exp: Math.floor(Date.now() / 1000) + OIDC_STATE_TTL_SECONDS,
          },
          sessionSecret,
        );

        const authorizeUrl = new URL(`${oidcIssuer}/authorize`);
        authorizeUrl.searchParams.set('response_type', 'code');
        authorizeUrl.searchParams.set('client_id', getOidcClientId(env));
        authorizeUrl.searchParams.set('redirect_uri', redirectUri);
        authorizeUrl.searchParams.set('scope', 'openid profile email');
        authorizeUrl.searchParams.set('state', state);
        authorizeUrl.searchParams.set('nonce', nonce);
        authorizeUrl.searchParams.set('code_challenge', codeChallenge);
        authorizeUrl.searchParams.set('code_challenge_method', 'S256');
        if (prompt) {
          authorizeUrl.searchParams.set('prompt', prompt);
        }

        return new Response(null, {
          status: 302,
          headers: {
            Location: authorizeUrl.toString(),
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'Set-Cookie': serializeOidcStateCookie(
              stateToken,
              isSecure,
              OIDC_STATE_TTL_SECONDS,
            ),
            'x-auth-status': 'oidc-redirect',
          },
        });
      }

      // Local loopback development fallback when OIDC_ISSUER is not configured
      if (!isLoopbackRequest(url)) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: new URL('/', request.url).toString(),
            'x-auth-status': 'missing-oidc-config',
          },
        });
      }

      const userRow = (await env.DB.prepare(
        'SELECT id, username, is_public, home_region, display_name, bio FROM users WHERE id = 1',
      ).first()) as DbUserRow | null;

      if (!userRow) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: new URL('/?account=missing', request.url).toString(),
            'x-auth-status': 'user-not-found',
          },
        });
      }

      const sessionSecret = getSessionSecret(env, url);
      if (!sessionSecret) {
        return Response.json(
          { error: 'Server session secret not configured.' },
          { status: 500 },
        );
      }

      const sessionDays = env.ADMIN_SESSION_DAYS
        ? parseInt(env.ADMIN_SESSION_DAYS, 10)
        : DOWNSTREAM_SESSION_DAYS;
      const validDays =
        isNaN(sessionDays) || sessionDays <= 0
          ? DOWNSTREAM_SESSION_DAYS
          : sessionDays;
      const maxAge = validDays * 24 * 60 * 60;
      const revokedBeforeMs = await getUserSessionRevokedBeforeMs(
        env,
        userRow.id,
      );
      const signNowMs = Math.max(Date.now(), revokedBeforeMs + 1);

      const sessionPayloadUser: SessionUser = {
        id: userRow.id,
        username: userRow.username,
        role: 'admin',
        homeRegion: userRow.home_region || 'USA',
      };
      const sessionToken = await signSession(
        sessionPayloadUser,
        sessionSecret,
        validDays,
        signNowMs,
      );

      const targetUrl = new URL(returnTo, request.url).toString();
      const res = new Response(null, {
        status: 302,
        headers: {
          Location: targetUrl,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'x-auth-status': 'session-minted',
        },
      });

      res.headers.append(
        'Set-Cookie',
        serializeSessionCookie(sessionToken, isSecure, maxAge),
      );

      return res;
    }

    // Endpoint: GET /api/auth/callback (OIDC Authorization Code + PKCE S256 callback)
    else if (path === '/api/auth/callback') {
      const isSecure = isSecureOrigin(url);
      const sessionSecret = getSessionSecret(env, url);
      const cookies = parseCookies(request.headers.get('Cookie'));
      const stateCookieToken = readOidcStateCookie(cookies);
      const statePayload =
        stateCookieToken && sessionSecret
          ? await verifyOidcStateCookie(stateCookieToken, sessionSecret)
          : null;

      const buildCallbackErrorRedirect = (
        redirectPath: string,
        authStatus: string,
      ): Response => {
        const errRes = new Response(null, {
          status: 302,
          headers: {
            Location: new URL(redirectPath, request.url).toString(),
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'x-auth-status': authStatus,
          },
        });
        for (const c of serializeClearOidcStateCookies(isSecure)) {
          errRes.headers.append('Set-Cookie', c);
        }
        return errRes;
      };

      const oauthError = url.searchParams.get('error');
      if (oauthError) {
        let redirectPath =
          oauthError === 'access_denied'
            ? '/?account=missing'
            : `/?auth_error=${encodeURIComponent(oauthError)}`;
        if (statePayload?.silent || oauthError === 'login_required') {
          redirectPath = '/?sso=checked';
        }
        return buildCallbackErrorRedirect(redirectPath, 'oidc-error');
      }

      const code = (url.searchParams.get('code') || '').trim();
      const state = (url.searchParams.get('state') || '').trim();
      const oidcIssuer = getOidcIssuer(env);
      if (!code || !state || !oidcIssuer || !sessionSecret) {
        return buildCallbackErrorRedirect(
          statePayload?.silent
            ? '/?sso=checked'
            : '/?auth_error=invalid_callback',
          'invalid-callback',
        );
      }

      if (!statePayload || !timingSafeEqualStrings(statePayload.state, state)) {
        return buildCallbackErrorRedirect(
          '/?auth_error=invalid_state',
          'invalid-state',
        );
      }

      const clientId = getOidcClientId(env);
      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri:
          statePayload.redirectUri ||
          new URL('/api/auth/callback', request.url).toString(),
        client_id: clientId,
        code_verifier: statePayload.codeVerifier,
      });

      const tokenRes = await fetch(`${oidcIssuer}/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: tokenBody.toString(),
      });

      if (!tokenRes.ok) {
        return buildCallbackErrorRedirect(
          statePayload?.silent
            ? '/?sso=checked'
            : '/?auth_error=token_exchange_failed',
          'token-exchange-failed',
        );
      }

      const tokenData = (await tokenRes.json().catch(() => null)) as {
        id_token?: string;
        access_token?: string;
      } | null;

      if (!tokenData?.id_token) {
        return buildCallbackErrorRedirect(
          statePayload?.silent
            ? '/?sso=checked'
            : '/?auth_error=missing_id_token',
          'missing-id-token',
        );
      }

      const claims = await verifyOidcIdToken(tokenData.id_token, {
        issuer: oidcIssuer,
        clientId,
        expectedNonce: statePayload.nonce,
      });

      if (!claims) {
        return buildCallbackErrorRedirect(
          statePayload?.silent
            ? '/?sso=checked'
            : '/?auth_error=invalid_id_token',
          'invalid-id-token',
        );
      }

      let userRow: DbUserRow;
      try {
        userRow = await syncOrResolveOidcUser(env, claims, request.url);
      } catch (oidcErr) {
        if (oidcErr instanceof OidcStorageUnavailableError) {
          return new Response(
            'Authentication storage temporarily unavailable',
            {
              status: 503,
              headers: {
                'Cache-Control': 'no-store, no-cache, must-revalidate',
              },
            },
          );
        }
        throw oidcErr;
      }
      const claimRole: 'admin' | 'user' =
        claims.role === 'admin' ? 'admin' : 'user';
      const sessionDays = env.ADMIN_SESSION_DAYS
        ? parseInt(env.ADMIN_SESSION_DAYS, 10)
        : DOWNSTREAM_SESSION_DAYS;
      const validDays =
        isNaN(sessionDays) || sessionDays <= 0
          ? DOWNSTREAM_SESSION_DAYS
          : sessionDays;
      const maxAge = validDays * 24 * 60 * 60;
      const revokedBeforeMs = await getUserSessionRevokedBeforeMs(
        env,
        userRow.id,
      );
      const signNowMs = Math.max(Date.now(), revokedBeforeMs + 1);

      const sessionPayloadUser: SessionUser = {
        id: userRow.id,
        username: userRow.username,
        role: claimRole,
        homeRegion: userRow.home_region || 'USA',
      };
      const sessionToken = await signSession(
        sessionPayloadUser,
        sessionSecret,
        validDays,
        signNowMs,
      );

      const returnTo = sanitizeReturnToPath(
        statePayload.returnTo,
        url.origin,
        '/collection/games',
      );
      const targetUrl = new URL(returnTo, request.url).toString();
      const res = new Response(null, {
        status: 302,
        headers: {
          Location: targetUrl,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'x-auth-status': 'session-minted',
        },
      });
      res.headers.append(
        'Set-Cookie',
        serializeSessionCookie(sessionToken, isSecure, maxAge),
      );
      for (const c of serializeClearOidcStateCookies(isSecure)) {
        res.headers.append('Set-Cookie', c);
      }
      if (edgeCache) {
        await edgeCache
          .delete(
            new Request(
              `https://edge-cache.internal/auth-me/user:${userRow.id}`,
            ),
          )
          .catch(() => {});
      }
      return res;
    }

    // Endpoint: GET /api/auth/account (Redirect to Centralized OIDC Account Hub)
    else if (path === '/api/auth/account') {
      const accountHubUrl =
        getAccountHubUrl(env) || new URL('/', request.url).toString();
      return new Response(null, {
        status: 302,
        headers: {
          Location: accountHubUrl,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      });
    }

    // Endpoint: POST /api/auth/backchannel-logout (OIDC Back-Channel Logout 1.0 Receiver)
    else if (path === '/api/auth/backchannel-logout') {
      const noStoreHeaders = { 'Cache-Control': 'no-store' };
      if (request.method !== 'POST') {
        return Response.json(
          { error: 'Method Not Allowed: POST required.' },
          { status: 405, headers: { ...noStoreHeaders, Allow: 'POST' } },
        );
      }

      const oidcIssuer = getOidcIssuer(env);
      if (!oidcIssuer) {
        return Response.json(
          { error: 'OIDC issuer is not configured.' },
          { status: 503, headers: noStoreHeaders },
        );
      }

      let logoutToken: string;
      const contentType = (
        request.headers.get('Content-Type') || ''
      ).toLowerCase();
      if (contentType.includes('application/json')) {
        const body = (await request.json().catch(() => ({}))) as {
          logout_token?: string;
        };
        logoutToken =
          typeof body.logout_token === 'string' ? body.logout_token.trim() : '';
      } else {
        const formText = await request.text().catch(() => '');
        const params = new URLSearchParams(formText);
        logoutToken = (params.get('logout_token') || '').trim();
      }

      if (!logoutToken) {
        return Response.json(
          {
            error: 'invalid_request',
            error_description: 'Missing logout_token',
          },
          { status: 400, headers: noStoreHeaders },
        );
      }

      const logoutClaims = await verifyOidcLogoutToken(logoutToken, {
        issuer: oidcIssuer,
        clientId: getOidcClientId(env),
      });
      if (!logoutClaims) {
        return Response.json(
          {
            error: 'invalid_request',
            error_description: 'Invalid or expired logout_token',
          },
          { status: 400, headers: noStoreHeaders },
        );
      }

      const sub = logoutClaims.sub.trim();
      let targetUser = (await env.DB.prepare(
        'SELECT id, username FROM users WHERE oidc_sub = ? AND oidc_sub IS NOT NULL',
      )
        .bind(sub)
        .first()) as { id: number; username: string } | null;

      if (!targetUser && sub === '1') {
        targetUser = (await env.DB.prepare(
          'SELECT id, username FROM users WHERE id = 1 AND oidc_sub IS NULL',
        ).first()) as { id: number; username: string } | null;
      }

      if (targetUser) {
        await recordUserSessionRevocation(
          env,
          targetUser.id,
          targetUser.username,
          Date.now(),
          request.url,
        );
      }

      return Response.json(
        { ok: true },
        { status: 200, headers: noStoreHeaders },
      );
    }

    // Endpoint: POST /api/auth/logout, /api/admin/logout, /admin/logout
    else if (
      path === '/api/auth/logout' ||
      path === '/api/admin/logout' ||
      path === '/admin/logout'
    ) {
      if (request.method !== 'POST') {
        return Response.json(
          { error: 'Method Not Allowed: Use POST to log out.' },
          { status: 405, headers: { Allow: 'POST' } },
        );
      }

      const hasSessionCookie = Boolean(
        readSessionCookie(parseCookies(request.headers.get('Cookie'))),
      );
      if (sessionUser && hasSessionCookie) {
        try {
          await recordUserSessionRevocation(
            env,
            sessionUser.id,
            sessionUser.username,
            Date.now(),
            request.url,
          );
        } catch {
          // Non-fatal if D1 is degraded; still clear browser session cookies
        }
      }

      const oidcIssuer = getOidcIssuer(env);
      const returnUrl = new URL('/', request.url).toString();
      const isLocalDev = isLoopbackRequest(url);
      const isSilent =
        url.searchParams.get('silent') === '1' ||
        url.searchParams.get('frontchannel') === '1';
      const targetRedirect =
        oidcIssuer && !isLocalDev
          ? `${oidcIssuer}/logout?post_logout_redirect_uri=${encodeURIComponent(returnUrl)}&client_id=${encodeURIComponent(getOidcClientId(env))}`
          : '/';
      const isSecure = isSecureOrigin(url);

      let res: Response;
      if (isSilent) {
        const reqOrigin = request.headers.get('Origin');
        const allowCorsOrigin =
          reqOrigin &&
          (reqOrigin === url.origin ||
            (oidcIssuer && reqOrigin === oidcIssuer) ||
            (isLocalDev && LOOPBACK_DEV_ORIGINS.has(reqOrigin)));
        const headers = new Headers({
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        });
        if (allowCorsOrigin) {
          headers.set('Access-Control-Allow-Origin', reqOrigin);
          headers.set('Access-Control-Allow-Credentials', 'true');
          headers.set('Vary', 'Origin');
        }
        res = new Response(JSON.stringify({ ok: true, success: true }), {
          status: 200,
          headers,
        });
      } else {
        res = new Response(null, {
          status: 303,
          headers: {
            Location: targetRedirect,
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          },
        });
      }
      for (const c of serializeClearSessionCookies(isSecure)) {
        res.headers.append('Set-Cookie', c);
      }
      for (const c of serializeClearOidcStateCookies(isSecure)) {
        res.headers.append('Set-Cookie', c);
      }
      res.headers.append(
        'Set-Cookie',
        `CF_AppSession=; Path=/; Domain=${url.hostname}; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      );
      res.headers.append(
        'Set-Cookie',
        'CF_AppSession=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; SameSite=Lax',
      );
      res.headers.append(
        'Set-Cookie',
        `app_admin_session=; Path=/; Domain=${url.hostname}; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; SameSite=Lax`,
      );
      res.headers.append(
        'Set-Cookie',
        'app_admin_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; SameSite=Lax',
      );
      res.headers.append(
        'Set-Cookie',
        `CF_Authorization=; Path=/; Domain=${url.hostname}; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      );
      res.headers.append(
        'Set-Cookie',
        'CF_Authorization=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
      );
      return res;
    }

    // Endpoint: GET /api/admin/me
    else if (path === '/api/admin/me') {
      const cookieHeader = request.headers.get('Cookie') || '';
      const hasCookie = Boolean(readSessionCookie(parseCookies(cookieHeader)));
      const authorized = isAuthorizedAdmin(request, env, sessionUser);
      return Response.json({
        authenticated: Boolean(sessionUser || authorized),
        authorized,
        hasCookie,
        email: authorized ? env.ADMIN_EMAIL || 'admin' : null,
      });
    }

    /**
     * AUTHENTICATED MUTATION ENDPOINTS
     */

    // Endpoint: POST /api/collection/toggle
    else if (request.method === 'POST' && path === '/api/collection/toggle') {
      const body = (await request.json().catch(() => null)) as {
        id?: string;
        type?: 'game' | 'toy';
        status?: number | string | boolean;
        field?: string;
      } | null;

      if (!body || typeof body !== 'object' || !body.id || !body.type) {
        return Response.json(
          { error: 'Invalid toggle payload' },
          { status: 400 },
        );
      }

      const { id, type, status, field = 'ownership_status' } = body;

      if (type !== 'game' && type !== 'toy') {
        return Response.json(
          { error: `Invalid item type: ${String(type)}` },
          { status: 400 },
        );
      }

      const allowedFields = [
        'ownership_status',
        'play_status',
        'has_media',
        'has_case',
        'has_manual',
        'queued',
      ];
      if (!allowedFields.includes(field)) {
        return Response.json(
          { error: `Invalid field: ${field}` },
          { status: 400 },
        );
      }

      if (type === 'toy' && field !== 'ownership_status') {
        return Response.json(
          { error: `Field ${field} is not supported for toys.` },
          { status: 400 },
        );
      }

      // Validate status domain by field
      if (field === 'ownership_status' || field === 'play_status') {
        const numStatus = Number(status);
        if (
          typeof status === 'boolean' ||
          !Number.isInteger(numStatus) ||
          numStatus < 0 ||
          numStatus > 5
        ) {
          return Response.json(
            { error: `Invalid ${field} value: ${String(status)}` },
            { status: 400 },
          );
        }
      } else {
        // has_media, has_case, has_manual, queued
        if (
          status !== 0 &&
          status !== 1 &&
          status !== true &&
          status !== false
        ) {
          return Response.json(
            { error: `Invalid boolean/integer flag for ${field}` },
            { status: 400 },
          );
        }
      }

      const normalizedStatus =
        typeof status === 'boolean' ? (status ? 1 : 0) : status!;

      // Personal state mutation: requires logged-in session user
      if (!sessionUser) {
        return Response.json(
          { error: 'Unauthorized: Authentication required.' },
          { status: 401 },
        );
      }

      const currentUserId = sessionUser ? sessionUser.id : 1;

      if (type === 'game') {
        if (field === 'play_status' || field === 'queued') {
          let stableId: number | null = null;
          const release = (await env.DB.prepare(
            'SELECT game_id FROM game_releases WHERE id = ?',
          )
            .bind(id)
            .first()) as { game_id: number } | null;
          if (release) {
            stableId = release.game_id;
          } else {
            const game = (await env.DB.prepare(
              'SELECT stable_id FROM games WHERE id = ?',
            )
              .bind(id)
              .first()) as { stable_id: number } | null;
            if (game) stableId = game.stable_id;
          }

          if (stableId === null) {
            return Response.json(
              { error: `Could not find game/release with ID: ${id}` },
              { status: 404 },
            );
          }

          await env.DB.prepare(
            `INSERT INTO user_games (user_id, game_id, ${field}, updated_at)
               VALUES (?, ?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(user_id, game_id) DO UPDATE SET
                 ${field} = excluded.${field},
                 updated_at = CURRENT_TIMESTAMP
               WHERE user_games.${field} IS NOT excluded.${field}`,
          )
            .bind(currentUserId, stableId, normalizedStatus)
            .run();
        } else {
          // ownership_status, has_case, has_manual, or has_media on user_game_releases
          let toggledGameStableId: number | null = null;
          const toggledReleaseRefs: Array<{ id: string; gameId: number }> = [];
          const release = (await env.DB.prepare(
            'SELECT id, game_id, region, variants, rom_name FROM game_releases WHERE id = ?',
          )
            .bind(id)
            .first()) as {
            id: string;
            game_id: number;
            region: string | null;
            variants: string | null;
            rom_name: string | null;
          } | null;

          if (release) {
            toggledGameStableId = release.game_id;
            if (
              field === 'ownership_status' ||
              field === 'has_case' ||
              field === 'has_manual'
            ) {
              const { results: allReleases } = await env.DB.prepare(
                'SELECT id, region, variants, rom_name FROM game_releases WHERE game_id = ?',
              )
                .bind(release.game_id)
                .all();

              const targetKey = getRomGroupingKey(release.rom_name);
              const typedReleases = (allReleases || []) as {
                id: string;
                region: string | null;
                variants: string | null;
                rom_name: string | null;
              }[];

              const matchingReleases = typedReleases.filter(
                (r) =>
                  r.region === release.region &&
                  r.variants === release.variants &&
                  getRomGroupingKey(r.rom_name) === targetKey,
              );

              for (const r of matchingReleases) {
                toggledReleaseRefs.push({ id: r.id, gameId: release.game_id });
              }

              const statements = matchingReleases.map((r) =>
                env.DB.prepare(
                  `INSERT INTO user_game_releases (user_id, release_id, ${field})
                     VALUES (?, ?, ?)
                     ON CONFLICT(user_id, release_id) DO UPDATE SET
                       ${field} = excluded.${field}
                     WHERE user_game_releases.${field} IS NOT excluded.${field}`,
                ).bind(currentUserId, r.id, normalizedStatus),
              );
              if (statements.length > 0) {
                await env.DB.batch(statements);
              }
            } else {
              toggledReleaseRefs.push({
                id: release.id,
                gameId: release.game_id,
              });
              await env.DB.prepare(
                `INSERT INTO user_game_releases (user_id, release_id, ${field})
                   VALUES (?, ?, ?)
                   ON CONFLICT(user_id, release_id) DO UPDATE SET
                     ${field} = excluded.${field}
                   WHERE user_game_releases.${field} IS NOT excluded.${field}`,
              )
                .bind(currentUserId, id, normalizedStatus)
                .run();
            }
          } else {
            const game = (await env.DB.prepare(
              'SELECT stable_id, region FROM games WHERE id = ?',
            )
              .bind(id)
              .first()) as {
              stable_id: number;
              region: string | null;
            } | null;

            if (!game) {
              return Response.json(
                { error: `Game or Release not found: ${id}` },
                { status: 404 },
              );
            }
            toggledGameStableId = game.stable_id;

            const { results: releases } = await env.DB.prepare(
              'SELECT id FROM game_releases WHERE game_id = ? ORDER BY id ASC',
            )
              .bind(game.stable_id)
              .all();

            const typedReleases = (releases || []) as { id: string }[];
            if (typedReleases.length > 0) {
              if (
                field === 'ownership_status' ||
                field === 'has_case' ||
                field === 'has_manual'
              ) {
                for (const r of typedReleases) {
                  toggledReleaseRefs.push({ id: r.id, gameId: game.stable_id });
                }
                const statements = typedReleases.map((r) =>
                  env.DB.prepare(
                    `INSERT INTO user_game_releases (user_id, release_id, ${field})
                       VALUES (?, ?, ?)
                       ON CONFLICT(user_id, release_id) DO UPDATE SET
                         ${field} = excluded.${field}
                       WHERE user_game_releases.${field} IS NOT excluded.${field}`,
                  ).bind(currentUserId, r.id, normalizedStatus),
                );
                await env.DB.batch(statements);
              } else {
                toggledReleaseRefs.push({
                  id: typedReleases[0].id,
                  gameId: game.stable_id,
                });
                await env.DB.prepare(
                  `INSERT INTO user_game_releases (user_id, release_id, ${field})
                     VALUES (?, ?, ?)
                     ON CONFLICT(user_id, release_id) DO UPDATE SET
                       ${field} = excluded.${field}
                     WHERE user_game_releases.${field} IS NOT excluded.${field}`,
                )
                  .bind(currentUserId, typedReleases[0].id, normalizedStatus)
                  .run();
              }
            } else {
              if (!isAuthorizedAdmin(request, env, sessionUser)) {
                return Response.json(
                  { error: `No physical releases found for game: ${id}` },
                  { status: 404 },
                );
              }
              const releaseId = `${id}-default`;
              toggledReleaseRefs.push({
                id: releaseId,
                gameId: game.stable_id,
              });
              await env.DB.prepare(
                `INSERT OR IGNORE INTO game_releases (id, game_id, region)
                   VALUES (?, ?, ?)`,
              )
                .bind(releaseId, game.stable_id, game.region)
                .run();

              await env.DB.prepare(
                `INSERT INTO user_game_releases (user_id, release_id, ${field})
                   VALUES (?, ?, ?)
                   ON CONFLICT(user_id, release_id) DO UPDATE SET
                     ${field} = excluded.${field}
                   WHERE user_game_releases.${field} IS NOT excluded.${field}`,
              )
                .bind(currentUserId, releaseId, normalizedStatus)
                .run();
            }
          }

          let clearedSeekingReleaseIds: string[] = [];
          if (
            field === 'ownership_status' &&
            (Number(normalizedStatus) === 1 ||
              Number(normalizedStatus) === 3) &&
            toggledReleaseRefs.length > 0
          ) {
            clearedSeekingReleaseIds =
              await clearSatisfiedSiblingSeekingReleases(
                env,
                currentUserId,
                toggledReleaseRefs,
              );
          }

          if (
            field === 'ownership_status' &&
            Number(normalizedStatus) > 0 &&
            toggledGameStableId !== null
          ) {
            await applyReactiveSeriesAutoTracking(
              env,
              currentUserId,
              toggledGameStableId,
            );
          }

          await invalidateEdgeApiCache(request.url, {
            userId: currentUserId,
            username: sessionUser?.username,
          });
          await markDbDirty(env, 'games', id);
          return Response.json({
            success: true,
            ...(clearedSeekingReleaseIds.length > 0
              ? { clearedSeekingReleaseIds }
              : {}),
          });
        }
      } else {
        // Toys update: verify toy exists in catalog first
        const existingToy = await env.DB.prepare(
          'SELECT 1 FROM toys WHERE id = ?',
        )
          .bind(id)
          .first();
        if (!existingToy) {
          return Response.json(
            { error: `Toy not found: ${id}` },
            { status: 404 },
          );
        }

        await env.DB.prepare(
          `INSERT INTO user_toys (user_id, toy_id, ${field}, updated_at)
             VALUES (?, ?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(user_id, toy_id) DO UPDATE SET
               ${field} = excluded.${field},
               updated_at = CURRENT_TIMESTAMP
             WHERE user_toys.${field} IS NOT excluded.${field}`,
        )
          .bind(currentUserId, id, normalizedStatus)
          .run();
      }

      await invalidateEdgeApiCache(request.url, {
        userId: currentUserId,
        username: sessionUser?.username,
      });
      await markDbDirty(env, type === 'game' ? 'games' : 'toys', id);
      return Response.json({ success: true });
    }

    // Endpoint: POST /api/admin/verify-ownership/apply
    else if (
      request.method === 'POST' &&
      path === '/api/admin/verify-ownership/apply'
    ) {
      if (!isAuthorizedAdmin(request, env, sessionUser)) {
        return Response.json(
          {
            error: sessionUser
              ? 'Forbidden: Admin authentication required.'
              : 'Unauthorized: Admin authentication required.',
          },
          { status: sessionUser ? 403 : 401 },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        setMediaOwned?: unknown;
        clearMediaOwned?: unknown;
        ownershipTransfers?: unknown;
        ownershipDeclarations?: unknown;
      } | null;

      if (!body || typeof body !== 'object') {
        return Response.json(
          { error: 'Invalid ownership verification apply payload.' },
          { status: 400 },
        );
      }

      const rawSet = body.setMediaOwned ?? [];
      const rawClear = body.clearMediaOwned ?? [];
      const rawTransfers = body.ownershipTransfers ?? [];
      const rawDeclarations = body.ownershipDeclarations ?? [];

      if (
        !Array.isArray(rawSet) ||
        !Array.isArray(rawClear) ||
        !Array.isArray(rawTransfers) ||
        !Array.isArray(rawDeclarations)
      ) {
        return Response.json(
          {
            error:
              'setMediaOwned, clearMediaOwned, ownershipTransfers, and ownershipDeclarations must be arrays.',
          },
          { status: 400 },
        );
      }

      if (
        rawSet.length > 10000 ||
        rawClear.length > 10000 ||
        rawTransfers.length > 2000 ||
        rawDeclarations.length > 10000
      ) {
        return Response.json(
          { error: 'Verification batch payload exceeds maximum size.' },
          { status: 400 },
        );
      }

      const setIds = Array.from(
        new Set(
          rawSet
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim())
            .filter(Boolean),
        ),
      );
      const clearIds = Array.from(
        new Set(
          rawClear
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim())
            .filter(Boolean),
        ),
      );

      if (
        setIds.length !== rawSet.length &&
        rawSet.some((v) => typeof v !== 'string' || !v.trim())
      ) {
        return Response.json(
          { error: 'setMediaOwned must contain non-empty release ID strings.' },
          { status: 400 },
        );
      }
      if (
        clearIds.length !== rawClear.length &&
        rawClear.some((v) => typeof v !== 'string' || !v.trim())
      ) {
        return Response.json(
          {
            error: 'clearMediaOwned must contain non-empty release ID strings.',
          },
          { status: 400 },
        );
      }

      const setIdSet = new Set(setIds);
      const clearIdSet = new Set(clearIds);
      for (const id of setIds) {
        if (clearIdSet.has(id)) {
          return Response.json(
            {
              error: `Release ID "${id}" cannot be present in both setMediaOwned and clearMediaOwned.`,
            },
            { status: 400 },
          );
        }
      }

      const declarationMap = new Map<
        string,
        { hasCase: number; hasManual: number }
      >();
      for (const rawDecl of rawDeclarations) {
        if (!rawDecl || typeof rawDecl !== 'object') {
          return Response.json(
            { error: 'Invalid ownershipDeclaration entry.' },
            { status: 400 },
          );
        }
        const declObj = rawDecl as {
          releaseId?: unknown;
          hasCase?: unknown;
          hasManual?: unknown;
        };
        const releaseId =
          typeof declObj.releaseId === 'string' ? declObj.releaseId.trim() : '';
        if (!releaseId) {
          return Response.json(
            {
              error:
                'ownershipDeclarations must contain non-empty releaseId strings.',
            },
            { status: 400 },
          );
        }
        if (clearIdSet.has(releaseId)) {
          return Response.json(
            {
              error: `Release ID "${releaseId}" cannot be present in both ownershipDeclarations and clearMediaOwned.`,
            },
            { status: 400 },
          );
        }
        const hasCase =
          declObj.hasCase === 1 || declObj.hasCase === true ? 1 : 0;
        const hasManual =
          declObj.hasManual === 1 || declObj.hasManual === true ? 1 : 0;
        const existing = declarationMap.get(releaseId);
        declarationMap.set(releaseId, {
          hasCase: Math.max(existing?.hasCase ?? 0, hasCase),
          hasManual: Math.max(existing?.hasManual ?? 0, hasManual),
        });
      }

      const parsedTransfers: Array<{
        fromReleaseIds: string[];
        toReleaseIds: string[];
      }> = [];
      const allFromIdsSet = new Set<string>();
      const allToIdsSet = new Set<string>();

      for (const rawTransfer of rawTransfers) {
        if (!rawTransfer || typeof rawTransfer !== 'object') {
          return Response.json(
            { error: 'Invalid ownershipTransfer entry.' },
            { status: 400 },
          );
        }
        const tObj = rawTransfer as {
          fromReleaseIds?: unknown;
          toReleaseIds?: unknown;
        };
        if (
          !Array.isArray(tObj.fromReleaseIds) ||
          !Array.isArray(tObj.toReleaseIds) ||
          tObj.fromReleaseIds.length === 0 ||
          tObj.toReleaseIds.length === 0 ||
          tObj.fromReleaseIds.length > 50 ||
          tObj.toReleaseIds.length > 50
        ) {
          return Response.json(
            {
              error:
                'Each ownershipTransfer must include non-empty fromReleaseIds and toReleaseIds arrays.',
            },
            { status: 400 },
          );
        }
        const fromReleaseIds = Array.from(
          new Set(
            tObj.fromReleaseIds
              .filter((v): v is string => typeof v === 'string')
              .map((v) => v.trim())
              .filter(Boolean),
          ),
        );
        const toReleaseIds = Array.from(
          new Set(
            tObj.toReleaseIds
              .filter((v): v is string => typeof v === 'string')
              .map((v) => v.trim())
              .filter(Boolean),
          ),
        );
        if (fromReleaseIds.length === 0 || toReleaseIds.length === 0) {
          return Response.json(
            {
              error:
                'fromReleaseIds and toReleaseIds must contain non-empty release ID strings.',
            },
            { status: 400 },
          );
        }
        for (const fid of fromReleaseIds) {
          if (allToIdsSet.has(fid) || toReleaseIds.includes(fid)) {
            return Response.json(
              {
                error: `Release ID "${fid}" cannot be both a transfer source and target.`,
              },
              { status: 400 },
            );
          }
          allFromIdsSet.add(fid);
        }
        for (const tid of toReleaseIds) {
          if (allFromIdsSet.has(tid)) {
            return Response.json(
              {
                error: `Release ID "${tid}" cannot be both a transfer source and target.`,
              },
              { status: 400 },
            );
          }
          allToIdsSet.add(tid);
        }
        parsedTransfers.push({ fromReleaseIds, toReleaseIds });
      }

      const currentUserId = sessionUser ? sessionUser.id : 1;

      // Verify ownershipTransfers belong to the exact same game_id and read source has_case / has_manual
      const verifiedTransfers: Array<{
        fromReleaseIds: string[];
        toReleaseIds: string[];
        migratedCase: number;
        migratedManual: number;
      }> = [];

      if (parsedTransfers.length > 0) {
        const allTransferReleaseIds = Array.from(
          new Set([...allFromIdsSet, ...allToIdsSet]),
        );
        const releaseGameMap = new Map<string, number>();

        for (let i = 0; i < allTransferReleaseIds.length; i += 100) {
          const chunk = allTransferReleaseIds.slice(i, i + 100);
          const placeholders = chunk.map(() => '?').join(', ');
          const { results: relRows } = await env.DB.prepare(
            `SELECT id, game_id FROM game_releases WHERE id IN (${placeholders})`,
          )
            .bind(...chunk)
            .all<{ id: string; game_id: number }>();

          for (const row of relRows || []) {
            releaseGameMap.set(row.id, Number(row.game_id));
          }
        }

        const allFromIdsList = Array.from(allFromIdsSet);
        const sourceCompletenessMap = new Map<
          string,
          { ownership_status: number; has_case: number; has_manual: number }
        >();

        for (let i = 0; i < allFromIdsList.length; i += 100) {
          const chunk = allFromIdsList.slice(i, i + 100);
          const placeholders = chunk.map(() => '?').join(', ');
          const { results: ugrRows } = await env.DB.prepare(
            `SELECT release_id, ownership_status, has_case, has_manual
             FROM user_game_releases
             WHERE user_id = ? AND release_id IN (${placeholders})`,
          )
            .bind(currentUserId, ...chunk)
            .all<{
              release_id: string;
              ownership_status: number;
              has_case: number;
              has_manual: number;
            }>();

          for (const row of ugrRows || []) {
            sourceCompletenessMap.set(row.release_id, {
              ownership_status: Number(row.ownership_status || 0),
              has_case: Number(row.has_case || 0),
              has_manual: Number(row.has_manual || 0),
            });
          }
        }

        for (const transfer of parsedTransfers) {
          const firstGameId = releaseGameMap.get(transfer.fromReleaseIds[0]);
          if (firstGameId === undefined) {
            return Response.json(
              {
                error: `Unknown release ID in ownership transfer: "${transfer.fromReleaseIds[0]}".`,
              },
              { status: 400 },
            );
          }

          for (const id of [
            ...transfer.fromReleaseIds,
            ...transfer.toReleaseIds,
          ]) {
            const gid = releaseGameMap.get(id);
            if (gid === undefined) {
              return Response.json(
                {
                  error: `Unknown release ID in ownership transfer: "${id}".`,
                },
                { status: 400 },
              );
            }
            if (gid !== firstGameId) {
              return Response.json(
                {
                  error:
                    'Ownership transfers are only permitted between releases of the same game.',
                },
                { status: 400 },
              );
            }
          }

          let migratedCase = 0;
          let migratedManual = 0;
          for (const fid of transfer.fromReleaseIds) {
            const comp = sourceCompletenessMap.get(fid);
            if (comp) {
              if (comp.has_case === 1) migratedCase = 1;
              if (comp.has_manual === 1) migratedManual = 1;
            }
          }

          verifiedTransfers.push({
            fromReleaseIds: transfer.fromReleaseIds,
            toReleaseIds: transfer.toReleaseIds,
            migratedCase,
            migratedManual,
          });
        }
      }

      const statements: D1PreparedStatement[] = [];
      const handledSetIds = new Set<string>();
      const handledClearIds = new Set<string>();

      for (const transfer of verifiedTransfers) {
        for (const fromId of transfer.fromReleaseIds) {
          const alsoClearMedia = clearIdSet.has(fromId) ? 1 : 0;
          if (alsoClearMedia === 1) {
            handledClearIds.add(fromId);
          }
          statements.push(
            env.DB.prepare(
              `UPDATE user_game_releases
               SET ownership_status = 0,
                   has_case = 0,
                   has_manual = 0,
                   has_media = CASE WHEN ? = 1 THEN 0 ELSE has_media END
               WHERE user_id = ? AND release_id = ?
                 AND (ownership_status != 0 OR has_case != 0 OR has_manual != 0 OR (? = 1 AND has_media != 0))`,
            ).bind(alsoClearMedia, currentUserId, fromId, alsoClearMedia),
          );
          if (transfer.toReleaseIds[0]) {
            statements.push(
              env.DB.prepare(
                `UPDATE journal_entries
                 SET release_id = ?, updated_at = CURRENT_TIMESTAMP
                 WHERE user_id = ? AND release_id = ?`,
              ).bind(transfer.toReleaseIds[0], currentUserId, fromId),
            );
          }
        }

        for (const toId of transfer.toReleaseIds) {
          const alsoSetMedia = setIdSet.has(toId) ? 1 : 0;
          if (alsoSetMedia === 1) {
            handledSetIds.add(toId);
          }
          statements.push(
            env.DB.prepare(
              `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media, has_case, has_manual)
               SELECT ?, id, 1, ?, ?, ? FROM game_releases WHERE id = ?
               ON CONFLICT(user_id, release_id) DO UPDATE SET
                 ownership_status = 1,
                 has_media = CASE WHEN ? = 1 THEN 1 ELSE user_game_releases.has_media END,
                 has_case = MAX(user_game_releases.has_case, excluded.has_case),
                 has_manual = MAX(user_game_releases.has_manual, excluded.has_manual)
               WHERE user_game_releases.ownership_status IS NOT 1
                  OR (? = 1 AND user_game_releases.has_media IS NOT 1)
                  OR user_game_releases.has_case < excluded.has_case
                  OR user_game_releases.has_manual < excluded.has_manual`,
            ).bind(
              currentUserId,
              alsoSetMedia,
              transfer.migratedCase,
              transfer.migratedManual,
              toId,
              alsoSetMedia,
              alsoSetMedia,
            ),
          );
        }
      }

      for (const id of setIds) {
        if (handledSetIds.has(id)) continue;
        const decl = declarationMap.get(id);
        if (decl) {
          handledSetIds.add(id);
          statements.push(
            env.DB.prepare(
              `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media, has_case, has_manual)
               SELECT ?, id, 1, 1, ?, ? FROM game_releases WHERE id = ?
               ON CONFLICT(user_id, release_id) DO UPDATE SET
                 ownership_status = 1,
                 has_media = 1,
                 has_case = MAX(user_game_releases.has_case, excluded.has_case),
                 has_manual = MAX(user_game_releases.has_manual, excluded.has_manual)
               WHERE user_game_releases.ownership_status IS NOT 1
                  OR user_game_releases.has_media IS NOT 1
                  OR user_game_releases.has_case < excluded.has_case
                  OR user_game_releases.has_manual < excluded.has_manual`,
            ).bind(currentUserId, decl.hasCase, decl.hasManual, id),
          );
        } else {
          statements.push(
            env.DB.prepare(
              `INSERT INTO user_game_releases (user_id, release_id, has_media)
               SELECT ?, id, 1 FROM game_releases WHERE id = ?
               ON CONFLICT(user_id, release_id) DO UPDATE SET
                 has_media = 1
               WHERE user_game_releases.has_media IS NOT 1`,
            ).bind(currentUserId, id),
          );
        }
      }

      for (const [id, decl] of declarationMap.entries()) {
        if (handledSetIds.has(id)) continue;
        statements.push(
          env.DB.prepare(
            `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media, has_case, has_manual)
             SELECT ?, id, 1, 1, ?, ? FROM game_releases WHERE id = ?
             ON CONFLICT(user_id, release_id) DO UPDATE SET
               ownership_status = 1,
               has_media = 1,
               has_case = MAX(user_game_releases.has_case, excluded.has_case),
               has_manual = MAX(user_game_releases.has_manual, excluded.has_manual)
             WHERE user_game_releases.ownership_status IS NOT 1
                OR user_game_releases.has_media IS NOT 1
                OR user_game_releases.has_case < excluded.has_case
                OR user_game_releases.has_manual < excluded.has_manual`,
          ).bind(currentUserId, decl.hasCase, decl.hasManual, id),
        );
      }

      for (const id of clearIds) {
        if (handledClearIds.has(id)) continue;
        statements.push(
          env.DB.prepare(
            `UPDATE user_game_releases
             SET has_media = 0
             WHERE user_id = ? AND release_id = ? AND has_media != 0`,
          ).bind(currentUserId, id),
        );
      }

      if (statements.length > 0) {
        for (let i = 0; i < statements.length; i += 100) {
          await env.DB.batch(statements.slice(i, i + 100));
        }

        const ownedTargetIds = Array.from(
          new Set([
            ...Array.from(allToIdsSet),
            ...Array.from(declarationMap.keys()),
          ]),
        );
        if (ownedTargetIds.length > 0) {
          const refs: Array<{ id: string; gameId: number }> = [];
          for (let i = 0; i < ownedTargetIds.length; i += 80) {
            const chunk = ownedTargetIds.slice(i, i + 80);
            const ph = chunk.map(() => '?').join(', ');
            const { results: relRows } = await env.DB.prepare(
              `SELECT id, game_id FROM game_releases WHERE id IN (${ph})`,
            )
              .bind(...chunk)
              .all<{ id: string; game_id: number }>();
            for (const row of relRows || []) {
              refs.push({ id: row.id, gameId: Number(row.game_id) });
            }
          }
          if (refs.length > 0) {
            await clearSatisfiedSiblingSeekingReleases(
              env,
              currentUserId,
              refs,
            );
          }
        }

        await invalidateEdgeApiCache(request.url, {
          userId: currentUserId,
          username: sessionUser?.username,
        });
        await markDbDirty(env, 'games', 'verify-ownership-apply');
      }

      return Response.json({
        success: true,
        setCount: setIds.length,
        clearCount: clearIds.length,
        transferredCount: verifiedTransfers.length,
        declaredOwnedCount: declarationMap.size,
      });
    }

    // Endpoint: POST /api/collection/sort
    else if (request.method === 'POST' && path === '/api/collection/sort') {
      if (!isAuthorizedAdmin(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403 },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        id?: string;
        type?: 'game' | 'toy';
        sort_index?: number;
      } | null;

      if (
        !body ||
        typeof body !== 'object' ||
        !body.id ||
        (body.type !== 'game' && body.type !== 'toy') ||
        typeof body.sort_index !== 'number' ||
        Number.isNaN(body.sort_index)
      ) {
        return Response.json(
          { error: 'Invalid sort payload' },
          { status: 400 },
        );
      }

      const { id, type, sort_index } = body;

      if (type === 'game') {
        let stableId: number | null = null;
        const release = (await env.DB.prepare(
          'SELECT game_id FROM game_releases WHERE id = ?',
        )
          .bind(id)
          .first()) as { game_id: number } | null;
        if (release) {
          stableId = release.game_id;
        } else {
          const game = (await env.DB.prepare(
            'SELECT stable_id FROM games WHERE id = ?',
          )
            .bind(id)
            .first()) as { stable_id: number } | null;
          if (game) stableId = game.stable_id;
        }

        if (stableId === null) {
          return Response.json(
            { error: `Could not find game/release with ID: ${id}` },
            { status: 404 },
          );
        }

        await env.DB.prepare(
          'UPDATE games SET sort_index = ? WHERE stable_id = ?',
        )
          .bind(sort_index, stableId)
          .run();
      } else {
        await env.DB.prepare('UPDATE toys SET sort_index = ? WHERE id = ?')
          .bind(sort_index, id)
          .run();
        await invalidateToysCatalogChunk(env);
      }

      await invalidateEdgeApiCache(request.url, {
        userId: sessionUser?.id,
        username: sessionUser?.username,
      });
      await markDbDirty(env, type === 'game' ? 'games' : 'toys', id);
      return Response.json({ success: true });
    }

    // Endpoint: POST /api/retail/sync-deals
    else if (request.method === 'POST' && path === '/api/retail/sync-deals') {
      if (!isAuthorizedAdmin(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403 },
        );
      }

      const result = await syncWorkerRetailDeals(env);
      await invalidateEdgeApiCache(request.url);
      return Response.json({ success: true, ...result });
    }

    // Endpoint: POST /api/retail/sync-boutique
    else if (
      request.method === 'POST' &&
      path === '/api/retail/sync-boutique'
    ) {
      if (!isAuthorizedAdmin(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403 },
        );
      }

      const result = await syncWorkerBoutiquePreOrders(env);
      await invalidateEdgeApiCache(request.url);
      return Response.json({ success: true, ...result });
    }

    // Endpoint: GET /api/journal?release_id=:id | ?toy_id=:id | ?id=:entryId
    else if (request.method === 'GET' && path === '/api/journal') {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      if (!sessionUser) {
        return Response.json(
          { authorized: false, entry: null, entries: [] },
          { headers: privateHeaders },
        );
      }

      const entryIdParam = (url.searchParams.get('id') || '').trim();
      const releaseId =
        (url.searchParams.get('release_id') || '').trim() || null;
      const toyId = (url.searchParams.get('toy_id') || '').trim() || null;

      if (entryIdParam) {
        const entryId = Number(entryIdParam);
        if (!Number.isInteger(entryId) || entryId <= 0) {
          return Response.json(
            { error: 'id must be a positive integer.' },
            { status: 400, headers: privateHeaders },
          );
        }
        try {
          const entry = (await env.DB.prepare(JOURNAL_ENTRY_BY_ID_QUERY)
            .bind(entryId, sessionUser.id)
            .first()) as JournalEntryRow | null;
          return Response.json(
            {
              authorized: true,
              entry: entry || null,
              entries: entry ? [entry] : [],
            },
            { headers: privateHeaders },
          );
        } catch {
          const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
          if (!snapshot) return buildD1QuotaExceededResponse();
          const all = buildJournalEntriesFromSnapshot(snapshot, sessionUser.id);
          const entry = all.find((e) => Number(e['id']) === entryId) || null;
          return Response.json(
            {
              authorized: true,
              entry,
              entries: entry ? [entry] : [],
              degraded: true,
            },
            {
              headers: buildR2DegradedHeaders(
                snapshot.timestamp,
                privateHeaders,
              ),
            },
          );
        }
      }

      if (Boolean(releaseId) === Boolean(toyId)) {
        return Response.json(
          {
            error:
              'Provide either release_id or toy_id (exclusively), or entry id.',
          },
          { status: 400, headers: privateHeaders },
        );
      }

      try {
        const { results } = releaseId
          ? await env.DB.prepare(JOURNAL_ENTRIES_BY_RELEASE_QUERY)
              .bind(sessionUser.id, releaseId)
              .all()
          : await env.DB.prepare(JOURNAL_ENTRIES_BY_TOY_QUERY)
              .bind(sessionUser.id, toyId)
              .all();
        const entries = (results || []) as unknown as JournalEntryRow[];
        return Response.json(
          {
            authorized: true,
            entry: entries[0] || null,
            entries,
          },
          { headers: privateHeaders },
        );
      } catch {
        const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const entries = findJournalEntriesFromSnapshot(
          snapshot,
          sessionUser.id,
          releaseId,
          toyId,
        );
        return Response.json(
          {
            authorized: true,
            entry: entries[0] || null,
            entries,
            degraded: true,
          },
          {
            headers: buildR2DegradedHeaders(snapshot.timestamp, privateHeaders),
          },
        );
      }
    }

    // Endpoint: GET /api/journal/entries
    else if (request.method === 'GET' && path === '/api/journal/entries') {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      if (!sessionUser) {
        return Response.json(
          { authorized: false, entries: [] },
          { headers: privateHeaders },
        );
      }

      const journalCacheKey = new Request(
        `https://edge-cache.internal/journal/user:${sessionUser.id}`,
      );
      if (edgeCache && !isNoCache) {
        const cachedJournal = await edgeCache
          .match(journalCacheKey)
          .catch(() => undefined);
        if (cachedJournal) {
          return new Response(cachedJournal.body, {
            status: cachedJournal.status,
            headers: {
              'Content-Type': 'application/json',
              ...privateHeaders,
            },
          });
        }
      }

      try {
        const { results } = await env.DB.prepare(JOURNAL_ENTRIES_ALL_QUERY)
          .bind(sessionUser.id)
          .all();
        const bodyJson = JSON.stringify({
          authorized: true,
          entries: results || [],
        });
        if (edgeCache) {
          await putEdgeCacheEntry(
            edgeCache,
            journalCacheKey,
            new Response(bodyJson, {
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'public, max-age=3600',
              },
            }),
            isNoCache,
            true,
          );
        }
        return new Response(bodyJson, {
          headers: {
            'Content-Type': 'application/json',
            ...privateHeaders,
          },
        });
      } catch {
        const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const entries = buildJournalEntriesFromSnapshot(
          snapshot,
          sessionUser.id,
        );
        return Response.json(
          { authorized: true, entries, degraded: true },
          {
            headers: buildR2DegradedHeaders(snapshot.timestamp, privateHeaders),
          },
        );
      }
    }

    // Endpoint: POST / PATCH /api/journal
    else if (
      (request.method === 'POST' || request.method === 'PATCH') &&
      path === '/api/journal'
    ) {
      if (!sessionUser) {
        return Response.json(
          { error: 'Unauthorized: Authentication required.' },
          { status: 401 },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        id?: number | string | null;
        release_id?: string | null;
        toy_id?: string | null;
        purchase_date?: string | null;
        is_approximate_date?: number | boolean | null;
        price_paid?: number | string | null;
        merchant?: string | null;
        gifted_by?: string | null;
        receipt_url?: string | null;
        notes?: string | null;
      } | null;

      if (!body || typeof body !== 'object') {
        return Response.json(
          { error: 'Invalid JSON payload' },
          { status: 400 },
        );
      }

      const hasExplicitId =
        body.id !== undefined &&
        body.id !== null &&
        String(body.id).trim() !== '';
      const entryId = hasExplicitId ? Number(body.id) : null;
      if (
        hasExplicitId &&
        (!Number.isInteger(entryId) || (entryId as number) <= 0)
      ) {
        return Response.json(
          { error: 'id must be a positive integer.' },
          { status: 400 },
        );
      }

      let existingRow: JournalEntryRow | null = null;
      if (entryId !== null) {
        existingRow = (await env.DB.prepare(JOURNAL_ENTRY_BY_ID_QUERY)
          .bind(entryId, sessionUser.id)
          .first()) as JournalEntryRow | null;
        if (!existingRow) {
          return Response.json(
            { error: 'Journal entry not found.' },
            { status: 404 },
          );
        }
      }

      const releaseId =
        body.release_id !== undefined
          ? (body.release_id || '').trim() || null
          : (existingRow?.release_id ?? null);
      const toyId =
        body.toy_id !== undefined
          ? (body.toy_id || '').trim() || null
          : (existingRow?.toy_id ?? null);

      if (Boolean(releaseId) === Boolean(toyId)) {
        return Response.json(
          {
            error: 'Exactly one of release_id or toy_id must be provided.',
          },
          { status: 400 },
        );
      }

      if (releaseId) {
        const relRow = await env.DB.prepare(
          'SELECT id FROM game_releases WHERE id = ? LIMIT 1',
        )
          .bind(releaseId)
          .first<{ id: string }>();
        if (!relRow) {
          return Response.json(
            { error: 'Referenced game release does not exist.' },
            { status: 404 },
          );
        }
      } else if (toyId) {
        const toyRow = await env.DB.prepare(
          'SELECT id FROM toys WHERE id = ? LIMIT 1',
        )
          .bind(toyId)
          .first<{ id: string }>();
        if (!toyRow) {
          return Response.json(
            { error: 'Referenced toy does not exist.' },
            { status: 404 },
          );
        }
      }

      const { purchaseDate, isApproximateDate } = normalizeJournalDatePayload(
        body.purchase_date,
        body.is_approximate_date,
      );

      let pricePaid: number | null = null;
      if (
        body.price_paid !== null &&
        body.price_paid !== undefined &&
        String(body.price_paid).trim() !== ''
      ) {
        const parsed = Number(body.price_paid);
        if (Number.isNaN(parsed) || parsed < 0) {
          return Response.json(
            { error: 'price_paid must be a non-negative number.' },
            { status: 400 },
          );
        }
        pricePaid = Math.round(parsed * 100) / 100;
      }

      const merchant = normalizeMerchantName(body.merchant);
      const giftedBy = body.gifted_by
        ? String(body.gifted_by).trim() || null
        : null;
      const receiptUrl = normalizeReceiptUrl(body.receipt_url);
      const notes = body.notes ? String(body.notes).trim() || null : null;

      let savedEntry: JournalEntryRow | null = null;
      if (entryId !== null) {
        await env.DB.prepare(UPDATE_JOURNAL_ENTRY_BY_ID_QUERY)
          .bind(
            releaseId,
            toyId,
            purchaseDate,
            isApproximateDate,
            pricePaid,
            merchant,
            giftedBy,
            receiptUrl,
            notes,
            entryId,
            sessionUser.id,
          )
          .run();
        savedEntry = (await env.DB.prepare(JOURNAL_ENTRY_BY_ID_QUERY)
          .bind(entryId, sessionUser.id)
          .first()) as JournalEntryRow | null;
      } else {
        const insertRes = await env.DB.prepare(INSERT_JOURNAL_ENTRY_QUERY)
          .bind(
            sessionUser.id,
            releaseId,
            toyId,
            purchaseDate,
            isApproximateDate,
            pricePaid,
            merchant,
            giftedBy,
            receiptUrl,
            notes,
          )
          .run();
        const newId = Number(insertRes.meta?.last_row_id ?? 0);
        if (newId > 0) {
          savedEntry = (await env.DB.prepare(JOURNAL_ENTRY_BY_ID_QUERY)
            .bind(newId, sessionUser.id)
            .first()) as JournalEntryRow | null;
        }
        if (!savedEntry) {
          const fallbackQuery = releaseId
            ? JOURNAL_ENTRIES_BY_RELEASE_QUERY
            : JOURNAL_ENTRIES_BY_TOY_QUERY;
          const { results } = await env.DB.prepare(fallbackQuery)
            .bind(sessionUser.id, releaseId ?? toyId)
            .all();
          savedEntry =
            ((results || [])[0] as unknown as JournalEntryRow) || null;
        }
      }

      if (edgeCache) {
        await edgeCache
          .delete(
            new Request(
              `https://edge-cache.internal/journal/user:${sessionUser.id}`,
            ),
          )
          .catch(() => {});
      }
      await markDbDirty(env);
      return Response.json({ success: true, entry: savedEntry });
    }

    // Endpoint: DELETE /api/journal?id=:entryId | ?release_id=:id | ?toy_id=:id
    else if (request.method === 'DELETE' && path === '/api/journal') {
      if (!sessionUser) {
        return Response.json(
          { error: 'Unauthorized: Authentication required.' },
          { status: 401 },
        );
      }

      const idParam = (url.searchParams.get('id') || '').trim();
      const releaseId =
        (url.searchParams.get('release_id') || '').trim() || null;
      const toyId = (url.searchParams.get('toy_id') || '').trim() || null;

      if (idParam) {
        const entryId = Number(idParam);
        if (!Number.isInteger(entryId) || entryId <= 0) {
          return Response.json(
            { error: 'id must be a positive integer.' },
            { status: 400 },
          );
        }
        await env.DB.prepare(DELETE_JOURNAL_ENTRY_BY_ID_QUERY)
          .bind(entryId, sessionUser.id)
          .run();
      } else if (Boolean(releaseId) !== Boolean(toyId)) {
        if (releaseId) {
          await env.DB.prepare(DELETE_JOURNAL_ENTRIES_BY_RELEASE_QUERY)
            .bind(sessionUser.id, releaseId)
            .run();
        } else if (toyId) {
          await env.DB.prepare(DELETE_JOURNAL_ENTRIES_BY_TOY_QUERY)
            .bind(sessionUser.id, toyId)
            .run();
        }
      } else {
        return Response.json(
          {
            error:
              'Valid id, release_id, or toy_id is required for DELETE /api/journal.',
          },
          { status: 400 },
        );
      }

      if (edgeCache) {
        await edgeCache
          .delete(
            new Request(
              `https://edge-cache.internal/journal/user:${sessionUser.id}`,
            ),
          )
          .catch(() => {});
      }
      await markDbDirty(env);
      return Response.json({ success: true });
    }

    // Endpoint: GET /api/notifications/vapid-public-key
    else if (
      request.method === 'GET' &&
      path === '/api/notifications/vapid-public-key'
    ) {
      if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) {
        return Response.json(
          {
            configured: false,
            error: 'Web Push notifications are not configured.',
          },
          { status: 503 },
        );
      }
      return Response.json({
        configured: true,
        publicKey: env.VAPID_PUBLIC_KEY,
      });
    }

    // Endpoint: POST /api/notifications/subscribe
    else if (
      request.method === 'POST' &&
      path === '/api/notifications/subscribe'
    ) {
      if (!sessionUser) {
        return Response.json(
          { error: 'Unauthorized: Authentication required.' },
          { status: 401 },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        endpoint?: string;
        keys?: { p256dh?: string; auth?: string };
        preferences?: Record<string, unknown>;
      } | null;

      if (!body?.endpoint || !body?.keys?.p256dh || !body?.keys?.auth) {
        return Response.json(
          {
            error:
              'Invalid subscription payload: endpoint and keys (p256dh, auth) are required.',
          },
          { status: 400 },
        );
      }

      if (!isAllowedPushEndpoint(body.endpoint, isLoopbackRequest(url))) {
        return Response.json(
          {
            error:
              'Invalid push endpoint: must be a trusted HTTPS Web Push service.',
          },
          { status: 400 },
        );
      }

      const existingOwner = await env.DB.prepare(
        'SELECT user_id FROM push_subscriptions WHERE endpoint = ?',
      )
        .bind(body.endpoint)
        .first<{ user_id: number } | null>();

      if (existingOwner && existingOwner.user_id !== sessionUser.id) {
        return Response.json(
          {
            error: 'Forbidden: Subscription endpoint belongs to another user.',
          },
          { status: 403 },
        );
      }

      const id = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const userAgent = request.headers.get('User-Agent') || null;
      const prefsJson = JSON.stringify(body.preferences || {});

      await env.DB.prepare(
        `INSERT INTO push_subscriptions (
             id, user_id, endpoint, p256dh, auth, preferences_json, user_agent, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(endpoint) DO UPDATE SET
             p256dh = excluded.p256dh,
             auth = excluded.auth,
             preferences_json = excluded.preferences_json,
             user_agent = excluded.user_agent,
             updated_at = excluded.updated_at
           WHERE push_subscriptions.user_id = excluded.user_id`,
      )
        .bind(
          id,
          sessionUser.id,
          body.endpoint,
          body.keys.p256dh,
          body.keys.auth,
          prefsJson,
          userAgent,
          nowIso,
          nowIso,
        )
        .run();

      return Response.json({ success: true, id });
    }

    // Endpoint: PUT /api/notifications/preferences
    else if (
      request.method === 'PUT' &&
      path === '/api/notifications/preferences'
    ) {
      if (!sessionUser) {
        return Response.json(
          { error: 'Unauthorized: Authentication required.' },
          { status: 401 },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        endpoint?: string;
        preferences?: Record<string, unknown>;
      } | null;

      if (!body?.endpoint || !body?.preferences) {
        return Response.json(
          {
            error: 'Invalid payload: endpoint and preferences are required.',
          },
          { status: 400 },
        );
      }

      if (!isAllowedPushEndpoint(body.endpoint, isLoopbackRequest(url))) {
        return Response.json(
          {
            error:
              'Invalid push endpoint: must be a trusted HTTPS Web Push service.',
          },
          { status: 400 },
        );
      }

      const nowIso = new Date().toISOString();
      const prefsJson = JSON.stringify(body.preferences);

      await env.DB.prepare(
        `UPDATE push_subscriptions
           SET preferences_json = ?, updated_at = ?
           WHERE endpoint = ? AND user_id = ?`,
      )
        .bind(prefsJson, nowIso, body.endpoint, sessionUser.id)
        .run();

      return Response.json({ success: true });
    }

    // Endpoint: POST /api/notifications/unsubscribe
    else if (
      request.method === 'POST' &&
      path === '/api/notifications/unsubscribe'
    ) {
      if (!sessionUser) {
        return Response.json(
          { error: 'Unauthorized: Authentication required.' },
          { status: 401 },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        endpoint?: string;
      } | null;
      if (!body?.endpoint) {
        return Response.json(
          { error: 'Endpoint is required.' },
          { status: 400 },
        );
      }

      if (!isAllowedPushEndpoint(body.endpoint, isLoopbackRequest(url))) {
        return Response.json(
          {
            error:
              'Invalid push endpoint: must be a trusted HTTPS Web Push service.',
          },
          { status: 400 },
        );
      }

      await env.DB.prepare(
        'DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?',
      )
        .bind(body.endpoint, sessionUser.id)
        .run();

      return Response.json({ success: true });
    }

    // Endpoint: POST /api/notifications/test
    else if (request.method === 'POST' && path === '/api/notifications/test') {
      if (!sessionUser) {
        return Response.json(
          { error: 'Unauthorized: Authentication required.' },
          { status: 401 },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        endpoint?: string;
      } | null;
      if (!body?.endpoint) {
        return Response.json(
          { error: 'Endpoint is required.' },
          { status: 400 },
        );
      }

      if (!isAllowedPushEndpoint(body.endpoint, isLoopbackRequest(url))) {
        return Response.json(
          {
            error:
              'Invalid push endpoint: must be a trusted HTTPS Web Push service.',
          },
          { status: 400 },
        );
      }

      const sub = await env.DB.prepare(
        'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE endpoint = ? AND user_id = ?',
      )
        .bind(body.endpoint, sessionUser.id)
        .first<{ endpoint: string; p256dh: string; auth: string } | null>();

      if (!sub) {
        return Response.json(
          { error: 'Subscription not found.' },
          { status: 404 },
        );
      }

      const nowMs = Date.now();
      const testId = `test-alert-${crypto.randomUUID()}`;
      const result = await sendWebPushNotification(
        sub,
        {
          title: '🔔 Deal Alerts Active',
          body: 'Push notifications are successfully configured for your device!',
          icon: '/icons/icon-192.png',
          badge: '/icons/badge-96.png',
          tag: testId,
          timestamp: nowMs,
          data: { url: '/', testId },
        },
        {
          publicKey: env.VAPID_PUBLIC_KEY,
          privateKey: env.VAPID_PRIVATE_KEY,
          subject: resolveVapidSubject(undefined, request.url, env.ADMIN_EMAIL),
          fetchFn: fetch,
          allowTestHost: isLoopbackRequest(url),
          urgency: 'high',
        },
      );

      if (result.shouldDelete) {
        await env.DB.prepare(
          'DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?',
        )
          .bind(body.endpoint, sessionUser.id)
          .run();
      }

      return Response.json({ ...result, testId });
    }

    // Endpoint: GET /api/prices/cached (?sync=1 bypasses 5m L1 Edge Cache and reads R2 L2)
    else if (request.method === 'GET' && path === '/api/prices/cached') {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      if (!isMarketPricingAuthorized(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403, headers: privateHeaders },
        );
      }
      const bypassL1 = url.searchParams.get('sync') === '1';
      const [prices, overrides] = await Promise.all([
        readAllCachedMarketPrices(env, { bypassL1 }),
        loadAllPriceQueryOverrides(env),
      ]);
      return Response.json(
        {
          configured: isEbayConfigured(env),
          prices,
          overrides,
          serverTime: new Date().toISOString(),
        },
        { headers: privateHeaders },
      );
    }

    // Endpoint: POST /api/prices/live
    else if (request.method === 'POST' && path === '/api/prices/live') {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      if (!isMarketPricingAuthorized(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403, headers: privateHeaders },
        );
      }
      const rl = checkWorkerRateLimit(
        'prices-live',
        getRateLimitClientKey(request, sessionUser),
        20,
        60_000,
      );
      if (!rl.allowed) {
        return Response.json(
          {
            error:
              'Too many live price checks requested. Please wait before trying again.',
          },
          {
            status: 429,
            headers: {
              ...privateHeaders,
              'Retry-After': String(rl.retryAfterSec),
            },
          },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        itemType?: string;
        itemId?: string;
        force?: boolean;
      } | null;
      const itemType = body?.itemType;
      const itemId = (body?.itemId || '').trim();
      if ((itemType !== 'game' && itemType !== 'toy') || !itemId) {
        return Response.json(
          { error: 'Valid itemType (game|toy) and itemId are required.' },
          { status: 400, headers: privateHeaders },
        );
      }

      if (!isEbayConfigured(env)) {
        return Response.json(
          {
            error:
              'eBay Browse API credentials (EBAY_CLIENT_ID / EBAY_CLIENT_SECRET) are not configured.',
            code: 'ebay_not_configured',
          },
          { status: 503, headers: privateHeaders },
        );
      }

      try {
        const result = await fetchLiveItemMarketPrice(env, itemType, itemId, {
          force: Boolean(body?.force),
        });
        if (!result.price && result.error === 'Item not found in catalog.') {
          return Response.json(
            { error: result.error },
            { status: 404, headers: privateHeaders },
          );
        }
        return Response.json(result, { headers: privateHeaders });
      } catch (err) {
        if (err instanceof EbayNotConfiguredError) {
          return Response.json(
            { error: err.message, code: 'ebay_not_configured' },
            { status: 503, headers: privateHeaders },
          );
        }
        if (err instanceof EbayRateLimitError) {
          return Response.json(
            {
              error: err.message,
              code: 'ebay_rate_limited',
              retryAfterSec: err.retryAfterSec,
            },
            {
              status: 429,
              headers: {
                ...privateHeaders,
                'Retry-After': String(err.retryAfterSec),
              },
            },
          );
        }
        throw err;
      }
    }

    // Endpoint: POST /api/prices/live-batch
    else if (request.method === 'POST' && path === '/api/prices/live-batch') {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      if (!isMarketPricingAuthorized(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403, headers: privateHeaders },
        );
      }
      const rl = checkWorkerRateLimit(
        'prices-live-batch',
        getRateLimitClientKey(request, sessionUser),
        120,
        60_000,
      );
      if (!rl.allowed) {
        return Response.json(
          {
            error:
              'Batch price scan rate limit exceeded. Please wait before continuing.',
          },
          {
            status: 429,
            headers: {
              ...privateHeaders,
              'Retry-After': String(rl.retryAfterSec),
            },
          },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        items?: Array<{ itemType?: string; itemId?: string }>;
        force?: boolean;
      } | null;
      const rawItems = Array.isArray(body?.items) ? body.items : [];
      if (rawItems.length === 0 || rawItems.length > MAX_LIVE_BATCH_ITEMS) {
        return Response.json(
          {
            error: `items must be an array of 1 to ${MAX_LIVE_BATCH_ITEMS} entries.`,
          },
          { status: 400, headers: privateHeaders },
        );
      }

      const validItems: Array<{ itemType: 'game' | 'toy'; itemId: string }> =
        [];
      for (const entry of rawItems) {
        const it = entry?.itemType;
        const id = (entry?.itemId || '').trim();
        if ((it !== 'game' && it !== 'toy') || !id) {
          return Response.json(
            {
              error:
                'Every item must include valid itemType (game|toy) and itemId.',
            },
            { status: 400, headers: privateHeaders },
          );
        }
        validItems.push({ itemType: it, itemId: id });
      }

      if (!isEbayConfigured(env)) {
        return Response.json(
          {
            error:
              'eBay Browse API credentials (EBAY_CLIENT_ID / EBAY_CLIENT_SECRET) are not configured.',
            code: 'ebay_not_configured',
          },
          { status: 503, headers: privateHeaders },
        );
      }

      try {
        const result = await fetchLiveBatchMarketPrices(env, validItems, {
          force: Boolean(body?.force),
        });
        return Response.json(result, { headers: privateHeaders });
      } catch (err) {
        if (err instanceof EbayNotConfiguredError) {
          return Response.json(
            { error: err.message, code: 'ebay_not_configured' },
            { status: 503, headers: privateHeaders },
          );
        }
        throw err;
      }
    }

    // Endpoint: PUT /api/prices/override (Admin-only)
    else if (request.method === 'PUT' && path === '/api/prices/override') {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      if (!isAuthorizedAdmin(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403, headers: privateHeaders },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        itemType?: string;
        itemId?: string;
        customQuery?: string | null;
        refreshNow?: boolean;
      } | null;
      const itemType = body?.itemType;
      const itemId = (body?.itemId || '').trim();
      if ((itemType !== 'game' && itemType !== 'toy') || !itemId) {
        return Response.json(
          { error: 'Valid itemType (game|toy) and itemId are required.' },
          { status: 400, headers: privateHeaders },
        );
      }
      const customQuery =
        body?.customQuery === null || body?.customQuery === undefined
          ? null
          : String(body.customQuery).trim();
      if (customQuery && customQuery.length > 160) {
        return Response.json(
          { error: 'customQuery must be 160 characters or fewer.' },
          { status: 400, headers: privateHeaders },
        );
      }

      let saved: { itemId: string; customQuery: string | null };
      try {
        saved = await savePriceQueryOverride(
          env,
          itemType,
          itemId,
          customQuery,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Safe regex boundary: detects missing `price_query_overrides` migration table error from SQLite.
        if (/no such table:\s*price_query_overrides/i.test(msg)) {
          return Response.json(
            {
              error:
                'price_query_overrides table is not migrated yet. Apply migrations/schema.sql first.',
              code: 'table_not_migrated',
            },
            { status: 503, headers: privateHeaders },
          );
        }
        throw err;
      }

      let price = null;
      let priceError: string | null = null;
      if (body?.refreshNow) {
        if (!isEbayConfigured(env)) {
          priceError =
            'Query saved, but eBay API credentials are not yet configured.';
        } else {
          try {
            const refreshed = await fetchLiveItemMarketPrice(
              env,
              itemType,
              saved.itemId,
              { force: true },
            );
            price = refreshed.price;
            priceError = refreshed.error ?? null;
          } catch (err) {
            priceError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      return Response.json(
        {
          success: true,
          itemType,
          itemId: saved.itemId,
          customQuery: saved.customQuery,
          price,
          priceError,
        },
        { headers: privateHeaders },
      );
    }

    // Endpoint: GET /api/prices/rate-limits (Admin-only)
    else if (request.method === 'GET' && path === '/api/prices/rate-limits') {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      if (!isAuthorizedAdmin(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403, headers: privateHeaders },
        );
      }
      const diag = await getMarketPricingDiagnostics(env);
      return Response.json(diag, { headers: privateHeaders });
    }

    // Endpoint: POST /api/prices/cache/clear (Admin-only)
    else if (request.method === 'POST' && path === '/api/prices/cache/clear') {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      if (!isAuthorizedAdmin(request, env, sessionUser)) {
        return Response.json(
          { error: 'Unauthorized: Admin authentication required.' },
          { status: 403, headers: privateHeaders },
        );
      }
      await clearAllEbayPriceShards(env);
      return Response.json({ cleared: true }, { headers: privateHeaders });
    }

    // Endpoint: GET /api/config
    else if (request.method === 'GET' && path === '/api/config') {
      const appName = env.APP_NAME || 'Collection Tracker';
      const shortName = env.APP_SHORT_NAME || env.APP_NAME || 'Tracker';
      const tagline =
        env.APP_TAGLINE || 'Physical Game & Toy Collection Tracker';
      const authorName = env.APP_AUTHOR || appName;
      return Response.json(
        {
          appName,
          shortName,
          tagline,
          authorName,
          logoUrl: '/favicon.svg',
          oidcIssuer: getOidcIssuer(env),
          oidcClientId: getOidcClientId(env),
          accountHubUrl: getAccountHubUrl(env),
          repoUrl: env.APP_REPO_URL || null,
        },
        {
          headers: {
            'Cache-Control': 'public, max-age=3600',
          },
        },
      );
    }

    // Endpoint: GET /manifest.webmanifest
    else if (request.method === 'GET' && path === '/manifest.webmanifest') {
      const appName = env.APP_NAME || 'Collection Tracker';
      const shortName = env.APP_SHORT_NAME || env.APP_NAME || 'Tracker';
      return Response.json(
        {
          name: appName,
          short_name: shortName,
          start_url: '/',
          scope: '/',
          display: 'standalone',
          handle_links: 'preferred',
          launch_handler: {
            client_mode: ['navigate-existing', 'auto'],
          },
          background_color: '#121214',
          theme_color: '#121214',
          icons: [
            {
              src: '/favicon.svg',
              sizes: 'any',
              type: 'image/svg+xml',
              purpose: 'any',
            },
            {
              src: '/icons/icon-192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/icons/icon-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/icons/icon-maskable-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
            {
              src: '/icons/badge-96.png',
              sizes: '96x96',
              type: 'image/png',
              purpose: 'monochrome',
            },
          ],
        },
        {
          headers: {
            'Content-Type': 'application/manifest+json; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
          },
        },
      );
    }

    // Endpoint: GET /favicon.svg (override if provided via env)
    else if (
      request.method === 'GET' &&
      path === '/favicon.svg' &&
      env.CUSTOM_FAVICON_SVG
    ) {
      return new Response(env.CUSTOM_FAVICON_SVG, {
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
        },
      });
    }

    if (path.startsWith('/api/')) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }

    /**
     * FALLBACK: Serve from Static Assets
     */
    return env.ASSETS.fetch(request);
  } catch (e: unknown) {
    if (isD1QuotaOrReadError(e)) {
      return buildD1QuotaExceededResponse();
    }
    const errorMessage =
      e instanceof Error ? e.message : 'Internal Server Error';
    console.error('Worker Error:', errorMessage);
    return Response.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
