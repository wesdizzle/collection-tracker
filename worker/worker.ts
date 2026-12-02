/**
 * PRODUCTION CLOUDFLARE WORKER
 *
 * This worker acts as the edge API, static asset server, and automated backup engine
 * for the Collection Tracker.
 *
 * ARCHITECTURAL DESIGN:
 * 1. **Centralized Query Sharing**: Imports SQL constants and PLATFORM_MAP from `../shared/queries`
 *    to ensure query consistency between environments.
 * 2. **Workers Assets Integration**: Seamlessly serves the Angular SPA via `env.ASSETS` fallback.
 * 3. **Role-Based Edge Authentication**: Gates mutation endpoints (`/api/collection/toggle`,
 *    `/api/collection/sort`, `/api/admin/catalog-seed`) behind OIDC 1.0 /
 *    OAuth 2.1 + PKCE (`S256`) session validation while public browsing is uninhibited.
 * 4. **Automated R2 Snapshots**: Implements a `scheduled` cron handler that automatically dumps
 *    all D1 tables into structured, timestamped JSON backups in Cloudflare R2 indefinitely.
 * 5. **Autonomous Catalog Ingestion**: Connects directly to IGDB via Twitch OAuth secrets,
 *    AmiiboAPI, boutique stores, and retail feeds on scheduled crons.
 */

import {
  PLATFORMS_LIST_QUERY,
  getRomGroupingKey,
  PLATFORM_MAP,
  buildTargetedCompanionByCrcBatchQuery,
  buildTargetedCompanionByGameIdQuery,
  buildTargetedCompanionByTitleQuery,
  buildTargetedCompanionByIgdbIdQuery,
  buildTargetedCompanionByVersionParentQuery,
  buildVersionParentChildrenCompanionQuery,
  getRelatedGameIdsForCompanion,
  getRelatedGameTitlesForCompanion,
  CompanionDiscCandidateRow,
  SharedMediaReleaseLink,
  enrichGameDetailWithCompanionsAndVouchers,
  isOfficialIGDBGame,
  JournalEntryRow,
  RESOLVE_CANONICAL_GAME_ID_QUERY,
  getResolveCanonicalGameIdParams,
  JOURNAL_ENTRY_BY_ITEM_QUERY,
  JOURNAL_ENTRIES_ALL_QUERY,
  UPSERT_JOURNAL_ENTRY_QUERY,
  DELETE_JOURNAL_ENTRY_QUERY,
  normalizeJournalDatePayload,
  normalizeMerchantName,
  normalizeReceiptUrl,
  parseGameMetadataOnce,
  ConstituentGameLink,
  resolveLocalizedReleaseTitle,
  postProcessGameListRows,
  postProcessToyListRows,
  buildGamesListQuery,
  buildCatalogGamesChunkQuery,
  buildCatalogDeltaGamesQuery,
  CATALOG_GAMES_CHUNK_SIZE,
  CATALOG_GAMES_PER_CHUNK,
  CATALOG_GAMES_CHUNK_BOUND_QUERY,
  CATALOG_CHUNK_SCHEMA_VERSION,
  CATALOG_MAX_GAME_STABLE_ID_QUERY,
  CATALOG_MAX_TOY_STABLE_ID_QUERY,
  GAMES_HAS_MANY_ROWS_QUERY,
  USER_GAME_RELEASES_OVERLAY_QUERY,
  USER_GAMES_OVERLAY_QUERY,
  USER_TOYS_OVERLAY_QUERY,
  TOYS_DELTA_LIST_QUERY,
  ACTIVE_GAMES_LIST_WHERE_CLAUSE,
  ACTIVE_GAMES_PUBLIC_WHERE_CLAUSE,
  buildGameDetailQuery,
  getGameDetailQueryParams,
  buildGameReleasesByGameIdQuery,
  buildBundledGamesByParentQuery,
  buildToysListQuery,
  buildToyDetailQuery,
  buildCompatibleToysForGameQuery,
  buildCompatibleGamesForToyQuery,
  resolveIgdbLocalizedCoverUrl,
  type IgdbLocalizationEntry,
  DEFAULT_USER_HOME_REGION,
} from '../shared/queries';
import {
  getHardwareRevisionSiblingPlatformId,
  getIgdbCompanionPlatformIds,
  getIgdbQueryPlatformIds,
  normalizeLegacyPlatformId,
  registerIgdbAliasPlatforms,
} from '../shared/igdb_platforms';
import {
  extractDiscLabel,
  isIgnoredFormatRelease,
  isPackInCompanionDemoRom,
  isPlatformMatch,
  isRegionMatchingHome,
} from '../shared/source_format';
import {
  CANONICAL_BUNDLES,
  CanonicalLinkingExclusivityGuard,
  cleanTitleWithoutParentheticals,
  composeMergedReleaseVariant,
  deduplicateDatReleases,
  detectPhysicalReleaseStatus,
  findCanonicalBundle,
  findUpgradeableCoarseRelease,
  getCanonicalSourcePriority,
  hasEmbeddedEditionMismatchOnNullVariants,
  hasSamePhysicalRomCrc,
  isCanonicalNoiseTitle,
  isCoarseExistenceRelease,
  isCoarseExistenceSource,
  isCoarseReleaseSubsumedByExisting,
  isExistingReleaseCoveringCandidate,
  isIdenticalPhysicalMediaSignature,
  isPlatformSourceComplete,
  isRedundantNullCrcReleaseForExisting,
  isStorefrontExistenceSource,
  isVariantRedundantWithTitleOrMedia,
  mergeCanonicalRegions,
  normalizeSerialTokens,
  regionsOverlap,
  resolveStorefrontCanonicalSignature,
  serialCodesOverlap,
  CanonicalRelease,
} from '../shared/canonical_releases';
import {
  NO_INTRO_TARGETS,
  NoIntroPlatformTarget,
  REDUMP_TARGETS,
  REDUMP_WIP_TARGETS,
  getNoIntroSlug,
  getNoIntroSpludlowUrl,
  getRedumpInfoDatUrl,
} from '../shared/dat_targets';
import { parseDatContent } from '../shared/dat_parser';
import {
  MAME_NEOGEO_XML_URL,
  parseMameNeoGeoXml,
} from '../shared/neogeo_parser';
import { extractFirstMatchingZipEntry, isZipBuffer } from '../shared/zip';
import {
  fetchSwitchSpreadsheetTabs,
  parseSwitchRevisionsCsv,
  PAST_REVISION_TITLE_ALIASES,
} from '../shared/switch_revisions';
import {
  areCanonicalTitlesSequelCompatible,
  buildCanonicalLinkerMatchKeys,
  buildDetailedIgdbMatchVariants,
  cleanTitleForIgdbLookup,
  extractPhysicalEditionForVariant,
  extractTitleSequelSignature,
  gameMatchesReleaseWithAlternatives,
  generateEditionSplitCandidates,
  hasMetadataConstituentGames,
  isStructuralCompilationOrBundle,
  normalizeForIgdbMatch,
  normalizeInvertedArticle,
  normalizeSafeSequelNumerals,
  normalizeTitleForMatching,
  parseComboCartConstituentTitles,
  resolveCanonicalDisplayTitle,
  resolveEditionSplitWithCatalog,
  stripBoutiqueCatalogPrefix,
  stripEditionSuffix,
  stripIgdbEditionWrapper,
} from '../shared/title_matching';
import { PS5DB_CSV_URL, parsePs5DbCsv } from '../shared/ps5db';
import { PSVITADB_CSV_URL, parsePsVitaDbCsv } from '../shared/psvitadb';
import {
  DEFAULT_SERIALSTATION_PLATFORM_IDS,
  SERIALSTATION_PAGE_LIMIT,
  SERIALSTATION_RELEASES_URL,
  SerialStationReleaseItem,
  parseSerialStationRecords,
} from '../shared/serialstation';
import { MULTI_POSE_AMIIBO_EXPANSIONS } from '../shared/amiibo_poses';
import {
  AmiiboApiUsageItem,
  ToyCompatibilityGameInput,
  ToyCompatibilityToyInput,
  ToyGameCompatibilityRow,
  buildAmiiboCompatibilityEntries,
} from '../shared/toy_compatibility';
import {
  computeGameCanonicalSeries,
  computeGameCanonicalSeriesWithSource,
} from '../shared/canonical_series';
import {
  fetchAllRetailDeals,
  fetchAllRetailPreOrders,
  fetchRetailBackCatalogSlice,
  parseRetailBackCatalogSliceCursor,
  isNonGameRetailTitle,
  isStorefrontNonGameOrMultiBoxBundle,
  matchRetailGameProduct,
  matchRetailToyProduct,
  resolveRetailPlatformId,
  cleanRetailTitle,
  CandidateGame,
  CandidateToy,
  RetailDealItem,
} from '../shared/retail';
import {
  classifyStorefrontProduct,
  resolveStorefrontPublisher,
  stripAmbiguousChoiceEdition,
} from '../shared/storefront_classifier';
import {
  TrackingRuleGameInput,
  normalizeAutoSeekReleaseScope,
  selectTrackingRuleTargetsForGame,
} from '../shared/tracking_rules';
import {
  NSCOLLECTORS_TABS,
  getNsCollectorsCsvUrl,
  parseNsCollectorsCsv,
} from '../shared/nscollectors';
import {
  sendWebPushNotification,
  resolveVapidSubject,
  isAllowedPushEndpoint,
  WebPushNotificationPayload,
} from './web_push';
import {
  OIDC_STATE_TTL_SECONDS,
  DEFAULT_SESSION_DAYS,
  SessionUser,
  OidcIdTokenClaims,
  signSession,
  verifySession,
  generateRandomBase64Url,
  computePkceCodeChallenge,
  signOidcStateCookie,
  verifyOidcStateCookie,
  verifyOidcIdToken,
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
  resolveStrongSecret,
  isCrossOriginMutatingRequest,
  buildCspHeader,
  kitWithSecurityHeaders,
  timingSafeEqualStrings,
  ALLOWED_HOME_REGIONS,
  normalizeHomeRegion,
} from './auth';
import {
  performScheduledBackup as kitPerformScheduledBackup,
  KIT_DEGRADED_HEADER,
  KIT_SNAPSHOT_TIMESTAMP_HEADER,
  loadR2LatestSnapshot,
  resetR2SnapshotCache,
  isD1QuotaOrReadError,
  R2BackupSnapshot,
} from '@wesdizzle/app-kit/worker';
import {
  fetchBoutiquePreOrders,
  fetchLimitedGameNewsReleases,
  BoutiquePreOrder,
} from '../shared/physical_feeds';
import { DealNotificationPreferences } from '../src/app/core/models/collection.models';
import {
  EbayNotConfiguredError,
  EbayRateLimitError,
  isEbayConfigured,
  resetEbayTokenCache,
} from './ebay_client';
import {
  clearAllEbayPriceShards,
  fetchLiveBatchMarketPrices,
  fetchLiveItemMarketPrice,
  getMarketPricingDiagnostics,
  loadAllPriceQueryOverrides,
  MAX_LIVE_BATCH_ITEMS,
  purgeSingleExpiredPriceShard,
  readAllCachedMarketPrices,
  savePriceQueryOverride,
} from './market_pricing';
import { PRICE_CACHE_SHARD_COUNT } from '../shared/market_pricing';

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

export const DEFAULT_ADMIN_SESSION_DAYS = 30; // 30 days

interface DbGame {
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

let cachedTwitchToken: { token: string; expiresAt: number } | null = null;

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

let lastKnownOrigin: string | null = null;
const trackedEdgeCacheUrls = new Set<string>();

async function putEdgeCacheEntry(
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
    const rawOrigin = originUrl || lastKnownOrigin;
    if (!rawOrigin) return;
    const origin = new URL(rawOrigin).origin;
    const paths = ['/api/games', '/api/toys', '/api/platforms'];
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

    // Deterministically purge user-scoped edge cache keys across isolates
    const userIds = Array.from(
      new Set([1, ...(options?.userId ? [options.userId] : [])]),
    );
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

    for (const urlStr of trackedEdgeCacheUrls) {
      await edgeCache.delete(new Request(urlStr)).catch(() => {});
    }
    trackedEdgeCacheUrls.clear();

    if (options?.invalidateCatalog) {
      cachedCatalogDeltaGames = null;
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
  cachedCatalogManifest = null;
  cachedCatalogToys = null;
  cachedCatalogDeltaGames = null;
  resetEbayTokenCache();
  resetR2SnapshotCache();
}

function getRateLimitClientKey(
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

function checkWorkerRateLimit(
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

let cachedPlatformMetadata: {
  parentMap: Map<number, number>;
  igdbToPlatformId: Map<
    number,
    { id: number; displayName: string; launchDate: string | null }
  >;
  expiresAt: number;
} | null = null;

export function invalidateSeriesScanCache() {
  cachedPlatformMetadata = null;
  cachedCatalogManifest = null;
  cachedCatalogToys = null;
  resetR2SnapshotCache();
}

export async function getCachedPlatformMetadata(env: Env): Promise<{
  parentMap: Map<number, number>;
  igdbToPlatformId: Map<
    number,
    { id: number; displayName: string; launchDate: string | null }
  >;
}> {
  if (cachedPlatformMetadata && cachedPlatformMetadata.expiresAt > Date.now()) {
    return cachedPlatformMetadata;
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

  cachedPlatformMetadata = {
    parentMap,
    igdbToPlatformId,
    expiresAt: Date.now() + 60 * 60 * 1000,
  };
  return cachedPlatformMetadata;
}

export interface IgdbReleaseDateEntry {
  platform?: number | { id: number };
  region?: number;
  release_region?: number;
  date?: number;
}

export interface IgdbRelatedEditionRef {
  id: number;
  name?: string;
  platforms?: Array<number | { id: number }>;
}

const IGDB_RELEASE_REGION_PREFERENCES: Record<
  string,
  { primary: number[]; secondary: number[] }
> = {
  NA: { primary: [2], secondary: [8] },
  USA: { primary: [2], secondary: [8] },
  US: { primary: [2], secondary: [8] },
  'NORTH AMERICA': { primary: [2], secondary: [8] },
  CANADA: { primary: [2], secondary: [8] },
  EU: { primary: [1], secondary: [8] },
  EUROPE: { primary: [1], secondary: [8] },
  UK: { primary: [1], secondary: [8] },
  GERMANY: { primary: [1], secondary: [8] },
  FRANCE: { primary: [1], secondary: [8] },
  SPAIN: { primary: [1], secondary: [8] },
  ITALY: { primary: [1], secondary: [8] },
  AU: { primary: [3], secondary: [1, 8] },
  AUSTRALIA: { primary: [3], secondary: [1, 8] },
  NZ: { primary: [4, 3], secondary: [1, 8] },
  'NEW ZEALAND': { primary: [4, 3], secondary: [1, 8] },
  JP: { primary: [5], secondary: [7, 8] },
  JAPAN: { primary: [5], secondary: [7, 8] },
  AS: { primary: [7, 5], secondary: [8] },
  ASIA: { primary: [7, 5], secondary: [8] },
  KR: { primary: [9], secondary: [7, 8] },
  KOREA: { primary: [9], secondary: [7, 8] },
  CH: { primary: [6], secondary: [7, 8] },
  CHINA: { primary: [6], secondary: [7, 8] },
  BR: { primary: [10], secondary: [2, 8] },
  BRAZIL: { primary: [10], secondary: [2, 8] },
  WW: { primary: [8], secondary: [2, 1, 5] },
  WORLD: { primary: [8], secondary: [2, 1, 5] },
  WORLDWIDE: { primary: [8], secondary: [2, 1, 5] },
};

export function extractIgdbPlatformIds(
  platforms?: Array<number | { id: number }>,
): number[] {
  if (!Array.isArray(platforms)) return [];
  const out: number[] = [];
  for (const p of platforms) {
    const id = typeof p === 'number' ? p : p?.id;
    if (typeof id === 'number' && Number.isFinite(id)) {
      out.push(id);
    }
  }
  return out;
}

export { getIgdbCompanionPlatformIds };

function toIsoDateFromIgdbValue(
  val: number | string | null | undefined,
): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    // Safe regex boundary: validates strict ISO YYYY-MM-DD calendar date format.
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    const iso = new Date(val * 1000).toISOString().split('T')[0];
    // Safe regex boundary: verifies serialized Unix-epoch date produces strict ISO YYYY-MM-DD format.
    return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
  }
  return null;
}

function subtractDaysFromIsoDate(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms - days * 86400 * 1000).toISOString().split('T')[0];
}

/**
 * Resolves the platform-specific (and region-preferred) ISO release date (`YYYY-MM-DD`)
 * from an IGDB `release_dates` array, enforcing hardware launch date floors and supporting
 * companion hardware IDs (Famicom `99` <-> NES `18`, Super Famicom `58` <-> SNES `19`,
 * PlayStation VR `165` <-> PS4 `48`, PlayStation VR2 `390` <-> PS5 `167`).
 * Only falls back to `fallbackFirstReleaseDate` when no platform-specific entry exists
 * and `fallbackFirstReleaseDate >= platformLaunchDate`.
 */
export function resolveIgdbPlatformReleaseDate(
  releaseDates: IgdbReleaseDateEntry[] | undefined | null,
  igdbPlatformId: number | null | undefined,
  platformLaunchDate: string | null | undefined,
  preferredRegion?: string | null,
  fallbackFirstReleaseDate?: number | string | null,
): string | null {
  const launchFloor = toIsoDateFromIgdbValue(platformLaunchDate);
  const fallbackIso = toIsoDateFromIgdbValue(fallbackFirstReleaseDate);

  if (
    !igdbPlatformId ||
    !Array.isArray(releaseDates) ||
    releaseDates.length === 0
  ) {
    if (fallbackIso && (!launchFloor || fallbackIso >= launchFloor)) {
      return fallbackIso;
    }
    return null;
  }

  const regionParts = (preferredRegion || 'USA')
    .split(',')
    .map((p) => p.trim().toUpperCase())
    .filter(Boolean);
  const isJapanPreferred =
    regionParts.length > 0 &&
    (regionParts[0] === 'JAPAN' || regionParts[0] === 'JP');

  const primaryRegionIds = new Set<number>();
  const secondaryRegionIds = new Set<number>();
  for (const part of regionParts) {
    const pref = IGDB_RELEASE_REGION_PREFERENCES[part];
    if (pref) {
      for (const r of pref.primary) primaryRegionIds.add(r);
      for (const r of pref.secondary) secondaryRegionIds.add(r);
    }
  }
  if (primaryRegionIds.size === 0) {
    primaryRegionIds.add(2);
    secondaryRegionIds.add(8);
  }

  const platformCandidates: Array<{ platId: number; floor: string | null }> =
    [];
  if (igdbPlatformId === 18 || igdbPlatformId === 99) {
    if (isJapanPreferred || igdbPlatformId === 99) {
      platformCandidates.push(
        { platId: 99, floor: '1983-07-15' },
        { platId: 18, floor: '1983-07-15' },
      );
    } else {
      platformCandidates.push(
        { platId: 18, floor: launchFloor || '1985-10-18' },
        { platId: 99, floor: '1983-07-15' },
      );
    }
  } else if (igdbPlatformId === 19 || igdbPlatformId === 58) {
    if (isJapanPreferred || igdbPlatformId === 58) {
      platformCandidates.push(
        { platId: 58, floor: '1990-11-21' },
        { platId: 19, floor: '1990-11-21' },
      );
    } else {
      platformCandidates.push(
        { platId: 19, floor: launchFloor || '1991-08-23' },
        { platId: 58, floor: '1990-11-21' },
      );
    }
  } else if (igdbPlatformId === 48 || igdbPlatformId === 165) {
    const primary = igdbPlatformId;
    const secondary = igdbPlatformId === 48 ? 165 : 48;
    platformCandidates.push(
      { platId: primary, floor: launchFloor || '2013-11-15' },
      { platId: secondary, floor: '2013-11-15' },
    );
  } else if (igdbPlatformId === 167 || igdbPlatformId === 390) {
    const primary = igdbPlatformId;
    const secondary = igdbPlatformId === 167 ? 390 : 167;
    platformCandidates.push(
      { platId: primary, floor: launchFloor || '2020-11-12' },
      { platId: secondary, floor: '2020-11-12' },
    );
  } else {
    platformCandidates.push({ platId: igdbPlatformId, floor: launchFloor });
  }

  for (const { platId, floor } of platformCandidates) {
    const explicitPlatFloor = floor ? subtractDaysFromIsoDate(floor, 60) : null;
    const validForPlat: Array<{ isoDate: string; reg: number | undefined }> =
      [];
    for (const entry of releaseDates) {
      const entryPlat =
        typeof entry.platform === 'number'
          ? entry.platform
          : entry.platform?.id;
      if (entryPlat !== platId) continue;
      const isoDate = toIsoDateFromIgdbValue(entry.date);
      if (!isoDate) continue;
      if (explicitPlatFloor && isoDate < explicitPlatFloor) continue;
      const reg = entry.release_region ?? entry.region;
      validForPlat.push({ isoDate, reg });
    }

    if (validForPlat.length === 0) continue;

    validForPlat.sort((a, b) => a.isoDate.localeCompare(b.isoDate));

    const primaryMatch = validForPlat.find(
      (v) => v.reg !== undefined && primaryRegionIds.has(v.reg),
    );
    if (primaryMatch) return primaryMatch.isoDate;

    const secondaryMatch = validForPlat.find(
      (v) =>
        v.reg === undefined || v.reg === null || secondaryRegionIds.has(v.reg),
    );
    if (secondaryMatch) return secondaryMatch.isoDate;

    return validForPlat[0].isoDate;
  }

  if (fallbackIso && (!launchFloor || fallbackIso >= launchFloor)) {
    return fallbackIso;
  }
  return null;
}

/**
 * Determines whether a base game candidate on a target platform should be suppressed
 * because its global `first_release_date` predates `platformLaunchDate` and IGDB links
 * a dedicated Remaster, Expanded Game, or Port on that target platform (or because a
 * related edition on that platform is already owned in the user's collection).
 */
export function shouldSuppressCrossGenBasePlatform(options: {
  game: {
    id: number;
    name?: string | null;
    first_release_date?: number | string | null;
    remasters?: IgdbRelatedEditionRef[];
    expanded_games?: IgdbRelatedEditionRef[];
    ports?: IgdbRelatedEditionRef[];
  };
  igdbPlatformId: number;
  platformLaunchDate?: string | null;
  isBaseVerifiedPhysicalOnPlatform?: boolean;
  isRelatedIgdbIdOwnedOnPlatform?: (relatedIgdbId: number) => boolean;
}): boolean {
  const {
    game,
    igdbPlatformId,
    platformLaunchDate,
    isBaseVerifiedPhysicalOnPlatform = false,
    isRelatedIgdbIdOwnedOnPlatform,
  } = options;

  const related = [
    ...(game.remasters || []),
    ...(game.expanded_games || []),
    ...(game.ports || []),
  ];
  if (related.length === 0) return false;

  const targetPlatSet = new Set(getIgdbCompanionPlatformIds(igdbPlatformId));
  const launchFloor = toIsoDateFromIgdbValue(platformLaunchDate);
  const firstRelIso = toIsoDateFromIgdbValue(game.first_release_date);
  const predatesPlatformLaunch = Boolean(
    launchFloor && firstRelIso && firstRelIso < launchFloor,
  );
  const normBaseName = normalizeTitleForMatching(game.name || '');

  for (const rel of related) {
    if (!rel || typeof rel.id !== 'number' || rel.id === game.id) continue;
    const relPlats = extractIgdbPlatformIds(rel.platforms);
    const relOnPlatform =
      relPlats.length === 0 || relPlats.some((pid) => targetPlatSet.has(pid));
    if (!relOnPlatform) continue;

    const isOwned = Boolean(isRelatedIgdbIdOwnedOnPlatform?.(rel.id));
    const normRelName = normalizeTitleForMatching(rel.name || '');
    const isSameOrRemasterName =
      !normRelName ||
      normRelName === normBaseName ||
      normRelName === `${normBaseName}remastered` ||
      normRelName.startsWith(normBaseName);

    if (isOwned && (predatesPlatformLaunch || normRelName === normBaseName)) {
      return true;
    }

    if (
      predatesPlatformLaunch &&
      !isBaseVerifiedPhysicalOnPlatform &&
      isSameOrRemasterName &&
      relPlats.some((pid) => targetPlatSet.has(pid))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Retrieves a valid Twitch Access Token for IGDB API queries.
 * Caches token in isolate memory to avoid redundant authentication requests.
 */
export async function getEdgeTwitchToken(env: Env): Promise<string | null> {
  if (cachedTwitchToken && cachedTwitchToken.expiresAt > Date.now()) {
    return cachedTwitchToken.token;
  }
  const clientId = env.TWITCH_CLIENT_ID;
  const clientSecret = env.TWITCH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return null;
  }
  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'client_credentials',
  });
  const res = await fetch(
    `https://id.twitch.tv/oauth2/token?${params.toString()}`,
    {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
    },
  );
  if (!res.ok) {
    throw new Error(`Twitch OAuth failed: ${res.status} ${res.statusText}`);
  }
  const data = (await res.json()) as {
    access_token: string;
    expires_in: number;
  };
  cachedTwitchToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 60) * 1000,
  };
  return data.access_token;
}

/**
 * Executes a query against the IGDB API endpoint.
 */
export async function queryIGDBEdge(
  endpoint: string,
  query: string,
  env: Env,
): Promise<unknown[]> {
  const token = await getEdgeTwitchToken(env);
  if (!token || !env.TWITCH_CLIENT_ID) {
    throw new Error(
      'IGDB credentials (TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET) not configured in Cloudflare Worker.',
    );
  }
  const url = `https://api.igdb.com/v4/${endpoint}`;
  const init: RequestInit = {
    method: 'POST',
    headers: {
      'Client-ID': env.TWITCH_CLIENT_ID,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'text/plain',
    },
    body: query,
    signal: AbortSignal.timeout(20000),
  };
  let res = await fetch(url, init);
  if (res.status === 429) {
    const retryAfterHeader = res.headers?.get?.('Retry-After');
    const parsedSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
    const delayMs = Number.isFinite(parsedSec)
      ? Math.max(0, Math.min(2000, Math.round(parsedSec * 1000)))
      : 1000;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
  }
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`IGDB API Error (${res.status}): ${errText}`);
  }
  return (await res.json()) as unknown[];
}

const LOOPBACK_DEV_ORIGINS = new Set([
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

const JSON_BODY_MUTATION_PATHS = new Set([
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

const BACKUP_TABLES = [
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

let cachedCatalogManifest: {
  manifest: CatalogManifest;
  expiresAt: number;
} | null = null;

let cachedCatalogToys: {
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  maxStableId: number;
  timestamp: string;
  expiresAt: number;
} | null = null;

let cachedCatalogDeltaGames: {
  key: string;
  rows: Array<Record<string, unknown>>;
  expiresAt: number;
} | null = null;

const LITE_GAMES_SELECT_COLS = `stable_id, id, title, series, platform_id, sort_index, image_url, igdb_id, genres, region, collections, franchises, canonical_series, version_parent_igdb_id, version_title, CASE WHEN metadata_json LIKE '%alternative_names%' OR metadata_json LIKE '%game_localizations%' OR metadata_json LIKE '%constituent_games%' OR metadata_json LIKE '%version_parent_igdb_id%' THEN metadata_json ELSE NULL END AS metadata_json, igdb_url, barcode, bundle_parent_id, bundle_disc_number, retail_price, retail_regular_price, retail_discount_pct, retail_on_sale, retail_store, retail_url, retail_updated_at`;
const LITE_GAME_RELEASES_SELECT_COLS = `id, game_id, region, variants, also_released_as, rom_name, rom_crc, release_date, image_url, canonical_release_id, verified_source, serial_code, canonical_title, publisher, notes`;

export async function loadMetaSnapshotForFallback(
  bucket?: R2Bucket,
): Promise<R2BackupSnapshot<SnapshotTables> | null> {
  const lite = await loadR2LatestSnapshot<SnapshotTables>(bucket, {
    objectKey: R2_META_LITE_KEY,
    maxBytes: MAX_FALLBACK_SNAPSHOT_BYTES,
  });
  if (lite) return lite;
  return loadR2LatestSnapshot<SnapshotTables>(bucket, {
    maxBytes: MAX_FALLBACK_SNAPSHOT_BYTES,
  });
}

export async function loadToysSnapshotForFallback(
  bucket?: R2Bucket,
): Promise<R2BackupSnapshot<SnapshotTables> | null> {
  const lite = await loadR2LatestSnapshot<SnapshotTables>(bucket, {
    objectKey: R2_TOYS_LITE_KEY,
    maxBytes: MAX_FALLBACK_SNAPSHOT_BYTES,
  });
  if (lite) return lite;
  return loadR2LatestSnapshot<SnapshotTables>(bucket, {
    maxBytes: MAX_FALLBACK_SNAPSHOT_BYTES,
  });
}

export async function loadToyCompatSnapshotForFallback(
  bucket?: R2Bucket,
): Promise<R2BackupSnapshot<SnapshotTables> | null> {
  const lite = await loadR2LatestSnapshot<SnapshotTables>(bucket, {
    objectKey: R2_TOY_COMPAT_LITE_KEY,
    maxBytes: MAX_FALLBACK_SNAPSHOT_BYTES,
  });
  if (lite) return lite;
  return loadR2LatestSnapshot<SnapshotTables>(bucket, {
    maxBytes: MAX_FALLBACK_SNAPSHOT_BYTES,
  });
}

export async function loadGamesSnapshotForFallback(
  bucket?: R2Bucket,
): Promise<R2BackupSnapshot<SnapshotTables> | null> {
  const lite = await loadR2LatestSnapshot<SnapshotTables>(bucket, {
    objectKey: R2_GAMES_ACTIVE_LITE_KEY,
    maxBytes: MAX_GAMES_LITE_SNAPSHOT_BYTES,
  });
  if (lite) return lite;
  return loadR2LatestSnapshot<SnapshotTables>(bucket, {
    maxBytes: MAX_FALLBACK_SNAPSHOT_BYTES,
  });
}

export async function loadOverlaySnapshotForFallback(
  bucket?: R2Bucket,
): Promise<R2BackupSnapshot<SnapshotTables> | null> {
  const latest = await loadR2LatestSnapshot<SnapshotTables>(bucket, {
    maxBytes: MAX_FALLBACK_SNAPSHOT_BYTES,
  });
  if (latest) return latest;
  return loadR2LatestSnapshot<SnapshotTables>(bucket, {
    objectKey: R2_GAMES_ACTIVE_LITE_KEY,
    maxBytes: MAX_GAMES_LITE_SNAPSHOT_BYTES,
  });
}

function stripGameMetadataJsonInPlace(
  rows: Array<Record<string, unknown>>,
): void {
  for (const g of rows) {
    const rawMeta = g['metadata_json'];
    if (typeof rawMeta !== 'string' || !rawMeta) {
      g['metadata_json'] = null;
      continue;
    }
    const parsed = parseGameMetadataOnce(rawMeta);
    if (parsed && (parsed.alternative_names || parsed.game_localizations)) {
      const minimalMeta: Record<string, unknown> = {};
      if (parsed.alternative_names) {
        minimalMeta['alternative_names'] = parsed.alternative_names;
      }
      if (parsed.game_localizations) {
        minimalMeta['game_localizations'] = parsed.game_localizations;
      }
      g['metadata_json'] = JSON.stringify(minimalMeta);
    } else {
      g['metadata_json'] = null;
    }
  }
}

async function queryChunkedByColumn(
  db: D1Database,
  sqlPrefix: string,
  values: Array<string | number>,
  chunkSize = 80,
): Promise<Array<Record<string, unknown>>> {
  if (values.length === 0) return [];
  const allRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < values.length; i += chunkSize) {
    const chunk = values.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const { results } = await db
      .prepare(`${sqlPrefix} IN (${placeholders})`)
      .bind(...chunk)
      .all();
    if (results && results.length > 0) {
      allRows.push(...(results as Array<Record<string, unknown>>));
    }
  }
  return allRows;
}

export async function writeLiteBackupSnapshots(
  env: Env,
  timestampOverride?: string,
): Promise<void> {
  if (!env.BACKUP_BUCKET) return;
  const timestamp = timestampOverride || new Date().toISOString();

  const dumpAll = async (
    table: string,
  ): Promise<Array<Record<string, unknown>>> => {
    const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all();
    return (results as Array<Record<string, unknown>>) || [];
  };

  const [
    platforms,
    toy_series,
    users,
    user_tracking_rules,
    journal_entries,
    sync_state,
    toys,
    toy_game_compatibility,
    user_toys,
    user_games,
    user_game_releases,
  ] = await Promise.all([
    dumpAll('platforms'),
    dumpAll('toy_series'),
    dumpAll('users'),
    dumpAll('user_tracking_rules'),
    dumpAll('journal_entries'),
    dumpAll('sync_state'),
    dumpAll('toys'),
    dumpAll('toy_game_compatibility'),
    dumpAll('user_toys'),
    dumpAll('user_games'),
    dumpAll('user_game_releases'),
  ]);

  const countRow = (await env.DB.prepare(
    GAMES_HAS_MANY_ROWS_QUERY,
  ).first()) as { cnt?: number } | null;
  const totalGamesCount = Number(countRow?.cnt ?? 0);

  let activeGames: Array<Record<string, unknown>>;
  let activeReleases: Array<Record<string, unknown>>;

  if (totalGamesCount <= 500) {
    const gamesRes = await env.DB.prepare(
      `SELECT ${LITE_GAMES_SELECT_COLS} FROM games`,
    ).all();
    activeGames = (gamesRes.results as Array<Record<string, unknown>>) || [];
    activeReleases = await dumpAll('game_releases');
  } else {
    const activeStableIdSet = new Set<number>();
    for (const ug of user_games) {
      if (
        Number(ug['queued'] ?? 0) === 1 ||
        Number(ug['play_status'] ?? 0) > 0
      ) {
        activeStableIdSet.add(Number(ug['game_id']));
      }
    }
    const activeReleaseIds: string[] = [];
    for (const ugr of user_game_releases) {
      if (
        Number(ugr['ownership_status'] ?? 0) > 0 ||
        Number(ugr['has_media'] ?? 0) > 0 ||
        Number(ugr['has_case'] ?? 0) === 1 ||
        Number(ugr['has_manual'] ?? 0) === 1
      ) {
        activeReleaseIds.push(String(ugr['release_id']));
      }
    }
    if (activeReleaseIds.length > 0) {
      const relGameRows = await queryChunkedByColumn(
        env.DB,
        'SELECT id, game_id FROM game_releases WHERE id',
        activeReleaseIds,
      );
      for (const r of relGameRows) {
        activeStableIdSet.add(Number(r['game_id']));
      }
    }

    const [saleRows, bundleRows] = await Promise.all([
      env.DB.prepare(
        'SELECT stable_id, bundle_parent_id FROM games WHERE retail_on_sale = 1',
      ).all(),
      env.DB.prepare(
        'SELECT stable_id, bundle_parent_id FROM games WHERE bundle_parent_id IS NOT NULL',
      ).all(),
    ]);
    for (const row of [
      ...((saleRows.results as Array<Record<string, unknown>>) || []),
      ...((bundleRows.results as Array<Record<string, unknown>>) || []),
    ]) {
      activeStableIdSet.add(Number(row['stable_id']));
      if (
        row['bundle_parent_id'] !== null &&
        row['bundle_parent_id'] !== undefined
      ) {
        activeStableIdSet.add(Number(row['bundle_parent_id']));
      }
    }

    const stableIds = Array.from(activeStableIdSet).filter((id) =>
      Number.isFinite(id),
    );
    activeGames = await queryChunkedByColumn(
      env.DB,
      `SELECT ${LITE_GAMES_SELECT_COLS} FROM games WHERE stable_id`,
      stableIds,
    );
    activeReleases = await queryChunkedByColumn(
      env.DB,
      `SELECT ${LITE_GAME_RELEASES_SELECT_COLS} FROM game_releases WHERE game_id`,
      stableIds,
    );
  }

  stripGameMetadataJsonInPlace(activeGames);

  const buildSnapshotJson = (tables: SnapshotTables): string => {
    const tableCounts: Record<string, number> = {};
    let totalRows = 0;
    for (const [name, rows] of Object.entries(tables)) {
      tableCounts[name] = rows.length;
      totalRows += rows.length;
    }
    return JSON.stringify({
      timestamp,
      metadata: {
        version: '1.0',
        totalRows,
        tableCounts,
      },
      tables,
    });
  };

  const liteCustomMetadata = {
    date: timestamp.slice(0, 10),
    timestamp,
  };

  await Promise.all([
    env.BACKUP_BUCKET.put(
      R2_META_LITE_KEY,
      buildSnapshotJson({
        platforms,
        toy_series,
        users,
        user_tracking_rules,
        journal_entries,
        sync_state,
      }),
      {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: liteCustomMetadata,
      },
    ),
    env.BACKUP_BUCKET.put(
      R2_TOYS_LITE_KEY,
      buildSnapshotJson({
        platforms,
        toy_series,
        users,
        toys,
        user_toys,
      }),
      {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: liteCustomMetadata,
      },
    ),
    env.BACKUP_BUCKET.put(
      R2_TOY_COMPAT_LITE_KEY,
      buildSnapshotJson({
        toy_game_compatibility,
      }),
      {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: liteCustomMetadata,
      },
    ),
    env.BACKUP_BUCKET.put(
      R2_GAMES_ACTIVE_LITE_KEY,
      buildSnapshotJson({
        platforms,
        users,
        user_tracking_rules,
        games: activeGames,
        game_releases: activeReleases,
        user_games,
        user_game_releases,
      }),
      {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: liteCustomMetadata,
      },
    ),
  ]);

  resetR2SnapshotCache();
}

const CATALOG_GAMES_TOTAL_ROWS_KEY = 'catalog_games_total_rows';

export async function resolveCatalogManifest(
  env: Env,
): Promise<CatalogManifest | null> {
  if (cachedCatalogManifest && cachedCatalogManifest.expiresAt > Date.now()) {
    return cachedCatalogManifest.manifest;
  }

  try {
    const [maxGameRow, maxToyRow, manifestRow, dirtyRow, catalogMetaRow] =
      await Promise.all([
        env.DB.prepare(CATALOG_MAX_GAME_STABLE_ID_QUERY).first<{
          max_stable_id?: number;
        }>(),
        env.DB.prepare(CATALOG_MAX_TOY_STABLE_ID_QUERY)
          .first<{ max_stable_id?: number }>()
          .catch(() => ({ max_stable_id: 0 })),
        env.DB.prepare('SELECT value FROM sync_state WHERE key = ?')
          .bind(CATALOG_MANIFEST_STATE_KEY)
          .first<{ value?: string }>()
          .catch(() => null),
        env.DB.prepare('SELECT value FROM sync_state WHERE key = ?')
          .bind(CATALOG_CHUNKS_DIRTY_KEY)
          .first<{ value?: string }>()
          .catch(() => null),
        env.DB.prepare('SELECT value FROM sync_state WHERE key = ?')
          .bind(CATALOG_GAMES_TOTAL_ROWS_KEY)
          .first<{ value?: string }>()
          .catch(() => null),
      ]);

    const maxStableId = Number(maxGameRow?.max_stable_id ?? 0);
    const maxToyStableId = Number(maxToyRow?.max_stable_id ?? 0);
    const isDirty = dirtyRow?.value === '1';

    if (manifestRow?.value && !isDirty) {
      try {
        const stored = JSON.parse(manifestRow.value) as CatalogManifest;
        if (
          stored &&
          typeof stored.version === 'string' &&
          stored.maxStableId === maxStableId &&
          (stored.maxToyStableId === undefined ||
            stored.maxToyStableId === maxToyStableId) &&
          stored.schemaVersion === CATALOG_CHUNK_SCHEMA_VERSION &&
          Array.isArray(stored.chunkBounds) &&
          stored.chunkBounds.length === stored.chunkCount + 1
        ) {
          const hydrated: CatalogManifest = {
            ...stored,
            maxToyStableId: stored.maxToyStableId ?? maxToyStableId,
            source: 'd1-edge-cache',
          };
          cachedCatalogManifest = {
            manifest: hydrated,
            expiresAt: Date.now() + 60_000,
          };
          return hydrated;
        }
      } catch {
        // Recompute manifest below if sync_state JSON is corrupt
      }
    }

    const timestamp = new Date().toISOString();
    const chunkBounds: number[] = [0];
    if (maxStableId > 0) {
      let cursor = 0;
      for (let step = 0; step < 500 && cursor < maxStableId; step++) {
        const boundRow = await env.DB.prepare(CATALOG_GAMES_CHUNK_BOUND_QUERY)
          .bind(cursor, CATALOG_GAMES_PER_CHUNK)
          .first<{ end_stable_id?: number }>();
        const endStableId = Number(boundRow?.end_stable_id ?? 0);
        if (endStableId <= cursor) break;
        chunkBounds.push(endStableId);
        cursor = endStableId;
      }
    }
    if (chunkBounds.length === 1) {
      chunkBounds.push(maxStableId);
    }

    const chunkCount = Math.max(1, chunkBounds.length - 1);
    let totalRows = maxStableId;
    let gamesCount = maxStableId;
    let toysTotalRows = maxToyStableId;

    if (maxStableId === 0) {
      totalRows = 0;
      gamesCount = 0;
      if (maxToyStableId > 0) {
        const toyStats = await env.DB.prepare(
          'SELECT COUNT(*) AS cnt FROM toys',
        )
          .first<{ cnt?: number }>()
          .catch(() => ({ cnt: maxToyStableId }));
        toysTotalRows = Number(toyStats?.cnt ?? maxToyStableId);
      }
    } else if (maxStableId <= 600) {
      const [gameStats, toyStats] = await Promise.all([
        env.DB.prepare(
          `SELECT COUNT(*) AS total_rows, COUNT(DISTINCT g.stable_id) AS games_count
           FROM games g
           LEFT JOIN game_releases r ON g.stable_id = r.game_id`,
        ).first<{ total_rows?: number; games_count?: number }>(),
        env.DB.prepare('SELECT COUNT(*) AS cnt FROM toys')
          .first<{ cnt?: number }>()
          .catch(() => ({ cnt: 0 })),
      ]);
      totalRows = Number(gameStats?.total_rows ?? maxStableId);
      gamesCount = Number(gameStats?.games_count ?? maxStableId);
      toysTotalRows = Number(toyStats?.cnt ?? maxToyStableId);
    } else if (catalogMetaRow?.value && !isDirty) {
      try {
        const parsedMeta = JSON.parse(catalogMetaRow.value) as {
          totalRows?: number;
          gamesCount?: number;
          toysTotalRows?: number;
        };
        if (
          typeof parsedMeta.totalRows === 'number' &&
          parsedMeta.totalRows >= 0
        ) {
          totalRows = parsedMeta.totalRows;
        }
        if (
          typeof parsedMeta.gamesCount === 'number' &&
          parsedMeta.gamesCount >= 0
        ) {
          gamesCount = parsedMeta.gamesCount;
        }
        if (
          typeof parsedMeta.toysTotalRows === 'number' &&
          parsedMeta.toysTotalRows >= 0
        ) {
          toysTotalRows = parsedMeta.toysTotalRows;
        }
      } catch {
        // Ignore malformed metadata
      }
    } else {
      const [gCntRow, rCntRow, tCntRow] = await Promise.all([
        env.DB.prepare('SELECT COUNT(*) AS cnt FROM games').first<{
          cnt?: number;
        }>(),
        env.DB.prepare('SELECT COUNT(*) AS cnt FROM game_releases').first<{
          cnt?: number;
        }>(),
        env.DB.prepare('SELECT COUNT(*) AS cnt FROM toys')
          .first<{ cnt?: number }>()
          .catch(() => ({ cnt: maxToyStableId })),
      ]);
      gamesCount = Number(gCntRow?.cnt ?? maxStableId);
      const releaseCount = Number(rCntRow?.cnt ?? gamesCount);
      totalRows = Math.max(gamesCount, releaseCount);
      toysTotalRows = Number(tCntRow?.cnt ?? maxToyStableId);
    }

    const version = `${timestamp.slice(0, 10)}:${maxStableId}:${maxToyStableId}:${Date.parse(timestamp) || Date.now()}:${CATALOG_CHUNK_SCHEMA_VERSION}`;
    const manifest: CatalogManifest = {
      version,
      timestamp,
      totalRows,
      chunkSize: CATALOG_GAMES_CHUNK_SIZE,
      chunkCount,
      maxStableId,
      maxToyStableId,
      toysTotalRows,
      toysChunkCount: 1,
      schemaVersion: CATALOG_CHUNK_SCHEMA_VERSION,
      chunkBounds,
      source: 'd1-edge-cache',
    };

    try {
      await env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
         WHERE sync_state.value != excluded.value`,
      )
        .bind(CATALOG_MANIFEST_STATE_KEY, JSON.stringify(manifest))
        .run();
      await env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
         WHERE sync_state.value != excluded.value`,
      )
        .bind(
          CATALOG_GAMES_TOTAL_ROWS_KEY,
          JSON.stringify({
            totalRows,
            gamesCount,
            chunkCount,
            maxStableId,
            maxToyStableId,
            toysTotalRows,
          }),
        )
        .run();
      await env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES (?, '0', datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = datetime('now')
         WHERE sync_state.value != '0'`,
      )
        .bind(CATALOG_CHUNKS_DIRTY_KEY)
        .run();
    } catch {
      // Ignore sync_state persistence failures in minimal/read-only schemas
    }

    cachedCatalogManifest = {
      manifest,
      expiresAt: Date.now() + 60_000,
    };
    return manifest;
  } catch {
    return null;
  }
}

async function invalidateCatalogManifest(env: Env): Promise<void> {
  cachedCatalogManifest = null;
  try {
    await env.DB.prepare('DELETE FROM sync_state WHERE key = ?')
      .bind(CATALOG_MANIFEST_STATE_KEY)
      .run();
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES (?, '1', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = datetime('now')
       WHERE sync_state.value != '1'`,
    )
      .bind(CATALOG_CHUNKS_DIRTY_KEY)
      .run();
  } catch {
    // Ignore in minimal/read-only schemas
  }
}

async function invalidateToysCatalogChunk(_env: Env): Promise<void> {
  cachedCatalogToys = null;
}

async function loadBaseToysCatalogChunk(env: Env): Promise<{
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  maxStableId: number;
  timestamp: string;
} | null> {
  if (cachedCatalogToys && cachedCatalogToys.expiresAt > Date.now()) {
    return cachedCatalogToys;
  }
  try {
    const { results } = await env.DB.prepare(buildToysListQuery(null)).all();
    const rows = (results as Array<Record<string, unknown>>) || [];
    if (rows.length > 0) {
      postProcessToyListRows(rows, DEFAULT_USER_HOME_REGION);
    }
    let maxStableId = 0;
    for (const r of rows) {
      const sid = Number(r['stable_id'] ?? 0);
      if (sid > maxStableId) maxStableId = sid;
    }
    const cached = {
      rows,
      rowCount: rows.length,
      maxStableId,
      timestamp: new Date().toISOString(),
      expiresAt: Date.now() + 60_000,
    };
    cachedCatalogToys = cached;
    return cached;
  } catch {
    return null;
  }
}

async function executeToysListWithR2Catalog(
  env: Env,
  userId: number | null,
  homeRegion: string,
): Promise<Array<Record<string, unknown>>> {
  const baseChunk = await loadBaseToysCatalogChunk(env);
  if (baseChunk) {
    const [d1Stats, userToyRows] = await Promise.all([
      env.DB.prepare(CATALOG_MAX_TOY_STABLE_ID_QUERY).first<{
        max_stable_id?: number;
      }>(),
      userId
        ? env.DB.prepare(USER_TOYS_OVERLAY_QUERY)
            .bind(userId)
            .all<{ toy_id: string; ownership_status: number }>()
        : Promise.resolve({
            results: [] as Array<{ toy_id: string; ownership_status: number }>,
          }),
    ]);

    const d1MaxId = Number(d1Stats?.max_stable_id ?? 0);

    // If toys were deleted directly in D1, re-query live D1 cleanly
    if (d1MaxId >= baseChunk.maxStableId || baseChunk.rowCount === 0) {
      let deltaRows: Array<Record<string, unknown>> = [];
      if (d1MaxId > baseChunk.maxStableId) {
        const { results: addedToys } = await env.DB.prepare(
          TOYS_DELTA_LIST_QUERY,
        )
          .bind(baseChunk.maxStableId)
          .all();
        deltaRows = (addedToys as Array<Record<string, unknown>>) || [];
      }

      const ownershipByToyId = new Map<string, number>();
      for (const ut of userToyRows.results || []) {
        ownershipByToyId.set(
          String(ut.toy_id),
          Number(ut.ownership_status ?? 0),
        );
      }

      const merged: Array<Record<string, unknown>> = [];
      const seenIds = new Set<string>();
      for (const row of [...baseChunk.rows, ...deltaRows]) {
        const id = String(row['id'] ?? '');
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        merged.push({
          ...row,
          ownership_status: userId ? (ownershipByToyId.get(id) ?? 0) : 0,
        });
      }

      if (merged.length > 0) {
        postProcessToyListRows(merged, homeRegion);
      }
      return merged;
    }
  }

  const query = buildToysListQuery(userId);
  const { results } = userId
    ? await env.DB.prepare(query).bind(userId).all()
    : await env.DB.prepare(query).all();
  const rows = (results as Array<Record<string, unknown>>) || [];
  if (rows.length > 0) {
    postProcessToyListRows(rows, homeRegion);
  }
  return rows;
}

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

interface DbUserRow {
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

type SnapshotTables = Record<string, Array<Record<string, unknown>>>;

function buildR2DegradedHeaders(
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

function buildD1QuotaExceededResponse(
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

function normalizeAutoSeekRegionScope(value: unknown): 'home' | 'any' {
  return value === 'any' ? 'any' : 'home';
}

function toUserProfileResponsePayload(
  profile: DbUserRow,
  role: SessionUser['role'],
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
  };
}

function snapshotRowToDbUserRow(row: Record<string, unknown>): DbUserRow {
  return {
    id: Number(row['id']),
    username: String(row['username'] || ''),
    oidc_sub: (row['oidc_sub'] as string | null) ?? null,
    is_public: Number(row['is_public'] ?? 0),
    home_region: (row['home_region'] as string | null) ?? null,
    display_name: (row['display_name'] as string | null) ?? null,
    bio: (row['bio'] as string | null) ?? null,
    auto_track_series_on_add:
      row['auto_track_series_on_add'] === undefined ||
      row['auto_track_series_on_add'] === null
        ? 1
        : Number(row['auto_track_series_on_add']),
    auto_seek_release_scope: normalizeAutoSeekReleaseScope(
      row['auto_seek_release_scope'],
    ),
    auto_seek_region_scope: normalizeAutoSeekRegionScope(
      row['auto_seek_region_scope'],
    ),
    track_individual_media: Number(row['track_individual_media'] ?? 0),
  };
}

function resolvePublicUserFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  username: string,
): {
  id: number;
  username: string;
  display_name: string | null;
  bio: string | null;
  home_region: string | null;
  is_public: number;
} | null {
  const users = snapshot.tables?.['users'] || [];
  const target = username.trim().toLowerCase();
  const match = users.find(
    (u) =>
      String(u['username'] || '')
        .trim()
        .toLowerCase() === target,
  );
  if (!match) return null;
  return {
    id: Number(match['id']),
    username: String(match['username'] || ''),
    display_name: (match['display_name'] as string | null) ?? null,
    bio: (match['bio'] as string | null) ?? null,
    home_region: (match['home_region'] as string | null) ?? null,
    is_public: Number(match['is_public'] ?? 0),
  };
}

async function resolveUserProfileWithFallback(
  env: Env,
  sessionUser: SessionUser,
): Promise<{
  profile: DbUserRow | null;
  degraded: boolean;
  degradedReason: 'r2_backup' | 'd1_unavailable' | null;
  snapshotTimestamp: string | null;
}> {
  let profile: DbUserRow | null = null;
  let d1Failed = false;

  try {
    profile = (await env.DB.prepare(
      "SELECT id, username, is_public, home_region, display_name, bio, COALESCE(auto_track_series_on_add, 1) as auto_track_series_on_add, COALESCE(auto_seek_release_scope, 'one_per_game') as auto_seek_release_scope, COALESCE(auto_seek_region_scope, 'home') as auto_seek_region_scope, COALESCE(track_individual_media, 0) as track_individual_media FROM users WHERE id = ?",
    )
      .bind(sessionUser.id)
      .first()) as DbUserRow | null;
  } catch (primaryErr) {
    if (isD1QuotaOrReadError(primaryErr)) {
      d1Failed = true;
    } else {
      try {
        profile = (await env.DB.prepare(
          'SELECT id, username, is_public, home_region, display_name, bio, COALESCE(auto_track_series_on_add, 1) as auto_track_series_on_add, COALESCE(track_individual_media, 0) as track_individual_media FROM users WHERE id = ?',
        )
          .bind(sessionUser.id)
          .first()) as DbUserRow | null;
      } catch {
        try {
          profile = (await env.DB.prepare(
            'SELECT id, username, is_public, home_region, display_name, bio FROM users WHERE id = ?',
          )
            .bind(sessionUser.id)
            .first()) as DbUserRow | null;
        } catch {
          d1Failed = true;
        }
      }
    }
  }

  if (!d1Failed) {
    return {
      profile,
      degraded: false,
      degradedReason: null,
      snapshotTimestamp: null,
    };
  }

  const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
  const r2Users = snapshot?.tables?.['users'] || [];
  const r2Row = r2Users.find((u) => Number(u['id']) === sessionUser.id);
  if (r2Row) {
    return {
      profile: snapshotRowToDbUserRow(r2Row),
      degraded: true,
      degradedReason: 'r2_backup',
      snapshotTimestamp: snapshot?.timestamp ?? null,
    };
  }

  // Stateless verified-cookie synthesis when neither D1 nor R2 backup row exists
  return {
    profile: {
      id: sessionUser.id,
      username: sessionUser.username,
      is_public: 0,
      home_region: sessionUser.homeRegion || DEFAULT_USER_HOME_REGION,
      display_name: null,
      bio: null,
      auto_track_series_on_add: 1,
      auto_seek_release_scope: 'one_per_game',
      auto_seek_region_scope: 'home',
      track_individual_media: 0,
    },
    degraded: true,
    degradedReason: 'd1_unavailable',
    snapshotTimestamp: snapshot?.timestamp ?? null,
  };
}

function buildPlatformsFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
): Array<Record<string, unknown>> {
  const platforms = snapshot.tables?.['platforms'] || [];
  const games = snapshot.tables?.['games'] || [];
  const directPlatformIds = new Set<number>();
  for (const g of games) {
    if (g['platform_id'] !== undefined && g['platform_id'] !== null) {
      directPlatformIds.add(
        normalizeLegacyPlatformId(Number(g['platform_id'])),
      );
    }
  }

  return platforms
    .filter((p) => {
      const id = Number(p['id']);
      if (id === 0) return false;
      if (normalizeLegacyPlatformId(id) !== id) {
        return false;
      }
      if (games.length === 0) return true;
      return directPlatformIds.has(id);
    })
    .sort((a, b) => {
      const aLaunch = (a['launch_date'] as string | null) ?? null;
      const bLaunch = (b['launch_date'] as string | null) ?? null;
      const aNull = aLaunch === null ? 1 : 0;
      const bNull = bLaunch === null ? 1 : 0;
      if (aNull !== bNull) return aNull - bNull;
      if (aLaunch !== null && bLaunch !== null && aLaunch !== bLaunch) {
        return aLaunch < bLaunch ? -1 : 1;
      }
      return Number(a['id']) - Number(b['id']);
    });
}

function buildGamesListFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  userId: number | null,
  homeRegion: string,
  platformIdFilter?: string | null,
): Array<Record<string, unknown>> {
  const platforms = snapshot.tables?.['platforms'] || [];
  const games = snapshot.tables?.['games'] || [];
  const releases = snapshot.tables?.['game_releases'] || [];
  const userGames = snapshot.tables?.['user_games'] || [];
  const userGameReleases = snapshot.tables?.['user_game_releases'] || [];

  const platformById = new Map<number, Record<string, unknown>>();
  for (const p of platforms) {
    platformById.set(Number(p['id']), p);
  }

  let allowedPlatformIds: Set<number> | null = null;
  if (platformIdFilter) {
    const targetPid = normalizeLegacyPlatformId(Number(platformIdFilter));
    allowedPlatformIds = new Set<number>([targetPid]);
  }

  const releasesByGameId = new Map<number, Array<Record<string, unknown>>>();
  for (const r of releases) {
    const gid = Number(r['game_id']);
    const list = releasesByGameId.get(gid) || [];
    list.push(r);
    releasesByGameId.set(gid, list);
  }

  const userGamesByStableId = new Map<number, Record<string, unknown>>();
  const userReleasesByReleaseId = new Map<string, Record<string, unknown>>();
  const activeUserStableIds = new Set<number>();
  if (userId !== null) {
    for (const ug of userGames) {
      if (Number(ug['user_id']) === userId) {
        const sid = Number(ug['game_id']);
        userGamesByStableId.set(sid, ug);
        if (
          Number(ug['play_status'] ?? 0) > 0 ||
          Number(ug['queued'] ?? 0) > 0
        ) {
          activeUserStableIds.add(sid);
        }
      }
    }
    const releaseToGameId = new Map<string, number>();
    for (const r of releases) {
      releaseToGameId.set(String(r['id']), Number(r['game_id']));
    }
    for (const ugr of userGameReleases) {
      if (Number(ugr['user_id']) === userId) {
        const relId = String(ugr['release_id']);
        userReleasesByReleaseId.set(relId, ugr);
        if (
          Number(ugr['ownership_status'] ?? 0) > 0 ||
          Number(ugr['has_media'] ?? 0) > 0 ||
          Number(ugr['has_case'] ?? 0) > 0 ||
          Number(ugr['has_manual'] ?? 0) > 0
        ) {
          const gid = releaseToGameId.get(relId);
          if (gid !== undefined && Number.isFinite(gid)) {
            activeUserStableIds.add(gid);
          }
        }
      }
    }
    for (const g of games) {
      const sid = Number(g['stable_id']);
      const parentId = g['bundle_parent_id'];
      if (
        activeUserStableIds.has(sid) &&
        parentId !== undefined &&
        parentId !== null
      ) {
        const pid = Number(parentId);
        if (Number.isFinite(pid) && pid > 0) {
          activeUserStableIds.add(pid);
        }
      }
    }
  }

  const bundleCounts = new Map<number, number>();
  for (const g of games) {
    const parentId = g['bundle_parent_id'];
    if (parentId !== undefined && parentId !== null) {
      const pid = Number(parentId);
      bundleCounts.set(pid, (bundleCounts.get(pid) ?? 0) + 1);
    }
  }

  const todayDateStr = new Date().toISOString().slice(0, 10);
  const rows: Array<Record<string, unknown>> = [];
  for (const g of games) {
    if (g['is_hidden'] === 1) continue;
    const platId = normalizeLegacyPlatformId(Number(g['platform_id']));
    if (allowedPlatformIds && !allowedPlatformIds.has(platId)) continue;

    const stableId = Number(g['stable_id']);
    const gameReleases = releasesByGameId.get(stableId);
    const relList: Array<Record<string, unknown> | null> =
      gameReleases && gameReleases.length > 0 ? gameReleases : [null];

    const isRetailOnSale = Number(g['retail_on_sale'] ?? 0) === 1;
    const hasBundleParent =
      g['bundle_parent_id'] !== null &&
      g['bundle_parent_id'] !== undefined &&
      Number(g['bundle_parent_id']) > 0;
    const hasUpcomingRelease = relList.some((r) =>
      Boolean(
        r &&
        typeof r['release_date'] === 'string' &&
        String(r['release_date']).slice(0, 10) >= todayDateStr,
      ),
    );
    const isGlobalActive =
      isRetailOnSale || hasUpcomingRelease || hasBundleParent;
    const isUserActive = userId !== null && activeUserStableIds.has(stableId);
    if (!isUserActive && !isGlobalActive) continue;

    const effPlatform = platformById.get(platId);
    const ug = userId !== null ? userGamesByStableId.get(stableId) : undefined;
    const isUgActive = Boolean(
      ug &&
      (Number(ug['play_status'] ?? 0) > 0 || Number(ug['queued'] ?? 0) > 0),
    );
    const hasPositiveRetailPrice =
      g['retail_price'] !== null &&
      g['retail_price'] !== undefined &&
      Number(g['retail_price']) > 0;

    let pushedForGame = 0;
    const gameRows: Array<Record<string, unknown>> = [];

    for (const r of relList) {
      const relId = r ? String(r['id']) : null;
      const ugr =
        userId !== null && relId
          ? userReleasesByReleaseId.get(relId)
          : undefined;
      const isUgrActive = Boolean(
        ugr &&
        (Number(ugr['ownership_status'] ?? 0) > 0 ||
          Number(ugr['has_media'] ?? 0) > 0 ||
          Number(ugr['has_case'] ?? 0) > 0 ||
          Number(ugr['has_manual'] ?? 0) > 0),
      );
      const isRowUpcoming = Boolean(
        r &&
        typeof r['release_date'] === 'string' &&
        String(r['release_date']).slice(0, 10) >= todayDateStr,
      );
      const isRowGlobalActive =
        isRetailOnSale ||
        (hasPositiveRetailPrice && isGlobalActive) ||
        isRowUpcoming ||
        hasBundleParent;

      const builtRow: Record<string, unknown> = {
        id: relId ?? g['id'],
        game_id: g['id'],
        stable_id: stableId,
        title: g['title'],
        base_title: g['title'],
        raw_title: null,
        series: g['series'] ?? null,
        canonical_series: g['canonical_series'] ?? null,
        release_date: (r ? r['release_date'] : g['release_date']) ?? null,
        platform_id: platId,
        queued: ug ? Number(ug['queued'] ?? 0) : 0,
        sort_index: g['sort_index'] ?? null,
        image_url: r?.['image_url'] || g['image_url'] || null,
        play_status: ug ? Number(ug['play_status'] ?? 0) : 0,
        igdb_id: g['igdb_id'] ?? null,
        igdb_url: g['igdb_url'] ?? null,
        version_parent_igdb_id: g['version_parent_igdb_id'] ?? null,
        version_title: g['version_title'] ?? null,
        genres: g['genres'] ?? null,
        collections: g['collections'] ?? null,
        franchises: g['franchises'] ?? null,
        metadata_json: g['metadata_json'] ?? null,
        barcode: g['barcode'] ?? null,
        bundle_parent_id: g['bundle_parent_id'] ?? null,
        bundle_disc_number: g['bundle_disc_number'] ?? null,
        bundle_count: bundleCounts.get(stableId) ?? 0,
        ownership_status: ugr ? Number(ugr['ownership_status'] ?? 0) : 0,
        region: r?.['region'] || g['region'] || null,
        variants: r?.['variants'] ?? null,
        also_released_as: r?.['also_released_as'] ?? null,
        rom_name: r?.['rom_name'] ?? null,
        rom_crc: r?.['rom_crc'] ?? null,
        has_media: ugr ? Number(ugr['has_media'] ?? 0) : 0,
        has_case: ugr ? Number(ugr['has_case'] ?? 0) : 0,
        has_manual: ugr ? Number(ugr['has_manual'] ?? 0) : 0,
        retail_price: g['retail_price'] ?? null,
        retail_regular_price: g['retail_regular_price'] ?? null,
        retail_discount_pct: g['retail_discount_pct'] ?? null,
        retail_on_sale: Number(g['retail_on_sale'] ?? 0),
        retail_store: g['retail_store'] ?? null,
        retail_url: g['retail_url'] ?? null,
        retail_updated_at: g['retail_updated_at'] ?? null,
        display_name: (effPlatform?.['display_name'] as string | null) ?? null,
        platform: (effPlatform?.['display_name'] as string | null) ?? null,
        brand: (effPlatform?.['brand'] as string | null) ?? null,
        platform_launch_date: effPlatform?.['launch_date'] ?? null,
        platform_logo: effPlatform?.['image_url'] ?? null,
        canonical_release_id: r?.['canonical_release_id'] ?? null,
        source: (r?.['verified_source'] as string | null) ?? null,
        serial_code: (r?.['serial_code'] as string | null) ?? null,
        is_source_verified:
          r?.['canonical_release_id'] != null ||
          Boolean(r?.['rom_name']) ||
          Boolean(r?.['verified_source'])
            ? 1
            : 0,
      };
      gameRows.push(builtRow);
      if (isUgrActive || isUgActive || isRowGlobalActive) {
        rows.push(builtRow);
        pushedForGame++;
      }
    }

    if (pushedForGame === 0 && isUserActive && gameRows.length > 0) {
      rows.push(...gameRows);
    }
  }

  if (rows.length > 0) {
    postProcessGameListRows(rows, homeRegion);
  }
  return rows;
}

function applyGameDetailReleasePartitionAndTitles(
  game: DbGame,
  typedResults: Array<
    Record<string, unknown> & {
      id?: string;
      rom_name?: string | null;
      region?: string | null;
      variants?: string | null;
    }
  >,
  effectiveHomeRegion: string,
): void {
  const targetKey = getRomGroupingKey(game.rom_name);
  const isMulti = targetKey.startsWith('multi:');

  if (isMulti) {
    game.releases = typedResults.filter(
      (r) => getRomGroupingKey(r.rom_name) === targetKey,
    );
    game.other_releases = typedResults.filter(
      (r) => getRomGroupingKey(r.rom_name) !== targetKey,
    );
  } else {
    let primaryReleases = typedResults.filter((r) => r.id === game.id);
    if (primaryReleases.length === 0) {
      primaryReleases = typedResults.filter(
        (r) => r.region === game.region && r.variants === game.variants,
      );
    }
    if (primaryReleases.length === 0 && typedResults.length > 0) {
      primaryReleases = [typedResults[0]];
    }
    // Also include companion pack-in demo/bonus discs in primaryReleases if they belong to this game and region
    // Safe regex boundary: closed pack-in companion disc descriptors (Demo, Trial Edition, Bonus Disc, Sampler).
    const PACK_IN_DISC_RE = /\b(demo|trial edition|bonus disc|sampler)\b/i;
    const packInReleases = typedResults.filter(
      (r) =>
        !primaryReleases.some((pr) => pr.id === r.id) &&
        (r.region === game.region || (!r.region && game.region === 'USA')) &&
        (PACK_IN_DISC_RE.test(String(r.variants || '')) ||
          PACK_IN_DISC_RE.test(String(r.rom_name || ''))),
    );
    if (packInReleases.length > 0) {
      primaryReleases = [...primaryReleases, ...packInReleases];
    }
    game.releases = primaryReleases;
    game.other_releases = typedResults.filter(
      (r) => !primaryReleases.some((pr) => pr.id === r.id),
    );
  }

  const extractDiscOrder = (rel: Record<string, unknown>): number => {
    const label = String(rel['disc_label'] || '');
    // Safe regex boundary: extracts leading Redump/No-Intro disc ordinal from `disc_label`.
    let m = label.match(/^(?:disc|disco|disque|disk)\s+(\d+)/i);
    if (m) return parseInt(m[1], 10);
    const rom = String(rel['rom_name'] || '');
    // Safe regex boundary: fallback disc ordinal extraction from DAT `rom_name`.
    m = rom.match(/\b(?:disc|disco|disque|disk)\s*(\d+)/i);
    if (m) return parseInt(m[1], 10);
    return 99;
  };
  if (game.releases.length > 1) {
    game.releases.sort(
      (a, b) =>
        extractDiscOrder(a) - extractDiscOrder(b) ||
        String(a['rom_name'] || '').localeCompare(String(b['rom_name'] || '')),
    );
  }

  const baseTitle = game.base_title || game.title || '';
  const parsedMeta = parseGameMetadataOnce(game.metadata_json || null);
  if (
    Array.isArray(parsedMeta?.constituent_games) &&
    parsedMeta.constituent_games.length > 0
  ) {
    (game as unknown as Record<string, unknown>)['constituent_games'] =
      parsedMeta.constituent_games;
  }
  game.title = resolveLocalizedReleaseTitle(
    baseTitle,
    game.region as string | null,
    parsedMeta,
    game.raw_title || game.title || '',
    effectiveHomeRegion,
  );
  if (game.releases && game.releases.length > 0) {
    for (const rel of game.releases) {
      rel['title'] = resolveLocalizedReleaseTitle(
        baseTitle,
        rel['region'] as string | null,
        parsedMeta,
        rel['title'] as string | null,
        effectiveHomeRegion,
      );
    }
  }
  if (game.other_releases && game.other_releases.length > 0) {
    for (const rel of game.other_releases) {
      rel['title'] = resolveLocalizedReleaseTitle(
        baseTitle,
        rel['region'] as string | null,
        parsedMeta,
        rel['title'] as string | null,
        effectiveHomeRegion,
      );
    }
  }

  if (
    (!game.releases || game.releases.length === 0) &&
    game.platform_id !== 0
  ) {
    game.releases = [
      {
        id: game.id,
        game_id: game.stable_id,
        region: game.region || null,
        variants: game.variants || null,
        rom_name: game.rom_name || null,
        rom_crc: game.rom_crc || null,
        has_media: game.has_media || 0,
        ownership_status: game.ownership_status || 0,
        release_date: game.release_date || null,
      },
    ];
  }
}

function finalizeGameDetailObject(
  game: DbGame,
  typedResults: Array<
    Record<string, unknown> & {
      id?: string;
      rom_name?: string | null;
      region?: string | null;
      variants?: string | null;
    }
  >,
  candidateReleases: CompanionDiscCandidateRow[],
  bundledRows: Array<Record<string, unknown>>,
  effectiveHomeRegion: string,
): DbGame {
  applyGameDetailReleasePartitionAndTitles(
    game,
    typedResults,
    effectiveHomeRegion,
  );

  if (game.platform_id) {
    enrichGameDetailWithCompanionsAndVouchers(game, candidateReleases);
  }

  if (game.stable_id) {
    game.bundled_games = bundledRows.map((row) => ({
      ...row,
      platform_id: (row as { platform_id: number }).platform_id,
    }));
  }

  return game;
}

function buildGameDetailFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  id: string,
  userId: number | null,
  homeRegion: string,
  releaseId?: string | null,
): DbGame | null {
  const games = snapshot.tables?.['games'] || [];
  const releases = snapshot.tables?.['game_releases'] || [];
  const platforms = snapshot.tables?.['platforms'] || [];
  const userGames = snapshot.tables?.['user_games'] || [];
  const userGameReleases = snapshot.tables?.['user_game_releases'] || [];

  const explicitRelId = (releaseId || '').trim();
  const matchedRelease = explicitRelId
    ? releases.find((r) => String(r['id']) === explicitRelId) || null
    : releases.find((r) => String(r['id']) === id) || null;
  let g: Record<string, unknown> | undefined;
  if (matchedRelease) {
    const gid = Number(matchedRelease['game_id']);
    g = games.find((item) => Number(item['stable_id']) === gid);
  }
  if (!g) {
    g = games.find(
      (item) => String(item['stable_id']) === id || String(item['id']) === id,
    );
  }
  if (!g) return null;

  const stableId = Number(g['stable_id']);
  const platId = normalizeLegacyPlatformId(Number(g['platform_id']));
  const platformById = new Map<number, Record<string, unknown>>();
  for (const p of platforms) {
    platformById.set(Number(p['id']), p);
  }
  const gameByStableId = new Map<number, Record<string, unknown>>();
  for (const item of games) {
    gameByStableId.set(Number(item['stable_id']), item);
  }
  const userReleasesByReleaseId = new Map<string, Record<string, unknown>>();
  if (userId) {
    for (const ugr of userGameReleases) {
      if (Number(ugr['user_id']) === userId) {
        userReleasesByReleaseId.set(String(ugr['release_id']), ugr);
      }
    }
  }
  const ug = userId
    ? userGames.find(
        (item) =>
          Number(item['user_id']) === userId &&
          Number(item['game_id']) === stableId,
      )
    : undefined;

  const gameReleases = releases.filter(
    (r) => Number(r['game_id']) === stableId,
  );
  let primaryRel = matchedRelease;
  if (!primaryRel && gameReleases.length > 0) {
    primaryRel = [...gameReleases].sort((a, b) => {
      const aOwned = userId
        ? Number(
            userReleasesByReleaseId.get(String(a['id']))?.[
              'ownership_status'
            ] ?? 0,
          )
        : 0;
      const bOwned = userId
        ? Number(
            userReleasesByReleaseId.get(String(b['id']))?.[
              'ownership_status'
            ] ?? 0,
          )
        : 0;
      if (aOwned !== bOwned) return bOwned - aOwned;
      const aReg = a['region'] === g['region'] ? 0 : 1;
      const bReg = b['region'] === g['region'] ? 0 : 1;
      if (aReg !== bReg) return aReg - bReg;
      return String(a['id']).localeCompare(String(b['id']));
    })[0];
  }

  const effPlatform = platformById.get(platId);
  const bundleCount = games.filter(
    (item) =>
      item['bundle_parent_id'] !== null &&
      item['bundle_parent_id'] !== undefined &&
      Number(item['bundle_parent_id']) === stableId,
  ).length;
  const fallbackReleaseDate =
    (primaryRel?.['release_date'] as string | null | undefined) ??
    (gameReleases.find((r) => Boolean(r['release_date']))?.['release_date'] as
      | string
      | null
      | undefined) ??
    (g['release_date'] as string | null | undefined) ??
    null;
  const primaryUgr =
    userId && primaryRel
      ? userReleasesByReleaseId.get(String(primaryRel['id']))
      : undefined;

  const game: DbGame = {
    id: primaryRel ? String(primaryRel['id']) : String(g['id']),
    game_id: String(g['id']),
    stable_id: stableId,
    title: String(g['title'] || ''),
    base_title: String(g['title'] || ''),
    raw_title: null,
    series: (g['series'] as string | null) ?? null,
    canonical_series: (g['canonical_series'] as string | null) ?? null,
    release_date: fallbackReleaseDate,
    platform_id: platId,
    queued: ug ? Number(ug['queued'] ?? 0) : 0,
    sort_index: (g['sort_index'] as number | null) ?? null,
    image_url:
      ((primaryRel?.['image_url'] || g['image_url']) as string | null) ?? null,
    play_status: ug ? Number(ug['play_status'] ?? 0) : 0,
    igdb_id: (g['igdb_id'] as string | number | null) ?? null,
    igdb_url: (g['igdb_url'] as string | null) ?? null,
    version_parent_igdb_id:
      (g['version_parent_igdb_id'] as number | null) ?? null,
    version_title: (g['version_title'] as string | null) ?? null,
    summary: (g['summary'] as string | null) ?? null,
    genres: (g['genres'] as string | null) ?? null,
    collections: (g['collections'] as string | null) ?? null,
    franchises: (g['franchises'] as string | null) ?? null,
    metadata_json: (g['metadata_json'] as string | null) ?? null,
    barcode: (g['barcode'] as string | null) ?? null,
    bundle_parent_id: (g['bundle_parent_id'] as number | null) ?? null,
    bundle_disc_number: (g['bundle_disc_number'] as number | null) ?? null,
    bundle_count: bundleCount,
    ownership_status: primaryUgr
      ? Number(primaryUgr['ownership_status'] ?? 0)
      : 0,
    region: ((primaryRel?.['region'] || g['region']) as string | null) ?? null,
    variants: (primaryRel?.['variants'] as string | null) ?? null,
    also_released_as:
      (primaryRel?.['also_released_as'] as string | null) ?? null,
    rom_name: (primaryRel?.['rom_name'] as string | null) ?? null,
    rom_crc: (primaryRel?.['rom_crc'] as string | null) ?? null,
    has_media: primaryUgr ? Number(primaryUgr['has_media'] ?? 0) : 0,
    has_case: primaryUgr ? Number(primaryUgr['has_case'] ?? 0) : 0,
    has_manual: primaryUgr ? Number(primaryUgr['has_manual'] ?? 0) : 0,
    display_name: (effPlatform?.['display_name'] as string | null) ?? null,
    platform: (effPlatform?.['display_name'] as string | null) ?? null,
    brand: (effPlatform?.['brand'] as string | null) ?? null,
    platform_launch_date:
      (effPlatform?.['launch_date'] as string | null) ?? null,
    platform_logo: (effPlatform?.['image_url'] as string | null) ?? null,
  } as DbGame;

  const isMulti = getRomGroupingKey(game.rom_name).startsWith('multi:');
  const mapReleaseRow = (r: Record<string, unknown>) => {
    const rid = String(r['id']);
    const ugr = userId ? userReleasesByReleaseId.get(rid) : undefined;
    return {
      id: rid,
      game_id: Number(r['game_id']),
      region: (r['region'] as string | null) ?? null,
      variants: (r['variants'] as string | null) ?? null,
      also_released_as: (r['also_released_as'] as string | null) ?? null,
      rom_name: (r['rom_name'] as string | null) ?? null,
      rom_crc: (r['rom_crc'] as string | null) ?? null,
      has_media: ugr ? Number(ugr['has_media'] ?? 0) : 0,
      ownership_status: ugr ? Number(ugr['ownership_status'] ?? 0) : 0,
      title: (r['also_released_as'] as string | null) ?? null,
      release_date:
        (r['release_date'] as string | null) ?? fallbackReleaseDate ?? null,
      image_url: (r['image_url'] as string | null) ?? null,
      has_case: ugr ? Number(ugr['has_case'] ?? 0) : 0,
      has_manual: ugr ? Number(ugr['has_manual'] ?? 0) : 0,
      canonical_release_id:
        (r['canonical_release_id'] as string | null) ?? null,
      source: (r['verified_source'] as string | null) ?? null,
      is_source_verified:
        r['canonical_release_id'] != null ||
        Boolean(r['rom_name']) ||
        Boolean(r['verified_source'])
          ? 1
          : 0,
      serial_code: (r['serial_code'] as string | null) ?? null,
      publisher: (r['publisher'] as string | null) ?? null,
      comments: (r['notes'] as string | null) ?? null,
    };
  };

  const typedResults = gameReleases.map(mapReleaseRow).sort((a, b) => {
    if (!isMulti) {
      const regRank = (reg: string | null) =>
        reg === game.region ? 0 : reg === 'World' ? 1 : reg === null ? 2 : 3;
      const rDiff = regRank(a.region) - regRank(b.region);
      if (rDiff !== 0) return rDiff;
      const aVar = String(a.variants || '');
      const bVar = String(b.variants || '');
      if (aVar !== bVar) return aVar < bVar ? -1 : 1;
    }
    const aKey = String(a.rom_name || a.id || '');
    const bKey = String(b.rom_name || b.id || '');
    return aKey.localeCompare(bKey);
  });

  const candidateReleases: CompanionDiscCandidateRow[] = [];
  if (platId) {
    const primaryIds = new Set(typedResults.map((r) => r.id));
    const distinctCrcs = new Set<string>(
      typedResults
        .map((r) => (r.rom_crc || '').trim())
        .filter((c) => c.length > 0),
    );
    const relatedIds = new Set(getRelatedGameIdsForCompanion(game));
    const relatedTitles = new Set(getRelatedGameTitlesForCompanion(game));
    const selfIgdbId = game.igdb_id ? Number(game.igdb_id) : null;
    const parentIgdbId =
      game.version_parent_igdb_id ??
      parseGameMetadataOnce(game.metadata_json)?.version_parent_igdb_id ??
      null;
    const seenIds = new Set<string>();

    for (const r of releases) {
      const rid = String(r['id']);
      if (seenIds.has(rid)) continue;
      const parentGame = gameByStableId.get(Number(r['game_id']));
      if (!parentGame) continue;
      const crc = String(r['rom_crc'] || '').trim();
      const matchCrc = crc && distinctCrcs.has(crc) && !primaryIds.has(rid);
      const matchRelId = relatedIds.has(Number(r['game_id']));
      const matchTitle =
        Number(parentGame['platform_id']) === platId &&
        relatedTitles.has(String(parentGame['title'] || '')) &&
        Boolean(r['rom_name']);
      const candIgdbId =
        parentGame['igdb_id'] != null ? Number(parentGame['igdb_id']) : null;
      const candMeta = parseGameMetadataOnce(
        (parentGame['metadata_json'] as string | null) ?? null,
      );
      const candVersionParentIgdb = Number(
        parentGame['version_parent_igdb_id'] ??
          candMeta?.version_parent_igdb_id ??
          0,
      );
      const matchVpParent =
        Boolean(parentIgdbId) &&
        Number(parentGame['platform_id']) === platId &&
        candIgdbId === parentIgdbId;
      const matchVpChild =
        Boolean(selfIgdbId) &&
        Number(parentGame['platform_id']) === platId &&
        candVersionParentIgdb === selfIgdbId;
      if (
        !matchCrc &&
        !matchRelId &&
        !matchTitle &&
        !matchVpParent &&
        !matchVpChild
      ) {
        continue;
      }
      seenIds.add(rid);
      const ugr = userId ? userReleasesByReleaseId.get(rid) : undefined;
      candidateReleases.push({
        id: rid,
        game_id: Number(r['game_id']),
        region: (r['region'] as string | null) ?? null,
        variants: (r['variants'] as string | null) ?? null,
        also_released_as: (r['also_released_as'] as string | null) ?? null,
        rom_name: (r['rom_name'] as string | null) ?? null,
        rom_crc: (r['rom_crc'] as string | null) ?? null,
        has_media: ugr ? Number(ugr['has_media'] ?? 0) : 0,
        ownership_status: ugr ? Number(ugr['ownership_status'] ?? 0) : 0,
        release_date: (r['release_date'] as string | null) ?? null,
        has_case: ugr ? Number(ugr['has_case'] ?? 0) : 0,
        has_manual: ugr ? Number(ugr['has_manual'] ?? 0) : 0,
        game_title: String(parentGame['title'] || ''),
        platform_id: Number(parentGame['platform_id']),
        game_igdb_id: candIgdbId,
        game_version_parent_igdb_id:
          (parentGame['version_parent_igdb_id'] as number | null) ?? null,
        game_version_title:
          (parentGame['version_title'] as string | null) ?? null,
        game_metadata_json:
          (parentGame['metadata_json'] as string | null) ?? null,
      });
    }
  }

  const bundledRows = games
    .filter(
      (item) =>
        item['bundle_parent_id'] !== null &&
        item['bundle_parent_id'] !== undefined &&
        Number(item['bundle_parent_id']) === stableId,
    )
    .sort((a, b) => {
      const aDisc = Number(a['bundle_disc_number'] ?? 0);
      const bDisc = Number(b['bundle_disc_number'] ?? 0);
      if (aDisc !== bDisc) return aDisc - bDisc;
      return String(a['title'] || '').localeCompare(String(b['title'] || ''));
    })
    .map((bg) => {
      const bgPlatId = normalizeLegacyPlatformId(Number(bg['platform_id']));
      const effBp = platformById.get(bgPlatId);
      const rel = releases.find(
        (r) => Number(r['game_id']) === Number(bg['stable_id']),
      );
      const ugr =
        userId && rel
          ? userReleasesByReleaseId.get(String(rel['id']))
          : undefined;
      return {
        stable_id: Number(bg['stable_id']),
        id: bg['id'],
        title: bg['title'],
        platform_id: bgPlatId,
        bundle_disc_number: bg['bundle_disc_number'] ?? null,
        rom_name: rel?.['rom_name'] || bg['title'],
        has_media: ugr ? Number(ugr['has_media'] ?? 0) : 0,
        platform_name: effBp?.['display_name'] ?? null,
        platform: effBp?.['display_name'] ?? null,
      };
    });

  return finalizeGameDetailObject(
    game,
    typedResults,
    candidateReleases,
    bundledRows,
    homeRegion,
  );
}

function buildToysListFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  userId: number | null,
  homeRegion: string,
): Array<Record<string, unknown>> {
  const toys = snapshot.tables?.['toys'] || [];
  const toySeries = snapshot.tables?.['toy_series'] || [];
  const userToys = snapshot.tables?.['user_toys'] || [];

  const seriesById = new Map<string, Record<string, unknown>>();
  for (const s of toySeries) {
    seriesById.set(String(s['id']), s);
  }
  const userToysByToyId = new Map<string, Record<string, unknown>>();
  if (userId) {
    for (const ut of userToys) {
      if (Number(ut['user_id']) === userId) {
        userToysByToyId.set(String(ut['toy_id']), ut);
      }
    }
  }

  const rows: Array<Record<string, unknown>> = [];
  for (const f of toys) {
    if (f['is_hidden'] === 1) continue;
    const fs =
      f['series_id'] !== undefined && f['series_id'] !== null
        ? seriesById.get(String(f['series_id']))
        : undefined;
    const ut = userId ? userToysByToyId.get(String(f['id'])) : undefined;
    const seriesName =
      (f['line'] === 'Skylanders' ? null : (f['series'] as string | null)) ??
      (fs?.['name'] as string | null) ??
      null;
    rows.push({
      ...f,
      retail_on_sale: Number(f['retail_on_sale'] ?? 0),
      ownership_status: ut ? Number(ut['ownership_status'] ?? 0) : 0,
      series_line: fs?.['line'] ?? null,
      series_name: seriesName,
      series_index: fs?.['sort_index'] ?? null,
    });
  }

  if (rows.length > 0) {
    postProcessToyListRows(rows, homeRegion);
  }
  return rows;
}

function buildToyDetailFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  id: string,
  userId: number | null,
): Record<string, unknown> | null {
  const toys = snapshot.tables?.['toys'] || [];
  const f = toys.find(
    (item) => String(item['id']) === id || String(item['stable_id']) === id,
  );
  if (!f) return null;

  const toySeries = snapshot.tables?.['toy_series'] || [];
  const userToys = snapshot.tables?.['user_toys'] || [];
  const fs =
    f['series_id'] !== undefined && f['series_id'] !== null
      ? toySeries.find((s) => String(s['id']) === String(f['series_id']))
      : undefined;
  const ut = userId
    ? userToys.find(
        (item) =>
          Number(item['user_id']) === userId &&
          String(item['toy_id']) === String(f['id']),
      )
    : undefined;
  const seriesName =
    (f['line'] === 'Skylanders' ? null : (f['series'] as string | null)) ??
    (fs?.['name'] as string | null) ??
    null;

  return {
    ...f,
    retail_on_sale: Number(f['retail_on_sale'] ?? 0),
    ownership_status: ut ? Number(ut['ownership_status'] ?? 0) : 0,
    series_line: fs?.['line'] ?? null,
    series_name: seriesName,
    series_index: fs?.['sort_index'] ?? null,
  };
}

function buildCompatibleToysFromSnapshots(
  compatSnapshot: R2BackupSnapshot<SnapshotTables> | null,
  toysSnapshot: R2BackupSnapshot<SnapshotTables> | null,
  gameStableId: number,
  userId: number | null,
): Array<Record<string, unknown>> {
  const compatRows =
    compatSnapshot?.tables?.['toy_game_compatibility'] ||
    toysSnapshot?.tables?.['toy_game_compatibility'] ||
    [];
  const matching = compatRows.filter(
    (c) => Number(c['game_stable_id']) === gameStableId,
  );
  if (matching.length === 0) return [];

  const toys = toysSnapshot?.tables?.['toys'] || [];
  const toySeries = toysSnapshot?.tables?.['toy_series'] || [];
  const userToys = toysSnapshot?.tables?.['user_toys'] || [];
  const toyByStableId = new Map<number, Record<string, unknown>>();
  for (const t of toys) {
    toyByStableId.set(Number(t['stable_id']), t);
  }
  const seriesById = new Map<string, Record<string, unknown>>();
  for (const s of toySeries) {
    seriesById.set(String(s['id']), s);
  }
  const ownershipByToyId = new Map<string, number>();
  if (userId) {
    for (const ut of userToys) {
      if (Number(ut['user_id']) === userId) {
        ownershipByToyId.set(
          String(ut['toy_id']),
          Number(ut['ownership_status'] ?? 0),
        );
      }
    }
  }

  return matching
    .map((c) => {
      const t = toyByStableId.get(Number(c['toy_stable_id']));
      if (!t) return null;
      const fs = t['series_id']
        ? seriesById.get(String(t['series_id']))
        : undefined;
      const seriesName =
        (t['line'] === 'Skylanders' ? null : (t['series'] as string | null)) ??
        (fs?.['name'] as string | null) ??
        null;
      return {
        stable_id: Number(t['stable_id']),
        id: String(t['id']),
        name: String(t['name'] || ''),
        line: String(t['line'] || ''),
        series_name: seriesName,
        type: (t['type'] as string | null) ?? null,
        image_url: (t['image_url'] as string | null) ?? null,
        ownership_status: ownershipByToyId.get(String(t['id'])) ?? 0,
        can_read: Number(c['can_read'] ?? 1),
        can_write: Number(c['can_write'] ?? 0),
        description: (c['description'] as string | null) ?? null,
        _seriesSort:
          fs?.['sort_index'] !== undefined && fs['sort_index'] !== null
            ? Number(fs['sort_index'])
            : Number.MAX_SAFE_INTEGER,
        _toySort:
          t['sort_index'] !== undefined && t['sort_index'] !== null
            ? Number(t['sort_index'])
            : Number.MAX_SAFE_INTEGER,
      };
    })
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
    .sort((a, b) => {
      if (a._seriesSort !== b._seriesSort) return a._seriesSort - b._seriesSort;
      if (a._toySort !== b._toySort) return a._toySort - b._toySort;
      return a.name.localeCompare(b.name);
    })
    .map(({ _seriesSort, _toySort, ...rest }) => rest);
}

function buildCompatibleGamesFromSnapshots(
  compatSnapshot: R2BackupSnapshot<SnapshotTables> | null,
  gamesSnapshot: R2BackupSnapshot<SnapshotTables> | null,
  toyStableId: number,
  userId: number | null,
): Array<Record<string, unknown>> {
  const compatRows =
    compatSnapshot?.tables?.['toy_game_compatibility'] ||
    gamesSnapshot?.tables?.['toy_game_compatibility'] ||
    [];
  const matching = compatRows.filter(
    (c) => Number(c['toy_stable_id']) === toyStableId,
  );
  if (matching.length === 0) return [];

  const games = gamesSnapshot?.tables?.['games'] || [];
  const releases = gamesSnapshot?.tables?.['game_releases'] || [];
  const platforms = gamesSnapshot?.tables?.['platforms'] || [];
  const userGameReleases = gamesSnapshot?.tables?.['user_game_releases'] || [];

  const gameByStableId = new Map<number, Record<string, unknown>>();
  for (const g of games) {
    gameByStableId.set(Number(g['stable_id']), g);
  }
  const platformById = new Map<number, Record<string, unknown>>();
  for (const p of platforms) {
    platformById.set(Number(p['id']), p);
  }
  const ownershipByGameId = new Map<number, number>();
  if (userId) {
    const rank = (status: number) =>
      status === 1
        ? 1
        : status === 3
          ? 2
          : status === 4
            ? 3
            : status === 2
              ? 4
              : 5;
    const relStatus = new Map<string, number>();
    for (const ugr of userGameReleases) {
      if (Number(ugr['user_id']) === userId) {
        const s = Number(ugr['ownership_status'] ?? 0);
        if (s > 0) relStatus.set(String(ugr['release_id']), s);
      }
    }
    for (const rel of releases) {
      const s = relStatus.get(String(rel['id'])) ?? 0;
      if (s <= 0) continue;
      const gid = Number(rel['game_id']);
      const cur = ownershipByGameId.get(gid) ?? 0;
      if (cur === 0 || rank(s) < rank(cur)) {
        ownershipByGameId.set(gid, s);
      }
    }
  }

  return matching
    .map((c) => {
      const g = gameByStableId.get(Number(c['game_stable_id']));
      if (!g) return null;
      const pid = normalizeLegacyPlatformId(Number(g['platform_id']));
      const effPlatform = platformById.get(pid);
      return {
        stable_id: Number(g['stable_id']),
        id: String(g['id']),
        title: String(g['title'] || ''),
        platform_id: pid,
        platform_name: (effPlatform?.['display_name'] as string | null) ?? null,
        image_url: (g['image_url'] as string | null) ?? null,
        ownership_status: ownershipByGameId.get(Number(g['stable_id'])) ?? 0,
        can_read: Number(c['can_read'] ?? 1),
        can_write: Number(c['can_write'] ?? 0),
        description: (c['description'] as string | null) ?? null,
        _launchDate: String(effPlatform?.['launch_date'] || '9999-99-99'),
        _effPlatId: pid || Number.MAX_SAFE_INTEGER,
      };
    })
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
    .sort((a, b) => {
      if (a._launchDate !== b._launchDate) {
        return a._launchDate.localeCompare(b._launchDate);
      }
      if (a._effPlatId !== b._effPlatId) return a._effPlatId - b._effPlatId;
      if (a.platform_id !== b.platform_id) return a.platform_id - b.platform_id;
      return a.title.localeCompare(b.title);
    })
    .map(({ _launchDate, _effPlatId, ...rest }) => rest);
}

function buildJournalEntriesFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  userId: number,
): Array<Record<string, unknown>> {
  const entries = snapshot.tables?.['journal_entries'] || [];
  return entries
    .filter((e) => Number(e['user_id']) === userId)
    .sort((a, b) =>
      String(b['updated_at'] || b['id'] || '').localeCompare(
        String(a['updated_at'] || a['id'] || ''),
      ),
    );
}

function findJournalEntryFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  userId: number,
  itemType: string,
  itemId: string,
): Record<string, unknown> | null {
  let canonicalId = itemId;
  if (itemType === 'game') {
    const rel = (snapshot.tables?.['game_releases'] || []).find(
      (r) => String(r['id']) === itemId,
    );
    if (rel && rel['game_id'] !== undefined && rel['game_id'] !== null) {
      canonicalId = String(rel['game_id']);
    } else {
      const g = (snapshot.tables?.['games'] || []).find(
        (item) =>
          String(item['id']) === itemId || String(item['stable_id']) === itemId,
      );
      if (g && g['stable_id'] !== undefined && g['stable_id'] !== null) {
        canonicalId = String(g['stable_id']);
      }
    }
  }
  const entries = snapshot.tables?.['journal_entries'] || [];
  return (
    entries.find(
      (e) =>
        Number(e['user_id']) === userId &&
        String(e['item_type'] || '') === itemType &&
        (String(e['item_id'] || '') === itemId ||
          String(e['item_id'] || '') === canonicalId),
    ) || null
  );
}

/**
 * Derives verifiable comma-separated region list and regional release dates JSON
 * from AmiiboAPI's `release` object (`{ na, eu, jp, au }`).
 */
export function resolveAmiiboRegionsAndMetadata(
  release?: {
    na?: string | null;
    eu?: string | null;
    jp?: string | null;
    au?: string | null;
  } | null,
  existingMetadataJson?: string | null,
): {
  region: string;
  defaultDate: string | null;
  metadataJson: string | null;
} {
  const regions: string[] = [];
  const releasesMap: Record<string, string> = {};

  if (release?.na) {
    regions.push('USA');
    releasesMap['USA'] = release.na;
  }
  if (release?.eu) {
    regions.push('Europe');
    releasesMap['Europe'] = release.eu;
  }
  if (release?.jp) {
    regions.push('Japan');
    releasesMap['Japan'] = release.jp;
  }
  if (release?.au) {
    regions.push('Australia');
    releasesMap['Australia'] = release.au;
  }

  const region = regions.length > 0 ? regions.join(', ') : 'USA';
  const defaultDate =
    release?.na || release?.jp || release?.eu || release?.au || null;

  let parsedMeta: Record<string, unknown> = {};
  if (existingMetadataJson) {
    try {
      const parsed = JSON.parse(existingMetadataJson);
      if (parsed && typeof parsed === 'object') {
        parsedMeta = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  if (Object.keys(releasesMap).length > 0) {
    parsedMeta['releases'] = releasesMap;
  }

  const metadataJson =
    Object.keys(parsedMeta).length > 0 ? JSON.stringify(parsedMeta) : null;

  return { region, defaultDate, metadataJson };
}

/**
 * A game's canonical_series may drive automatic series tracking only when it is backed by
 * IGDB metadata or curated rules, not when it is merely the game's own title.
 */
export function isSeriesTrackable(game: {
  title: string;
  collections?: string | null;
  franchises?: string | null;
  collectionsList?: readonly string[] | null;
  franchisesList?: readonly string[] | null;
  metadata_json?: string | null;
}): boolean {
  const res = computeGameCanonicalSeriesWithSource({
    title: game.title,
    collections: game.collections ?? undefined,
    franchises: game.franchises ?? undefined,
    collectionsList: game.collectionsList,
    franchisesList: game.franchisesList,
    metadata_json: game.metadata_json ?? null,
  });
  if (res.source !== 'title_fallback') {
    return true;
  }
  // Allow numbered sequels and colon-subtitled entries (e.g. "Doom II" -> "Doom")
  // where the fallback series name differs from the bare edition-stripped title.
  const normTitle = normalizeTitleForMatching(
    stripEditionSuffix(game.title || ''),
  );
  const normSeries = normalizeTitleForMatching(res.series || '');
  return Boolean(normSeries && normTitle && normSeries !== normTitle);
}

/**
 * Reactive series auto-tracking:
 * When a user marks a game as Owned (1), Seeking (2), Ordered (3), or PrioritySeeking (4),
 * if the user has `auto_track_series_on_add = 1` (default) and the game's `canonical_series`
 * is not explicitly ignored (`is_ignored = 1`), this function:
 * 1. Upserts `(user_id, 'series', canonical_series)` into `user_tracking_rules` (tracking all future games).
 * 2. Marks all existing Unowned (0) games in that `canonical_series` (matching the user's home region) as Seeking (2).
 */
export async function applyReactiveSeriesAutoTracking(
  env: Env,
  userId: number,
  gameStableId: number,
  explicitCanonicalSeries?: string | null,
  options?: { notifySubscribers?: boolean },
): Promise<{ trackedSeries: string | null; autoAddedCount: number }> {
  try {
    let autoTrack = 1;
    let homeRegion = 'USA';
    let releaseScope: 'one_per_game' | 'all_releases' = 'one_per_game';
    let defaultRegionScope: 'home' | 'any' = 'home';
    try {
      const userRow = await env.DB.prepare(
        "SELECT COALESCE(auto_track_series_on_add, 1) as auto_track, COALESCE(home_region, 'USA') as home_region, COALESCE(auto_seek_release_scope, 'one_per_game') as auto_seek_release_scope, COALESCE(auto_seek_region_scope, 'home') as auto_seek_region_scope FROM users WHERE id = ?",
      )
        .bind(userId)
        .first<{
          auto_track: number;
          home_region: string;
          auto_seek_release_scope: string;
          auto_seek_region_scope: string;
        }>();
      if (userRow) {
        autoTrack = Number(userRow.auto_track ?? 1);
        homeRegion = userRow.home_region || 'USA';
        releaseScope = normalizeAutoSeekReleaseScope(
          userRow.auto_seek_release_scope,
        );
        defaultRegionScope = normalizeAutoSeekRegionScope(
          userRow.auto_seek_region_scope,
        );
      }
    } catch {
      try {
        const legacyUserRow = await env.DB.prepare(
          "SELECT COALESCE(auto_track_series_on_add, 1) as auto_track, COALESCE(home_region, 'USA') as home_region FROM users WHERE id = ?",
        )
          .bind(userId)
          .first<{ auto_track: number; home_region: string }>();
        if (legacyUserRow) {
          autoTrack = Number(legacyUserRow.auto_track ?? 1);
          homeRegion = legacyUserRow.home_region || 'USA';
        }
      } catch {
        // Fallback if columns are not yet present in unmigrated test DB
        const fallbackUser = await env.DB.prepare(
          'SELECT home_region FROM users WHERE id = ?',
        )
          .bind(userId)
          .first<{ home_region: string | null }>()
          .catch(() => null);
        if (fallbackUser?.home_region) {
          homeRegion = fallbackUser.home_region;
        }
      }
    }

    if (autoTrack === 0) {
      return { trackedSeries: null, autoAddedCount: 0 };
    }

    let canonicalSeries = explicitCanonicalSeries?.trim() || null;
    if (gameStableId > 0) {
      const gameRow = await env.DB.prepare(
        'SELECT title, collections, franchises, canonical_series FROM games WHERE stable_id = ?',
      )
        .bind(gameStableId)
        .first<{
          title: string | null;
          collections: string | null;
          franchises: string | null;
          canonical_series: string | null;
        }>();
      if (!canonicalSeries) {
        canonicalSeries = gameRow?.canonical_series?.trim() || null;
      }
      // Generic title-derived series (e.g. "Tennis", "Golf") are not real series identities;
      // never create follow rules from them.
      if (
        gameRow &&
        !isSeriesTrackable({
          title: gameRow.title || '',
          collections: gameRow.collections,
          franchises: gameRow.franchises,
        })
      ) {
        return { trackedSeries: null, autoAddedCount: 0 };
      }
    }

    if (!canonicalSeries) {
      return { trackedSeries: null, autoAddedCount: 0 };
    }

    // Check if user_tracking_rules table exists and whether this series is ignored
    let existingRule: {
      target_status: number;
      region_scope: string;
      is_ignored: number;
    } | null = null;
    try {
      existingRule = await env.DB.prepare(
        `SELECT target_status, region_scope, is_ignored
         FROM user_tracking_rules
         WHERE user_id = ? AND rule_type = 'series' AND match_value = ?`,
      )
        .bind(userId, canonicalSeries)
        .first<{
          target_status: number;
          region_scope: string;
          is_ignored: number;
        }>();
    } catch {
      // Table not created in unmigrated environment
      return { trackedSeries: null, autoAddedCount: 0 };
    }

    if (existingRule && Number(existingRule.is_ignored) === 1) {
      return { trackedSeries: null, autoAddedCount: 0 };
    }

    const targetStatus = existingRule?.target_status || 2;
    const regionScope = existingRule?.region_scope || defaultRegionScope;

    if (!existingRule) {
      await env.DB.prepare(
        `INSERT INTO user_tracking_rules (user_id, rule_type, match_value, target_status, region_scope, is_ignored)
         VALUES (?, 'series', ?, 2, ?, 0)
         ON CONFLICT(user_id, rule_type, match_value) DO NOTHING`,
      )
        .bind(userId, canonicalSeries, defaultRegionScope)
        .run();
    }

    // Find all sibling games in this canonical_series and their releases
    const { results: seriesReleases } = await env.DB.prepare(
      `SELECT g.stable_id, g.id as game_slug, g.platform_id, g.title, g.collections, g.franchises,
              r.id as release_id, COALESCE(r.region, g.region) as region, r.variants, r.rom_name,
              COALESCE(ugr.ownership_status, 0) as ownership_status
       FROM games g
       JOIN game_releases r ON r.game_id = g.stable_id
       LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?
       WHERE g.canonical_series = ?
       ORDER BY g.stable_id ASC, CASE WHEN r.variants IS NULL OR r.variants = '' THEN 0 ELSE 1 END ASC, r.id ASC`,
    )
      .bind(userId, canonicalSeries)
      .all<{
        stable_id: number;
        game_slug: string | null;
        platform_id: number | null;
        title: string | null;
        collections: string | null;
        franchises: string | null;
        release_id: string;
        region: string | null;
        variants: string | null;
        rom_name: string | null;
        ownership_status: number;
      }>();

    const untrackableGames = new Set<number>();
    const gameMetaById = new Map<
      number,
      { gameSlug: string; platformId: number | null; title: string }
    >();
    const byGame = new Map<
      number,
      Array<{
        release_id: string;
        region: string | null;
        variants: string | null;
        rom_name: string | null;
        ownership_status: number;
      }>
    >();
    for (const row of seriesReleases || []) {
      let list = byGame.get(row.stable_id);
      if (!list) {
        list = [];
        byGame.set(row.stable_id, list);
        gameMetaById.set(row.stable_id, {
          gameSlug: row.game_slug || row.release_id,
          platformId: row.platform_id ?? null,
          title: row.title || canonicalSeries,
        });
        if (
          !isSeriesTrackable({
            title: row.title || '',
            collections: row.collections,
            franchises: row.franchises,
          })
        ) {
          untrackableGames.add(row.stable_id);
        }
      }
      list.push(row);
    }

    const statements: D1PreparedStatement[] = [];
    const addedItems: Array<{ stableId: number; releaseId: string }> = [];
    for (const [stableId, rels] of byGame.entries()) {
      if (stableId === gameStableId) continue;
      // Siblings that only share a generic title-derived series are not real series members
      if (untrackableGames.has(stableId)) continue;

      const meta = gameMetaById.get(stableId);
      const matchingRels = rels.filter(
        (r) =>
          !isPackInCompanionDemoRom(meta?.platformId ?? null, r.rom_name) &&
          (regionScope === 'any' || isRegionMatchingHome(r.region, homeRegion)),
      );

      if (matchingRels.length === 0) continue;

      if (releaseScope === 'one_per_game') {
        // Skip if user already has any positive status (Owned=1, Seeking=2, Ordered=3, PrioritySeeking=4) on any release of this game
        if (rels.some((r) => Number(r.ownership_status) > 0)) {
          continue;
        }
        const chosen = matchingRels[0];
        statements.push(
          env.DB.prepare(
            `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media)
             VALUES (?, ?, ?, 0)
             ON CONFLICT(user_id, release_id) DO UPDATE SET
               ownership_status = excluded.ownership_status
             WHERE user_game_releases.ownership_status = 0`,
          ).bind(userId, chosen.release_id, targetStatus),
        );
        addedItems.push({ stableId, releaseId: chosen.release_id });
      } else {
        for (const chosen of matchingRels) {
          if (Number(chosen.ownership_status) > 0) continue;
          statements.push(
            env.DB.prepare(
              `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media)
               VALUES (?, ?, ?, 0)
               ON CONFLICT(user_id, release_id) DO UPDATE SET
                 ownership_status = excluded.ownership_status
               WHERE user_game_releases.ownership_status = 0`,
            ).bind(userId, chosen.release_id, targetStatus),
          );
          addedItems.push({ stableId, releaseId: chosen.release_id });
        }
      }
    }

    if (statements.length > 0) {
      for (let i = 0; i < statements.length; i += 100) {
        await env.DB.batch(statements.slice(i, i + 100));
      }
      if (options?.notifySubscribers && addedItems.length > 0) {
        const { byId: platformById } = await loadPlatformLookupMaps(env);
        const uniqueAlertsByGame = new Map<number, WatchedSeriesAlertItem>();
        for (const added of addedItems) {
          if (uniqueAlertsByGame.has(added.stableId)) continue;
          const meta = gameMetaById.get(added.stableId);
          const platformName =
            meta?.platformId != null
              ? (platformById.get(meta.platformId)?.displayName ?? null)
              : null;
          uniqueAlertsByGame.set(added.stableId, {
            userId,
            itemType: 'game',
            itemId: String(added.stableId),
            title: meta?.title || canonicalSeries,
            series: canonicalSeries,
            platformName,
          });
        }
        await dispatchWatchedSeriesNotifications(
          env,
          Array.from(uniqueAlertsByGame.values()),
        );
      }
    }

    return {
      trackedSeries: canonicalSeries,
      autoAddedCount: statements.length,
    };
  } catch (err) {
    console.warn(
      '[AutoTrackSeries] Error applying reactive series tracking:',
      err,
    );
    return { trackedSeries: null, autoAddedCount: 0 };
  }
}

/**
 * When periodic IGDB sync or metadata backfill links a previously standalone game
 * into a trackable series (e.g., via a sequel), promote any user's active tracking
 * on that game into a series rule and auto-add sibling Seeking rows.
 */
export async function promoteNewlyTrackableOwnedGames(
  env: Env,
  candidates: Array<{ stableId: number; canonicalSeries: string }>,
): Promise<number> {
  if (!candidates || candidates.length === 0) return 0;

  const seriesByStableId = new Map<number, string>();
  for (const candidate of candidates) {
    const trimmed = candidate.canonicalSeries?.trim();
    if (trimmed) {
      seriesByStableId.set(candidate.stableId, trimmed);
    }
  }
  const uniqueIds = Array.from(seriesByStableId.keys());
  if (uniqueIds.length === 0) return 0;

  let promotedAutoAddedCount = 0;
  try {
    const seenUserSeries = new Set<string>();
    for (let i = 0; i < uniqueIds.length; i += 80) {
      const chunk = uniqueIds.slice(i, i + 80);
      const ph = chunk.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT DISTINCT ugr.user_id, r.game_id
         FROM game_releases r
         JOIN user_game_releases ugr ON ugr.release_id = r.id
         WHERE r.game_id IN (${ph}) AND ugr.ownership_status > 0`,
      )
        .bind(...chunk)
        .all<{ user_id: number; game_id: number }>();

      for (const row of results || []) {
        const series = seriesByStableId.get(row.game_id);
        if (!series) continue;
        const userSeriesKey = `${row.user_id}::${series}`;
        if (seenUserSeries.has(userSeriesKey)) continue;
        seenUserSeries.add(userSeriesKey);

        const res = await applyReactiveSeriesAutoTracking(
          env,
          row.user_id,
          row.game_id,
          series,
          { notifySubscribers: true },
        );
        promotedAutoAddedCount += res.autoAddedCount;
      }
    }
  } catch {
    // Ignore when release or tracking rule tables are absent in minimal test schemas
  }
  return promotedAutoAddedCount;
}

/**
 * Resets Seeking (2) user_game_releases back to None (0) for every game
 * assigned to a given canonical series when ignoring or removing a series rule.
 */
async function clearSeekingReleasesForSeries(
  env: Env,
  userId: number,
  canonicalSeries: string,
): Promise<number> {
  const clearRes = await env.DB.prepare(
    `UPDATE user_game_releases
     SET ownership_status = 0
     WHERE user_id = ?
       AND ownership_status = 2
       AND release_id IN (
         SELECT r.id FROM game_releases r
         JOIN games g ON g.stable_id = r.game_id
         WHERE g.canonical_series = ?
       )`,
  )
    .bind(userId, canonicalSeries)
    .run();
  return Number(clearRes.meta?.changes || 0);
}

/**
 * Evaluates active `user_tracking_rules` (series and platform rules) for newly added games
 * and automatically marks matching releases as Seeking (2) or PrioritySeeking (4).
 */
function parseValidGtinBarcode(upc: string | null | undefined): string | null {
  const trimmed = (upc || '').trim();
  // Safe regex boundary: validates standardized 8..14 digit UPC/EAN/JAN/GTIN-14 retail barcodes.
  return /^\d{8,14}$/.test(trimmed) ? trimmed : null;
}

function buildBoutiqueFallbackGameId(store: string, title: string): string {
  // Safe regex boundary: normalizes retail store name into an ASCII slug prefix for uncataloged pre-order IDs.
  const storeSlug = store.toLowerCase().replace(/[^a-z0-9]/g, '-');
  return `boutique-${storeSlug}-${encodeURIComponent(title)}`;
}

function slugifySegment(value: string): string {
  // Safe regex boundary: collapses non-alphanumeric runs to single ASCII hyphens and trims outer hyphens for ID slugs.
  return (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Packs notification bullet lines into as few multi-line bodies as possible
 * while staying within typical mobile/desktop OS body truncation (~350 chars).
 */
export function buildMultiLineNotificationBodies(
  lines: string[],
  maxBodyChars = 350,
): string[] {
  if (lines.length === 0) return [];
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    if (!current) {
      current = line;
    } else if (current.length + 1 + line.length <= maxBodyChars) {
      current += '\n' + line;
    } else {
      chunks.push(current);
      current = line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function sendWebPushPayloadsToSubscriber(
  env: Env,
  endpoint: string,
  p256dh: string,
  auth: string,
  payloads: WebPushNotificationPayload[],
): Promise<{ dispatchedCount: number; purged: boolean }> {
  let dispatchedCount = 0;
  let purged = false;
  for (const payload of payloads) {
    const result = await sendWebPushNotification(
      { endpoint, p256dh, auth },
      payload,
      {
        publicKey: env.VAPID_PUBLIC_KEY,
        privateKey: env.VAPID_PRIVATE_KEY,
        subject: resolveVapidSubject(undefined, undefined, env.ADMIN_EMAIL),
        fetchFn: fetch,
      },
    );
    if (result.success) {
      dispatchedCount++;
    } else if (result.shouldDelete) {
      await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?')
        .bind(endpoint)
        .run();
      purged = true;
      break;
    }
  }
  return { dispatchedCount, purged };
}

interface CatalogPlatformLookupEntry {
  id: number;
  igdbId: number | null;
  name: string;
  displayName: string;
  launchDate: string | null;
  parentPlatformId: number | null;
}

async function loadPlatformLookupMaps(env: Env): Promise<{
  byId: Map<number, CatalogPlatformLookupEntry>;
  byIgdbId: Map<number, CatalogPlatformLookupEntry>;
}> {
  const byId = new Map<number, CatalogPlatformLookupEntry>();
  const byIgdbId = new Map<number, CatalogPlatformLookupEntry>();
  try {
    const { results } = await env.DB.prepare(
      'SELECT id, igdb_id, name, display_name, launch_date FROM platforms',
    ).all<{
      id: number;
      igdb_id: number | null;
      name: string;
      display_name: string | null;
      launch_date: string | null;
    }>();
    for (const row of results || []) {
      const entry: CatalogPlatformLookupEntry = {
        id: row.id,
        igdbId: row.igdb_id ?? null,
        name: row.name,
        displayName: row.display_name || row.name,
        launchDate: row.launch_date ?? null,
        parentPlatformId: null,
      };
      byId.set(entry.id, entry);
      if (
        normalizeLegacyPlatformId(entry.id) === entry.id &&
        entry.igdbId &&
        entry.igdbId > 0 &&
        !byIgdbId.has(entry.igdbId)
      ) {
        byIgdbId.set(entry.igdbId, entry);
      }
    }
  } catch {
    // Minimal test schemas may omit igdb_id
  }
  if (byId.size === 0) {
    try {
      const { results } = await env.DB.prepare(
        'SELECT id, name, display_name FROM platforms',
      ).all<{
        id: number;
        name: string;
        display_name?: string | null;
      }>();
      for (const row of results || []) {
        const displayName = row.display_name || row.name;
        const igdbId =
          PLATFORM_MAP[displayName] ?? PLATFORM_MAP[row.name] ?? null;
        const entry: CatalogPlatformLookupEntry = {
          id: row.id,
          igdbId: typeof igdbId === 'number' ? igdbId : null,
          name: row.name,
          displayName,
          launchDate: null,
          parentPlatformId: null,
        };
        byId.set(entry.id, entry);
        if (
          normalizeLegacyPlatformId(entry.id) === entry.id &&
          entry.igdbId &&
          entry.igdbId > 0 &&
          !byIgdbId.has(entry.igdbId)
        ) {
          byIgdbId.set(entry.igdbId, entry);
        }
      }
    } catch {
      // Minimal test schemas may omit the platforms table
    }
  }
  registerIgdbAliasPlatforms(byIgdbId);
  return { byId, byIgdbId };
}

async function allocateNextGameStableId(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COALESCE(MAX(stable_id), 0) AS max_id FROM games',
  ).first<{ max_id: number }>();
  return Number(row?.max_id ?? 0) + 1;
}

function nextSequentialReleaseId(
  gameStableId: number,
  existingIds: Iterable<string>,
): string {
  let maxSeq = 0;
  const prefix = `${gameStableId}-`;
  for (const existingId of existingIds) {
    if (!existingId.startsWith(prefix)) continue;
    const tail = existingId.slice(prefix.length);
    // Safe regex boundary: validates strictly numeric release ID suffix (`<stableId>-<N>`).
    if (/^\d+$/.test(tail)) {
      const seq = Number(tail);
      if (seq > maxSeq) maxSeq = seq;
    }
  }
  const nextId = `${prefix}${maxSeq + 1}`;
  if (existingIds instanceof Set) {
    existingIds.add(nextId);
  }
  return nextId;
}

async function ensureCanonicalReleaseForRetailOrBoutique(
  env: Env,
  params: {
    platformId: number;
    rawTitle: string;
    region?: string | null;
    variants?: string | null;
    barcode?: string | null;
    publisher: string | null;
    source: 'retail_catalog' | 'lgn';
  },
): Promise<{
  id: number;
  source: 'retail_catalog' | 'lgn';
  rawTitle: string;
  publisher: string | null;
} | null> {
  const sig = resolveStorefrontCanonicalSignature({
    rawTitle: params.rawTitle,
    variants: params.variants,
    source: params.source,
  });
  if (!sig || !params.platformId) {
    return null;
  }
  const region = (params.region || 'USA').trim() || 'USA';

  try {
    const existing = await env.DB.prepare(
      `SELECT id, source, raw_title, publisher
       FROM canonical_releases
       WHERE platform_id = ?
         AND source = ?
         AND normalized_title = ?
         AND region IS ?
         AND variants IS ?
       LIMIT 1`,
    )
      .bind(
        params.platformId,
        params.source,
        sig.normalizedTitle,
        region,
        sig.variants,
      )
      .first<{
        id: number;
        source: string;
        raw_title: string;
        publisher: string | null;
      }>();

    if (existing && Number.isFinite(existing.id) && existing.id > 0) {
      return {
        id: existing.id,
        source: existing.source === 'lgn' ? 'lgn' : 'retail_catalog',
        rawTitle: existing.raw_title || sig.cleanTitle,
        publisher: existing.publisher ?? params.publisher,
      };
    }

    if (
      isStorefrontExistenceSource(params.source) &&
      !(sig.explicitEdition && sig.normalizedTitle === sig.baseNormalizedTitle)
    ) {
      const siblingRes = await env.DB.prepare(
        `SELECT id, source, raw_title, region, publisher
         FROM canonical_releases
         WHERE platform_id = ?
           AND normalized_title = ?
         ORDER BY id ASC
         LIMIT 20`,
      )
        .bind(params.platformId, sig.normalizedTitle)
        .all<{
          id: number;
          source: string;
          raw_title: string;
          region: string | null;
          publisher: string | null;
        }>();
      const matchingExisting = (siblingRes.results || []).find((r) =>
        regionsOverlap(r.region, region),
      );
      if (
        matchingExisting &&
        Number.isFinite(matchingExisting.id) &&
        matchingExisting.id > 0
      ) {
        return {
          id: matchingExisting.id,
          source: matchingExisting.source === 'lgn' ? 'lgn' : 'retail_catalog',
          rawTitle: matchingExisting.raw_title || sig.cleanTitle,
          publisher: matchingExisting.publisher ?? params.publisher,
        };
      }
    }

    const inserted = await env.DB.prepare(
      `INSERT INTO canonical_releases (
         platform_id, raw_title, normalized_title, region, variants,
         barcode, publisher, source
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
    )
      .bind(
        params.platformId,
        sig.cleanTitle,
        sig.normalizedTitle,
        region,
        sig.variants,
        params.barcode ?? null,
        params.publisher ?? null,
        params.source,
      )
      .first<{ id: number }>();

    const insertedId = inserted?.id ?? null;
    if (insertedId && Number.isFinite(insertedId) && insertedId > 0) {
      return {
        id: insertedId,
        source: params.source,
        rawTitle: sig.cleanTitle,
        publisher: params.publisher ?? null,
      };
    }
  } catch {
    // Graceful fallback for minimal test schemas without canonical_releases
  }
  return null;
}

async function attachReleasesToExistingCatalogGame(
  env: Env,
  existing: { stable_id: number; id: string; title?: string },
  params: {
    region: string;
    barcode?: string | null;
    igdbMeta?: IgdbGameMeta | null;
    retailPriceCents?: number | null;
    retailRegularPriceCents?: number | null;
    retailDiscountPct?: number;
    retailOnSale?: number;
    retailStore?: string | null;
    retailUrl?: string | null;
    retailUpdatedAt?: string | null;
    releases: Array<{
      slugSuffix: string;
      region?: string | null;
      variants?: string | null;
      romName?: string | null;
      romCrc?: string | null;
      releaseDate?: string | null;
      imageUrl?: string | null;
      canonicalReleaseId?: number | null;
      barcode?: string | null;
      verifiedSource?: string | null;
      serialCode?: string | null;
      canonicalTitle?: string | null;
      publisher?: string | null;
      notes?: string | null;
    }>;
  },
): Promise<{
  stableId: number;
  gameSlug: string;
  insertedReleases: Array<{
    id: string;
    region: string | null;
    variants?: string | null;
    romName?: string | null;
    canonicalReleaseId?: number | null;
    verifiedSource?: string | null;
  }>;
  existingReleaseIds: string[];
  isExistingCatalogGame: true;
}> {
  let existingRels: Array<{
    id: string;
    region: string | null;
    variants: string | null;
    rom_name?: string | null;
    rom_crc?: string | null;
    serial_code?: string | null;
    verified_source?: string | null;
    canonical_release_id: number | null;
  }>;
  try {
    const existingRelsRes = await env.DB.prepare(
      `SELECT id, region, variants, rom_name, rom_crc, serial_code, verified_source, canonical_release_id FROM game_releases WHERE game_id = ?`,
    )
      .bind(existing.stable_id)
      .all<{
        id: string;
        region: string | null;
        variants: string | null;
        rom_name: string | null;
        rom_crc: string | null;
        serial_code: string | null;
        verified_source: string | null;
        canonical_release_id: number | null;
      }>();
    existingRels = existingRelsRes.results || [];
  } catch {
    const fallbackRes = await env.DB.prepare(
      `SELECT id, region, variants, canonical_release_id FROM game_releases WHERE game_id = ?`,
    )
      .bind(existing.stable_id)
      .all<{
        id: string;
        region: string | null;
        variants: string | null;
        canonical_release_id: number | null;
      }>();
    existingRels = fallbackRes.results || [];
  }
  const existingReleaseIds = existingRels.map((r) => r.id);
  const usedIds = new Set(existingReleaseIds);
  const usedCanon = new Set(
    existingRels
      .map((r) => r.canonical_release_id)
      .filter((id): id is number => id != null),
  );
  const existingCrcs = new Set(
    existingRels
      .map((r) => (r.rom_crc || '').trim().toUpperCase())
      .filter(Boolean),
  );
  const stmts: D1PreparedStatement[] = [];
  const insertedReleases: Array<{
    id: string;
    region: string | null;
    variants?: string | null;
    romName?: string | null;
    canonicalReleaseId?: number | null;
    verifiedSource?: string | null;
  }> = [];
  for (const rel of params.releases) {
    if (rel.canonicalReleaseId != null) {
      if (usedCanon.has(rel.canonicalReleaseId)) continue;
    }
    const relCrc = (rel.romCrc || '').trim().toUpperCase();
    if (relCrc && existingCrcs.has(relCrc)) continue;
    const relRegion = rel.region ?? params.region ?? 'USA';
    const rawRelVariants = isStorefrontExistenceSource(rel.verifiedSource)
      ? (params.igdbMeta?.resolved_variant_label ?? null)
      : (rel.variants ?? params.igdbMeta?.resolved_variant_label ?? null);
    const relImageUrl =
      rel.imageUrl ??
      (params.igdbMeta
        ? resolveIgdbLocalizedCoverUrl(
            params.igdbMeta.game_localizations,
            relRegion,
            params.igdbMeta.image_url,
          )
        : null);

    const upgradeTarget = findUpgradeableCoarseRelease(existingRels, {
      region: relRegion,
      variants: rawRelVariants,
      source: rel.verifiedSource ?? null,
      rom_name: rel.romName ?? null,
      rom_crc: rel.romCrc ?? null,
      serial_code: rel.serialCode ?? null,
    });
    if (upgradeTarget) {
      const upgradedVariants = isStorefrontExistenceSource(
        upgradeTarget.verified_source,
      )
        ? rawRelVariants
        : (upgradeTarget.variants ?? rawRelVariants ?? null);
      if (rel.canonicalReleaseId != null) {
        usedCanon.add(rel.canonicalReleaseId);
      }
      const nextTargetCrc =
        !relCrc ||
        !existingCrcs.has(relCrc) ||
        (upgradeTarget.rom_crc || '').trim().toUpperCase() === relCrc
          ? (rel.romCrc ?? null)
          : null;
      if (nextTargetCrc) existingCrcs.add(nextTargetCrc.trim().toUpperCase());
      upgradeTarget.canonical_release_id =
        rel.canonicalReleaseId ?? upgradeTarget.canonical_release_id;
      upgradeTarget.verified_source =
        rel.verifiedSource ?? upgradeTarget.verified_source ?? null;
      upgradeTarget.variants = upgradedVariants;
      upgradeTarget.rom_name = rel.romName ?? upgradeTarget.rom_name ?? null;
      upgradeTarget.rom_crc = upgradeTarget.rom_crc ?? nextTargetCrc;
      upgradeTarget.serial_code =
        rel.serialCode ?? upgradeTarget.serial_code ?? null;
      stmts.push(
        env.DB.prepare(
          `UPDATE game_releases
           SET canonical_release_id = COALESCE(?, canonical_release_id),
               verified_source = ?,
               variants = ?,
               rom_name = COALESCE(rom_name, ?),
               rom_crc = CASE
                 WHEN rom_crc IS NOT NULL THEN rom_crc
                 WHEN ? IS NOT NULL AND ? != ''
                   AND NOT EXISTS (
                     SELECT 1 FROM game_releases gr3
                     WHERE gr3.game_id = game_releases.game_id
                       AND UPPER(gr3.rom_crc) = UPPER(?)
                       AND gr3.id != game_releases.id
                   ) THEN ?
                 ELSE NULL
               END,
               release_date = COALESCE(release_date, ?),
               barcode = COALESCE(barcode, ?),
               serial_code = COALESCE(serial_code, ?),
               canonical_title = COALESCE(?, canonical_title),
               publisher = COALESCE(publisher, ?),
               notes = COALESCE(notes, ?),
               image_url = COALESCE(image_url, ?)
           WHERE id = ?
             AND NOT EXISTS (
               SELECT 1 FROM game_releases gr2
               WHERE gr2.game_id = game_releases.game_id
                 AND gr2.canonical_release_id = ?
                 AND gr2.id != game_releases.id
             )`,
        ).bind(
          rel.canonicalReleaseId ?? null,
          rel.verifiedSource ?? null,
          upgradedVariants,
          rel.romName ?? null,
          nextTargetCrc,
          nextTargetCrc,
          nextTargetCrc,
          nextTargetCrc,
          rel.releaseDate ?? null,
          rel.barcode ?? params.barcode ?? null,
          rel.serialCode ?? null,
          rel.canonicalTitle ?? null,
          rel.publisher ?? null,
          rel.notes ?? null,
          relImageUrl,
          upgradeTarget.id,
          rel.canonicalReleaseId ?? -1,
        ),
      );
      continue;
    }

    if (
      isCoarseReleaseSubsumedByExisting(existingRels, {
        region: relRegion,
        variants: rawRelVariants,
        source: rel.verifiedSource ?? null,
      })
    ) {
      continue;
    }

    const alreadyCovered = existingRels.some((er) =>
      isExistingReleaseCoveringCandidate(
        er,
        {
          region: relRegion,
          variants: rawRelVariants,
          rom_crc: rel.romCrc ?? null,
          rom_name: rel.romName ?? null,
          serial_code: rel.serialCode ?? null,
        },
        existing.title ?? rel.canonicalTitle ?? null,
      ),
    );
    if (alreadyCovered) continue;
    if (rel.canonicalReleaseId != null) {
      usedCanon.add(rel.canonicalReleaseId);
    }
    const relId = nextSequentialReleaseId(existing.stable_id, usedIds);
    usedIds.add(relId);
    if (relCrc) existingCrcs.add(relCrc);
    existingRels.push({
      id: relId,
      region: relRegion,
      variants: rawRelVariants,
      rom_name: rel.romName ?? null,
      rom_crc: rel.romCrc ?? null,
      serial_code: rel.serialCode ?? null,
      verified_source: rel.verifiedSource ?? null,
      canonical_release_id: rel.canonicalReleaseId ?? null,
    });
    insertedReleases.push({
      id: relId,
      region: relRegion,
      variants: rawRelVariants,
      romName: rel.romName ?? null,
      canonicalReleaseId: rel.canonicalReleaseId ?? null,
      verifiedSource: rel.verifiedSource ?? null,
    });
    stmts.push(
      env.DB.prepare(
        `INSERT INTO game_releases (
           id, game_id, region, variants, rom_name, rom_crc, release_date, canonical_release_id, barcode,
           verified_source, serial_code, canonical_title, publisher, notes, image_url
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      ).bind(
        relId,
        existing.stable_id,
        relRegion,
        rawRelVariants,
        rel.romName ?? null,
        rel.romCrc ?? null,
        rel.releaseDate ?? null,
        rel.canonicalReleaseId ?? null,
        rel.barcode ?? params.barcode ?? null,
        rel.verifiedSource ?? null,
        rel.serialCode ?? null,
        rel.canonicalTitle ?? null,
        rel.publisher ?? null,
        rel.notes ?? null,
        relImageUrl,
      ),
    );
  }
  if (params.retailUrl != null) {
    stmts.push(
      env.DB.prepare(
        `UPDATE games
         SET retail_price = COALESCE(?, retail_price),
             retail_regular_price = COALESCE(?, retail_regular_price),
             retail_discount_pct = COALESCE(?, retail_discount_pct),
             retail_on_sale = COALESCE(?, retail_on_sale),
             retail_store = COALESCE(?, retail_store),
             retail_url = COALESCE(?, retail_url),
             retail_updated_at = COALESCE(?, retail_updated_at)
         WHERE stable_id = ?`,
      ).bind(
        params.retailPriceCents ?? null,
        params.retailRegularPriceCents ?? null,
        params.retailDiscountPct ?? null,
        params.retailOnSale ?? null,
        params.retailStore ?? null,
        params.retailUrl ?? null,
        params.retailUpdatedAt ?? null,
        existing.stable_id,
      ),
    );
  }
  for (let i = 0; i < stmts.length; i += 100) {
    await env.DB.batch(stmts.slice(i, i + 100));
  }
  return {
    stableId: existing.stable_id,
    gameSlug: existing.id,
    insertedReleases,
    existingReleaseIds,
    isExistingCatalogGame: true,
  };
}

async function insertCatalogGameWithReleases(
  env: Env,
  params: {
    title: string;
    platformId: number;
    platformSlugHint?: string;
    region: string;
    canonicalSeries: string | null;
    barcode?: string | null;
    igdbMeta?: IgdbGameMeta | null;
    imageUrlFallback?: string | null;
    retailPriceCents?: number | null;
    retailRegularPriceCents?: number | null;
    retailDiscountPct?: number;
    retailOnSale?: number;
    retailStore?: string | null;
    retailUrl?: string | null;
    retailUpdatedAt?: string | null;
    usedSlugs: Set<string>;
    releases: Array<{
      slugSuffix: string;
      region?: string | null;
      variants?: string | null;
      romName?: string | null;
      romCrc?: string | null;
      releaseDate?: string | null;
      imageUrl?: string | null;
      canonicalReleaseId?: number | null;
      barcode?: string | null;
      verifiedSource?: string | null;
      serialCode?: string | null;
      canonicalTitle?: string | null;
      publisher?: string | null;
      notes?: string | null;
    }>;
  },
): Promise<{
  stableId: number;
  gameSlug: string;
  insertedReleases: Array<{
    id: string;
    region: string | null;
    variants?: string | null;
    romName?: string | null;
    canonicalReleaseId?: number | null;
    verifiedSource?: string | null;
  }>;
  existingReleaseIds?: string[];
  isExistingCatalogGame?: boolean;
} | null> {
  if (params.igdbMeta?.igdb_id && params.igdbMeta.igdb_id > 0) {
    const existingStandalone = await env.DB.prepare(
      `SELECT stable_id, id, title
       FROM games
       WHERE igdb_id = ? AND +platform_id = ? AND bundle_parent_id IS NULL
       LIMIT 1`,
    )
      .bind(params.igdbMeta.igdb_id, params.platformId)
      .first<{ stable_id: number; id: string; title: string }>();
    if (existingStandalone?.stable_id) {
      params.usedSlugs.add(existingStandalone.id);
      return attachReleasesToExistingCatalogGame(
        env,
        existingStandalone,
        params,
      );
    }
  }

  const canonicalTitle = resolveCanonicalDisplayTitle(
    params.title,
    params.igdbMeta?.name,
  );
  let stableId = await allocateNextGameStableId(env);
  let gameSlug = String(stableId);
  let inserted = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    gameSlug = String(stableId);
    try {
      await env.DB.prepare(
        `INSERT INTO games (
           stable_id, id, title, platform_id, region,
           canonical_series, barcode, igdb_id, igdb_url, image_url, summary, genres,
           collections, franchises, version_parent_igdb_id, version_title, metadata_json,
           retail_price, retail_regular_price, retail_discount_pct, retail_on_sale,
           retail_store, retail_url, retail_updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          stableId,
          gameSlug,
          canonicalTitle,
          params.platformId,
          params.region || 'USA',
          params.canonicalSeries ?? null,
          params.barcode ?? null,
          params.igdbMeta?.igdb_id ?? null,
          params.igdbMeta?.igdb_url ?? null,
          params.igdbMeta?.image_url ?? params.imageUrlFallback ?? null,
          params.igdbMeta?.summary ?? null,
          params.igdbMeta?.genres ?? null,
          params.igdbMeta?.collections ?? null,
          params.igdbMeta?.franchises ?? null,
          params.igdbMeta?.version_parent_igdb_id ?? null,
          params.igdbMeta?.version_title ?? null,
          params.igdbMeta?.metadata_json ?? null,
          params.retailPriceCents ?? null,
          params.retailRegularPriceCents ?? null,
          params.retailDiscountPct ?? 0,
          params.retailOnSale ?? 0,
          params.retailStore ?? null,
          params.retailUrl ?? null,
          params.retailUpdatedAt ?? null,
        )
        .run();
      inserted = true;
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Safe regex boundary: matches SQLite/D1 UNIQUE constraint violation error text for retry/upsert handling.
      if (/UNIQUE constraint failed/i.test(msg)) {
        if (params.igdbMeta?.igdb_id && params.igdbMeta.igdb_id > 0) {
          const conflictTarget = await env.DB.prepare(
            `SELECT stable_id, id, title
             FROM games
             WHERE igdb_id = ? AND +platform_id = ? AND bundle_parent_id IS NULL
             LIMIT 1`,
          )
            .bind(params.igdbMeta.igdb_id, params.platformId)
            .first<{ stable_id: number; id: string; title: string }>();
          if (conflictTarget?.stable_id) {
            params.usedSlugs.add(conflictTarget.id);
            return attachReleasesToExistingCatalogGame(
              env,
              conflictTarget,
              params,
            );
          }
        }
        if (attempt < 2) {
          stableId = (await allocateNextGameStableId(env)) + attempt + 1;
          continue;
        }
      }
      throw err;
    }
  }
  if (!inserted) return null;
  params.usedSlugs.add(gameSlug);

  const insertedReleases: Array<{
    id: string;
    region: string | null;
    variants?: string | null;
    romName?: string | null;
    canonicalReleaseId?: number | null;
    verifiedSource?: string | null;
  }> = [];
  const relStatements: D1PreparedStatement[] = [];
  const seenCanonicalIds = new Set<number>();
  const seenCrcs = new Set<string>();
  const acceptedRels: Array<{
    region: string | null;
    variants: string | null;
    rom_name?: string | null;
    rom_crc?: string | null;
    serial_code?: string | null;
    verified_source?: string | null;
  }> = [];
  const orderedReleases = [...params.releases].sort(
    (a, b) =>
      getCanonicalSourcePriority(a.verifiedSource) -
      getCanonicalSourcePriority(b.verifiedSource),
  );
  let relIdx = 0;
  for (const rel of orderedReleases) {
    if (rel.canonicalReleaseId != null) {
      if (seenCanonicalIds.has(rel.canonicalReleaseId)) continue;
      seenCanonicalIds.add(rel.canonicalReleaseId);
    }
    const crcUpper = (rel.romCrc || '').trim().toUpperCase();
    if (crcUpper && seenCrcs.has(crcUpper)) continue;
    const relRegion = rel.region ?? params.region ?? 'USA';
    const relVariants = isStorefrontExistenceSource(rel.verifiedSource)
      ? null
      : (rel.variants ?? null);
    if (
      isCoarseReleaseSubsumedByExisting(acceptedRels, {
        region: relRegion,
        variants: relVariants,
        source: rel.verifiedSource ?? null,
      }) ||
      acceptedRels.some(
        (ar) =>
          isIdenticalPhysicalMediaSignature(
            ar,
            {
              region: relRegion,
              variants: relVariants,
              rom_crc: rel.romCrc ?? null,
              rom_name: rel.romName ?? null,
              serial_code: rel.serialCode ?? null,
            },
            canonicalTitle,
          ) ||
          isRedundantNullCrcReleaseForExisting(
            ar,
            {
              region: relRegion,
              variants: relVariants,
              rom_crc: rel.romCrc ?? null,
              serial_code: rel.serialCode ?? null,
            },
            canonicalTitle,
          ),
      )
    ) {
      continue;
    }
    relIdx++;
    if (crcUpper) seenCrcs.add(crcUpper);
    acceptedRels.push({
      region: relRegion,
      variants: relVariants,
      rom_name: rel.romName ?? null,
      rom_crc: rel.romCrc ?? null,
      serial_code: rel.serialCode ?? null,
      verified_source: rel.verifiedSource ?? null,
    });
    const relId = `${stableId}-${relIdx}`;
    const relImageUrl =
      rel.imageUrl ??
      (params.igdbMeta
        ? resolveIgdbLocalizedCoverUrl(
            params.igdbMeta.game_localizations,
            relRegion,
            params.igdbMeta.image_url,
          )
        : null);
    insertedReleases.push({
      id: relId,
      region: relRegion,
      variants: relVariants,
      romName: rel.romName ?? null,
      canonicalReleaseId: rel.canonicalReleaseId ?? null,
      verifiedSource: rel.verifiedSource ?? null,
    });
    relStatements.push(
      env.DB.prepare(
        `INSERT INTO game_releases (
           id, game_id, region, variants, rom_name, rom_crc, release_date, canonical_release_id, barcode,
           verified_source, serial_code, canonical_title, publisher, notes, image_url
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      ).bind(
        relId,
        stableId,
        relRegion,
        relVariants,
        rel.romName ?? null,
        rel.romCrc ?? null,
        rel.releaseDate ?? null,
        rel.canonicalReleaseId ?? null,
        rel.barcode ?? null,
        rel.verifiedSource ?? null,
        rel.serialCode ?? null,
        rel.canonicalTitle ?? null,
        rel.publisher ?? null,
        rel.notes ?? null,
        relImageUrl,
      ),
    );
  }
  if (relStatements.length > 0) {
    await env.DB.batch(relStatements);
  }
  return { stableId, gameSlug, insertedReleases };
}

export interface WatchedSeriesAlertItem {
  userId: number;
  itemType: 'game' | 'toy';
  itemId: string;
  title: string;
  series: string;
  platformName?: string | null;
}

/**
 * Dispatches Web Push notifications when autonomous ingestion adds new games or toys
 * matching users' active watched series rules (`notify_watched_series !== false`).
 * Coalesces when > 3 items match for a subscriber in one run.
 */
export async function dispatchWatchedSeriesNotifications(
  env: Env,
  matchedItems: WatchedSeriesAlertItem[],
): Promise<{ dispatchedCount: number; purgedCount: number }> {
  if (!matchedItems || matchedItems.length === 0) {
    return { dispatchedCount: 0, purgedCount: 0 };
  }

  let dispatchedCount = 0;
  let purgedCount = 0;
  const byUser = new Map<number, WatchedSeriesAlertItem[]>();
  for (const item of matchedItems) {
    let list = byUser.get(item.userId);
    if (!list) {
      list = [];
      byUser.set(item.userId, list);
    }
    list.push(item);
  }

  try {
    const subRows = await env.DB.prepare(
      `SELECT COALESCE(user_id, 1) as user_id, endpoint, p256dh, auth, preferences_json FROM push_subscriptions`,
    ).all<{
      user_id: number;
      endpoint: string;
      p256dh: string;
      auth: string;
      preferences_json: string | null;
    }>();

    const subscriptions = subRows.results || [];
    if (subscriptions.length === 0) {
      return { dispatchedCount: 0, purgedCount: 0 };
    }

    for (const sub of subscriptions) {
      const subUserId = sub.user_id || 1;
      const userItems = byUser.get(subUserId);
      if (!userItems || userItems.length === 0) continue;

      let prefs: Partial<DealNotificationPreferences> = {};
      try {
        if (sub.preferences_json) {
          prefs = JSON.parse(sub.preferences_json);
        }
      } catch {
        // Use defaults on malformed preferences JSON
      }
      if (prefs.enabled === false || prefs.notify_watched_series === false) {
        continue;
      }

      const payloadsToSend: WebPushNotificationPayload[] = [];
      if (userItems.length > 1) {
        const lines = userItems.map(
          (item) =>
            `• ${item.title}${item.platformName ? ` (${item.platformName})` : ''}${item.series ? ` — ${item.series}` : ''}`,
        );
        const chunks = buildMultiLineNotificationBodies(lines);
        const top = userItems[0];
        const targetUrl =
          top.itemType === 'toy' ? '/collection/toys' : '/collection/games';
        chunks.forEach((body, idx) => {
          const suffix =
            chunks.length > 1 ? ` (${idx + 1}/${chunks.length})` : '';
          payloadsToSend.push({
            title: `✨ ${userItems.length} New Watched Series Additions${suffix}`,
            body,
            icon: '/icons/icon-192.png',
            badge: '/icons/badge-96.png',
            data: {
              url: targetUrl,
            },
          });
        });
      } else {
        const item = userItems[0];
        payloadsToSend.push({
          title: `✨ New in ${item.series || 'Watched Series'}: ${item.title}`,
          body: `Added to your Seeking list${item.platformName ? ` (${item.platformName})` : ''}.`,
          icon: '/icons/icon-192.png',
          badge: '/icons/badge-96.png',
          data: {
            url:
              item.itemType === 'toy'
                ? `/collection/toy/${item.itemId}`
                : `/game/${item.itemId}`,
          },
        });
      }

      const sendRes = await sendWebPushPayloadsToSubscriber(
        env,
        sub.endpoint,
        sub.p256dh,
        sub.auth,
        payloadsToSend,
      );
      dispatchedCount += sendRes.dispatchedCount;
      if (sendRes.purged) purgedCount++;
    }
  } catch (err) {
    console.warn('[WorkerPush] Failed to dispatch watched series alerts:', err);
  }

  return { dispatchedCount, purgedCount };
}

/**
 * Evaluates active `user_tracking_rules` (series and platform rules) for newly added games
 * and automatically marks matching home-region releases as Seeking (2) or PrioritySeeking (4)
 * for each user without overwriting already-owned/ordered entries (`ownership_status = 0` guard).
 */
export async function evaluateTrackingRulesForNewGames(
  env: Env,
  newGames: TrackingRuleGameInput[],
  options?: { notifySubscribers?: boolean },
): Promise<number> {
  if (!newGames || newGames.length === 0) return 0;
  try {
    let rules: Array<{
      user_id: number;
      rule_type: 'series' | 'platform';
      match_value: string;
      target_status: number;
      region_scope: string;
      home_region: string;
      auto_seek_release_scope?: string | null;
    }> = [];
    try {
      const { results: ruleRows } = await env.DB.prepare(
        `SELECT r.user_id, r.rule_type, r.match_value, r.target_status, r.region_scope,
                COALESCE(u.home_region, 'USA') as home_region,
                COALESCE(u.auto_seek_release_scope, 'one_per_game') as auto_seek_release_scope
         FROM users u
         CROSS JOIN user_tracking_rules r
         WHERE u.id > 0 AND r.user_id = u.id AND r.is_ignored = 0 AND r.rule_type IN ('series', 'platform')`,
      ).all<{
        user_id: number;
        rule_type: 'series' | 'platform';
        match_value: string;
        target_status: number;
        region_scope: string;
        home_region: string;
        auto_seek_release_scope: string;
      }>();
      rules = ruleRows || [];
    } catch {
      const { results: ruleRows } = await env.DB.prepare(
        `SELECT r.user_id, r.rule_type, r.match_value, r.target_status, r.region_scope,
                COALESCE(u.home_region, 'USA') as home_region
         FROM users u
         CROSS JOIN user_tracking_rules r
         WHERE u.id > 0 AND r.user_id = u.id AND r.is_ignored = 0 AND r.rule_type IN ('series', 'platform')`,
      ).all<{
        user_id: number;
        rule_type: 'series' | 'platform';
        match_value: string;
        target_status: number;
        region_scope: string;
        home_region: string;
      }>();
      rules = ruleRows || [];
    }

    if (rules.length === 0) return 0;

    const fallbackPlatformById = newGames.some((g) => !g.platformName)
      ? (await loadPlatformLookupMaps(env)).byId
      : null;

    const pendingPairs = newGames.flatMap((game) => {
      const fallbackPlatName =
        game.platformName ??
        fallbackPlatformById?.get(game.platformId)?.displayName ??
        null;
      return selectTrackingRuleTargetsForGame(game, rules, fallbackPlatName);
    });

    const pairsByUser = new Map<number, typeof pendingPairs>();
    for (const p of pendingPairs) {
      let list = pairsByUser.get(p.userId);
      if (!list) {
        list = [];
        pairsByUser.set(p.userId, list);
      }
      list.push(p);
    }

    const pairsToWrite: typeof pendingPairs = [];
    const watchedAlerts: WatchedSeriesAlertItem[] = [];
    const seenAlertGameKeys = new Set<string>();
    for (const [uid, pairs] of pairsByUser.entries()) {
      const releaseIdsToCheck = new Set<string>();
      for (const p of pairs) {
        releaseIdsToCheck.add(p.releaseId);
        if (p.releaseScope === 'one_per_game') {
          for (const rid of p.allGameReleaseIds) {
            releaseIdsToCheck.add(rid);
          }
        }
      }
      const uniqueReleaseIds = Array.from(releaseIdsToCheck);
      const existingStatusByRel = new Map<string, number>();
      for (let i = 0; i < uniqueReleaseIds.length; i += 80) {
        const chunkIds = uniqueReleaseIds.slice(i, i + 80);
        const ph = chunkIds.map(() => '?').join(',');
        const existingRows = await env.DB.prepare(
          `SELECT release_id, ownership_status FROM user_game_releases WHERE user_id = ? AND release_id IN (${ph})`,
        )
          .bind(uid, ...chunkIds)
          .all<{ release_id: string; ownership_status: number }>();
        for (const row of existingRows.results || []) {
          existingStatusByRel.set(row.release_id, row.ownership_status);
        }
      }
      // Guard against auto-seeking / alerting when the user already owns or tracks the same
      // IGDB game or normalized title on the same platform or hardware-revision sibling (23<->25, 14<->18).
      const userTrackedGames: Array<{
        stable_id: number;
        platform_id: number;
        title: string;
        igdb_id: number | null;
      }> = [];
      try {
        const trackedRows = await env.DB.prepare(
          `SELECT DISTINCT g.stable_id, g.platform_id, g.title, g.igdb_id
           FROM user_game_releases ugr
           JOIN game_releases gr ON gr.id = ugr.release_id
           JOIN games g ON g.stable_id = gr.game_id
           WHERE ugr.user_id = ? AND ugr.ownership_status > 0`,
        )
          .bind(uid)
          .all<{
            stable_id: number;
            platform_id: number;
            title: string;
            igdb_id: number | null;
          }>();
        for (const row of trackedRows.results || []) {
          userTrackedGames.push(row);
        }
      } catch {
        // Minimal test mocks without full games/game_releases columns
      }
      const queuedOnePerGame = new Set<number>();
      for (const p of pairs) {
        const siblingPid = getHardwareRevisionSiblingPlatformId(p.platformId);
        const normItemTitle = normalizeTitleForMatching(p.itemTitle);
        const alreadyOwnedOrTrackedEquivalent = userTrackedGames.some(
          (owned) => {
            if (owned.stable_id === p.gameStableId) return false;
            const sameOrSiblingPlatform =
              owned.platform_id === p.platformId ||
              (siblingPid !== null && owned.platform_id === siblingPid);
            if (
              p.igdbId &&
              p.igdbId > 0 &&
              owned.igdb_id === p.igdbId &&
              sameOrSiblingPlatform
            ) {
              return true;
            }
            if (
              sameOrSiblingPlatform &&
              normItemTitle &&
              normalizeTitleForMatching(owned.title) === normItemTitle
            ) {
              return true;
            }
            return false;
          },
        );
        if (alreadyOwnedOrTrackedEquivalent) continue;

        if (p.releaseScope === 'one_per_game') {
          if (queuedOnePerGame.has(p.gameStableId)) continue;
          const hasAnyActive = p.allGameReleaseIds.some(
            (rid) => (existingStatusByRel.get(rid) ?? 0) > 0,
          );
          if (hasAnyActive) continue;
          queuedOnePerGame.add(p.gameStableId);
        } else {
          const existingStatus = existingStatusByRel.get(p.releaseId);
          if (existingStatus !== undefined && existingStatus !== 0) {
            continue;
          }
        }
        pairsToWrite.push(p);
        if (options?.notifySubscribers && p.matchedSeriesName) {
          const alertKey = p.alertKeySuffix
            ? `${uid}::${p.itemSlug}::${p.alertKeySuffix}`
            : `${uid}::${p.itemSlug}`;
          if (!seenAlertGameKeys.has(alertKey)) {
            seenAlertGameKeys.add(alertKey);
            watchedAlerts.push({
              userId: uid,
              itemType: 'game',
              itemId: p.itemSlug,
              title: p.alertTitle,
              series: p.matchedSeriesName,
              platformName: p.platformName,
            });
          }
        }
      }
    }

    const statements = pairsToWrite.map((p) =>
      env.DB.prepare(
        `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media)
         VALUES (?, ?, ?, 0)
         ON CONFLICT(user_id, release_id) DO UPDATE SET
           ownership_status = excluded.ownership_status
         WHERE user_game_releases.ownership_status = 0`,
      ).bind(p.userId, p.releaseId, p.targetStatus),
    );

    if (statements.length > 0) {
      for (let i = 0; i < statements.length; i += 100) {
        await env.DB.batch(statements.slice(i, i + 100));
      }
    }
    if (options?.notifySubscribers && watchedAlerts.length > 0) {
      await dispatchWatchedSeriesNotifications(env, watchedAlerts);
    }
    return statements.length;
  } catch {
    return 0;
  }
}

/**
 * Evaluates active `user_tracking_rules` (toy_line and toy_series rules) for newly added toys
 * and automatically marks matching toys as Seeking (2) or PrioritySeeking (4).
 */
export async function evaluateTrackingRulesForNewToys(
  env: Env,
  newToys: Array<{
    id: string;
    line: string;
    series: string;
    region: string | null;
    name?: string;
  }>,
  options?: { notifySubscribers?: boolean },
): Promise<number> {
  if (!newToys || newToys.length === 0) return 0;
  try {
    const { results: ruleRows } = await env.DB.prepare(
      `SELECT r.user_id, r.rule_type, r.match_value, r.target_status, r.region_scope,
              COALESCE(u.home_region, 'USA') as home_region
       FROM users u
       CROSS JOIN user_tracking_rules r
       WHERE u.id > 0 AND r.user_id = u.id AND r.is_ignored = 0 AND r.rule_type IN ('toy_line', 'toy_series')`,
    ).all<{
      user_id: number;
      rule_type: 'toy_line' | 'toy_series';
      match_value: string;
      target_status: number;
      region_scope: string;
      home_region: string;
    }>();

    const rules = ruleRows || [];
    if (rules.length === 0) return 0;

    const pendingPairs: Array<{
      userId: number;
      toyId: string;
      targetStatus: number;
      matchedSeriesName: string | null;
      itemName: string;
    }> = [];
    for (const toy of newToys) {
      const lineLower = (toy.line || '').trim().toLowerCase();
      const seriesLower = (toy.series || '').trim().toLowerCase();

      const matchedByUser = new Map<
        number,
        {
          targetStatus: number;
          regionScope: string;
          homeRegion: string;
          matchedSeriesName: string | null;
        }
      >();

      for (const rule of rules) {
        const valLower = rule.match_value.trim().toLowerCase();
        const matchedLine =
          rule.rule_type === 'toy_line' &&
          Boolean(lineLower) &&
          valLower === lineLower;
        const matchedSeries =
          rule.rule_type === 'toy_series' &&
          Boolean(seriesLower) &&
          valLower === seriesLower;

        if (matchedLine || matchedSeries) {
          const prev = matchedByUser.get(rule.user_id);
          const seriesName = matchedSeries
            ? rule.match_value.trim()
            : (prev?.matchedSeriesName ?? null);
          if (!prev || rule.target_status > prev.targetStatus) {
            matchedByUser.set(rule.user_id, {
              targetStatus: rule.target_status || 2,
              regionScope: rule.region_scope || 'home',
              homeRegion: rule.home_region || 'USA',
              matchedSeriesName: seriesName,
            });
          } else if (matchedSeries && !prev.matchedSeriesName) {
            prev.matchedSeriesName = rule.match_value.trim();
          }
        }
      }

      for (const [userId, match] of matchedByUser.entries()) {
        if (
          match.regionScope !== 'any' &&
          !isRegionMatchingHome(toy.region, match.homeRegion)
        ) {
          continue;
        }
        pendingPairs.push({
          userId,
          toyId: toy.id,
          targetStatus: match.targetStatus,
          matchedSeriesName: match.matchedSeriesName,
          itemName: toy.name || toy.id,
        });
      }
    }

    const watchedAlerts: WatchedSeriesAlertItem[] = [];
    if (options?.notifySubscribers) {
      const seriesPairsByUser = new Map<number, typeof pendingPairs>();
      for (const p of pendingPairs) {
        if (!p.matchedSeriesName) continue;
        let list = seriesPairsByUser.get(p.userId);
        if (!list) {
          list = [];
          seriesPairsByUser.set(p.userId, list);
        }
        list.push(p);
      }
      for (const [uid, pairs] of seriesPairsByUser.entries()) {
        const existingStatusByToy = new Map<string, number>();
        for (let i = 0; i < pairs.length; i += 80) {
          const chunk = pairs.slice(i, i + 80);
          const ph = chunk.map(() => '?').join(',');
          const existingRows = await env.DB.prepare(
            `SELECT toy_id, ownership_status FROM user_toys WHERE user_id = ? AND toy_id IN (${ph})`,
          )
            .bind(uid, ...chunk.map((c) => c.toyId))
            .all<{ toy_id: string; ownership_status: number }>();
          for (const row of existingRows.results || []) {
            existingStatusByToy.set(row.toy_id, row.ownership_status);
          }
        }
        for (const p of pairs) {
          const existingStatus = existingStatusByToy.get(p.toyId);
          if (existingStatus === undefined || existingStatus === 0) {
            watchedAlerts.push({
              userId: uid,
              itemType: 'toy',
              itemId: p.toyId,
              title: p.itemName,
              series: p.matchedSeriesName!,
            });
          }
        }
      }
    }

    const statements = pendingPairs.map((p) =>
      env.DB.prepare(
        `INSERT INTO user_toys (user_id, toy_id, ownership_status, updated_at)
         VALUES (?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(user_id, toy_id) DO UPDATE SET
           ownership_status = excluded.ownership_status,
           updated_at = CURRENT_TIMESTAMP
         WHERE user_toys.ownership_status = 0`,
      ).bind(p.userId, p.toyId, p.targetStatus),
    );

    if (statements.length > 0) {
      for (let i = 0; i < statements.length; i += 100) {
        await env.DB.batch(statements.slice(i, i + 100));
      }
    }
    if (options?.notifySubscribers && watchedAlerts.length > 0) {
      await dispatchWatchedSeriesNotifications(env, watchedAlerts);
    }
    return statements.length;
  } catch {
    return 0;
  }
}

async function resolveUniqueOidcUsername(
  env: Env,
  desiredUsername: string,
  excludeUserId?: number,
): Promise<string> {
  const base = desiredUsername.trim() || 'collector';
  const existingOwner = (await env.DB.prepare(
    'SELECT id FROM users WHERE username = ? COLLATE NOCASE',
  )
    .bind(base)
    .first()) as { id: number } | null;

  if (
    !existingOwner ||
    (excludeUserId !== undefined && existingOwner.id === excludeUserId)
  ) {
    return base;
  }

  for (let attempt = 0; attempt < 6; attempt++) {
    // Safe regex boundary: strips non-alphanumerics from random base64url token to form safe username suffixes.
    const suffix =
      generateRandomBase64Url(4)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 6) || Math.random().toString(36).slice(2, 8);
    const candidate = `${base}_${suffix}`;
    const conflict = (await env.DB.prepare(
      'SELECT id FROM users WHERE username = ? COLLATE NOCASE',
    )
      .bind(candidate)
      .first()) as { id: number } | null;
    if (!conflict) {
      return candidate;
    }
  }
  return `${base}_${Date.now().toString(36)}`;
}

/**
 * Synchronizes or resolves a verified OIDC user against the D1 `users` table.
 * - Binds returning users by immutable `oidc_sub` first.
 * - Links pre-seeded row `id = 1` (`oidc_sub IS NULL`) ONLY when `claims.email_verified === true`
 *   and `claims.email` matches `env.ADMIN_EMAIL`. Never links by mutable `username`!
 * - Disambiguates colliding `preferred_username` values with a short random suffix.
 * - Performs diff-only updates so unchanged repeat logins incur 0 D1 writes.
 */
export class OidcStorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OidcStorageUnavailableError';
  }
}

export async function syncOrResolveOidcUser(
  env: Env,
  claims: OidcIdTokenClaims,
  requestUrl?: string,
): Promise<DbUserRow> {
  const sub = String(claims.sub || '').trim();
  if (!sub) {
    throw new Error('Missing OIDC subject claim.');
  }
  const rawEmail = (claims.email || '').toLowerCase().trim();
  const rawUsername = (
    claims.preferred_username ||
    (rawEmail ? rawEmail.split('@')[0] : '') ||
    `user_${sub}`
  ).trim();
  const claimDisplayName =
    typeof claims.name === 'string' && claims.name.trim().length > 0
      ? claims.name.trim()
      : null;

  const selectCols =
    'SELECT id, username, oidc_sub, is_public, home_region, display_name, bio FROM users';
  let fetchedExisting: DbUserRow | undefined;

  try {
    let existing = (await env.DB.prepare(
      `${selectCols} WHERE oidc_sub = ? AND oidc_sub IS NOT NULL`,
    )
      .bind(sub)
      .first()) as DbUserRow | null;

    if (
      !existing &&
      claims.email_verified === true &&
      rawEmail &&
      env.ADMIN_EMAIL &&
      rawEmail === env.ADMIN_EMAIL.trim().toLowerCase()
    ) {
      existing = (await env.DB.prepare(
        `${selectCols} WHERE id = 1 AND oidc_sub IS NULL`,
      ).first()) as DbUserRow | null;
    }

    if (existing) {
      fetchedExisting = existing;
      let nextUsername = existing.username;
      if (
        rawUsername &&
        rawUsername.toLowerCase() !== existing.username.toLowerCase()
      ) {
        const alreadyDisambiguated = existing.username
          .toLowerCase()
          .startsWith(`${rawUsername.toLowerCase()}_`);
        const ownerOfRaw = (await env.DB.prepare(
          'SELECT id FROM users WHERE username = ? COLLATE NOCASE',
        )
          .bind(rawUsername)
          .first()) as { id: number } | null;

        if (!ownerOfRaw || ownerOfRaw.id === existing.id) {
          nextUsername = rawUsername;
        } else if (!alreadyDisambiguated) {
          nextUsername = await resolveUniqueOidcUsername(
            env,
            rawUsername,
            existing.id,
          );
        }
      }

      const nextDisplayName = existing.display_name || claimDisplayName;
      const usernameChanged = existing.username !== nextUsername;
      const oidcSubMissing = !existing.oidc_sub;
      const needsUpdate =
        oidcSubMissing ||
        usernameChanged ||
        (!existing.display_name && Boolean(claimDisplayName));

      if (needsUpdate) {
        const prevUsername = existing.username;
        await env.DB.prepare(
          `UPDATE users
           SET oidc_sub = COALESCE(oidc_sub, ?),
               username = ?,
               display_name = COALESCE(display_name, ?),
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        )
          .bind(sub, nextUsername, claimDisplayName, existing.id)
          .run();
        if (usernameChanged) {
          await invalidateEdgeApiCache(requestUrl, {
            userId: existing.id,
            username: nextUsername,
            previousUsername: prevUsername,
          });
        }
        await markDbDirty(env);
        existing = {
          ...existing,
          oidc_sub: existing.oidc_sub || sub,
          username: nextUsername,
          display_name: nextDisplayName,
        };
      }
      return existing;
    }

    const uniqueUsername = await resolveUniqueOidcUsername(
      env,
      rawUsername || `user_${sub}`,
    );
    await env.DB.prepare(
      `INSERT INTO users (username, oidc_sub, is_public, home_region, display_name)
       VALUES (?, ?, 0, 'USA', ?)`,
    )
      .bind(uniqueUsername, sub, claimDisplayName)
      .run();
    await markDbDirty(env);

    const created = (await env.DB.prepare(
      `${selectCols} WHERE oidc_sub = ? AND oidc_sub IS NOT NULL`,
    )
      .bind(sub)
      .first()) as DbUserRow | null;
    if (!created) {
      throw new Error('Failed to provision OIDC user in D1.');
    }
    return created;
  } catch (err) {
    console.warn(
      '[OIDC] D1 user resolution/provisioning failed; falling back to R2/claims:',
      err,
    );
    if (fetchedExisting) {
      return fetchedExisting;
    }
    const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
    const r2Users = snapshot?.tables?.['users'] || [];
    const bySubRow = r2Users.find(
      (u) =>
        u['oidc_sub'] !== null &&
        u['oidc_sub'] !== undefined &&
        String(u['oidc_sub']) === sub,
    );
    if (bySubRow) {
      return snapshotRowToDbUserRow(bySubRow);
    }
    if (
      claims.email_verified === true &&
      rawEmail &&
      env.ADMIN_EMAIL &&
      rawEmail === env.ADMIN_EMAIL.trim().toLowerCase()
    ) {
      const legacyAdminRow = r2Users.find(
        (u) => Number(u['id']) === 1 && !u['oidc_sub'],
      );
      if (legacyAdminRow) {
        return snapshotRowToDbUserRow(legacyAdminRow);
      }
    }
    // Safe regex boundary: checks whether OIDC `sub` claim is a legacy numeric database user ID.
    if (!/^\d+$/.test(sub)) {
      throw new OidcStorageUnavailableError(
        'OIDC storage backend unavailable for non-numeric subject',
      );
    }
    const parsedId = Number(sub);
    if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
      throw new OidcStorageUnavailableError(
        'OIDC storage backend unavailable for invalid numeric subject',
      );
    }
    return {
      id: parsedId,
      username: rawUsername,
      oidc_sub: sub,
      is_public: 0,
      home_region: DEFAULT_USER_HOME_REGION,
      display_name: claimDisplayName,
      bio: null,
      auto_track_series_on_add: 1,
      auto_seek_release_scope: 'one_per_game',
      auto_seek_region_scope: 'home',
      track_individual_media: 0,
    };
  }
}

/**
 * Determines whether synthetic loopback developer admin auto-elevation is safe:
 * - Must be a loopback host (`localhost`, `127.0.0.1`, `[::1]`)
 * - Disabled whenever `OIDC_ISSUER` is configured
 * - Disabled whenever `Sec-Fetch-Site` or `Origin` indicates a cross-site / drive-by request
 */
function isSafeLoopbackDevBypass(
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
 * Resolves the authenticated SessionUser from the signed session cookie (`__Host-app_user_session`
 * or `app_user_session`), constant-time admin key header, or safe local loopback dev fallback.
 */
export async function resolveSessionUser(
  request: Request,
  env: Env,
  _ctx?: ExecutionContext,
): Promise<SessionUser | null> {
  const url = new URL(request.url);
  const cookieHeader = request.headers.get('Cookie');
  const cookies = parseCookies(cookieHeader);
  const token = readSessionCookie(cookies);
  const secret = getSessionSecret(env, url);

  if (token && secret) {
    const user = await verifySession(token, secret);
    if (user) {
      return user;
    }
  }

  const adminKey = request.headers.get('x-admin-key');
  if (
    (env.ADMIN_KEY &&
      adminKey &&
      timingSafeEqualStrings(adminKey, env.ADMIN_KEY)) ||
    isSafeLoopbackDevBypass(request, url, env)
  ) {
    return {
      id: 1,
      username: 'admin',
      role: 'admin',
      homeRegion: 'USA',
    };
  }

  return null;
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

/**
 * Dumps all tables from D1 and writes a compact SHA-256 deduplicated snapshot to Cloudflare R2
 * via `@wesdizzle/app-kit/worker`.
 */
export async function performScheduledBackup(
  env: Env,
  isDaily: boolean = false,
  skipIfUnchanged: boolean = true,
): Promise<{
  key: string;
  rowCount: number;
  skipped?: boolean;
  prunedCount?: number;
}> {
  let hasManyGames: boolean;
  try {
    const countRow = (await env.DB.prepare(
      GAMES_HAS_MANY_ROWS_QUERY,
    ).first()) as { cnt?: number } | null;
    hasManyGames = Number(countRow?.cnt ?? 0) > 500;
  } catch {
    hasManyGames = false;
  }
  const tablesToDump = hasManyGames
    ? BACKUP_TABLES.filter((t) => t !== 'games' && t !== 'game_releases')
    : BACKUP_TABLES;
  const res = await kitPerformScheduledBackup(env, tablesToDump, {
    isDaily,
    skipIfUnchanged,
  });
  if (
    env.BACKUP_BUCKET &&
    (!res.skipped || !(await env.BACKUP_BUCKET.head(R2_GAMES_ACTIVE_LITE_KEY)))
  ) {
    try {
      await writeLiteBackupSnapshots(env);
    } catch (err) {
      console.warn('[WorkerBackup] Failed to write lite snapshots:', err);
    }
  }
  return res;
}

/**
 * Flags the database as dirty in `sync_state` (diff-guarded so already-dirty state incurs 0 writes)
 * and selectively clears `boutique_feed_hash` only when a game's ownership or physical status changes.
 */
export async function markDbDirty(
  env: Env,
  _table?: string,
  _id?: string | number,
  options?: { clearBoutiqueHash?: boolean },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('db_dirty', '1', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = datetime('now')
       WHERE sync_state.value != '1'`,
    ).run();
    if (options?.clearBoutiqueHash) {
      await env.DB.prepare(
        `DELETE FROM sync_state WHERE key = 'boutique_feed_hash'`,
      ).run();
    }
  } catch (err) {
    console.warn('[WorkerBackup] Failed to mark db dirty:', err);
  }
}

/**
 * Flags `canonical_releases` as dirty in `sync_state` (diff-guarded so already-dirty state incurs 0 writes)
 * so the next daily backup window snapshots `canonical_releases` to R2 (`snapshots/canonical_releases.json`).
 */
export async function markCanonicalReleasesDirty(env: Env): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('canonical_releases_dirty', '1', strftime('%Y-%m-%d %H:%M:%f', 'now'))
       ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
       WHERE sync_state.value != '1'
          OR EXISTS (
            SELECT 1 FROM sync_state s WHERE s.key = ?
          )`,
    )
      .bind(BACKUP_CANONICAL_CHUNKS_STATE_KEY)
      .run();
  } catch (err) {
    console.warn(
      '[WorkerBackup] Failed to mark canonical_releases dirty:',
      err,
    );
  }
}

/**
 * Flags `catalog_chunks_dirty` in `sync_state` (diff-guarded) so the next
 * `resolveCatalogManifest` call recomputes D1 primary-key `chunkBounds` and
 * bumps the manifest version token for Edge Cache and client IndexedDB invalidation.
 */
export async function markCatalogChunksDirty(env: Env): Promise<void> {
  cachedCatalogManifest = null;
  try {
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES (?, '1', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = datetime('now')
       WHERE sync_state.value != '1'`,
    )
      .bind(CATALOG_CHUNKS_DIRTY_KEY)
      .run();
  } catch (err) {
    console.warn('[WorkerBackup] Failed to mark catalog chunks dirty:', err);
  }
}

export interface BackupCatalogManifest {
  version: string;
  timestamp: string;
  date: string;
  tables: {
    games: { rowCount: number; chunks: string[] };
    game_releases: { rowCount: number; chunks: string[] };
  };
}

export interface BackupCanonicalManifest {
  version: string;
  timestamp: string;
  date: string;
  rowCount: number;
  maxId: number;
  chunkCount: number;
  sha256: string;
  chunks: string[];
}

interface CatalogBackupChunksState {
  version: string;
  startedAt: string;
  phase: 'games' | 'game_releases';
  cursor: number | string;
  chunkIndex: number;
  targetMaxGameStableId: number;
  targetMaxReleaseId: string;
  gameChunks: string[];
  releaseChunks: string[];
  gameRowCount: number;
  releaseRowCount: number;
}

interface CanonicalBackupChunksState {
  version: string;
  startedAt: string;
  dirtyToken?: string;
  cursor: number;
  chunkIndex: number;
  targetMaxId: number;
  chunks: string[];
  rowsWritten: number;
}

export function getBackupChunkR2Key(
  table: 'games' | 'game_releases' | 'canonical_releases',
  chunkIndex: number,
): string {
  return `${R2_BACKUP_CHUNK_PREFIX}${table}-${String(chunkIndex).padStart(3, '0')}.json`;
}

async function readBucketCustomMetadata(
  bucket: R2Bucket,
  key: string,
): Promise<Record<string, string> | null> {
  try {
    if (typeof bucket.head === 'function') {
      const headObj = await bucket.head(key);
      return headObj?.customMetadata ?? null;
    }
    if (typeof bucket.get === 'function') {
      const getObj = await bucket.get(key);
      return getObj?.customMetadata ?? null;
    }
  } catch {
    // Ignore R2 metadata lookup error
  }
  return null;
}

async function readSyncStateJson<T>(
  db: D1Database,
  key: string,
): Promise<T | null> {
  try {
    const row = await db
      .prepare('SELECT value FROM sync_state WHERE key = ?')
      .bind(key)
      .first<{ value: string }>();
    if (!row?.value) return null;
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

async function writeSyncStateValue(
  db: D1Database,
  key: string,
  value: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
    .bind(key, value)
    .run();
}

async function deleteSyncStateKey(db: D1Database, key: string): Promise<void> {
  await db.prepare('DELETE FROM sync_state WHERE key = ?').bind(key).run();
}

async function pruneTrailingBackupChunks(
  bucket: R2Bucket,
  table: 'games' | 'game_releases' | 'canonical_releases',
  activeChunkCount: number,
): Promise<void> {
  if (
    typeof bucket.list !== 'function' ||
    typeof bucket.delete !== 'function'
  ) {
    return;
  }
  const prefix = `${R2_BACKUP_CHUNK_PREFIX}${table}-`;
  const listed = await bucket.list({ prefix }).catch(() => null);
  if (!listed?.objects) return;
  for (const obj of listed.objects) {
    if (obj.key.startsWith(prefix) && obj.key.endsWith('.json')) {
      const idxStr = obj.key.slice(prefix.length, -'.json'.length);
      // Safe regex boundary: matches integer backup chunk index in R2 filename suffix.
      if (/^\d+$/.test(idxStr) && Number(idxStr) >= activeChunkCount) {
        await bucket.delete(obj.key).catch(() => {});
      }
    }
  }
}

/**
 * Tier 2 diff-gated, cursor-resumed R2 backup for `games` and `game_releases`.
 * Writes primary-key slices (`snapshots/chunks/games-NNN.json`,
 * `snapshots/chunks/game_releases-NNN.json`) across consecutive cron ticks
 * and publishes `snapshots/chunks/catalog-manifest.json` on completion.
 */
export async function performChunkedCatalogBackup(
  env: Env,
  options: {
    gamesPageSize?: number;
    releasesPageSize?: number;
    maxChunksPerRun?: number;
    forceRestart?: boolean;
  } = {},
): Promise<{
  key: string;
  skipped: boolean;
  completed: boolean;
  inProgress: boolean;
  chunksWritten: number;
  gamesRowCount: number;
  releasesRowCount: number;
}> {
  if (!env.BACKUP_BUCKET) {
    return {
      key: 'none',
      skipped: true,
      completed: false,
      inProgress: false,
      chunksWritten: 0,
      gamesRowCount: 0,
      releasesRowCount: 0,
    };
  }

  const gamesPageSize = Math.max(
    1,
    options.gamesPageSize ?? BACKUP_GAMES_CHUNK_SIZE,
  );
  const releasesPageSize = Math.max(
    1,
    options.releasesPageSize ?? BACKUP_RELEASES_CHUNK_SIZE,
  );
  const chunkLimit =
    options.maxChunksPerRun === undefined
      ? 2
      : Number.isFinite(options.maxChunksPerRun)
        ? Math.max(1, Math.floor(options.maxChunksPerRun))
        : Number.POSITIVE_INFINITY;

  let state: CatalogBackupChunksState | null = null;
  if (!options.forceRestart) {
    const saved = await readSyncStateJson<CatalogBackupChunksState>(
      env.DB,
      BACKUP_CATALOG_CHUNKS_STATE_KEY,
    );
    if (
      saved &&
      (saved.phase === 'games' || saved.phase === 'game_releases') &&
      Array.isArray(saved.gameChunks) &&
      Array.isArray(saved.releaseChunks)
    ) {
      state = saved;
    }
  }

  if (!state) {
    const [dirtyRow, manifestMeta, gameStats, relStats] = await Promise.all([
      env.DB.prepare("SELECT value FROM sync_state WHERE key = 'db_dirty'")
        .first<{ value: string }>()
        .catch(() => null),
      readBucketCustomMetadata(
        env.BACKUP_BUCKET,
        R2_BACKUP_CATALOG_MANIFEST_KEY,
      ),
      env.DB.prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(stable_id), 0) AS max_id FROM games',
      )
        .first<{ cnt: number; max_id: number }>()
        .catch(() => ({ cnt: 0, max_id: 0 })),
      env.DB.prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(MAX(id), '') AS max_id FROM game_releases",
      )
        .first<{ cnt: number; max_id: string }>()
        .catch(() => ({ cnt: 0, max_id: '' })),
    ]);

    const isDirty = dirtyRow?.value === '1';
    const totalGames = Number(gameStats?.cnt ?? 0);
    const totalReleases = Number(relStats?.cnt ?? 0);
    if (
      !options.forceRestart &&
      !isDirty &&
      manifestMeta &&
      manifestMeta['gamesRowCount'] === String(totalGames) &&
      manifestMeta['releasesRowCount'] === String(totalReleases)
    ) {
      return {
        key: 'none',
        skipped: true,
        completed: true,
        inProgress: false,
        chunksWritten: 0,
        gamesRowCount: totalGames,
        releasesRowCount: totalReleases,
      };
    }

    const startedAt = new Date().toISOString();
    state = {
      version: `${startedAt.slice(0, 10)}:${totalGames}:${totalReleases}:${Date.now()}`,
      startedAt,
      phase: totalGames > 0 ? 'games' : 'game_releases',
      cursor: totalGames > 0 ? 0 : '',
      chunkIndex: 0,
      targetMaxGameStableId: Number(gameStats?.max_id ?? 0),
      targetMaxReleaseId: String(relStats?.max_id ?? ''),
      gameChunks: [],
      releaseChunks: [],
      gameRowCount: 0,
      releaseRowCount: 0,
    };
  }

  let chunksWritten = 0;
  let completed = false;

  while (chunksWritten < chunkLimit && !completed) {
    if (state.phase === 'games') {
      const { results } = await env.DB.prepare(
        'SELECT * FROM games WHERE stable_id > ? ORDER BY stable_id ASC LIMIT ?',
      )
        .bind(Number(state.cursor) || 0, gamesPageSize)
        .all<Record<string, unknown>>();
      const batch = results || [];
      if (batch.length === 0) {
        state.phase = 'game_releases';
        state.cursor = '';
        state.chunkIndex = 0;
        continue;
      }

      const chunkKey = getBackupChunkR2Key('games', state.chunkIndex);
      await env.BACKUP_BUCKET.put(
        chunkKey,
        JSON.stringify({
          table: 'games',
          chunkIndex: state.chunkIndex,
          rowCount: batch.length,
          rows: batch,
        }),
        {
          httpMetadata: { contentType: 'application/json' },
          customMetadata: {
            table: 'games',
            chunkIndex: String(state.chunkIndex),
            rowCount: String(batch.length),
            version: state.version,
          },
        },
      );
      state.gameChunks.push(chunkKey);
      state.gameRowCount += batch.length;
      chunksWritten++;

      const lastStableId = Number(batch[batch.length - 1]?.['stable_id'] ?? 0);
      if (
        batch.length < gamesPageSize ||
        lastStableId <= (Number(state.cursor) || 0) ||
        lastStableId >= state.targetMaxGameStableId
      ) {
        state.phase = 'game_releases';
        state.cursor = '';
        state.chunkIndex = 0;
      } else {
        state.cursor = lastStableId;
        state.chunkIndex++;
      }
    } else {
      const { results } = await env.DB.prepare(
        'SELECT * FROM game_releases WHERE id > ? ORDER BY id ASC LIMIT ?',
      )
        .bind(String(state.cursor ?? ''), releasesPageSize)
        .all<Record<string, unknown>>();
      const batch = results || [];
      if (batch.length === 0) {
        completed = true;
        break;
      }

      const chunkKey = getBackupChunkR2Key('game_releases', state.chunkIndex);
      await env.BACKUP_BUCKET.put(
        chunkKey,
        JSON.stringify({
          table: 'game_releases',
          chunkIndex: state.chunkIndex,
          rowCount: batch.length,
          rows: batch,
        }),
        {
          httpMetadata: { contentType: 'application/json' },
          customMetadata: {
            table: 'game_releases',
            chunkIndex: String(state.chunkIndex),
            rowCount: String(batch.length),
            version: state.version,
          },
        },
      );
      state.releaseChunks.push(chunkKey);
      state.releaseRowCount += batch.length;
      chunksWritten++;

      const lastId = String(batch[batch.length - 1]?.['id'] ?? '');
      if (
        batch.length < releasesPageSize ||
        !lastId ||
        lastId <= String(state.cursor ?? '') ||
        (state.targetMaxReleaseId !== '' && lastId >= state.targetMaxReleaseId)
      ) {
        completed = true;
        break;
      }
      state.cursor = lastId;
      state.chunkIndex++;
    }
  }

  if (!completed) {
    await writeSyncStateValue(
      env.DB,
      BACKUP_CATALOG_CHUNKS_STATE_KEY,
      JSON.stringify(state),
    ).catch(() => {});
    return {
      key: R2_BACKUP_CATALOG_MANIFEST_KEY,
      skipped: false,
      completed: false,
      inProgress: true,
      chunksWritten,
      gamesRowCount: state.gameRowCount,
      releasesRowCount: state.releaseRowCount,
    };
  }

  const timestamp = new Date().toISOString();
  const manifest: BackupCatalogManifest = {
    version: state.version,
    timestamp,
    date: timestamp.slice(0, 10),
    tables: {
      games: { rowCount: state.gameRowCount, chunks: state.gameChunks },
      game_releases: {
        rowCount: state.releaseRowCount,
        chunks: state.releaseChunks,
      },
    },
  };

  await env.BACKUP_BUCKET.put(
    R2_BACKUP_CATALOG_MANIFEST_KEY,
    JSON.stringify(manifest),
    {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: {
        version: manifest.version,
        gamesRowCount: String(state.gameRowCount),
        releasesRowCount: String(state.releaseRowCount),
        chunkCount: String(
          state.gameChunks.length + state.releaseChunks.length,
        ),
      },
    },
  );
  await deleteSyncStateKey(env.DB, BACKUP_CATALOG_CHUNKS_STATE_KEY).catch(
    () => {},
  );
  await pruneTrailingBackupChunks(
    env.BACKUP_BUCKET,
    'games',
    state.gameChunks.length,
  );
  await pruneTrailingBackupChunks(
    env.BACKUP_BUCKET,
    'game_releases',
    state.releaseChunks.length,
  );

  return {
    key: R2_BACKUP_CATALOG_MANIFEST_KEY,
    skipped: false,
    completed: true,
    inProgress: false,
    chunksWritten,
    gamesRowCount: state.gameRowCount,
    releasesRowCount: state.releaseRowCount,
  };
}

/**
 * Tier 3 diff-gated, cursor-resumed R2 backup for `canonical_releases`
 * (`snapshots/chunks/canonical_releases-NNN.json` + `snapshots/chunks/canonical-manifest.json`).
 * Reads up to `maxChunksPerRun` primary-key slices per invocation so 100k+ rows never
 * exceed Cloudflare Workers Free Tier CPU/memory limits.
 */
export async function performCanonicalReleasesBackup(
  env: Env,
  options: {
    pageSize?: number;
    maxChunksPerRun?: number;
    force?: boolean;
  } = {},
): Promise<{
  key: string;
  rowCount: number;
  maxId: number;
  skipped: boolean;
  inProgress: boolean;
  chunksWritten: number;
}> {
  const pageSize = Math.max(1, options.pageSize ?? BACKUP_CANONICAL_CHUNK_SIZE);
  const chunkLimit =
    options.maxChunksPerRun === undefined
      ? 2
      : Number.isFinite(options.maxChunksPerRun)
        ? Math.max(1, Math.floor(options.maxChunksPerRun))
        : Number.POSITIVE_INFINITY;

  if (!env.BACKUP_BUCKET) {
    return {
      key: 'none',
      rowCount: 0,
      maxId: 0,
      skipped: true,
      inProgress: false,
      chunksWritten: 0,
    };
  }

  let state: CanonicalBackupChunksState | null = null;
  if (!options.force) {
    const saved = await readSyncStateJson<CanonicalBackupChunksState>(
      env.DB,
      BACKUP_CANONICAL_CHUNKS_STATE_KEY,
    );
    if (
      saved &&
      Array.isArray(saved.chunks) &&
      typeof saved.cursor === 'number'
    ) {
      state = saved;
    }
  }

  if (!state) {
    const [dirtyRow, statsRow, manifestMeta] = await Promise.all([
      env.DB.prepare(
        "SELECT value, updated_at FROM sync_state WHERE key = 'canonical_releases_dirty'",
      )
        .first<{ value: string; updated_at?: string | null }>()
        .catch(() => null),
      env.DB.prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id FROM canonical_releases',
      )
        .first<{ cnt: number; max_id: number }>()
        .catch(() => ({ cnt: 0, max_id: 0 })),
      readBucketCustomMetadata(
        env.BACKUP_BUCKET,
        R2_BACKUP_CANONICAL_MANIFEST_KEY,
      ),
    ]);

    const isDirty = dirtyRow?.value === '1';
    const rowCount = Number(statsRow?.cnt ?? 0);
    const maxId = Number(statsRow?.max_id ?? 0);

    if (!options.force && !isDirty) {
      if (rowCount === 0) {
        return {
          key: 'none',
          rowCount: 0,
          maxId: 0,
          skipped: true,
          inProgress: false,
          chunksWritten: 0,
        };
      }
      if (
        manifestMeta &&
        manifestMeta['rowCount'] === String(rowCount) &&
        manifestMeta['maxId'] === String(maxId)
      ) {
        return {
          key: 'none',
          rowCount,
          maxId,
          skipped: true,
          inProgress: false,
          chunksWritten: 0,
        };
      }
    }

    if (rowCount === 0 && !isDirty && !options.force) {
      return {
        key: 'none',
        rowCount: 0,
        maxId: 0,
        skipped: true,
        inProgress: false,
        chunksWritten: 0,
      };
    }

    const startedAt = new Date().toISOString();
    const dirtyToken =
      dirtyRow?.updated_at || startedAt.replace('T', ' ').slice(0, 23);
    state = {
      version: `${startedAt.slice(0, 10)}:${rowCount}:${maxId}:${Date.now()}`,
      startedAt,
      dirtyToken,
      cursor: 0,
      chunkIndex: 0,
      targetMaxId: maxId,
      chunks: [],
      rowsWritten: 0,
    };
  }

  let chunksWritten = 0;
  let completed = false;

  while (chunksWritten < chunkLimit) {
    const { results } = await env.DB.prepare(
      'SELECT * FROM canonical_releases WHERE id > ? ORDER BY id ASC LIMIT ?',
    )
      .bind(state.cursor, pageSize)
      .all<Record<string, unknown>>();
    const batch = results || [];
    if (batch.length === 0) {
      completed = true;
      break;
    }

    const chunkKey = getBackupChunkR2Key(
      'canonical_releases',
      state.chunkIndex,
    );
    await env.BACKUP_BUCKET.put(
      chunkKey,
      JSON.stringify({
        table: 'canonical_releases',
        chunkIndex: state.chunkIndex,
        rowCount: batch.length,
        rows: batch,
      }),
      {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: {
          table: 'canonical_releases',
          chunkIndex: String(state.chunkIndex),
          rowCount: String(batch.length),
          version: state.version,
        },
      },
    );

    state.chunks.push(chunkKey);
    state.rowsWritten += batch.length;
    chunksWritten++;

    const lastId = Number(batch[batch.length - 1]?.['id'] ?? 0);
    if (!lastId || lastId <= state.cursor) {
      completed = true;
      break;
    }
    state.cursor = lastId;
    state.chunkIndex++;
    if (lastId >= state.targetMaxId || batch.length < pageSize) {
      completed = true;
      break;
    }
  }

  if (!completed) {
    await writeSyncStateValue(
      env.DB,
      BACKUP_CANONICAL_CHUNKS_STATE_KEY,
      JSON.stringify(state),
    ).catch(() => {});
    return {
      key: R2_BACKUP_CANONICAL_MANIFEST_KEY,
      rowCount: state.rowsWritten,
      maxId: state.targetMaxId,
      skipped: false,
      inProgress: true,
      chunksWritten,
    };
  }

  const finalMaxId =
    state.rowsWritten > 0 ? Math.max(state.cursor, state.targetMaxId) : 0;
  const manifestSummaryStr = JSON.stringify({
    version: state.version,
    rowCount: state.rowsWritten,
    maxId: finalMaxId,
    chunks: state.chunks,
  });
  const hashBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(manifestSummaryStr),
  );
  const sha256 = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const timestamp = new Date().toISOString();
  const manifest: BackupCanonicalManifest = {
    version: state.version,
    timestamp,
    date: timestamp.slice(0, 10),
    rowCount: state.rowsWritten,
    maxId: finalMaxId,
    chunkCount: state.chunks.length,
    sha256,
    chunks: state.chunks,
  };

  await env.BACKUP_BUCKET.put(
    R2_BACKUP_CANONICAL_MANIFEST_KEY,
    JSON.stringify(manifest),
    {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: {
        version: manifest.version,
        sha256,
        totalRows: String(state.rowsWritten),
        rowCount: String(state.rowsWritten),
        maxId: String(finalMaxId),
        chunkCount: String(state.chunks.length),
      },
    },
  );

  await deleteSyncStateKey(env.DB, BACKUP_CANONICAL_CHUNKS_STATE_KEY).catch(
    () => {},
  );
  if (state.dirtyToken) {
    await env.DB.prepare(
      `UPDATE sync_state
       SET value = '0', updated_at = datetime('now')
       WHERE key = 'canonical_releases_dirty'
         AND updated_at <= ?`,
    )
      .bind(state.dirtyToken)
      .run()
      .catch(() => {});
  } else {
    await writeSyncStateValue(env.DB, 'canonical_releases_dirty', '0').catch(
      () => {},
    );
  }
  await pruneTrailingBackupChunks(
    env.BACKUP_BUCKET,
    'canonical_releases',
    state.chunks.length,
  );

  return {
    key: R2_BACKUP_CANONICAL_MANIFEST_KEY,
    rowCount: state.rowsWritten,
    maxId: finalMaxId,
    skipped: false,
    inProgress: false,
    chunksWritten,
  };
}

interface GamesListQueryResult {
  rows: Array<Record<string, unknown>>;
  isPartial: boolean;
}

async function executeGamesListQuery(
  db: D1Database,
  userId: number | null,
  homeRegion: string,
  platformId: string | null,
  includeUnowned: boolean,
): Promise<GamesListQueryResult> {
  let useActiveFilter = false;
  if (!platformId && !includeUnowned) {
    const countRow = (await db.prepare(GAMES_HAS_MANY_ROWS_QUERY).first()) as {
      cnt?: number;
    } | null;
    useActiveFilter = Number(countRow?.cnt ?? 0) > 500;
  }

  const runQuery = async (
    activeOnly: boolean,
  ): Promise<Array<Record<string, unknown>>> => {
    const params: (string | number)[] = [];
    let query = buildGamesListQuery(userId);
    if (userId !== null) {
      params.push(userId, userId);
    }
    if (platformId) {
      const normalizedPlat = Number(platformId);
      query += ' AND g.platform_id = ?';
      params.push(
        Number.isFinite(normalizedPlat)
          ? normalizeLegacyPlatformId(normalizedPlat)
          : platformId,
      );
    }
    if (activeOnly) {
      query +=
        userId !== null
          ? ACTIVE_GAMES_LIST_WHERE_CLAUSE
          : ACTIVE_GAMES_PUBLIC_WHERE_CLAUSE;
      if (userId !== null) {
        params.push(userId, userId);
      }
    }
    const { results } = await db
      .prepare(query)
      .bind(...params)
      .all();
    return (results as Array<Record<string, unknown>>) || [];
  };

  let rows: Array<Record<string, unknown>>;
  let isPartial = useActiveFilter;
  try {
    rows = await runQuery(useActiveFilter);
  } catch (err) {
    if (!useActiveFilter && !isD1QuotaOrReadError(err)) {
      console.warn(
        '[WorkerGames] Full games query failed; retrying active-only D1 query:',
        err,
      );
      isPartial = true;
      rows = await runQuery(true);
    } else {
      throw err;
    }
  }

  if (rows.length > 0) {
    try {
      postProcessGameListRows(rows, homeRegion);
    } catch (postErr) {
      console.warn(
        '[WorkerGames] postProcessGameListRows failed, stripping metadata in-place:',
        postErr,
      );
      for (const r of rows) {
        r['metadata_json'] = undefined;
        r['raw_title'] = undefined;
      }
    }
  }
  return { rows, isPartial };
}

async function buildCollectionOverlayPayload(
  env: Env,
  userId: number | null,
  homeRegion: string,
  sinceStableIdOverride?: number | null,
  edgeCacheArg?: Cache | null,
): Promise<{
  version: string;
  timestamp: string;
  maxStableId: number;
  ugr: Array<Record<string, unknown>>;
  ug: Array<Record<string, unknown>>;
  ut: Array<Record<string, unknown>>;
  deltaGames: Array<Record<string, unknown>>;
}> {
  const manifest = await resolveCatalogManifest(env);
  const sinceStableId =
    sinceStableIdOverride !== null &&
    sinceStableIdOverride !== undefined &&
    Number.isFinite(sinceStableIdOverride) &&
    sinceStableIdOverride >= 0
      ? Math.floor(sinceStableIdOverride)
      : (manifest?.maxStableId ?? 0);

  const [ugrRes, ugRes, utRes, maxGameRow] = await Promise.all([
    userId !== null
      ? env.DB.prepare(USER_GAME_RELEASES_OVERLAY_QUERY).bind(userId).all()
      : Promise.resolve({ results: [] }),
    userId !== null
      ? env.DB.prepare(USER_GAMES_OVERLAY_QUERY).bind(userId).all()
      : Promise.resolve({ results: [] }),
    userId !== null
      ? env.DB.prepare(USER_TOYS_OVERLAY_QUERY).bind(userId).all()
      : Promise.resolve({ results: [] }),
    sinceStableId > 0
      ? env.DB.prepare(CATALOG_MAX_GAME_STABLE_ID_QUERY).first<{
          max_stable_id?: number;
        }>()
      : Promise.resolve({ max_stable_id: 0 }),
  ]);

  const ugrRows = (ugrRes.results as Array<Record<string, unknown>>) || [];
  const ugRows = (ugRes.results as Array<Record<string, unknown>>) || [];
  const utRows = (utRes.results as Array<Record<string, unknown>>) || [];
  const currentMaxStableId = Number(maxGameRow?.max_stable_id ?? 0);

  let deltaGames: Array<Record<string, unknown>> = [];
  if (sinceStableId > 0 && currentMaxStableId > sinceStableId) {
    const deltaCacheKeyStr = `https://edge-cache.internal/catalog-delta/since:${sinceStableId}:max:${currentMaxStableId}:reg:${homeRegion}`;
    let baseDelta: Array<Record<string, unknown>> | null = null;
    if (
      cachedCatalogDeltaGames &&
      cachedCatalogDeltaGames.key === deltaCacheKeyStr &&
      cachedCatalogDeltaGames.expiresAt > Date.now()
    ) {
      baseDelta = cachedCatalogDeltaGames.rows;
    }

    const edgeCache =
      baseDelta === null ? (edgeCacheArg ?? (await getEdgeCache())) : null;
    if (baseDelta === null && edgeCache) {
      const cachedDeltaRes = await edgeCache
        .match(new Request(deltaCacheKeyStr))
        .catch(() => undefined);
      if (cachedDeltaRes) {
        const parsed = (await cachedDeltaRes.json().catch(() => null)) as Array<
          Record<string, unknown>
        > | null;
        if (Array.isArray(parsed)) {
          baseDelta = parsed;
          cachedCatalogDeltaGames = {
            key: deltaCacheKeyStr,
            rows: baseDelta,
            expiresAt: Date.now() + 60_000,
          };
        }
      }
    }

    if (baseDelta === null) {
      const deltaRes = await env.DB.prepare(buildCatalogDeltaGamesQuery(null))
        .bind(sinceStableId)
        .all();
      baseDelta = (deltaRes.results as Array<Record<string, unknown>>) || [];
      if (baseDelta.length > 0) {
        postProcessGameListRows(baseDelta, homeRegion);
      }
      cachedCatalogDeltaGames = {
        key: deltaCacheKeyStr,
        rows: baseDelta,
        expiresAt: Date.now() + 60_000,
      };
      if (edgeCache) {
        await edgeCache
          .put(
            new Request(deltaCacheKeyStr),
            new Response(JSON.stringify(baseDelta), {
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'public, max-age=86400, s-maxage=86400',
              },
            }),
          )
          .catch(() => {});
      }
    }

    if (baseDelta.length > 0) {
      if (userId !== null) {
        const ugrByReleaseId = new Map<string, Record<string, unknown>>();
        for (const r of ugrRows) {
          ugrByReleaseId.set(String(r['release_id'] ?? ''), r);
        }
        const ugByGameId = new Map<number, Record<string, unknown>>();
        for (const g of ugRows) {
          ugByGameId.set(Number(g['game_id'] ?? 0), g);
        }
        deltaGames = baseDelta.map((row) => {
          const relUgr = ugrByReleaseId.get(String(row['id'] ?? ''));
          const stableUg = ugByGameId.get(Number(row['stable_id'] ?? 0));
          return {
            ...row,
            ownership_status: Number(relUgr?.['ownership_status'] ?? 0),
            has_media: Number(relUgr?.['has_media'] ?? 0),
            has_case: Number(relUgr?.['has_case'] ?? 0),
            has_manual: Number(relUgr?.['has_manual'] ?? 0),
            play_status: Number(stableUg?.['play_status'] ?? 0),
            queued: Number(stableUg?.['queued'] ?? 0),
          };
        });
      } else {
        deltaGames = baseDelta.map((row) => ({ ...row }));
      }
    }
  }

  return {
    version: manifest?.version || '',
    timestamp: manifest?.timestamp || new Date().toISOString(),
    maxStableId: manifest?.maxStableId ?? sinceStableId,
    ugr: ugrRows,
    ug: ugRows,
    ut: utRows,
    deltaGames,
  };
}

async function handleFetch(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  lastKnownOrigin = url.origin;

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
    }
    const cacheKey = new Request(normalizedCacheUrl.toString());
    if ((isPublicCacheable || isUserEdgeCacheable) && !isNoCache && edgeCache) {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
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
      'Cache-Control':
        'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800',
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

        return Response.json(
          toUserProfileResponsePayload(resolved.profile, sessionUser.role),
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
          body.autoSeekReleaseScope !== 'all_releases'
        ) {
          return Response.json(
            {
              error:
                "Invalid autoSeekReleaseScope: expected 'one_per_game' or 'all_releases'",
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

        const res = Response.json(
          toUserProfileResponsePayload(profile, sessionUser.role),
        );

        // If homeRegion changed, re-mint session cookie
        if (normalizedRegion !== undefined) {
          const secret = getSessionSecret(env, url);
          if (secret) {
            const updatedUser: SessionUser = {
              id: profile.id,
              username: profile.username,
              role: sessionUser.role,
              homeRegion: profile.home_region || 'USA',
            };
            const token = await signSession(updatedUser, secret);
            const isSecure = isSecureOrigin(url);
            res.headers.set(
              'Set-Cookie',
              serializeSessionCookie(token, isSecure, 30 * 86400),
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
          applyToExisting?: boolean;
          clearExistingSeeking?: boolean;
          clear_existing_seeking?: boolean;
        } | null;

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
        const shouldClearSeeking =
          body.clearExistingSeeking === true ||
          body.clear_existing_seeking === true;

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
        } else if (
          isIgnored === 1 &&
          shouldClearSeeking &&
          ruleType === 'series'
        ) {
          clearedCount = await clearSeekingReleasesForSeries(
            env,
            sessionUser.id,
            matchValue,
          );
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
        if (shouldClearSeeking && ruleType === 'series') {
          clearedCount = await clearSeekingReleasesForSeries(
            env,
            sessionUser.id,
            matchValue,
          );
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
          runSeriesDiscoveryNow?: boolean;
          runNsCollectorsNow?: boolean;
          runRetailPreOrdersNow?: boolean;
          runPs5DbNow?: boolean;
          runSerialStationNow?: boolean;
          runWorkerDatsNow?: boolean;
          recomputeCoverageNow?: boolean;
        } | null;

        let batchResult: unknown = undefined;
        let rollingResult: unknown = undefined;
        let unmatchedRetryResult: unknown = undefined;
        let seriesDiscoveryResult: unknown = undefined;
        let nsCollectorsResult: unknown = undefined;
        let retailPreOrdersResult: unknown = undefined;
        let ps5DbResult: unknown = undefined;
        let serialStationResult: unknown = undefined;
        let workerDatsResult: unknown = undefined;
        let coverageResult: unknown = undefined;
        if (body?.runBatchNow) {
          batchResult = await syncWorkerBroadCatalogPopulation(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runRollingRefreshNow) {
          rollingResult = await syncWorkerIgdbSeriesAndCanonical(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runUnmatchedIgdbRetryNow) {
          unmatchedRetryResult = await syncWorkerUnmatchedIgdbRetry(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runSeriesDiscoveryNow) {
          seriesDiscoveryResult = await syncWorkerWatchedSeriesDiscovery(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runNsCollectorsNow) {
          nsCollectorsResult = await syncWorkerNsCollectors(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runRetailPreOrdersNow) {
          retailPreOrdersResult = await syncWorkerRetailPreOrders(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runPs5DbNow) {
          ps5DbResult = await syncWorkerPs5Db(env);
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runSerialStationNow) {
          serialStationResult = await syncWorkerSerialStation(env, {
            force: true,
          });
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.runWorkerDatsNow) {
          workerDatsResult = await syncWorkerDats(env, {
            force: true,
            mode: 'active',
          });
          await invalidateEdgeApiCache(request.url);
        }
        if (body?.recomputeCoverageNow) {
          coverageResult = await recomputeCatalogCoverageStats(env);
        }

        const status = await getBroadCatalogSeedStatus(env);
        return Response.json({
          success: true,
          status,
          batchResult,
          rollingResult,
          unmatchedRetryResult,
          seriesDiscoveryResult,
          nsCollectorsResult,
          retailPreOrdersResult,
          ps5DbResult,
          serialStationResult,
          workerDatsResult,
          coverageResult,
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
        const res = new Response(JSON.stringify(results || []), {
          headers: platformsCacheHeaders,
        });
        if ((isPublicCacheable || isUserEdgeCacheable) && edgeCache) {
          await putEdgeCacheEntry(edgeCache, cacheKey, res, isNoCache);
        }
        return res;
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
        : DEFAULT_SESSION_DAYS;
      const validDays =
        isNaN(sessionDays) || sessionDays <= 0
          ? DEFAULT_SESSION_DAYS
          : sessionDays;
      const maxAge = validDays * 24 * 60 * 60;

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
        : DEFAULT_SESSION_DAYS;
      const validDays =
        isNaN(sessionDays) || sessionDays <= 0
          ? DEFAULT_SESSION_DAYS
          : sessionDays;
      const maxAge = validDays * 24 * 60 * 60;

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
      await markDbDirty(env, type === 'game' ? 'games' : 'toys', id, {
        clearBoutiqueHash: type === 'game' && field === 'ownership_status',
      });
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

        await invalidateEdgeApiCache(request.url, {
          userId: currentUserId,
          username: sessionUser?.username,
        });
        await markDbDirty(env, 'games', 'verify-ownership-apply', {
          clearBoutiqueHash:
            verifiedTransfers.length > 0 || declarationMap.size > 0,
        });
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

    // Endpoint: GET /api/journal?item_type=game|toy&item_id=:id
    else if (request.method === 'GET' && path === '/api/journal') {
      const privateHeaders = {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      };
      if (!sessionUser) {
        return Response.json(
          { authorized: false, entry: null },
          { headers: privateHeaders },
        );
      }

      const itemType = url.searchParams.get('item_type') || 'game';
      const itemId = (url.searchParams.get('item_id') || '').trim();
      if ((itemType !== 'game' && itemType !== 'toy') || !itemId) {
        return Response.json(
          { error: 'Valid item_type (game|toy) and item_id are required.' },
          { status: 400, headers: privateHeaders },
        );
      }

      try {
        let canonicalId = itemId;
        let legacyId: string | null = null;
        if (itemType === 'game') {
          const resolved = (await env.DB.prepare(
            RESOLVE_CANONICAL_GAME_ID_QUERY,
          )
            .bind(...getResolveCanonicalGameIdParams(itemId))
            .first()) as { game_id?: string; legacy_id?: string | null } | null;
          if (resolved?.game_id) {
            canonicalId = resolved.game_id;
            legacyId = resolved.legacy_id ?? null;
          }
        }

        const entry = (await env.DB.prepare(JOURNAL_ENTRY_BY_ITEM_QUERY)
          .bind(sessionUser.id, itemType, canonicalId, legacyId || itemId)
          .first()) as JournalEntryRow | null;

        return Response.json(
          { authorized: true, entry: entry || null },
          { headers: privateHeaders },
        );
      } catch {
        const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
        if (!snapshot) {
          return buildD1QuotaExceededResponse();
        }
        const entry = findJournalEntryFromSnapshot(
          snapshot,
          sessionUser.id,
          itemType,
          itemId,
        );
        return Response.json(
          { authorized: true, entry, degraded: true },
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

    // Endpoint: POST /api/journal
    else if (request.method === 'POST' && path === '/api/journal') {
      if (!sessionUser) {
        return Response.json(
          { error: 'Unauthorized: Authentication required.' },
          { status: 401 },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        item_type?: string;
        item_id?: string;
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

      const itemType = (body?.item_type || '').trim();
      const rawItemId = (body?.item_id || '').trim();
      if ((itemType !== 'game' && itemType !== 'toy') || !rawItemId) {
        return Response.json(
          { error: 'Valid item_type (game|toy) and item_id are required.' },
          { status: 400 },
        );
      }

      let canonicalId = rawItemId;
      let legacyId: string | null = null;
      if (itemType === 'game') {
        const resolved = (await env.DB.prepare(RESOLVE_CANONICAL_GAME_ID_QUERY)
          .bind(...getResolveCanonicalGameIdParams(rawItemId))
          .first()) as { game_id?: string; legacy_id?: string | null } | null;
        if (resolved?.game_id) {
          canonicalId = resolved.game_id;
          legacyId = resolved.legacy_id ?? null;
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

      await env.DB.prepare(UPSERT_JOURNAL_ENTRY_QUERY)
        .bind(
          sessionUser.id,
          itemType,
          canonicalId,
          purchaseDate,
          isApproximateDate,
          pricePaid,
          merchant,
          giftedBy,
          receiptUrl,
          notes,
        )
        .run();

      if (canonicalId !== rawItemId) {
        await env.DB.prepare(DELETE_JOURNAL_ENTRY_QUERY)
          .bind(sessionUser.id, itemType, rawItemId)
          .run();
      }
      if (legacyId && legacyId !== canonicalId && legacyId !== rawItemId) {
        await env.DB.prepare(DELETE_JOURNAL_ENTRY_QUERY)
          .bind(sessionUser.id, itemType, legacyId)
          .run();
      }

      const savedEntry = (await env.DB.prepare(JOURNAL_ENTRY_BY_ITEM_QUERY)
        .bind(sessionUser.id, itemType, canonicalId, canonicalId)
        .first()) as JournalEntryRow | null;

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

    // Endpoint: DELETE /api/journal?item_type=game|toy&item_id=:id
    else if (request.method === 'DELETE' && path === '/api/journal') {
      if (!sessionUser) {
        return Response.json(
          { error: 'Unauthorized: Authentication required.' },
          { status: 401 },
        );
      }

      const itemType = (url.searchParams.get('item_type') || 'game').trim();
      const rawItemId = (url.searchParams.get('item_id') || '').trim();
      if ((itemType !== 'game' && itemType !== 'toy') || !rawItemId) {
        return Response.json(
          { error: 'Valid item_type (game|toy) and item_id are required.' },
          { status: 400 },
        );
      }

      let canonicalId = rawItemId;
      let legacyId: string | null = null;
      if (itemType === 'game') {
        const resolved = (await env.DB.prepare(RESOLVE_CANONICAL_GAME_ID_QUERY)
          .bind(...getResolveCanonicalGameIdParams(rawItemId))
          .first()) as { game_id?: string; legacy_id?: string | null } | null;
        if (resolved?.game_id) {
          canonicalId = resolved.game_id;
          legacyId = resolved.legacy_id ?? null;
        }
      }

      await env.DB.prepare(DELETE_JOURNAL_ENTRY_QUERY)
        .bind(sessionUser.id, itemType, canonicalId)
        .run();
      if (canonicalId !== rawItemId) {
        await env.DB.prepare(DELETE_JOURNAL_ENTRY_QUERY)
          .bind(sessionUser.id, itemType, rawItemId)
          .run();
      }
      if (legacyId && legacyId !== canonicalId && legacyId !== rawItemId) {
        await env.DB.prepare(DELETE_JOURNAL_ENTRY_QUERY)
          .bind(sessionUser.id, itemType, legacyId)
          .run();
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

export default {
  /**
   * Main fetch router handling edge API requests and falling back to static SPA assets.
   */
  async fetch(
    request: Request,
    env: Env,
    ctx?: ExecutionContext,
  ): Promise<Response> {
    const isSecure = isSecureOrigin(new URL(request.url));
    return withSecurityHeaders(await handleFetch(request, env, ctx), isSecure);
  },

  /**
   * Deterministic 24-slot UTC hourly cron dispatcher (`0 * * * *`).
   * Isolates each heavy ingestion job to its own UTC hour slot (zero overlapping
   * CPU spikes), reserves 00:00 UTC for daily R2 disaster-recovery backups +
   * launch-day push notifications, and honors the Paid/Free tier switch
   * (`SKIPPED (free_tier_mode)` on heavy ingestion slots when in Free tier).
   */
  async scheduled(
    event: ScheduledEvent,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    try {
      const pauseRow = await env.DB.prepare(
        'SELECT value FROM sync_state WHERE key = ?',
      )
        .bind(MAINTENANCE_PAUSE_CRONS_KEY)
        .first<{ value: string }>();
      if (pauseRow?.value === '1') {
        logCronExecution(
          'scheduled',
          'SKIPPED',
          0,
          'Paused via maintenance_pause_crons',
        );
        return;
      }
    } catch {
      // unmigrated sync_state table fallback
    }
    const tier = await resolveWorkerPlanTier(env);
    const scheduledMs =
      event.scheduledTime && Number.isFinite(event.scheduledTime)
        ? event.scheduledTime
        : Date.now();
    const now = new Date(scheduledMs);
    const utcHour = now.getUTCHours();
    const todayDateStr = now.toISOString().slice(0, 10);

    let lastDailyRunDate = '';
    try {
      const row = await env.DB.prepare(
        "SELECT value FROM sync_state WHERE key = 'daily_window_last_run'",
      ).first<{ value: string }>();
      if (row?.value) {
        lastDailyRunDate = row.value;
      }
    } catch {
      // unmigrated sync_state table fallback
    }

    const isDailyWindow =
      event.cron === '0 0 * * *' ||
      event.cron === '30 23 * * *' ||
      (utcHour === 0 &&
        (event.cron === '0 * * * *' ||
          (now.getUTCMinutes() < 30 && lastDailyRunDate !== todayDateStr)));

    if (isDailyWindow) {
      try {
        await env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('daily_window_last_run', ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = datetime('now')`,
        )
          .bind(todayDateStr, todayDateStr)
          .run();
      } catch (dateErr) {
        console.warn(
          '[WorkerCron] Failed to record daily_window_last_run:',
          dateErr,
        );
      }

      let isDirty: boolean;
      try {
        const dirtyRow = (await env.DB.prepare(
          "SELECT value FROM sync_state WHERE key = 'db_dirty'",
        ).first()) as { value: string } | null;
        isDirty = dirtyRow?.value === '1';
      } catch {
        isDirty = true;
      }

      if (isDirty || !lastDailyRunDate) {
        console.log(
          `[WorkerCron] Executing scheduled daily backup (reason: ${isDirty ? 'data_modified' : 'daily_window'})...`,
        );
        const backupStart = Date.now();
        try {
          const res = await performScheduledBackup(env, true);
          let chunkedCatalogOk = true;
          await performChunkedCatalogBackup(env, {
            maxChunksPerRun: 2,
            forceRestart: true,
          }).catch((catBackupErr) => {
            chunkedCatalogOk = false;
            console.warn(
              '[WorkerCron] Chunked catalog backup start failed:',
              catBackupErr,
            );
          });
          if (chunkedCatalogOk) {
            await env.DB.prepare(
              `INSERT INTO sync_state (key, value, updated_at)
               VALUES ('db_dirty', '0', datetime('now'))
               ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = datetime('now')`,
            ).run();
          }
          logCronExecution(
            'scheduled_backup',
            'SUCCESS',
            Date.now() - backupStart,
            `Backup completed (${res.rowCount} rows, reason: daily_window)`,
            res,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error('[WorkerCron] Scheduled backup failed:', err);
          logCronExecution(
            'scheduled_backup',
            'ERROR',
            Date.now() - backupStart,
            `Failed: ${msg}`,
            { error: msg },
          );
        }
      } else {
        console.log(
          '[WorkerCron] Database unchanged since last daily backup. Skipping snapshot.',
        );
        if (
          env.BACKUP_BUCKET &&
          !(await env.BACKUP_BUCKET.head(R2_GAMES_ACTIVE_LITE_KEY))
        ) {
          try {
            await writeLiteBackupSnapshots(env);
          } catch (liteErr) {
            console.warn(
              '[WorkerCron] Failed to backfill lite snapshots:',
              liteErr,
            );
          }
        }
        await performChunkedCatalogBackup(env, { maxChunksPerRun: 2 }).catch(
          (catBackupErr) => {
            console.warn(
              '[WorkerCron] Chunked catalog backup resume failed:',
              catBackupErr,
            );
          },
        );
      }

      // Diff-guarded canonical_releases R2 backup (both Paid & Free tiers)
      const canonicalBackupStart = Date.now();
      try {
        const crBackupRes = await performCanonicalReleasesBackup(env, {
          maxChunksPerRun: 2,
        });
        if (!crBackupRes.skipped) {
          logCronExecution(
            'canonical_releases_backup',
            'SUCCESS',
            Date.now() - canonicalBackupStart,
            crBackupRes.inProgress
              ? `Chunked canonical_releases backup in progress (${crBackupRes.rowCount} rows staged, ${crBackupRes.chunksWritten} chunks)`
              : `Backed up ${crBackupRes.rowCount} canonical_releases rows to R2 (${crBackupRes.key})`,
            crBackupRes,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[WorkerCron] Canonical releases R2 backup failed:', err);
        logCronExecution(
          'canonical_releases_backup',
          'ERROR',
          Date.now() - canonicalBackupStart,
          `Failed: ${msg}`,
          { error: msg },
        );
      }
    } else {
      // Daytime lightweight R2 disaster-recovery catchup only when incomplete/stale
      if (env.BACKUP_BUCKET && typeof env.BACKUP_BUCKET.head === 'function') {
        try {
          const [
            hasLatest,
            hasGamesLite,
            hasBackupCatalogManifest,
            hasBackupCanonicalManifest,
            backupCatalogCursorRow,
            backupCanonicalCursorRow,
            canonicalDirtyRow,
          ] = await Promise.all([
            env.BACKUP_BUCKET.head('snapshots/latest.json'),
            env.BACKUP_BUCKET.head(R2_GAMES_ACTIVE_LITE_KEY),
            env.BACKUP_BUCKET.head(R2_BACKUP_CATALOG_MANIFEST_KEY),
            env.BACKUP_BUCKET.head(R2_BACKUP_CANONICAL_MANIFEST_KEY),
            env.DB.prepare('SELECT value FROM sync_state WHERE key = ?')
              .bind(BACKUP_CATALOG_CHUNKS_STATE_KEY)
              .first<{ value: string }>()
              .catch(() => null),
            env.DB.prepare('SELECT value FROM sync_state WHERE key = ?')
              .bind(BACKUP_CANONICAL_CHUNKS_STATE_KEY)
              .first<{ value: string }>()
              .catch(() => null),
            env.DB.prepare(
              "SELECT value FROM sync_state WHERE key = 'canonical_releases_dirty'",
            )
              .first<{ value: string }>()
              .catch(() => null),
          ]);
          const liteDate = hasGamesLite?.customMetadata?.['date'] || '';
          const isGamesLiteStale = Boolean(
            hasLatest && hasGamesLite && liteDate && liteDate !== todayDateStr,
          );
          if (hasLatest && (!hasGamesLite || isGamesLiteStale)) {
            await writeLiteBackupSnapshots(env);
          }
          if (
            backupCatalogCursorRow?.value ||
            (hasLatest && !hasBackupCatalogManifest)
          ) {
            await performChunkedCatalogBackup(env, { maxChunksPerRun: 2 });
          }
          if (
            backupCanonicalCursorRow?.value ||
            canonicalDirtyRow?.value === '1' ||
            (hasLatest && !hasBackupCanonicalManifest)
          ) {
            await performCanonicalReleasesBackup(env, { maxChunksPerRun: 2 });
          }
        } catch (liteBackfillErr) {
          console.warn(
            '[WorkerCron] Daytime one-time lite/chunked backup failed:',
            liteBackfillErr,
          );
        }
      }

      const runGatedIngestion = async (
        jobName: string,
        fn: () => Promise<{
          status?: 'SUCCESS' | 'ERROR';
          summary: string;
          details?: unknown;
          silent?: boolean;
        }>,
      ): Promise<void> => {
        if (tier === 'free') {
          logCronExecution(jobName, 'SKIPPED', 0, 'SKIPPED (free_tier_mode)', {
            tier: 'free',
            utcHour,
          });
          return;
        }
        const jobStart = Date.now();
        try {
          const outcome = await fn();
          if (!outcome.silent) {
            logCronExecution(
              jobName,
              outcome.status ?? 'SUCCESS',
              Date.now() - jobStart,
              outcome.summary,
              outcome.details,
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[WorkerCron] ${jobName} failed:`, err);
          logCronExecution(
            jobName,
            'ERROR',
            Date.now() - jobStart,
            `Failed: ${msg}`,
            { error: msg },
          );
        }
      };

      if (utcHour === 13) {
        // Launch-day release notifications at 13:00 UTC (8 AM EST / 9 AM EDT) in both Paid & Free tiers
        const launchStart = Date.now();
        try {
          const res = await syncWorkerLaunchDayNotifications(env);
          logCronExecution(
            'launch_day',
            'SUCCESS',
            Date.now() - launchStart,
            `Dispatched ${res.dispatchedCount} launch day alerts`,
            res,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error('[WorkerCron] Launch-day release scan failed:', err);
          logCronExecution(
            'launch_day',
            'ERROR',
            Date.now() - launchStart,
            `Failed: ${msg}`,
            { error: msg },
          );
        }
      }

      const runCanonicalTailerJob = async () =>
        runGatedIngestion('canonical_tailer', async () => {
          const tailRes = await syncWorkerBroadCatalogPopulation(env);
          return {
            silent: Boolean(tailRes.skipped && tailRes.ingestedGames === 0),
            summary: `Ingested ${tailRes.ingestedGames} games / ${tailRes.ingestedReleases} releases (${tailRes.writesUsed} writes, cursor ${tailRes.cursor})${tailRes.igdbTransientError ? ' [igdb transient error]' : ''}`,
            details: tailRes,
          };
        });

      switch (utcHour) {
        case 1:
          await runGatedIngestion('worker_dat_sync', async () => {
            const datRes = await syncWorkerDats(env, { mode: 'active' });
            return {
              summary: `Worker DAT sync (active): checked ${datRes.targetsChecked}, updated ${datRes.targetsUpdated}, +${datRes.addedCanonical} canonical, ${datRes.linkedReleases} linked (${datRes.writesUsed} writes)`,
              details: datRes,
            };
          });
          break;
        case 2:
          await runGatedIngestion('nscollectors_sync', async () => {
            const res = await syncWorkerNsCollectors(env);
            return {
              summary: res.hashMatch
                ? 'r/NSCollectors sheets unchanged (0 writes)'
                : `Synced r/NSCollectors (+${res.addedCanonical} canonical, ${res.matchedGames} matched, ${res.ingestedGames} ingested)`,
              details: res,
            };
          });
          break;
        case 3:
          await runGatedIngestion('ps5db_sync', async () => {
            const ps5Res = await syncWorkerPs5Db(env);
            return {
              silent: !ps5Res.checked,
              summary: ps5Res.hashMatch
                ? 'PS5DB sheet unchanged (0 writes)'
                : `Synced PS5DB (+${ps5Res.addedCanonical} / ~${ps5Res.upgradedCanonical} upg / ~${ps5Res.enrichedCanonical} enr, ${ps5Res.linkedReleases} linked)`,
              details: ps5Res,
            };
          });
          await runGatedIngestion('psvitadb_sync', async () => {
            const vitaRes = await syncWorkerPsVitaDb(env);
            return {
              silent: !vitaRes.checked,
              summary: vitaRes.hashMatch
                ? 'PSVitaDB sheet unchanged (0 writes)'
                : `Synced PSVitaDB (+${vitaRes.addedCanonical} / ~${vitaRes.upgradedCanonical} upg / ~${vitaRes.enrichedCanonical} enr, ${vitaRes.linkedReleases} linked)`,
              details: vitaRes,
            };
          });
          break;
        case 4:
        case 16:
          await runGatedIngestion('serialstation_sync', async () => {
            const ssRes = await syncWorkerSerialStation(env, {
              maxPages: 5,
              bisectPoisonedPages: true,
              targetedUnenrichedLimit: 5,
              maxWallMs: 120_000,
            });
            return {
              silent: Boolean(ssRes.skipped),
              status: ssRes.error ? 'ERROR' : 'SUCCESS',
              summary: ssRes.error
                ? `Fail-soft at offset ${ssRes.nextOffset}: ${ssRes.error}`
                : `SerialStation sweep (+${ssRes.addedCanonical} / ~${ssRes.upgradedCanonical} upg / ~${ssRes.enrichedCanonical} enr, ${ssRes.linkedReleases} linked, next offset ${ssRes.nextOffset})`,
              details: ssRes,
            };
          });
          break;
        case 5:
        case 17:
          await runGatedIngestion('retail_preorders', async () => {
            try {
              await env.DB.prepare(
                `INSERT INTO sync_state (key, value, updated_at)
                 VALUES ('retail_preorder_sync_last_run', datetime('now'), datetime('now'))
                 ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')`,
              ).run();
            } catch {
              // Ignore in minimal test mocks
            }
            const rpRes = await syncWorkerRetailPreOrders(env);
            return {
              summary: `Matched ${rpRes.matchedCount}, ingested ${rpRes.ingestedCount} retail pre-orders (${rpRes.totalPreOrders} checked)`,
              details: rpRes,
            };
          });
          break;
        case 6:
        case 18: {
          let lastBoutiqueRun = 0;
          try {
            const row = await env.DB.prepare(
              "SELECT updated_at FROM sync_state WHERE key = 'boutique_sync_last_run'",
            ).first<{ updated_at: string }>();
            if (row?.updated_at) {
              lastBoutiqueRun = new Date(row.updated_at).getTime();
            }
          } catch {
            // unmigrated sync_state table fallback
          }
          if (
            lastBoutiqueRun === 0 ||
            Date.now() - lastBoutiqueRun >= 55 * 60 * 1000
          ) {
            await runGatedIngestion('boutique_preorders', async () => {
              const res = await syncWorkerBoutiquePreOrders(env);
              await env.DB.prepare(
                `INSERT INTO sync_state (key, value, updated_at)
                 VALUES ('boutique_sync_last_run', datetime('now'), datetime('now'))
                 ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')`,
              ).run();
              return {
                summary: `Matched ${res.matchedCount} pre-orders, sent ${res.notifications.dispatchedCount} alerts`,
                details: res,
              };
            });
          }
          break;
        }
        case 7:
        case 19:
          await runGatedIngestion('retail_deals', async () => {
            const res = await syncWorkerRetailDeals(env);
            await env.DB.prepare(
              `INSERT INTO sync_state (key, value, updated_at)
               VALUES ('retail_deals_last_run', datetime('now'), datetime('now'))
               ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')`,
            ).run();
            return {
              summary: `Matched ${res.matchedCount} deals from ${res.totalDeals} items`,
              details: res,
            };
          });
          break;
        case 8:
        case 14:
        case 20:
          await runGatedIngestion('watched_series_discovery', async () => {
            const sdRes = await syncWorkerWatchedSeriesDiscovery(env);
            await env.DB.prepare(
              `INSERT INTO sync_state (key, value, updated_at)
               VALUES ('watched_series_discovery_last_run', datetime('now'), datetime('now'))
               ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')`,
            ).run();
            return {
              silent: Boolean(sdRes.skipped && sdRes.ingestedGames === 0),
              summary: `Scanned ${sdRes.seriesScanned} watched series: ingested ${sdRes.ingestedGames} games / ${sdRes.ingestedReleases} releases, applied ${sdRes.rulesApplied} tracking rules (cursor ${sdRes.cursor})`,
              details: sdRes,
            };
          });
          if (utcHour === 14) {
            await runGatedIngestion('retail_backcatalog', async () => {
              const bcRes = await syncWorkerRetailBackCatalog(env);
              return {
                silent: Boolean(bcRes.skipped && bcRes.itemsParsed === 0),
                status: bcRes.error ? 'ERROR' : 'SUCCESS',
                summary: bcRes.error
                  ? `Retail back-catalog failed (${bcRes.sliceLabel}): ${bcRes.error}`
                  : `Synced ${bcRes.sliceLabel} p.${bcRes.page}: +${bcRes.addedCanonical} / ~${bcRes.upgradedCanonical} / ~${bcRes.enrichedCanonical} canonical`,
                details: bcRes,
              };
            });
          }
          break;
        case 9:
        case 21:
          await runGatedIngestion('igdb_unmatched_retry', async () => {
            const retryRes = await syncWorkerUnmatchedIgdbRetry(env);
            await env.DB.prepare(
              `INSERT INTO sync_state (key, value, updated_at)
               VALUES ('igdb_retry_last_run', datetime('now'), datetime('now'))
               ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')`,
            ).run();
            return {
              silent: retryRes.phase === 'disabled',
              summary: `Phase=${retryRes.phase}: scanned ${retryRes.scannedCount}, matched ${retryRes.matchedCount}, updated ${retryRes.updatedCount}, mergedDups=${retryRes.mergedDuplicates}, skippedDups=${retryRes.skippedDuplicates}, writes=${retryRes.writesUsed}`,
              details: retryRes,
            };
          });
          break;
        case 10:
        case 22:
          await runCanonicalTailerJob();
          break;
        case 11:
        case 23:
          await runGatedIngestion('igdb_batch', async () => {
            const res = await syncWorkerIgdbSeriesAndCanonical(env);
            return {
              summary: `Processed ${res.refreshedIgdbCount} IGDB games, updated ${res.updatedGamesCount}, self-healed ${res.selfHealedRulesCount ?? 0} tracking rules (cursor ${res.cursorOffset ?? 0})`,
              details: res,
            };
          });
          break;
        case 12:
          await runGatedIngestion('switch_revisions', async () => {
            const res = await syncWorkerSwitchRevisions(env);
            return {
              summary: res.hashMatch
                ? 'Spreadsheet unchanged (0 writes)'
                : `Synced Switch revisions (+${res.addedCanonical} / ~${res.updatedCanonical} / -${res.deletedCanonical}, ${res.verifiedGames} games verified)`,
              details: res,
            };
          });
          break;
        case 13:
          await runGatedIngestion('worker_dat_sync', async () => {
            const datRes = await syncWorkerDats(env, { mode: 'retro' });
            return {
              summary: `Worker DAT sync (retro): checked ${datRes.targetsChecked}, updated ${datRes.targetsUpdated}, +${datRes.addedCanonical} canonical, ${datRes.linkedReleases} linked (next cursor ${datRes.retroCursor})`,
              details: datRes,
            };
          });
          break;
        case 15:
          await runGatedIngestion('amiibo_catalog', async () => {
            const res = await syncWorkerAmiiboCatalog(env);
            await recomputeCatalogCoverageStats(env).catch((err) => {
              console.warn(
                '[WorkerCron] Failed to refresh catalog_coverage_stats:',
                err,
              );
            });
            return {
              summary: res.hashMatch
                ? 'AmiiboAPI catalog unchanged (0 writes); refreshed coverage snapshot'
                : `Synced Amiibo catalog (+${res.addedCount} / ~${res.updatedCount}, ${res.writesUsed} writes)`,
              details: res,
            };
          });
          break;
      }

      // Paid tier runs 6 additional canonical_tailer slices per day (8x/day total: 02,05,08,10,14,17,20,22 UTC).
      // Free tier skips ingestion via runGatedIngestion at 10/22 UTC without emitting extra skipped logs on other hours.
      if (
        tier === 'paid' &&
        (utcHour === 2 ||
          utcHour === 5 ||
          utcHour === 8 ||
          utcHour === 14 ||
          utcHour === 17 ||
          utcHour === 20)
      ) {
        await runCanonicalTailerJob();
      }
    }

    // Rotating sweep of 1 ephemeral eBay price shard per tick (max 1-2 subrequests, 0 D1 writes)
    if (env.BACKUP_BUCKET && typeof env.BACKUP_BUCKET.get === 'function') {
      const shardToSweep =
        Math.floor(scheduledMs / 3_600_000) % PRICE_CACHE_SHARD_COUNT;
      await purgeSingleExpiredPriceShard(env, shardToSweep).catch((err) => {
        console.warn(
          `[WorkerCron] Failed to sweep expired eBay price shard ${shardToSweep}:`,
          err,
        );
      });
    }
  },
};

interface CatalogRetailLookupEntry {
  stable_id: number;
  title: string;
  platform_id: number;
  igdb_id?: number | null;
  retail_url?: string | null;
  barcode?: string | null;
}

/**
 * Indexes existing and newly ingested catalog rows per platform across URL,
 * exact/numeral-normalized titles, edition-stripped canonical keys, IGDB IDs,
 * and barcodes so retail/boutique cron runs cannot re-ingest duplicates when
 * IGDB renames or numeral/pipe formatting diverges from the store feed.
 */
class PlatformCatalogDedupeIndex<T extends CatalogRetailLookupEntry> {
  private byPlatformUrl = new Map<string, T>();
  private byPlatformDirectKey = new Map<string, T[]>();
  private byPlatformLinkerKey = new Map<string, T[]>();
  private byPlatformLowerTitle = new Map<string, T>();
  private byPlatformIgdb = new Map<string, T>();
  private igdbKeys = new Set<string>();
  private barcodes = new Set<string>();

  constructor(entries: Iterable<T> = []) {
    for (const entry of entries) {
      this.register(entry);
    }
  }

  private normalizeUrl(url?: string | null): string {
    return (url || '').trim().toLowerCase();
  }

  private addToKeyBucket(
    map: Map<string, T[]>,
    platformId: number,
    key: string,
    entry: T,
  ): void {
    if (!key) return;
    const mapKey = `${platformId}::${key}`;
    let list = map.get(mapKey);
    if (!list) {
      list = [];
      map.set(mapKey, list);
    }
    if (!list.some((item) => item.stable_id === entry.stable_id)) {
      list.push(entry);
    }
  }

  private getDirectKeys(title: string): string[] {
    const trimmed = (title || '').trim();
    if (!trimmed) return [];
    const exact = normalizeTitleForMatching(trimmed);
    // Safe regex boundary: abbreviates full word `volume` -> `vol` when indexing catalog lookup keys.
    const numeralVol = normalizeTitleForMatching(
      normalizeSafeSequelNumerals(trimmed.replace(/\bvolume\b/gi, 'vol')),
    );
    const keys: string[] = [];
    if (exact) keys.push(exact);
    if (numeralVol && numeralVol !== exact) keys.push(numeralVol);
    return keys;
  }

  register(entry: T): void {
    const pid = entry.platform_id;
    const normUrl = this.normalizeUrl(entry.retail_url);
    if (normUrl) {
      const urlKey = `${pid}::${normUrl}`;
      if (!this.byPlatformUrl.has(urlKey)) {
        this.byPlatformUrl.set(urlKey, entry);
      }
    }
    const lowerTitle = (entry.title || '').trim().toLowerCase();
    if (lowerTitle) {
      const lowerKey = `${pid}::${lowerTitle}`;
      if (!this.byPlatformLowerTitle.has(lowerKey)) {
        this.byPlatformLowerTitle.set(lowerKey, entry);
      }
    }
    for (const directKey of this.getDirectKeys(entry.title)) {
      this.addToKeyBucket(this.byPlatformDirectKey, pid, directKey, entry);
    }
    for (const linkerKey of buildCanonicalLinkerMatchKeys(entry.title)) {
      this.addToKeyBucket(this.byPlatformLinkerKey, pid, linkerKey, entry);
    }
    if (entry.igdb_id && Number(entry.igdb_id) > 0) {
      const igdbKey = `${pid}::${entry.igdb_id}`;
      this.igdbKeys.add(igdbKey);
      if (!this.byPlatformIgdb.has(igdbKey)) {
        this.byPlatformIgdb.set(igdbKey, entry);
      }
    }
    if (entry.barcode && entry.barcode.trim()) {
      this.barcodes.add(entry.barcode.trim());
    }
  }

  registerAliases(platformId: number, titles: string[], entry: T): void {
    for (const title of titles) {
      for (const directKey of this.getDirectKeys(title)) {
        this.addToKeyBucket(
          this.byPlatformDirectKey,
          platformId,
          directKey,
          entry,
        );
      }
      for (const linkerKey of buildCanonicalLinkerMatchKeys(title)) {
        this.addToKeyBucket(
          this.byPlatformLinkerKey,
          platformId,
          linkerKey,
          entry,
        );
      }
    }
  }

  findByUrl(platformId: number, url?: string | null): T | undefined {
    const normUrl = this.normalizeUrl(url);
    if (!normUrl) return undefined;
    return this.byPlatformUrl.get(`${platformId}::${normUrl}`);
  }

  findByTitle(platformId: number, title: string): T | undefined {
    if (!title) return undefined;
    // Pass 1: exact / Roman-Arabic numeral match before edition-stripped matches
    for (const directKey of this.getDirectKeys(title)) {
      const list = this.byPlatformDirectKey.get(`${platformId}::${directKey}`);
      if (!list) continue;
      for (const cand of list) {
        if (areCanonicalTitlesSequelCompatible(title, cand.title)) {
          return cand;
        }
      }
    }
    const lowerHit = this.byPlatformLowerTitle.get(
      `${platformId}::${title.trim().toLowerCase()}`,
    );
    if (lowerHit) return lowerHit;

    // Pass 2: edition-stripped canonical match keys (still sequel-guarded)
    for (const linkerKey of buildCanonicalLinkerMatchKeys(title)) {
      const list = this.byPlatformLinkerKey.get(`${platformId}::${linkerKey}`);
      if (!list) continue;
      for (const cand of list) {
        if (areCanonicalTitlesSequelCompatible(title, cand.title)) {
          return cand;
        }
      }
    }
    return undefined;
  }

  findMatch(
    platformId: number,
    title: string,
    url?: string | null,
  ): T | undefined {
    return (
      this.findByUrl(platformId, url) ?? this.findByTitle(platformId, title)
    );
  }

  hasIgdb(platformId: number, igdbId?: number | null): boolean {
    if (!igdbId || Number(igdbId) <= 0) return false;
    return this.igdbKeys.has(`${platformId}::${igdbId}`);
  }

  findByIgdb(platformId: number, igdbId?: number | null): T | undefined {
    if (!igdbId || Number(igdbId) <= 0) return undefined;
    return this.byPlatformIgdb.get(`${platformId}::${igdbId}`);
  }

  hasBarcode(barcode?: string | null): boolean {
    const trim = (barcode || '').trim();
    return Boolean(trim && this.barcodes.has(trim));
  }
}

function findIgdbWithRevisionSibling<T extends CatalogRetailLookupEntry>(
  catalogIndex: PlatformCatalogDedupeIndex<T>,
  platformId: number,
  igdbId?: number | null,
): T | undefined {
  const direct = catalogIndex.findByIgdb(platformId, igdbId);
  if (direct) return direct;
  const sibling = getHardwareRevisionSiblingPlatformId(platformId);
  return sibling !== null
    ? catalogIndex.findByIgdb(sibling, igdbId)
    : undefined;
}

async function handleMatchedCategoryAExistingBase(
  env: Env,
  params: {
    gameId: number;
    platformId: number;
    title: string;
    region?: string | null;
    variantLabel?: string | null;
    barcode?: string | null;
    publisher: string | null;
    retailStore?: string | null;
    source: 'retail_catalog' | 'lgn';
    retailUrl?: string | null;
    existingRetailUrl?: string | null;
    salePriceCents?: number | null;
    regularPriceCents?: number | null;
  },
): Promise<boolean> {
  const didVerify = await verifyExistingGameReleasesWithCanonical(env, {
    gameId: params.gameId,
    platformId: params.platformId,
    title: params.title,
    region: params.region ?? 'USA',
    variants: params.variantLabel ?? null,
    barcode: params.barcode ?? null,
    publisher: params.publisher,
    source: params.source,
  });
  if (!params.existingRetailUrl && params.retailUrl) {
    try {
      await env.DB.prepare(
        `UPDATE games
         SET retail_url = ?,
             retail_price = COALESCE(?, retail_price),
             retail_regular_price = COALESCE(?, retail_regular_price),
             retail_store = COALESCE(retail_store, ?),
             retail_updated_at = ?
         WHERE stable_id = ? AND retail_url IS NULL`,
      )
        .bind(
          params.retailUrl,
          params.salePriceCents ?? null,
          params.regularPriceCents ?? params.salePriceCents ?? null,
          params.retailStore ?? params.publisher ?? null,
          new Date().toISOString(),
          params.gameId,
        )
        .run();
    } catch {
      // Minimal schemas safeguard
    }
  }
  return didVerify;
}

function expandPlatformsWithRevisionSiblings(platformIds: number[]): number[] {
  const expanded = new Set<number>(platformIds);
  for (const pid of platformIds) {
    const sibling = getHardwareRevisionSiblingPlatformId(pid);
    if (sibling !== null) expanded.add(sibling);
  }
  return Array.from(expanded);
}

function findMatchWithRevisionSibling<T extends CatalogRetailLookupEntry>(
  catalogIndex: PlatformCatalogDedupeIndex<T>,
  platformId: number,
  title: string,
  url?: string | null,
): T | undefined {
  const direct = catalogIndex.findMatch(platformId, title, url);
  if (direct) return direct;
  const sibling = getHardwareRevisionSiblingPlatformId(platformId);
  if (sibling !== null) {
    return catalogIndex.findMatch(sibling, title, url);
  }
  return undefined;
}

async function verifyExistingGameReleasesWithCanonical(
  env: Env,
  params: {
    gameId: number;
    platformId: number;
    title: string;
    region?: string | null;
    variants?: string | null;
    barcode?: string | null;
    publisher: string | null;
    source: 'retail_catalog' | 'lgn';
  },
): Promise<boolean> {
  try {
    const relRes = await env.DB.prepare(
      `SELECT id, region, canonical_release_id, verified_source, variants, rom_name, rom_crc, serial_code
       FROM game_releases
       WHERE game_id = ?`,
    )
      .bind(params.gameId)
      .all<{
        id: string;
        region: string | null;
        canonical_release_id: number | null;
        verified_source: string | null;
        variants: string | null;
        rom_name: string | null;
        rom_crc: string | null;
        serial_code: string | null;
      }>();
    const existingRels = relRes.results || [];
    const targetRegion = (params.region || 'USA').trim() || 'USA';
    const explicitEditionVariant =
      params.variants &&
      params.variants.trim() &&
      // Safe regex boundary: checks closed "Standard" placeholder label vs real special edition names.
      !/^standard(?:\s+(?:edition|physical))?$/i.test(params.variants.trim())
        ? params.variants.trim()
        : null;
    const unverified = existingRels.filter(
      (r) => r.canonical_release_id == null && !r.verified_source,
    );
    const matchingUnverified = unverified.filter((r) =>
      regionsOverlap(r.region, targetRegion),
    );
    const targets =
      matchingUnverified.length > 0 ? matchingUnverified : unverified;

    if (targets.length > 0) {
      const effectiveVariants = isStorefrontExistenceSource(params.source)
        ? null
        : (params.variants ?? null);

      const canonicalRef = await ensureCanonicalReleaseForRetailOrBoutique(
        env,
        {
          platformId: params.platformId,
          rawTitle: params.title,
          region: targetRegion,
          variants: effectiveVariants,
          barcode: params.barcode ?? null,
          publisher: params.publisher,
          source: params.source,
        },
      );
      if (!canonicalRef?.id) return false;

      const stmts = targets.map((r) =>
        env.DB.prepare(
          `UPDATE game_releases
           SET canonical_release_id = ?,
               verified_source = ?,
               canonical_title = COALESCE(canonical_title, ?),
               publisher = COALESCE(publisher, ?),
               variants = COALESCE(variants, ?),
               barcode = COALESCE(barcode, ?)
           WHERE id = ?
             AND canonical_release_id IS NULL
             AND verified_source IS NULL`,
        ).bind(
          canonicalRef.id,
          canonicalRef.source,
          canonicalRef.rawTitle,
          canonicalRef.publisher,
          effectiveVariants,
          params.barcode ?? null,
          r.id,
        ),
      );
      if (stmts.length > 0) {
        await env.DB.batch(stmts);
        return true;
      }
      return false;
    }

    // When a matched base game already has a verified release, still materialize genuinely
    // distinct special editions discovered via storefront listings unless already covered.
    if (!explicitEditionVariant) return false;
    const candidateSig = {
      region: targetRegion,
      variants: explicitEditionVariant,
      rom_name: null,
      rom_crc: null,
      serial_code: null,
    };
    if (
      existingRels.some((er) =>
        isExistingReleaseCoveringCandidate(er, candidateSig, params.title),
      ) ||
      isVariantRedundantWithTitleOrMedia(explicitEditionVariant, {
        gameTitle: params.title,
      })
    ) {
      return false;
    }

    const editionTitle = `${params.title} - ${explicitEditionVariant}`;
    const canonicalRef = await ensureCanonicalReleaseForRetailOrBoutique(env, {
      platformId: params.platformId,
      rawTitle: editionTitle,
      region: targetRegion,
      variants: explicitEditionVariant,
      barcode: params.barcode ?? null,
      publisher: params.publisher,
      source: params.source,
    });
    const usedIds = new Set(existingRels.map((r) => r.id));
    const usedCanonIds = new Set(
      existingRels
        .map((r) => r.canonical_release_id)
        .filter((id): id is number => id != null),
    );
    const linkedCanonId =
      canonicalRef?.id && !usedCanonIds.has(canonicalRef.id)
        ? canonicalRef.id
        : null;
    if (!linkedCanonId) return false;
    const heldElsewhere = await env.DB.prepare(
      'SELECT 1 AS held FROM game_releases WHERE canonical_release_id = ? LIMIT 1',
    )
      .bind(linkedCanonId)
      .first<{ held: number }>();
    if (heldElsewhere) return false;
    const newRelId = nextSequentialReleaseId(params.gameId, usedIds);
    await env.DB.prepare(
      `INSERT INTO game_releases (
         id, game_id, region, variants, canonical_release_id,
         verified_source, canonical_title, publisher, barcode
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
      .bind(
        newRelId,
        params.gameId,
        targetRegion,
        explicitEditionVariant,
        linkedCanonId,
        canonicalRef?.source ?? params.source,
        canonicalRef?.rawTitle ?? editionTitle,
        canonicalRef?.publisher ?? params.publisher,
        params.barcode ?? null,
      )
      .run();
    return true;
  } catch {
    // Graceful no-op in minimal test schemas
  }
  return false;
}

async function resolveComboConstituentTitlesForPlatform(
  env: Env,
  platformId: number,
  rawTitle: string,
): Promise<string[]> {
  // Safe regex boundary: fast guard skipping DB title load unless combo separator chars (+, /, &, and) exist.
  if (!/[+/&]|\band\b/i.test(rawTitle)) {
    return parseComboCartConstituentTitles(rawTitle);
  }
  try {
    const platGamesRes = await env.DB.prepare(
      'SELECT title FROM games WHERE platform_id = ?',
    )
      .bind(platformId)
      .all<{ title: string }>();
    const platNormTitles = new Set(
      (platGamesRes.results || [])
        .map((r) => normalizeTitleForMatching(r.title))
        .filter(Boolean),
    );
    if (platNormTitles.size > 0) {
      const entityMatched = parseComboCartConstituentTitles(rawTitle, {
        hasStandaloneGame: (cand) =>
          platNormTitles.has(normalizeTitleForMatching(cand)),
      });
      if (entityMatched.length >= 2) {
        return entityMatched;
      }
      // If an un-wrapped `+` / `&` string was already rejected by `hasStandaloneGame` (e.g. "Base + Booster Course Pass"),
      // do not bypass entity verification by falling back to unverified splitting when constituents fail lookup.
      const unverifiedSplit = parseComboCartConstituentTitles(rawTitle);
      if (
        unverifiedSplit.length >= 2 &&
        platNormTitles.has(normalizeTitleForMatching(unverifiedSplit[0])) &&
        !platNormTitles.has(
          normalizeTitleForMatching(
            unverifiedSplit[unverifiedSplit.length - 1],
          ),
        ) &&
        // Safe regex boundary: distinguishes literal spaced " + " separator when entity verification rejected Base+DLC splits.
        /\s+\+\s+/.test(rawTitle)
      ) {
        return [];
      }
    }
  } catch {
    // Graceful fallback on minimal test schemas
  }
  return parseComboCartConstituentTitles(rawTitle);
}

export async function resolveTier4PositiveIdentity(
  env: Env,
  params: {
    igdbMeta: IgdbGameMeta | null;
    rawTitle: string;
    platformId: number;
    platIgdbId: number | null;
    platLaunchDate?: string | null;
    region?: string | null;
  },
): Promise<{
  igdbMeta: IgdbGameMeta | null;
  comboConstituentsJson: string | null;
} | null> {
  if (params.igdbMeta?.igdb_id && params.igdbMeta.igdb_id > 0) {
    return { igdbMeta: params.igdbMeta, comboConstituentsJson: null };
  }
  const constituentTitles = await resolveComboConstituentTitlesForPlatform(
    env,
    params.platformId,
    params.rawTitle,
  );
  if (constituentTitles.length >= 2) {
    const constituents = await resolveComboCartConstituentsFromDbOrIgdb(
      env,
      {
        stable_id: 0,
        platform_id: params.platformId,
        region: params.region ?? 'USA',
      },
      {
        id: params.platformId,
        igdbId: params.platIgdbId,
        launchDate: params.platLaunchDate ?? null,
      },
      constituentTitles,
    );
    if (constituents.length >= 2) {
      return {
        igdbMeta: null,
        comboConstituentsJson: JSON.stringify({
          constituent_games: constituents,
        }),
      };
    }
  }
  return null;
}

/**
 * Synchronizes active physical video game sales from VGP and PNP Games
 * directly into Cloudflare D1 within Free Tier subrequest limits.
 */
export async function syncWorkerRetailDeals(env: Env): Promise<{
  matchedCount: number;
  totalDeals: number;
  sources?: { vgp: number; pnp: number };
  notifications?: { dispatchedCount: number; purgedCount: number };
}> {
  const { deals, sources, sourceStatus } = await fetchAllRetailDeals({
    fetchFn: fetch,
    maxVgpPages: 6,
    maxPnpPages: 8,
  });

  if (deals.length === 0) {
    return { matchedCount: 0, totalDeals: 0, sources };
  }

  const vgpOk = sourceStatus?.vgpOk ?? true;
  const pnpOk = sourceStatus?.pnpOk ?? true;
  const vgpToysOk = sourceStatus?.vgpToysOk ?? vgpOk;
  const pnpToysOk = sourceStatus?.pnpToysOk ?? pnpOk;

  const targetPlatforms = expandPlatformsWithRevisionSiblings(
    Array.from(
      new Set(
        deals
          .filter((d) => d.categoryHint !== 'toy')
          .map((d) => resolveRetailPlatformId(d.platform, d.name))
          .filter((id): id is number => typeof id === 'number' && id > 0),
      ),
    ),
  );

  let candidates: Array<
    CandidateGame & {
      id: string;
      igdb_id?: number | null;
      retail_url?: string | null;
      needs_canonical_verify?: number;
    }
  > = [];
  if (targetPlatforms.length > 0) {
    const placeholders = targetPlatforms.map(() => '?').join(', ');
    try {
      const candidateRows = await env.DB.prepare(
        `SELECT g.stable_id, g.id, g.title, g.platform_id, g.igdb_id, g.retail_url, 0 as ownership_status, COALESCE(r.barcode, g.barcode) as barcode,
                CASE WHEN EXISTS (SELECT 1 FROM game_releases gr WHERE gr.game_id = g.stable_id AND gr.canonical_release_id IS NULL AND gr.verified_source IS NULL) THEN 1 ELSE 0 END AS needs_canonical_verify
         FROM games g
         LEFT JOIN game_releases r ON r.game_id = g.stable_id
         WHERE g.platform_id IN (${placeholders})`,
      )
        .bind(...targetPlatforms)
        .all<{
          stable_id: number;
          id: string;
          title: string;
          platform_id: number;
          igdb_id: number | null;
          retail_url: string | null;
          ownership_status: number;
          barcode: string | null;
          needs_canonical_verify: number;
        }>();
      candidates = candidateRows.results || [];
    } catch {
      const candidateRows = await env.DB.prepare(
        `SELECT g.stable_id, g.id, g.title, g.platform_id, g.igdb_id, g.retail_url, 0 as ownership_status, COALESCE(r.barcode, g.barcode) as barcode
         FROM games g
         LEFT JOIN game_releases r ON r.game_id = g.stable_id
         WHERE g.platform_id IN (${placeholders})`,
      )
        .bind(...targetPlatforms)
        .all<{
          stable_id: number;
          id: string;
          title: string;
          platform_id: number;
          igdb_id: number | null;
          retail_url: string | null;
          ownership_status: number;
          barcode: string | null;
        }>();
      candidates = candidateRows.results || [];
    }
  }

  const candidateLookup = new Map<
    number,
    { id: string; title: string; platform_id: number; ownership_status: number }
  >();
  const candidateMetaById = new Map<
    number,
    {
      title: string;
      platform_id: number;
      needsVerify: boolean;
    }
  >();
  for (const c of candidates) {
    if (!candidateLookup.has(c.stable_id)) {
      candidateLookup.set(c.stable_id, {
        id: c.id,
        title: c.title,
        platform_id: c.platform_id,
        ownership_status: 0,
      });
      candidateMetaById.set(c.stable_id, {
        title: c.title,
        platform_id: c.platform_id,
        needsVerify: Number(c.needs_canonical_verify || 0) === 1,
      });
    }
  }
  const catalogIndex = new PlatformCatalogDedupeIndex(candidates);

  const matchedDealItems = new Set<RetailDealItem>();
  const bestDealByGame = new Map<number, RetailDealItem>();
  let verifiedMatchedDeals = false;
  for (const deal of deals) {
    if (
      deal.categoryHint !== 'toy' &&
      isNonGameRetailTitle(
        deal.name,
        deal.productType,
        deal.tags?.join(' '),
        deal,
      )
    ) {
      continue;
    }
    let stableId = matchRetailGameProduct(deal, candidates);
    if (stableId === null && deal.categoryHint !== 'toy') {
      const pid = resolveRetailPlatformId(deal.platform, deal.name);
      const cleanedDeal = cleanRetailTitle(deal.name);
      if (pid && cleanedDeal) {
        stableId =
          findMatchWithRevisionSibling(catalogIndex, pid, cleanedDeal, deal.url)
            ?.stable_id ?? null;
      }
    }
    if (stableId !== null) {
      matchedDealItems.add(deal);
      const meta = candidateMetaById.get(stableId);
      const dealEditionVariant = extractPhysicalEditionForVariant(
        cleanRetailTitle(deal.name),
      ).edition;
      if (meta && (meta.needsVerify || dealEditionVariant)) {
        const didVerify = await verifyExistingGameReleasesWithCanonical(env, {
          gameId: stableId,
          platformId: meta.platform_id,
          title: meta.title,
          region: 'USA',
          variants: dealEditionVariant ?? null,
          barcode: parseValidGtinBarcode(deal.upc),
          publisher: resolveStorefrontPublisher({
            store: deal.store,
            manufacturer: deal.manufacturer,
          }),
          source: 'retail_catalog',
        });
        meta.needsVerify = false;
        if (didVerify) verifiedMatchedDeals = true;
      }
      if (deal.onSale) {
        const existing = bestDealByGame.get(stableId);
        if (!existing || deal.salePrice < existing.salePrice) {
          bestDealByGame.set(stableId, deal);
        }
      }
    }
  }

  let toyCandidates: CandidateToy[] = [];
  let prevToyRetailRows: Array<{ id: string }> = [];
  const unhealthyToyById = new Map<
    string,
    { retail_price: number | null; retail_on_sale: number | null }
  >();
  try {
    const toyRows = await env.DB.prepare(
      `SELECT id, name, line, series, type, region FROM toys`,
    ).all<CandidateToy>();
    toyCandidates = toyRows.results || [];

    const healthyToyStores: string[] = [];
    const unhealthyToyStores: string[] = [];
    if (vgpToysOk) healthyToyStores.push('VGP');
    else unhealthyToyStores.push('VGP');
    if (pnpToysOk) healthyToyStores.push('PNP Games');
    else unhealthyToyStores.push('PNP Games');

    if (healthyToyStores.length > 0) {
      const ph = healthyToyStores.map(() => '?').join(', ');
      const prevToys = await env.DB.prepare(
        `SELECT id FROM toys WHERE retail_store IN (${ph}) AND (retail_on_sale != 0 OR retail_price IS NOT NULL OR retail_url IS NOT NULL)`,
      )
        .bind(...healthyToyStores)
        .all<{ id: string }>();
      prevToyRetailRows = prevToys.results || [];
    }
    if (unhealthyToyStores.length > 0) {
      const ph = unhealthyToyStores.map(() => '?').join(', ');
      const prevUnhealthy = await env.DB.prepare(
        `SELECT id, retail_price, retail_on_sale FROM toys WHERE retail_store IN (${ph}) AND (retail_on_sale != 0 OR retail_price IS NOT NULL OR retail_url IS NOT NULL)`,
      )
        .bind(...unhealthyToyStores)
        .all<{
          id: string;
          retail_price: number | null;
          retail_on_sale: number | null;
        }>();
      for (const row of prevUnhealthy.results || []) {
        unhealthyToyById.set(row.id, row);
      }
    }
  } catch {
    // Toys table or retail columns may not exist in minimal test schemas
  }

  const bestItemByToy = new Map<string, RetailDealItem>();
  if (toyCandidates.length > 0) {
    for (const item of deals) {
      const toyId = matchRetailToyProduct(item, toyCandidates);
      if (toyId !== null) {
        matchedDealItems.add(item);
        const existing = bestItemByToy.get(toyId);
        if (
          !existing ||
          (item.onSale && !existing.onSale) ||
          (item.onSale === existing.onSale &&
            item.salePrice < existing.salePrice)
        ) {
          bestItemByToy.set(toyId, item);
        }
      }
    }
  }
  for (const [toyId, item] of Array.from(bestItemByToy.entries())) {
    const prevUnhealthy = unhealthyToyById.get(toyId);
    if (
      prevUnhealthy &&
      prevUnhealthy.retail_price != null &&
      Math.round(item.salePrice * 100) >= prevUnhealthy.retail_price
    ) {
      bestItemByToy.delete(toyId);
    }
  }

  // Track previously active retail sales so we only expire healthy stores whose deals actually ended
  const prevSaleRows = await env.DB.prepare(
    `SELECT stable_id, retail_store, retail_price FROM games WHERE retail_store IN ('VGP', 'PNP Games') AND retail_on_sale != 0`,
  ).all<{
    stable_id: number;
    retail_store: string | null;
    retail_price: number | null;
  }>();

  const expiredSaleIds: number[] = [];
  for (const prev of prevSaleRows.results || []) {
    const storeHealthy =
      (prev.retail_store === 'VGP' && vgpOk) ||
      (prev.retail_store === 'PNP Games' && pnpOk);
    if (!storeHealthy) {
      const replacement = bestDealByGame.get(prev.stable_id);
      if (
        replacement &&
        prev.retail_price != null &&
        Math.round(replacement.salePrice * 100) >= prev.retail_price
      ) {
        bestDealByGame.delete(prev.stable_id);
      }
      continue;
    }
    if (!bestDealByGame.has(prev.stable_id)) {
      expiredSaleIds.push(prev.stable_id);
    }
  }

  const statements: D1PreparedStatement[] = [];
  const nowIso = new Date().toISOString();

  for (const [stableId, deal] of bestDealByGame.entries()) {
    const salePriceCents = Math.round(deal.salePrice * 100);
    const regularPriceCents = Math.round(deal.regularPrice * 100);
    const discountPct = Math.round(Number(deal.percentSavings) || 0);

    statements.push(
      env.DB.prepare(
        `UPDATE games
         SET retail_price = ?,
             retail_regular_price = ?,
             retail_discount_pct = ?,
             retail_on_sale = 1,
             retail_store = ?,
             retail_url = ?,
             retail_updated_at = ?
         WHERE stable_id = ?
           AND (retail_on_sale IS NOT 1 OR retail_price IS NOT ? OR retail_regular_price IS NOT ? OR retail_discount_pct IS NOT ? OR retail_store IS NOT ? OR retail_url IS NOT ?)`,
      ).bind(
        salePriceCents,
        regularPriceCents,
        discountPct,
        deal.store,
        deal.url,
        nowIso,
        stableId,
        salePriceCents,
        regularPriceCents,
        discountPct,
        deal.store,
        deal.url,
      ),
    );
  }

  if (expiredSaleIds.length > 0) {
    const EXP_CHUNK = 80;
    for (let i = 0; i < expiredSaleIds.length; i += EXP_CHUNK) {
      const slice = expiredSaleIds.slice(i, i + EXP_CHUNK);
      statements.push(
        env.DB.prepare(
          `UPDATE games
           SET retail_on_sale = 0,
               retail_price = COALESCE(retail_regular_price, retail_price),
               retail_discount_pct = 0
           WHERE stable_id IN (${slice.map(() => '?').join(',')}) AND retail_on_sale != 0`,
        ).bind(...slice),
      );
    }
  }

  for (const [toyId, item] of bestItemByToy.entries()) {
    const salePriceCents = Math.round(item.salePrice * 100);
    const regularPriceCents = Math.round(item.regularPrice * 100);
    const discountPct = item.onSale
      ? Math.round(Number(item.percentSavings) || 0)
      : 0;
    const onSaleInt = item.onSale && discountPct > 0 ? 1 : 0;

    statements.push(
      env.DB.prepare(
        `UPDATE toys
         SET retail_price = ?,
             retail_regular_price = ?,
             retail_discount_pct = ?,
             retail_on_sale = ?,
             retail_store = ?,
             retail_url = ?,
             retail_updated_at = ?
         WHERE id = ?
           AND (retail_on_sale IS NOT ? OR retail_price IS NOT ? OR retail_regular_price IS NOT ? OR retail_discount_pct IS NOT ? OR retail_store IS NOT ? OR retail_url IS NOT ?)`,
      ).bind(
        salePriceCents,
        regularPriceCents,
        discountPct,
        onSaleInt,
        item.store,
        item.url,
        nowIso,
        toyId,
        onSaleInt,
        salePriceCents,
        regularPriceCents,
        discountPct,
        item.store,
        item.url,
      ),
    );
  }

  const expiredToyIds = prevToyRetailRows
    .map((r) => r.id)
    .filter((id) => !bestItemByToy.has(id));
  if (expiredToyIds.length > 0) {
    const EXP_CHUNK = 80;
    for (let i = 0; i < expiredToyIds.length; i += EXP_CHUNK) {
      const slice = expiredToyIds.slice(i, i + EXP_CHUNK);
      statements.push(
        env.DB.prepare(
          `UPDATE toys
           SET retail_on_sale = 0,
               retail_price = NULL,
               retail_regular_price = NULL,
               retail_discount_pct = 0,
               retail_store = NULL,
               retail_url = NULL
           WHERE id IN (${slice.map(() => '?').join(',')})
             AND (retail_on_sale != 0 OR retail_price IS NOT NULL OR retail_url IS NOT NULL)`,
        ).bind(...slice),
      );
    }
  }

  if (statements.length > 0) {
    const CHUNK_SIZE = 100;
    for (let i = 0; i < statements.length; i += CHUNK_SIZE) {
      const chunk = statements.slice(i, i + CHUNK_SIZE);
      await env.DB.batch(chunk);
    }
  }

  if (bestItemByToy.size > 0 || expiredToyIds.length > 0) {
    await invalidateToysCatalogChunk(env);
  }

  // Auto-ingest unmatched physical retail games (requiring positive IGDB or >=2 combo constituent identity)
  let retailIngestedCount = 0;
  try {
    const RETAIL_AUTO_INGEST_CAP = 15;
    const retailIngestMap = new Map<
      string,
      {
        deal: RetailDealItem;
        platformId: number;
        cleanedTitle: string;
        normTitle: string;
        upcTrim: string;
      }
    >();

    for (const item of deals) {
      if (
        matchedDealItems.has(item) ||
        item.categoryHint === 'toy' ||
        isNonGameRetailTitle(item.name, item.productType)
      ) {
        continue;
      }
      const platformId = resolveRetailPlatformId(item.platform, item.name);
      if (!platformId || platformId <= 0) continue;
      const cleanedTitle = cleanRetailTitle(item.name);
      if (
        !cleanedTitle ||
        cleanedTitle.length < 2 ||
        isNonGameRetailTitle(cleanedTitle, item.productType)
      ) {
        continue;
      }
      const normTitle = normalizeTitleForMatching(cleanedTitle);
      if (!normTitle) continue;
      const dedupeKey = `${platformId}::${normTitle}`;
      if (
        retailIngestMap.has(dedupeKey) ||
        findMatchWithRevisionSibling(
          catalogIndex,
          platformId,
          cleanedTitle,
          item.url,
        )
      ) {
        continue;
      }
      const upcTrim = (item.upc || '').trim();
      if (upcTrim && catalogIndex.hasBarcode(upcTrim)) continue;

      retailIngestMap.set(dedupeKey, {
        deal: item,
        platformId,
        cleanedTitle,
        normTitle,
        upcTrim,
      });
      if (retailIngestMap.size >= RETAIL_AUTO_INGEST_CAP) break;
    }

    if (retailIngestMap.size > 0) {
      const { byId: platformById } = await loadPlatformLookupMaps(env);
      const igdbLookupItems = Array.from(retailIngestMap.entries())
        .map(([key, entry]) => ({
          key,
          title: entry.cleanedTitle,
          normalizedTitle: entry.normTitle,
          igdbPlatformId: platformById.get(entry.platformId)?.igdbId ?? null,
          trackerPlatformId: entry.platformId,
          platformLaunchDate:
            platformById.get(entry.platformId)?.launchDate ?? null,
        }))
        .filter((i) => i.igdbPlatformId && i.igdbPlatformId > 0);
      const igdbMetaMap =
        igdbLookupItems.length > 0
          ? await fetchIgdbMetadataForTitles(env, igdbLookupItems)
          : new Map<string, IgdbGameMeta>();

      const usedSlugs = new Set<string>();
      const retailIngestedForRules: Array<{
        stableId: number;
        platformId: number;
        igdbId?: number | null;
        canonicalSeries?: string | null;
        seriesTrackable?: boolean;
        title?: string;
        platformName?: string | null;
        gameSlug?: string;
        releases: Array<{ id: string; region: string | null }>;
      }> = [];

      for (const [key, entry] of retailIngestMap.entries()) {
        const platInfo = platformById.get(entry.platformId);
        const identity = await resolveTier4PositiveIdentity(env, {
          igdbMeta: igdbMetaMap.get(key) ?? null,
          rawTitle: entry.deal.name || entry.cleanedTitle,
          platformId: entry.platformId,
          platIgdbId: platInfo?.igdbId ?? null,
          platLaunchDate: platInfo?.launchDate ?? null,
          region: 'USA',
        });
        if (!identity) continue;
        const igdbMeta = identity.igdbMeta;
        const validBarcode = parseValidGtinBarcode(entry.upcTrim);
        const existingByIgdb = igdbMeta?.igdb_id
          ? findIgdbWithRevisionSibling(
              catalogIndex,
              entry.platformId,
              igdbMeta.igdb_id,
            )
          : undefined;
        const editionVariantLabel =
          igdbMeta?.resolved_variant_label ||
          extractPhysicalEditionForVariant(entry.cleanedTitle).edition ||
          null;
        const dealPublisher = resolveStorefrontPublisher({
          store: entry.deal.store,
          manufacturer: entry.deal.manufacturer,
        });
        if (existingByIgdb) {
          if (editionVariantLabel || !existingByIgdb.retail_url) {
            const saleCents = Number.isFinite(entry.deal.salePrice)
              ? Math.round(entry.deal.salePrice * 100)
              : null;
            const regCents = Number.isFinite(entry.deal.regularPrice)
              ? Math.round(entry.deal.regularPrice * 100)
              : saleCents;
            if (
              await handleMatchedCategoryAExistingBase(env, {
                gameId: existingByIgdb.stable_id,
                platformId: existingByIgdb.platform_id,
                title: existingByIgdb.title,
                region: 'USA',
                variantLabel: editionVariantLabel,
                barcode: validBarcode,
                publisher: dealPublisher,
                retailStore: entry.deal.store,
                source: 'retail_catalog',
                retailUrl: entry.deal.url,
                existingRetailUrl: existingByIgdb.retail_url,
                salePriceCents: saleCents,
                regularPriceCents: regCents,
              })
            ) {
              verifiedMatchedDeals = true;
            }
          }
          continue;
        }

        const canonicalTitle = resolveCanonicalDisplayTitle(
          entry.cleanedTitle,
          igdbMeta?.name,
        );
        if (
          findMatchWithRevisionSibling(
            catalogIndex,
            entry.platformId,
            canonicalTitle,
            entry.deal.url,
          ) ||
          findMatchWithRevisionSibling(
            catalogIndex,
            entry.platformId,
            entry.cleanedTitle,
            entry.deal.url,
          )
        ) {
          continue;
        }
        const canonicalSeries = computeGameCanonicalSeries({
          title: canonicalTitle,
          collections: igdbMeta?.collections ?? undefined,
          franchises: igdbMeta?.franchises ?? undefined,
          collectionsList: igdbMeta?.collections_list,
          franchisesList: igdbMeta?.franchises_list,
          metadata_json: igdbMeta?.metadata_json ?? null,
        });
        const salePriceCents = Number.isFinite(entry.deal.salePrice)
          ? Math.round(entry.deal.salePrice * 100)
          : null;
        const regularPriceCents = Number.isFinite(entry.deal.regularPrice)
          ? Math.round(entry.deal.regularPrice * 100)
          : salePriceCents;
        const discountPct = entry.deal.onSale
          ? Math.round(Number(entry.deal.percentSavings) || 0)
          : 0;
        const onSaleInt = entry.deal.onSale && discountPct > 0 ? 1 : 0;
        const canonicalRef = await ensureCanonicalReleaseForRetailOrBoutique(
          env,
          {
            platformId: entry.platformId,
            rawTitle: canonicalTitle,
            region: 'USA',
            variants: null,
            barcode: validBarcode,
            publisher: dealPublisher,
            source: 'retail_catalog',
          },
        );
        if (!canonicalRef?.id) continue;

        const inserted = await insertCatalogGameWithReleases(env, {
          title: canonicalTitle,
          platformId: entry.platformId,
          platformSlugHint: platInfo?.displayName || platInfo?.name,
          region: 'USA',
          canonicalSeries,
          barcode: validBarcode,
          igdbMeta,
          retailPriceCents: salePriceCents,
          retailRegularPriceCents: regularPriceCents,
          retailDiscountPct: discountPct,
          retailOnSale: onSaleInt,
          retailStore: entry.deal.store,
          retailUrl: entry.deal.url,
          retailUpdatedAt: nowIso,
          usedSlugs,
          releases: [
            {
              slugSuffix: validBarcode || 'usa',
              region: 'USA',
              variants: null,
              barcode: validBarcode,
              canonicalReleaseId: canonicalRef?.id ?? null,
              verifiedSource: canonicalRef?.source ?? null,
              canonicalTitle: canonicalRef?.rawTitle ?? null,
              publisher: canonicalRef?.publisher ?? null,
            },
          ],
        });
        if (!inserted) continue;
        if (!igdbMeta?.igdb_id && identity.comboConstituentsJson) {
          const mergedComboMeta = mergeMetadataJsonFields(
            igdbMeta?.metadata_json ?? null,
            {
              constituentGames: (() => {
                try {
                  return JSON.parse(identity.comboConstituentsJson)
                    .constituent_games;
                } catch {
                  return null;
                }
              })(),
            },
          );
          await env.DB.prepare(
            'UPDATE games SET metadata_json = ? WHERE stable_id = ?',
          )
            .bind(
              mergedComboMeta ?? identity.comboConstituentsJson,
              inserted.stableId,
            )
            .run();
        }

        const registeredEntry = {
          stable_id: inserted.stableId,
          id: inserted.gameSlug,
          title: canonicalTitle,
          platform_id: entry.platformId,
          igdb_id: igdbMeta?.igdb_id ?? null,
          retail_url: entry.deal.url,
          barcode: validBarcode,
        };
        catalogIndex.register(registeredEntry);
        catalogIndex.registerAliases(
          entry.platformId,
          [entry.cleanedTitle],
          registeredEntry,
        );

        retailIngestedCount++;
        retailIngestedForRules.push({
          stableId: inserted.stableId,
          platformId: entry.platformId,
          igdbId: igdbMeta?.igdb_id ?? null,
          canonicalSeries,
          seriesTrackable: isSeriesTrackable({
            title: canonicalTitle,
            collections: igdbMeta?.collections,
            franchises: igdbMeta?.franchises,
          }),
          title: canonicalTitle,
          platformName: platInfo?.displayName || platInfo?.name || null,
          gameSlug: inserted.gameSlug || String(inserted.stableId),
          ...(inserted.existingReleaseIds
            ? {
                existingReleaseIds: inserted.existingReleaseIds,
                isExistingCatalogGame: true,
              }
            : {}),
          releases: inserted.insertedReleases,
        });
      }

      if (retailIngestedForRules.length > 0) {
        await evaluateTrackingRulesForNewGames(env, retailIngestedForRules, {
          notifySubscribers: true,
        });
        invalidateSeriesScanCache();
        await invalidateCatalogManifest(env);
        await markDbDirty(env);
      }
    }
    if (
      (verifiedMatchedDeals || statements.length > 0) &&
      retailIngestedCount === 0
    ) {
      await markCatalogChunksDirty(env);
      await markDbDirty(env);
    }
  } catch (retailIngestErr) {
    console.warn('[WorkerCron] Retail auto-ingestion failed:', retailIngestErr);
  }

  const RETAIL_DEALS_NOTIFIED_KEY = 'retail_deals_notified_v1';
  let notificationResult = { dispatchedCount: 0, purgedCount: 0 };
  if (bestDealByGame.size > 0 || expiredSaleIds.length > 0) {
    let prevNotifiedRaw: string | null | undefined = undefined;
    let hasSyncStateTable = true;
    try {
      const notifiedRow = await env.DB.prepare(
        `SELECT value FROM sync_state WHERE key = '${RETAIL_DEALS_NOTIFIED_KEY}'`,
      ).first<{ value: string }>();
      prevNotifiedRaw = notifiedRow?.value ?? null;
    } catch {
      hasSyncStateTable = false;
    }

    if (!hasSyncStateTable) {
      if (bestDealByGame.size > 0) {
        notificationResult = await dispatchDealPushNotifications(
          env,
          candidateLookup,
          bestDealByGame,
        );
      }
    } else if (prevNotifiedRaw === null) {
      // Seed active deal prices silently once both healthy feeds are present so
      // recovering wiped VGP deals or restarting never triggers a false alert storm.
      if (vgpOk && pnpOk && bestDealByGame.size > 0) {
        const seedMap: Record<string, number> = {};
        for (const [stableId, deal] of bestDealByGame.entries()) {
          seedMap[String(stableId)] = Math.round(deal.salePrice * 100);
        }
        await env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('${RETAIL_DEALS_NOTIFIED_KEY}', ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
        )
          .bind(JSON.stringify(seedMap))
          .run();
      }
    } else {
      let prevNotified: Record<string, number> = {};
      try {
        const parsed = JSON.parse(prevNotifiedRaw || '{}');
        if (parsed && typeof parsed === 'object') {
          prevNotified = parsed as Record<string, number>;
        }
      } catch {
        prevNotified = {};
      }
      const nextNotified: Record<string, number> = { ...prevNotified };
      for (const expiredId of expiredSaleIds) {
        delete nextNotified[String(expiredId)];
      }
      if (vgpOk && pnpOk) {
        for (const key of Object.keys(nextNotified)) {
          if (!bestDealByGame.has(Number(key))) {
            delete nextNotified[key];
          }
        }
      }
      const notifiableDealByGame = new Map<number, RetailDealItem>();
      for (const [stableId, deal] of bestDealByGame.entries()) {
        const cents = Math.round(deal.salePrice * 100);
        const prevCents = prevNotified[String(stableId)];
        if (prevCents === undefined || cents <= prevCents - 100) {
          notifiableDealByGame.set(stableId, deal);
          nextNotified[String(stableId)] = cents;
        } else if (cents > prevCents) {
          nextNotified[String(stableId)] = cents;
        }
      }
      if (notifiableDealByGame.size > 0) {
        notificationResult = await dispatchDealPushNotifications(
          env,
          candidateLookup,
          notifiableDealByGame,
        );
      }
      const nextJson = JSON.stringify(nextNotified);
      if (nextJson !== prevNotifiedRaw) {
        await env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('${RETAIL_DEALS_NOTIFIED_KEY}', ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
        )
          .bind(nextJson)
          .run();
      }
    }
  }

  return {
    matchedCount:
      bestDealByGame.size + bestItemByToy.size + retailIngestedCount,
    totalDeals: deals.length,
    sources,
    notifications: notificationResult,
  };
}

/**
 * Synchronizes newly listed mainstream pre-orders from VGP & PNP Games (category 13767).
 * Matches existing titles (filling missing release dates & retail pricing) and immediately
 * auto-ingests newly announced physical releases (with IGDB metadata when available).
 */
export async function syncWorkerRetailPreOrders(env: Env): Promise<{
  matchedCount: number;
  ingestedCount: number;
  totalPreOrders: number;
  sources: { vgp: number; pnp: number };
}> {
  const { preOrders, sources, sourceStatus } = await fetchAllRetailPreOrders({
    fetchFn: fetch,
    maxVgpPages: 2,
    maxPnpPages: 4,
  });

  if (preOrders.length === 0) {
    return { matchedCount: 0, ingestedCount: 0, totalPreOrders: 0, sources };
  }

  let currentHash = '';
  try {
    const sig = preOrders
      .map(
        (po) =>
          `${po.store}|${po.sku}|${po.name}|${po.platform ?? ''}|${po.releaseDate ?? ''}|${po.salePrice}`,
      )
      .sort()
      .join('||');
    const hashBuf = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(sig),
    );
    currentHash = Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const lastHash = await env.DB.prepare(
      "SELECT value FROM sync_state WHERE key = 'retail_preorders_hash'",
    ).first<{ value: string }>();
    if (lastHash?.value === currentHash) {
      return {
        matchedCount: 0,
        ingestedCount: 0,
        totalPreOrders: preOrders.length,
        sources,
      };
    }
  } catch {
    // Proceed cleanly in minimal test schemas
  }

  const targetPlatforms = expandPlatformsWithRevisionSiblings(
    Array.from(
      new Set(
        preOrders
          .map((po) => resolveRetailPlatformId(po.platform, po.name))
          .filter((id): id is number => typeof id === 'number' && id > 0),
      ),
    ),
  );
  if (targetPlatforms.length === 0) {
    return {
      matchedCount: 0,
      ingestedCount: 0,
      totalPreOrders: preOrders.length,
      sources,
    };
  }

  const placeholders = targetPlatforms.map(() => '?').join(', ');
  let candidates: Array<
    CandidateGame & {
      igdb_id?: number | null;
      retail_url?: string | null;
      release_date?: string | null;
      needs_canonical_verify?: number;
    }
  >;
  try {
    const candidateRows = await env.DB.prepare(
      `SELECT g.stable_id, g.id, g.title, g.platform_id, g.igdb_id, g.retail_url, COALESCE(r.barcode, g.barcode) as barcode,
              r.release_date,
              CASE WHEN EXISTS (SELECT 1 FROM game_releases gr WHERE gr.game_id = g.stable_id AND gr.canonical_release_id IS NULL AND gr.verified_source IS NULL) THEN 1 ELSE 0 END AS needs_canonical_verify
       FROM games g
       LEFT JOIN game_releases r ON r.game_id = g.stable_id
       WHERE g.platform_id IN (${placeholders})`,
    )
      .bind(...targetPlatforms)
      .all<
        CandidateGame & {
          igdb_id?: number | null;
          retail_url?: string | null;
          release_date?: string | null;
          needs_canonical_verify?: number;
        }
      >();
    candidates = candidateRows.results || [];
  } catch {
    const candidateRows = await env.DB.prepare(
      `SELECT g.stable_id, g.id, g.title, g.platform_id, g.igdb_id, g.retail_url, COALESCE(r.barcode, g.barcode) as barcode,
              r.release_date
       FROM games g
       LEFT JOIN game_releases r ON r.game_id = g.stable_id
       WHERE g.platform_id IN (${placeholders})`,
    )
      .bind(...targetPlatforms)
      .all<
        CandidateGame & {
          igdb_id?: number | null;
          retail_url?: string | null;
          release_date?: string | null;
        }
      >();
    candidates = candidateRows.results || [];
  }

  const candidateMetaById = new Map<
    number,
    { title: string; platform_id: number; needsVerify: boolean }
  >();
  const releaseDatesByGameId = new Map<number, Set<string>>();
  const uniqueCandidatesByPlatform = new Map<number, CandidateGame[]>();
  for (const c of candidates) {
    if (!candidateMetaById.has(c.stable_id)) {
      candidateMetaById.set(c.stable_id, {
        title: c.title,
        platform_id: c.platform_id,
        needsVerify: Number(c.needs_canonical_verify || 0) === 1,
      });
      const platList = uniqueCandidatesByPlatform.get(c.platform_id) || [];
      platList.push(c);
      uniqueCandidatesByPlatform.set(c.platform_id, platList);
    }
    if (c.release_date && c.release_date.trim()) {
      let dateSet = releaseDatesByGameId.get(c.stable_id);
      if (!dateSet) {
        dateSet = new Set<string>();
        releaseDatesByGameId.set(c.stable_id, dateSet);
      }
      dateSet.add(c.release_date.trim());
    }
  }
  const catalogIndex = new PlatformCatalogDedupeIndex(candidates);

  let matchedCount = 0;
  let verifiedMatchedPreOrder = false;
  const nowIso = new Date().toISOString();
  const updateStmts: D1PreparedStatement[] = [];
  const RETAIL_PREORDER_AUTO_INGEST_CAP = 15;
  const pendingIngest = new Map<
    string,
    {
      item: RetailDealItem;
      platformId: number;
      cleanedTitle: string;
      normTitle: string;
      upcTrim: string;
    }
  >();

  let cappedIngest = false;
  for (const po of preOrders) {
    if (isNonGameRetailTitle(po.name, po.productType, po.tags?.join(' '), po)) {
      continue;
    }
    const cleanedTitle = cleanRetailTitle(po.name);
    if (!cleanedTitle || cleanedTitle.length < 2) continue;
    const normTitle = normalizeTitleForMatching(cleanedTitle);
    const platformId = resolveRetailPlatformId(po.platform, po.name);

    let matchedId: number | null = null;
    if (platformId && po.releaseDate) {
      const platCands = uniqueCandidatesByPlatform.get(platformId) || [];
      const exactMatches: CandidateGame[] = [];
      const splitMatches: CandidateGame[] = [];
      for (const cand of platCands) {
        if (normalizeTitleForMatching(cand.title) === normTitle) {
          exactMatches.push(cand);
        } else {
          // Safe regex boundary: extracts base title before `:` or spaced dash for sibling pre-order date disambiguation (`C1`).
          const subtitleStem = cand.title.split(/:|\s[-–—]\s/)[0].trim();
          const hasSplitMatch =
            generateEditionSplitCandidates(cand.title).some(
              (split) => normalizeTitleForMatching(split.base) === normTitle,
            ) ||
            (subtitleStem.length >= 2 &&
              normalizeTitleForMatching(subtitleStem) === normTitle);
          if (hasSplitMatch) {
            splitMatches.push(cand);
          }
        }
      }
      if (exactMatches.length > 0 && splitMatches.length > 0) {
        const listingDate = po.releaseDate.trim();
        const combinedPool = [...exactMatches, ...splitMatches];
        const dateMatches = combinedPool.filter((cand) =>
          releaseDatesByGameId.get(cand.stable_id)?.has(listingDate),
        );
        if (dateMatches.length === 1) {
          matchedId = dateMatches[0].stable_id;
        } else {
          console.warn(
            `[WorkerCron][C1] Ambiguous pre-order release date disambiguation for "${po.name}" (${listingDate}) on platform ${platformId}; leaving unlinked`,
          );
          continue;
        }
      }
    }

    if (matchedId === null) {
      matchedId = matchRetailGameProduct(po, candidates);
    }
    if (matchedId === null && platformId) {
      matchedId =
        findMatchWithRevisionSibling(
          catalogIndex,
          platformId,
          cleanedTitle,
          po.url,
        )?.stable_id ?? null;
    }

    if (matchedId !== null) {
      matchedCount++;
      const matchedMeta = candidateMetaById.get(matchedId);
      const poEditionVariant =
        extractPhysicalEditionForVariant(cleanedTitle).edition;
      if (matchedMeta && (matchedMeta.needsVerify || poEditionVariant)) {
        const didVerify = await verifyExistingGameReleasesWithCanonical(env, {
          gameId: matchedId,
          platformId: matchedMeta.platform_id,
          title: matchedMeta.title,
          region: 'USA',
          variants: poEditionVariant ?? null,
          barcode: parseValidGtinBarcode(po.upc),
          publisher: resolveStorefrontPublisher({
            store: po.store,
            manufacturer: po.manufacturer,
          }),
          source: 'retail_catalog',
        });
        matchedMeta.needsVerify = false;
        if (didVerify) verifiedMatchedPreOrder = true;
      }
      const saleCents = Number.isFinite(po.salePrice)
        ? Math.round(po.salePrice * 100)
        : null;
      const regularCents = Number.isFinite(po.regularPrice)
        ? Math.round(po.regularPrice * 100)
        : saleCents;
      updateStmts.push(
        env.DB.prepare(
          `UPDATE games
           SET retail_price = COALESCE(?, retail_price),
               retail_regular_price = COALESCE(?, retail_regular_price),
               retail_store = COALESCE(retail_store, ?),
               retail_url = COALESCE(retail_url, ?),
               retail_updated_at = ?
           WHERE stable_id = ? AND (retail_url IS NULL OR retail_price IS NULL)`,
        ).bind(saleCents, regularCents, po.store, po.url, nowIso, matchedId),
      );
      if (po.releaseDate) {
        updateStmts.push(
          env.DB.prepare(
            `UPDATE game_releases
             SET release_date = ?
             WHERE game_id = ? AND release_date IS NULL`,
          ).bind(po.releaseDate, matchedId),
        );
      }
      continue;
    }

    if (
      !platformId ||
      platformId <= 0 ||
      isNonGameRetailTitle(cleanedTitle, po.productType, po.tags?.join(' '), po)
    ) {
      continue;
    }
    const dedupeKey = `${platformId}::${normTitle}`;
    const upcTrim = (po.upc || '').trim();
    if (
      !normTitle ||
      pendingIngest.has(dedupeKey) ||
      (upcTrim && catalogIndex.hasBarcode(upcTrim))
    ) {
      continue;
    }
    if (pendingIngest.size < RETAIL_PREORDER_AUTO_INGEST_CAP) {
      pendingIngest.set(dedupeKey, {
        item: po,
        platformId,
        cleanedTitle,
        normTitle,
        upcTrim,
      });
    } else {
      cappedIngest = true;
    }
  }

  for (let i = 0; i < updateStmts.length; i += 100) {
    await env.DB.batch(updateStmts.slice(i, i + 100));
  }

  let ingestedCount = 0;
  let igdbHadTransientError = false;
  if (pendingIngest.size > 0) {
    let isColdStartSeed: boolean;
    try {
      const seedRow = await env.DB.prepare(
        "SELECT value FROM sync_state WHERE key = 'retail_preorder_seed_completed'",
      ).first<{ value: string }>();
      isColdStartSeed = seedRow?.value !== '1';
    } catch {
      isColdStartSeed = true;
    }

    const { byId: platformById } = await loadPlatformLookupMaps(env);
    const igdbLookupItems = Array.from(pendingIngest.entries())
      .map(([key, entry]) => ({
        key,
        title: entry.cleanedTitle,
        normalizedTitle: entry.normTitle,
        igdbPlatformId: platformById.get(entry.platformId)?.igdbId ?? null,
        trackerPlatformId: entry.platformId,
        platformLaunchDate:
          platformById.get(entry.platformId)?.launchDate ?? null,
      }))
      .filter((i) => i.igdbPlatformId && i.igdbPlatformId > 0);
    const igdbMetaMap =
      igdbLookupItems.length > 0
        ? await fetchIgdbMetadataForTitles(env, igdbLookupItems, {
            onTransientError: () => {
              igdbHadTransientError = true;
            },
          })
        : new Map<string, IgdbGameMeta>();

    const usedSlugs = new Set<string>();
    const ingestedForRules: Array<{
      stableId: number;
      platformId: number;
      igdbId?: number | null;
      canonicalSeries?: string | null;
      seriesTrackable?: boolean;
      title?: string;
      platformName?: string | null;
      gameSlug?: string;
      releases: Array<{ id: string; region: string | null }>;
    }> = [];

    for (const [key, entry] of pendingIngest.entries()) {
      const platInfo = platformById.get(entry.platformId);
      const identity = await resolveTier4PositiveIdentity(env, {
        igdbMeta: igdbMetaMap.get(key) ?? null,
        rawTitle: entry.item.name || entry.cleanedTitle,
        platformId: entry.platformId,
        platIgdbId: platInfo?.igdbId ?? null,
        platLaunchDate: platInfo?.launchDate ?? null,
        region: 'USA',
      });
      if (!identity) continue;
      const igdbMeta = identity.igdbMeta;
      const validBarcode = parseValidGtinBarcode(entry.upcTrim);
      const existingByIgdb = igdbMeta?.igdb_id
        ? findIgdbWithRevisionSibling(
            catalogIndex,
            entry.platformId,
            igdbMeta.igdb_id,
          )
        : undefined;
      const editionVariantLabel =
        igdbMeta?.resolved_variant_label ||
        extractPhysicalEditionForVariant(entry.cleanedTitle).edition ||
        null;
      const itemPublisher = resolveStorefrontPublisher({
        store: entry.item.store,
        manufacturer: entry.item.manufacturer,
      });
      if (existingByIgdb) {
        if (editionVariantLabel || !existingByIgdb.retail_url) {
          const saleCents = Number.isFinite(entry.item.salePrice)
            ? Math.round(entry.item.salePrice * 100)
            : null;
          const regularCents = Number.isFinite(entry.item.regularPrice)
            ? Math.round(entry.item.regularPrice * 100)
            : saleCents;
          if (
            await handleMatchedCategoryAExistingBase(env, {
              gameId: existingByIgdb.stable_id,
              platformId: existingByIgdb.platform_id,
              title: existingByIgdb.title,
              region: 'USA',
              variantLabel: editionVariantLabel,
              barcode: validBarcode,
              publisher: itemPublisher,
              retailStore: entry.item.store,
              source: 'retail_catalog',
              retailUrl: entry.item.url,
              existingRetailUrl: existingByIgdb.retail_url,
              salePriceCents: saleCents,
              regularPriceCents: regularCents,
            })
          ) {
            verifiedMatchedPreOrder = true;
          }
        }
        continue;
      }
      const canonicalTitle = resolveCanonicalDisplayTitle(
        entry.cleanedTitle,
        igdbMeta?.name,
      );
      if (
        findMatchWithRevisionSibling(
          catalogIndex,
          entry.platformId,
          canonicalTitle,
          entry.item.url,
        ) ||
        findMatchWithRevisionSibling(
          catalogIndex,
          entry.platformId,
          entry.cleanedTitle,
          entry.item.url,
        )
      ) {
        continue;
      }
      const canonicalSeries = computeGameCanonicalSeries({
        title: canonicalTitle,
        collections: igdbMeta?.collections ?? undefined,
        franchises: igdbMeta?.franchises ?? undefined,
        collectionsList: igdbMeta?.collections_list,
        franchisesList: igdbMeta?.franchises_list,
        metadata_json: igdbMeta?.metadata_json ?? null,
      });
      const saleCents = Number.isFinite(entry.item.salePrice)
        ? Math.round(entry.item.salePrice * 100)
        : null;
      const regularCents = Number.isFinite(entry.item.regularPrice)
        ? Math.round(entry.item.regularPrice * 100)
        : saleCents;
      const canonicalRef = await ensureCanonicalReleaseForRetailOrBoutique(
        env,
        {
          platformId: entry.platformId,
          rawTitle: canonicalTitle,
          region: 'USA',
          variants: null,
          barcode: validBarcode,
          publisher: itemPublisher,
          source: 'retail_catalog',
        },
      );
      if (!canonicalRef?.id) continue;

      const inserted = await insertCatalogGameWithReleases(env, {
        title: canonicalTitle,
        platformId: entry.platformId,
        platformSlugHint: platInfo?.displayName || platInfo?.name,
        region: 'USA',
        canonicalSeries,
        barcode: validBarcode,
        igdbMeta,
        retailPriceCents: saleCents,
        retailRegularPriceCents: regularCents,
        retailStore: entry.item.store,
        retailUrl: entry.item.url,
        retailUpdatedAt: nowIso,
        usedSlugs,
        releases: [
          {
            slugSuffix: validBarcode || 'usa',
            region: 'USA',
            variants: null,
            releaseDate: entry.item.releaseDate ?? null,
            barcode: validBarcode,
            canonicalReleaseId: canonicalRef?.id ?? null,
            verifiedSource: canonicalRef?.source ?? null,
            canonicalTitle: canonicalRef?.rawTitle ?? null,
            publisher: canonicalRef?.publisher ?? null,
          },
        ],
      });
      if (!inserted) continue;
      if (!igdbMeta?.igdb_id && identity.comboConstituentsJson) {
        const mergedComboMeta = mergeMetadataJsonFields(
          igdbMeta?.metadata_json ?? null,
          {
            constituentGames: (() => {
              try {
                return JSON.parse(identity.comboConstituentsJson)
                  .constituent_games;
              } catch {
                return null;
              }
            })(),
          },
        );
        await env.DB.prepare(
          'UPDATE games SET metadata_json = ? WHERE stable_id = ?',
        )
          .bind(
            mergedComboMeta ?? identity.comboConstituentsJson,
            inserted.stableId,
          )
          .run();
      }

      const registeredEntry = {
        stable_id: inserted.stableId,
        id: inserted.gameSlug,
        title: canonicalTitle,
        platform_id: entry.platformId,
        igdb_id: igdbMeta?.igdb_id ?? null,
        retail_url: entry.item.url,
        barcode: validBarcode,
      };
      catalogIndex.register(registeredEntry);
      catalogIndex.registerAliases(
        entry.platformId,
        [entry.cleanedTitle],
        registeredEntry,
      );

      ingestedCount++;
      ingestedForRules.push({
        stableId: inserted.stableId,
        platformId: entry.platformId,
        igdbId: igdbMeta?.igdb_id ?? null,
        canonicalSeries,
        seriesTrackable: isSeriesTrackable({
          title: canonicalTitle,
          collections: igdbMeta?.collections,
          franchises: igdbMeta?.franchises,
        }),
        title: canonicalTitle,
        platformName: platInfo?.displayName || platInfo?.name || null,
        gameSlug: inserted.gameSlug || String(inserted.stableId),
        ...(inserted.existingReleaseIds
          ? {
              existingReleaseIds: inserted.existingReleaseIds,
              isExistingCatalogGame: true,
            }
          : {}),
        releases: inserted.insertedReleases,
      });
    }

    if (ingestedForRules.length > 0) {
      await evaluateTrackingRulesForNewGames(env, ingestedForRules, {
        notifySubscribers: !isColdStartSeed,
      });
      invalidateSeriesScanCache();
      await invalidateCatalogManifest(env);
      await markDbDirty(env);
    }

    if (isColdStartSeed) {
      try {
        await env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('retail_preorder_seed_completed', '1', CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = CURRENT_TIMESTAMP`,
        ).run();
      } catch {
        // Ignore in minimal schemas
      }
    }
  }

  if (
    ingestedCount === 0 &&
    (verifiedMatchedPreOrder || updateStmts.length > 0)
  ) {
    await markCatalogChunksDirty(env);
    await markDbDirty(env);
  }

  if (
    currentHash &&
    (sourceStatus?.vgpOk ?? true) &&
    (sourceStatus?.pnpOk ?? true) &&
    !cappedIngest &&
    !igdbHadTransientError
  ) {
    try {
      await env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES ('retail_preorders_hash', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      )
        .bind(currentHash)
        .run();
    } catch {
      // Ignore in minimal schemas
    }
  }

  return {
    matchedCount,
    ingestedCount,
    totalPreOrders: preOrders.length,
    sources,
  };
}

/**
 * Dispatches Web Push deal notifications to active subscribers matching user preferences.
 */
export async function dispatchDealPushNotifications(
  env: Env,
  gameLookup: Map<
    number,
    { id: string; title: string; platform_id: number; ownership_status: number }
  >,
  bestDealByGame: Map<number, RetailDealItem>,
): Promise<{ dispatchedCount: number; purgedCount: number }> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT id, COALESCE(user_id, 1) as user_id, endpoint, p256dh, auth, preferences_json FROM push_subscriptions`,
    ).all<{
      id: string;
      user_id: number;
      endpoint: string;
      p256dh: string;
      auth: string;
      preferences_json: string;
    }>();

    const subscriptions = results || [];
    if (subscriptions.length === 0 || bestDealByGame.size === 0) {
      return { dispatchedCount: 0, purgedCount: 0 };
    }

    const subscribedUserIds = Array.from(
      new Set(subscriptions.map((s) => s.user_id || 1)),
    );
    const userOwnershipMap = new Map<string, number>();
    if (subscribedUserIds.length > 0) {
      try {
        for (let i = 0; i < subscribedUserIds.length; i += 50) {
          const subChunk = subscribedUserIds.slice(i, i + 50);
          const subPlaceholders = subChunk.map(() => '?').join(',');
          const ugrRows = await env.DB.prepare(
            `SELECT ugr.user_id, r.game_id as stable_id,
                    CASE
                      WHEN MAX(CASE WHEN ugr.ownership_status = 1 THEN 1 ELSE 0 END) = 1 THEN 1
                      WHEN MAX(CASE WHEN ugr.ownership_status = 3 THEN 1 ELSE 0 END) = 1 THEN 3
                      WHEN MAX(CASE WHEN ugr.ownership_status = 4 THEN 1 ELSE 0 END) = 1 THEN 4
                      WHEN MAX(CASE WHEN ugr.ownership_status = 2 THEN 1 ELSE 0 END) = 1 THEN 2
                      ELSE 0
                    END as ownership_status
             FROM user_game_releases ugr
             JOIN game_releases r ON r.id = ugr.release_id
             WHERE ugr.user_id IN (${subPlaceholders})
             GROUP BY ugr.user_id, r.game_id`,
          )
            .bind(...subChunk)
            .all<{
              user_id: number;
              stable_id: number;
              ownership_status: number;
            }>();
          for (const row of ugrRows.results || []) {
            userOwnershipMap.set(
              `${row.user_id}:${row.stable_id}`,
              row.ownership_status ?? 0,
            );
          }
        }
      } catch {
        // Fallback to 0 (unowned) if user_game_releases lookup fails
      }
    }

    let dispatchedCount = 0;
    let purgedCount = 0;

    for (const sub of subscriptions) {
      const subUserId = sub.user_id || 1;
      let prefs: {
        enabled?: boolean;
        scope?:
          | 'priority_seeking_only'
          | 'all_seeking'
          | 'seeking_only'
          | 'seeking_and_unowned'
          | 'all';
        minDiscountPct?: number;
        maxPriceCents?: number | null;
        platformIds?: number[];
        stores?: string[];
      } = {};

      try {
        prefs = JSON.parse(sub.preferences_json || '{}');
      } catch {
        prefs = {};
      }

      if (prefs.enabled === false) {
        continue;
      }

      const scope = prefs.scope || 'seeking_only';
      const minDiscount = prefs.minDiscountPct ?? 20;
      const maxPrice = prefs.maxPriceCents ?? null;
      const platformIds =
        prefs.platformIds && prefs.platformIds.length > 0
          ? new Set(prefs.platformIds)
          : null;
      const stores =
        prefs.stores && prefs.stores.length > 0
          ? new Set(prefs.stores.map((s) => s.toLowerCase()))
          : null;

      const matchedGames: Array<{
        title: string;
        slug: string;
        deal: RetailDealItem;
        discountPct: number;
      }> = [];

      for (const [stableId, deal] of bestDealByGame.entries()) {
        const game = gameLookup.get(stableId);
        if (!game) continue;

        const userKey = `${subUserId}:${stableId}`;
        const effectiveOwnership = userOwnershipMap.get(userKey) ?? 0;

        if (scope === 'priority_seeking_only' && effectiveOwnership !== 4) {
          continue;
        } else if (
          (scope === 'all_seeking' || scope === 'seeking_only') &&
          effectiveOwnership !== 2 &&
          effectiveOwnership !== 4
        ) {
          continue;
        } else if (
          scope === 'seeking_and_unowned' &&
          effectiveOwnership !== 2 &&
          effectiveOwnership !== 4 &&
          effectiveOwnership !== 0
        ) {
          continue;
        }

        const discountPct = Math.round(Number(deal.percentSavings) || 0);
        if (discountPct < minDiscount) {
          continue;
        }

        const priceCents = Math.round(deal.salePrice * 100);
        if (maxPrice !== null && priceCents > maxPrice) {
          continue;
        }

        if (platformIds && !platformIds.has(game.platform_id)) {
          continue;
        }

        if (stores && !stores.has(deal.store.toLowerCase())) {
          continue;
        }

        matchedGames.push({
          title: game.title,
          slug: String(stableId),
          deal,
          discountPct,
        });
      }

      if (matchedGames.length === 0) {
        continue;
      }

      matchedGames.sort((a, b) => b.discountPct - a.discountPct);
      const top = matchedGames[0];

      const payloadsToSend: WebPushNotificationPayload[] = [];
      if (matchedGames.length > 1) {
        const lines = matchedGames.map(
          (m) =>
            `• ${m.title} — $${m.deal.salePrice.toFixed(2)} (-${m.discountPct}%, ${m.deal.store})`,
        );
        const chunks = buildMultiLineNotificationBodies(lines);
        chunks.forEach((body, idx) => {
          const suffix =
            chunks.length > 1 ? ` (${idx + 1}/${chunks.length})` : '';
          payloadsToSend.push({
            title: `Deal Alerts: ${matchedGames.length} Games On Sale${suffix}`,
            body,
            icon: '/icons/icon-192.png',
            badge: '/icons/badge-96.png',
            data: {
              url: '/collection/games',
            },
          });
        });
      } else {
        payloadsToSend.push({
          title: `Deal Alert: ${top.title}`,
          body: `Now $${top.deal.salePrice.toFixed(2)} (${top.discountPct}% off) at ${top.deal.store}!`,
          icon: '/icons/icon-192.png',
          badge: '/icons/badge-96.png',
          data: {
            url: `/game/${top.slug}`,
          },
        });
      }

      const sendRes = await sendWebPushPayloadsToSubscriber(
        env,
        sub.endpoint,
        sub.p256dh,
        sub.auth,
        payloadsToSend,
      );
      dispatchedCount += sendRes.dispatchedCount;
      if (sendRes.purged) {
        purgedCount++;
      }
    }

    return { dispatchedCount, purgedCount };
  } catch (err) {
    console.error('[WebPush] Error dispatching deal notifications:', err);
    return { dispatchedCount: 0, purgedCount: 0 };
  }
}

/**
 * Synchronizes Nintendo Switch 1 & 2 canonical cartridge revisions from the Nintendo Revised
 * community Google Spreadsheet into Cloudflare D1 with hash-gated zero-write fast path and row-level diffing.
 */
export async function syncWorkerSwitchRevisions(env: Env): Promise<{
  checked: boolean;
  hashMatch: boolean;
  addedCanonical: number;
  updatedCanonical: number;
  deletedCanonical: number;
  verifiedGames: number;
}> {
  const tabContents = await fetchSwitchSpreadsheetTabs();

  // Compute SHA-256 hash of all tab CSV contents combined (prefixed with parser schema version)
  const combinedCsv =
    'v5||' + tabContents.map((t) => `${t.tab.gid}:${t.csv}`).join('||');
  const encoder = new TextEncoder();
  const data = encoder.encode(combinedCsv);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const currentHash = hashArray
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const lastHashRow = await env.DB.prepare(
    "SELECT value FROM sync_state WHERE key = 'switch_revisions_hash'",
  ).first<{ value: string }>();

  if (lastHashRow?.value === currentHash) {
    return {
      checked: true,
      hashMatch: true,
      addedCanonical: 0,
      updatedCanonical: 0,
      deletedCanonical: 0,
      verifiedGames: 0,
    };
  }

  // Parse CSV into canonical releases
  const canonicalReleases = parseSwitchRevisionsCsv(tabContents);

  // Unlink & delete legacy DAT rows for platforms 26 & 27 if any exist
  await env.DB.prepare(
    `
    UPDATE game_releases
    SET canonical_release_id = NULL,
        verified_source = NULL,
        serial_code = NULL,
        canonical_title = NULL,
        publisher = NULL,
        notes = NULL
    WHERE canonical_release_id IN (
      SELECT id FROM canonical_releases WHERE platform_id IN (26, 27) AND source = 'dat'
    )
  `,
  ).run();
  await env.DB.prepare(
    "DELETE FROM canonical_releases WHERE platform_id IN (26, 27) AND source = 'dat'",
  ).run();

  // Prune any superseded Past Revisions alias rows from previous parser versions
  const aliasKeys = Object.keys(PAST_REVISION_TITLE_ALIASES);
  for (let i = 0; i < aliasKeys.length; i += 80) {
    const chunk = aliasKeys.slice(i, i + 80);
    const ph = chunk.map(() => '?').join(',');
    await env.DB.prepare(
      `UPDATE game_releases
       SET canonical_release_id = NULL,
           verified_source = NULL,
           serial_code = NULL,
           canonical_title = NULL,
           publisher = NULL,
           notes = NULL
       WHERE canonical_release_id IN (
         SELECT id FROM canonical_releases
         WHERE platform_id IN (26, 27) AND source = 'nintendo_revised' AND normalized_title IN (${ph})
       )`,
    )
      .bind(...chunk)
      .run();
    await env.DB.prepare(
      `DELETE FROM canonical_releases
       WHERE platform_id IN (26, 27) AND source = 'nintendo_revised' AND normalized_title IN (${ph})`,
    )
      .bind(...chunk)
      .run();
  }

  // Query existing canonical releases
  const existingRows = await env.DB.prepare(
    "SELECT id, platform_id, raw_title, normalized_title, region, variants, serial_code, publisher, notes FROM canonical_releases WHERE platform_id IN (26, 27) AND source = 'nintendo_revised'",
  ).all<{
    id: number;
    platform_id: number;
    raw_title: string;
    normalized_title: string;
    region: string | null;
    variants: string | null;
    serial_code: string | null;
    publisher: string | null;
    notes: string | null;
  }>();

  const existingMap = new Map<string, (typeof existingRows.results)[0]>();
  for (const r of existingRows.results || []) {
    const key = `${r.platform_id}::${r.normalized_title}::${r.region || 'World'}::${r.variants || 'Standard'}`;
    existingMap.set(key, r);
  }

  // Preserve historical canonical_releases rows as an append-only ledger so revisions
  // overwritten on the main spreadsheet tab without a Past Revisions entry are never lost.
  const statements: D1PreparedStatement[] = [];
  let added = 0;
  let updated = 0;
  const deleted = 0;

  for (const rel of canonicalReleases) {
    const key = `${rel.platform_id}::${rel.normalized_title}::${rel.region || 'World'}::${rel.variants || 'Standard'}`;
    const existing = existingMap.get(key);
    if (!existing) {
      statements.push(
        env.DB.prepare(
          "INSERT INTO canonical_releases (platform_id, raw_title, normalized_title, region, variants, serial_code, publisher, notes, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'nintendo_revised')",
        ).bind(
          rel.platform_id,
          rel.raw_title,
          rel.normalized_title,
          rel.region,
          rel.variants,
          rel.serial_code,
          rel.publisher ?? null,
          rel.notes ?? null,
        ),
      );
      added++;
    } else if (
      existing.serial_code !== (rel.serial_code || null) ||
      existing.raw_title !== rel.raw_title ||
      (existing.publisher || null) !== (rel.publisher || null) ||
      (existing.notes || null) !== (rel.notes || null)
    ) {
      statements.push(
        env.DB.prepare(
          'UPDATE canonical_releases SET raw_title = ?, serial_code = ?, publisher = ?, notes = COALESCE(?, notes) WHERE id = ?',
        ).bind(
          rel.raw_title,
          rel.serial_code || null,
          rel.publisher ?? null,
          rel.notes || null,
          existing.id,
        ),
      );
      statements.push(
        env.DB.prepare(
          `UPDATE game_releases
           SET verified_source = 'nintendo_revised',
               canonical_title = ?,
               serial_code = ?,
               publisher = ?,
               notes = COALESCE(?, notes)
           WHERE canonical_release_id = ?
             AND (verified_source IS NOT 'nintendo_revised' OR canonical_title IS NOT ? OR serial_code IS NOT ? OR publisher IS NOT ? OR (notes IS NULL AND ? IS NOT NULL))`,
        ).bind(
          rel.raw_title,
          rel.serial_code || null,
          rel.publisher ?? null,
          rel.notes || null,
          existing.id,
          rel.raw_title,
          rel.serial_code || null,
          rel.publisher ?? null,
          rel.notes || null,
        ),
      );
      updated++;
    }
  }

  // Execute in batches of 100 statements
  for (let i = 0; i < statements.length; i += 100) {
    await env.DB.batch(statements.slice(i, i + 100));
  }

  // Count matched Switch games and materialize any missing regional revisions into game_releases
  const gamesRes = await env.DB.prepare(
    'SELECT stable_id, id, title, platform_id, igdb_id, version_parent_igdb_id, bundle_parent_id, metadata_json FROM games WHERE platform_id IN (26, 27)',
  ).all<{
    stable_id: number;
    id: string;
    title: string;
    platform_id: number;
    igdb_id: number | null;
    version_parent_igdb_id: number | null;
    bundle_parent_id: number | null;
    metadata_json: string | null;
  }>();
  const switchGames = gamesRes.results || [];
  const switchExclusivityGuard = new CanonicalLinkingExclusivityGuard(
    switchGames,
  );
  const switchGameById = new Map(switchGames.map((g) => [g.stable_id, g]));

  const canonicalByPlatformNorm = new Set<string>();
  for (const cr of canonicalReleases) {
    canonicalByPlatformNorm.add(`${cr.platform_id}::${cr.normalized_title}`);
    const strippedCr = normalizeTitleForMatching(
      stripEditionSuffix(cr.raw_title, {
        hasEntity: (cand) =>
          switchExclusivityGuard.hasEntity(cr.platform_id, cand),
      }),
    );
    if (strippedCr) {
      canonicalByPlatformNorm.add(`${cr.platform_id}::${strippedCr}`);
    }
  }

  const gameStatements: D1PreparedStatement[] = [];
  let verifiedGames = 0;
  for (const g of switchGames) {
    const norm = normalizeTitleForMatching(g.title);
    const strippedNorm = normalizeTitleForMatching(
      stripEditionSuffix(g.title, {
        hasEntity: (cand) =>
          switchExclusivityGuard.hasEntity(g.platform_id, cand),
      }),
    );
    if (
      canonicalByPlatformNorm.has(`${g.platform_id}::${norm}`) ||
      canonicalByPlatformNorm.has(`${g.platform_id}::${strippedNorm}`)
    ) {
      verifiedGames++;
    }
  }

  if (added > 0 || updated > 0) {
    const [allCanonicalRes, existingGameRelsRes] = await Promise.all([
      env.DB.prepare(
        "SELECT id, platform_id, raw_title, normalized_title, region, variants, serial_code, publisher, notes, source FROM canonical_releases WHERE platform_id IN (26, 27) AND source = 'nintendo_revised'",
      ).all<{
        id: number;
        platform_id: number;
        raw_title: string;
        normalized_title: string;
        region: string | null;
        variants: string | null;
        serial_code: string | null;
        publisher: string | null;
        notes: string | null;
        source: string;
      }>(),
      env.DB.prepare(
        `SELECT gr.id, gr.game_id, gr.region, gr.variants, gr.canonical_release_id,
                gr.verified_source, gr.serial_code, gr.rom_name, gr.rom_crc, cr.raw_title AS cr_raw_title
         FROM game_releases gr
         JOIN games g ON g.stable_id = gr.game_id
         LEFT JOIN canonical_releases cr ON cr.id = gr.canonical_release_id
         WHERE g.platform_id IN (26, 27)`,
      ).all<{
        id: string;
        game_id: number;
        region: string | null;
        variants: string | null;
        canonical_release_id: number | null;
        verified_source: string | null;
        serial_code: string | null;
        rom_name: string | null;
        rom_crc: string | null;
        cr_raw_title: string | null;
      }>(),
    ]);

    const canonicalByExactKey = new Map<
      string,
      Array<(typeof allCanonicalRes.results)[0]>
    >();
    const canonicalByStrippedKey = new Map<
      string,
      Array<(typeof allCanonicalRes.results)[0]>
    >();
    const pushCanonicalKey = (
      targetMap: Map<string, Array<(typeof allCanonicalRes.results)[0]>>,
      key: string,
      cr: (typeof allCanonicalRes.results)[0],
    ) => {
      let list = targetMap.get(key);
      if (!list) {
        list = [];
        targetMap.set(key, list);
      }
      if (!list.some((existing) => existing.id === cr.id)) {
        list.push(cr);
      }
    };
    for (const cr of allCanonicalRes.results || []) {
      pushCanonicalKey(
        canonicalByExactKey,
        `${cr.platform_id}::${cr.normalized_title}`,
        cr,
      );
      const strippedCrNorm = normalizeTitleForMatching(
        stripEditionSuffix(cr.raw_title, {
          hasEntity: (cand) =>
            switchExclusivityGuard.hasEntity(cr.platform_id, cand),
        }),
      );
      if (strippedCrNorm && strippedCrNorm !== cr.normalized_title) {
        pushCanonicalKey(
          canonicalByStrippedKey,
          `${cr.platform_id}::${strippedCrNorm}`,
          cr,
        );
      }
    }

    const existingRelIdsByGame = new Map<number, Set<string>>();
    const existingCanonicalIdsByGame = new Map<number, Set<number>>();
    const verifiedByGame = new Map<
      number,
      Array<{
        region: string | null;
        variants: string | null;
        serial_code?: string | null;
        rom_name?: string | null;
        rom_crc?: string | null;
      }>
    >();
    const unlinkedByGame = new Map<
      number,
      Array<{
        id: string;
        region: string | null;
        variants: string | null;
        isCoarse: boolean;
      }>
    >();
    for (const gr of existingGameRelsRes.results || []) {
      let idSet = existingRelIdsByGame.get(gr.game_id);
      if (!idSet) {
        idSet = new Set<string>();
        existingRelIdsByGame.set(gr.game_id, idSet);
      }
      idSet.add(gr.id);
      if (gr.canonical_release_id != null) {
        let canSet = existingCanonicalIdsByGame.get(gr.game_id);
        if (!canSet) {
          canSet = new Set<number>();
          existingCanonicalIdsByGame.set(gr.game_id, canSet);
        }
        canSet.add(gr.canonical_release_id);
        const ownerGame = switchGameById.get(gr.game_id);
        if (ownerGame) {
          switchExclusivityGuard.recordExistingLink(ownerGame, {
            id: gr.canonical_release_id,
            platform_id: ownerGame.platform_id,
            raw_title: gr.cr_raw_title,
            variants: gr.variants,
          });
        }
      }
      const isUpgradeableCoarse =
        !gr.canonical_release_id ||
        (isCoarseExistenceSource(gr.verified_source) && !gr.serial_code);
      if (!isUpgradeableCoarse) {
        const vList = verifiedByGame.get(gr.game_id) || [];
        vList.push({
          region: gr.region || 'World',
          variants: gr.variants,
          serial_code: gr.serial_code,
          rom_name: gr.rom_name,
          rom_crc: gr.rom_crc,
        });
        verifiedByGame.set(gr.game_id, vList);
      } else {
        const uList = unlinkedByGame.get(gr.game_id) || [];
        uList.push({
          id: gr.id,
          region: gr.region || 'USA',
          variants: gr.variants,
          isCoarse: isCoarseExistenceSource(gr.verified_source),
        });
        unlinkedByGame.set(gr.game_id, uList);
      }
    }

    for (const g of switchGames) {
      const norm = normalizeTitleForMatching(g.title);
      const strippedNorm = normalizeTitleForMatching(
        stripEditionSuffix(g.title, {
          hasEntity: (cand) =>
            switchExclusivityGuard.hasEntity(g.platform_id, cand),
        }),
      );
      const exactCrs =
        canonicalByExactKey.get(`${g.platform_id}::${norm}`) || [];
      const rawCrs =
        exactCrs.length > 0
          ? exactCrs
          : canonicalByStrippedKey.get(`${g.platform_id}::${norm}`) ||
            canonicalByExactKey.get(`${g.platform_id}::${strippedNorm}`) ||
            canonicalByStrippedKey.get(`${g.platform_id}::${strippedNorm}`) ||
            [];
      const crs = rawCrs
        .filter((cr) => switchExclusivityGuard.canClaim(g, cr))
        .slice()
        .sort((a, b) => (a.variants || '').localeCompare(b.variants || ''));
      for (const cr of crs) {
        let usedCanSet = existingCanonicalIdsByGame.get(g.stable_id);
        if (!usedCanSet) {
          usedCanSet = new Set<number>();
          existingCanonicalIdsByGame.set(g.stable_id, usedCanSet);
        }
        if (usedCanSet.has(cr.id)) continue;
        if (!switchExclusivityGuard.canClaim(g, cr)) continue;
        const reg = cr.region || 'World';
        if (reg === 'World' && !cr.serial_code) continue;
        const verifiedList = verifiedByGame.get(g.stable_id) || [];
        const alreadyCovered = verifiedList.some((v) =>
          isExistingReleaseCoveringCandidate(
            v,
            {
              region: reg,
              variants: cr.variants,
              serial_code: cr.serial_code,
            },
            g.title,
          ),
        );
        if (alreadyCovered) continue;

        const unlinkedList = unlinkedByGame.get(g.stable_id) || [];
        const unlinkedIdx = unlinkedList.findIndex(
          (u) => (!u.variants || u.isCoarse) && regionsOverlap(u.region, reg),
        );
        const hasVerifiedInRegion = verifiedList.some((v) =>
          regionsOverlap(v.region, reg),
        );
        if (
          unlinkedIdx >= 0 &&
          // Safe regex boundary: matches Switch base print revisions (Rev 00, Rev 000) allowed to claim base unlinked slots.
          (/^Rev\s+0{2,3}\b/i.test(cr.variants || '') || !hasVerifiedInRegion)
        ) {
          const [claimed] = unlinkedList.splice(unlinkedIdx, 1);
          usedCanSet.add(cr.id);
          switchExclusivityGuard.markClaimed(g, cr);
          verifiedList.push({
            region: claimed.region || reg,
            variants: cr.variants,
            serial_code: cr.serial_code,
          });
          verifiedByGame.set(g.stable_id, verifiedList);
          gameStatements.push(
            env.DB.prepare(
              `UPDATE game_releases
               SET variants = ?, canonical_release_id = ?, verified_source = ?, serial_code = ?, canonical_title = ?, publisher = ?, notes = COALESCE(?, notes)
               WHERE id = ?
                 AND NOT EXISTS (
                   SELECT 1 FROM game_releases gr2
                   WHERE gr2.game_id = game_releases.game_id
                     AND gr2.canonical_release_id = ?
                     AND gr2.id != game_releases.id
                 )`,
            ).bind(
              cr.variants,
              cr.id,
              cr.source,
              cr.serial_code,
              cr.raw_title,
              cr.publisher ?? null,
              cr.notes ?? null,
              claimed.id,
              cr.id,
            ),
          );
          continue;
        }

        usedCanSet.add(cr.id);
        switchExclusivityGuard.markClaimed(g, cr);
        verifiedList.push({
          region: reg,
          variants: cr.variants,
          serial_code: cr.serial_code,
        });
        verifiedByGame.set(g.stable_id, verifiedList);
        let idSet = existingRelIdsByGame.get(g.stable_id);
        if (!idSet) {
          idSet = new Set<string>();
          existingRelIdsByGame.set(g.stable_id, idSet);
        }
        const relId = nextSequentialReleaseId(g.stable_id, idSet);
        gameStatements.push(
          env.DB.prepare(
            `INSERT INTO game_releases (
               id, game_id, region, variants, canonical_release_id,
               verified_source, serial_code, canonical_title, publisher, notes
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT DO NOTHING`,
          ).bind(
            relId,
            g.stable_id,
            reg,
            cr.variants,
            cr.id,
            cr.source,
            cr.serial_code,
            cr.raw_title,
            cr.publisher,
            cr.notes,
          ),
        );
      }
    }
  }

  for (let i = 0; i < gameStatements.length; i += 100) {
    await env.DB.batch(gameStatements.slice(i, i + 100));
  }
  if (gameStatements.length > 0) {
    await markDbDirty(env);
    await markCatalogChunksDirty(env);
  }
  if (added > 0 || updated > 0 || deleted > 0) {
    await markCanonicalReleasesDirty(env);
  }

  // Save new hash into sync_state
  await env.DB.prepare(
    `INSERT INTO sync_state (key, value, updated_at) VALUES ('switch_revisions_hash', ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = datetime('now')`,
  )
    .bind(currentHash, currentHash)
    .run();

  return {
    checked: true,
    hashMatch: false,
    addedCanonical: added,
    updatedCanonical: updated,
    deletedCanonical: deleted,
    verifiedGames,
  };
}

/**
 * Synchronizes the r/NSCollectors Switch 1 & 2 community physical lists (4 physical CSV tabs)
 * into `canonical_releases` and ingests genuinely new Switch 1 & 2 physical releases
 * immediately when listed in Master, SW2 Details, or Upcoming tabs.
 * Links existing unlinked Switch 1/2 releases, upgrades graduated Upcoming releases
 * to Master/SW2 Details, and prunes cancelled Upcoming entries after 2 consecutive
 * non-truncated misses (strictly user-state-independent).
 * Uses SHA-256 hash gating (`nscollectors_sync_hash`) so unchanged sheets cost 0 writes.
 */
export async function syncWorkerNsCollectors(env: Env): Promise<{
  checked: boolean;
  hashMatch: boolean;
  addedCanonical: number;
  matchedGames: number;
  ingestedGames: number;
  linkedReleases: number;
  upgradedReleases: number;
  cancelledCanonical: number;
  cappedPendingIngest?: boolean;
}> {
  const fetchedTabs = await Promise.all(
    NSCOLLECTORS_TABS.map(async (tab) => {
      try {
        const res = await fetch(
          getNsCollectorsCsvUrl(tab.spreadsheetId, tab.gid),
          {
            headers: {
              'User-Agent': 'CollectionTracker/2.0 (NsCollectorsSync)',
              Accept: 'text/csv',
            },
            signal: AbortSignal.timeout(15000),
          },
        );
        if (!res.ok) return { tab, csv: '' };
        return { tab, csv: await res.text() };
      } catch {
        return { tab, csv: '' };
      }
    }),
  );

  const nonEmptyTabs = fetchedTabs.filter((t) => t.csv.trim().length > 0);
  if (nonEmptyTabs.length === 0) {
    return {
      checked: false,
      hashMatch: false,
      addedCanonical: 0,
      matchedGames: 0,
      ingestedGames: 0,
      linkedReleases: 0,
      upgradedReleases: 0,
      cancelledCanonical: 0,
    };
  }

  const combinedPayload =
    'v2||' + nonEmptyTabs.map((t) => `${t.tab.id}:${t.csv}`).join('||');
  const hashBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(combinedPayload),
  );
  const currentHash = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  try {
    const lastHash = await env.DB.prepare(
      "SELECT value FROM sync_state WHERE key = 'nscollectors_sync_hash'",
    ).first<{ value: string }>();
    if (lastHash?.value === currentHash) {
      return {
        checked: true,
        hashMatch: true,
        addedCanonical: 0,
        matchedGames: 0,
        ingestedGames: 0,
        linkedReleases: 0,
        upgradedReleases: 0,
        cancelledCanonical: 0,
      };
    }
  } catch {
    // Proceed cleanly in minimal schemas
  }

  const entries = parseNsCollectorsCsv(nonEmptyTabs);
  const existingCanonical = await env.DB.prepare(
    `SELECT id, platform_id, normalized_title, region, variants, source
     FROM canonical_releases
     WHERE platform_id IN (26, 27)`,
  ).all<{
    id: number;
    platform_id: number;
    normalized_title: string;
    region: string | null;
    variants: string | null;
    source: string;
  }>();

  const existingCanonicalRows = existingCanonical.results || [];
  const existingCanonicalSet = new Set<string>();
  for (const row of existingCanonicalRows) {
    if (
      row.source === 'nscollectors' ||
      row.source === 'nscollectors_upcoming'
    ) {
      existingCanonicalSet.add(
        `${row.platform_id}::${row.normalized_title}::${row.region || 'World'}::${row.source}::${row.variants || ''}`,
      );
    }
  }

  const insertCanonicalStmts: D1PreparedStatement[] = [];
  for (const entry of entries) {
    const cr = entry.release;
    const key = `${cr.platform_id}::${cr.normalized_title}::${cr.region || 'World'}::${cr.source}::${cr.variants || ''}`;
    if (existingCanonicalSet.has(key)) continue;
    existingCanonicalSet.add(key);
    insertCanonicalStmts.push(
      env.DB.prepare(
        `INSERT INTO canonical_releases (platform_id, raw_title, normalized_title, region, variants, publisher, notes, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        cr.platform_id,
        cr.raw_title,
        cr.normalized_title,
        cr.region,
        cr.variants ?? null,
        cr.publisher ?? null,
        cr.notes ?? null,
        cr.source,
      ),
    );
  }

  for (let i = 0; i < insertCanonicalStmts.length; i += 100) {
    await env.DB.batch(insertCanonicalStmts.slice(i, i + 100));
  }

  // Safe, user-state-independent 2-miss cancellation pruning for nscollectors_upcoming
  const fetchedTabIds = new Set(nonEmptyTabs.map((t) => t.tab.id));
  const currentUpcomingByPlatNorm = new Map<
    string,
    Array<{ region: string | null }>
  >();
  const parsedUpcomingCountByPlat = new Map<number, number>([
    [26, 0],
    [27, 0],
  ]);
  const verifiedNonUpcomingByPlatNorm = new Map<
    string,
    Array<{ region: string | null }>
  >();

  for (const row of existingCanonicalRows) {
    if (row.source !== 'nscollectors_upcoming') {
      const k = `${row.platform_id}::${row.normalized_title}`;
      const list = verifiedNonUpcomingByPlatNorm.get(k) || [];
      list.push({ region: row.region });
      verifiedNonUpcomingByPlatNorm.set(k, list);
    }
  }
  for (const entry of entries) {
    const cr = entry.release;
    const k = `${cr.platform_id}::${cr.normalized_title}`;
    if (cr.source === 'nscollectors_upcoming') {
      const list = currentUpcomingByPlatNorm.get(k) || [];
      list.push({ region: cr.region });
      currentUpcomingByPlatNorm.set(k, list);
      parsedUpcomingCountByPlat.set(
        cr.platform_id,
        (parsedUpcomingCountByPlat.get(cr.platform_id) || 0) + 1,
      );
    } else if (cr.source === 'nscollectors') {
      const list = verifiedNonUpcomingByPlatNorm.get(k) || [];
      list.push({ region: cr.region });
      verifiedNonUpcomingByPlatNorm.set(k, list);
    }
  }

  let missMap: Record<string, number> = {};
  let prevMissJson = '{}';
  try {
    const missRow = await env.DB.prepare(
      "SELECT value FROM sync_state WHERE key = 'nscollectors_upcoming_missing_v1'",
    ).first<{ value: string }>();
    if (missRow?.value) {
      const parsed = JSON.parse(missRow.value);
      if (parsed && typeof parsed === 'object') {
        missMap = parsed as Record<string, number>;
        prevMissJson = JSON.stringify(missMap);
      }
    }
  } catch {
    missMap = {};
  }

  const cancelledCanonicalIds: number[] = [];
  for (const pid of [26, 27] as const) {
    const upcomingTabId = pid === 26 ? 'sw1_upcoming' : 'sw2_upcoming';
    if (!fetchedTabIds.has(upcomingTabId)) continue;
    const dbUpcomingRows = existingCanonicalRows.filter(
      (r) => r.platform_id === pid && r.source === 'nscollectors_upcoming',
    );
    if (dbUpcomingRows.length === 0) continue;

    // Partition graduated upcoming rows out before evaluating the 50% sheet-truncation sanity denominator
    const activeDbUpcomingRows: typeof dbUpcomingRows = [];
    for (const row of dbUpcomingRows) {
      const platNormKey = `${row.platform_id}::${row.normalized_title}`;
      const graduated = (
        verifiedNonUpcomingByPlatNorm.get(platNormKey) || []
      ).some((v) => regionsOverlap(row.region, v.region));
      if (graduated) {
        delete missMap[String(row.id)];
      } else {
        activeDbUpcomingRows.push(row);
      }
    }

    if (activeDbUpcomingRows.length === 0) continue;
    const parsedCount = parsedUpcomingCountByPlat.get(pid) || 0;
    // Sanity gate: skip incrementing misses if upstream sheet looks truncated (< 50% of active upcoming rows)
    if (parsedCount < Math.ceil(activeDbUpcomingRows.length * 0.5)) continue;

    for (const row of activeDbUpcomingRows) {
      const idKey = String(row.id);
      const platNormKey = `${row.platform_id}::${row.normalized_title}`;
      const stillUpcoming = (
        currentUpcomingByPlatNorm.get(platNormKey) || []
      ).some((u) => regionsOverlap(row.region, u.region));

      if (stillUpcoming) {
        delete missMap[idKey];
      } else {
        const nextMisses = (Number(missMap[idKey]) || 0) + 1;
        if (nextMisses >= 2) {
          cancelledCanonicalIds.push(row.id);
          delete missMap[idKey];
        } else {
          missMap[idKey] = nextMisses;
        }
      }
    }
  }

  let cancelledCanonical = 0;
  let cancelledReleasesRemoved = 0;
  if (cancelledCanonicalIds.length > 0) {
    const affectedGameIds = new Set<number>();
    const deleteRelStmts: D1PreparedStatement[] = [];
    const deleteCanonStmts: D1PreparedStatement[] = [];
    for (const canonId of cancelledCanonicalIds) {
      const relGames = await env.DB.prepare(
        `SELECT DISTINCT game_id FROM game_releases WHERE canonical_release_id = ?`,
      )
        .bind(canonId)
        .all<{ game_id: number }>();
      for (const rg of relGames.results || []) {
        affectedGameIds.add(rg.game_id);
        cancelledReleasesRemoved++;
      }
      deleteRelStmts.push(
        env.DB.prepare(
          `DELETE FROM game_releases WHERE canonical_release_id = ?`,
        ).bind(canonId),
      );
      deleteCanonStmts.push(
        env.DB.prepare(`DELETE FROM canonical_releases WHERE id = ?`).bind(
          canonId,
        ),
      );
    }
    for (let i = 0; i < deleteRelStmts.length; i += 100) {
      await env.DB.batch(deleteRelStmts.slice(i, i + 100));
    }
    const deleteGameStmts: D1PreparedStatement[] = [];
    for (const gid of affectedGameIds) {
      const remaining = await env.DB.prepare(
        `SELECT 1 AS ok FROM game_releases WHERE game_id = ? LIMIT 1`,
      )
        .bind(gid)
        .first<{ ok: number }>();
      if (!remaining) {
        deleteGameStmts.push(
          env.DB.prepare(`DELETE FROM games WHERE stable_id = ?`).bind(gid),
        );
      }
    }
    for (let i = 0; i < deleteGameStmts.length; i += 100) {
      await env.DB.batch(deleteGameStmts.slice(i, i + 100));
    }
    for (let i = 0; i < deleteCanonStmts.length; i += 100) {
      await env.DB.batch(deleteCanonStmts.slice(i, i + 100));
    }
    cancelledCanonical = cancelledCanonicalIds.length;
  }

  const nextMissJson = JSON.stringify(missMap);

  const canonicalIdRows = await env.DB.prepare(
    `SELECT id, platform_id, normalized_title, region, source, variants
     FROM canonical_releases
     WHERE platform_id IN (26, 27)
       AND source IN ('nscollectors', 'nscollectors_upcoming')`,
  ).all<{
    id: number;
    platform_id: number;
    normalized_title: string;
    region: string | null;
    source: string;
    variants: string | null;
  }>();
  const canonicalIdMap = new Map<string, number>();
  for (const row of canonicalIdRows.results || []) {
    canonicalIdMap.set(
      `${row.platform_id}::${row.normalized_title}::${row.region || 'World'}::${row.source}::${row.variants || ''}`,
      row.id,
    );
  }

  const gamesRes = await env.DB.prepare(
    'SELECT stable_id, id, title, platform_id, igdb_id, version_parent_igdb_id, bundle_parent_id, metadata_json FROM games WHERE platform_id IN (26, 27)',
  ).all<{
    stable_id: number;
    id: string;
    title: string;
    platform_id: number;
    igdb_id: number | null;
    version_parent_igdb_id: number | null;
    bundle_parent_id: number | null;
    metadata_json: string | null;
  }>();
  const nsGames = gamesRes.results || [];
  const nsExclusivityGuard = new CanonicalLinkingExclusivityGuard(nsGames);
  const nsGameById = new Map(nsGames.map((g) => [g.stable_id, g]));

  const existingRelsRes = await env.DB.prepare(
    `SELECT r.id, r.game_id, r.region, r.variants, r.canonical_release_id, r.verified_source,
            cr.raw_title AS cr_raw_title
     FROM game_releases r
     JOIN games g ON g.stable_id = r.game_id
     LEFT JOIN canonical_releases cr ON cr.id = r.canonical_release_id
     WHERE g.platform_id IN (26, 27)`,
  ).all<{
    id: string;
    game_id: number;
    region: string | null;
    variants: string | null;
    canonical_release_id: number | null;
    verified_source: string | null;
    cr_raw_title: string | null;
  }>();

  const existingRelsByGame = new Map<
    number,
    Array<{
      id: string;
      game_id: number;
      region: string | null;
      variants: string | null;
      canonical_release_id: number | null;
      verified_source: string | null;
    }>
  >();
  for (const rel of existingRelsRes.results || []) {
    const arr = existingRelsByGame.get(rel.game_id) || [];
    arr.push(rel);
    existingRelsByGame.set(rel.game_id, arr);
    if (rel.canonical_release_id != null) {
      const ownerGame = nsGameById.get(rel.game_id);
      if (ownerGame) {
        nsExclusivityGuard.recordExistingLink(ownerGame, {
          id: rel.canonical_release_id,
          platform_id: ownerGame.platform_id,
          raw_title: rel.cr_raw_title,
          variants: rel.variants,
        });
      }
    }
  }

  const exactGameByPlatformNorm = new Map<string, number>();
  const existingGameByPlatformNorm = new Map<string, number>();
  const existingGameByPlatformIgdb = new Map<
    string,
    { stable_id: number; title: string }
  >();
  for (const g of nsGames) {
    if (g.bundle_parent_id == null && g.igdb_id && Number(g.igdb_id) > 0) {
      const igdbKey = `${g.platform_id}::${g.igdb_id}`;
      if (!existingGameByPlatformIgdb.has(igdbKey)) {
        existingGameByPlatformIgdb.set(igdbKey, {
          stable_id: g.stable_id,
          title: g.title,
        });
      }
    }
    const norm = normalizeTitleForMatching(g.title);
    if (norm && !exactGameByPlatformNorm.has(`${g.platform_id}::${norm}`)) {
      exactGameByPlatformNorm.set(`${g.platform_id}::${norm}`, g.stable_id);
    }
    if (norm && !existingGameByPlatformNorm.has(`${g.platform_id}::${norm}`)) {
      existingGameByPlatformNorm.set(`${g.platform_id}::${norm}`, g.stable_id);
    }
    const strippedNorm = normalizeTitleForMatching(
      stripEditionSuffix(g.title, {
        hasEntity: (cand) => nsExclusivityGuard.hasEntity(g.platform_id, cand),
      }),
    );
    if (
      strippedNorm &&
      !existingGameByPlatformNorm.has(`${g.platform_id}::${strippedNorm}`)
    ) {
      existingGameByPlatformNorm.set(
        `${g.platform_id}::${strippedNorm}`,
        g.stable_id,
      );
    }
  }

  let matchedGames = 0;
  let linkedReleases = 0;
  let upgradedReleases = 0;
  const matchedDatesToFill = new Map<number, string>();
  const linkOrUpgradeStmts: D1PreparedStatement[] = [];
  const pendingIngest = new Map<string, (typeof entries)[0]>();
  const NSCOLLECTORS_AUTO_INGEST_CAP = 20;
  let cappedPendingIngest = false;

  for (const entry of entries) {
    const cr = entry.release;
    const strippedNorm = normalizeTitleForMatching(
      stripEditionSuffix(cr.raw_title, {
        hasEntity: (cand) => nsExclusivityGuard.hasEntity(cr.platform_id, cand),
      }),
    );
    const exactMatchId = exactGameByPlatformNorm.get(
      `${cr.platform_id}::${cr.normalized_title}`,
    );
    let existingStableId: number | undefined;
    if (exactMatchId !== undefined) {
      const exactGame = nsGameById.get(exactMatchId);
      if (
        exactGame &&
        nsExclusivityGuard.validateMatchSequelAndAlias(exactGame, {
          platform_id: cr.platform_id,
          raw_title: cr.raw_title,
          variants: cr.variants,
        }).valid
      ) {
        existingStableId = exactMatchId;
      }
    }
    if (existingStableId === undefined) {
      const fallbackId =
        existingGameByPlatformNorm.get(
          `${cr.platform_id}::${cr.normalized_title}`,
        ) ??
        (strippedNorm
          ? existingGameByPlatformNorm.get(`${cr.platform_id}::${strippedNorm}`)
          : undefined);
      if (fallbackId !== undefined) {
        const fallbackGame = nsGameById.get(fallbackId);
        if (
          fallbackGame &&
          !nsExclusivityGuard.isEditionOwnedByAnotherGame(
            fallbackGame,
            cr.raw_title,
            cr.platform_id,
          ) &&
          nsExclusivityGuard.validateMatchSequelAndAlias(fallbackGame, {
            platform_id: cr.platform_id,
            raw_title: cr.raw_title,
            variants: cr.variants,
          }).valid
        ) {
          existingStableId = fallbackId;
        }
      }
    }
    if (existingStableId !== undefined) {
      matchedGames++;
      if (entry.releaseDate && !matchedDatesToFill.has(existingStableId)) {
        matchedDatesToFill.set(existingStableId, entry.releaseDate);
      }
      const canonId = canonicalIdMap.get(
        `${cr.platform_id}::${cr.normalized_title}::${cr.region || 'World'}::${cr.source}::${cr.variants || ''}`,
      );
      const targetGame = nsGameById.get(existingStableId);
      const rels = existingRelsByGame.get(existingStableId) || [];
      const existingMasterOrSame =
        canonId != null
          ? rels.find((r) => r.canonical_release_id === canonId)
          : undefined;
      if (canonId != null && existingMasterOrSame) {
        if (cr.source === 'nscollectors') {
          const upcomingDup = rels.find(
            (r) =>
              r.id !== existingMasterOrSame.id &&
              r.verified_source === 'nscollectors_upcoming' &&
              regionsOverlap(r.region, cr.region || 'USA'),
          );
          if (upcomingDup) {
            linkOrUpgradeStmts.push(
              env.DB.prepare(
                `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media, has_case, has_manual)
                   SELECT user_id, ?, ownership_status, has_media, has_case, has_manual
                   FROM user_game_releases
                   WHERE release_id = ?
                   ON CONFLICT(user_id, release_id) DO UPDATE SET
                     ownership_status = CASE
                       WHEN user_game_releases.ownership_status = 1 OR excluded.ownership_status = 1 THEN 1
                       WHEN user_game_releases.ownership_status = 3 OR excluded.ownership_status = 3 THEN 3
                       WHEN user_game_releases.ownership_status = 4 OR excluded.ownership_status = 4 THEN 4
                       WHEN user_game_releases.ownership_status = 2 OR excluded.ownership_status = 2 THEN 2
                       ELSE excluded.ownership_status
                     END,
                     has_media = MAX(user_game_releases.has_media, excluded.has_media),
                     has_case = CASE
                       WHEN (user_game_releases.ownership_status IN (1, 3, 4) OR excluded.ownership_status IN (1, 3, 4))
                       THEN MAX(user_game_releases.has_case, excluded.has_case)
                       ELSE 0
                     END,
                     has_manual = CASE
                       WHEN (user_game_releases.ownership_status IN (1, 3, 4) OR excluded.ownership_status IN (1, 3, 4))
                       THEN MAX(user_game_releases.has_manual, excluded.has_manual)
                       ELSE 0
                     END`,
              ).bind(existingMasterOrSame.id, upcomingDup.id),
              env.DB.prepare(
                `DELETE FROM user_game_releases WHERE release_id = ?`,
              ).bind(upcomingDup.id),
              env.DB.prepare(`DELETE FROM game_releases WHERE id = ?`).bind(
                upcomingDup.id,
              ),
            );
            const dupIdx = rels.indexOf(upcomingDup);
            if (dupIdx >= 0) rels.splice(dupIdx, 1);
            upgradedReleases++;
          }
        }
        continue;
      }
      if (
        canonId != null &&
        targetGame &&
        nsExclusivityGuard.canClaim(targetGame, {
          id: canonId,
          platform_id: cr.platform_id,
          raw_title: cr.raw_title,
          variants: cr.variants,
        })
      ) {
        const unlinked = rels.find(
          (r) =>
            r.canonical_release_id == null &&
            regionsOverlap(r.region, cr.region || 'USA'),
        );
        if (unlinked) {
          unlinked.canonical_release_id = canonId;
          unlinked.verified_source = cr.source;
          nsExclusivityGuard.markClaimed(targetGame, {
            id: canonId,
            platform_id: cr.platform_id,
            raw_title: cr.raw_title,
            variants: cr.variants,
          });
          linkedReleases++;
          linkOrUpgradeStmts.push(
            env.DB.prepare(
              `UPDATE game_releases
                 SET canonical_release_id = ?,
                     verified_source = ?,
                     serial_code = COALESCE(serial_code, ?),
                     canonical_title = COALESCE(canonical_title, ?),
                     publisher = COALESCE(publisher, ?),
                     notes = COALESCE(notes, ?),
                     variants = COALESCE(variants, ?),
                     release_date = COALESCE(release_date, ?)
                 WHERE id = ?
                   AND canonical_release_id IS NULL
                   AND NOT EXISTS (
                     SELECT 1 FROM game_releases gr2
                     WHERE gr2.game_id = game_releases.game_id
                       AND gr2.canonical_release_id = ?
                       AND gr2.id != game_releases.id
                   )`,
            ).bind(
              canonId,
              cr.source,
              cr.serial_code ?? null,
              cr.raw_title ?? null,
              cr.publisher ?? null,
              cr.notes ?? null,
              cr.variants ?? null,
              entry.releaseDate ?? null,
              unlinked.id,
              canonId,
            ),
          );
        } else if (cr.source === 'nscollectors') {
          const upcomingRel = rels.find(
            (r) =>
              r.verified_source === 'nscollectors_upcoming' &&
              r.canonical_release_id !== canonId &&
              regionsOverlap(r.region, cr.region || 'USA'),
          );
          if (upcomingRel) {
            upcomingRel.canonical_release_id = canonId;
            upcomingRel.verified_source = 'nscollectors';
            nsExclusivityGuard.markClaimed(targetGame, {
              id: canonId,
              platform_id: cr.platform_id,
              raw_title: cr.raw_title,
              variants: cr.variants,
            });
            upgradedReleases++;
            linkOrUpgradeStmts.push(
              env.DB.prepare(
                `UPDATE game_releases
                   SET canonical_release_id = ?,
                       verified_source = 'nscollectors',
                       serial_code = COALESCE(serial_code, ?),
                       canonical_title = COALESCE(canonical_title, ?),
                       publisher = COALESCE(publisher, ?),
                       notes = COALESCE(notes, ?),
                       variants = COALESCE(?, variants),
                       release_date = COALESCE(?, release_date)
                   WHERE id = ?
                     AND NOT EXISTS (
                       SELECT 1 FROM game_releases gr2
                       WHERE gr2.game_id = game_releases.game_id
                         AND gr2.canonical_release_id = ?
                         AND gr2.id != game_releases.id
                     )`,
              ).bind(
                canonId,
                cr.serial_code ?? null,
                cr.raw_title ?? null,
                cr.publisher ?? null,
                cr.notes ?? null,
                cr.variants ?? null,
                entry.releaseDate ?? null,
                upcomingRel.id,
                canonId,
              ),
            );
          }
        }
      }
      continue;
    }

    const ingestCanonId = canonicalIdMap.get(
      `${cr.platform_id}::${cr.normalized_title}::${cr.region || 'World'}::${cr.source}::${cr.variants || ''}`,
    );
    if (ingestCanonId == null) continue;
    const ingestKey = `${cr.platform_id}::${cr.normalized_title}`;
    if (!pendingIngest.has(ingestKey)) {
      if (pendingIngest.size < NSCOLLECTORS_AUTO_INGEST_CAP) {
        pendingIngest.set(ingestKey, entry);
      } else {
        cappedPendingIngest = true;
      }
    }
  }

  for (let i = 0; i < linkOrUpgradeStmts.length; i += 100) {
    await env.DB.batch(linkOrUpgradeStmts.slice(i, i + 100));
  }

  const releaseDateStmts: D1PreparedStatement[] = [];
  for (const [stableId, relDate] of matchedDatesToFill.entries()) {
    releaseDateStmts.push(
      env.DB.prepare(
        `UPDATE game_releases SET release_date = ? WHERE game_id = ? AND release_date IS NULL`,
      ).bind(relDate, stableId),
    );
  }
  for (let i = 0; i < releaseDateStmts.length; i += 100) {
    await env.DB.batch(releaseDateStmts.slice(i, i + 100));
  }

  let ingestedGames = 0;
  let nsIgdbTransientError = false;
  if (pendingIngest.size > 0) {
    let isColdStartSeed: boolean;
    try {
      const seedRow = await env.DB.prepare(
        "SELECT value FROM sync_state WHERE key = 'nscollectors_seed_completed'",
      ).first<{ value: string }>();
      isColdStartSeed = seedRow?.value !== '1';
    } catch {
      isColdStartSeed = true;
    }

    const { byId: platformById } = await loadPlatformLookupMaps(env);
    const igdbLookupItems = Array.from(pendingIngest.entries())
      .map(([key, entry]) => ({
        key,
        title: entry.release.raw_title,
        normalizedTitle: entry.release.normalized_title,
        igdbPlatformId:
          platformById.get(entry.release.platform_id)?.igdbId ?? null,
      }))
      .filter((i) => i.igdbPlatformId && i.igdbPlatformId > 0);
    const igdbMetaMap =
      igdbLookupItems.length > 0
        ? await fetchIgdbMetadataForTitles(env, igdbLookupItems, {
            onTransientError: () => {
              nsIgdbTransientError = true;
            },
          })
        : new Map<string, IgdbGameMeta>();

    const usedSlugs = new Set<string>();
    const ingestedForRules: Array<{
      stableId: number;
      platformId: number;
      canonicalSeries?: string | null;
      seriesTrackable?: boolean;
      title?: string;
      platformName?: string | null;
      gameSlug?: string;
      releases: Array<{ id: string; region: string | null }>;
    }> = [];

    for (const [key, entry] of pendingIngest.entries()) {
      const cr = entry.release;
      const igdbMeta = igdbMetaMap.get(key) ?? null;
      const canonicalId =
        canonicalIdMap.get(
          `${cr.platform_id}::${cr.normalized_title}::${cr.region || 'World'}::${cr.source}::${cr.variants || ''}`,
        ) ?? null;
      if (canonicalId == null) continue;

      const extractedEd = nsExclusivityGuard.hasEntity(
        cr.platform_id,
        cr.raw_title,
      )
        ? { baseTitle: cr.raw_title, edition: null }
        : extractPhysicalEditionForVariant(cr.raw_title);
      const effectiveVariants = cr.variants || extractedEd.edition || null;

      if (igdbMeta?.igdb_id) {
        const existingTarget = existingGameByPlatformIgdb.get(
          `${cr.platform_id}::${igdbMeta.igdb_id}`,
        );
        const existingTargetMeta = existingTarget
          ? nsGameById.get(existingTarget.stable_id)
          : undefined;
        if (existingTarget) {
          const targetRels =
            existingRelsByGame.get(existingTarget.stable_id) || [];
          const alreadyHasCanon = targetRels.some(
            (r) => r.canonical_release_id === canonicalId,
          );
          const isSubsumedByTarget = targetRels.some(
            (r) =>
              regionsOverlap(r.region, cr.region || 'USA') &&
              (isCoarseReleaseSubsumedByExisting(
                [
                  {
                    region: r.region,
                    variants: r.variants,
                    verified_source: r.verified_source,
                  },
                ],
                {
                  region: cr.region || 'USA',
                  variants: effectiveVariants,
                  source: cr.source ?? null,
                },
              ) ||
                (r.canonical_release_id != null &&
                  !isCoarseExistenceSource(r.verified_source))),
          );
          const canClaimForTarget =
            !existingTargetMeta ||
            nsExclusivityGuard.canClaim(existingTargetMeta, {
              id: canonicalId,
              platform_id: cr.platform_id,
              raw_title: cr.raw_title,
              variants: effectiveVariants,
            });
          if (!alreadyHasCanon && !isSubsumedByTarget && canClaimForTarget) {
            if (existingTargetMeta) {
              nsExclusivityGuard.markClaimed(existingTargetMeta, {
                id: canonicalId,
                platform_id: cr.platform_id,
                raw_title: cr.raw_title,
                variants: effectiveVariants,
              });
            }
            const relSlug = nextSequentialReleaseId(
              existingTarget.stable_id,
              targetRels.map((r) => r.id),
            );
            targetRels.push({
              id: relSlug,
              game_id: existingTarget.stable_id,
              region: cr.region || 'USA',
              variants: effectiveVariants,
              canonical_release_id: canonicalId,
              verified_source: cr.source ?? null,
            });
            existingRelsByGame.set(existingTarget.stable_id, targetRels);
            await env.DB.prepare(
              `INSERT INTO game_releases (
                 id, game_id, region, variants, release_date, canonical_release_id,
                 verified_source, serial_code, canonical_title, publisher, notes
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT DO NOTHING`,
            )
              .bind(
                relSlug,
                existingTarget.stable_id,
                cr.region || 'USA',
                effectiveVariants,
                entry.releaseDate ?? null,
                canonicalId,
                cr.source ?? null,
                cr.serial_code ?? null,
                cr.raw_title ?? null,
                cr.publisher ?? null,
                cr.notes ?? null,
              )
              .run();
            linkedReleases++;
          }
          continue;
        }
      }
      const platInfo = platformById.get(cr.platform_id);
      const canonicalTitle = resolveCanonicalDisplayTitle(
        extractedEd.baseTitle || cr.raw_title,
        igdbMeta?.name,
      );
      const canonicalSeries = computeGameCanonicalSeries({
        title: canonicalTitle,
        collections: igdbMeta?.collections ?? undefined,
        franchises: igdbMeta?.franchises ?? undefined,
        collectionsList: igdbMeta?.collections_list,
        franchisesList: igdbMeta?.franchises_list,
        metadata_json: igdbMeta?.metadata_json ?? null,
      });

      const inserted = await insertCatalogGameWithReleases(env, {
        title: canonicalTitle,
        platformId: cr.platform_id,
        platformSlugHint: platInfo?.displayName || platInfo?.name,
        region: cr.region || 'USA',
        canonicalSeries,
        igdbMeta,
        usedSlugs,
        releases: [
          {
            slugSuffix: (cr.region || 'usa').toLowerCase(),
            region: cr.region || 'USA',
            variants: effectiveVariants,
            releaseDate: entry.releaseDate ?? null,
            canonicalReleaseId: canonicalId,
            verifiedSource: cr.source ?? null,
            serialCode: cr.serial_code ?? null,
            canonicalTitle: cr.raw_title ?? null,
            publisher: cr.publisher ?? null,
            notes: cr.notes ?? null,
          },
        ],
      });
      if (!inserted) continue;

      if (igdbMeta?.igdb_id) {
        existingGameByPlatformIgdb.set(
          `${cr.platform_id}::${igdbMeta.igdb_id}`,
          { stable_id: inserted.stableId, title: canonicalTitle },
        );
      }

      ingestedGames++;
      ingestedForRules.push({
        stableId: inserted.stableId,
        platformId: cr.platform_id,
        canonicalSeries,
        seriesTrackable: isSeriesTrackable({
          title: canonicalTitle,
          collections: igdbMeta?.collections,
          franchises: igdbMeta?.franchises,
        }),
        title: canonicalTitle,
        platformName: platInfo?.displayName || platInfo?.name || null,
        gameSlug: inserted.gameSlug || String(inserted.stableId),
        ...(inserted.existingReleaseIds
          ? {
              existingReleaseIds: inserted.existingReleaseIds,
              isExistingCatalogGame: true,
            }
          : {}),
        releases: inserted.insertedReleases,
      });
    }

    if (ingestedForRules.length > 0) {
      await evaluateTrackingRulesForNewGames(env, ingestedForRules, {
        notifySubscribers: !isColdStartSeed,
      });
      invalidateSeriesScanCache();
      await invalidateCatalogManifest(env);
      await markDbDirty(env);
    }

    if (isColdStartSeed) {
      try {
        await env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('nscollectors_seed_completed', '1', CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = CURRENT_TIMESTAMP`,
        ).run();
      } catch {
        // Ignore in minimal schemas
      }
    }
  }

  if (insertCanonicalStmts.length > 0 || cancelledCanonical > 0) {
    await markCanonicalReleasesDirty(env);
  }
  if (
    insertCanonicalStmts.length > 0 ||
    ingestedGames > 0 ||
    releaseDateStmts.length > 0 ||
    linkOrUpgradeStmts.length > 0 ||
    cancelledReleasesRemoved > 0
  ) {
    await markCatalogChunksDirty(env);
  }
  if (cancelledCanonical > 0 && ingestedGames === 0) {
    invalidateSeriesScanCache();
    await invalidateCatalogManifest(env);
    await markDbDirty(env);
  }
  if (nextMissJson !== prevMissJson) {
    try {
      await env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at) VALUES ('nscollectors_upcoming_missing_v1', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      )
        .bind(nextMissJson)
        .run();
    } catch {
      // Ignore in minimal schemas
    }
  }
  if (!cappedPendingIngest && !nsIgdbTransientError) {
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at) VALUES ('nscollectors_sync_hash', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
      .bind(currentHash)
      .run();
  }

  return {
    checked: true,
    hashMatch: false,
    addedCanonical: insertCanonicalStmts.length,
    matchedGames,
    ingestedGames,
    linkedReleases,
    upgradedReleases,
    cancelledCanonical,
    cappedPendingIngest,
  };
}

const WORKER_RETRO_DATS_PER_RUN = 3;

type WorkerDatTarget =
  | {
      kind: 'redump';
      platformId: number;
      name: string;
      slug: string;
      redumpInfoSlug: string;
      canonicalFileName?: string;
    }
  | {
      kind: 'nointro';
      platformId: number;
      name: string;
      slug: string;
      noIntroTarget: NoIntroPlatformTarget;
      canonicalFileName?: string;
    }
  | {
      kind: 'mame_neogeo';
      platformId: number;
      name: string;
      slug: string;
      canonicalFileName?: string;
    };

function buildWorkerDatTargetPools(): {
  activeTargets: WorkerDatTarget[];
  retroTargets: WorkerDatTarget[];
} {
  const activeTargets: WorkerDatTarget[] = REDUMP_WIP_TARGETS.map((t) => ({
    kind: 'redump' as const,
    platformId: t.platformId,
    name: t.name,
    slug: t.slug,
    redumpInfoSlug: t.redumpInfoSlug,
    canonicalFileName: t.canonicalFileName,
  }));
  const retroTargets: WorkerDatTarget[] = [
    ...REDUMP_TARGETS.map((t) => ({
      kind: 'redump' as const,
      platformId: t.platformId,
      name: t.name,
      slug: t.slug,
      redumpInfoSlug: t.redumpInfoSlug,
      canonicalFileName: t.canonicalFileName,
    })),
    ...NO_INTRO_TARGETS.filter((t) => !t.manualOnly).map((t) => ({
      kind: 'nointro' as const,
      platformId: t.platformId,
      name: t.name,
      slug: getNoIntroSlug(t),
      noIntroTarget: t,
      canonicalFileName: t.canonicalFileName,
    })),
    {
      kind: 'mame_neogeo' as const,
      platformId: 9,
      name: 'SNK Neo Geo AES',
      slug: 'neogeo',
    },
  ];
  return { activeTargets, retroTargets };
}

function getCandidateUrlsForWorkerDatTarget(target: WorkerDatTarget): string[] {
  if (target.kind === 'redump') {
    return [getRedumpInfoDatUrl(target.redumpInfoSlug)];
  }
  if (target.kind === 'nointro') {
    return [getNoIntroSpludlowUrl(target.noIntroTarget)];
  }
  return [MAME_NEOGEO_XML_URL];
}

function hasValidWorkerDatPayload(
  targetKind: WorkerDatTarget['kind'],
  text: string,
): boolean {
  if (targetKind === 'mame_neogeo') {
    return text.includes('<softwarelist');
  }
  if (targetKind === 'nointro') {
    return text.includes('<datafile');
  }
  return (
    text.includes('<datafile') ||
    text.includes('clrmamepro') ||
    text.includes('game (')
  );
}

/**
 * In-Worker streaming canonical DAT & software-list synchronization:
 * - Redump optical archives (`redump.info`)
 * - No-Intro cartridge/handheld XMLs (Spludlow Datomatic XML mirror, `isPlatformMatch` guarded)
 * - MAME official Neo Geo AES software list (`hash/neogeo.xml`)
 *
 * Uses HEAD (`ETag` / `Last-Modified`) and WebCrypto SHA-256 gating so unchanged
 * sources incur zero D1 canonical writes, and merges changed entries via the shared
 * 4-tier hierarchy and unlinked `game_releases` linker.
 */
export async function syncWorkerDats(
  env: Env,
  options?: {
    force?: boolean;
    mode?: 'active' | 'retro' | 'all';
    targetSlugs?: string[];
    maxWriteBudget?: number;
  },
): Promise<{
  skipped: boolean;
  reason?: string;
  targetsChecked: number;
  targetsUpdated: number;
  addedCanonical: number;
  upgradedCanonical: number;
  enrichedCanonical: number;
  requeuedCanonical: number;
  linkedReleases: number;
  writesUsed: number;
  retroCursor: number;
  results: Array<{
    slug: string;
    platformId: number;
    status: 'updated' | 'unchanged' | 'error' | 'budget_capped';
    entriesParsed?: number;
    error?: string;
  }>;
}> {
  const tier = await resolveWorkerPlanTier(env);
  if (tier === 'free' && !options?.force) {
    return {
      skipped: true,
      reason: 'free_tier_mode',
      targetsChecked: 0,
      targetsUpdated: 0,
      addedCanonical: 0,
      upgradedCanonical: 0,
      enrichedCanonical: 0,
      requeuedCanonical: 0,
      linkedReleases: 0,
      writesUsed: 0,
      retroCursor: 0,
      results: [],
    };
  }

  const { activeTargets, retroTargets: RETRO_DAT_TARGETS } =
    buildWorkerDatTargetPools();
  const allTargets = [...activeTargets, ...RETRO_DAT_TARGETS];
  let retroCursor = 0;
  try {
    const cursorRow = await env.DB.prepare(
      'SELECT value FROM sync_state WHERE key = ?',
    )
      .bind(WORKER_DAT_RETRO_CURSOR_KEY)
      .first<{ value: string }>();
    const parsed = parseInt(cursorRow?.value || '0', 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      retroCursor = parsed;
    }
  } catch {
    // Ignore missing sync_state key in minimal schemas
  }

  const startRetroCursor = retroCursor;
  let selectedTargets: WorkerDatTarget[] = activeTargets;
  if (options?.targetSlugs && options.targetSlugs.length > 0) {
    const wanted = new Set(options.targetSlugs.map((s) => s.toLowerCase()));
    selectedTargets = allTargets.filter((t) =>
      wanted.has(t.slug.toLowerCase()),
    );
  } else if (options?.mode === 'retro') {
    if (RETRO_DAT_TARGETS.length > 0) {
      const count = Math.min(
        WORKER_RETRO_DATS_PER_RUN,
        RETRO_DAT_TARGETS.length,
      );
      selectedTargets = [];
      for (let i = 0; i < count; i++) {
        selectedTargets.push(
          RETRO_DAT_TARGETS[(startRetroCursor + i) % RETRO_DAT_TARGETS.length],
        );
      }
    } else {
      selectedTargets = [];
    }
  } else if (options?.mode === 'all') {
    selectedTargets = allTargets;
  }

  const platformLookupById = selectedTargets.some((t) => t.kind === 'nointro')
    ? (await loadPlatformLookupMaps(env)).byId
    : null;

  const maxBudget = options?.maxWriteBudget ?? 40_000;
  let totalWritesUsed = 0;
  let addedCanonical = 0;
  let upgradedCanonical = 0;
  let enrichedCanonical = 0;
  let requeuedCanonical = 0;
  let linkedReleases = 0;
  let linkedCanonicalMutated = false;
  let targetsUpdated = 0;
  let contiguousRetroDone = 0;
  let retroCursorBlocked = false;
  const results: Array<{
    slug: string;
    platformId: number;
    status: 'updated' | 'unchanged' | 'error' | 'budget_capped';
    entriesParsed?: number;
    error?: string;
  }> = [];

  for (const target of selectedTargets) {
    if (totalWritesUsed >= maxBudget) {
      retroCursorBlocked = true;
      results.push({
        slug: target.slug,
        platformId: target.platformId,
        status: 'budget_capped',
      });
      continue;
    }

    const metaKey = `${WORKER_DAT_SYNC_META_PREFIX}${target.slug}`;
    let prevMeta: {
      url?: string | null;
      etag?: string | null;
      lastModified?: string | null;
      sha256?: string | null;
    } = {};
    try {
      const metaRow = await env.DB.prepare(
        'SELECT value FROM sync_state WHERE key = ?',
      )
        .bind(metaKey)
        .first<{ value: string }>();
      if (metaRow?.value) {
        prevMeta = JSON.parse(metaRow.value) as typeof prevMeta;
      }
    } catch {
      // Ignore malformed/missing DAT metadata
    }

    const candidateUrls = getCandidateUrlsForWorkerDatTarget(target);
    const reqHeaders: Record<string, string> = {
      'User-Agent': 'CollectionTracker/2.0 (DatSync)',
      Accept:
        target.kind === 'mame_neogeo'
          ? 'application/xml,text/xml,*/*'
          : 'application/zip,application/xml,text/xml,text/plain,*/*',
    };

    try {
      let headEtag: string | null = null;
      let headLastMod: string | null = null;
      const headUrl = prevMeta.url || candidateUrls[0];
      if (
        !options?.force &&
        headUrl &&
        (prevMeta.etag || prevMeta.lastModified)
      ) {
        try {
          const headRes = await fetch(headUrl, {
            method: 'HEAD',
            headers: reqHeaders,
            signal: AbortSignal.timeout(8000),
          });
          if (headRes.ok) {
            headEtag = headRes.headers.get('etag');
            headLastMod = headRes.headers.get('last-modified');
            const etagMatched = Boolean(
              headEtag && prevMeta.etag && headEtag === prevMeta.etag,
            );
            const lastModMatched = Boolean(
              headLastMod &&
              prevMeta.lastModified &&
              headLastMod === prevMeta.lastModified,
            );
            if (etagMatched || (!headEtag && lastModMatched)) {
              if (!retroCursorBlocked) contiguousRetroDone++;
              results.push({
                slug: target.slug,
                platformId: target.platformId,
                status: 'unchanged',
              });
              continue;
            }
          }
        } catch {
          // Proceed to GET if HEAD is unsupported or times out
        }
      }

      let resolvedPayload: {
        datText: string;
        sha256: string;
        etag: string | null;
        lastModified: string | null;
        url: string;
      } | null = null;
      let matchedUnchangedHash = false;
      let lastFetchError = 'Empty DAT response';

      for (const candidateUrl of candidateUrls) {
        try {
          const res = await fetch(candidateUrl, {
            headers: reqHeaders,
            signal: AbortSignal.timeout(20_000),
          });
          if (!res.ok) {
            lastFetchError = `HTTP ${res.status}`;
            continue;
          }

          const bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.byteLength === 0) {
            lastFetchError = 'Empty DAT response';
            continue;
          }

          const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
          const sha256 = Array.from(new Uint8Array(hashBuf))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');

          const zipped = isZipBuffer(bytes);
          if (
            zipped &&
            !options?.force &&
            prevMeta.sha256 &&
            prevMeta.sha256 === sha256
          ) {
            matchedUnchangedHash = true;
            break;
          }

          let datText: string;
          if (zipped) {
            const extracted = await extractFirstMatchingZipEntry(
              bytes,
              // Safe regex boundary: selects .dat or .xml payload inside downloaded Redump/No-Intro ZIP archives.
              (fileName) =>
                !fileName.endsWith('/') &&
                (/\.(dat|xml)$/i.test(fileName) || !fileName.includes('.')),
            );
            datText = extracted.text();
          } else {
            datText = new TextDecoder('utf-8').decode(bytes);
          }

          if (!hasValidWorkerDatPayload(target.kind, datText)) {
            lastFetchError =
              target.kind === 'mame_neogeo'
                ? 'Invalid MAME neogeo.xml response: missing <softwarelist>'
                : 'Downloaded content is not a valid DAT datafile';
            continue;
          }

          if (
            !options?.force &&
            prevMeta.sha256 &&
            prevMeta.sha256 === sha256
          ) {
            matchedUnchangedHash = true;
            break;
          }

          resolvedPayload = {
            datText,
            sha256,
            etag: res.headers.get('etag') || headEtag,
            lastModified: res.headers.get('last-modified') || headLastMod,
            url: candidateUrl,
          };
          break;
        } catch (candidateErr) {
          lastFetchError =
            candidateErr instanceof Error
              ? candidateErr.message
              : String(candidateErr);
        }
      }

      if (matchedUnchangedHash) {
        if (!retroCursorBlocked) contiguousRetroDone++;
        results.push({
          slug: target.slug,
          platformId: target.platformId,
          status: 'unchanged',
        });
        continue;
      }

      if (!resolvedPayload) {
        retroCursorBlocked = true;
        results.push({
          slug: target.slug,
          platformId: target.platformId,
          status: 'error',
          error: lastFetchError,
        });
        continue;
      }

      let canonicalRows: CanonicalRelease[];
      if (target.kind === 'mame_neogeo') {
        canonicalRows = parseMameNeoGeoXml(resolvedPayload.datText);
      } else {
        const parsed = parseDatContent(
          resolvedPayload.datText,
          target.canonicalFileName || target.name,
        );
        if (
          target.kind === 'nointro' &&
          parsed.platformName &&
          parsed.platformName !== 'Unknown Platform'
        ) {
          const platEntry = platformLookupById?.get(target.platformId);
          const platRec = {
            id: target.platformId,
            name: platEntry?.name || target.name,
            display_name: platEntry?.displayName || target.name,
          };
          if (!isPlatformMatch(parsed.platformName, platRec)) {
            retroCursorBlocked = true;
            results.push({
              slug: target.slug,
              platformId: target.platformId,
              status: 'error',
              error: `DAT platform mismatch: header "${parsed.platformName}" does not match platform ${target.name} (#${target.platformId})`,
            });
            continue;
          }
        }
        const igdbCatalogNormalizedTitles = new Set<string>();
        try {
          const igdbGameRes = await env.DB.prepare(
            `SELECT title, metadata_json FROM games WHERE platform_id = ? AND igdb_id IS NOT NULL`,
          )
            .bind(target.platformId)
            .all<{ title: string; metadata_json: string | null }>();
          for (const gRow of igdbGameRes.results || []) {
            for (const cand of [
              gRow.title,
              cleanTitleWithoutParentheticals(gRow.title),
              normalizeInvertedArticle(gRow.title),
            ]) {
              const norm = normalizeTitleForMatching(cand);
              if (norm) igdbCatalogNormalizedTitles.add(norm);
            }
            if (gRow.metadata_json) {
              try {
                const parsedMeta = JSON.parse(gRow.metadata_json) as {
                  alternative_names?: Array<{ name?: string }>;
                };
                for (const alt of parsedMeta.alternative_names || []) {
                  const altNorm = normalizeTitleForMatching(alt?.name || '');
                  if (altNorm) igdbCatalogNormalizedTitles.add(altNorm);
                }
              } catch {
                // Ignore malformed metadata JSON
              }
            }
          }
        } catch {
          // Proceed cleanly on minimal test schemas lacking metadata_json/igdb_id
        }
        const deduped = deduplicateDatReleases(
          target.platformId,
          parsed.releases,
          { igdbCatalogNormalizedTitles },
        );
        canonicalRows = deduped.map((d) => ({
          platform_id: d.platform_id,
          raw_title: d.raw_title,
          normalized_title: d.normalized_title,
          region: d.region,
          variants: d.variants,
          also_released_as: d.also_released_as,
          packin_host_normalized_title: d.packin_host_normalized_title,
          rom_name: d.rom_name,
          rom_crc: d.rom_crc,
          serial_code: d.serial_code,
          publisher: d.publisher,
          notes: d.notes ?? null,
          source: 'dat',
        }));
      }

      const existingRows = await loadWorkerCanonicalMergeRows(
        env,
        `platform_id = ?`,
        [target.platformId],
      );

      const mergeRes = await applyWorkerCanonicalHierarchyMerge(
        env,
        canonicalRows,
        existingRows,
        {
          touchedPlatforms: [target.platformId],
          maxWriteBudget: Math.max(0, maxBudget - totalWritesUsed),
          loadPostInsertRows: async (plats, normKeys) => {
            const out: WorkerCanonicalMergeRow[] = [];
            const platPh = plats.map(() => '?').join(',');
            for (let i = 0; i < normKeys.length; i += 40) {
              const chunk = normKeys.slice(i, i + 40);
              const keyPh = chunk.map(() => '?').join(',');
              const r = await loadWorkerCanonicalMergeRows(
                env,
                `platform_id IN (${platPh}) AND normalized_title IN (${keyPh})`,
                [...plats, ...chunk],
              );
              out.push(...r);
            }
            return out;
          },
        },
      );

      totalWritesUsed += mergeRes.writesUsed;
      addedCanonical += mergeRes.addedCanonical;
      upgradedCanonical += mergeRes.upgradedCanonical;
      enrichedCanonical += mergeRes.enrichedCanonical;
      requeuedCanonical += mergeRes.requeuedCanonical;
      linkedReleases += mergeRes.linkedReleases;
      if (mergeRes.linkedCanonicalMutated) {
        linkedCanonicalMutated = true;
      }

      if (!mergeRes.truncated) {
        await env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES (?, ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
        )
          .bind(
            metaKey,
            JSON.stringify({
              url: resolvedPayload.url,
              etag: resolvedPayload.etag,
              lastModified: resolvedPayload.lastModified,
              sha256: resolvedPayload.sha256,
              releaseCount: canonicalRows.length,
              updatedAt: new Date().toISOString(),
            }),
          )
          .run();
        if (!retroCursorBlocked) contiguousRetroDone++;
        targetsUpdated++;
        results.push({
          slug: target.slug,
          platformId: target.platformId,
          status: 'updated',
          entriesParsed: canonicalRows.length,
        });
      } else {
        retroCursorBlocked = true;
        results.push({
          slug: target.slug,
          platformId: target.platformId,
          status: 'budget_capped',
          entriesParsed: canonicalRows.length,
        });
      }
    } catch (err) {
      retroCursorBlocked = true;
      results.push({
        slug: target.slug,
        platformId: target.platformId,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (options?.mode === 'retro' && RETRO_DAT_TARGETS.length > 0) {
    retroCursor =
      (startRetroCursor + contiguousRetroDone) % RETRO_DAT_TARGETS.length;
  }

  if (
    addedCanonical > 0 ||
    upgradedCanonical > 0 ||
    enrichedCanonical > 0 ||
    requeuedCanonical > 0
  ) {
    await markCanonicalReleasesDirty(env);
  }
  if (linkedReleases > 0 || linkedCanonicalMutated) {
    await markCatalogChunksDirty(env);
    await markDbDirty(env);
  }

  const nowIso = new Date().toISOString();
  try {
    if (options?.mode === 'retro') {
      await env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      )
        .bind(WORKER_DAT_RETRO_CURSOR_KEY, String(retroCursor))
        .run();
    }
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
      .bind(
        WORKER_DAT_SYNC_STATS_KEY,
        JSON.stringify({
          lastRunAt: nowIso,
          lastTargetsChecked: selectedTargets.length,
          lastChangedCount: targetsUpdated,
          retroCursor,
          addedCanonical,
          requeuedCanonical,
          linkedReleases,
          writesUsed: totalWritesUsed,
        }),
      )
      .run();
  } catch {
    // Ignore sync_state persistence failures in minimal schemas
  }

  return {
    skipped: false,
    targetsChecked: selectedTargets.length,
    targetsUpdated,
    addedCanonical,
    upgradedCanonical,
    enrichedCanonical,
    requeuedCanonical,
    linkedReleases,
    writesUsed: totalWritesUsed,
    retroCursor,
    results,
  };
}

export interface WorkerCanonicalMergeRow {
  id: number;
  platform_id: number;
  raw_title: string;
  normalized_title: string;
  region: string | null;
  variants: string | null;
  also_released_as?: string | null;
  packin_host_normalized_title?: string | null;
  rom_name?: string | null;
  rom_crc?: string | null;
  serial_code: string | null;
  barcode: string | null;
  publisher: string | null;
  notes?: string | null;
  source: string;
}

async function loadWorkerCanonicalMergeRows(
  env: Env,
  whereSql: string,
  bindParams: Array<string | number>,
): Promise<WorkerCanonicalMergeRow[]> {
  try {
    const res = await env.DB.prepare(
      `SELECT id, platform_id, raw_title, normalized_title, region, variants,
              also_released_as, packin_host_normalized_title, rom_name, rom_crc,
              serial_code, barcode, publisher, notes, source
       FROM canonical_releases
       WHERE ${whereSql}`,
    )
      .bind(...bindParams)
      .all<WorkerCanonicalMergeRow>();
    return res.results || [];
  } catch {
    const res = await env.DB.prepare(
      `SELECT id, platform_id, raw_title, normalized_title, region, variants,
              serial_code, barcode, publisher, source
       FROM canonical_releases
       WHERE ${whereSql}`,
    )
      .bind(...bindParams)
      .all<WorkerCanonicalMergeRow>();
    return res.results || [];
  }
}

/**
 * Shared hierarchy-aware canonical merge and sequel-guarded unlinked `game_releases`
 * linker for online Worker verification crons (`syncWorkerDats`, `syncWorkerPs5Db`, `syncWorkerSerialStation`).
 */
export async function applyWorkerCanonicalHierarchyMerge(
  env: Env,
  incoming: CanonicalRelease[],
  initialExisting: WorkerCanonicalMergeRow[],
  options: {
    touchedPlatforms: number[];
    maxWriteBudget: number;
    loadPostInsertRows: (
      platIds: number[],
      normKeys: string[],
    ) => Promise<WorkerCanonicalMergeRow[]>;
  },
): Promise<{
  addedCanonical: number;
  upgradedCanonical: number;
  enrichedCanonical: number;
  requeuedCanonical: number;
  linkedReleases: number;
  linkedCanonicalMutated: boolean;
  writesUsed: number;
  truncated: boolean;
}> {
  const byPlatKey = new Map<string, WorkerCanonicalMergeRow[]>();
  const byPlatCrc = new Map<string, WorkerCanonicalMergeRow[]>();
  const ownerByPlatCrc = new Map<string, WorkerCanonicalMergeRow>();
  const byPlatSerial = new Map<string, WorkerCanonicalMergeRow[]>();
  const rowsById = new Map<number, WorkerCanonicalMergeRow>();
  let nextSyntheticCanonicalId = -1;
  const pushIndexed = (
    map: Map<string, WorkerCanonicalMergeRow[]>,
    key: string,
    row: WorkerCanonicalMergeRow,
  ) => {
    const list = map.get(key) || [];
    if (!list.includes(row)) {
      list.push(row);
      map.set(key, list);
    }
  };
  const indexRow = (row: WorkerCanonicalMergeRow) => {
    if (row.id > 0) {
      rowsById.set(row.id, row);
    }
    const keys = new Set<string>([
      row.normalized_title,
      ...buildCanonicalLinkerMatchKeys(row.raw_title),
    ]);
    for (const k of keys) {
      if (!k) continue;
      pushIndexed(byPlatKey, `${row.platform_id}::${k}`, row);
    }
    const crcUpper = (row.rom_crc || '').trim().toUpperCase();
    if (crcUpper) {
      const platCrcKey = `${row.platform_id}::${crcUpper}`;
      pushIndexed(byPlatCrc, platCrcKey, row);
      if (!ownerByPlatCrc.has(platCrcKey)) {
        ownerByPlatCrc.set(platCrcKey, row);
      }
    }
    for (const st of normalizeSerialTokens(row.serial_code)) {
      pushIndexed(byPlatSerial, `${row.platform_id}::${st}`, row);
    }
  };

  for (const ex of initialExisting) {
    indexRow(ex);
  }

  let writesUsed = 0;
  let addedCanonical = 0;
  let upgradedCanonical = 0;
  let enrichedCanonical = 0;
  let truncated = false;
  const canonicalStmts: D1PreparedStatement[] = [];
  const mutatedExistingIds = new Set<number>();
  const upgradedFromNonMaterializableIds = new Set<number>();
  const isNonMaterializableRow = (source: string) =>
    isStorefrontExistenceSource(source);
  const enrichedGuard = new Set<string>();
  const seenIncomingExact = new Set<string>();
  const newlyInsertedNormKeys = new Set<string>();

  for (const rel of incoming) {
    if (writesUsed + 5 > options.maxWriteBudget) {
      truncated = true;
      break;
    }
    const regionVal = rel.region || null;
    const variantsVal = isStorefrontExistenceSource(rel.source)
      ? null
      : rel.variants || null;
    const alsoReleasedVal = rel.also_released_as || null;
    const packinVal = rel.packin_host_normalized_title || null;
    const romNameVal = rel.rom_name || null;
    const romCrcVal = rel.rom_crc || null;
    const romCrcUpper = (romCrcVal || '').trim().toUpperCase();
    const serialVal = rel.serial_code || null;
    const barcodeVal = rel.barcode || null;
    const publisherVal = rel.publisher || null;
    const notesVal = rel.notes || null;
    const exactSig = `${rel.platform_id}::${rel.source}::${rel.normalized_title}::${regionVal || ''}::${variantsVal || ''}::${romCrcUpper}::${serialVal || ''}`;
    if (seenIncomingExact.has(exactSig)) continue;
    seenIncomingExact.add(exactSig);

    const relKeys = new Set<string>([
      rel.normalized_title,
      ...buildCanonicalLinkerMatchKeys(rel.raw_title),
    ]);
    const seenCand = new Set<WorkerCanonicalMergeRow>();
    const candidates: WorkerCanonicalMergeRow[] = [];
    const considerCandidate = (
      c: WorkerCanonicalMergeRow,
      allowVariantShiftOnSerialOrCrc: boolean,
    ) => {
      if (seenCand.has(c)) return;
      seenCand.add(c);
      if (!areCanonicalTitlesSequelCompatible(c.raw_title, rel.raw_title)) {
        return;
      }
      const cDisc = extractDiscLabel(c.rom_name || c.raw_title);
      const rDisc = extractDiscLabel(romNameVal || rel.raw_title);
      if (cDisc && rDisc && cDisc.toLowerCase() !== rDisc.toLowerCase()) {
        return;
      }
      const cCrcUpper = (c.rom_crc || '').trim().toUpperCase();
      const sameCrc = Boolean(romCrcUpper && cCrcUpper === romCrcUpper);
      if (!sameCrc && !regionsOverlap(c.region, regionVal)) return;
      const sameVariants = (c.variants || null) === variantsVal;
      if (!sameVariants) {
        if (!allowVariantShiftOnSerialOrCrc) return;
        const canCollapseNullCrcPair =
          (!cCrcUpper || !romCrcUpper) &&
          serialCodesOverlap(c.serial_code, serialVal) &&
          (isVariantRedundantWithTitleOrMedia(variantsVal, {
            gameTitle: c.raw_title,
            romName: c.rom_name,
            serialCode: c.serial_code,
            existingVariants: c.variants,
          }) ||
            isVariantRedundantWithTitleOrMedia(c.variants, {
              gameTitle: rel.raw_title,
              romName: romNameVal,
              serialCode: serialVal,
              existingVariants: variantsVal,
            }));
        if (!sameCrc && !canCollapseNullCrcPair) return;
      }
      if (
        !sameCrc &&
        c.source !== rel.source &&
        hasEmbeddedEditionMismatchOnNullVariants(
          c.raw_title,
          c.variants,
          rel.raw_title,
          variantsVal,
        )
      ) {
        return;
      }
      candidates.push(c);
    };
    if (romCrcUpper) {
      for (const c of byPlatCrc.get(`${rel.platform_id}::${romCrcUpper}`) ||
        []) {
        considerCandidate(c, true);
      }
    }
    for (const k of relKeys) {
      for (const c of byPlatKey.get(`${rel.platform_id}::${k}`) || []) {
        considerCandidate(c, true);
      }
    }
    for (const st of normalizeSerialTokens(serialVal)) {
      for (const c of byPlatSerial.get(`${rel.platform_id}::${st}`) || []) {
        considerCandidate(c, true);
      }
    }

    const sameSourceByCrc = romCrcUpper
      ? candidates.find(
          (c) =>
            c.source === rel.source &&
            (c.rom_crc || '').trim().toUpperCase() === romCrcUpper,
        )
      : undefined;
    const sameSourceExact =
      sameSourceByCrc ||
      candidates.find(
        (c) =>
          c.source === rel.source &&
          c.normalized_title === rel.normalized_title &&
          (c.region || null) === regionVal &&
          (c.serial_code || null) === serialVal &&
          (!romCrcUpper ||
            !c.rom_crc ||
            c.rom_crc.trim().toUpperCase() === romCrcUpper),
      );
    const sameSourceLoose =
      sameSourceExact ||
      candidates.find(
        (c) =>
          c.source === rel.source &&
          c.normalized_title === rel.normalized_title &&
          (c.region || null) === regionVal &&
          (!romCrcUpper ||
            !c.rom_crc ||
            c.rom_crc.trim().toUpperCase() === romCrcUpper),
      ) ||
      (!romCrcUpper
        ? candidates.find(
            (c) =>
              c.source === rel.source &&
              serialCodesOverlap(c.serial_code, serialVal),
          )
        : undefined);

    if (sameSourceLoose) {
      const existingHasCrc = Boolean((sameSourceLoose.rom_crc || '').trim());
      if (existingHasCrc && !romCrcUpper) {
        // Never overwrite or churn a CRC-verified DAT row using a null-CRC entry
        const addSerialOnly =
          !sameSourceLoose.serial_code && serialVal ? serialVal : null;
        const addBarcodeOnly =
          !sameSourceLoose.barcode && barcodeVal ? barcodeVal : null;
        const addPublisherOnly =
          !sameSourceLoose.publisher && publisherVal ? publisherVal : null;
        const addNotesOnly =
          !sameSourceLoose.notes && notesVal ? notesVal : null;
        if (
          !addSerialOnly &&
          !addBarcodeOnly &&
          !addPublisherOnly &&
          !addNotesOnly
        ) {
          continue;
        }
      }
      const nextRawTitle =
        existingHasCrc && !romCrcUpper
          ? sameSourceLoose.raw_title
          : rel.raw_title;
      const nextNormTitle =
        existingHasCrc && !romCrcUpper
          ? sameSourceLoose.normalized_title
          : rel.normalized_title;
      const nextVariants = variantsVal ?? sameSourceLoose.variants ?? null;
      const nextRomName = romNameVal ?? sameSourceLoose.rom_name ?? null;
      const crcOwnerSameSrc = romCrcUpper
        ? ownerByPlatCrc.get(`${rel.platform_id}::${romCrcUpper}`)
        : undefined;
      const safeIncomingRomCrc =
        romCrcVal && (!crcOwnerSameSrc || crcOwnerSameSrc === sameSourceLoose)
          ? romCrcVal
          : null;
      const nextRomCrc = safeIncomingRomCrc ?? sameSourceLoose.rom_crc ?? null;
      const nextAlsoReleased =
        alsoReleasedVal ?? sameSourceLoose.also_released_as ?? null;
      const nextPackin =
        packinVal ?? sameSourceLoose.packin_host_normalized_title ?? null;
      const nextSerial = serialVal ?? sameSourceLoose.serial_code ?? null;
      const nextBarcode = barcodeVal ?? sameSourceLoose.barcode ?? null;
      const nextPublisher = publisherVal ?? sameSourceLoose.publisher ?? null;
      const nextNotes = notesVal ?? sameSourceLoose.notes ?? null;
      const nextRegionVal =
        sameSourceByCrc === sameSourceLoose &&
        sameSourceLoose.normalized_title !== nextNormTitle
          ? mergeCanonicalRegions(sameSourceLoose.region, regionVal)
          : regionVal;
      const hasDiff =
        sameSourceLoose.raw_title !== nextRawTitle ||
        sameSourceLoose.normalized_title !== nextNormTitle ||
        sameSourceLoose.region !== nextRegionVal ||
        (sameSourceLoose.variants ?? null) !== nextVariants ||
        (sameSourceLoose.rom_name ?? null) !== nextRomName ||
        (sameSourceLoose.rom_crc ?? null) !== nextRomCrc ||
        (sameSourceLoose.also_released_as ?? null) !== nextAlsoReleased ||
        (sameSourceLoose.packin_host_normalized_title ?? null) !== nextPackin ||
        (sameSourceLoose.serial_code ?? null) !== nextSerial ||
        (sameSourceLoose.barcode ?? null) !== nextBarcode ||
        (sameSourceLoose.publisher ?? null) !== nextPublisher ||
        (sameSourceLoose.notes ?? null) !== nextNotes;

      if (!hasDiff) continue;
      if (sameSourceLoose.id > 0) {
        const wasNonMaterializable =
          isNonMaterializableRow(sameSourceLoose.source) &&
          !isStorefrontExistenceSource(rel.source);
        canonicalStmts.push(
          env.DB.prepare(
            `UPDATE canonical_releases
             SET raw_title = ?, normalized_title = ?, region = ?,
                 variants = COALESCE(?, variants),
                 also_released_as = COALESCE(?, also_released_as),
                 packin_host_normalized_title = COALESCE(?, packin_host_normalized_title),
                 rom_name = COALESCE(?, rom_name),
                 rom_crc = COALESCE(?, rom_crc),
                 serial_code = COALESCE(?, serial_code),
                 barcode = COALESCE(?, barcode),
                 publisher = COALESCE(?, publisher),
                 notes = COALESCE(?, notes)
             WHERE id = ?`,
          ).bind(
            nextRawTitle,
            nextNormTitle,
            nextRegionVal,
            variantsVal,
            alsoReleasedVal,
            packinVal,
            romNameVal,
            safeIncomingRomCrc,
            serialVal,
            barcodeVal,
            publisherVal,
            notesVal,
            sameSourceLoose.id,
          ),
        );
        mutatedExistingIds.add(sameSourceLoose.id);
        if (wasNonMaterializable) {
          upgradedFromNonMaterializableIds.add(sameSourceLoose.id);
        }
        sameSourceLoose.raw_title = nextRawTitle;
        sameSourceLoose.normalized_title = nextNormTitle;
        sameSourceLoose.region = nextRegionVal;
        sameSourceLoose.variants = nextVariants;
        sameSourceLoose.also_released_as = nextAlsoReleased;
        sameSourceLoose.packin_host_normalized_title = nextPackin;
        sameSourceLoose.rom_name = nextRomName;
        sameSourceLoose.rom_crc = nextRomCrc;
        sameSourceLoose.serial_code = nextSerial;
        sameSourceLoose.barcode = nextBarcode;
        sameSourceLoose.publisher = nextPublisher;
        sameSourceLoose.notes = nextNotes;
        indexRow(sameSourceLoose);
        writesUsed += 5;
        enrichedCanonical++;
      }
      continue;
    }

    const higherRegionCoversLower = (
      higherRegion: string | null | undefined,
      lowerRegion: string | null | undefined,
    ): boolean => {
      if (!regionsOverlap(higherRegion, lowerRegion)) return false;
      const lowerTrim = (lowerRegion || '').trim().toLowerCase();
      const higherTrim = (higherRegion || '').trim().toLowerCase();
      const lowerIsWorld = !lowerTrim || lowerTrim === 'world';
      const higherIsWorld = !higherTrim || higherTrim === 'world';
      if (lowerIsWorld && !higherIsWorld) {
        return false;
      }
      return true;
    };

    const incomingPrio = getCanonicalSourcePriority(rel.source);
    const crossCandidates = candidates.filter((c) => {
      // Same-source candidates already ran through sameSourceByCrc / sameSourceExact /
      // sameSourceLoose; never let one DAT/catalog row swallow a distinct sibling
      // (multi-disc, alternate language pressing, alternate region, or alternate serial).
      if (c.source === rel.source) return false;
      const cCrc = (c.rom_crc || '').trim().toUpperCase();
      if (cCrc && romCrcUpper && cCrc !== romCrcUpper) return false;
      if (
        c.serial_code &&
        serialVal &&
        !serialCodesOverlap(c.serial_code, serialVal)
      ) {
        return false;
      }
      const existingPrio = getCanonicalSourcePriority(c.source);
      if (existingPrio <= incomingPrio) {
        if (
          variantsVal &&
          !isStorefrontExistenceSource(rel.source) &&
          !isVariantRedundantWithTitleOrMedia(variantsVal, {
            gameTitle: c.raw_title,
            romName: c.rom_name,
            serialCode: c.serial_code,
            existingVariants: c.variants,
          })
        ) {
          return false;
        }
        return higherRegionCoversLower(c.region, regionVal);
      }
      if (
        c.variants &&
        !isStorefrontExistenceSource(c.source) &&
        !isVariantRedundantWithTitleOrMedia(c.variants, {
          gameTitle: rel.raw_title,
          romName: romNameVal,
          serialCode: serialVal,
          existingVariants: variantsVal,
        })
      ) {
        return false;
      }
      return higherRegionCoversLower(regionVal, c.region);
    });

    crossCandidates.sort((a, b) => {
      const prioDiff =
        getCanonicalSourcePriority(a.source) -
        getCanonicalSourcePriority(b.source);
      if (prioDiff !== 0) return prioDiff;
      return (a.id || 0) - (b.id || 0);
    });

    const bestExisting = crossCandidates[0];
    if (bestExisting) {
      const existingPrio = getCanonicalSourcePriority(bestExisting.source);
      if (existingPrio <= incomingPrio) {
        const addSerial =
          !bestExisting.serial_code && serialVal ? serialVal : null;
        const addBarcode =
          !bestExisting.barcode && barcodeVal ? barcodeVal : null;
        const addPublisher =
          !bestExisting.publisher && publisherVal ? publisherVal : null;
        const addNotes = !bestExisting.notes && notesVal ? notesVal : null;
        const addRomName =
          !bestExisting.rom_name && romNameVal ? romNameVal : null;
        const crcOwnerEnrich = romCrcUpper
          ? ownerByPlatCrc.get(`${rel.platform_id}::${romCrcUpper}`)
          : undefined;
        const addRomCrc =
          !bestExisting.rom_crc &&
          romCrcVal &&
          (!crcOwnerEnrich || crcOwnerEnrich === bestExisting)
            ? romCrcVal
            : null;
        if (
          !addSerial &&
          !addBarcode &&
          !addPublisher &&
          !addNotes &&
          !addRomName &&
          !addRomCrc
        ) {
          continue;
        }

        const guardKey = `${bestExisting.id}::${addSerial || ''}::${addBarcode || ''}::${addPublisher || ''}::${addNotes || ''}::${addRomCrc || ''}`;
        if (enrichedGuard.has(guardKey)) continue;
        enrichedGuard.add(guardKey);

        if (bestExisting.id > 0) {
          canonicalStmts.push(
            env.DB.prepare(
              `UPDATE canonical_releases
               SET rom_name = COALESCE(rom_name, ?),
                   rom_crc = COALESCE(rom_crc, ?),
                   serial_code = COALESCE(serial_code, ?),
                   barcode = COALESCE(barcode, ?),
                   publisher = COALESCE(publisher, ?),
                   notes = COALESCE(notes, ?)
               WHERE id = ?`,
            ).bind(
              addRomName,
              addRomCrc,
              addSerial,
              addBarcode,
              addPublisher,
              addNotes,
              bestExisting.id,
            ),
          );
          mutatedExistingIds.add(bestExisting.id);
          writesUsed += 5;
          enrichedCanonical++;
        }
        if (addRomName) bestExisting.rom_name = addRomName;
        if (addRomCrc) bestExisting.rom_crc = addRomCrc;
        if (addSerial) bestExisting.serial_code = addSerial;
        if (addBarcode) bestExisting.barcode = addBarcode;
        if (addPublisher) bestExisting.publisher = addPublisher;
        if (addNotes) bestExisting.notes = addNotes;
        indexRow(bestExisting);
      } else {
        const mergedSerial = serialVal || bestExisting.serial_code;
        const mergedBarcode = barcodeVal || bestExisting.barcode;
        const mergedPublisher = publisherVal || bestExisting.publisher;
        const mergedNotes = notesVal || bestExisting.notes || null;
        const mergedRegion = regionVal || bestExisting.region;
        const mergedVariants = variantsVal || bestExisting.variants;
        const mergedRomName = romNameVal || bestExisting.rom_name || null;
        const crcOwnerUpg = romCrcUpper
          ? ownerByPlatCrc.get(`${rel.platform_id}::${romCrcUpper}`)
          : undefined;
        const mergedRomCrc =
          (romCrcVal && (!crcOwnerUpg || crcOwnerUpg === bestExisting)
            ? romCrcVal
            : null) ||
          bestExisting.rom_crc ||
          null;
        const mergedAlsoReleased =
          alsoReleasedVal || bestExisting.also_released_as || null;
        const mergedPackin =
          packinVal || bestExisting.packin_host_normalized_title || null;
        const wasNonMaterializable =
          isNonMaterializableRow(bestExisting.source) &&
          !isStorefrontExistenceSource(rel.source);

        if (bestExisting.id > 0) {
          canonicalStmts.push(
            env.DB.prepare(
              `UPDATE canonical_releases
               SET source = ?, raw_title = ?, normalized_title = ?, region = ?, variants = ?,
                   also_released_as = COALESCE(?, also_released_as),
                   packin_host_normalized_title = COALESCE(?, packin_host_normalized_title),
                   rom_name = COALESCE(?, rom_name),
                   rom_crc = COALESCE(?, rom_crc),
                   serial_code = ?, barcode = ?, publisher = ?, notes = ?
               WHERE id = ?`,
            ).bind(
              rel.source,
              rel.raw_title,
              rel.normalized_title,
              mergedRegion,
              mergedVariants,
              mergedAlsoReleased,
              mergedPackin,
              mergedRomName,
              mergedRomCrc,
              mergedSerial,
              mergedBarcode,
              mergedPublisher,
              mergedNotes,
              bestExisting.id,
            ),
          );
          mutatedExistingIds.add(bestExisting.id);
          if (wasNonMaterializable) {
            upgradedFromNonMaterializableIds.add(bestExisting.id);
          }
          writesUsed += 5;
          upgradedCanonical++;
        }
        bestExisting.source = rel.source;
        bestExisting.raw_title = rel.raw_title;
        bestExisting.normalized_title = rel.normalized_title;
        bestExisting.region = mergedRegion;
        bestExisting.variants = mergedVariants;
        bestExisting.also_released_as = mergedAlsoReleased;
        bestExisting.packin_host_normalized_title = mergedPackin;
        bestExisting.rom_name = mergedRomName;
        bestExisting.rom_crc = mergedRomCrc;
        bestExisting.serial_code = mergedSerial;
        bestExisting.barcode = mergedBarcode;
        bestExisting.publisher = mergedPublisher;
        bestExisting.notes = mergedNotes;
        indexRow(bestExisting);
      }
      continue;
    }

    const existingCrcOwner = romCrcUpper
      ? ownerByPlatCrc.get(`${rel.platform_id}::${romCrcUpper}`)
      : undefined;
    if (existingCrcOwner) {
      if (
        existingCrcOwner.id > 0 &&
        getCanonicalSourcePriority(rel.source) <=
          getCanonicalSourcePriority(existingCrcOwner.source)
      ) {
        const mergedOwnerRegion = mergeCanonicalRegions(
          existingCrcOwner.region,
          regionVal,
        );
        const mergedOwnerVariants = variantsVal || existingCrcOwner.variants;
        const mergedOwnerRomName =
          romNameVal || existingCrcOwner.rom_name || null;
        const mergedOwnerSerial = serialVal || existingCrcOwner.serial_code;
        const mergedOwnerBarcode = barcodeVal || existingCrcOwner.barcode;
        const mergedOwnerPublisher = publisherVal || existingCrcOwner.publisher;
        const mergedOwnerNotes = notesVal || existingCrcOwner.notes || null;
        const mergedOwnerAlso =
          alsoReleasedVal || existingCrcOwner.also_released_as || null;
        const mergedOwnerPackin =
          packinVal || existingCrcOwner.packin_host_normalized_title || null;
        const wasNonMaterializable =
          isNonMaterializableRow(existingCrcOwner.source) &&
          !isStorefrontExistenceSource(rel.source);
        canonicalStmts.push(
          env.DB.prepare(
            `UPDATE canonical_releases
             SET source = ?, raw_title = ?, normalized_title = ?, region = ?, variants = ?,
                 also_released_as = COALESCE(?, also_released_as),
                 packin_host_normalized_title = COALESCE(?, packin_host_normalized_title),
                 rom_name = COALESCE(?, rom_name),
                 serial_code = ?, barcode = ?, publisher = ?, notes = ?
             WHERE id = ?`,
          ).bind(
            rel.source,
            rel.raw_title,
            rel.normalized_title,
            mergedOwnerRegion,
            mergedOwnerVariants,
            mergedOwnerAlso,
            mergedOwnerPackin,
            mergedOwnerRomName,
            mergedOwnerSerial,
            mergedOwnerBarcode,
            mergedOwnerPublisher,
            mergedOwnerNotes,
            existingCrcOwner.id,
          ),
        );
        mutatedExistingIds.add(existingCrcOwner.id);
        if (wasNonMaterializable) {
          upgradedFromNonMaterializableIds.add(existingCrcOwner.id);
        }
        existingCrcOwner.source = rel.source;
        existingCrcOwner.raw_title = rel.raw_title;
        existingCrcOwner.normalized_title = rel.normalized_title;
        existingCrcOwner.region = mergedOwnerRegion;
        existingCrcOwner.variants = mergedOwnerVariants;
        existingCrcOwner.also_released_as = mergedOwnerAlso;
        existingCrcOwner.packin_host_normalized_title = mergedOwnerPackin;
        existingCrcOwner.rom_name = mergedOwnerRomName;
        existingCrcOwner.serial_code = mergedOwnerSerial;
        existingCrcOwner.barcode = mergedOwnerBarcode;
        existingCrcOwner.publisher = mergedOwnerPublisher;
        existingCrcOwner.notes = mergedOwnerNotes;
        indexRow(existingCrcOwner);
        writesUsed += 5;
        enrichedCanonical++;
      }
      continue;
    }

    canonicalStmts.push(
      env.DB.prepare(
        `INSERT INTO canonical_releases (
           platform_id, raw_title, normalized_title, region, variants,
           also_released_as, packin_host_normalized_title, rom_name, rom_crc,
           serial_code, barcode, publisher, notes, source
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      ).bind(
        rel.platform_id,
        rel.raw_title,
        rel.normalized_title,
        regionVal,
        variantsVal,
        alsoReleasedVal,
        packinVal,
        romNameVal,
        romCrcVal,
        serialVal,
        barcodeVal,
        publisherVal,
        notesVal,
        rel.source,
      ),
    );
    indexRow({
      id: nextSyntheticCanonicalId--,
      platform_id: rel.platform_id,
      raw_title: rel.raw_title,
      normalized_title: rel.normalized_title,
      region: regionVal,
      variants: variantsVal,
      also_released_as: alsoReleasedVal,
      packin_host_normalized_title: packinVal,
      rom_name: romNameVal,
      rom_crc: romCrcVal,
      serial_code: serialVal,
      barcode: barcodeVal,
      publisher: publisherVal,
      notes: notesVal,
      source: rel.source,
    });
    newlyInsertedNormKeys.add(rel.normalized_title);
    writesUsed += 5;
    addedCanonical++;
  }

  for (let i = 0; i < canonicalStmts.length; i += 100) {
    await env.DB.batch(canonicalStmts.slice(i, i + 100));
  }

  // Reload newly inserted rows with real DB IDs so unlinked game_releases can link directly
  if (newlyInsertedNormKeys.size > 0 && options.touchedPlatforms.length > 0) {
    const reloaded = await options.loadPostInsertRows(
      options.touchedPlatforms,
      Array.from(newlyInsertedNormKeys),
    );
    for (const r of reloaded) {
      indexRow(r);
    }
  }

  let linkedCanonicalMutated = false;
  if (mutatedExistingIds.size > 0) {
    const propagateStmts: D1PreparedStatement[] = [];
    const mutatedArr = Array.from(mutatedExistingIds);
    for (let i = 0; i < mutatedArr.length; i += 40) {
      const chunk = mutatedArr.slice(i, i + 40);
      const ph = chunk.map(() => '?').join(',');
      try {
        const linkedHits = await env.DB.prepare(
          `SELECT DISTINCT canonical_release_id FROM game_releases WHERE canonical_release_id IN (${ph})`,
        )
          .bind(...chunk)
          .all<{ canonical_release_id: number }>();
        for (const hit of linkedHits.results || []) {
          linkedCanonicalMutated = true;
          const mutatedRow = rowsById.get(hit.canonical_release_id);
          if (!mutatedRow) continue;
          if (writesUsed + 7 > options.maxWriteBudget) continue;
          propagateStmts.push(
            env.DB.prepare(
              `UPDATE game_releases
               SET verified_source = ?,
                   serial_code = ?,
                   canonical_title = ?,
                   publisher = ?,
                   notes = ?,
                   rom_name = COALESCE(rom_name, ?),
                   rom_crc = CASE
                     WHEN rom_crc IS NOT NULL THEN rom_crc
                     WHEN ? IS NOT NULL AND ? != ''
                       AND NOT EXISTS (
                         SELECT 1 FROM game_releases gr2
                         WHERE gr2.game_id = game_releases.game_id
                           AND UPPER(gr2.rom_crc) = UPPER(?)
                           AND gr2.id != game_releases.id
                       ) THEN ?
                     ELSE NULL
                   END
               WHERE canonical_release_id = ?
                 AND (
                   verified_source IS NOT ?
                   OR serial_code IS NOT ?
                   OR canonical_title IS NOT ?
                   OR publisher IS NOT ?
                   OR notes IS NOT ?
                   OR (rom_name IS NULL AND ? IS NOT NULL)
                   OR (
                     rom_crc IS NULL
                     AND ? IS NOT NULL
                     AND NOT EXISTS (
                       SELECT 1 FROM game_releases gr2
                       WHERE gr2.game_id = game_releases.game_id
                         AND UPPER(gr2.rom_crc) = UPPER(?)
                         AND gr2.id != game_releases.id
                     )
                   )
                 )`,
            ).bind(
              mutatedRow.source,
              mutatedRow.serial_code,
              mutatedRow.raw_title,
              mutatedRow.publisher,
              mutatedRow.notes ?? null,
              mutatedRow.rom_name ?? null,
              mutatedRow.rom_crc ?? null,
              mutatedRow.rom_crc ?? null,
              mutatedRow.rom_crc ?? null,
              mutatedRow.rom_crc ?? null,
              hit.canonical_release_id,
              mutatedRow.source,
              mutatedRow.serial_code,
              mutatedRow.raw_title,
              mutatedRow.publisher,
              mutatedRow.notes ?? null,
              mutatedRow.rom_name ?? null,
              mutatedRow.rom_crc ?? null,
              mutatedRow.rom_crc ?? null,
            ),
          );
          writesUsed += 7;
        }
      } catch {
        // Ignore in minimal test mocks
      }
    }
    for (let i = 0; i < propagateStmts.length; i += 100) {
      await env.DB.batch(propagateStmts.slice(i, i + 100));
    }
  }

  let linkedReleases = 0;
  if (
    options.touchedPlatforms.length > 0 &&
    writesUsed + 7 <= options.maxWriteBudget
  ) {
    const platPh = options.touchedPlatforms.map(() => '?').join(',');
    const [unlinkedRes, existingLinkedRes, touchedGamesRes] = await Promise.all(
      [
        env.DB.prepare(
          `SELECT gr.id, gr.game_id, gr.region, gr.variants, gr.rom_crc, g.title, g.platform_id,
                g.igdb_id, g.bundle_parent_id
         FROM game_releases gr
         JOIN games g ON g.stable_id = gr.game_id
         WHERE gr.canonical_release_id IS NULL
           AND g.platform_id IN (${platPh})`,
        )
          .bind(...options.touchedPlatforms)
          .all<{
            id: string;
            game_id: number;
            region: string | null;
            variants: string | null;
            rom_crc: string | null;
            title: string;
            platform_id: number;
            igdb_id: number | null;
            bundle_parent_id: number | null;
          }>(),
        env.DB.prepare(
          `SELECT gr.game_id, gr.canonical_release_id, gr.variants, gr.rom_crc,
                g.platform_id, g.title, g.igdb_id, g.version_parent_igdb_id, g.bundle_parent_id, g.metadata_json,
                cr.raw_title AS cr_raw_title, cr.rom_name AS cr_rom_name
         FROM game_releases gr
         JOIN games g ON g.stable_id = gr.game_id
         LEFT JOIN canonical_releases cr ON cr.id = gr.canonical_release_id
         WHERE gr.canonical_release_id IS NOT NULL
           AND g.platform_id IN (${platPh})`,
        )
          .bind(...options.touchedPlatforms)
          .all<{
            game_id: number;
            canonical_release_id: number;
            variants: string | null;
            rom_crc: string | null;
            platform_id: number;
            title: string;
            igdb_id: number | null;
            version_parent_igdb_id: number | null;
            bundle_parent_id: number | null;
            metadata_json: string | null;
            cr_raw_title: string | null;
            cr_rom_name: string | null;
          }>(),
        env.DB.prepare(
          `SELECT stable_id, platform_id, title, igdb_id, version_parent_igdb_id, bundle_parent_id, metadata_json
         FROM games
         WHERE platform_id IN (${platPh})`,
        )
          .bind(...options.touchedPlatforms)
          .all<{
            stable_id: number;
            platform_id: number;
            title: string;
            igdb_id: number | null;
            version_parent_igdb_id: number | null;
            bundle_parent_id: number | null;
            metadata_json: string | null;
          }>(),
      ],
    );

    const catExclusivityGuard = new CanonicalLinkingExclusivityGuard(
      touchedGamesRes.results || [],
    );
    const usedCanonicalByGame = new Map<number, Set<number>>();
    const usedCrcByGame = new Map<number, Set<string>>();
    const recordGameCrc = (gameId: number, crc: string | null | undefined) => {
      const upper = (crc || '').trim().toUpperCase();
      if (!upper) return;
      let crcSet = usedCrcByGame.get(gameId);
      if (!crcSet) {
        crcSet = new Set<string>();
        usedCrcByGame.set(gameId, crcSet);
      }
      crcSet.add(upper);
    };
    for (const gr of unlinkedRes.results || []) {
      recordGameCrc(gr.game_id, gr.rom_crc);
    }
    for (const row of existingLinkedRes.results || []) {
      recordGameCrc(row.game_id, row.rom_crc);
      let set = usedCanonicalByGame.get(row.game_id);
      if (!set) {
        set = new Set<number>();
        usedCanonicalByGame.set(row.game_id, set);
      }
      set.add(row.canonical_release_id);
      catExclusivityGuard.recordExistingLink(
        {
          stable_id: row.game_id,
          platform_id: row.platform_id,
          title: row.title,
          igdb_id: row.igdb_id,
          version_parent_igdb_id: row.version_parent_igdb_id,
          bundle_parent_id: row.bundle_parent_id,
          metadata_json: row.metadata_json,
        },
        {
          id: row.canonical_release_id,
          platform_id: row.platform_id,
          raw_title: row.cr_raw_title,
          rom_name: row.cr_rom_name,
          variants: row.variants,
        },
      );
    }

    const linkStmts: D1PreparedStatement[] = [];
    for (const gr of unlinkedRes.results || []) {
      if (writesUsed + 7 > options.maxWriteBudget) {
        truncated = true;
        break;
      }
      const usedForGame = usedCanonicalByGame.get(gr.game_id);
      const grCrcUpper = (gr.rom_crc || '').trim().toUpperCase();
      const grDesc = {
        stable_id: gr.game_id,
        platform_id: gr.platform_id,
        title: gr.title,
        igdb_id: gr.igdb_id,
        bundle_parent_id: gr.bundle_parent_id,
      };
      const lookupKeys = buildCanonicalLinkerMatchKeys(gr.title);
      const seenCand = new Set<WorkerCanonicalMergeRow>();
      const candidates: WorkerCanonicalMergeRow[] = [];
      for (const lk of lookupKeys) {
        for (const cand of byPlatKey.get(`${gr.platform_id}::${lk}`) || []) {
          if (seenCand.has(cand)) continue;
          seenCand.add(cand);
          if (cand.id <= 0) continue;
          if (usedForGame?.has(cand.id)) continue;
          const candCrcUpper = (cand.rom_crc || '').trim().toUpperCase();
          if (
            candCrcUpper &&
            candCrcUpper !== grCrcUpper &&
            usedCrcByGame.get(gr.game_id)?.has(candCrcUpper)
          ) {
            continue;
          }
          if (!areCanonicalTitlesSequelCompatible(gr.title, cand.raw_title)) {
            continue;
          }
          if (
            gr.variants &&
            cand.variants &&
            gr.variants.toLowerCase() !== cand.variants.toLowerCase()
          ) {
            continue;
          }
          if (gr.region && !regionsOverlap(gr.region, cand.region)) {
            continue;
          }
          if (!catExclusivityGuard.canClaim(grDesc, cand)) {
            continue;
          }
          candidates.push(cand);
        }
      }
      if (candidates.length === 0) continue;

      const exactNorm = normalizeTitleForMatching(gr.title);
      const targetRegionLower = (gr.region || '').trim().toLowerCase();
      candidates.sort((a, b) => {
        const prioDiff =
          getCanonicalSourcePriority(a.source) -
          getCanonicalSourcePriority(b.source);
        if (prioDiff !== 0) return prioDiff;
        const normA = a.normalized_title === exactNorm ? 0 : 1;
        const normB = b.normalized_title === exactNorm ? 0 : 1;
        if (normA !== normB) return normA - normB;
        if (targetRegionLower) {
          const regExactA =
            (a.region || '').trim().toLowerCase() === targetRegionLower ? 0 : 1;
          const regExactB =
            (b.region || '').trim().toLowerCase() === targetRegionLower ? 0 : 1;
          if (regExactA !== regExactB) return regExactA - regExactB;
        }
        return (b.serial_code ? 1 : 0) - (a.serial_code ? 1 : 0);
      });

      const best = candidates[0];
      let gameSet = usedCanonicalByGame.get(gr.game_id);
      if (!gameSet) {
        gameSet = new Set<number>();
        usedCanonicalByGame.set(gr.game_id, gameSet);
      }
      gameSet.add(best.id);
      recordGameCrc(gr.game_id, best.rom_crc);
      catExclusivityGuard.markClaimed(grDesc, best);
      linkStmts.push(
        env.DB.prepare(
          `UPDATE game_releases
           SET canonical_release_id = ?,
               variants = COALESCE(variants, ?),
               also_released_as = COALESCE(also_released_as, ?),
               rom_name = COALESCE(rom_name, ?),
               rom_crc = CASE
                 WHEN rom_crc IS NOT NULL THEN rom_crc
                 WHEN ? IS NOT NULL AND ? != ''
                   AND NOT EXISTS (
                     SELECT 1 FROM game_releases gr3
                     WHERE gr3.game_id = game_releases.game_id
                       AND UPPER(gr3.rom_crc) = UPPER(?)
                       AND gr3.id != game_releases.id
                   ) THEN ?
                 ELSE NULL
               END,
               barcode = COALESCE(barcode, ?),
               verified_source = ?,
               serial_code = ?,
               canonical_title = ?,
               publisher = ?,
               notes = ?
           WHERE id = ?
             AND canonical_release_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM game_releases gr2
               WHERE gr2.game_id = game_releases.game_id
                 AND gr2.canonical_release_id = ?
                 AND gr2.id != game_releases.id
             )`,
        ).bind(
          best.id,
          best.variants,
          best.also_released_as ?? null,
          best.rom_name ?? null,
          best.rom_crc ?? null,
          best.rom_crc ?? null,
          best.rom_crc ?? null,
          best.rom_crc ?? null,
          best.barcode,
          best.source,
          best.serial_code,
          best.raw_title,
          best.publisher,
          best.notes ?? null,
          gr.id,
          best.id,
        ),
      );
      writesUsed += 7;
      linkedReleases++;
    }

    for (let i = 0; i < linkStmts.length; i += 100) {
      await env.DB.batch(linkStmts.slice(i, i + 100));
    }
  }

  // Re-queue unlinked canonical rows upgraded in-place from non-materializable
  // states (Tier-4 storefront) when their id sits behind catalog_seed_cursor
  // so the canonical_tailer materializes them without stranding.
  let requeuedCanonical = 0;
  if (upgradedFromNonMaterializableIds.size > 0) {
    let catalogSeedCursor = 0;
    try {
      const cursorRow = await env.DB.prepare(
        `SELECT value FROM sync_state WHERE key = 'catalog_seed_cursor'`,
      ).first<{ value: string }>();
      const parsedCursor = parseInt(cursorRow?.value || '0', 10);
      if (Number.isFinite(parsedCursor) && parsedCursor > 0) {
        catalogSeedCursor = parsedCursor;
      }
    } catch {
      // Minimal test schemas may omit sync_state
    }
    if (catalogSeedCursor > 0) {
      const behindCursorIds = Array.from(
        upgradedFromNonMaterializableIds,
      ).filter((id) => id > 0 && id <= catalogSeedCursor);
      if (behindCursorIds.length > 0) {
        const linkedIdSet = new Set<number>();
        for (let i = 0; i < behindCursorIds.length; i += 40) {
          const chunk = behindCursorIds.slice(i, i + 40);
          const ph = chunk.map(() => '?').join(',');
          const linkedRows = await env.DB.prepare(
            `SELECT DISTINCT canonical_release_id FROM game_releases WHERE canonical_release_id IN (${ph})`,
          )
            .bind(...chunk)
            .all<{ canonical_release_id: number }>();
          for (const lr of linkedRows.results || []) {
            if (lr.canonical_release_id > 0) {
              linkedIdSet.add(lr.canonical_release_id);
            }
          }
        }
        const requeueStmts: D1PreparedStatement[] = [];
        for (const oldId of behindCursorIds) {
          if (linkedIdSet.has(oldId)) continue;
          if (writesUsed + 10 > options.maxWriteBudget) {
            truncated = true;
            break;
          }
          const currentRow = rowsById.get(oldId);
          if (!currentRow || isStorefrontExistenceSource(currentRow.source)) {
            continue;
          }
          requeueStmts.push(
            env.DB.prepare(
              `DELETE FROM canonical_releases
               WHERE id = ?
                 AND NOT EXISTS (SELECT 1 FROM game_releases WHERE canonical_release_id = ?)`,
            ).bind(oldId, oldId),
            env.DB.prepare(
              `INSERT INTO canonical_releases (
                 platform_id, raw_title, normalized_title, region, variants,
                 also_released_as, packin_host_normalized_title, rom_name, rom_crc,
                 serial_code, barcode, publisher, notes, source
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT DO NOTHING`,
            ).bind(
              currentRow.platform_id,
              currentRow.raw_title,
              currentRow.normalized_title,
              currentRow.region || null,
              currentRow.variants || null,
              currentRow.also_released_as ?? null,
              currentRow.packin_host_normalized_title ?? null,
              currentRow.rom_name ?? null,
              currentRow.rom_crc ?? null,
              currentRow.serial_code || null,
              currentRow.barcode || null,
              currentRow.publisher || null,
              currentRow.notes || null,
              currentRow.source,
            ),
          );
          writesUsed += 10;
          requeuedCanonical++;
        }
        // Keep [DELETE, INSERT] pairs inside the same atomic batch (40 pairs = 80 statements)
        for (let i = 0; i < requeueStmts.length; i += 80) {
          await env.DB.batch(requeueStmts.slice(i, i + 80));
        }
      }
    }
  }

  return {
    addedCanonical,
    upgradedCanonical,
    enrichedCanonical,
    requeuedCanonical,
    linkedReleases,
    linkedCanonicalMutated,
    writesUsed,
    truncated,
  };
}

/**
 * Daily SHA-256 hash-gated sync for the community PlayStation 5 Physical Database (PS5DB).
 * Applies 4-tier source precedence on `platform_id = 35` and links unlinked PS5 `game_releases`.
 */
async function syncWorkerCsvCanonicalSource(
  env: Env,
  cfg: {
    csvUrl: string;
    userAgent: string;
    syncHashKey: string;
    platformId: number;
    parseCsv: (csv: string) => CanonicalRelease[];
  },
): Promise<{
  checked: boolean;
  hashMatch: boolean;
  addedCanonical: number;
  upgradedCanonical: number;
  enrichedCanonical: number;
  linkedReleases: number;
  writesUsed: number;
}> {
  let csv: string | undefined;
  try {
    const res = await fetch(cfg.csvUrl, {
      headers: {
        'User-Agent': cfg.userAgent,
        Accept: 'text/csv,text/plain,*/*',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      return {
        checked: false,
        hashMatch: false,
        addedCanonical: 0,
        upgradedCanonical: 0,
        enrichedCanonical: 0,
        linkedReleases: 0,
        writesUsed: 0,
      };
    }
    csv = await res.text();
  } catch {
    return {
      checked: false,
      hashMatch: false,
      addedCanonical: 0,
      upgradedCanonical: 0,
      enrichedCanonical: 0,
      linkedReleases: 0,
      writesUsed: 0,
    };
  }

  if (!csv || !csv.trim() || !csv.includes('Title')) {
    return {
      checked: false,
      hashMatch: false,
      addedCanonical: 0,
      upgradedCanonical: 0,
      enrichedCanonical: 0,
      linkedReleases: 0,
      writesUsed: 0,
    };
  }

  const hashBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`v1||${csv}`),
  );
  const currentHash = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  try {
    const lastHash = await env.DB.prepare(
      'SELECT value FROM sync_state WHERE key = ?',
    )
      .bind(cfg.syncHashKey)
      .first<{ value: string }>();
    if (lastHash?.value === currentHash) {
      return {
        checked: true,
        hashMatch: true,
        addedCanonical: 0,
        upgradedCanonical: 0,
        enrichedCanonical: 0,
        linkedReleases: 0,
        writesUsed: 0,
      };
    }
  } catch {
    // Proceed in minimal schemas
  }

  const entries = cfg.parseCsv(csv);
  const existingRows = await loadWorkerCanonicalMergeRows(
    env,
    'platform_id = ?',
    [cfg.platformId],
  );

  const mergeRes = await applyWorkerCanonicalHierarchyMerge(
    env,
    entries,
    existingRows,
    {
      touchedPlatforms: [cfg.platformId],
      maxWriteBudget: 45000,
      loadPostInsertRows: async (_plats, normKeys) => {
        const out: WorkerCanonicalMergeRow[] = [];
        for (let i = 0; i < normKeys.length; i += 40) {
          const chunk = normKeys.slice(i, i + 40);
          const ph = chunk.map(() => '?').join(',');
          const rows = await loadWorkerCanonicalMergeRows(
            env,
            `platform_id = ? AND normalized_title IN (${ph})`,
            [cfg.platformId, ...chunk],
          );
          out.push(...rows);
        }
        return out;
      },
    },
  );

  if (
    mergeRes.addedCanonical > 0 ||
    mergeRes.upgradedCanonical > 0 ||
    mergeRes.enrichedCanonical > 0
  ) {
    await markCanonicalReleasesDirty(env);
  }
  if (mergeRes.linkedReleases > 0 || mergeRes.linkedCanonicalMutated) {
    await markCatalogChunksDirty(env);
    await markDbDirty(env);
  }

  if (!mergeRes.truncated) {
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
      .bind(cfg.syncHashKey, currentHash)
      .run();
  }

  return {
    checked: true,
    hashMatch: false,
    addedCanonical: mergeRes.addedCanonical,
    upgradedCanonical: mergeRes.upgradedCanonical,
    enrichedCanonical: mergeRes.enrichedCanonical,
    linkedReleases: mergeRes.linkedReleases,
    writesUsed: mergeRes.writesUsed + 1,
  };
}

/**
 * Diff-guarded CSV sync for the community-maintained PS5 Physical Database (platform 35).
 */
export async function syncWorkerPs5Db(env: Env): Promise<{
  checked: boolean;
  hashMatch: boolean;
  addedCanonical: number;
  upgradedCanonical: number;
  enrichedCanonical: number;
  linkedReleases: number;
  writesUsed: number;
}> {
  return syncWorkerCsvCanonicalSource(env, {
    csvUrl: PS5DB_CSV_URL,
    userAgent: 'CollectionTracker/2.0 (Ps5DbSync)',
    syncHashKey: 'ps5db_sync_hash',
    platformId: 35,
    parseCsv: parsePs5DbCsv,
  });
}

/**
 * Diff-guarded CSV sync for the Master Vita Physical Release List (platform 33).
 */
export async function syncWorkerPsVitaDb(env: Env): Promise<{
  checked: boolean;
  hashMatch: boolean;
  addedCanonical: number;
  upgradedCanonical: number;
  enrichedCanonical: number;
  linkedReleases: number;
  writesUsed: number;
}> {
  return syncWorkerCsvCanonicalSource(env, {
    csvUrl: PSVITADB_CSV_URL,
    userAgent: 'CollectionTracker/2.0 (PsVitaDbSync)',
    syncHashKey: 'psvitadb_sync_hash',
    platformId: 33,
    parseCsv: parsePsVitaDbCsv,
  });
}

const SERIALSTATION_CRON_INTERVAL_MS = 115 * 60 * 1000;
const SERIALSTATION_MAX_WRITES_PER_RUN = 1500;

async function fetchSerialStationPageSlice(
  reqUrl: string,
  reqTimeoutMs: number,
  userAgent = 'CollectionTracker/2.0 (SerialStationCron)',
): Promise<
  | { ok: true; items: SerialStationReleaseItem[]; count?: number }
  | { ok: false; status?: number; threw?: boolean; errorMsg: string }
> {
  try {
    const res = await fetch(reqUrl, {
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(reqTimeoutMs),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        errorMsg: `HTTP ${res.status} ${res.statusText}`,
      };
    }
    const payload = (await res.json()) as {
      items?: SerialStationReleaseItem[];
      count?: number;
    } | null;
    if (
      !payload ||
      typeof payload !== 'object' ||
      !Array.isArray(payload.items)
    ) {
      return {
        ok: false,
        status: res.status,
        errorMsg: 'Unexpected SerialStation JSON payload',
      };
    }
    return {
      ok: true,
      items: payload.items,
      count: typeof payload.count === 'number' ? payload.count : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      threw: true,
      errorMsg: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Fail-soft rolling sweep over SerialStation `/v1/releases/?release_type=PHYSICAL`
 * (default Vita 33 / PS4 34 / PS5 35), supporting non-deadlocking `100 -> 4x25`
 * poisoned-page bisection + targeted PlayStation name lookups, applying 4-tier
 * hierarchy enrichment and linking matching PlayStation `game_releases`.
 */
export async function syncWorkerSerialStation(
  env: Env,
  options?: {
    force?: boolean;
    maxPages?: number;
    bisectPoisonedPages?: boolean;
    targetedUnenrichedLimit?: number;
    timeoutMs?: number;
    maxWallMs?: number;
  },
): Promise<{
  checked: boolean;
  skipped: boolean;
  error?: string;
  pagesFetched: number;
  addedCanonical: number;
  upgradedCanonical: number;
  enrichedCanonical: number;
  linkedReleases: number;
  nextOffset: number;
  writesUsed: number;
}> {
  const nowMs = Date.now();
  let startOffset = 0;
  try {
    const [lastRunRow, cursorRow] = await Promise.all([
      env.DB.prepare(
        "SELECT value FROM sync_state WHERE key = 'serialstation_last_run'",
      ).first<{ value: string }>(),
      env.DB.prepare(
        "SELECT value FROM sync_state WHERE key = 'serialstation_cursor_offset'",
      ).first<{ value: string }>(),
    ]);
    // Safe regex boundary: parses integer sync_state pagination offset.
    if (cursorRow?.value && /^\d+$/.test(cursorRow.value)) {
      startOffset = parseInt(cursorRow.value, 10);
    }
    if (!options?.force && lastRunRow?.value) {
      // Safe regex boundary: distinguishes numeric epoch milliseconds from ISO timestamps in sync_state.
      const lastRunMs = /^\d+$/.test(lastRunRow.value)
        ? parseInt(lastRunRow.value, 10)
        : Date.parse(lastRunRow.value);
      if (
        Number.isFinite(lastRunMs) &&
        lastRunMs > 0 &&
        nowMs - lastRunMs < SERIALSTATION_CRON_INTERVAL_MS
      ) {
        return {
          checked: false,
          skipped: true,
          pagesFetched: 0,
          addedCanonical: 0,
          upgradedCanonical: 0,
          enrichedCanonical: 0,
          linkedReleases: 0,
          nextOffset: startOffset,
          writesUsed: 0,
        };
      }
    }
  } catch {
    // Proceed in minimal schemas
  }

  const maxPages = Math.max(1, options?.maxPages ?? 2);
  const bisectPoisonedPages = Boolean(options?.bisectPoisonedPages);
  const targetedUnenrichedLimit = Math.max(
    0,
    options?.targetedUnenrichedLimit ?? 0,
  );
  const timeoutMs = options?.timeoutMs ?? 35000;
  const maxWallMs = options?.maxWallMs ?? 120_000;
  const sweepStartMs = Date.now();

  const rawItems: SerialStationReleaseItem[] = [];
  let pagesFetched = 0;
  let lastSucceededOffset: number | null = null;
  let reachedEnd = false;
  let fetchError: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    if (
      bisectPoisonedPages &&
      page > 0 &&
      Date.now() - sweepStartMs >= maxWallMs
    ) {
      break;
    }
    const pageOffset = startOffset + page * SERIALSTATION_PAGE_LIMIT;
    const url = `${SERIALSTATION_RELEASES_URL}?release_type=PHYSICAL&limit=${SERIALSTATION_PAGE_LIMIT}&offset=${pageOffset}`;
    const sliceRes = await fetchSerialStationPageSlice(url, timeoutMs);

    if (sliceRes.ok) {
      pagesFetched++;
      lastSucceededOffset = pageOffset;
      rawItems.push(...sliceRes.items);
      if (
        sliceRes.items.length < SERIALSTATION_PAGE_LIMIT ||
        (sliceRes.count !== undefined &&
          pageOffset + sliceRes.items.length >= sliceRes.count)
      ) {
        reachedEnd = true;
        break;
      }
      continue;
    }

    fetchError = sliceRes.errorMsg;
    if (sliceRes.status === 429) break;

    if (!bisectPoisonedPages) {
      if (sliceRes.threw) break;
      if (pagesFetched === 0 && page === 0 && maxPages > 1) continue;
      break;
    }

    // Bisection mode: subdivide failing 100-item page into 4x25 sub-slices so a poisoned
    // record never deadlocks `serialstation_cursor_offset`.
    if (
      sliceRes.status !== undefined &&
      sliceRes.status >= 400 &&
      sliceRes.status < 500
    ) {
      break;
    }

    let quarterSuccesses = 0;
    let rateLimited = false;
    let knownTotalCount: number | undefined;
    const subItems: SerialStationReleaseItem[] = [];

    for (let q = 0; q < 4; q++) {
      const subOffset = pageOffset + q * 25;
      const subUrl = `${SERIALSTATION_RELEASES_URL}?release_type=PHYSICAL&limit=25&offset=${subOffset}`;
      const subRes = await fetchSerialStationPageSlice(subUrl, timeoutMs);
      if (!subRes.ok) {
        if (subRes.status === 429) {
          fetchError = subRes.errorMsg;
          rateLimited = true;
          break;
        }
        continue;
      }
      quarterSuccesses++;
      if (subRes.count !== undefined) knownTotalCount = subRes.count;
      subItems.push(...subRes.items);
    }

    if (rateLimited) break;

    if (quarterSuccesses > 0) {
      pagesFetched++;
      lastSucceededOffset = pageOffset;
      rawItems.push(...subItems);
      fetchError = undefined;
      if (
        knownTotalCount !== undefined &&
        pageOffset + SERIALSTATION_PAGE_LIMIT >= knownTotalCount
      ) {
        reachedEnd = true;
        break;
      }
      continue;
    }

    // All 4 sub-slices failed; probe offset=0&limit=1 to distinguish total API outage
    // from a fully poisoned 100-row slice.
    const canary = await fetchSerialStationPageSlice(
      `${SERIALSTATION_RELEASES_URL}?release_type=PHYSICAL&limit=1&offset=0`,
      10000,
    );
    if (canary.ok) {
      pagesFetched++;
      lastSucceededOffset = pageOffset;
      fetchError = undefined;
      if (
        canary.count !== undefined &&
        pageOffset + SERIALSTATION_PAGE_LIMIT >= canary.count
      ) {
        reachedEnd = true;
        break;
      }
      continue;
    }
    fetchError = canary.errorMsg || fetchError;
    break;
  }

  // Record last run timestamp on fail-soft error WITHOUT advancing cursor_offset
  if (fetchError && pagesFetched === 0) {
    try {
      await env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES ('serialstation_last_run', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      )
        .bind(String(nowMs))
        .run();
    } catch {
      // Ignore in minimal schemas
    }
    return {
      checked: true,
      skipped: false,
      error: fetchError,
      pagesFetched: 0,
      addedCanonical: 0,
      upgradedCanonical: 0,
      enrichedCanonical: 0,
      linkedReleases: 0,
      nextOffset: startOffset,
      writesUsed: 0,
    };
  }

  if (targetedUnenrichedLimit > 0) {
    try {
      const targetRows = await env.DB.prepare(
        `SELECT DISTINCT g.title
         FROM games g
         JOIN game_releases r ON r.game_id = g.stable_id
         WHERE g.platform_id IN (33, 34, 35)
           AND (r.canonical_release_id IS NULL OR r.serial_code IS NULL)
         LIMIT ?`,
      )
        .bind(targetedUnenrichedLimit)
        .all<{ title: string }>();
      for (const row of targetRows.results || []) {
        const qTitle = (row.title || '').trim();
        if (qTitle.length < 2) continue;
        const nameUrl = `${SERIALSTATION_RELEASES_URL}?release_type=PHYSICAL&name=${encodeURIComponent(qTitle)}&limit=25`;
        const nameRes = await fetchSerialStationPageSlice(nameUrl, 10000);
        if (nameRes.ok) {
          rawItems.push(...nameRes.items);
        } else if (nameRes.status === 429) {
          break;
        }
      }
    } catch {
      // Ignore in minimal test schemas
    }
  }

  const parsed = parseSerialStationRecords(rawItems, [], {
    allowedPlatformIds: DEFAULT_SERIALSTATION_PLATFORM_IDS,
  });

  const keysByPlat = new Map<number, Set<string>>();
  for (const rel of parsed) {
    let set = keysByPlat.get(rel.platform_id);
    if (!set) {
      set = new Set<string>();
      keysByPlat.set(rel.platform_id, set);
    }
    set.add(rel.normalized_title);
    for (const k of buildCanonicalLinkerMatchKeys(rel.raw_title)) {
      set.add(k);
    }
  }

  const loadByPlatKeys = async (
    platIds: number[],
    filterKeys?: string[],
  ): Promise<WorkerCanonicalMergeRow[]> => {
    const rows: WorkerCanonicalMergeRow[] = [];
    for (const platId of platIds) {
      const keyArr = filterKeys ?? Array.from(keysByPlat.get(platId) || []);
      for (let i = 0; i < keyArr.length; i += 40) {
        const chunk = keyArr.slice(i, i + 40);
        const ph = chunk.map(() => '?').join(',');
        const loaded = await loadWorkerCanonicalMergeRows(
          env,
          `platform_id = ? AND normalized_title IN (${ph})`,
          [platId, ...chunk],
        );
        rows.push(...loaded);
      }
    }
    return rows;
  };

  const touchedPlatforms = Array.from(keysByPlat.keys());
  const existingRows = await loadByPlatKeys(touchedPlatforms);

  const mergeRes =
    parsed.length > 0
      ? await applyWorkerCanonicalHierarchyMerge(env, parsed, existingRows, {
          touchedPlatforms,
          maxWriteBudget: SERIALSTATION_MAX_WRITES_PER_RUN,
          loadPostInsertRows: loadByPlatKeys,
        })
      : {
          addedCanonical: 0,
          upgradedCanonical: 0,
          enrichedCanonical: 0,
          linkedReleases: 0,
          linkedCanonicalMutated: false,
          writesUsed: 0,
          truncated: false,
        };

  if (
    mergeRes.addedCanonical > 0 ||
    mergeRes.upgradedCanonical > 0 ||
    mergeRes.enrichedCanonical > 0
  ) {
    await markCanonicalReleasesDirty(env);
  }
  if (mergeRes.linkedReleases > 0 || mergeRes.linkedCanonicalMutated) {
    await markCatalogChunksDirty(env);
    await markDbDirty(env);
  }

  const nextOffset = mergeRes.truncated
    ? startOffset
    : reachedEnd
      ? 0
      : (lastSucceededOffset ?? startOffset) + SERIALSTATION_PAGE_LIMIT;

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('serialstation_cursor_offset', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    ).bind(String(nextOffset)),
    env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('serialstation_last_run', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    ).bind(String(nowMs)),
  ]);

  return {
    checked: true,
    skipped: false,
    pagesFetched,
    addedCanonical: mergeRes.addedCanonical,
    upgradedCanonical: mergeRes.upgradedCanonical,
    enrichedCanonical: mergeRes.enrichedCanonical,
    linkedReleases: mergeRes.linkedReleases,
    nextOffset,
    writesUsed: mergeRes.writesUsed + 2,
  };
}

const RETAIL_BACKCATALOG_CURSOR_KEY = 'retail_backcatalog_cursor_v1';

/**
 * Daily bounded rolling sweep (1 Shopify/WooCommerce page per run) across VGP and PNP
 * Games back-catalog feeds for Xbox One (49), Xbox Series X (50), PS Vita (33), and PS4 (34).
 */
export async function syncWorkerRetailBackCatalog(env: Env): Promise<{
  skipped: boolean;
  sliceLabel: string;
  platformId: number;
  page: number;
  itemsParsed: number;
  addedCanonical: number;
  upgradedCanonical: number;
  enrichedCanonical: number;
  linkedReleases: number;
  writesUsed: number;
  error?: string;
}> {
  let cursorRaw: string | null = null;
  try {
    const row = await env.DB.prepare(
      'SELECT value FROM sync_state WHERE key = ?',
    )
      .bind(RETAIL_BACKCATALOG_CURSOR_KEY)
      .first<{ value: string }>();
    cursorRaw = row?.value ?? null;
  } catch {
    // Proceed with default cursor in minimal schemas
  }
  const cursor = parseRetailBackCatalogSliceCursor(cursorRaw);
  const sliceRes = await fetchRetailBackCatalogSlice({
    fetchFn: fetch,
    cursor,
  });
  if (!sliceRes.complete) {
    return {
      skipped: true,
      sliceLabel: sliceRes.target.label,
      platformId: sliceRes.target.platformId,
      page: cursor.page,
      itemsParsed: 0,
      addedCanonical: 0,
      upgradedCanonical: 0,
      enrichedCanonical: 0,
      linkedReleases: 0,
      writesUsed: 0,
      error: sliceRes.error || 'Fetch failed',
    };
  }

  const seenKeys = new Set<string>();
  const canonicalRows: CanonicalRelease[] = [];
  for (const item of sliceRes.items) {
    const rawPlatformId =
      resolveRetailPlatformId(item.platform, item.name) ??
      sliceRes.target.platformId;
    const platId = normalizeLegacyPlatformId(rawPlatformId);
    const rawChoice = stripAmbiguousChoiceEdition(item.name).hadAmbiguousChoice;
    const cleanedTitle = cleanRetailTitle(
      stripBoutiqueCatalogPrefix(item.name, { stripPreOrderPrefix: true }),
    );
    const extracted = extractPhysicalEditionForVariant(cleanedTitle);
    const variants = rawChoice ? null : (extracted.edition ?? null);
    const normTitle = normalizeTitleForMatching(cleanedTitle);
    if (!cleanedTitle || !normTitle) continue;
    const classified = classifyStorefrontProduct({
      store: item.store,
      title: item.name,
      platformId: platId,
      platform: item.platform,
      productType: item.productType,
      tags: item.tags,
      categories: item.categories,
      attributes: item.attributes,
      condition: item.condition,
      edition: variants,
      manufacturer: item.manufacturer,
      categoryHint: item.categoryHint,
      regionHint: item.region,
    });
    if (!classified.isPhysicalGame || classified.isBudgetReprint) continue;
    if (isCanonicalNoiseTitle(cleanedTitle, platId, variants)) continue;
    const region = classified.region || 'USA';
    const key = `${platId}::${normTitle}::${region}::${variants || ''}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const validBarcode = parseValidGtinBarcode(item.upc);
    canonicalRows.push({
      platform_id: platId,
      raw_title: cleanedTitle,
      normalized_title: normTitle,
      region,
      variants,
      rom_name: null,
      rom_crc: null,
      serial_code: null,
      barcode: validBarcode,
      publisher: classified.publisher,
      notes: null,
      source: 'retail_catalog',
    });
  }

  const touchedPlatforms = Array.from(
    new Set(canonicalRows.map((r) => r.platform_id)),
  );
  const existingRows =
    canonicalRows.length > 0 && touchedPlatforms.length > 0
      ? await loadWorkerCanonicalMergeRows(
          env,
          `platform_id IN (${touchedPlatforms.map(() => '?').join(',')})`,
          touchedPlatforms,
        )
      : [];

  const mergeRes =
    canonicalRows.length > 0
      ? await applyWorkerCanonicalHierarchyMerge(
          env,
          canonicalRows,
          existingRows,
          {
            touchedPlatforms,
            maxWriteBudget: 2500,
            loadPostInsertRows: async (plats, normKeys) => {
              const out: WorkerCanonicalMergeRow[] = [];
              const platPh = plats.map(() => '?').join(',');
              for (let i = 0; i < normKeys.length; i += 40) {
                const chunk = normKeys.slice(i, i + 40);
                const keyPh = chunk.map(() => '?').join(',');
                const rows = await loadWorkerCanonicalMergeRows(
                  env,
                  `platform_id IN (${platPh}) AND normalized_title IN (${keyPh})`,
                  [...plats, ...chunk],
                );
                out.push(...rows);
              }
              return out;
            },
          },
        )
      : {
          addedCanonical: 0,
          upgradedCanonical: 0,
          enrichedCanonical: 0,
          linkedReleases: 0,
          linkedCanonicalMutated: false,
          writesUsed: 0,
          truncated: false,
        };

  if (
    mergeRes.addedCanonical > 0 ||
    mergeRes.upgradedCanonical > 0 ||
    mergeRes.enrichedCanonical > 0
  ) {
    await markCanonicalReleasesDirty(env);
  }
  if (mergeRes.linkedReleases > 0 || mergeRes.linkedCanonicalMutated) {
    await markCatalogChunksDirty(env);
    await markDbDirty(env);
  }

  if (!mergeRes.truncated) {
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
      .bind(RETAIL_BACKCATALOG_CURSOR_KEY, JSON.stringify(sliceRes.nextCursor))
      .run();
  }

  return {
    skipped: false,
    sliceLabel: sliceRes.target.label,
    platformId: sliceRes.target.platformId,
    page: cursor.page,
    itemsParsed: canonicalRows.length,
    addedCanonical: mergeRes.addedCanonical,
    upgradedCanonical: mergeRes.upgradedCanonical,
    enrichedCanonical: mergeRes.enrichedCanonical,
    linkedReleases: mergeRes.linkedReleases,
    writesUsed: mergeRes.writesUsed + (mergeRes.truncated ? 0 : 1),
  };
}

/**
 * Synchronizes boutique physical publisher pre-orders and storefront catalogs
 * (Limited Run Games, Super Rare Games, iam8bit, Fangamer, Strictly Limited Games, VGP, PNP Games)
 * into Cloudflare D1 and dispatches push notifications when physical editions are detected.
 */
export async function syncWorkerBoutiquePreOrders(env: Env): Promise<{
  matchedCount: number;
  ingestedCount: number;
  totalPreOrders: number;
  notifications: { dispatchedCount: number; purgedCount: number };
}> {
  const [storePreOrders, lgnPreOrders] = await Promise.all([
    fetchBoutiquePreOrders(fetch),
    fetchLimitedGameNewsReleases(fetch, { maxPages: 1, perPage: 50 }).catch(
      () => [] as BoutiquePreOrder[],
    ),
  ]);
  const preOrders = [...storePreOrders, ...lgnPreOrders];
  if (preOrders.length === 0) {
    return {
      matchedCount: 0,
      ingestedCount: 0,
      totalPreOrders: 0,
      notifications: { dispatchedCount: 0, purgedCount: 0 },
    };
  }

  const targetPlatformSet = new Set<number>(
    preOrders
      .map((po) => po.platformId)
      .filter((id): id is number => typeof id === 'number' && id > 0),
  );
  if (preOrders.some((po) => po.ambiguousXbox)) {
    targetPlatformSet.add(49);
    targetPlatformSet.add(50);
  }
  const targetPlatforms = expandPlatformsWithRevisionSiblings(
    Array.from(targetPlatformSet),
  );

  if (targetPlatforms.length === 0) {
    return {
      matchedCount: 0,
      ingestedCount: 0,
      totalPreOrders: preOrders.length,
      notifications: { dispatchedCount: 0, purgedCount: 0 },
    };
  }

  // Compute SHA-256 fingerprint of upstream boutique feed items to skip D1 table scans when unchanged
  let currentFeedHash = '';
  try {
    const feedSignature = preOrders
      .map(
        (po) =>
          `${po.store}|${po.platformId ?? ''}|${po.cleanTitle}|${po.edition ?? ''}|${po.productUrl}|${po.priceCents ?? po.priceUsd ?? ''}|${po.isPreOrder ? 1 : 0}|${po.isAvailable === false ? 0 : 1}`,
      )
      .sort()
      .join('||');
    const hashBuffer = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(feedSignature),
    );
    currentFeedHash = Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const lastHashRow = await env.DB.prepare(
      `SELECT value FROM sync_state WHERE key = 'boutique_feed_hash'`,
    ).first<{ value: string }>();
    if (lastHashRow?.value && lastHashRow.value === currentFeedHash) {
      return {
        matchedCount: 0,
        ingestedCount: 0,
        totalPreOrders: preOrders.length,
        notifications: { dispatchedCount: 0, purgedCount: 0 },
      };
    }
  } catch {
    // Proceed with full sync if sync_state lookup fails
  }

  const placeholders = targetPlatforms.map(() => '?').join(', ');
  let games: Array<{
    stable_id: number;
    id: string;
    title: string;
    platform_id: number;
    igdb_id: number | null;
    retail_url: string | null;
    ownership_status: number;
    has_owned_physical: number;
    owned_variants: string | null;
    needs_canonical_verify?: number;
  }>;
  try {
    const candidateRows = await env.DB.prepare(
      `SELECT g.stable_id, g.id, g.title, g.platform_id, g.igdb_id, g.retail_url,
              0 AS ownership_status,
              0 AS has_owned_physical,
              NULL AS owned_variants,
              CASE WHEN EXISTS (SELECT 1 FROM game_releases gr WHERE gr.game_id = g.stable_id AND gr.canonical_release_id IS NULL AND gr.verified_source IS NULL) THEN 1 ELSE 0 END AS needs_canonical_verify
       FROM games g
       WHERE g.platform_id IN (${placeholders})`,
    )
      .bind(...targetPlatforms)
      .all<{
        stable_id: number;
        id: string;
        title: string;
        platform_id: number;
        igdb_id: number | null;
        retail_url: string | null;
        ownership_status: number;
        has_owned_physical: number;
        owned_variants: string | null;
        needs_canonical_verify: number;
      }>();
    games = candidateRows.results || [];
  } catch {
    const candidateRows = await env.DB.prepare(
      `SELECT g.stable_id, g.id, g.title, g.platform_id, g.igdb_id, g.retail_url,
              0 AS ownership_status,
              0 AS has_owned_physical,
              NULL AS owned_variants
       FROM games g
       WHERE g.platform_id IN (${placeholders})`,
    )
      .bind(...targetPlatforms)
      .all<{
        stable_id: number;
        id: string;
        title: string;
        platform_id: number;
        igdb_id: number | null;
        retail_url: string | null;
        ownership_status: number;
        has_owned_physical: number;
        owned_variants: string | null;
      }>();
    games = candidateRows.results || [];
  }
  const boutiqueNeedsVerify = new Set<number>(
    games
      .filter((g) => Number(g.needs_canonical_verify || 0) === 1)
      .map((g) => g.stable_id),
  );
  let verifiedMatchedBoutique = false;
  const catalogIndex = new PlatformCatalogDedupeIndex(games);

  // Read previously announced URLs and per-store seed flags from sync_state
  let announcedUrls = new Set<string>();
  let seededStores = new Set<string>();
  let isColdStartSeed = false;
  try {
    const seedRow = await env.DB.prepare(
      `SELECT value FROM sync_state WHERE key = 'boutique_seed_completed'`,
    ).first<{ value: string }>();
    if (!seedRow || seedRow.value !== '1') {
      isColdStartSeed = true;
    }

    const [seenRows, seededStoreRows] = await Promise.all([
      env.DB.prepare(
        `SELECT key FROM sync_state WHERE key >= 'boutique_announced:' AND key < 'boutique_announced;'`,
      ).all<{ key: string }>(),
      env.DB.prepare(
        `SELECT key FROM sync_state WHERE key >= 'boutique_store_seeded:' AND key < 'boutique_store_seeded;'`,
      ).all<{ key: string }>(),
    ]);
    announcedUrls = new Set(
      (seenRows.results || []).map((r) =>
        r.key.slice('boutique_announced:'.length),
      ),
    );
    seededStores = new Set(
      (seededStoreRows.results || []).map((r) =>
        r.key.slice('boutique_store_seeded:'.length),
      ),
    );
  } catch {
    // sync_state table may not exist yet in unmigrated environments
  }
  const newlySeededStores = new Set<string>();

  const newlyAnnouncedGames: Array<{
    game: {
      stable_id?: number;
      id: string;
      title: string;
      ownership_status: number;
      platform_id: number;
    };
    preOrder: BoutiquePreOrder;
    isSpecialEdition?: boolean;
    isUncataloged?: boolean;
  }> = [];

  const BOUTIQUE_AUTO_INGEST_CAP = 10;
  const pendingBoutiqueIngest = new Map<
    string,
    {
      po: BoutiquePreOrder;
      platformId: number;
      poNorm: string;
      priceCents: number | null;
      regularPriceCents: number | null;
      discountPct: number;
      onSaleInt: number;
      shouldAnnounceFresh: boolean;
    }
  >();

  const statements: D1PreparedStatement[] = [];

  let cappedIngest = false;
  for (const po of preOrders) {
    if (po.store && !seededStores.has(po.store)) {
      newlySeededStores.add(po.store);
    }
    const isStoreColdStart = isColdStartSeed || !seededStores.has(po.store);
    if (!po.platformId) continue;

    const poNorm = normalizeTitleForMatching(po.cleanTitle);
    if (!poNorm) continue;

    const isRecent = (() => {
      if (!po.publishedAt) return false;
      const pubMs = new Date(po.publishedAt).getTime();
      if (isNaN(pubMs)) return false;
      return Date.now() - pubMs <= 7 * 24 * 60 * 60 * 1000;
    })();

    const isActionableAnnouncement = po.isPreOrder || isRecent;

    let effectivePlatformId = po.platformId;
    let match = findMatchWithRevisionSibling(
      catalogIndex,
      effectivePlatformId,
      po.cleanTitle,
      po.productUrl,
    );
    // Ambiguous bare "Xbox" resolves via catalog preferring Xbox One (49), falling back to XSX (50) only if XSX-only
    if (!match && po.ambiguousXbox && effectivePlatformId === 49) {
      const xsxMatch = findMatchWithRevisionSibling(
        catalogIndex,
        50,
        po.cleanTitle,
        po.productUrl,
      );
      if (xsxMatch) {
        effectivePlatformId = 50;
        match = xsxMatch;
      }
    }

    if (match) {
      if (boutiqueNeedsVerify.has(match.stable_id) || Boolean(po.edition)) {
        const didVerify = await verifyExistingGameReleasesWithCanonical(env, {
          gameId: match.stable_id,
          platformId: match.platform_id,
          title: match.title,
          region: po.region || 'USA',
          variants: po.edition ?? null,
          publisher: resolveStorefrontPublisher({ store: po.store }),
          source: po.store === 'Limited Game News' ? 'lgn' : 'retail_catalog',
        });
        boutiqueNeedsVerify.delete(match.stable_id);
        if (didVerify) verifiedMatchedBoutique = true;
      }
    }

    // Sold-out boutique items still verify existing catalog games above, but never update retail URLs/prices or trigger announcements
    if (po.isAvailable === false) continue;

    const priceCents =
      po.priceCents ?? (po.priceUsd ? Math.round(po.priceUsd * 100) : null);
    const regularPriceCents = po.regularPriceCents ?? priceCents;
    const discountPct = po.onSale ? (po.discountPct ?? 0) : 0;
    const onSaleInt = po.onSale && discountPct > 0 ? 1 : 0;

    if (match) {
      const isUrlDifferent = match.retail_url !== po.productUrl;

      if (isUrlDifferent) {
        statements.push(
          env.DB.prepare(
            `UPDATE games
             SET retail_url = ?,
                 retail_price = COALESCE(?, retail_price),
                 retail_regular_price = COALESCE(?, retail_regular_price),
                 retail_discount_pct = ?,
                 retail_on_sale = ?,
                 retail_store = ?
             WHERE stable_id = ?`,
          ).bind(
            po.productUrl,
            priceCents,
            regularPriceCents,
            discountPct,
            onSaleInt,
            po.store,
            match.stable_id,
          ),
        );
      }

      // Notify only when a special edition is announced for the first time
      // (per-user ownership suppression is evaluated per subscriber in dispatchPhysicalAnnouncementNotifications).
      const isSpecialEdition = Boolean(po.edition);
      const isUnannouncedSpecialEdition =
        isSpecialEdition &&
        isActionableAnnouncement &&
        !announcedUrls.has(po.productUrl);

      const shouldNotify = !isStoreColdStart && isUnannouncedSpecialEdition;

      if (shouldNotify) {
        newlyAnnouncedGames.push({
          game: match,
          preOrder: po,
          isSpecialEdition,
        });

        if (isUnannouncedSpecialEdition) {
          statements.push(
            env.DB.prepare(
              `INSERT INTO sync_state (key, value, updated_at)
               VALUES (?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(key) DO UPDATE SET updated_at = CURRENT_TIMESTAMP`,
            ).bind(
              `boutique_announced:${po.productUrl}`,
              `${match.title} (${po.edition})`,
            ),
          );
          announcedUrls.add(po.productUrl);
        }
      }
    } else {
      // Uncataloged game drop:
      // 1. Must be a genuine pre-order (not in-stock older inventory)
      // 2. Announcement requires publication within the last 72 hours
      // 3. Auto-ingest up to BOUTIQUE_AUTO_INGEST_CAP per run into D1 with IGDB enrichment
      const isRecentAnnouncement = (() => {
        if (!po.publishedAt) return false;
        const pubMs = new Date(po.publishedAt).getTime();
        if (isNaN(pubMs)) return false;
        return Date.now() - pubMs <= 72 * 60 * 60 * 1000;
      })();

      const isNonGameBoutiqueItem =
        isNonGameRetailTitle(po.cleanTitle) ||
        isStorefrontNonGameOrMultiBoxBundle(po.rawTitle || po.cleanTitle);

      const shouldAnnounceFresh =
        po.isPreOrder &&
        isRecentAnnouncement &&
        !isNonGameBoutiqueItem &&
        !announcedUrls.has(po.productUrl) &&
        !isStoreColdStart;

      const ingestKey = `${effectivePlatformId}::${poNorm}`;
      const eligibleForAutoIngest =
        po.isPreOrder &&
        effectivePlatformId > 0 &&
        po.cleanTitle.trim().length > 1 &&
        !isNonGameBoutiqueItem &&
        !pendingBoutiqueIngest.has(ingestKey);
      const canAutoIngest =
        eligibleForAutoIngest &&
        pendingBoutiqueIngest.size < BOUTIQUE_AUTO_INGEST_CAP;
      const deferredByCap = eligibleForAutoIngest && !canAutoIngest;
      if (deferredByCap) {
        cappedIngest = true;
      }

      if (canAutoIngest) {
        pendingBoutiqueIngest.set(ingestKey, {
          po: { ...po, platformId: effectivePlatformId },
          platformId: effectivePlatformId,
          poNorm,
          priceCents,
          regularPriceCents,
          discountPct,
          onSaleInt,
          shouldAnnounceFresh,
        });
      } else if (shouldAnnounceFresh && !deferredByCap) {
        newlyAnnouncedGames.push({
          game: {
            id: buildBoutiqueFallbackGameId(po.store, po.cleanTitle),
            title: po.cleanTitle,
            ownership_status: 0,
            platform_id: effectivePlatformId,
          },
          preOrder: { ...po, platformId: effectivePlatformId },
          isUncataloged: true,
        });
      }

      // Record actionable non-deferred game announcements so hardware/merch items never bloat sync_state
      // and cap-deferred pre-orders retry on the next run.
      if (
        !canAutoIngest &&
        !deferredByCap &&
        !isNonGameBoutiqueItem &&
        isActionableAnnouncement &&
        !announcedUrls.has(po.productUrl)
      ) {
        statements.push(
          env.DB.prepare(
            `INSERT INTO sync_state (key, value, updated_at)
             VALUES (?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(key) DO UPDATE SET updated_at = CURRENT_TIMESTAMP`,
          ).bind(`boutique_announced:${po.productUrl}`, po.cleanTitle),
        );
        announcedUrls.add(po.productUrl);
      }
    }
  }

  let boutiqueIngestedCount = 0;
  let boutiqueIngestFailed = false;
  let boutiqueIgdbTransientError = false;
  if (pendingBoutiqueIngest.size > 0) {
    try {
      const { byId: platformById } = await loadPlatformLookupMaps(env);
      const igdbLookupItems = Array.from(pendingBoutiqueIngest.entries())
        .map(([key, entry]) => ({
          key,
          title: entry.po.cleanTitle,
          normalizedTitle: entry.poNorm,
          igdbPlatformId: platformById.get(entry.platformId)?.igdbId ?? null,
          trackerPlatformId: entry.platformId,
          platformLaunchDate:
            platformById.get(entry.platformId)?.launchDate ?? null,
        }))
        .filter((i) => i.igdbPlatformId && i.igdbPlatformId > 0);
      const igdbMetaMap =
        igdbLookupItems.length > 0
          ? await fetchIgdbMetadataForTitles(env, igdbLookupItems, {
              onTransientError: () => {
                boutiqueIgdbTransientError = true;
              },
            })
          : new Map<string, IgdbGameMeta>();

      const usedSlugs = new Set<string>();
      const boutiqueIngestedForRules: Array<{
        stableId: number;
        platformId: number;
        igdbId?: number | null;
        hasVerifiedCombo?: boolean;
        canonicalSeries?: string | null;
        seriesTrackable?: boolean;
        title?: string;
        platformName?: string | null;
        gameSlug?: string;
        releases: Array<{ id: string; region: string | null }>;
      }> = [];

      for (const [key, entry] of pendingBoutiqueIngest.entries()) {
        const { po, platformId } = entry;
        if (!announcedUrls.has(po.productUrl)) {
          statements.push(
            env.DB.prepare(
              `INSERT INTO sync_state (key, value, updated_at)
               VALUES (?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(key) DO UPDATE SET updated_at = CURRENT_TIMESTAMP`,
            ).bind(`boutique_announced:${po.productUrl}`, po.cleanTitle),
          );
          announcedUrls.add(po.productUrl);
        }
        if (boutiqueIgdbTransientError && !igdbMetaMap.has(key)) {
          if (entry.shouldAnnounceFresh) {
            newlyAnnouncedGames.push({
              game: {
                id: buildBoutiqueFallbackGameId(po.store, po.cleanTitle),
                title: po.cleanTitle,
                ownership_status: 0,
                platform_id: platformId,
              },
              preOrder: po,
              isUncataloged: true,
            });
          }
          continue;
        }
        const platInfo = platformById.get(platformId);
        const identity = await resolveTier4PositiveIdentity(env, {
          igdbMeta: igdbMetaMap.get(key) ?? null,
          rawTitle: po.rawTitle || po.cleanTitle,
          platformId,
          platIgdbId: platInfo?.igdbId ?? null,
          platLaunchDate: platInfo?.launchDate ?? null,
          region: po.region || 'USA',
        });
        if (!identity) {
          if (entry.shouldAnnounceFresh) {
            newlyAnnouncedGames.push({
              game: {
                id: buildBoutiqueFallbackGameId(po.store, po.cleanTitle),
                title: po.cleanTitle,
                ownership_status: 0,
                platform_id: platformId,
              },
              preOrder: po,
              isUncataloged: true,
            });
          }
          continue;
        }
        const igdbMeta = identity.igdbMeta;
        const releaseRegion = po.region || 'USA';
        const canonicalSource =
          po.store === 'Limited Game News' ? 'lgn' : 'retail_catalog';
        const existingByIgdb = igdbMeta?.igdb_id
          ? findIgdbWithRevisionSibling(
              catalogIndex,
              platformId,
              igdbMeta.igdb_id,
            )
          : undefined;
        const editionVariantLabel =
          igdbMeta?.resolved_variant_label ||
          po.edition ||
          extractPhysicalEditionForVariant(po.cleanTitle).edition ||
          null;
        const boutiquePublisher = resolveStorefrontPublisher({
          store: po.store,
        });
        if (existingByIgdb) {
          if (editionVariantLabel || !existingByIgdb.retail_url) {
            if (
              await handleMatchedCategoryAExistingBase(env, {
                gameId: existingByIgdb.stable_id,
                platformId: existingByIgdb.platform_id,
                title: existingByIgdb.title,
                region: releaseRegion,
                variantLabel: editionVariantLabel,
                publisher: boutiquePublisher,
                retailStore: po.store,
                source: canonicalSource,
                retailUrl: po.productUrl,
                existingRetailUrl: existingByIgdb.retail_url,
                salePriceCents: entry.priceCents,
                regularPriceCents: entry.regularPriceCents,
              })
            ) {
              verifiedMatchedBoutique = true;
            }
          }
          continue;
        }
        const canonicalTitle = resolveCanonicalDisplayTitle(
          po.cleanTitle,
          igdbMeta?.name,
        );
        if (
          findMatchWithRevisionSibling(
            catalogIndex,
            platformId,
            canonicalTitle,
            po.productUrl,
          ) ||
          findMatchWithRevisionSibling(
            catalogIndex,
            platformId,
            po.cleanTitle,
            po.productUrl,
          )
        ) {
          continue;
        }
        const canonicalSeries = computeGameCanonicalSeries({
          title: canonicalTitle,
          collections: igdbMeta?.collections ?? undefined,
          franchises: igdbMeta?.franchises ?? undefined,
          collectionsList: igdbMeta?.collections_list,
          franchisesList: igdbMeta?.franchises_list,
          metadata_json: igdbMeta?.metadata_json ?? null,
        });
        const storeSlug = slugifySegment(po.store) || 'boutique';
        const canonicalRef = await ensureCanonicalReleaseForRetailOrBoutique(
          env,
          {
            platformId,
            rawTitle: canonicalTitle,
            region: releaseRegion,
            variants: null,
            publisher: boutiquePublisher,
            source: canonicalSource,
          },
        );
        if (!canonicalRef?.id) continue;

        const inserted = await insertCatalogGameWithReleases(env, {
          title: canonicalTitle,
          platformId,
          platformSlugHint: platInfo?.displayName || platInfo?.name,
          region: releaseRegion,
          canonicalSeries,
          igdbMeta,
          imageUrlFallback: po.imageUrl ?? null,
          retailPriceCents: entry.priceCents,
          retailRegularPriceCents: entry.regularPriceCents,
          retailDiscountPct: entry.discountPct,
          retailOnSale: entry.onSaleInt,
          retailStore: po.store,
          retailUrl: po.productUrl,
          retailUpdatedAt: new Date().toISOString(),
          usedSlugs,
          releases: [
            {
              slugSuffix: `boutique-${storeSlug}`,
              region: releaseRegion,
              variants: null,
              canonicalReleaseId: canonicalRef?.id ?? null,
              verifiedSource: canonicalRef?.source ?? null,
              canonicalTitle: canonicalRef?.rawTitle ?? null,
              publisher: canonicalRef?.publisher ?? null,
            },
          ],
        });

        if (inserted) {
          if (!igdbMeta?.igdb_id && identity.comboConstituentsJson) {
            const mergedComboMeta = mergeMetadataJsonFields(
              igdbMeta?.metadata_json ?? null,
              {
                constituentGames: (() => {
                  try {
                    return JSON.parse(identity.comboConstituentsJson)
                      .constituent_games;
                  } catch {
                    return null;
                  }
                })(),
              },
            );
            await env.DB.prepare(
              'UPDATE games SET metadata_json = ? WHERE stable_id = ?',
            )
              .bind(
                mergedComboMeta ?? identity.comboConstituentsJson,
                inserted.stableId,
              )
              .run();
          }
          const registeredEntry = {
            stable_id: inserted.stableId,
            id: inserted.gameSlug,
            title: canonicalTitle,
            platform_id: platformId,
            igdb_id: igdbMeta?.igdb_id ?? null,
            retail_url: po.productUrl,
            ownership_status: 0,
            has_owned_physical: 0,
            owned_variants: null,
          };
          catalogIndex.register(registeredEntry);
          catalogIndex.registerAliases(
            platformId,
            [po.cleanTitle],
            registeredEntry,
          );
          boutiqueIngestedCount++;
          boutiqueIngestedForRules.push({
            stableId: inserted.stableId,
            platformId,
            igdbId: igdbMeta?.igdb_id ?? null,
            hasVerifiedCombo: Boolean(identity.comboConstituentsJson),
            canonicalSeries,
            seriesTrackable: isSeriesTrackable({
              title: canonicalTitle,
              collections: igdbMeta?.collections,
              franchises: igdbMeta?.franchises,
            }),
            title: canonicalTitle,
            platformName: platInfo?.displayName || platInfo?.name || null,
            gameSlug: inserted.gameSlug || String(inserted.stableId),
            ...(inserted.existingReleaseIds
              ? {
                  existingReleaseIds: inserted.existingReleaseIds,
                  isExistingCatalogGame: true,
                }
              : {}),
            releases: inserted.insertedReleases,
          });
          if (entry.shouldAnnounceFresh) {
            newlyAnnouncedGames.push({
              game: {
                stable_id: inserted.stableId,
                id: inserted.gameSlug,
                title: canonicalTitle,
                ownership_status: 0,
                platform_id: platformId,
              },
              preOrder: po,
              isUncataloged: true,
            });
          }
        } else if (entry.shouldAnnounceFresh) {
          newlyAnnouncedGames.push({
            game: {
              id: buildBoutiqueFallbackGameId(po.store, canonicalTitle),
              title: canonicalTitle,
              ownership_status: 0,
              platform_id: platformId,
            },
            preOrder: po,
            isUncataloged: true,
          });
        }
      }

      if (boutiqueIngestedForRules.length > 0) {
        await evaluateTrackingRulesForNewGames(env, boutiqueIngestedForRules, {
          notifySubscribers: !isColdStartSeed,
        });
        invalidateSeriesScanCache();
        await invalidateCatalogManifest(env);
        await markDbDirty(env);
      }
    } catch (boutiqueIngestErr) {
      boutiqueIngestFailed = true;
      console.warn(
        '[WorkerCron] Boutique pre-order auto-ingestion failed:',
        boutiqueIngestErr,
      );
    }
  }

  // If this was a cold-start seed, mark seed completed so subsequent runs alert on new items
  if (isColdStartSeed) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES ('boutique_seed_completed', '1', CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = CURRENT_TIMESTAMP`,
      ),
    );
  }

  for (const store of newlySeededStores) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES (?, '1', CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = CURRENT_TIMESTAMP`,
      ).bind(`boutique_store_seeded:${store}`),
    );
  }

  if (statements.length > 0) {
    const CHUNK_SIZE = 100;
    for (let i = 0; i < statements.length; i += CHUNK_SIZE) {
      const chunk = statements.slice(i, i + CHUNK_SIZE);
      await env.DB.batch(chunk);
    }
    await markDbDirty(env);
  }
  if (verifiedMatchedBoutique) {
    await markCatalogChunksDirty(env);
    if (statements.length === 0) await markDbDirty(env);
  }

  if (
    currentFeedHash &&
    !boutiqueIngestFailed &&
    !cappedIngest &&
    !boutiqueIgdbTransientError
  ) {
    try {
      await env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES ('boutique_feed_hash', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      )
        .bind(currentFeedHash)
        .run();
    } catch {
      // Ignore sync_state persistence errors in unmigrated test environments
    }
  }

  let notificationsResult = { dispatchedCount: 0, purgedCount: 0 };
  if (newlyAnnouncedGames.length > 0) {
    notificationsResult = await dispatchPhysicalAnnouncementNotifications(
      newlyAnnouncedGames,
      env,
    );
  }

  return {
    matchedCount: statements.length + boutiqueIngestedCount,
    ingestedCount: boutiqueIngestedCount,
    totalPreOrders: preOrders.length,
    notifications: notificationsResult,
  };
}

async function dispatchPhysicalAnnouncementNotifications(
  items: Array<{
    game: {
      stable_id?: number;
      id: string;
      title: string;
      ownership_status: number;
      has_owned_physical?: number;
      owned_variants?: string | null;
      platform_id: number;
    };
    preOrder: BoutiquePreOrder;
    isSpecialEdition?: boolean;
    isUncataloged?: boolean;
  }>,
  env: Env,
): Promise<{ dispatchedCount: number; purgedCount: number }> {
  let dispatchedCount = 0;
  let purgedCount = 0;

  try {
    const subRows = await env.DB.prepare(
      `SELECT COALESCE(user_id, 1) as user_id, endpoint, p256dh, auth, preferences_json FROM push_subscriptions`,
    ).all<{
      user_id: number;
      endpoint: string;
      p256dh: string;
      auth: string;
      preferences_json: string | null;
    }>();

    const subscriptions = subRows.results || [];
    if (subscriptions.length === 0) {
      return { dispatchedCount: 0, purgedCount: 0 };
    }

    const subscribedUserIds = Array.from(
      new Set(subscriptions.map((s) => s.user_id || 1)),
    );
    const userOwnershipByGame = new Map<
      string,
      {
        ownership_status: number;
        has_owned_physical: number;
        owned_variants: string | null;
      }
    >();
    try {
      for (let i = 0; i < subscribedUserIds.length; i += 50) {
        const userChunk = subscribedUserIds.slice(i, i + 50);
        const subPlaceholders = userChunk.map(() => '?').join(',');
        const ugrRows = await env.DB.prepare(
          `SELECT ugr.user_id, r.game_id as stable_id,
                  CASE
                    WHEN MAX(CASE WHEN ugr.ownership_status = 1 THEN 1 ELSE 0 END) = 1 THEN 1
                    WHEN MAX(CASE WHEN ugr.ownership_status = 3 THEN 1 ELSE 0 END) = 1 THEN 3
                    WHEN MAX(CASE WHEN ugr.ownership_status = 4 THEN 1 ELSE 0 END) = 1 THEN 4
                    WHEN MAX(CASE WHEN ugr.ownership_status = 2 THEN 1 ELSE 0 END) = 1 THEN 2
                    ELSE 0
                  END as ownership_status,
                  MAX(CASE WHEN ugr.ownership_status = 1 THEN 1 ELSE 0 END) as has_owned_physical,
                  GROUP_CONCAT(CASE WHEN ugr.ownership_status = 1 THEN COALESCE(r.variants, '') ELSE NULL END) as owned_variants
           FROM user_game_releases ugr
           JOIN game_releases r ON r.id = ugr.release_id
           WHERE ugr.user_id IN (${subPlaceholders})
           GROUP BY ugr.user_id, r.game_id`,
        )
          .bind(...userChunk)
          .all<{
            user_id: number;
            stable_id: number;
            ownership_status: number;
            has_owned_physical: number;
            owned_variants: string | null;
          }>();
        for (const row of ugrRows.results || []) {
          userOwnershipByGame.set(`${row.user_id}:${row.stable_id}`, {
            ownership_status: row.ownership_status ?? 0,
            has_owned_physical: row.has_owned_physical ?? 0,
            owned_variants: row.owned_variants ?? null,
          });
        }
      }
    } catch {
      // Fallback to 0 (unowned) if user_game_releases query fails
    }

    for (const sub of subscriptions) {
      const subUserId = sub.user_id || 1;
      let prefs: Partial<DealNotificationPreferences> = {};
      try {
        if (sub.preferences_json) {
          prefs = JSON.parse(sub.preferences_json);
        }
      } catch (err) {
        console.warn('Failed to parse subscription preferences:', err);
      }

      if (
        prefs.enabled === false ||
        prefs.notify_physical_announcements === false
      ) {
        continue;
      }

      const userPlatforms =
        prefs.platformIds && prefs.platformIds.length > 0
          ? new Set(prefs.platformIds)
          : null;

      const pas = prefs.physical_announcement_scope;
      const scopeSeeking = pas?.seeking ?? true;
      const scopeUncataloged = pas?.uncataloged ?? true;
      const scopeSpecialEditions = pas?.special_editions ?? true;
      const scopeUnowned =
        pas?.unowned ??
        (prefs.scope === 'all' || prefs.scope === 'seeking_and_unowned');

      const matchedForSub = items.filter(
        ({ game, preOrder, isSpecialEdition, isUncataloged }) => {
          if (
            userPlatforms &&
            game.platform_id &&
            !userPlatforms.has(game.platform_id)
          ) {
            return false;
          }

          if (isUncataloged) {
            return scopeUncataloged;
          }

          const userState =
            game.stable_id !== undefined
              ? userOwnershipByGame.get(`${subUserId}:${game.stable_id}`)
              : undefined;
          const subOwnershipStatus = userState?.ownership_status ?? 0;
          const subHasOwnedPhysical = userState?.has_owned_physical ?? 0;
          const subOwnedVariants = userState?.owned_variants ?? null;

          const variantAlreadyOwned = Boolean(
            isSpecialEdition &&
            preOrder.edition &&
            subOwnedVariants &&
            subOwnedVariants
              .toLowerCase()
              .includes(preOrder.edition.toLowerCase()),
          );
          if (
            subHasOwnedPhysical === 1 &&
            (!isSpecialEdition || variantAlreadyOwned)
          ) {
            return false;
          }

          if (isSpecialEdition) {
            return scopeSpecialEditions;
          }
          if (subOwnershipStatus === 2 || subOwnershipStatus === 4) {
            return scopeSeeking;
          }
          return scopeUnowned;
        },
      );

      if (matchedForSub.length === 0) continue;

      // Send multi-line summary listing all matched items (split only if body exceeds OS limit)
      const payloadsToSend: WebPushNotificationPayload[] = [];
      if (matchedForSub.length > 1) {
        const lines = matchedForSub.map((item) => {
          const edition = item.preOrder.edition
            ? ` (${item.preOrder.edition})`
            : '';
          return `• ${item.game.title}${edition} (${item.preOrder.store})`;
        });
        const chunks = buildMultiLineNotificationBodies(lines);
        chunks.forEach((body, idx) => {
          const suffix =
            chunks.length > 1 ? ` (${idx + 1}/${chunks.length})` : '';
          payloadsToSend.push({
            title: `📦 ${matchedForSub.length} Physical Editions Announced${suffix}`,
            body,
            icon: '/icons/icon-192.png',
            badge: '/icons/badge-96.png',
            data: {
              url: '/collection/games',
            },
          });
        });
      } else {
        const top = matchedForSub[0];
        const titleEdition = top.preOrder.edition
          ? ` (${top.preOrder.edition})`
          : '';
        const url = top.isUncataloged
          ? `/collection/games?search=${encodeURIComponent(top.preOrder.cleanTitle)}`
          : `/game/${top.game.stable_id ?? top.game.id}`;
        payloadsToSend.push({
          title: `📦 Physical Edition Announced: ${top.game.title}${titleEdition}`,
          body: `Pre-order now available at ${top.preOrder.store}!`,
          icon: '/icons/icon-192.png',
          badge: '/icons/badge-96.png',
          data: {
            url,
          },
        });
      }

      const sendRes = await sendWebPushPayloadsToSubscriber(
        env,
        sub.endpoint,
        sub.p256dh,
        sub.auth,
        payloadsToSend,
      );
      dispatchedCount += sendRes.dispatchedCount;
      if (sendRes.purged) {
        purgedCount++;
      }
    }
  } catch (err) {
    console.error(
      '[WebPush] Error dispatching physical announcement notifications:',
      err,
    );
  }

  return { dispatchedCount, purgedCount };
}

/**
 * Scans `game_releases` for releases matching `DATE('now')` and dispatches per-user
 * launch-day push notifications once per `(user_id, release_id, release_date)` via
 * `sync_state` deduplication. Alerts only trigger for releases on the user's tracked
 * list (`Seeking`, `Priority Seeking`, `Ordered`) or—when `launch_day_scope` is
 * `'tracked_and_series'`—for unowned games matching an active `Watched Series` rule
 * in an overlapping region.
 */
export async function syncWorkerLaunchDayNotifications(env: Env): Promise<{
  dispatchedCount: number;
  purgedCount: number;
}> {
  let dispatchedCount = 0;
  let purgedCount = 0;

  try {
    const launchRows = await env.DB.prepare(
      `SELECT DISTINCT g.stable_id, g.id, g.title, g.platform_id, g.canonical_series,
              COALESCE(p.display_name, p.name) as platform_name,
              r.id as release_id, r.region as release_region, r.release_date
       FROM game_releases r
       JOIN games g ON g.stable_id = r.game_id
       JOIN platforms p ON p.id = g.platform_id
       WHERE r.release_date = DATE('now')`,
    ).all<{
      stable_id: number;
      id: string;
      title: string;
      platform_id: number;
      canonical_series: string | null;
      platform_name: string;
      release_id: string;
      release_region: string | null;
      release_date: string;
    }>();

    const allLaunchingToday = launchRows.results || [];
    if (allLaunchingToday.length === 0) {
      return { dispatchedCount: 0, purgedCount: 0 };
    }

    let subscriptions: Array<{
      user_id: number;
      home_region: string;
      endpoint: string;
      p256dh: string;
      auth: string;
      preferences_json: string | null;
    }> = [];
    try {
      const subRows = await env.DB.prepare(
        `SELECT COALESCE(ps.user_id, 1) as user_id,
                COALESCE(u.home_region, 'USA') as home_region,
                ps.endpoint, ps.p256dh, ps.auth, ps.preferences_json
         FROM push_subscriptions ps
         LEFT JOIN users u ON u.id = COALESCE(ps.user_id, 1)`,
      ).all<{
        user_id: number;
        home_region: string;
        endpoint: string;
        p256dh: string;
        auth: string;
        preferences_json: string | null;
      }>();
      subscriptions = subRows.results || [];
    } catch {
      const fallbackSubRows = await env.DB.prepare(
        `SELECT COALESCE(user_id, 1) as user_id, endpoint, p256dh, auth, preferences_json FROM push_subscriptions`,
      ).all<{
        user_id: number;
        endpoint: string;
        p256dh: string;
        auth: string;
        preferences_json: string | null;
      }>();
      subscriptions = (fallbackSubRows.results || []).map((s) => ({
        ...s,
        home_region: 'USA',
      }));
    }

    if (subscriptions.length === 0) {
      return { dispatchedCount: 0, purgedCount: 0 };
    }

    const subscribedUserIds = Array.from(
      new Set(subscriptions.map((s) => Number(s.user_id || 1))),
    );
    const launchingGameIds = Array.from(
      new Set(allLaunchingToday.map((g) => Number(g.stable_id))),
    );

    const statusByUserRelease = new Map<string, number>();
    const ownedGamesByUser = new Map<number, Set<number>>();
    try {
      for (let u = 0; u < subscribedUserIds.length; u += 50) {
        const userChunk = subscribedUserIds.slice(u, u + 50);
        const subPh = userChunk.map(() => '?').join(',');
        for (let i = 0; i < launchingGameIds.length; i += 20) {
          const gameChunk = launchingGameIds.slice(i, i + 20);
          const gamePh = gameChunk.map(() => '?').join(',');
          const ugrRows = await env.DB.prepare(
            `SELECT ugr.user_id, r.id as release_id, r.game_id as stable_id, ugr.ownership_status
             FROM user_game_releases ugr
             JOIN game_releases r ON r.id = ugr.release_id
             WHERE ugr.user_id IN (${subPh}) AND r.game_id IN (${gamePh})`,
          )
            .bind(...userChunk, ...gameChunk)
            .all<{
              user_id: number;
              release_id: string;
              stable_id: number;
              ownership_status: number;
            }>();
          for (const row of ugrRows.results || []) {
            statusByUserRelease.set(
              `${row.user_id}:${row.release_id}`,
              Number(row.ownership_status ?? 0),
            );
            if (Number(row.ownership_status) === 1) {
              let ownedSet = ownedGamesByUser.get(row.user_id);
              if (!ownedSet) {
                ownedSet = new Set<number>();
                ownedGamesByUser.set(row.user_id, ownedSet);
              }
              ownedSet.add(Number(row.stable_id));
            }
          }
        }
      }
    } catch {
      // Minimal test schemas may omit user_game_releases
    }

    const seriesRulesByUser = new Map<number, Map<string, 'home' | 'any'>>();
    try {
      for (let u = 0; u < subscribedUserIds.length; u += 50) {
        const userChunk = subscribedUserIds.slice(u, u + 50);
        const subPh = userChunk.map(() => '?').join(',');
        const ruleRows = await env.DB.prepare(
          `SELECT user_id, match_value, region_scope
           FROM user_tracking_rules
           WHERE user_id IN (${subPh}) AND rule_type = 'series' AND is_ignored = 0`,
        )
          .bind(...userChunk)
          .all<{
            user_id: number;
            match_value: string;
            region_scope: string | null;
          }>();
        for (const rule of ruleRows.results || []) {
          const seriesKey = (rule.match_value || '').trim().toLowerCase();
          if (!seriesKey) continue;
          let userMap = seriesRulesByUser.get(rule.user_id);
          if (!userMap) {
            userMap = new Map<string, 'home' | 'any'>();
            seriesRulesByUser.set(rule.user_id, userMap);
          }
          const nextScope: 'home' | 'any' =
            rule.region_scope === 'any' || userMap.get(seriesKey) === 'any'
              ? 'any'
              : 'home';
          userMap.set(seriesKey, nextScope);
        }
      }
    } catch {
      // Minimal test schemas may omit user_tracking_rules
    }

    const candidateDedupKeys: string[] = [];
    for (const userId of subscribedUserIds) {
      for (const rel of allLaunchingToday) {
        candidateDedupKeys.push(
          `launch_notified:${userId}:${rel.release_id}:${rel.release_date}`,
        );
      }
    }
    const alreadyNotifiedSet = new Set<string>();
    try {
      for (let i = 0; i < candidateDedupKeys.length; i += 80) {
        const chunk = candidateDedupKeys.slice(i, i + 80);
        const ph = chunk.map(() => '?').join(',');
        const existing = await env.DB.prepare(
          `SELECT key FROM sync_state WHERE key IN (${ph})`,
        )
          .bind(...chunk)
          .all<{ key: string }>();
        for (const row of existing.results || []) {
          alreadyNotifiedSet.add(row.key);
        }
      }
    } catch {
      // Minimal test schemas may omit sync_state
    }

    const succeededDedupKeys = new Set<string>();

    for (const sub of subscriptions) {
      const subUserId = Number(sub.user_id || 1);
      const subHomeRegion = sub.home_region || 'USA';
      let prefs: Partial<
        DealNotificationPreferences & {
          launch_day_scope?: 'tracked_only' | 'tracked_and_series';
        }
      > = {};
      try {
        if (sub.preferences_json) {
          prefs = JSON.parse(sub.preferences_json);
        }
      } catch (err) {
        console.warn('Failed to parse subscription preferences:', err);
      }

      if (prefs.enabled === false || prefs.notify_game_releases === false) {
        continue;
      }

      const userPlatforms =
        prefs.platformIds && prefs.platformIds.length > 0
          ? new Set(prefs.platformIds)
          : null;
      const launchScope = prefs.launch_day_scope ?? 'tracked_only';
      const userSeriesRules = seriesRulesByUser.get(subUserId);
      const userOwnedGames = ownedGamesByUser.get(subUserId);

      for (const rel of allLaunchingToday) {
        if (userPlatforms && !userPlatforms.has(rel.platform_id)) {
          continue;
        }

        const dedupKey = `launch_notified:${subUserId}:${rel.release_id}:${rel.release_date}`;
        if (alreadyNotifiedSet.has(dedupKey)) {
          continue;
        }

        const relStatus =
          statusByUserRelease.get(`${subUserId}:${rel.release_id}`) ?? 0;
        let reason: string | null = null;
        if (relStatus === 2) {
          reason = 'Seeking';
        } else if (relStatus === 3) {
          reason = 'Ordered';
        } else if (relStatus === 4) {
          reason = 'Priority Seeking';
        } else if (
          launchScope === 'tracked_and_series' &&
          rel.canonical_series &&
          !userOwnedGames?.has(rel.stable_id)
        ) {
          const ruleScope = userSeriesRules?.get(
            rel.canonical_series.trim().toLowerCase(),
          );
          if (
            ruleScope &&
            (ruleScope === 'any' ||
              regionsOverlap(rel.release_region, subHomeRegion))
          ) {
            reason = `Tracked Series: ${rel.canonical_series}`;
          }
        }

        if (!reason) {
          continue;
        }

        const regionTag = rel.release_region ? ` (${rel.release_region})` : '';
        const title = `🎉 Game Launch Day: ${rel.title}`;
        const body = `${reason}${regionTag} — releases today on ${rel.platform_name}!`;

        const payload: WebPushNotificationPayload = {
          title,
          body,
          icon: '/icons/icon-192.png',
          badge: '/icons/badge-96.png',
          data: {
            url: `/game/${rel.stable_id}`,
          },
        };

        const result = await sendWebPushNotification(
          { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
          payload,
          {
            publicKey: env.VAPID_PUBLIC_KEY,
            privateKey: env.VAPID_PRIVATE_KEY,
            subject: resolveVapidSubject(undefined, undefined, env.ADMIN_EMAIL),
            fetchFn: fetch,
          },
        );

        if (result.success) {
          dispatchedCount++;
          succeededDedupKeys.add(dedupKey);
        } else if (result.shouldDelete) {
          await env.DB.prepare(
            'DELETE FROM push_subscriptions WHERE endpoint = ?',
          )
            .bind(sub.endpoint)
            .run();
          purgedCount++;
        }
      }
    }

    if (succeededDedupKeys.size > 0) {
      try {
        const dedupStmts = Array.from(succeededDedupKeys).map((key) =>
          env.DB.prepare(
            `INSERT INTO sync_state (key, value, updated_at)
             VALUES (?, '1', datetime('now'))
             ON CONFLICT(key) DO NOTHING`,
          ).bind(key),
        );
        for (let i = 0; i < dedupStmts.length; i += 100) {
          await env.DB.batch(dedupStmts.slice(i, i + 100));
        }
      } catch {
        // Ignore in minimal schemas
      }
    }
  } catch (err) {
    console.error(
      '[WorkerPush] Error dispatching launch day notifications:',
      err,
    );
  }

  return { dispatchedCount, purgedCount };
}

/**
 * Refreshes a rolling window of up to 500 IGDB games per day (1 IGDB batch query)
 * and reconciles `canonical_series` across all games in D1 using diff-only updates.
 *
 * Uses a persistent cursor in the `sync_state` table ('igdb_sync_offset') so that:
 * 1. If an update fails, crashes, or is quota-limited, the cursor is not advanced and
 *    the following run retries the exact same batch.
 * 2. It burns only 1 row write per day to advance the cursor, plus diff-only row writes
 *    for games with actual metadata changes.
 */
export interface IgdbSeriesSyncOptions {
  batchSize?: number;
  forceSelfHeal?: boolean;
}

/**
 * Synchronizes IGDB series, franchise, and collections metadata in rolling batches
 * using primary-key cursor pagination (WHERE stable_id > ? ORDER BY stable_id ASC LIMIT 16).
 *
 * Runs every 5 minutes (288 runs/day) so that the entire catalog of ~4,340 games is refreshed
 * once every 24 hours while consuming only ~16 row reads per run (~4,600 reads/day, <0.1% of quota).
 *
 * Updates to D1 are diff-only, touching only games where collections, franchises, or canonical_series
 * actually changed upstream.
 */
interface PassiveReleaseDateCandidate {
  stableId: number;
  platformId: number;
  fallbackRegion: string | null;
  firstReleaseDate: number | string | null;
  releaseDates: IgdbReleaseDateEntry[];
  gameLocalizations?: IgdbLocalizationEntry[] | null;
  gameImageUrl?: string | null;
}

interface TrackableHealCandidate {
  stableId: number;
  gameSlug: string;
  title: string;
  platformId: number;
  canonicalSeries: string;
  seriesTrackable: boolean;
  wasSeriesTrackable: boolean;
}

function extractIgdbCoverImageUrl(cover?: {
  image_id?: string | null;
  url?: string | null;
}): string | null {
  if (cover?.image_id) {
    return `https://images.igdb.com/igdb/image/upload/t_cover_big/${cover.image_id}.jpg`;
  }
  if (cover?.url) {
    return (
      cover.url.startsWith('//') ? `https:${cover.url}` : cover.url
    ).replace('/t_thumb/', '/t_cover_big/');
  }
  return null;
}

function normalizeIgdbGameLocalizations(
  locs: readonly IgdbLocalizationEntry[] | null | undefined,
): IgdbLocalizationEntry[] {
  if (!Array.isArray(locs) || locs.length === 0) return [];
  const normalized: IgdbLocalizationEntry[] = [];
  for (const loc of locs) {
    if (!loc || typeof loc !== 'object') continue;
    const regionObj =
      typeof loc.region === 'object' && loc.region !== null ? loc.region : null;
    const regionId =
      typeof loc.region === 'number'
        ? loc.region
        : regionObj?.id != null
          ? Number(regionObj.id)
          : null;
    const regionName = loc.region_name ?? regionObj?.name ?? null;
    const regionIdentifier =
      loc.region_identifier ?? regionObj?.identifier ?? null;
    const coverObj =
      typeof loc.cover === 'object' && loc.cover !== null ? loc.cover : null;
    const coverImageId = loc.cover_image_id ?? coverObj?.image_id ?? null;
    normalized.push({
      ...(loc.name ? { name: loc.name } : {}),
      ...(regionId != null && Number.isFinite(regionId)
        ? { region: regionId }
        : {}),
      ...(regionName ? { region_name: regionName } : {}),
      ...(regionIdentifier ? { region_identifier: regionIdentifier } : {}),
      ...(coverImageId ? { cover_image_id: coverImageId } : {}),
    });
  }
  return normalized;
}

async function backfillMissingReleaseDatesForGames(
  env: Env,
  candidates: PassiveReleaseDateCandidate[],
  maxUpdates?: number,
): Promise<number> {
  if (!candidates || candidates.length === 0) return 0;
  try {
    const { byId: platformById } = await loadPlatformLookupMaps(env);
    const dateByGameId = new Map(candidates.map((c) => [c.stableId, c]));
    const releaseDateStatements: D1PreparedStatement[] = [];
    for (let i = 0; i < candidates.length; i += 80) {
      const chunkIds = candidates.slice(i, i + 80).map((c) => c.stableId);
      const ph = chunkIds.map(() => '?').join(',');
      const missingDateRes = await env.DB.prepare(
        `SELECT id, game_id, region, release_date, image_url FROM game_releases WHERE game_id IN (${ph})`,
      )
        .bind(...chunkIds)
        .all<{
          id: string;
          game_id: number;
          region: string | null;
          release_date: string | null;
          image_url: string | null;
        }>();
      for (const rel of missingDateRes.results || []) {
        if (
          maxUpdates !== undefined &&
          releaseDateStatements.length >= maxUpdates
        ) {
          break;
        }
        const info = dateByGameId.get(rel.game_id);
        if (!info) continue;
        const relRegion = rel.region ?? info.fallbackRegion ?? 'USA';
        let resolvedDate: string | null = null;
        if (!rel.release_date) {
          const plat = platformById.get(info.platformId);
          resolvedDate = resolveIgdbPlatformReleaseDate(
            info.releaseDates,
            plat?.igdbId ?? null,
            plat?.launchDate ?? null,
            relRegion,
            info.firstReleaseDate,
          );
        }
        let distinctLocalCover: string | null = null;
        if (!rel.image_url && info.gameLocalizations?.length) {
          const candidateCover = resolveIgdbLocalizedCoverUrl(
            info.gameLocalizations,
            relRegion,
            info.gameImageUrl ?? null,
          );
          if (
            candidateCover &&
            candidateCover !== (info.gameImageUrl ?? null)
          ) {
            distinctLocalCover = candidateCover;
          }
        }
        if (resolvedDate && distinctLocalCover) {
          releaseDateStatements.push(
            env.DB.prepare(
              `UPDATE game_releases
               SET release_date = COALESCE(release_date, ?),
                   image_url = COALESCE(image_url, ?)
               WHERE id = ? AND (release_date IS NULL OR image_url IS NULL)`,
            ).bind(resolvedDate, distinctLocalCover, rel.id),
          );
        } else if (resolvedDate) {
          releaseDateStatements.push(
            env.DB.prepare(
              `UPDATE game_releases SET release_date = ? WHERE id = ? AND release_date IS NULL`,
            ).bind(resolvedDate, rel.id),
          );
        } else if (distinctLocalCover) {
          releaseDateStatements.push(
            env.DB.prepare(
              `UPDATE game_releases SET image_url = ? WHERE id = ? AND image_url IS NULL`,
            ).bind(distinctLocalCover, rel.id),
          );
        }
      }
      if (
        maxUpdates !== undefined &&
        releaseDateStatements.length >= maxUpdates
      ) {
        break;
      }
    }
    if (releaseDateStatements.length > 0) {
      for (let i = 0; i < releaseDateStatements.length; i += 100) {
        await env.DB.batch(releaseDateStatements.slice(i, i + 100));
      }
      return releaseDateStatements.length;
    }
  } catch {
    // Ignore if game_releases / platforms are absent in minimal test schemas
  }
  return 0;
}

async function healNewlyTrackableGames(
  env: Env,
  trackableCandidates: TrackableHealCandidate[],
): Promise<number> {
  if (!trackableCandidates || trackableCandidates.length === 0) return 0;
  let selfHealedRulesCount = 0;
  try {
    const newlyTrackableOwned = trackableCandidates
      .filter((c) => !c.wasSeriesTrackable)
      .map((c) => ({
        stableId: c.stableId,
        canonicalSeries: c.canonicalSeries,
      }));
    if (newlyTrackableOwned.length > 0) {
      selfHealedRulesCount += await promoteNewlyTrackableOwnedGames(
        env,
        newlyTrackableOwned,
      );
    }

    const releasesByGameId = new Map<
      number,
      Array<{
        id: string;
        region: string | null;
        variants?: string | null;
        romName?: string | null;
        canonicalReleaseId?: number | null;
        verifiedSource?: string | null;
      }>
    >();

    for (let i = 0; i < trackableCandidates.length; i += 80) {
      const chunk = trackableCandidates.slice(i, i + 80);
      const ids = chunk.map((c) => c.stableId);
      const ph = ids.map(() => '?').join(',');

      const relRes = await env.DB.prepare(
        `SELECT id, game_id, region, variants, rom_name, canonical_release_id, verified_source FROM game_releases WHERE game_id IN (${ph})`,
      )
        .bind(...ids)
        .all<{
          id: string;
          game_id: number;
          region: string | null;
          variants: string | null;
          rom_name: string | null;
          canonical_release_id: number | null;
          verified_source: string | null;
        }>();

      for (const rel of relRes.results || []) {
        let list = releasesByGameId.get(rel.game_id);
        if (!list) {
          list = [];
          releasesByGameId.set(rel.game_id, list);
        }
        list.push({
          id: rel.id,
          region: rel.region,
          variants: rel.variants,
          romName: rel.rom_name,
          canonicalReleaseId: rel.canonical_release_id,
          verifiedSource: rel.verified_source,
        });
      }
    }

    const healGames = trackableCandidates
      .filter((c) => (releasesByGameId.get(c.stableId)?.length || 0) > 0)
      .map((c) => ({
        stableId: c.stableId,
        gameSlug: c.gameSlug,
        title: c.title,
        platformId: c.platformId,
        canonicalSeries: c.canonicalSeries,
        seriesTrackable: c.seriesTrackable,
        releases: releasesByGameId.get(c.stableId) || [],
      }));

    if (healGames.length > 0) {
      selfHealedRulesCount += await evaluateTrackingRulesForNewGames(
        env,
        healGames,
        { notifySubscribers: true },
      );
    }
  } catch {
    // Ignore if tracking tables are absent in minimal test schemas
  }
  return selfHealedRulesCount;
}

export const DAILY_IGDB_RETRY_WRITE_BUDGET = 15000;
export const DAILY_IGDB_RETRY_PAID_WRITE_BUDGET = 100000;
const IGDB_RETRY_TRACKED_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const IGDB_RETRY_TRACKED_PAID_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;

const MERGE_OWNERSHIP_PRECEDENCE_RANK: Record<number, number> = {
  1: 5, // Owned
  3: 4, // Ordered
  4: 3, // PrioritySeeking
  2: 2, // Seeking
  0: 1, // Unowned
};

function pickHigherOwnershipStatus(a: number, b: number): number {
  return (MERGE_OWNERSHIP_PRECEDENCE_RANK[a] ?? 0) >=
    (MERGE_OWNERSHIP_PRECEDENCE_RANK[b] ?? 0)
    ? a
    : b;
}

/**
 * Safely merges a bare unlinked duplicate `games` row into an existing IGDB-linked
 * target `games` row on the same platform, preserving edition `variants`,
 * `user_game_releases` ownership precedence (`1 > 3 > 4 > 2 > 0`), `user_games`,
 * `journal_entries`, `price_query_overrides`, `toy_game_compatibility`, and bundles.
 */
export async function mergeDuplicateGameIntoTarget(
  env: Env,
  params: {
    sourceStableId: number;
    sourceTitle: string;
    sourceSlug: string;
    targetStableId: number;
    targetTitle: string;
    platformId: number;
    allowVersionParentMerge?: boolean;
    sourceIgdbId?: number | null;
    extractedVariantOverride?: string | null;
  },
): Promise<{
  merged: boolean;
  writesUsed: number;
  movedReleases: number;
  dedupedReleases: number;
}> {
  if (params.sourceStableId === params.targetStableId) {
    return {
      merged: false,
      writesUsed: 0,
      movedReleases: 0,
      dedupedReleases: 0,
    };
  }

  interface MergeGameStructRow {
    stable_id: number;
    igdb_id?: number | null;
    version_parent_igdb_id?: number | null;
    bundle_parent_id?: number | null;
    metadata_json?: string | null;
  }
  const gameStructById = new Map<number, MergeGameStructRow>();
  const platformTitleNorms = new Set<string>();
  try {
    const [pairRes, platTitlesRes] = await Promise.all([
      env.DB.prepare(
        `SELECT stable_id, igdb_id, version_parent_igdb_id, bundle_parent_id, metadata_json
         FROM games
         WHERE stable_id IN (?, ?)`,
      )
        .bind(params.sourceStableId, params.targetStableId)
        .all<MergeGameStructRow>(),
      env.DB.prepare(`SELECT title FROM games WHERE platform_id = ?`)
        .bind(params.platformId)
        .all<{ title: string }>(),
    ]);
    for (const r of pairRes.results || []) {
      gameStructById.set(r.stable_id, r);
    }
    for (const pt of platTitlesRes.results || []) {
      const n = normalizeTitleForMatching(pt.title);
      if (n) platformTitleNorms.add(n);
    }
  } catch {
    // Minimal test schemas may omit optional structural metadata columns
  }
  const hasPlatformStandalone =
    platformTitleNorms.size > 0
      ? (cand: string) => {
          const n = normalizeTitleForMatching(cand);
          return Boolean(n && platformTitleNorms.has(n));
        }
      : undefined;
  const srcStruct = gameStructById.get(params.sourceStableId);
  const tgtStruct = gameStructById.get(params.targetStableId);
  const isSourceStructuralComp = isStructuralCompilationOrBundle({
    title: params.sourceTitle,
    platform_id: params.platformId,
    igdb_id: params.sourceIgdbId ?? srcStruct?.igdb_id ?? null,
    version_parent_igdb_id: srcStruct?.version_parent_igdb_id ?? null,
    bundle_parent_id: srcStruct?.bundle_parent_id ?? null,
    metadata_json: srcStruct?.metadata_json ?? null,
    hasStandaloneGame: hasPlatformStandalone,
  });
  const isTargetStructuralComp = isStructuralCompilationOrBundle({
    title: params.targetTitle,
    platform_id: params.platformId,
    igdb_id: tgtStruct?.igdb_id ?? null,
    version_parent_igdb_id: tgtStruct?.version_parent_igdb_id ?? null,
    bundle_parent_id: tgtStruct?.bundle_parent_id ?? null,
    metadata_json: tgtStruct?.metadata_json ?? null,
    hasStandaloneGame: hasPlatformStandalone,
  });
  if (
    !params.allowVersionParentMerge &&
    isSourceStructuralComp !== isTargetStructuralComp
  ) {
    return {
      merged: false,
      writesUsed: 0,
      movedReleases: 0,
      dedupedReleases: 0,
    };
  }

  interface MergeReleaseRow {
    id: string;
    region: string | null;
    variants: string | null;
    rom_name?: string | null;
    rom_crc?: string | null;
    serial_code?: string | null;
    canonical_release_id: number | null;
    verified_source?: string | null;
    canonical_title?: string | null;
    barcode?: string | null;
    publisher?: string | null;
    notes?: string | null;
    release_date?: string | null;
    image_url?: string | null;
  }

  let srcRels: MergeReleaseRow[];
  let tgtRels: MergeReleaseRow[];
  try {
    const [srcRelsRes, tgtRelsRes] = await Promise.all([
      env.DB.prepare(
        `SELECT id, region, variants, rom_name, rom_crc, serial_code, canonical_release_id,
                verified_source, canonical_title, barcode, publisher, notes, release_date, image_url
         FROM game_releases
         WHERE game_id = ?`,
      )
        .bind(params.sourceStableId)
        .all<MergeReleaseRow>(),
      env.DB.prepare(
        `SELECT id, region, variants, rom_name, rom_crc, serial_code, canonical_release_id,
                verified_source, canonical_title, barcode, publisher, notes, release_date, image_url
         FROM game_releases
         WHERE game_id = ?`,
      )
        .bind(params.targetStableId)
        .all<MergeReleaseRow>(),
    ]);
    srcRels = srcRelsRes.results || [];
    tgtRels = tgtRelsRes.results || [];
  } catch {
    const [srcRelsRes, tgtRelsRes] = await Promise.all([
      env.DB.prepare(
        `SELECT id, region, variants, canonical_release_id
         FROM game_releases
         WHERE game_id = ?`,
      )
        .bind(params.sourceStableId)
        .all<MergeReleaseRow>(),
      env.DB.prepare(
        `SELECT id, region, variants, canonical_release_id
         FROM game_releases
         WHERE game_id = ?`,
      )
        .bind(params.targetStableId)
        .all<MergeReleaseRow>(),
    ]);
    srcRels = srcRelsRes.results || [];
    tgtRels = tgtRelsRes.results || [];
  }

  const sharesCanonical = srcRels.some(
    (sr) =>
      sr.canonical_release_id != null &&
      tgtRels.some((tr) => tr.canonical_release_id === sr.canonical_release_id),
  );
  if (
    !params.allowVersionParentMerge &&
    !sharesCanonical &&
    !areCanonicalTitlesSequelCompatible(params.sourceTitle, params.targetTitle)
  ) {
    return {
      merged: false,
      writesUsed: 0,
      movedReleases: 0,
      dedupedReleases: 0,
    };
  }

  // Pre-flight guard: never merge if any user holds journal_entries on BOTH source and target,
  // so purchase receipts on distinct editions/releases are never silently deleted.
  const pendingJournalMoves: number[] = [];
  try {
    const usersRes = await env.DB.prepare(
      `SELECT id FROM users WHERE id > 0`,
    ).all<{ id: number }>();
    const tgtSlugRow = await env.DB.prepare(
      `SELECT id FROM games WHERE stable_id = ?`,
    )
      .bind(params.targetStableId)
      .first<{ id: string | null }>();
    const srcItemIds = Array.from(
      new Set(
        [String(params.sourceStableId), params.sourceSlug].filter(Boolean),
      ),
    );
    const tgtItemIds = Array.from(
      new Set(
        [String(params.targetStableId), tgtSlugRow?.id || ''].filter(Boolean),
      ),
    );
    for (const u of usersRes.results || []) {
      let srcHasAny = false;
      const srcIdsForUser: number[] = [];
      for (const srcItemId of srcItemIds) {
        const srcJ = await env.DB.prepare(
          `SELECT id FROM journal_entries
           WHERE user_id = ? AND item_type = 'game' AND item_id = ?
           LIMIT 1`,
        )
          .bind(u.id, srcItemId)
          .first<{ id: number }>();
        if (srcJ?.id) {
          srcHasAny = true;
          srcIdsForUser.push(srcJ.id);
        }
      }
      if (!srcHasAny) continue;
      for (const tgtItemId of tgtItemIds) {
        const tgtJ = await env.DB.prepare(
          `SELECT id FROM journal_entries
           WHERE user_id = ? AND item_type = 'game' AND item_id = ?
           LIMIT 1`,
        )
          .bind(u.id, tgtItemId)
          .first<{ id: number }>();
        if (tgtJ?.id) {
          return {
            merged: false,
            writesUsed: 0,
            movedReleases: 0,
            dedupedReleases: 0,
          };
        }
      }
      pendingJournalMoves.push(...srcIdsForUser);
    }
  } catch {
    // Minimal test schemas may omit journal_entries/users
  }

  const tgtByCanonId = new Map<number, MergeReleaseRow>();
  const tgtCrcOwner = new Map<string, MergeReleaseRow>();
  for (const tr of tgtRels) {
    if (
      tr.canonical_release_id != null &&
      !tgtByCanonId.has(tr.canonical_release_id)
    ) {
      tgtByCanonId.set(tr.canonical_release_id, tr);
    }
    const trCrc = (tr.rom_crc || '').trim().toUpperCase();
    if (trCrc && !tgtCrcOwner.has(trCrc)) {
      tgtCrcOwner.set(trCrc, tr);
    }
  }

  const extractedEdition =
    params.extractedVariantOverride ||
    extractPhysicalEditionForVariant(params.sourceTitle).edition;
  let writesUsed = 0;
  let movedReleases = 0;
  let dedupedReleases = 0;

  for (const sr of srcRels) {
    const effSrVar = isStorefrontExistenceSource(sr.verified_source)
      ? null
      : sr.variants || extractedEdition || null;
    const existingTargetRel =
      (sr.canonical_release_id != null
        ? tgtByCanonId.get(sr.canonical_release_id)
        : undefined) ??
      tgtRels.find((tr) => hasSamePhysicalRomCrc(tr, sr)) ??
      tgtRels.find((tr) => {
        if (isIdenticalPhysicalMediaSignature(tr, sr, params.targetTitle)) {
          return true;
        }
        if (!regionsOverlap(tr.region, sr.region)) {
          return false;
        }
        const compatibleCrc =
          !sr.rom_crc ||
          !tr.rom_crc ||
          sr.rom_crc.trim().toUpperCase() === tr.rom_crc.trim().toUpperCase();
        if (!compatibleCrc) {
          return false;
        }
        if (
          isCoarseExistenceSource(sr.verified_source) ||
          isCoarseExistenceSource(tr.verified_source)
        ) {
          return true;
        }
        if (isCoarseExistenceRelease(sr) || isCoarseExistenceRelease(tr)) {
          const effTrVar = isStorefrontExistenceSource(tr.verified_source)
            ? null
            : tr.variants || null;
          return (
            !effSrVar ||
            !effTrVar ||
            effSrVar.toLowerCase() === effTrVar.toLowerCase()
          );
        }
        return false;
      });
    const existingTargetRelId = existingTargetRel?.id;

    if (existingTargetRelId && existingTargetRel) {
      const [srcUgrRes, tgtUgrRes] = await Promise.all([
        env.DB.prepare(
          `SELECT user_id, ownership_status, has_media, has_case, has_manual
           FROM user_game_releases
           WHERE release_id = ?`,
        )
          .bind(sr.id)
          .all<{
            user_id: number;
            ownership_status: number;
            has_media: number;
            has_case: number;
            has_manual: number;
          }>(),
        env.DB.prepare(
          `SELECT user_id, ownership_status, has_media, has_case, has_manual
           FROM user_game_releases
           WHERE release_id = ?`,
        )
          .bind(existingTargetRelId)
          .all<{
            user_id: number;
            ownership_status: number;
            has_media: number;
            has_case: number;
            has_manual: number;
          }>(),
      ]);

      const tgtByUser = new Map(
        (tgtUgrRes.results || []).map((r) => [r.user_id, r]),
      );
      let promotedFromOwnedSource = false;
      for (const su of srcUgrRes.results || []) {
        const tu = tgtByUser.get(su.user_id);
        if (su.ownership_status === 1 && tu?.ownership_status !== 1) {
          promotedFromOwnedSource = true;
        }
        const nextStatus = tu
          ? pickHigherOwnershipStatus(tu.ownership_status, su.ownership_status)
          : su.ownership_status;
        const nextMedia = Math.max(tu?.has_media ?? 0, su.has_media ?? 0);
        const allowParts =
          nextStatus === 1 || nextStatus === 3 || nextStatus === 4;
        const nextCase = allowParts
          ? Math.max(tu?.has_case ?? 0, su.has_case ?? 0)
          : 0;
        const nextManual = allowParts
          ? Math.max(tu?.has_manual ?? 0, su.has_manual ?? 0)
          : 0;
        if (tu) {
          if (
            nextStatus !== tu.ownership_status ||
            nextMedia !== tu.has_media ||
            nextCase !== tu.has_case ||
            nextManual !== tu.has_manual
          ) {
            await env.DB.prepare(
              `UPDATE user_game_releases
               SET ownership_status = ?, has_media = ?, has_case = ?, has_manual = ?
               WHERE user_id = ? AND release_id = ?`,
            )
              .bind(
                nextStatus,
                nextMedia,
                nextCase,
                nextManual,
                su.user_id,
                existingTargetRelId,
              )
              .run();
            writesUsed += 2;
          }
        } else {
          await env.DB.prepare(
            `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media, has_case, has_manual)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id, release_id) DO UPDATE SET
               ownership_status = CASE
                 WHEN user_game_releases.ownership_status = 1 OR excluded.ownership_status = 1 THEN 1
                 WHEN user_game_releases.ownership_status = 3 OR excluded.ownership_status = 3 THEN 3
                 WHEN user_game_releases.ownership_status = 4 OR excluded.ownership_status = 4 THEN 4
                 WHEN user_game_releases.ownership_status = 2 OR excluded.ownership_status = 2 THEN 2
                 ELSE excluded.ownership_status
               END,
               has_media = MAX(user_game_releases.has_media, excluded.has_media),
               has_case = CASE
                 WHEN (user_game_releases.ownership_status IN (1, 3, 4) OR excluded.ownership_status IN (1, 3, 4))
                 THEN MAX(user_game_releases.has_case, excluded.has_case)
                 ELSE 0
               END,
               has_manual = CASE
                 WHEN (user_game_releases.ownership_status IN (1, 3, 4) OR excluded.ownership_status IN (1, 3, 4))
                 THEN MAX(user_game_releases.has_manual, excluded.has_manual)
                 ELSE 0
               END`,
          )
            .bind(
              su.user_id,
              existingTargetRelId,
              nextStatus,
              nextMedia,
              nextCase,
              nextManual,
            )
            .run();
          writesUsed += 2;
        }
      }

      const srcPrio = getCanonicalSourcePriority(sr.verified_source ?? null);
      const tgtPrio = getCanonicalSourcePriority(
        existingTargetRel.verified_source ?? null,
      );
      const srcIsStorefront = isStorefrontExistenceSource(sr.verified_source);
      const tgtIsStorefront = isStorefrontExistenceSource(
        existingTargetRel.verified_source,
      );
      const upgradeCanonicalId =
        sr.canonical_release_id != null &&
        (!tgtByCanonId.has(sr.canonical_release_id) ||
          tgtByCanonId.get(sr.canonical_release_id)?.id ===
            existingTargetRel.id) &&
        (existingTargetRel.canonical_release_id == null ||
          (isCoarseExistenceRelease(existingTargetRel) &&
            !isCoarseExistenceRelease(sr) &&
            srcPrio < tgtPrio))
          ? sr.canonical_release_id
          : existingTargetRel.canonical_release_id;
      const upgradeSource =
        sr.verified_source &&
        (!existingTargetRel.verified_source || srcPrio < tgtPrio)
          ? sr.verified_source
          : (existingTargetRel.verified_source ?? null);
      const srcCleanVariant = srcIsStorefront ? null : (sr.variants ?? null);
      const tgtCleanVariant = tgtIsStorefront
        ? null
        : (existingTargetRel.variants ?? null);
      const candidateVariant =
        tgtCleanVariant ||
        srcCleanVariant ||
        (promotedFromOwnedSource ? extractedEdition : null);
      const nextVariants = candidateVariant ?? tgtCleanVariant;
      const nextRegion = !existingTargetRel.region
        ? (sr.region ?? null)
        : sr.region && !regionsOverlap(existingTargetRel.region, sr.region)
          ? mergeCanonicalRegions(existingTargetRel.region, sr.region)
          : existingTargetRel.region;
      const nextRomName = existingTargetRel.rom_name || sr.rom_name || null;
      const srCrcUpper = (sr.rom_crc || '').trim().toUpperCase();
      const existingCrcOwner = srCrcUpper
        ? tgtCrcOwner.get(srCrcUpper)
        : undefined;
      const nextRomCrc =
        existingTargetRel.rom_crc ||
        (sr.rom_crc &&
        (!existingCrcOwner || existingCrcOwner.id === existingTargetRel.id)
          ? sr.rom_crc
          : null);
      const nextSerialCode =
        existingTargetRel.serial_code || sr.serial_code || null;
      const nextCanonicalTitle =
        !existingTargetRel.canonical_title ||
        (isCoarseExistenceRelease(existingTargetRel) &&
          !isCoarseExistenceRelease(sr) &&
          srcPrio < tgtPrio)
          ? (sr.canonical_title ?? existingTargetRel.canonical_title ?? null)
          : existingTargetRel.canonical_title;
      const nextBarcode = existingTargetRel.barcode || sr.barcode || null;
      const nextPublisher = existingTargetRel.publisher || sr.publisher || null;
      const nextNotes = existingTargetRel.notes || sr.notes || null;
      const nextReleaseDate =
        existingTargetRel.release_date || sr.release_date || null;
      const nextImageUrl = existingTargetRel.image_url || sr.image_url || null;

      const metaChanged =
        upgradeCanonicalId !==
          (existingTargetRel.canonical_release_id ?? null) ||
        upgradeSource !== (existingTargetRel.verified_source ?? null) ||
        (nextRegion ?? null) !== (existingTargetRel.region ?? null) ||
        (nextVariants ?? null) !== (existingTargetRel.variants ?? null) ||
        nextRomName !== (existingTargetRel.rom_name ?? null) ||
        nextRomCrc !== (existingTargetRel.rom_crc ?? null) ||
        nextSerialCode !== (existingTargetRel.serial_code ?? null) ||
        nextCanonicalTitle !== (existingTargetRel.canonical_title ?? null) ||
        nextBarcode !== (existingTargetRel.barcode ?? null) ||
        nextPublisher !== (existingTargetRel.publisher ?? null) ||
        nextNotes !== (existingTargetRel.notes ?? null) ||
        nextReleaseDate !== (existingTargetRel.release_date ?? null) ||
        nextImageUrl !== (existingTargetRel.image_url ?? null);

      if (metaChanged) {
        try {
          await env.DB.prepare(
            `UPDATE game_releases
             SET region = ?,
                 canonical_release_id = ?,
                 verified_source = ?,
                 variants = ?,
                 rom_name = ?,
                 rom_crc = ?,
                 serial_code = ?,
                 canonical_title = ?,
                 barcode = ?,
                 publisher = ?,
                 notes = ?,
                 release_date = ?,
                 image_url = ?
             WHERE id = ?`,
          )
            .bind(
              nextRegion,
              upgradeCanonicalId,
              upgradeSource,
              nextVariants,
              nextRomName,
              nextRomCrc,
              nextSerialCode,
              nextCanonicalTitle,
              nextBarcode,
              nextPublisher,
              nextNotes,
              nextReleaseDate,
              nextImageUrl,
              existingTargetRelId,
            )
            .run();
        } catch {
          await env.DB.prepare(
            `UPDATE game_releases
             SET variants = COALESCE(variants, ?)
             WHERE id = ? AND variants IS NULL`,
          )
            .bind(nextVariants, existingTargetRelId)
            .run();
        }
        if (upgradeCanonicalId != null) {
          tgtByCanonId.set(upgradeCanonicalId, existingTargetRel);
        }
        const nextCrcUpper = (nextRomCrc || '').trim().toUpperCase();
        if (nextCrcUpper && !tgtCrcOwner.has(nextCrcUpper)) {
          tgtCrcOwner.set(nextCrcUpper, existingTargetRel);
        }
        existingTargetRel.region = nextRegion;
        existingTargetRel.canonical_release_id = upgradeCanonicalId;
        existingTargetRel.verified_source = upgradeSource;
        existingTargetRel.variants = nextVariants;
        existingTargetRel.rom_name = nextRomName;
        existingTargetRel.rom_crc = nextRomCrc;
        existingTargetRel.serial_code = nextSerialCode;
        existingTargetRel.canonical_title = nextCanonicalTitle;
        existingTargetRel.barcode = nextBarcode;
        existingTargetRel.publisher = nextPublisher;
        existingTargetRel.notes = nextNotes;
        existingTargetRel.release_date = nextReleaseDate;
        existingTargetRel.image_url = nextImageUrl;
        writesUsed += 7;
      }

      await env.DB.prepare(`DELETE FROM game_releases WHERE id = ?`)
        .bind(sr.id)
        .run();
      writesUsed += 8 + (srcUgrRes.results?.length ?? 0) * 2;
      dedupedReleases++;
    } else {
      const srcIsStorefront = isStorefrontExistenceSource(sr.verified_source);
      const composedMovedVariant = srcIsStorefront
        ? null
        : composeMergedReleaseVariant(
            sr.variants ?? null,
            extractedEdition,
            params.targetTitle,
          );
      const srCrcUpper = (sr.rom_crc || '').trim().toUpperCase();
      let movedOk = false;
      if (!srCrcUpper || !tgtCrcOwner.has(srCrcUpper)) {
        try {
          await env.DB.prepare(
            `UPDATE game_releases
             SET game_id = ?,
                 variants = ?
             WHERE id = ? AND game_id = ?`,
          )
            .bind(
              params.targetStableId,
              composedMovedVariant,
              sr.id,
              params.sourceStableId,
            )
            .run();
          movedOk = true;
        } catch {
          movedOk = false;
        }
      }
      if (movedOk) {
        writesUsed += 7;
        movedReleases++;
        const movedRow: MergeReleaseRow = {
          ...sr,
          variants: composedMovedVariant,
        };
        tgtRels.push(movedRow);
        if (sr.canonical_release_id != null) {
          tgtByCanonId.set(sr.canonical_release_id, movedRow);
        }
        if (srCrcUpper && !tgtCrcOwner.has(srCrcUpper)) {
          tgtCrcOwner.set(srCrcUpper, movedRow);
        }
      } else {
        const fallbackTgt =
          (srCrcUpper ? tgtCrcOwner.get(srCrcUpper) : undefined) ?? tgtRels[0];
        if (fallbackTgt) {
          await env.DB.prepare(
            `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media, has_case, has_manual)
             SELECT user_id, ?, ownership_status, has_media, has_case, has_manual
             FROM user_game_releases
             WHERE release_id = ?
             ON CONFLICT(user_id, release_id) DO UPDATE SET
               ownership_status = CASE
                 WHEN user_game_releases.ownership_status = 1 OR excluded.ownership_status = 1 THEN 1
                 WHEN user_game_releases.ownership_status = 3 OR excluded.ownership_status = 3 THEN 3
                 WHEN user_game_releases.ownership_status = 4 OR excluded.ownership_status = 4 THEN 4
                 WHEN user_game_releases.ownership_status = 2 OR excluded.ownership_status = 2 THEN 2
                 ELSE excluded.ownership_status
               END,
               has_media = MAX(user_game_releases.has_media, excluded.has_media),
               has_case = CASE
                 WHEN (user_game_releases.ownership_status IN (1, 3, 4) OR excluded.ownership_status IN (1, 3, 4))
                 THEN MAX(user_game_releases.has_case, excluded.has_case)
                 ELSE 0
               END,
               has_manual = CASE
                 WHEN (user_game_releases.ownership_status IN (1, 3, 4) OR excluded.ownership_status IN (1, 3, 4))
                 THEN MAX(user_game_releases.has_manual, excluded.has_manual)
                 ELSE 0
               END`,
          )
            .bind(fallbackTgt.id, sr.id)
            .run();
        }
        await env.DB.prepare(`DELETE FROM game_releases WHERE id = ?`)
          .bind(sr.id)
          .run();
        writesUsed += 10;
        dedupedReleases++;
      }
    }
  }

  // Migrate user_games play status / queue
  const srcUgRes = await env.DB.prepare(
    `SELECT user_id, play_status, queued FROM user_games WHERE game_id = ?`,
  )
    .bind(params.sourceStableId)
    .all<{ user_id: number; play_status: number; queued: number }>();
  for (const ug of srcUgRes.results || []) {
    await env.DB.prepare(
      `INSERT INTO user_games (user_id, game_id, play_status, queued, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id, game_id) DO UPDATE SET
         play_status = MAX(user_games.play_status, excluded.play_status),
         queued = MAX(user_games.queued, excluded.queued),
         updated_at = CURRENT_TIMESTAMP`,
    )
      .bind(ug.user_id, params.targetStableId, ug.play_status, ug.queued)
      .run();
    writesUsed += 2;
  }
  if ((srcUgRes.results?.length ?? 0) > 0) {
    await env.DB.prepare(`DELETE FROM user_games WHERE game_id = ?`)
      .bind(params.sourceStableId)
      .run();
    writesUsed += (srcUgRes.results?.length ?? 0) * 2;
  }

  // Migrate conflict-free journal_entries onto targetStableId (conflicts rejected pre-flight)
  if (pendingJournalMoves.length > 0) {
    const tgtItemId = String(params.targetStableId);
    for (const journalId of pendingJournalMoves) {
      await env.DB.prepare(
        `UPDATE journal_entries SET item_id = ? WHERE id = ?`,
      )
        .bind(tgtItemId, journalId)
        .run();
      writesUsed += 2;
    }
  }

  // Migrate price_query_overrides by primary key
  try {
    const srcKeys = Array.from(
      new Set(
        [String(params.sourceStableId), params.sourceSlug].filter(Boolean),
      ),
    );
    const tgtKey = String(params.targetStableId);
    for (const srcKey of srcKeys) {
      const ov = await env.DB.prepare(
        `SELECT custom_query FROM price_query_overrides
         WHERE item_type = 'game' AND item_id = ?`,
      )
        .bind(srcKey)
        .first<{ custom_query: string }>();
      if (!ov?.custom_query) continue;
      await env.DB.prepare(
        `INSERT INTO price_query_overrides (item_type, item_id, custom_query, updated_at)
         VALUES ('game', ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(item_type, item_id) DO NOTHING`,
      )
        .bind(tgtKey, ov.custom_query)
        .run();
      await env.DB.prepare(
        `DELETE FROM price_query_overrides WHERE item_type = 'game' AND item_id = ?`,
      )
        .bind(srcKey)
        .run();
      writesUsed += 2;
    }
  } catch {
    // Minimal test schemas may omit price_query_overrides
  }

  // Migrate toy_game_compatibility (FK without CASCADE)
  try {
    const tgcRes = await env.DB.prepare(
      `SELECT toy_stable_id, can_read, can_write, description
       FROM toy_game_compatibility
       WHERE game_stable_id = ?`,
    )
      .bind(params.sourceStableId)
      .all<{
        toy_stable_id: number;
        can_read: number | null;
        can_write: number | null;
        description: string | null;
      }>();
    for (const tgc of tgcRes.results || []) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO toy_game_compatibility (toy_stable_id, game_stable_id, can_read, can_write, description)
         VALUES (?, ?, ?, ?, ?)`,
      )
        .bind(
          tgc.toy_stable_id,
          params.targetStableId,
          tgc.can_read,
          tgc.can_write,
          tgc.description,
        )
        .run();
      writesUsed += 2;
    }
    if ((tgcRes.results?.length ?? 0) > 0) {
      await env.DB.prepare(
        `DELETE FROM toy_game_compatibility WHERE game_stable_id = ?`,
      )
        .bind(params.sourceStableId)
        .run();
      writesUsed += (tgcRes.results?.length ?? 0) * 2;
    }
  } catch {
    // Minimal test schemas may omit toy_game_compatibility
  }

  await env.DB.prepare(
    `UPDATE games SET bundle_parent_id = ? WHERE bundle_parent_id = ?`,
  )
    .bind(params.targetStableId, params.sourceStableId)
    .run();

  const deleteSql =
    params.allowVersionParentMerge && params.sourceIgdbId
      ? `DELETE FROM games WHERE stable_id = ? AND (igdb_id IS NULL OR igdb_id = ?)`
      : `DELETE FROM games WHERE stable_id = ? AND igdb_id IS NULL`;
  const deleteParams =
    params.allowVersionParentMerge && params.sourceIgdbId
      ? [params.sourceStableId, params.sourceIgdbId]
      : [params.sourceStableId];
  await env.DB.prepare(deleteSql)
    .bind(...deleteParams)
    .run();
  writesUsed += 8;

  return { merged: true, writesUsed, movedReleases, dedupedReleases };
}

/**
 * Resolves every constituent game of a physical multi-game combo cartridge/disc
 * against IGDB-linked catalog rows on the same platform first, falling back to
 * IGDB lookup if any constituent is absent locally. Returns `[]` unless every
 * constituent resolves to a valid IGDB ID (`>= 2` unique IGDB IDs).
 */
export async function resolveComboCartConstituentsFromDbOrIgdb(
  env: Env,
  game: { stable_id: number; platform_id: number; region?: string | null },
  plat: { id: number; igdbId: number | null; launchDate: string | null },
  constituentTitles: string[],
): Promise<ConstituentGameLink[]> {
  if (constituentTitles.length < 2) return [];
  const { results: platGames } = await env.DB.prepare(
    `SELECT stable_id, title, igdb_id, igdb_url, image_url
     FROM games
     WHERE platform_id = ? AND igdb_id IS NOT NULL AND igdb_id > 0`,
  )
    .bind(game.platform_id)
    .all<{
      stable_id: number;
      title: string;
      igdb_id: number;
      igdb_url: string | null;
      image_url: string | null;
    }>();

  const byKey = new Map<
    string,
    Array<{
      stable_id: number;
      title: string;
      igdb_id: number;
      igdb_url: string | null;
      image_url: string | null;
    }>
  >();
  for (const row of platGames || []) {
    for (const k of buildCanonicalLinkerMatchKeys(row.title)) {
      if (!k) continue;
      const arr = byKey.get(k) || [];
      if (!arr.some((x) => x.stable_id === row.stable_id)) {
        arr.push(row);
        byKey.set(k, arr);
      }
    }
  }

  const resolved: Array<ConstituentGameLink | null> = new Array(
    constituentTitles.length,
  ).fill(null);
  const missingLookup: Array<{
    key: string;
    title: string;
    normalizedTitle: string;
    igdbPlatformId: number | null;
    trackerPlatformId: number;
    platformLaunchDate: string | null;
  }> = [];

  for (let idx = 0; idx < constituentTitles.length; idx++) {
    const partTitle = constituentTitles[idx];
    const partKeys = buildCanonicalLinkerMatchKeys(partTitle);
    const cands: Array<{
      stable_id: number;
      title: string;
      igdb_id: number;
      igdb_url: string | null;
      image_url: string | null;
    }> = [];
    for (const k of partKeys) {
      for (const m of byKey.get(k) || []) {
        if (
          areCanonicalTitlesSequelCompatible(partTitle, m.title) &&
          !cands.some((x) => x.stable_id === m.stable_id)
        ) {
          cands.push(m);
        }
      }
    }
    if (cands.length > 0) {
      const exactNorm = normalizeTitleForMatching(partTitle);
      const picked =
        cands.find((c) => normalizeTitleForMatching(c.title) === exactNorm) ??
        cands.sort((a, b) => a.stable_id - b.stable_id)[0];
      let relDate: string | null = null;
      try {
        const relRow = await env.DB.prepare(
          `SELECT release_date FROM game_releases WHERE game_id = ? AND release_date IS NOT NULL LIMIT 1`,
        )
          .bind(picked.stable_id)
          .first<{ release_date: string }>();
        relDate = relRow?.release_date ?? null;
      } catch {
        // Ignore if minimal test schema lacks game_releases.release_date
      }
      resolved[idx] = {
        stable_id: picked.stable_id,
        igdb_id: picked.igdb_id,
        title: picked.title,
        igdb_url: picked.igdb_url ?? null,
        image_url: picked.image_url ?? null,
        release_date: relDate,
      };
    } else if (plat.igdbId && plat.igdbId > 0) {
      const norm =
        normalizeForIgdbMatch(partTitle) ||
        normalizeTitleForMatching(partTitle);
      if (norm) {
        missingLookup.push({
          key: String(idx),
          title: partTitle,
          normalizedTitle: norm,
          igdbPlatformId: plat.igdbId,
          trackerPlatformId: plat.id,
          platformLaunchDate: plat.launchDate,
        });
      }
    }
  }

  if (missingLookup.length > 0) {
    const igdbRes = await fetchIgdbMetadataForTitles(env, missingLookup, {
      paceDelayMs: 0,
      enableSearchFallback: true,
    });
    for (const item of missingLookup) {
      const idx = Number(item.key);
      const meta = igdbRes.get(item.key);
      if (!meta || !meta.igdb_id) continue;
      const relDate = resolveIgdbPlatformReleaseDate(
        meta.release_dates,
        plat.igdbId,
        plat.launchDate,
        game.region ?? 'USA',
        meta.first_release_date,
      );
      resolved[idx] = {
        stable_id: null,
        igdb_id: meta.igdb_id,
        title: meta.name || item.title,
        igdb_url: meta.igdb_url ?? null,
        image_url: meta.image_url ?? null,
        release_date: relDate,
      };
    }
  }

  if (resolved.some((r) => !r || !r.igdb_id)) {
    return [];
  }
  const clean = resolved.filter((r): r is ConstituentGameLink => r !== null);
  const distinctIgdbIds = new Set(clean.map((r) => r.igdb_id));
  if (distinctIgdbIds.size < 2) {
    return [];
  }
  return clean;
}

/**
 * Hourly, write-budgeted IGDB retry job for `games` with `igdb_id IS NULL`.
 *  - Phase 1 (User-Tracked Priority): Scans tracked (`ownership_status > 0`) unmatched
 *    titles via a `CROSS JOIN` driven from `user_game_releases` (ugr.user_id > 0), then
 *    enters a tier-aware cooldown once caught up (3 days Paid, 7 days Free).
 *  - Phase 2 (Catalog Tail): Paginates remaining unmatched catalog rows by primary key.
 * Enriches unique rows and safely merges duplicate `(igdb_id, platform_id)` collisions
 * into their IGDB-linked base entry while preserving custom `/covers/...` assets.
 */
export async function syncWorkerUnmatchedIgdbRetry(
  env: Env,
  options?: { batchSize?: number; forceTracked?: boolean },
): Promise<{
  phase: 'tracked' | 'catalog' | 'budget_exhausted' | 'disabled';
  scannedCount: number;
  matchedCount: number;
  updatedCount: number;
  mergedDuplicates: number;
  skippedDuplicates: number;
  updatedReleaseDatesCount: number;
  selfHealedRulesCount: number;
  writesUsed: number;
  cursor: number;
}> {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) {
    return {
      phase: 'disabled',
      scannedCount: 0,
      matchedCount: 0,
      updatedCount: 0,
      mergedDuplicates: 0,
      skippedDuplicates: 0,
      updatedReleaseDatesCount: 0,
      selfHealedRulesCount: 0,
      writesUsed: 0,
      cursor: 0,
    };
  }

  const tier = await resolveWorkerPlanTier(env);
  const dailyWriteBudget =
    tier === 'paid'
      ? DAILY_IGDB_RETRY_PAID_WRITE_BUDGET
      : DAILY_IGDB_RETRY_WRITE_BUDGET;
  const trackedCooldownMs =
    tier === 'paid'
      ? IGDB_RETRY_TRACKED_PAID_COOLDOWN_MS
      : IGDB_RETRY_TRACKED_COOLDOWN_MS;

  const todayStr = new Date().toISOString().slice(0, 10);
  const nowMs = Date.now();
  let writesUsedToday = 0;
  let trackedCursor = 0;
  let trackedCooldownUntil = 0;
  let catalogCursor = 0;

  try {
    const { results: stateRows } = await env.DB.prepare(
      `SELECT key, value FROM sync_state WHERE key IN (
         'igdb_retry_daily_writes',
         'igdb_retry_tracked_cursor',
         'igdb_retry_tracked_cooldown_until',
         'igdb_retry_catalog_cursor'
       )`,
    ).all<{ key: string; value: string }>();
    for (const row of stateRows || []) {
      if (row.key === 'igdb_retry_daily_writes' && row.value) {
        try {
          const parsed = JSON.parse(row.value) as {
            date?: string;
            writes?: number;
          };
          if (parsed.date === todayStr) {
            writesUsedToday = Math.max(0, Number(parsed.writes) || 0);
          }
        } catch {
          // ignore malformed JSON
        }
      } else if (row.key === 'igdb_retry_tracked_cursor' && row.value) {
        trackedCursor = Math.max(0, parseInt(row.value, 10) || 0);
      } else if (row.key === 'igdb_retry_tracked_cooldown_until' && row.value) {
        trackedCooldownUntil = Math.max(0, parseInt(row.value, 10) || 0);
      } else if (row.key === 'igdb_retry_catalog_cursor' && row.value) {
        catalogCursor = Math.max(0, parseInt(row.value, 10) || 0);
      }
    }
  } catch {
    // sync_state may not exist yet
  }

  if (writesUsedToday + 8 > dailyWriteBudget) {
    return {
      phase: 'budget_exhausted',
      scannedCount: 0,
      matchedCount: 0,
      updatedCount: 0,
      mergedDuplicates: 0,
      skippedDuplicates: 0,
      updatedReleaseDatesCount: 0,
      selfHealedRulesCount: 0,
      writesUsed: 0,
      cursor: catalogCursor,
    };
  }

  interface RetryGameRow {
    stable_id: number;
    id: string;
    title: string;
    platform_id: number;
    region: string | null;
    image_url: string | null;
    summary: string | null;
    genres: string | null;
    igdb_url: string | null;
    collections: string | null;
    franchises: string | null;
    canonical_series: string | null;
    metadata_json: string | null;
  }

  let activePhase: 'tracked' | 'catalog' =
    !options?.forceTracked && trackedCooldownUntil > nowMs
      ? 'catalog'
      : 'tracked';
  const trackedLimit = Math.min(
    tier === 'paid' ? 50 : 30,
    Math.max(1, options?.batchSize ?? (tier === 'paid' ? 50 : 20)),
  );
  const catalogLimit = Math.min(
    tier === 'paid' ? 250 : 30,
    Math.max(1, options?.batchSize ?? (tier === 'paid' ? 250 : 30)),
  );
  let activeLimit = activePhase === 'tracked' ? trackedLimit : catalogLimit;
  let rows: RetryGameRow[] = [];
  let setTrackedCooldownAfterEmpty = false;

  if (activePhase === 'tracked') {
    const trackedRes = await env.DB.prepare(
      `SELECT DISTINCT g.stable_id, g.id, g.title, g.platform_id, g.region, g.image_url, g.summary, g.genres, g.igdb_url, g.collections, g.franchises, g.canonical_series, g.metadata_json
       FROM user_game_releases ugr
       CROSS JOIN game_releases r ON r.id = ugr.release_id
       CROSS JOIN games g ON g.stable_id = r.game_id
       WHERE ugr.user_id > 0
         AND ugr.ownership_status > 0
         AND g.igdb_id IS NULL
         AND COALESCE(g.image_url, '') NOT LIKE '/covers/%'
         AND g.stable_id > ?
       ORDER BY g.stable_id ASC
       LIMIT ?`,
    )
      .bind(trackedCursor, trackedLimit)
      .all<RetryGameRow>();
    rows = trackedRes.results || [];
    if (rows.length === 0) {
      setTrackedCooldownAfterEmpty = true;
      activePhase = 'catalog';
      activeLimit = catalogLimit;
    }
  }

  if (activePhase === 'catalog') {
    const catRes = await env.DB.prepare(
      `SELECT stable_id, id, title, platform_id, region, image_url, summary, genres, igdb_url, collections, franchises, canonical_series, metadata_json
       FROM games
       WHERE igdb_id IS NULL
         AND COALESCE(image_url, '') NOT LIKE '/covers/%'
         AND stable_id > ?
       ORDER BY stable_id ASC
       LIMIT ?`,
    )
      .bind(catalogCursor, catalogLimit)
      .all<RetryGameRow>();
    rows = catRes.results || [];
  }

  if (rows.length === 0) {
    const stateStmts: D1PreparedStatement[] = [];
    if (setTrackedCooldownAfterEmpty) {
      const nextCd = nowMs + trackedCooldownMs;
      stateStmts.push(
        env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('igdb_retry_tracked_cursor', '0', CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = CURRENT_TIMESTAMP`,
        ),
        env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('igdb_retry_tracked_cooldown_until', ?, CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
        ).bind(String(nextCd)),
      );
    }
    if (activePhase === 'catalog' && catalogCursor > 0) {
      stateStmts.push(
        env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('igdb_retry_catalog_cursor', '0', CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = CURRENT_TIMESTAMP`,
        ),
      );
    }
    if (stateStmts.length > 0) {
      await env.DB.batch(stateStmts);
    }
    return {
      phase: activePhase,
      scannedCount: 0,
      matchedCount: 0,
      updatedCount: 0,
      mergedDuplicates: 0,
      skippedDuplicates: 0,
      updatedReleaseDatesCount: 0,
      selfHealedRulesCount: 0,
      writesUsed: 0,
      cursor: 0,
    };
  }

  const { byId: platformById } = await loadPlatformLookupMaps(env);
  const lookupItems: Array<{
    key: string;
    title: string;
    normalizedTitle: string;
    igdbPlatformId: number | null;
    trackerPlatformId?: number | null;
    platformLaunchDate?: string | null;
  }> = [];

  for (const row of rows) {
    if (
      isIgnoredFormatRelease(row.title, '', row.platform_id) ||
      isStorefrontNonGameOrMultiBoxBundle(row.title)
    ) {
      continue;
    }
    const plat = platformById.get(row.platform_id);
    if (!plat?.igdbId || plat.igdbId <= 0) continue;
    const cleanTitle = cleanTitleForIgdbLookup(row.title) || row.title;
    const normTitle =
      normalizeForIgdbMatch(cleanTitle) ||
      normalizeTitleForMatching(cleanTitle);
    if (!normTitle) continue;
    lookupItems.push({
      key: String(row.stable_id),
      title: row.title,
      normalizedTitle: normTitle,
      igdbPlatformId: plat.igdbId,
      trackerPlatformId: plat.id,
      platformLaunchDate: plat.launchDate,
    });
  }

  let igdbHadTransientError = false;
  const igdbMetaMap =
    lookupItems.length > 0
      ? await fetchIgdbMetadataForTitles(env, lookupItems, {
          onTransientError: () => {
            igdbHadTransientError = true;
          },
        })
      : new Map<string, IgdbGameMeta>();

  let tickWritesUsed = 0;
  let updatedCount = 0;
  let mergedDuplicates = 0;
  let skippedDuplicates = 0;
  let stoppedOnBudget = false;
  let lastAttemptedStableId = rows[rows.length - 1].stable_id;
  const updateStatements: D1PreparedStatement[] = [];
  const dateBackfillCandidates: PassiveReleaseDateCandidate[] = [];
  const trackableCandidates: TrackableHealCandidate[] = [];
  const claimedInBatch = new Map<
    string,
    { stable_id: number; title: string }
  >();

  for (const game of rows) {
    const meta = igdbMetaMap.get(String(game.stable_id));
    if (!meta) continue;

    if (writesUsedToday + tickWritesUsed + 8 > dailyWriteBudget) {
      stoppedOnBudget = true;
      lastAttemptedStableId = Math.max(0, game.stable_id - 1);
      break;
    }

    const batchDup = claimedInBatch.get(`${game.platform_id}::${meta.igdb_id}`);
    const dupRow =
      batchDup ??
      (await env.DB.prepare(
        `SELECT stable_id, title
         FROM games
         WHERE igdb_id = ? AND igdb_id IS NOT NULL AND +platform_id = ? AND bundle_parent_id IS NULL AND stable_id != ?
         LIMIT 1`,
      )
        .bind(meta.igdb_id, game.platform_id, game.stable_id)
        .first<{ stable_id: number; title: string }>());
    if (dupRow?.stable_id) {
      const mergeRes = await mergeDuplicateGameIntoTarget(env, {
        sourceStableId: game.stable_id,
        sourceTitle: game.title,
        sourceSlug: game.id,
        targetStableId: dupRow.stable_id,
        targetTitle: dupRow.title,
        platformId: game.platform_id,
        allowVersionParentMerge: Boolean(meta.resolved_variant_label),
        extractedVariantOverride: meta.resolved_variant_label ?? null,
      });
      if (mergeRes.merged) {
        mergedDuplicates++;
        tickWritesUsed += mergeRes.writesUsed;
      } else {
        skippedDuplicates++;
      }
      continue;
    }
    claimedInBatch.set(`${game.platform_id}::${meta.igdb_id}`, {
      stable_id: game.stable_id,
      title: game.title,
    });

    const nextTitle =
      meta.resolved_variant_label && meta.name ? meta.name : game.title;
    const nextImageUrl =
      game.image_url && game.image_url.startsWith('/')
        ? game.image_url
        : (meta.image_url ?? game.image_url ?? null);
    const nextSummary = meta.summary ?? game.summary ?? null;
    const nextGenres = meta.genres ?? game.genres ?? null;
    const nextIgdbUrl = meta.igdb_url ?? game.igdb_url ?? null;
    const nextCollections = meta.collections ?? game.collections ?? null;
    const nextFranchises = meta.franchises ?? game.franchises ?? null;
    const nextCanonicalSeries = computeGameCanonicalSeries({
      title: nextTitle,
      collections: nextCollections || undefined,
      franchises: nextFranchises || undefined,
      collectionsList: meta.collections_list,
      franchisesList: meta.franchises_list,
      metadata_json: meta.metadata_json ?? game.metadata_json ?? null,
    });
    const nextMetaJson = mergeMetadataJsonFields(game.metadata_json, {
      versionParentIgdbId: meta.version_parent_igdb_id ?? null,
      versionTitle: meta.version_title ?? null,
      collectionsList: meta.collections_list ?? null,
      franchisesList: meta.franchises_list ?? null,
    });
    const finalMetaJson = (() => {
      if (!meta.metadata_json) return nextMetaJson;
      try {
        const freshObj = JSON.parse(meta.metadata_json) as Record<
          string,
          unknown
        >;
        const mergedObj = nextMetaJson
          ? (JSON.parse(nextMetaJson) as Record<string, unknown>)
          : {};
        return JSON.stringify({ ...mergedObj, ...freshObj });
      } catch {
        return meta.metadata_json ?? nextMetaJson;
      }
    })();

    updateStatements.push(
      env.DB.prepare(
        `UPDATE games
         SET title = ?,
             igdb_id = ?,
             igdb_url = ?,
             image_url = ?,
             summary = ?,
             genres = ?,
             collections = ?,
             franchises = ?,
             canonical_series = ?,
             version_parent_igdb_id = ?,
             version_title = ?,
             metadata_json = ?
         WHERE stable_id = ? AND igdb_id IS NULL`,
      ).bind(
        nextTitle,
        meta.igdb_id,
        nextIgdbUrl,
        nextImageUrl,
        nextSummary,
        nextGenres,
        nextCollections,
        nextFranchises,
        nextCanonicalSeries,
        meta.version_parent_igdb_id ?? null,
        meta.version_title ?? null,
        finalMetaJson,
        game.stable_id,
      ),
    );
    if (meta.resolved_variant_label) {
      updateStatements.push(
        env.DB.prepare(
          `UPDATE game_releases
           SET variants = COALESCE(variants, ?)
           WHERE game_id = ?`,
        ).bind(meta.resolved_variant_label, game.stable_id),
      );
      tickWritesUsed += 4;
    }
    tickWritesUsed += 8;
    updatedCount++;

    if (
      meta.first_release_date != null ||
      (meta.release_dates && meta.release_dates.length > 0)
    ) {
      dateBackfillCandidates.push({
        stableId: game.stable_id,
        platformId: game.platform_id,
        fallbackRegion: game.region ?? null,
        firstReleaseDate: meta.first_release_date,
        releaseDates: meta.release_dates || [],
        gameLocalizations: meta.game_localizations ?? null,
        gameImageUrl: nextImageUrl ?? null,
      });
    }

    const wasTrackable = isSeriesTrackable({
      title: game.title,
      collections: game.collections,
      franchises: game.franchises,
    });
    if (
      nextCanonicalSeries &&
      isSeriesTrackable({
        title: game.title,
        collections: nextCollections,
        franchises: nextFranchises,
      })
    ) {
      trackableCandidates.push({
        stableId: game.stable_id,
        gameSlug: game.id,
        title: game.title,
        platformId: game.platform_id,
        canonicalSeries: nextCanonicalSeries,
        seriesTrackable: true,
        wasSeriesTrackable: wasTrackable,
      });
    }
  }

  for (let i = 0; i < updateStatements.length; i += 100) {
    await env.DB.batch(updateStatements.slice(i, i + 100));
  }

  // Fallback for unmatched multi-game physical combo carts: resolve all constituent titles
  // cleanly inside metadata_json.constituent_games when IGDB lacks a standalone compilation entry.
  for (const game of rows) {
    if (igdbMetaMap.has(String(game.stable_id))) continue;
    if (writesUsedToday + tickWritesUsed + 8 > dailyWriteBudget) break;
    const constituentTitles = await resolveComboConstituentTitlesForPlatform(
      env,
      game.platform_id,
      game.title,
    );
    if (constituentTitles.length < 2) continue;
    const plat = platformById.get(game.platform_id);
    if (!plat) continue;
    const resolved = await resolveComboCartConstituentsFromDbOrIgdb(
      env,
      game,
      plat,
      constituentTitles,
    );
    if (resolved.length >= 2) {
      const nextMetaJson = mergeMetadataJsonFields(game.metadata_json, {
        constituentGames: resolved,
      });
      await env.DB.prepare(
        `UPDATE games SET metadata_json = ? WHERE stable_id = ? AND igdb_id IS NULL`,
      )
        .bind(nextMetaJson, game.stable_id)
        .run();
      tickWritesUsed += 8;
      updatedCount++;
    }
  }

  const remainingForDates = Math.max(
    0,
    Math.floor((dailyWriteBudget - writesUsedToday - tickWritesUsed) / 7),
  );
  const releaseDateUpdatesCount =
    remainingForDates > 0
      ? await backfillMissingReleaseDatesForGames(
          env,
          dateBackfillCandidates,
          remainingForDates,
        )
      : 0;
  tickWritesUsed += releaseDateUpdatesCount * 7;

  const selfHealedRulesCount = await healNewlyTrackableGames(
    env,
    trackableCandidates,
  );
  tickWritesUsed += selfHealedRulesCount * 2;

  const reachedEndOfPass = !stoppedOnBudget && rows.length < activeLimit;
  const nextCursor = reachedEndOfPass ? 0 : lastAttemptedStableId;
  const stateStmts: D1PreparedStatement[] = [];

  if (!igdbHadTransientError) {
    if (activePhase === 'tracked') {
      stateStmts.push(
        env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('igdb_retry_tracked_cursor', ?, CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
        ).bind(String(nextCursor)),
      );
      if (reachedEndOfPass) {
        stateStmts.push(
          env.DB.prepare(
            `INSERT INTO sync_state (key, value, updated_at)
             VALUES ('igdb_retry_tracked_cooldown_until', ?, CURRENT_TIMESTAMP)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
          ).bind(String(nowMs + trackedCooldownMs)),
        );
      }
    } else {
      if (setTrackedCooldownAfterEmpty) {
        stateStmts.push(
          env.DB.prepare(
            `INSERT INTO sync_state (key, value, updated_at)
             VALUES ('igdb_retry_tracked_cursor', '0', CURRENT_TIMESTAMP)
             ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = CURRENT_TIMESTAMP`,
          ),
          env.DB.prepare(
            `INSERT INTO sync_state (key, value, updated_at)
             VALUES ('igdb_retry_tracked_cooldown_until', ?, CURRENT_TIMESTAMP)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
          ).bind(String(nowMs + trackedCooldownMs)),
        );
      }
      stateStmts.push(
        env.DB.prepare(
          `INSERT INTO sync_state (key, value, updated_at)
           VALUES ('igdb_retry_catalog_cursor', ?, CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
        ).bind(String(nextCursor)),
      );
    }
  }

  stateStmts.push(
    env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('igdb_retry_daily_writes', ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    ).bind(
      JSON.stringify({
        date: todayStr,
        writes: writesUsedToday + tickWritesUsed,
      }),
    ),
  );

  await env.DB.batch(stateStmts);

  if (
    updatedCount > 0 ||
    mergedDuplicates > 0 ||
    releaseDateUpdatesCount > 0 ||
    selfHealedRulesCount > 0
  ) {
    await invalidateCatalogManifest(env);
    await markDbDirty(env);
  }

  return {
    phase: activePhase,
    scannedCount: rows.length,
    matchedCount: igdbMetaMap.size,
    updatedCount,
    mergedDuplicates,
    skippedDuplicates,
    updatedReleaseDatesCount: releaseDateUpdatesCount,
    selfHealedRulesCount,
    writesUsed: tickWritesUsed,
    cursor: nextCursor,
  };
}

export async function syncWorkerIgdbSeriesAndCanonical(
  env: Env,
  options?: IgdbSeriesSyncOptions,
): Promise<{
  refreshedIgdbCount: number;
  updatedGamesCount: number;
  selfHealedRulesCount?: number;
  updatedReleaseDatesCount?: number;
  cursorOffset?: number;
}> {
  const tier = await resolveWorkerPlanTier(env);
  const batchSize = options?.batchSize ?? (tier === 'paid' ? 500 : 100);

  // 1. Read persistent sync bookmark cursor and cumulative rolling stats from sync_state
  let lastStableId = 0;
  let prevRollingStats = {
    refreshedTotal: 0,
    updatedTotal: 0,
    selfHealedRulesTotal: 0,
  };
  try {
    const { results: stateRows } = await env.DB.prepare(
      `SELECT key, value FROM sync_state WHERE key IN ('igdb_sync_offset', 'igdb_rolling_stats')`,
    ).all<{ key: string; value: string }>();
    for (const row of stateRows || []) {
      if (row.key === 'igdb_sync_offset' && row.value) {
        const parsed = parseInt(row.value, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          lastStableId = parsed;
        }
      } else if (row.key === 'igdb_rolling_stats' && row.value) {
        try {
          const parsed = JSON.parse(row.value) as {
            refreshedTotal?: number;
            updatedTotal?: number;
            selfHealedRulesTotal?: number;
          };
          prevRollingStats = {
            refreshedTotal: Number(parsed?.refreshedTotal) || 0,
            updatedTotal: Number(parsed?.updatedTotal) || 0,
            selfHealedRulesTotal: Number(parsed?.selfHealedRulesTotal) || 0,
          };
        } catch {
          // ignore malformed JSON
        }
      }
    }
  } catch {
    // sync_state table may not exist yet in unmigrated environments
  }

  interface RollingGameRow {
    stable_id: number;
    id: string;
    title: string;
    platform_id: number;
    region?: string | null;
    igdb_id: number | null;
    collections: string | null;
    franchises: string | null;
    canonical_series: string | null;
    version_parent_igdb_id?: number | null;
    version_title?: string | null;
    metadata_json?: string | null;
    summary?: string | null;
    image_url?: string | null;
    genres?: string | null;
    igdb_url?: string | null;
  }

  // 2. Query next incremental slice of games using primary key index
  let { results: batchResults } = await env.DB.prepare(
    `SELECT stable_id, id, title, platform_id, region, igdb_id, collections, franchises, canonical_series, version_parent_igdb_id, version_title, metadata_json, summary, image_url, genres, igdb_url
     FROM games
     WHERE stable_id > ?
     ORDER BY stable_id ASC
     LIMIT ?`,
  )
    .bind(lastStableId, batchSize)
    .all<RollingGameRow>();

  let isEndOfTable = false;
  if (!batchResults || batchResults.length === 0) {
    // Reached the end of the collection; wrap around to beginning
    const wrapRes = await env.DB.prepare(
      `SELECT stable_id, id, title, platform_id, region, igdb_id, collections, franchises, canonical_series, version_parent_igdb_id, version_title, metadata_json, summary, image_url, genres, igdb_url
       FROM games
       WHERE stable_id > 0
       ORDER BY stable_id ASC
       LIMIT ?`,
    )
      .bind(batchSize)
      .all<RollingGameRow>();
    batchResults = wrapRes.results || [];
    isEndOfTable = false;
  } else if (batchResults.length < batchSize) {
    isEndOfTable = true;
  }

  const batchGames = batchResults || [];
  if (batchGames.length === 0) {
    return {
      refreshedIgdbCount: 0,
      updatedGamesCount: 0,
      selfHealedRulesCount: 0,
      cursorOffset: 0,
    };
  }

  // 3. Query upcoming games (release_date >= DATE('now')) to keep pre-release metadata synchronized
  let trackedUpcomingGames: RollingGameRow[] = [];
  try {
    const upcomingRes = await env.DB.prepare(
      `SELECT DISTINCT g.stable_id, g.id, g.title, g.platform_id, g.region, g.igdb_id, g.collections, g.franchises, g.canonical_series, g.version_parent_igdb_id, g.version_title, g.metadata_json, g.summary, g.image_url, g.genres, g.igdb_url
       FROM game_releases r
       CROSS JOIN games g ON g.stable_id = r.game_id
       WHERE r.release_date >= DATE('now')
         AND g.igdb_id IS NOT NULL AND g.igdb_id > 0
       LIMIT 100`,
    ).all<RollingGameRow>();
    trackedUpcomingGames = upcomingRes.results || [];
  } catch {
    // Graceful fallback if game_releases.release_date is absent in minimal test schemas
  }

  // Combine batch games + tracked upcoming games, deduplicated by stable_id
  const candidateGamesMap = new Map<number, RollingGameRow>();
  for (const g of batchGames) {
    candidateGamesMap.set(g.stable_id, g);
  }
  for (const g of trackedUpcomingGames) {
    if (!candidateGamesMap.has(g.stable_id)) {
      candidateGamesMap.set(g.stable_id, g);
    }
  }
  const candidateGames = Array.from(candidateGamesMap.values());

  const igdbIdsToQuery = Array.from(
    new Set(
      candidateGames
        .map((g) => Number(g.igdb_id))
        .filter((id) => Number.isFinite(id) && id > 0),
    ),
  );

  const igdbFreshMap = new Map<
    number,
    {
      collections: string | null;
      franchises: string | null;
      collectionsList: string[];
      franchisesList: string[];
      metadataJson: string | null;
      summary: string | null;
      imageUrl: string | null;
      genres: string | null;
      igdbUrl: string | null;
      gameType: number | null;
      igdbVersionParentId: number | null;
      firstReleaseDate: number | string | null;
      releaseDates: IgdbReleaseDateEntry[];
      gameLocalizations: IgdbLocalizationEntry[];
      rawItem: IgdbSearchCandidate;
    }
  >();

  if (
    igdbIdsToQuery.length > 0 &&
    env.TWITCH_CLIENT_ID &&
    env.TWITCH_CLIENT_SECRET
  ) {
    const IGDB_BY_ID_BATCH_LIMIT = 500;
    for (let i = 0; i < igdbIdsToQuery.length; i += IGDB_BY_ID_BATCH_LIMIT) {
      if (i > 0) {
        await new Promise((resolve) => setTimeout(resolve, 280));
      }
      const idChunk = igdbIdsToQuery.slice(i, i + IGDB_BY_ID_BATCH_LIMIT);
      const igdbQuery = `fields id, name, url, summary, category, game_type, cover.image_id, cover.url, genres.name, collections.name, franchises.name, platforms, first_release_date, dlcs, expansions, standalone_expansions, release_dates.platform, release_dates.region, release_dates.release_region, release_dates.date, ${IGDB_VERSION_PARENT_SELECT_FIELDS}, alternative_names.name, alternative_names.comment, game_localizations.name, game_localizations.region, game_localizations.region.name, game_localizations.region.identifier, game_localizations.cover.image_id; where id = (${idChunk.join(',')}); limit ${idChunk.length};`;
      const rawIgdb = (await queryIGDBEdge(
        'games',
        igdbQuery,
        env,
      )) as Array<IgdbSearchCandidate>;

      for (const item of rawIgdb || []) {
        const vp =
          typeof item.version_parent === 'object' &&
          item.version_parent !== null
            ? item.version_parent
            : null;
        const rawGameType = item.game_type ?? item.category ?? null;
        const resolvedGameType =
          rawGameType != null && Number.isFinite(Number(rawGameType))
            ? Number(rawGameType)
            : null;
        const resolvedVpId =
          vp?.id && Number.isFinite(Number(vp.id)) && Number(vp.id) > 0
            ? Number(vp.id)
            : typeof item.version_parent === 'number' &&
                Number.isFinite(item.version_parent) &&
                item.version_parent > 0
              ? item.version_parent
              : null;
        const normalizedLocs = normalizeIgdbGameLocalizations(
          item.game_localizations && item.game_localizations.length > 0
            ? item.game_localizations
            : vp?.game_localizations,
        );
        const collectionsList =
          item.collections?.map((c) => c.name.trim()).filter(Boolean) || [];
        const franchisesList =
          item.franchises?.map((f) => f.name.trim()).filter(Boolean) || [];
        const collections =
          collectionsList.length > 0 ? collectionsList.join(', ') : null;
        const franchises =
          franchisesList.length > 0 ? franchisesList.join(', ') : null;
        const genres =
          item.genres && item.genres.length > 0
            ? item.genres.map((g) => g.name).join(', ')
            : null;
        const freshObj: Record<string, unknown> = {};
        if (
          normalizedLocs.length > 0 ||
          (item.alternative_names && item.alternative_names.length > 0)
        ) {
          freshObj['game_localizations'] = normalizedLocs;
          freshObj['alternative_names'] = item.alternative_names || [];
        }
        if (collectionsList.length > 0) {
          freshObj['collections_list'] = collectionsList;
        }
        if (franchisesList.length > 0) {
          freshObj['franchises_list'] = franchisesList;
        }
        if (resolvedGameType !== null) {
          freshObj['game_type'] = resolvedGameType;
        }
        if (resolvedVpId !== null) {
          freshObj['igdb_version_parent_id'] = resolvedVpId;
        }
        const metadataJson =
          Object.keys(freshObj).length > 0 ? JSON.stringify(freshObj) : null;
        igdbFreshMap.set(item.id, {
          collections,
          franchises,
          collectionsList,
          franchisesList,
          metadataJson,
          summary: item.summary?.trim() || null,
          imageUrl:
            extractIgdbCoverImageUrl(item.cover) ??
            extractIgdbCoverImageUrl(vp?.cover),
          genres,
          igdbUrl: item.url?.trim() || null,
          gameType: resolvedGameType,
          igdbVersionParentId: resolvedVpId,
          firstReleaseDate:
            item.first_release_date ?? vp?.first_release_date ?? null,
          releaseDates:
            item.release_dates && item.release_dates.length > 0
              ? item.release_dates
              : vp?.release_dates || [],
          gameLocalizations: normalizedLocs,
          rawItem: item,
        });
      }
    }
  }

  const { byId: platformLookupById } = await loadPlatformLookupMaps(env);
  const gameUpdateStatements: D1PreparedStatement[] = [];
  const trackableCandidates: TrackableHealCandidate[] = [];
  const dateBackfillCandidates: PassiveReleaseDateCandidate[] = [];
  let foldedVersionParentCount = 0;
  const foldedTargetsByPlatIgdb = new Map<
    string,
    { stable_id: number; title: string }
  >();

  for (const game of candidateGames) {
    const numericIgdbId = Number(game.igdb_id);
    const fresh =
      Number.isFinite(numericIgdbId) && numericIgdbId > 0
        ? igdbFreshMap.get(numericIgdbId)
        : undefined;
    const platIgdbId = platformLookupById.get(game.platform_id)?.igdbId ?? null;
    const vpRaw =
      fresh?.rawItem &&
      typeof fresh.rawItem.version_parent === 'object' &&
      fresh.rawItem.version_parent !== null
        ? fresh.rawItem.version_parent
        : null;
    const rawVpId = vpRaw?.id ? Number(vpRaw.id) : null;
    let existingBaseForVp: { stable_id: number; title: string } | null = null;
    let mediaContext: VersionParentMediaContext | undefined;
    const isStructuralComboGame = isStructuralCompilationOrBundle({
      title: game.title,
      platform_id: game.platform_id,
      igdb_id: game.igdb_id,
      igdb_game_type: fresh?.gameType ?? null,
      version_parent_igdb_id:
        rawVpId ??
        fresh?.igdbVersionParentId ??
        game.version_parent_igdb_id ??
        null,
      metadata_json: fresh?.metadataJson ?? game.metadata_json,
    });
    if (
      rawVpId &&
      Number.isFinite(rawVpId) &&
      rawVpId > 0 &&
      !isStructuralComboGame
    ) {
      existingBaseForVp =
        foldedTargetsByPlatIgdb.get(`${game.platform_id}::${rawVpId}`) ??
        (await env.DB.prepare(
          `SELECT stable_id, title
           FROM games
           WHERE igdb_id = ? AND +platform_id = ? AND bundle_parent_id IS NULL AND stable_id != ?
           LIMIT 1`,
        )
          .bind(rawVpId, game.platform_id, game.stable_id)
          .first<{ stable_id: number; title: string }>());
      if (existingBaseForVp && isPlatformSourceComplete(game.platform_id)) {
        const [srcCrcsRes, baseCrcsRes] = await Promise.all([
          env.DB.prepare(
            `SELECT LOWER(rom_crc) AS crc FROM game_releases WHERE game_id = ? AND rom_crc IS NOT NULL AND rom_crc != ''`,
          )
            .bind(game.stable_id)
            .all<{ crc: string }>(),
          env.DB.prepare(
            `SELECT LOWER(rom_crc) AS crc FROM game_releases WHERE game_id = ? AND rom_crc IS NOT NULL AND rom_crc != ''`,
          )
            .bind(existingBaseForVp.stable_id)
            .all<{ crc: string }>(),
        ]);
        const srcCrcs = new Set(
          (srcCrcsRes.results || []).map((r) => r.crc).filter(Boolean),
        );
        const baseCrcs = new Set(
          (baseCrcsRes.results || []).map((r) => r.crc).filter(Boolean),
        );
        if (srcCrcs.size > 0 && baseCrcs.size > 0) {
          const allMatchBase = Array.from(srcCrcs).every((c) =>
            baseCrcs.has(c),
          );
          mediaContext = allMatchBase
            ? { sharesSingleBaseMedia: true }
            : { hasDivergentPhysicalMedia: true };
        }
      }
    }

    const vpClass =
      fresh?.rawItem && !isStructuralComboGame
        ? classifyIgdbVersionParentEdition(
            fresh.rawItem,
            platIgdbId,
            mediaContext,
          )
        : null;

    if (vpClass?.classification === 'packaging') {
      const existingBase =
        existingBaseForVp ??
        foldedTargetsByPlatIgdb.get(
          `${game.platform_id}::${vpClass.parentIgdbId}`,
        ) ??
        (await env.DB.prepare(
          `SELECT stable_id, title
           FROM games
           WHERE igdb_id = ? AND +platform_id = ? AND bundle_parent_id IS NULL AND stable_id != ?
           LIMIT 1`,
        )
          .bind(vpClass.parentIgdbId, game.platform_id, game.stable_id)
          .first<{ stable_id: number; title: string }>());
      if (existingBase?.stable_id) {
        const mergeRes = await mergeDuplicateGameIntoTarget(env, {
          sourceStableId: game.stable_id,
          sourceTitle: game.title,
          sourceSlug: game.id,
          targetStableId: existingBase.stable_id,
          targetTitle: existingBase.title,
          platformId: game.platform_id,
          allowVersionParentMerge: true,
          sourceIgdbId: numericIgdbId,
          extractedVariantOverride: vpClass.editionTitle,
        });
        if (mergeRes.merged) {
          foldedVersionParentCount++;
          continue;
        }
      } else {
        const canonicalMeta = toIgdbGameMeta(fresh!.rawItem, {
          targetIgdbPlatformIds: platIgdbId,
        });
        const nextTitle = canonicalMeta.name || game.title;
        foldedTargetsByPlatIgdb.set(
          `${game.platform_id}::${canonicalMeta.igdb_id}`,
          { stable_id: game.stable_id, title: nextTitle },
        );
        const nextCollections =
          canonicalMeta.collections ?? game.collections ?? null;
        const nextFranchises =
          canonicalMeta.franchises ?? game.franchises ?? null;
        const nextCanonicalSeries = computeGameCanonicalSeries({
          title: nextTitle,
          collections: nextCollections || undefined,
          franchises: nextFranchises || undefined,
          collectionsList: canonicalMeta.collections_list,
          franchisesList: canonicalMeta.franchises_list,
          metadata_json:
            canonicalMeta.metadata_json ?? game.metadata_json ?? null,
        });
        const mergedPackagingMeta = mergeMetadataJsonFields(
          canonicalMeta.metadata_json ?? game.metadata_json ?? null,
          {
            clearVersionParent: true,
            collectionsList: canonicalMeta.collections_list ?? null,
            franchisesList: canonicalMeta.franchises_list ?? null,
          },
        );
        const hasLocalImagePath = Boolean(
          game.image_url && game.image_url.startsWith('/'),
        );
        const nextImageUrl = hasLocalImagePath
          ? game.image_url!
          : (canonicalMeta.image_url ?? game.image_url ?? null);
        const nextSummary = canonicalMeta.summary ?? game.summary ?? null;
        const nextGenres = canonicalMeta.genres ?? game.genres ?? null;
        const nextIgdbUrl = canonicalMeta.igdb_url ?? game.igdb_url ?? null;
        const inPlaceFoldStmts: D1PreparedStatement[] = [
          env.DB.prepare(
            `UPDATE games
             SET title = ?,
                 igdb_id = ?,
                 collections = ?,
                 franchises = ?,
                 canonical_series = ?,
                 version_parent_igdb_id = NULL,
                 version_title = NULL,
                 metadata_json = ?,
                 summary = ?,
                 image_url = ?,
                 genres = ?,
                 igdb_url = ?
             WHERE stable_id = ?`,
          ).bind(
            nextTitle,
            canonicalMeta.igdb_id,
            nextCollections,
            nextFranchises,
            nextCanonicalSeries,
            mergedPackagingMeta,
            nextSummary,
            nextImageUrl,
            nextGenres,
            nextIgdbUrl,
            game.stable_id,
          ),
        ];
        if (canonicalMeta.resolved_variant_label) {
          inPlaceFoldStmts.push(
            env.DB.prepare(
              `UPDATE game_releases
               SET variants = COALESCE(variants, ?)
               WHERE game_id = ?`,
            ).bind(canonicalMeta.resolved_variant_label, game.stable_id),
          );
        }
        await env.DB.batch(inPlaceFoldStmts);
        foldedVersionParentCount++;
        continue;
      }
    }

    const nextCollections = fresh?.collections ?? game.collections ?? null;
    const nextFranchises = fresh?.franchises ?? game.franchises ?? null;
    const effectiveBaseMetaJson = (() => {
      if (!fresh?.metadataJson) return game.metadata_json ?? null;
      try {
        const prevObj = game.metadata_json
          ? (JSON.parse(game.metadata_json) as Record<string, unknown>)
          : {};
        const freshObj = JSON.parse(fresh.metadataJson) as Record<
          string,
          unknown
        >;
        return JSON.stringify({ ...prevObj, ...freshObj });
      } catch {
        return fresh.metadataJson;
      }
    })();
    const legacyMeta = parseGameMetadataOnce(game.metadata_json);
    const nextVersionParentIgdbId =
      vpClass?.classification === 'followup'
        ? vpClass.parentIgdbId
        : fresh?.rawItem
          ? null
          : (game.version_parent_igdb_id ??
            legacyMeta?.version_parent_igdb_id ??
            null);
    const nextVersionTitle =
      vpClass?.classification === 'followup'
        ? (vpClass.editionTitle ?? null)
        : fresh?.rawItem
          ? null
          : (game.version_title ?? legacyMeta?.version_title ?? null);
    const effectiveFreshMetadataJson =
      vpClass?.classification === 'followup'
        ? mergeMetadataJsonFields(effectiveBaseMetaJson, {
            versionParentIgdbId: vpClass.parentIgdbId,
            versionTitle: vpClass.editionTitle,
            collectionsList: fresh?.collectionsList ?? null,
            franchisesList: fresh?.franchisesList ?? null,
            gameType: fresh?.gameType ?? null,
            igdbVersionParentId: fresh?.igdbVersionParentId ?? null,
          })
        : fresh?.rawItem
          ? mergeMetadataJsonFields(effectiveBaseMetaJson, {
              clearVersionParent: true,
              collectionsList: fresh?.collectionsList ?? null,
              franchisesList: fresh?.franchisesList ?? null,
              gameType: fresh?.gameType ?? null,
              igdbVersionParentId: fresh?.igdbVersionParentId ?? null,
            })
          : effectiveBaseMetaJson;
    const nextCanonicalSeries = computeGameCanonicalSeries({
      title: game.title,
      collections: nextCollections || undefined,
      franchises: nextFranchises || undefined,
      collectionsList: fresh?.collectionsList,
      franchisesList: fresh?.franchisesList,
      metadata_json: effectiveFreshMetadataJson,
    });
    const hasLocalCover = Boolean(
      game.image_url && game.image_url.startsWith('/covers/'),
    );
    const hasLocalImagePath = Boolean(
      game.image_url && game.image_url.startsWith('/'),
    );
    const nextSummary = hasLocalCover
      ? (game.summary ?? fresh?.summary ?? null)
      : (fresh?.summary ?? game.summary ?? null);
    const nextImageUrl = hasLocalImagePath
      ? game.image_url!
      : (fresh?.imageUrl ?? game.image_url ?? null);
    const nextGenres = hasLocalCover
      ? (game.genres ?? fresh?.genres ?? null)
      : (fresh?.genres ?? game.genres ?? null);
    const nextIgdbUrl = fresh?.igdbUrl ?? game.igdb_url ?? null;

    const metadataChanged =
      effectiveFreshMetadataJson !== (game.metadata_json ?? null);
    const versionParentChanged =
      nextVersionParentIgdbId !== (game.version_parent_igdb_id ?? null) ||
      nextVersionTitle !== (game.version_title ?? null);
    const seriesChanged =
      nextCollections !== (game.collections ?? null) ||
      nextFranchises !== (game.franchises ?? null) ||
      nextCanonicalSeries !== (game.canonical_series ?? null);
    const profileFieldsChanged =
      nextSummary !== (game.summary ?? null) ||
      nextImageUrl !== (game.image_url ?? null) ||
      nextGenres !== (game.genres ?? null) ||
      nextIgdbUrl !== (game.igdb_url ?? null);

    const wasTrackable = isSeriesTrackable({
      title: game.title,
      collections: game.collections,
      franchises: game.franchises,
      metadata_json: game.metadata_json ?? null,
    });

    if (
      (seriesChanged || options?.forceSelfHeal) &&
      nextCanonicalSeries &&
      isSeriesTrackable({
        title: game.title,
        collections: nextCollections,
        franchises: nextFranchises,
        collectionsList: fresh?.collectionsList,
        franchisesList: fresh?.franchisesList,
        metadata_json: effectiveFreshMetadataJson,
      })
    ) {
      trackableCandidates.push({
        stableId: game.stable_id,
        gameSlug: game.id,
        title: game.title,
        platformId: game.platform_id,
        canonicalSeries: nextCanonicalSeries,
        seriesTrackable: true,
        wasSeriesTrackable: wasTrackable,
      });
    }

    if (
      fresh &&
      (fresh.firstReleaseDate != null ||
        fresh.releaseDates.length > 0 ||
        fresh.gameLocalizations.length > 0)
    ) {
      dateBackfillCandidates.push({
        stableId: game.stable_id,
        platformId: game.platform_id,
        fallbackRegion: game.region ?? null,
        firstReleaseDate: fresh.firstReleaseDate,
        releaseDates: fresh.releaseDates,
        gameLocalizations: fresh.gameLocalizations,
        gameImageUrl: nextImageUrl ?? null,
      });
    }

    if (
      seriesChanged ||
      metadataChanged ||
      versionParentChanged ||
      profileFieldsChanged
    ) {
      gameUpdateStatements.push(
        env.DB.prepare(
          `UPDATE games
           SET collections = ?,
               franchises = ?,
               canonical_series = ?,
               version_parent_igdb_id = ?,
               version_title = ?,
               metadata_json = ?,
               summary = ?,
               image_url = ?,
               genres = ?,
               igdb_url = ?
           WHERE stable_id = ?`,
        ).bind(
          nextCollections,
          nextFranchises,
          nextCanonicalSeries,
          nextVersionParentIgdbId,
          nextVersionTitle,
          effectiveFreshMetadataJson,
          nextSummary,
          nextImageUrl,
          nextGenres,
          nextIgdbUrl,
          game.stable_id,
        ),
      );
    }
  }

  // Persist game metadata/canonical_series updates before rule promotion and healing
  // so sibling queries read the refreshed canonical series.
  const gameUpdatesCount = gameUpdateStatements.length;
  if (gameUpdateStatements.length > 0) {
    const CHUNK_SIZE = 100;
    for (let i = 0; i < gameUpdateStatements.length; i += CHUNK_SIZE) {
      await env.DB.batch(gameUpdateStatements.slice(i, i + CHUNK_SIZE));
    }
  }

  // Passively backfill missing game_releases.release_date values using the already-fetched
  // IGDB response (0 extra IGDB subrequests; touches only rows with release_date IS NULL).
  const releaseDateUpdatesCount = await backfillMissingReleaseDatesForGames(
    env,
    dateBackfillCandidates,
  );

  // Rolling self-healing: promote newly-sequelized owned standalone games first,
  // then evaluate active user_tracking_rules for unowned trackable games in this batch.
  const selfHealedRulesCount = await healNewlyTrackableGames(
    env,
    trackableCandidates,
  );

  // Advance the persistent cursor
  const nextOffset = isEndOfTable
    ? 0
    : batchGames[batchGames.length - 1].stable_id;

  const updatedRollingStats = {
    refreshedTotal: prevRollingStats.refreshedTotal + igdbFreshMap.size,
    updatedTotal: prevRollingStats.updatedTotal + gameUpdatesCount,
    selfHealedRulesTotal:
      prevRollingStats.selfHealedRulesTotal + selfHealedRulesCount,
    lastRunAt: new Date().toISOString(),
  };

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('igdb_sync_offset', ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(String(nextOffset)),
    env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('igdb_rolling_stats', ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    ).bind(JSON.stringify(updatedRollingStats)),
  ]);
  if (
    gameUpdatesCount > 0 ||
    selfHealedRulesCount > 0 ||
    releaseDateUpdatesCount > 0 ||
    foldedVersionParentCount > 0
  ) {
    if (
      gameUpdatesCount > 0 ||
      releaseDateUpdatesCount > 0 ||
      foldedVersionParentCount > 0
    ) {
      await markCatalogChunksDirty(env);
    }
    await markDbDirty(env);
  }

  return {
    refreshedIgdbCount: igdbFreshMap.size,
    updatedGamesCount: gameUpdatesCount + foldedVersionParentCount + 1,
    selfHealedRulesCount,
    updatedReleaseDatesCount: releaseDateUpdatesCount,
    cursorOffset: nextOffset,
  };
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

export interface IgdbVersionParentInfo {
  id?: number;
  name?: string;
  url?: string;
  summary?: string;
  cover?: { image_id?: string; url?: string };
  genres?: Array<{ name: string }>;
  collections?: Array<{ name: string }>;
  franchises?: Array<{ name: string }>;
  platforms?: Array<number | { id: number }>;
  category?: number;
  game_type?: number;
  first_release_date?: number | string | null;
  release_dates?: IgdbReleaseDateEntry[];
  alternative_names?: Array<{ name: string; comment?: string }>;
  game_localizations?: IgdbLocalizationEntry[];
  dlcs?: number[];
  expansions?: number[];
  standalone_expansions?: number[];
}

export interface IgdbGameMeta {
  igdb_id: number;
  name: string | null;
  igdb_url: string | null;
  image_url: string | null;
  summary: string | null;
  genres: string | null;
  collections: string | null;
  franchises: string | null;
  collections_list?: string[];
  franchises_list?: string[];
  first_release_date: number | string | null;
  release_dates: IgdbReleaseDateEntry[];
  game_localizations?: IgdbLocalizationEntry[];
  metadata_json: string | null;
  game_type?: number | null;
  igdb_version_parent_id?: number | null;
  resolved_variant_label?: string | null;
  version_parent_igdb_id?: number | null;
  version_title?: string | null;
}

export interface IgdbSearchCandidate {
  id: number;
  name?: string;
  url?: string;
  summary?: string;
  first_release_date?: number | string | null;
  category?: number;
  game_type?: number;
  cover?: { image_id?: string; url?: string };
  version_parent?: IgdbVersionParentInfo | number | null;
  genres?: Array<{ name: string }>;
  collections?: Array<{ name: string }>;
  franchises?: Array<{ name: string }>;
  platforms?: Array<number | { id: number }>;
  alternative_names?: Array<{ name: string; comment?: string }>;
  game_localizations?: IgdbLocalizationEntry[];
  release_dates?: IgdbReleaseDateEntry[];
  remasters?: Array<number | IgdbRelatedEditionRef>;
  expanded_games?: Array<number | IgdbRelatedEditionRef>;
  ports?: Array<number | IgdbRelatedEditionRef>;
  dlcs?: number[];
  expansions?: number[];
  standalone_expansions?: number[];
}

export interface VersionParentMediaContext {
  sharesSingleBaseMedia?: boolean;
  hasDivergentPhysicalMedia?: boolean;
}

// Safe regex boundary: matches upstream voucher / Code-in-a-Box storefront and Switch revision
// labels (`code in a box`, `download code only`) that carry no physical game ROM.
const IGDB_VP_VOUCHER_OR_CIAB_RE =
  /\b(?:code[\s-]+in[\s-]+(?:a[\s-]+)?box|download\s+code\s+only)\b|\bno\s+(?:game|disc|cart(?:ridge)?)\s+(?:included|inside)\b/i;

function parseIgdbTimestampSeconds(
  value: number | string | null | undefined,
): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return null;
}

function resolveEarliestIgdbReleaseTimestampSeconds(
  firstReleaseDate: number | string | null | undefined,
  releaseDates: IgdbReleaseDateEntry[] | undefined,
  targetIgdbPlatformIds?: number | number[] | null,
): number | null {
  const allowedIds =
    targetIgdbPlatformIds == null
      ? null
      : Array.isArray(targetIgdbPlatformIds)
        ? targetIgdbPlatformIds.filter((n) => Number.isFinite(n) && n > 0)
        : targetIgdbPlatformIds > 0
          ? [targetIgdbPlatformIds]
          : null;
  let earliestPlatTs: number | null = null;
  for (const rd of releaseDates || []) {
    const rdPlat =
      typeof rd.platform === 'object' && rd.platform !== null
        ? Number(rd.platform.id)
        : Number(rd.platform);
    if (allowedIds && allowedIds.length > 0 && !allowedIds.includes(rdPlat)) {
      continue;
    }
    const ts = parseIgdbTimestampSeconds(rd.date);
    if (ts !== null && (earliestPlatTs === null || ts < earliestPlatTs)) {
      earliestPlatTs = ts;
    }
  }
  if (earliestPlatTs !== null) return earliestPlatTs;
  return parseIgdbTimestampSeconds(firstReleaseDate);
}

function extractVersionEditionLabel(
  childName: string | null | undefined,
  parentName: string | null | undefined,
): string | null {
  // Safe regex boundary: collapses whitespace runs in IGDB child/parent game names.
  const cleanChild = (childName || '').replace(/\s+/g, ' ').trim();
  if (!cleanChild) return null;
  // Safe regex boundary: collapses whitespace runs in IGDB version_parent.name.
  const cleanParent = (parentName || '').replace(/\s+/g, ' ').trim();
  if (
    cleanParent &&
    cleanChild.length > cleanParent.length &&
    cleanChild.toLowerCase().startsWith(cleanParent.toLowerCase())
  ) {
    // Safe regex boundary: strips leading separator punctuation after peeling version_parent prefix.
    const rest = cleanChild
      .slice(cleanParent.length)
      .replace(/^[\s:\-–—/|]+/, '')
      .trim();
    if (rest.length >= 2) return rest;
  }
  const extracted = extractPhysicalEditionForVariant(cleanChild).edition;
  return extracted || cleanChild;
}

export function classifyIgdbVersionParentEdition(
  candidate: {
    id: number;
    name?: string | null;
    category?: number;
    game_type?: number;
    first_release_date?: number | string | null;
    release_dates?: IgdbReleaseDateEntry[];
    dlcs?: number[];
    expansions?: number[];
    standalone_expansions?: number[];
    version_parent?: IgdbVersionParentInfo | number | null;
  },
  targetIgdbPlatformIds?: number | number[] | null,
  mediaContext?: VersionParentMediaContext,
): {
  classification: 'packaging' | 'followup';
  parentIgdbId: number;
  parentName: string;
  parent: IgdbVersionParentInfo;
  editionTitle: string | null;
} | null {
  const vp =
    typeof candidate.version_parent === 'object' &&
    candidate.version_parent !== null
      ? candidate.version_parent
      : null;
  if (!vp || !vp.id || !Number.isFinite(Number(vp.id)) || Number(vp.id) <= 0) {
    return null;
  }
  const parentIgdbId = Number(vp.id);
  if (parentIgdbId === Number(candidate.id)) return null;
  const parentName = (vp.name || '').trim();
  if (!parentName) return null;

  const vpPlatforms = extractIgdbPlatformIds(vp.platforms);
  if (vpPlatforms.length === 0) return null;
  if (targetIgdbPlatformIds != null) {
    const allowedIds = Array.isArray(targetIgdbPlatformIds)
      ? targetIgdbPlatformIds.filter((n) => Number.isFinite(n) && n > 0)
      : targetIgdbPlatformIds > 0
        ? [targetIgdbPlatformIds]
        : [];
    if (
      allowedIds.length > 0 &&
      !allowedIds.some((pid) => vpPlatforms.includes(pid))
    ) {
      return null;
    }
  }

  const parentNorm = normalizeTitleForMatching(parentName);
  const candName = (candidate.name || '').trim();
  const isEditionOfVersionParent = generateEditionSplitCandidates(
    candName,
  ).some(
    (s) =>
      s.kind !== 'plus' && normalizeTitleForMatching(s.base) === parentNorm,
  );
  if (
    !isEditionOfVersionParent &&
    parseComboCartConstituentTitles(candName).length >= 2
  ) {
    return null;
  }
  const editionTitle = extractVersionEditionLabel(candidate.name, parentName);
  const combinedLabel = `${candidate.name || ''} ${editionTitle || ''}`;

  // Step 1: Voucher-only / Code-in-a-Box editions share base media (or no physical game cart) -> Category A
  if (IGDB_VP_VOUCHER_OR_CIAB_RE.test(combinedLabel)) {
    return {
      classification: 'packaging',
      parentIgdbId,
      parentName,
      parent: vp,
      editionTitle,
    };
  }

  // Step 2: Complete-source physical media identity (same single disc/ROM vs divergent media)
  if (
    mediaContext?.sharesSingleBaseMedia &&
    !mediaContext.hasDivergentPhysicalMedia
  ) {
    return {
      classification: 'packaging',
      parentIgdbId,
      parentName,
      parent: vp,
      editionTitle,
    };
  }
  if (mediaContext?.hasDivergentPhysicalMedia) {
    return {
      classification: 'followup',
      parentIgdbId,
      parentName,
      parent: vp,
      editionTitle,
    };
  }

  // Step 3: IGDB structural causality — Expanded Game (game_type 9) or >=90d post-DLC/expansion edition
  const childKind = Number(candidate.game_type ?? candidate.category ?? 0);
  const childTs = resolveEarliestIgdbReleaseTimestampSeconds(
    candidate.first_release_date,
    candidate.release_dates,
    targetIgdbPlatformIds,
  );
  const parentTs = resolveEarliestIgdbReleaseTimestampSeconds(
    vp.first_release_date,
    vp.release_dates,
    targetIgdbPlatformIds,
  );
  const daysAfterParent =
    childTs !== null && parentTs !== null ? (childTs - parentTs) / 86400 : null;
  const parentHasPostLaunchAddons =
    (vp.dlcs?.length ?? 0) > 0 ||
    (vp.expansions?.length ?? 0) > 0 ||
    (vp.standalone_expansions?.length ?? 0) > 0;
  const hasPostLaunchDelta = daysAfterParent !== null && daysAfterParent >= 90;
  const isFollowUp =
    childKind === 9 ||
    (hasPostLaunchDelta &&
      (parentHasPostLaunchAddons ||
        childKind === 3 ||
        childKind === 8 ||
        childKind === 10 ||
        childKind === 11));
  const classification: 'packaging' | 'followup' = isFollowUp
    ? 'followup'
    : 'packaging';

  return {
    classification,
    parentIgdbId,
    parentName,
    parent: vp,
    editionTitle,
  };
}

export function mergeMetadataJsonFields(
  baseMetadataJson: string | null | undefined,
  updates: {
    versionParentIgdbId?: number | null;
    versionTitle?: string | null;
    clearVersionParent?: boolean;
    collectionsList?: readonly string[] | null;
    franchisesList?: readonly string[] | null;
    constituentGames?: unknown[] | null;
    gameType?: number | null;
    igdbVersionParentId?: number | null;
  },
): string | null {
  let obj: Record<string, unknown> = {};
  if (baseMetadataJson) {
    try {
      const parsed = JSON.parse(baseMetadataJson) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = { ...parsed };
      }
    } catch {
      // Fall back to fresh metadata object
    }
  }
  if (updates.clearVersionParent) {
    delete obj['version_parent_igdb_id'];
    delete obj['version_title'];
  } else if (
    updates.versionParentIgdbId != null &&
    Number.isFinite(updates.versionParentIgdbId) &&
    updates.versionParentIgdbId > 0
  ) {
    obj['version_parent_igdb_id'] = updates.versionParentIgdbId;
    if (updates.versionTitle && updates.versionTitle.trim()) {
      obj['version_title'] = updates.versionTitle.trim();
    }
  }
  if (updates.collectionsList && updates.collectionsList.length > 0) {
    obj['collections_list'] = Array.from(updates.collectionsList);
  }
  if (updates.franchisesList && updates.franchisesList.length > 0) {
    obj['franchises_list'] = Array.from(updates.franchisesList);
  }
  if (updates.constituentGames && updates.constituentGames.length > 0) {
    obj['constituent_games'] = updates.constituentGames;
  }
  if (updates.gameType != null && Number.isFinite(updates.gameType)) {
    obj['game_type'] = Number(updates.gameType);
  }
  if (
    updates.igdbVersionParentId != null &&
    Number.isFinite(updates.igdbVersionParentId) &&
    updates.igdbVersionParentId > 0
  ) {
    obj['igdb_version_parent_id'] = Number(updates.igdbVersionParentId);
  }
  return Object.keys(obj).length > 0 ? JSON.stringify(obj) : null;
}

export function mergeMetadataJsonWithVersionParent(
  baseMetadataJson: string | null | undefined,
  parentIgdbId: number,
  versionTitle: string | null | undefined,
): string {
  return (
    mergeMetadataJsonFields(baseMetadataJson, {
      versionParentIgdbId: parentIgdbId,
      versionTitle,
    }) || '{}'
  );
}

const IGDB_VERSION_PARENT_SELECT_FIELDS =
  'version_parent.id, version_parent.name, version_parent.url, version_parent.summary, version_parent.genres.name, version_parent.collections.name, version_parent.franchises.name, version_parent.platforms, version_parent.category, version_parent.game_type, version_parent.alternative_names.name, version_parent.alternative_names.comment, version_parent.game_localizations.name, version_parent.game_localizations.region, version_parent.game_localizations.region.name, version_parent.game_localizations.region.identifier, version_parent.game_localizations.cover.image_id, version_parent.cover.image_id, version_parent.cover.url, version_parent.first_release_date, version_parent.release_dates.platform, version_parent.release_dates.region, version_parent.release_dates.release_region, version_parent.release_dates.date, version_parent.dlcs, version_parent.expansions, version_parent.standalone_expansions';

const IGDB_MULTIQUERY_MAX = 10;

const IGDB_SEARCH_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'in',
  'of',
  'for',
  'with',
  'on',
  'at',
  'to',
  'by',
  'or',
  'from',
  'version',
  'edition',
  'vs',
  'vol',
  'volume',
  'featuring',
  'ft',
  'presents',
  'disney',
  'sega',
  'nintendo',
  'sony',
  'microsoft',
  'capcom',
  'konami',
  'namco',
  'square',
  'enix',
  'atari',
  'ubisoft',
  'ea',
  'marvel',
  'sid',
  'meier',
  'meiers',
  'tom',
  'clancy',
  'clancys',
  'lego',
  'nickelodeon',
  'lara',
  'croft',
  'walt',
  'pictures',
  'dreamworks',
  'hedgehog',
  'ds',
  'gba',
  'gbc',
  'n64',
  'nes',
  'snes',
  'ps3',
  'ps2',
  'ps1',
  'wii',
  'xbox',
  '3ds',
  'ps4',
  'ps5',
  'psvr',
  'psvr2',
  'nsw',
  'nsw2',
]);

function sanitizeIgdbSearchTerm(title: string): string {
  // Safe regex boundary: escapes/strips Apicalypse search delimiter characters (quotes, backslashes, newlines, braces, semicolons).
  return (title || '')
    .replace(/["\\]/g, '')
    .replace(/[\r\n;{}]/g, ' ')
    .trim();
}

// Safe regex boundary: strips only trailing Roman/Arabic sequel tokens when generating IGDB
// substring query terms; downstream strict candidate selection verifies exact sequel parity.
const INTERCHANGEABLE_FIRST_NUMERAL_RE = /^(?:1|i)$/i;
const INTERCHANGEABLE_SMALL_NUMERAL_RE = /^(?:[2-4]|ii|iii|iv)$/i;

/**
 * Extracts up to 4 longest significant alphanumeric tokens for IGDB `multiquery`
 * substring predicates so DAT punctuation differences (like `" - "` vs `":"`),
 * stripped edition/retail wrappers, dual-region ` ~ ` splits, and Roman/Arabic
 * sequel numerals still match upstream IGDB entries.
 */
export function buildIgdbSearchTokens(title: string): string[] {
  const rawLookup = cleanTitleForIgdbLookup(title || '') || title || '';
  // Safe regex boundary: splits dual-region ROM titles on standardized Redump/No-Intro " ~ " delimiter.
  const halves = rawLookup
    .split(/\s+~\s+/)
    .map((h) => h.trim())
    .filter(Boolean);
  const preferredHalf =
    halves.length > 1
      ? // Safe regex boundary: prefers secondary English Latin-letter half over first transliterated half when querying IGDB.
        halves.find((h, idx) => idx > 0 && /[a-z]/i.test(h)) || halves[0]
      : halves[0] || rawLookup;
  const wrapperStripped =
    stripIgdbEditionWrapper(preferredHalf) || preferredHalf;

  // Safe regex boundary: normalizes apostrophes/possessives and strips Apicalypse quotes/backslashes prior to Unicode token extraction.
  const cleaned = wrapperStripped
    .replace(/[\u2018\u2019\u201B\u2032`]/g, "'")
    .replace(/'s\b/gi, '')
    .replace(/["\\]/g, '');
  // Safe regex boundary: extracts Unicode letter/number tokens for Apicalypse substring clauses.
  const raw = cleaned.match(/[\p{L}\p{N}]+/gu) || [];
  const filtered = raw.filter(
    (t) =>
      // Safe regex boundary: keeps single-character Unicode numeral tokens alongside multi-char words.
      (t.length >= 2 || /^\p{N}$/u.test(t)) &&
      !IGDB_SEARCH_STOPWORDS.has(t.toLowerCase()),
  );
  let pool = filtered.length > 0 ? filtered : raw.filter((t) => t.length >= 1);

  // Drop interchangeable sequel numerals ('1'/'I' when >=2 non-numeral tokens remain,
  // or small '2'-'4'/'II'-'IV' when >=3 non-numeral tokens remain) so Roman vs Arabic
  // differences don't block IGDB substring search, while keeping two-digit sports years ('06').
  const nonNumeralCount = pool.filter(
    (t) =>
      !INTERCHANGEABLE_FIRST_NUMERAL_RE.test(t) &&
      !INTERCHANGEABLE_SMALL_NUMERAL_RE.test(t) &&
      // Safe regex boundary: checks purely ASCII digit token when counting non-numeral query words.
      !/^\d+$/.test(t),
  ).length;
  if (nonNumeralCount >= 2) {
    const withoutInterchangeable = pool.filter((t) => {
      if (INTERCHANGEABLE_FIRST_NUMERAL_RE.test(t)) return false;
      if (nonNumeralCount >= 3 && INTERCHANGEABLE_SMALL_NUMERAL_RE.test(t)) {
        return false;
      }
      return true;
    });
    if (withoutInterchangeable.length > 0) {
      pool = withoutInterchangeable;
    }
  }

  if (pool.length === 0) {
    pool = [sanitizeIgdbSearchTerm(title)].filter(Boolean);
  }
  const uniq: string[] = [];
  const seen = new Set<string>();
  for (const t of pool) {
    const key = t.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      uniq.push(t);
    }
  }
  uniq.sort((a, b) => b.length - a.length);
  return uniq.slice(0, 4);
}

const NON_MAINLINE_IGDB_CATEGORIES = new Set<number>([1, 2, 5, 6, 7, 13, 14]);
const MODERN_BOUTIQUE_IGDB_PLATFORMS = new Set<number>([
  48, 49, 130, 167, 169, 508,
]);
// Safe regex boundary: structural tie-in/episodic subtitle pattern (e.g. "The Video Game",
// "A Telltale Games Series") strictly gated by single-match IGDB platform ambiguity rejection.
const STRUCTURAL_TIEIN_OR_EPISODIC_SUBTITLE_RE =
  /^(?:the\s+(?:official\s+)?(?:video\s*)?game(?:\s+of\b.*)?|(?:a|the)\s+telltale(?:\s+games)?\s+series|the\s+complete\s+(?:first\s+season|adventure)|(?:the\s+)?complete\s+season)$/i;

function isMainlineOrRemasterCandidate(c: IgdbSearchCandidate): boolean {
  if (
    c.game_type != null &&
    NON_MAINLINE_IGDB_CATEGORIES.has(Number(c.game_type))
  ) {
    return false;
  }
  if (
    c.category != null &&
    NON_MAINLINE_IGDB_CATEGORIES.has(Number(c.category))
  ) {
    return false;
  }
  return true;
}

function splitTitlePrefixAndSubtitle(
  title: string,
): { prefix: string; subtitle: string } | null {
  // Safe regex boundary: splits Title: Subtitle or Title - Subtitle at first colon/dash delimiter.
  const m = (title || '')
    .trim()
    .match(/^([^:–—-]+?)\s*(?::|\s+[-–—]\s+)\s*(.+)$/);
  if (!m) return null;
  return { prefix: m[1].trim(), subtitle: m[2].trim() };
}

function splitTrailingSubtitle(
  title: string,
): { prefix: string; subtitle: string } | null {
  const trimmed = (title || '').trim();
  // Safe regex boundary: scans trailing colon delimiters to isolate rightmost subtitle clause.
  const colonMatches = Array.from(trimmed.matchAll(/\s*:\s+/g));
  // Safe regex boundary: scans spaced dash delimiters to isolate rightmost subtitle clause.
  const dashMatches = Array.from(trimmed.matchAll(/\s+[-–—]\s+/g));
  let bestIdx = -1;
  let bestLen = 0;
  for (const m of [...colonMatches, ...dashMatches]) {
    if (m.index !== undefined && m.index > bestIdx) {
      bestIdx = m.index;
      bestLen = m[0].length;
    }
  }
  if (bestIdx <= 0) return null;
  const prefix = trimmed.slice(0, bestIdx).trim();
  const subtitle = trimmed.slice(bestIdx + bestLen).trim();
  if (!prefix || !subtitle) return null;
  return { prefix, subtitle };
}

function extractBenignPrefixCandidates(title: string): string[] {
  const prefixes: string[] = [];
  let cur = (title || '').trim();
  for (let i = 0; i < 3; i++) {
    const split = splitTrailingSubtitle(cur);
    if (
      !split ||
      !STRUCTURAL_TIEIN_OR_EPISODIC_SUBTITLE_RE.test(split.subtitle)
    ) {
      break;
    }
    prefixes.push(split.prefix);
    cur = split.prefix;
  }
  return prefixes;
}

function hasDistinctiveShortTitle(title: string): boolean {
  const trimmed = (title || '').trim();
  // Safe regex boundary: splits whitespace tokens to ensure benign prefix fallback is not a bare 1-word stem.
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return true;
  return trimmed.length >= 5 && extractTitleSequelSignature(trimmed).length > 0;
}

/**
 * 3-tier strict IGDB candidate selector with sequel-parity and ambiguity rejection:
 *  - Tier 1: Exact normalized match (across cleaned, base-edition, swapped, and split variants)
 *            with primary name > alternative > localized precedence and native remaster upgrade.
 *  - Tier 2: Unique non-DLC native remaster / port / edition wrapper on `igdbPlatformId`.
 *  - Tier 3: Unique non-DLC benign-subtitle or longer-query-prefix match on `igdbPlatformId`.
 * Any ambiguity (>1 match in Tier 2 or Tier 3), short single-word alias collision,
 * or sequel mismatch is rejected (`null`).
 */
export function selectStrictIgdbMatch(
  candidates: IgdbSearchCandidate[],
  normalizedTitle: string,
  igdbPlatformId: number,
  options?: {
    platformLaunchDate?: string | null;
    hasBaseCanonicalRelease?: boolean;
    rawTitle?: string;
    companionPlatformIds?: number[];
  },
): IgdbSearchCandidate | null {
  if (!normalizedTitle) return null;
  const companionIds = new Set(
    options?.companionPlatformIds && options.companionPlatformIds.length > 0
      ? options.companionPlatformIds
      : getIgdbCompanionPlatformIds(igdbPlatformId),
  );
  const onPlatform = (candidates || []).filter((c) =>
    extractIgdbPlatformIds(c.platforms).some((pid) => companionIds.has(pid)),
  );
  if (onPlatform.length === 0) return null;

  const isModernPlatform = Array.from(companionIds).some((pid) =>
    MODERN_BOUTIQUE_IGDB_PLATFORMS.has(pid),
  );
  const rawTitle = options?.rawTitle?.trim() || '';
  const variantObjs = rawTitle
    ? buildDetailedIgdbMatchVariants(rawTitle, {
        allowBareSpecial: isModernPlatform,
        splitSlashAliases: companionIds.has(80),
      })
    : [];
  const variantMeta = variantObjs.map((v) => ({
    raw: v.title,
    isTildeHalf: v.isTildeHalf,
    // Safe regex boundary: counts whitespace-delimited words in variant title for Tier 3 prefix length guard.
    wordCount: v.title.split(/\s+/).filter(Boolean).length,
    strictNorm: normalizeTitleForMatching(v.title),
    igdbNorm: normalizeForIgdbMatch(v.title),
    sequelSig: extractTitleSequelSignature(v.title).join(','),
  }));
  const fallbackRawEntry = {
    raw: rawTitle,
    isTildeHalf: false,
    // Safe regex boundary: counts whitespace-delimited words in raw title for Tier 3 prefix length guard.
    wordCount: rawTitle.split(/\s+/).filter(Boolean).length,
    strictNorm: normalizedTitle,
    igdbNorm: rawTitle ? normalizeForIgdbMatch(rawTitle) : normalizedTitle,
    sequelSig: rawTitle ? extractTitleSequelSignature(rawTitle).join(',') : '',
  };
  const allEntries = variantMeta.length > 0 ? variantMeta : [fallbackRawEntry];

  const primaryExactEntry =
    variantMeta.length > 0 ? variantMeta[0] : fallbackRawEntry;
  const matchesEntryList = (
    candStr: string,
    entries: typeof allEntries,
    isPrimaryField: boolean,
  ): boolean => {
    if (!candStr) return false;
    const candStrict = normalizeTitleForMatching(candStr);
    const candIgdb = normalizeForIgdbMatch(candStr);
    const candSeq = rawTitle
      ? extractTitleSequelSignature(candStr).join(',')
      : '';
    return entries.some((entry) => {
      if (rawTitle && candSeq !== entry.sequelSig) return false;
      // Single-word regional ` ~ ` split halves (e.g. "Capture") cannot match vague
      // third-party alternative/localized names such as Wall-Defender's French alias.
      if (!isPrimaryField && entry.isTildeHalf && entry.wordCount < 2) {
        return false;
      }
      if (rawTitle) {
        return Boolean(entry.igdbNorm && candIgdb === entry.igdbNorm);
      }
      return Boolean(
        (entry.strictNorm && candStrict === entry.strictNorm) ||
        (entry.igdbNorm && candIgdb === entry.igdbNorm),
      );
    });
  };

  const resolveTier1ForEntries = (
    entries: typeof allEntries,
  ): IgdbSearchCandidate | null => {
    const matchesPrimaryName = (c: IgdbSearchCandidate) =>
      matchesEntryList(c.name || '', entries, true);
    const matchesAlternativeName = (c: IgdbSearchCandidate) =>
      (c.alternative_names || []).some((a) =>
        matchesEntryList(a.name || '', entries, false),
      );
    const matchesLocalized = (c: IgdbSearchCandidate) =>
      (c.game_localizations || []).some((l) =>
        matchesEntryList(l.name || '', entries, false),
      );

    const exactMatches = onPlatform.filter(
      (c) =>
        matchesPrimaryName(c) ||
        matchesAlternativeName(c) ||
        matchesLocalized(c),
    );
    if (exactMatches.length === 0) return null;

    const entryNormSet = new Set(
      entries
        .flatMap((e) => (rawTitle ? [e.igdbNorm] : [e.strictNorm, e.igdbNorm]))
        .filter(Boolean),
    );
    for (const match of exactMatches) {
      const relatedIds = new Set<number>(
        [
          ...(match.remasters || []),
          ...(match.expanded_games || []),
          ...(match.ports || []),
        ]
          .map((r) => (typeof r === 'number' ? r : r?.id))
          .filter(
            (id): id is number => typeof id === 'number' && id !== match.id,
          ),
      );
      const launchFloor = toIsoDateFromIgdbValue(options?.platformLaunchDate);
      const firstRelIso = toIsoDateFromIgdbValue(match.first_release_date);
      const predatesLaunch = Boolean(
        launchFloor && firstRelIso && firstRelIso < launchFloor,
      );

      if (
        !options?.hasBaseCanonicalRelease &&
        (predatesLaunch || relatedIds.size > 0)
      ) {
        const relatedCandidate = onPlatform.find((c) => {
          if (c.id === match.id) return false;
          const cNorm = normalizeTitleForMatching(c.name || '');
          const cIgdb = normalizeForIgdbMatch(c.name || '');
          if (relatedIds.has(c.id)) {
            if (entryNormSet.has(cNorm) || entryNormSet.has(cIgdb)) return true;
            if (
              predatesLaunch &&
              Array.from(entryNormSet).some((n) => cNorm === `${n}remastered`)
            ) {
              return true;
            }
          }
          if (
            predatesLaunch &&
            Array.from(entryNormSet).some((n) => cNorm === `${n}remastered`)
          ) {
            return true;
          }
          return false;
        });
        if (relatedCandidate) {
          return relatedCandidate;
        }
      }
    }

    const byName = onPlatform.find(matchesPrimaryName);
    if (byName) return byName;
    const byAlternative = onPlatform.find(matchesAlternativeName);
    if (byAlternative) return byAlternative;
    return onPlatform.find(matchesLocalized) || null;
  };

  // Tier 1a: Exact unstripped match first (preserves distinct editions when IGDB has them)
  const exactUnstripped = resolveTier1ForEntries([primaryExactEntry]);
  if (exactUnstripped) return exactUnstripped;

  // Tier 1b: Exact match across cleaned/edition-stripped/swapped/split variants
  if (allEntries.length > 1) {
    const exactVariant = resolveTier1ForEntries(allEntries.slice(1));
    if (exactVariant) return exactVariant;
  }

  // Tier 2: Unique non-DLC native remaster / port / edition wrapper on platform
  const mainlineOnPlatform = onPlatform.filter(isMainlineOrRemasterCandidate);
  const tier2Matches = mainlineOnPlatform.filter((c) => {
    const candNames: Array<{ str: string; isPrimary: boolean }> = [
      { str: c.name || '', isPrimary: true },
      ...(c.alternative_names || []).map((a) => ({
        str: a.name || '',
        isPrimary: false,
      })),
      ...(c.game_localizations || []).map((l) => ({
        str: l.name || '',
        isPrimary: false,
      })),
    ].filter((n) => Boolean(n.str));
    return candNames.some(({ str: candStr, isPrimary }) => {
      const stripped = stripIgdbEditionWrapper(candStr, {
        allowBareSpecial: true,
      });
      if (!stripped || stripped.toLowerCase() === candStr.toLowerCase()) {
        return false;
      }
      const candSeq = rawTitle
        ? extractTitleSequelSignature(candStr).join(',')
        : '';
      const candStrippedIgdb = normalizeForIgdbMatch(stripped);
      const candStrippedStrict = normalizeTitleForMatching(stripped);
      return allEntries.some((entry) => {
        if (!isPrimary && entry.isTildeHalf && entry.wordCount < 2) {
          return false;
        }
        if (rawTitle && candSeq !== entry.sequelSig) return false;
        if (rawTitle) {
          return Boolean(entry.igdbNorm && candStrippedIgdb === entry.igdbNorm);
        }
        return Boolean(
          (entry.igdbNorm && candStrippedIgdb === entry.igdbNorm) ||
          (entry.strictNorm && candStrippedStrict === entry.strictNorm),
        );
      });
    });
  });

  if (tier2Matches.length === 1) return tier2Matches[0];
  if (tier2Matches.length > 1) return null;

  const collapseTier3EditionDuplicates = (
    cands: IgdbSearchCandidate[],
  ): IgdbSearchCandidate | null => {
    if (cands.length === 1) return cands[0];
    if (cands.length === 0) return null;
    const byBase = new Map<string, IgdbSearchCandidate[]>();
    for (const c of cands) {
      const name = (c.name || '').trim();
      const base =
        stripIgdbEditionWrapper(name, { allowBareSpecial: true }) || name;
      const key = normalizeForIgdbMatch(base);
      if (!key) return null;
      const list = byBase.get(key) || [];
      list.push(c);
      byBase.set(key, list);
    }
    if (byBase.size !== 1) return null;
    const group = Array.from(byBase.values())[0];
    group.sort((a, b) => {
      const aClean = (a.name || '').trim();
      const bClean = (b.name || '').trim();
      const aIsBase =
        stripIgdbEditionWrapper(aClean, { allowBareSpecial: true }) === aClean;
      const bIsBase =
        stripIgdbEditionWrapper(bClean, { allowBareSpecial: true }) === bClean;
      if (aIsBase !== bIsBase) return aIsBase ? -1 : 1;
      if (aClean.length !== bClean.length) return aClean.length - bClean.length;
      return a.id - b.id;
    });
    return group[0];
  };

  // Tier 2b: Unique non-DLC trailing DX / Remaster <-> Remastered wrapper on platform
  // Safe regex boundary: strictly normalizes reissue trailer spelling when matching a unique
  // mainline platform-native IGDB entity.
  const DX_OR_REMASTER_TRAILER_RE =
    /\s*(?:[:\-–—]\s*|\s+)(?:dx|hd\s+remaster(?:ed)?|remaster(?:ed)?)$/i;
  if (tier2Matches.length === 0) {
    const dxMatches = mainlineOnPlatform.filter((c) => {
      const candBase = (c.name || '')
        .trim()
        .replace(DX_OR_REMASTER_TRAILER_RE, '')
        .trim();
      const candSeq = rawTitle
        ? extractTitleSequelSignature(c.name || '').join(',')
        : '';
      const candBaseNorm = normalizeForIgdbMatch(candBase);
      if (!candBaseNorm) return false;
      return allEntries.some((entry) => {
        if (rawTitle && candSeq !== entry.sequelSig) return false;
        const entryNoDx = normalizeForIgdbMatch(
          entry.raw.replace(DX_OR_REMASTER_TRAILER_RE, '').trim(),
        );
        return Boolean(entryNoDx && candBaseNorm === entryNoDx);
      });
    });
    if (dxMatches.length === 1) return dxMatches[0];
  }

  // Tier 2c: Unique non-DLC missing series-prefix or shared-brand trailing subtitle match
  if (tier2Matches.length === 0 && rawTitle) {
    const prefixMatches = mainlineOnPlatform.filter((c) => {
      const candNames = [
        c.name || '',
        ...(c.alternative_names || []).map((a) => a.name || ''),
        ...(c.game_localizations || []).map((l) => l.name || ''),
      ].filter(Boolean);
      const candSeq = extractTitleSequelSignature(c.name || '').join(',');
      return candNames.some((candStr) => {
        const candSplit = splitTitlePrefixAndSubtitle(candStr);
        if (!candSplit || candSplit.prefix.length < 3) return false;
        const suffixIgdb = normalizeForIgdbMatch(candSplit.subtitle);
        if (!suffixIgdb) return false;
        if (
          allEntries.some(
            (entry) =>
              !entry.isTildeHalf &&
              hasDistinctiveShortTitle(entry.raw) &&
              candSeq === entry.sequelSig &&
              entry.igdbNorm === suffixIgdb,
          )
        ) {
          return true;
        }
        // Shared-brand trailing subtitle ("Star Wars Jedi Outcast" -> "Star Wars: Jedi Knight II - Jedi Outcast")
        const trailSplit = splitTrailingSubtitle(candStr);
        if (!trailSplit) return false;
        const brandNorm = normalizeForIgdbMatch(candSplit.prefix);
        const lastNorm = normalizeForIgdbMatch(trailSplit.subtitle);
        // Safe regex boundary: counts whitespace words (>= 2) in shared-brand trailing subtitle.
        const lastWords = trailSplit.subtitle.split(/\s+/).filter(Boolean);
        const lastSeq = extractTitleSequelSignature(trailSplit.subtitle).join(
          ',',
        );
        if (
          brandNorm.length >= 6 &&
          lastNorm.length >= 8 &&
          lastWords.length >= 2
        ) {
          const combinedNorm = `${brandNorm}${lastNorm}`;
          return allEntries.some(
            (entry) =>
              !entry.isTildeHalf &&
              entry.igdbNorm === combinedNorm &&
              entry.sequelSig === lastSeq,
          );
        }
        return false;
      });
    });
    if (prefixMatches.length === 1) return prefixMatches[0];
  }

  // Tier 2d: Unique platform-native remake/remaster/expanded port (game_type/category 8..11)
  if (tier2Matches.length === 0 && rawTitle) {
    const remasterMatches = mainlineOnPlatform.filter((c) => {
      const kind = Number(c.game_type ?? c.category ?? 0);
      if (kind < 8 || kind > 11) return false;
      const candName = (c.name || '').trim();
      if (!candName || parseComboCartConstituentTitles(candName).length >= 2) {
        return false;
      }
      const candSeq = extractTitleSequelSignature(candName).join(',');
      const delimitedTrail = splitTrailingSubtitle(candName);
      const candTrail =
        delimitedTrail ??
        (() => {
          // Safe regex boundary: extracts single trailing non-delimited reissue word from IGDB remake/remaster entry.
          const sp = candName.match(/^(.{4,}?)\s+([A-Za-z0-9'-]+)$/);
          return sp ? { prefix: sp[1].trim(), subtitle: sp[2].trim() } : null;
        })();
      if (!candTrail) return false;
      if (
        // Safe regex boundary: blocks episodic chapter/part/volume installments from Tier 2d remaster matching.
        /\b(?:episode|chapter|part|vol(?:ume)?)\b/i.test(candTrail.subtitle)
      ) {
        return false;
      }
      const isExpandedDelimitedEdition =
        // Safe regex boundary: counts whitespace words (<= 4) in delimited IGDB remake/remaster subtitle.
        Boolean(delimitedTrail) && candTrail.subtitle.split(/\s+/).length <= 4;
      const isSingleTrailingReissueToken =
        delimitedTrail === null &&
        // Safe regex boundary: rejects purely numeric sequels from un-delimited single-token remaster match.
        !/^\d+$/.test(candTrail.subtitle) &&
        // Safe regex boundary: validates single alphabetic reissue token (HD, Royal, Reload, etc.).
        /^[a-z][a-z0-9'-]{1,15}$/i.test(candTrail.subtitle);
      if (!isExpandedDelimitedEdition && !isSingleTrailingReissueToken) {
        return false;
      }
      const baseNorm = normalizeForIgdbMatch(candTrail.prefix);
      return allEntries.some(
        (entry) =>
          !entry.isTildeHalf &&
          hasDistinctiveShortTitle(entry.raw) &&
          candSeq === entry.sequelSig &&
          entry.igdbNorm === baseNorm,
      );
    });
    if (remasterMatches.length === 1) return remasterMatches[0];
  }

  // Tier 3: Unique non-DLC benign-subtitle, longer-query-prefix, or truncated-subtitle match on platform
  if (!rawTitle) return null;
  const tier3Matches = mainlineOnPlatform.filter((c) => {
    const candName = (c.name || '').trim();
    if (!candName) return false;
    const candSeq = extractTitleSequelSignature(candName).join(',');
    const candSplit = splitTitlePrefixAndSubtitle(candName);

    return allEntries.some((entry) => {
      if (candSeq !== entry.sequelSig) return false;
      const candNorm = normalizeForIgdbMatch(candName);
      const qNorm = entry.igdbNorm;
      if (!candNorm || !qNorm) return false;

      // 3a: Query bare <-> Candidate has a structural tie-in or episodic subtitle
      // (blocks distinct subtitled games/sequels like "Ghost Recon 2: Summit Strike")
      if (
        candSplit &&
        normalizeForIgdbMatch(candSplit.prefix) === qNorm &&
        hasDistinctiveShortTitle(entry.raw) &&
        STRUCTURAL_TIEIN_OR_EPISODIC_SUBTITLE_RE.test(candSplit.subtitle)
      ) {
        return true;
      }

      // 3b: Query trailing benign subtitle <-> Candidate bare (e.g. "The Hobbit - The Prelude..." <-> "The Hobbit")
      const benignPrefixes = extractBenignPrefixCandidates(entry.raw);
      if (
        benignPrefixes.some(
          (prefix) =>
            normalizeForIgdbMatch(prefix) === candNorm &&
            hasDistinctiveShortTitle(candName),
        )
      ) {
        return true;
      }

      // 3c: Truncated long source title ("Like a Dragon: Pirate Yakuza" -> "Like a Dragon: Pirate Yakuza in Hawaii")
      if (
        !entry.isTildeHalf &&
        entry.wordCount >= 4 &&
        qNorm.length >= 16 &&
        candNorm.startsWith(qNorm) &&
        candNorm.length > qNorm.length
      ) {
        return true;
      }

      return false;
    });
  });

  if (tier3Matches.length === 1) return tier3Matches[0];
  const collapsedTier3 = collapseTier3EditionDuplicates(tier3Matches);
  if (collapsedTier3) return collapsedTier3;

  // Tier 3d: Reverse unique numbered-series console subtitle fallback on modern platforms when storefront/canonical
  // carries a descriptive subtitle omitted from IGDB (e.g. "9th Dawn III: Shadow of Erthil" -> "9th Dawn III").
  if (tier3Matches.length === 0 && isModernPlatform) {
    const queryPrefix = splitTitlePrefixAndSubtitle(
      cleanTitleForIgdbLookup(rawTitle) || rawTitle,
    );
    if (
      queryPrefix &&
      // Safe regex boundary: ensures Tier 3d reverse subtitle prefix has >= 2 whitespace tokens.
      queryPrefix.prefix.split(/\s+/).length >= 2 &&
      hasDistinctiveShortTitle(queryPrefix.prefix) &&
      extractTitleSequelSignature(queryPrefix.prefix).length > 0
    ) {
      const prefixNorm = normalizeForIgdbMatch(queryPrefix.prefix);
      const querySeq = extractTitleSequelSignature(rawTitle).join(',');
      if (prefixNorm && prefixNorm.length >= 6) {
        const candWithSamePrefix = onPlatform.filter((c) => {
          const cNorm = normalizeForIgdbMatch(c.name || '');
          return Boolean(cNorm && cNorm.startsWith(prefixNorm));
        });
        const exactBaseMatches = mainlineOnPlatform.filter((c) => {
          const candName = (c.name || '').trim();
          return (
            candWithSamePrefix.length === 1 &&
            normalizeForIgdbMatch(candName) === prefixNorm &&
            extractTitleSequelSignature(candName).join(',') === querySeq
          );
        });
        if (exactBaseMatches.length === 1) return exactBaseMatches[0];
      }
    }
  }
  return null;
}

function toIgdbGameMeta(
  c: IgdbSearchCandidate,
  options?: { targetIgdbPlatformIds?: number | number[] | null },
): IgdbGameMeta {
  const vpClass = classifyIgdbVersionParentEdition(
    c,
    options?.targetIgdbPlatformIds ?? null,
  );
  if (vpClass?.classification === 'packaging') {
    const p = vpClass.parent;
    const rawParentType = p.game_type ?? p.category ?? null;
    const parentGameType =
      rawParentType != null && Number.isFinite(Number(rawParentType))
        ? Number(rawParentType)
        : null;
    const imageUrl =
      extractIgdbCoverImageUrl(p.cover) ?? extractIgdbCoverImageUrl(c.cover);
    const firstReleaseDate =
      p.first_release_date ?? c.first_release_date ?? null;
    const releaseDates =
      p.release_dates && p.release_dates.length > 0
        ? p.release_dates
        : c.release_dates || [];
    const locs = normalizeIgdbGameLocalizations(
      p.game_localizations && p.game_localizations.length > 0
        ? p.game_localizations
        : c.game_localizations || [],
    );
    const alts =
      p.alternative_names && p.alternative_names.length > 0
        ? p.alternative_names
        : c.alternative_names || [];
    const collections =
      (p.collections && p.collections.length > 0
        ? p.collections
        : c.collections
      )
        ?.map((x) => x.name.trim())
        .filter(Boolean) || [];
    const franchises =
      (p.franchises && p.franchises.length > 0 ? p.franchises : c.franchises)
        ?.map((x) => x.name.trim())
        .filter(Boolean) || [];
    const metaObj: Record<string, unknown> = {};
    if (locs.length > 0 || alts.length > 0) {
      metaObj['game_localizations'] = locs;
      metaObj['alternative_names'] = alts;
    }
    if (collections.length > 0) metaObj['collections_list'] = collections;
    if (franchises.length > 0) metaObj['franchises_list'] = franchises;
    if (parentGameType !== null) metaObj['game_type'] = parentGameType;
    return {
      igdb_id: vpClass.parentIgdbId,
      name: vpClass.parentName,
      igdb_url: p.url || c.url || null,
      image_url: imageUrl,
      summary: p.summary || c.summary || null,
      genres:
        (p.genres && p.genres.length > 0 ? p.genres : c.genres)
          ?.map((g) => g.name)
          .join(', ') || null,
      collections: collections.join(', ') || null,
      franchises: franchises.join(', ') || null,
      collections_list: collections.length > 0 ? collections : undefined,
      franchises_list: franchises.length > 0 ? franchises : undefined,
      first_release_date: firstReleaseDate,
      release_dates: releaseDates,
      ...(locs.length > 0 ? { game_localizations: locs } : {}),
      metadata_json:
        Object.keys(metaObj).length > 0 ? JSON.stringify(metaObj) : null,
      ...(parentGameType !== null ? { game_type: parentGameType } : {}),
      resolved_variant_label: vpClass.editionTitle,
    };
  }

  const vp =
    typeof c.version_parent === 'object' && c.version_parent !== null
      ? c.version_parent
      : null;
  const rawGameType = c.game_type ?? c.category ?? null;
  const resolvedGameType =
    rawGameType != null && Number.isFinite(Number(rawGameType))
      ? Number(rawGameType)
      : null;
  const resolvedVpId =
    vp?.id && Number.isFinite(Number(vp.id)) && Number(vp.id) > 0
      ? Number(vp.id)
      : typeof c.version_parent === 'number' &&
          Number.isFinite(c.version_parent) &&
          c.version_parent > 0
        ? c.version_parent
        : null;
  const imageUrl =
    extractIgdbCoverImageUrl(c.cover) ?? extractIgdbCoverImageUrl(vp?.cover);
  const firstReleaseDate =
    c.first_release_date ?? vp?.first_release_date ?? null;
  const releaseDates =
    c.release_dates && c.release_dates.length > 0
      ? c.release_dates
      : vp?.release_dates || [];
  const normalizedLocs = normalizeIgdbGameLocalizations(
    c.game_localizations && c.game_localizations.length > 0
      ? c.game_localizations
      : vp?.game_localizations || [],
  );
  const hasLocalized =
    normalizedLocs.length > 0 ||
    (c.alternative_names && c.alternative_names.length > 0);
  const collections =
    c.collections?.map((x) => x.name.trim()).filter(Boolean) || [];
  const franchises =
    c.franchises?.map((x) => x.name.trim()).filter(Boolean) || [];
  const baseObj: Record<string, unknown> = {};
  if (hasLocalized) {
    baseObj['game_localizations'] = normalizedLocs;
    baseObj['alternative_names'] = c.alternative_names || [];
  }
  if (collections.length > 0) baseObj['collections_list'] = collections;
  if (franchises.length > 0) baseObj['franchises_list'] = franchises;
  if (resolvedGameType !== null) baseObj['game_type'] = resolvedGameType;
  if (resolvedVpId !== null) baseObj['igdb_version_parent_id'] = resolvedVpId;
  const baseMetaJson =
    Object.keys(baseObj).length > 0 ? JSON.stringify(baseObj) : null;
  const metadataJson =
    vpClass?.classification === 'followup'
      ? mergeMetadataJsonFields(baseMetaJson, {
          versionParentIgdbId: vpClass.parentIgdbId,
          versionTitle: vpClass.editionTitle,
          gameType: resolvedGameType,
          igdbVersionParentId: resolvedVpId,
        })
      : baseMetaJson;
  return {
    igdb_id: c.id,
    name: c.name?.trim() || null,
    igdb_url: c.url || null,
    image_url: imageUrl,
    summary: c.summary || null,
    genres: c.genres?.map((g) => g.name).join(', ') || null,
    collections: collections.join(', ') || null,
    franchises: franchises.join(', ') || null,
    collections_list: collections.length > 0 ? collections : undefined,
    franchises_list: franchises.length > 0 ? franchises : undefined,
    first_release_date: firstReleaseDate,
    release_dates: releaseDates,
    ...(normalizedLocs.length > 0
      ? { game_localizations: normalizedLocs }
      : {}),
    metadata_json: metadataJson,
    ...(resolvedGameType !== null ? { game_type: resolvedGameType } : {}),
    ...(resolvedVpId !== null ? { igdb_version_parent_id: resolvedVpId } : {}),
    ...(vpClass?.classification === 'followup'
      ? {
          version_parent_igdb_id: vpClass.parentIgdbId,
          version_title: vpClass.editionTitle,
        }
      : {}),
  };
}

/**
 * Batch-resolves IGDB metadata for catalog titles via IGDB `multiquery`
 * (≤10 sub-queries per request). Never throws: on missing credentials or IGDB
 * errors it returns whatever was resolved so far (possibly an empty map).
 */
export async function fetchIgdbMetadataForTitles(
  env: Env,
  items: Array<{
    key: string;
    title: string;
    normalizedTitle: string;
    igdbPlatformId: number | null;
    trackerPlatformId?: number | null;
    platformLaunchDate?: string | null;
  }>,
  options?: {
    paceDelayMs?: number;
    enableSearchFallback?: boolean;
    maxSearchFallbacks?: number;
    onTransientError?: (err: unknown) => void;
  },
): Promise<Map<string, IgdbGameMeta>> {
  const out = new Map<string, IgdbGameMeta>();
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) return out;

  const eligible = items.filter(
    (i) =>
      ((i.igdbPlatformId && i.igdbPlatformId > 0) ||
        (i.trackerPlatformId != null &&
          getIgdbQueryPlatformIds(i.trackerPlatformId, i.igdbPlatformId)
            .length > 0)) &&
      i.normalizedTitle &&
      buildIgdbSearchTokens(i.title).length > 0,
  );
  const paceDelayMs = options?.paceDelayMs ?? (eligible.length > 30 ? 280 : 0);
  const enableSearchFallback =
    options?.enableSearchFallback ?? eligible.length <= 50;
  const maxSearchFallbacks = options?.maxSearchFallbacks ?? 8;
  let igdbRequestsSent = 0;
  let searchFallbacksUsed = 0;

  const resolveItemPlatformIds = (item: (typeof eligible)[number]): number[] =>
    item.trackerPlatformId != null
      ? getIgdbQueryPlatformIds(item.trackerPlatformId, item.igdbPlatformId)
      : getIgdbCompanionPlatformIds(item.igdbPlatformId as number);

  const matchCandidatesForItem = (
    item: (typeof eligible)[number],
    candidates: IgdbSearchCandidate[],
  ): IgdbSearchCandidate | null => {
    const resolvedPlatformIds = resolveItemPlatformIds(item);
    const effectiveIgdbPlatformId =
      item.igdbPlatformId && item.igdbPlatformId > 0
        ? item.igdbPlatformId
        : (resolvedPlatformIds[0] ?? 0);
    return selectStrictIgdbMatch(
      candidates,
      item.normalizedTitle,
      effectiveIgdbPlatformId,
      {
        rawTitle: item.title,
        platformLaunchDate: item.platformLaunchDate,
        companionPlatformIds: resolvedPlatformIds,
      },
    );
  };

  const runChunkPass = async (
    chunk: typeof eligible,
    getQueryTokens: (item: (typeof eligible)[number]) => string[],
  ) => {
    const body = chunk
      .map((item, idx) => {
        const tokens = getQueryTokens(item);
        if (tokens.length === 0) return null;
        const resolvedPlatformIds = resolveItemPlatformIds(item);
        if (resolvedPlatformIds.length === 0) return null;
        const platformIds = resolvedPlatformIds.join(',');
        const buildFieldClause = (field: string) =>
          tokens.length === 1
            ? `${field} ~ *"${tokens[0]}"*`
            : `(${tokens.map((t) => `${field} ~ *"${t}"*`).join(' & ')})`;
        // NOTE: IGDB `search` returns no rows inside multiquery sub-queries, and inner `*`
        // wildcards inside quotes are treated literally, so AND separate token substring filters
        // and apply strict normalized matching locally.
        return `query games "q${idx}" { fields id, name, url, summary, first_release_date, category, game_type, cover.image_id, cover.url, ${IGDB_VERSION_PARENT_SELECT_FIELDS}, genres.name, collections.name, franchises.name, platforms, alternative_names.name, alternative_names.comment, game_localizations.name, game_localizations.region, game_localizations.region.name, game_localizations.region.identifier, game_localizations.cover.image_id, release_dates.platform, release_dates.region, release_dates.release_region, release_dates.date, remasters, expanded_games, ports, dlcs, expansions, standalone_expansions; where platforms = (${platformIds}) & (${buildFieldClause('name')} | ${buildFieldClause('alternative_names.name')} | ${buildFieldClause('game_localizations.name')}); sort id asc; limit 50; };`;
      })
      .filter((q): q is string => Boolean(q))
      .join('\n');
    if (!body) return;
    if (igdbRequestsSent > 0 && paceDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, paceDelayMs));
    }
    igdbRequestsSent++;
    const res = (await queryIGDBEdge('multiquery', body, env)) as Array<{
      name: string;
      result?: IgdbSearchCandidate[];
    }>;
    for (const entry of res || []) {
      // Safe regex boundary: strips query index prefix (`q0`, `q1`, ...) returned by IGDB multiquery responses.
      const idx = parseInt((entry.name || '').replace(/^q/, ''), 10);
      const item = Number.isFinite(idx) ? chunk[idx] : undefined;
      if (!item) continue;
      const match = matchCandidatesForItem(item, entry.result || []);
      if (match) {
        out.set(
          item.key,
          toIgdbGameMeta(match, {
            targetIgdbPlatformIds: resolveItemPlatformIds(item),
          }),
        );
      }
    }
  };

  for (let start = 0; start < eligible.length; start += IGDB_MULTIQUERY_MAX) {
    const chunk = eligible.slice(start, start + IGDB_MULTIQUERY_MAX);
    try {
      await runChunkPass(chunk, (item) => buildIgdbSearchTokens(item.title));
      // Safe regex boundary: matches standardized Redump/No-Intro `" ~ "` dual-region title separator on retries.
      const tildeRetries = chunk.filter(
        (item) => !out.has(item.key) && /\s+~\s+/.test(item.title),
      );
      if (tildeRetries.length > 0) {
        await runChunkPass(tildeRetries, (item) => {
          // Safe regex boundary: splits dual-region ROM titles on `" ~ "` validated above.
          const halves = item.title
            .split(/\s+~\s+/)
            .map((h) => h.trim())
            .filter(Boolean);
          return buildIgdbSearchTokens(halves[0] || item.title);
        });
      }
      const subtitlePrefixRetries = chunk
        .map((item) => {
          // Safe regex boundary: skips dual-region `" ~ "` titles already retried via `tildeRetries`.
          if (out.has(item.key) || /\s+~\s+/.test(item.title)) return null;
          const cleaned = cleanTitleForIgdbLookup(item.title) || item.title;
          const benignPrefixes = extractBenignPrefixCandidates(cleaned);
          const targetPrefix =
            benignPrefixes.length > 0
              ? benignPrefixes[benignPrefixes.length - 1]
              : '';
          if (!targetPrefix || !hasDistinctiveShortTitle(targetPrefix)) {
            return null;
          }
          return { item, targetPrefix };
        })
        .filter(
          (
            entry,
          ): entry is {
            item: (typeof eligible)[number];
            targetPrefix: string;
          } => entry !== null,
        );
      if (subtitlePrefixRetries.length > 0) {
        const prefixByKey = new Map(
          subtitlePrefixRetries.map((e) => [e.item.key, e.targetPrefix]),
        );
        await runChunkPass(
          subtitlePrefixRetries.map((e) => e.item),
          (item) =>
            buildIgdbSearchTokens(prefixByKey.get(item.key) || item.title),
        );
      }

      // Neo Geo AES/X dual Japanese/English ` / ` dumps: retry per slash half
      // Safe regex boundary: matches Redump/MAME dual-language `" / "` title delimiter for Neo Geo (`platformId === 80`) retries.
      const neoGeoSlashRetries = chunk.filter(
        (item) =>
          !out.has(item.key) &&
          // Safe regex boundary: matches bilingual " / " title separator for Neo Geo retries.
          /\s+\/\s+/.test(item.title) &&
          resolveItemPlatformIds(item).includes(80),
      );
      if (neoGeoSlashRetries.length > 0) {
        for (const halfIdx of [1, 0]) {
          const pending = neoGeoSlashRetries.filter(
            (item) => !out.has(item.key),
          );
          if (pending.length === 0) break;
          await runChunkPass(pending, (item) => {
            // Safe regex boundary: splits bilingual Neo Geo title halves on `" / "`.
            const parts = item.title
              .split(/\s+\/\s+/)
              .map((p) => p.trim())
              .filter(Boolean);
            return buildIgdbSearchTokens(parts[halfIdx] || item.title);
          });
        }
      }

      // Split camelCase boundary tokens on retry (e.g. "WhiteDay" -> "White Day")
      // so compound proper nouns like "SingStar" stay intact on the primary pass.
      // Safe regex boundary: detects fused camelCase word boundaries (`WhiteDay`) for secondary IGDB token search.
      const camelCaseRetries = chunk.filter(
        (item) => !out.has(item.key) && /[a-z][A-Z]/.test(item.title),
      );
      if (camelCaseRetries.length > 0) {
        await runChunkPass(camelCaseRetries, (item) =>
          buildIgdbSearchTokens(
            // Safe regex boundary: inserts word space at ASCII lower-to-upper and acronym-to-capital camelCase boundaries.
            item.title
              .replace(/([a-z])([A-Z])/g, '$1 $2')
              .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2'),
          ),
        );
      }

      // Relaxed top-2 token retry catches accent mismatches ("Cafe" vs "Café") and acronym noise ("PES")
      const relaxedTokenRetries = chunk.filter((item) => {
        if (out.has(item.key)) return false;
        const toks = buildIgdbSearchTokens(item.title);
        return toks.length >= 3;
      });
      if (relaxedTokenRetries.length > 0) {
        await runChunkPass(relaxedTokenRetries, (item) => {
          const toks = buildIgdbSearchTokens(item.title);
          // Safe regex boundary: closed short prefix/tag tokens (`PES`, `DOT`, `DX`, `HD`, `Special`) skipped when truncating to 2 query tokens.
          const nonAcronym = toks.filter(
            (t) => !/^(?:pes|dot|dx|hd|special)$/i.test(t),
          );
          const trimmed = nonAcronym.length >= 2 ? nonAcronym : toks;
          return trimmed.slice(0, 2);
        });
      }

      // Guarded IGDB /v4/games `search` fallback for punctuation/translation deviations (".hack//G.U.")
      if (enableSearchFallback) {
        const searchCandidates = chunk.filter(
          (item) =>
            !out.has(item.key) &&
            searchFallbacksUsed < maxSearchFallbacks &&
            resolveItemPlatformIds(item).length > 0,
        );
        for (const item of searchCandidates) {
          if (searchFallbacksUsed >= maxSearchFallbacks) break;
          // Safe regex boundary: normalizes `"dot hack"` spelling typo back to `.hack` prior to IGDB search query.
          const cleaned = sanitizeIgdbSearchTerm(
            (cleanTitleForIgdbLookup(item.title) || item.title).replace(
              /^dot\s+hack\b/i,
              '.hack',
            ),
          );
          if (!cleaned || cleaned.length < 3) continue;
          const platformIds = resolveItemPlatformIds(item).join(',');
          if (igdbRequestsSent > 0 && paceDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, paceDelayMs));
          }
          igdbRequestsSent++;
          searchFallbacksUsed++;
          const query = `search "${cleaned}"; fields id, name, url, summary, first_release_date, category, game_type, cover.image_id, cover.url, ${IGDB_VERSION_PARENT_SELECT_FIELDS}, genres.name, collections.name, franchises.name, platforms, alternative_names.name, alternative_names.comment, game_localizations.name, game_localizations.region, game_localizations.region.name, game_localizations.region.identifier, game_localizations.cover.image_id, release_dates.platform, release_dates.region, release_dates.release_region, release_dates.date, remasters, expanded_games, ports, dlcs, expansions, standalone_expansions; where platforms = (${platformIds}); limit 15;`;
          const found = (await queryIGDBEdge(
            'games',
            query,
            env,
          )) as IgdbSearchCandidate[];
          const match = matchCandidatesForItem(item, found || []);
          if (match) {
            out.set(
              item.key,
              toIgdbGameMeta(match, {
                targetIgdbPlatformIds: resolveItemPlatformIds(item),
              }),
            );
          }
        }
      }
    } catch (err) {
      console.error('[IGDB] multiquery metadata lookup failed:', err);
      options?.onTransientError?.(err);
      break;
    }
  }
  return out;
}

export function cleanCanonicalDisplayTitle(rawTitle: string): string {
  if (!rawTitle) return '';
  // Strip DAT/Nintendo Revised parenthetical metadata tags like (USA), (Europe), (En,Fr,De), (Rev 1),
  // normalize trailing catalog articles (", The", ", A", etc.), and trim trailing orphan colons/dashes.
  // Safe regex boundary: strips No-Intro/Redump `(...)` / `[...]` tags and trailing punctuation dividers when cleaning display titles.
  const cleaned = normalizeInvertedArticle(
    rawTitle
      .replace(/\s*\([^)]*\)/g, '')
      .replace(/\s*\[[^\]]*\]/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .replace(/\s*[:\-–—]+\s*$/, '')
    .trim();
  return cleaned || rawTitle.trim();
}

export interface CatalogCoverageBucket {
  totalGames: number;
  exemptCuratedCount: number;
  eligibleGames: number;
  igdbLinkedCount: number;
  comboLinkedCount: number;
  igdbLinkedPct: number;
  missingIgdbCount: number;
  missingArtCount: number;
  missingDateCount: number;
}

export interface CatalogCoverageStats {
  computedAt: string;
  totalGames: number;
  totalReleases: number;
  verifiedReleases: number;
  verifiedPct: number;
  trackedTotalReleases: number;
  trackedVerifiedReleases: number;
  trackedVerifiedPct: number;
  igdb: {
    tracked: CatalogCoverageBucket;
    modernWestern: CatalogCoverageBucket;
    modern: CatalogCoverageBucket;
    usaEnglishWestern: CatalogCoverageBucket;
    western: CatalogCoverageBucket;
    overall: CatalogCoverageBucket;
  };
  storefront?: {
    unlinkedTotal: number;
    unlinkedOlderThan14d: number;
    soleStorefrontGamesMissingIgdb: number;
  };
}

function roundCoveragePct(num: number, den: number): number {
  if (!den || den <= 0) return 100;
  return Math.round((num / den) * 1000) / 10;
}

const COVERAGE_SQL_WEST_REGION_EXPR = (col: string) =>
  `((',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,usa,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,europe,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,world,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,uk,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,canada,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,australia,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,germany,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,france,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,spain,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,italy,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,netherlands,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,sweden,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,brazil,%'
    OR LOWER(COALESCE(${col}, '')) LIKE '%north america%'
    OR LOWER(COALESCE(${col}, '')) LIKE '%united kingdom%'
    OR LOWER(COALESCE(${col}, '')) LIKE '%new zealand%')`;

const COVERAGE_SQL_USA_ENG_REGION_EXPR = (col: string) =>
  `((',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,usa,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,world,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,canada,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,uk,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,australia,%'
    OR (',' || REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ', ', ',') || ',') LIKE '%,ireland,%'
    OR LOWER(COALESCE(${col}, '')) LIKE '%north america%'
    OR LOWER(COALESCE(${col}, '')) LIKE '%united kingdom%'
    OR LOWER(COALESCE(${col}, '')) LIKE '%new zealand%')`;

/**
 * Recomputes cached catalog physical-verification & IGDB completeness telemetry
 * across all 6 coverage buckets and stores it in `sync_state` (`catalog_coverage_stats`)
 * so `/admin` reads live telemetry in 1 single D1 row read.
 */
export async function recomputeCatalogCoverageStats(
  env: Env,
): Promise<CatalogCoverageStats> {
  const verifiedExpr = `(verified_source IN ('nintendo_revised', 'dat', 'nscollectors', 'nscollectors_upcoming', 'serialstation', 'ps5db', 'psvitadb', 'curated_physical', 'mame', 'neogeo_x', 'lgn', 'retail_catalog') OR rom_name IS NOT NULL OR canonical_release_id IS NOT NULL)`;
  const verifiedRelExpr = `(r.verified_source IN ('nintendo_revised', 'dat', 'nscollectors', 'nscollectors_upcoming', 'serialstation', 'ps5db', 'psvitadb', 'curated_physical', 'mame', 'neogeo_x', 'lgn', 'retail_catalog') OR r.rom_name IS NOT NULL OR r.canonical_release_id IS NOT NULL)`;

  const [relRow, trackedRelRow, gameSummaryRow] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS total_releases,
              SUM(CASE WHEN ${verifiedExpr} THEN 1 ELSE 0 END) AS verified_releases
       FROM game_releases`,
    ).first<{ total_releases: number; verified_releases: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS tracked_total,
              SUM(CASE WHEN ${verifiedRelExpr} THEN 1 ELSE 0 END) AS tracked_verified
       FROM user_game_releases ugr
       CROSS JOIN game_releases r ON r.id = ugr.release_id
       WHERE ugr.user_id > 0 AND ugr.ownership_status > 0`,
    ).first<{ tracked_total: number; tracked_verified: number }>(),
    env.DB.prepare(
      `WITH tracked_games AS (
         SELECT DISTINCT r2.game_id AS stable_id
         FROM user_game_releases ugr
         CROSS JOIN game_releases r2 ON r2.id = ugr.release_id
         WHERE ugr.user_id > 0 AND ugr.ownership_status > 0
       ),
       rel_flags AS (
         SELECT game_id,
                MAX(CASE WHEN release_date IS NOT NULL AND TRIM(release_date) != '' THEN 1 ELSE 0 END) AS has_date,
                MAX(CASE WHEN ${COVERAGE_SQL_WEST_REGION_EXPR('region')} THEN 1 ELSE 0 END) AS is_west,
                MAX(CASE WHEN ${COVERAGE_SQL_USA_ENG_REGION_EXPR('region')} THEN 1 ELSE 0 END) AS is_usa_eng
         FROM game_releases
         GROUP BY game_id
       ),
       per_game AS (
         SELECT g.stable_id,
                CASE WHEN g.igdb_id IS NOT NULL AND g.igdb_id > 0 THEN 1 ELSE 0 END AS has_direct,
                CASE WHEN (g.igdb_id IS NULL OR g.igdb_id <= 0)
                  AND g.metadata_json LIKE '%constituent_games%'
                  AND json_valid(g.metadata_json)
                  AND COALESCE(json_array_length(json_extract(g.metadata_json, '$.constituent_games')), 0) >= 2
                THEN 1 ELSE 0 END AS is_combo,
                CASE WHEN (g.igdb_id IS NULL OR g.igdb_id <= 0) AND g.image_url LIKE '/covers/%' THEN 1 ELSE 0 END AS is_exempt,
                CASE WHEN TRIM(COALESCE(g.image_url, '')) != ''
                  OR (g.metadata_json LIKE '%constituent_games%' AND g.metadata_json LIKE '%"image_url":"http%')
                THEN 1 ELSE 0 END AS has_art,
                CASE WHEN COALESCE(rf.has_date, 0) = 1
                  OR (g.metadata_json LIKE '%constituent_games%' AND g.metadata_json LIKE '%"release_date":"%')
                THEN 1 ELSE 0 END AS has_date,
                CASE WHEN tg.stable_id IS NOT NULL THEN 1 ELSE 0 END AS is_tracked,
                CASE WHEN g.platform_id IN (26, 27, 34, 35, 49, 50) THEN 1 ELSE 0 END AS is_modern,
                CASE WHEN COALESCE(rf.is_west, 0) = 1 OR ${COVERAGE_SQL_WEST_REGION_EXPR('g.region')} THEN 1 ELSE 0 END AS is_west,
                CASE WHEN COALESCE(rf.is_usa_eng, 0) = 1 OR ${COVERAGE_SQL_USA_ENG_REGION_EXPR('g.region')} THEN 1 ELSE 0 END AS is_usa_eng
         FROM games g
         LEFT JOIN tracked_games tg ON tg.stable_id = g.stable_id
         LEFT JOIN rel_flags rf ON rf.game_id = g.stable_id
       )
       SELECT COUNT(*) AS overall_total,
              SUM(is_exempt) AS overall_exempt,
              SUM(CASE WHEN has_direct = 1 OR is_combo = 1 THEN 1 ELSE 0 END) AS overall_linked,
              SUM(is_combo) AS overall_combo,
              SUM(CASE WHEN has_direct = 0 AND is_combo = 0 AND is_exempt = 0 THEN 1 ELSE 0 END) AS overall_miss_igdb,
              SUM(CASE WHEN has_art = 0 THEN 1 ELSE 0 END) AS overall_miss_art,
              SUM(CASE WHEN has_date = 0 THEN 1 ELSE 0 END) AS overall_miss_date,

              SUM(is_tracked) AS tracked_total,
              SUM(CASE WHEN is_tracked = 1 AND is_exempt = 1 THEN 1 ELSE 0 END) AS tracked_exempt,
              SUM(CASE WHEN is_tracked = 1 AND (has_direct = 1 OR is_combo = 1) THEN 1 ELSE 0 END) AS tracked_linked,
              SUM(CASE WHEN is_tracked = 1 AND is_combo = 1 THEN 1 ELSE 0 END) AS tracked_combo,
              SUM(CASE WHEN is_tracked = 1 AND has_direct = 0 AND is_combo = 0 AND is_exempt = 0 THEN 1 ELSE 0 END) AS tracked_miss_igdb,
              SUM(CASE WHEN is_tracked = 1 AND has_art = 0 THEN 1 ELSE 0 END) AS tracked_miss_art,
              SUM(CASE WHEN is_tracked = 1 AND has_date = 0 THEN 1 ELSE 0 END) AS tracked_miss_date,

              SUM(CASE WHEN is_modern = 1 AND is_west = 1 THEN 1 ELSE 0 END) AS mw_total,
              SUM(CASE WHEN is_modern = 1 AND is_west = 1 AND is_exempt = 1 THEN 1 ELSE 0 END) AS mw_exempt,
              SUM(CASE WHEN is_modern = 1 AND is_west = 1 AND (has_direct = 1 OR is_combo = 1) THEN 1 ELSE 0 END) AS mw_linked,
              SUM(CASE WHEN is_modern = 1 AND is_west = 1 AND is_combo = 1 THEN 1 ELSE 0 END) AS mw_combo,
              SUM(CASE WHEN is_modern = 1 AND is_west = 1 AND has_direct = 0 AND is_combo = 0 AND is_exempt = 0 THEN 1 ELSE 0 END) AS mw_miss_igdb,
              SUM(CASE WHEN is_modern = 1 AND is_west = 1 AND has_art = 0 THEN 1 ELSE 0 END) AS mw_miss_art,
              SUM(CASE WHEN is_modern = 1 AND is_west = 1 AND has_date = 0 THEN 1 ELSE 0 END) AS mw_miss_date,

              SUM(is_modern) AS modern_total,
              SUM(CASE WHEN is_modern = 1 AND is_exempt = 1 THEN 1 ELSE 0 END) AS modern_exempt,
              SUM(CASE WHEN is_modern = 1 AND (has_direct = 1 OR is_combo = 1) THEN 1 ELSE 0 END) AS modern_linked,
              SUM(CASE WHEN is_modern = 1 AND is_combo = 1 THEN 1 ELSE 0 END) AS modern_combo,
              SUM(CASE WHEN is_modern = 1 AND has_direct = 0 AND is_combo = 0 AND is_exempt = 0 THEN 1 ELSE 0 END) AS modern_miss_igdb,
              SUM(CASE WHEN is_modern = 1 AND has_art = 0 THEN 1 ELSE 0 END) AS modern_miss_art,
              SUM(CASE WHEN is_modern = 1 AND has_date = 0 THEN 1 ELSE 0 END) AS modern_miss_date,

              SUM(is_usa_eng) AS usa_total,
              SUM(CASE WHEN is_usa_eng = 1 AND is_exempt = 1 THEN 1 ELSE 0 END) AS usa_exempt,
              SUM(CASE WHEN is_usa_eng = 1 AND (has_direct = 1 OR is_combo = 1) THEN 1 ELSE 0 END) AS usa_linked,
              SUM(CASE WHEN is_usa_eng = 1 AND is_combo = 1 THEN 1 ELSE 0 END) AS usa_combo,
              SUM(CASE WHEN is_usa_eng = 1 AND has_direct = 0 AND is_combo = 0 AND is_exempt = 0 THEN 1 ELSE 0 END) AS usa_miss_igdb,
              SUM(CASE WHEN is_usa_eng = 1 AND has_art = 0 THEN 1 ELSE 0 END) AS usa_miss_art,
              SUM(CASE WHEN is_usa_eng = 1 AND has_date = 0 THEN 1 ELSE 0 END) AS usa_miss_date,

              SUM(is_west) AS west_total,
              SUM(CASE WHEN is_west = 1 AND is_exempt = 1 THEN 1 ELSE 0 END) AS west_exempt,
              SUM(CASE WHEN is_west = 1 AND (has_direct = 1 OR is_combo = 1) THEN 1 ELSE 0 END) AS west_linked,
              SUM(CASE WHEN is_west = 1 AND is_combo = 1 THEN 1 ELSE 0 END) AS west_combo,
              SUM(CASE WHEN is_west = 1 AND has_direct = 0 AND is_combo = 0 AND is_exempt = 0 THEN 1 ELSE 0 END) AS west_miss_igdb,
              SUM(CASE WHEN is_west = 1 AND has_art = 0 THEN 1 ELSE 0 END) AS west_miss_art,
              SUM(CASE WHEN is_west = 1 AND has_date = 0 THEN 1 ELSE 0 END) AS west_miss_date
       FROM per_game`,
    ).first<Record<string, number>>(),
  ]);

  const gSum = gameSummaryRow || {};
  const toBucket = (prefix: string): CatalogCoverageBucket => {
    const totalGames = Number(gSum[`${prefix}_total`]) || 0;
    const exemptCuratedCount = Number(gSum[`${prefix}_exempt`]) || 0;
    const eligibleGames = Math.max(0, totalGames - exemptCuratedCount);
    const igdbLinkedCount = Number(gSum[`${prefix}_linked`]) || 0;
    return {
      totalGames,
      exemptCuratedCount,
      eligibleGames,
      igdbLinkedCount,
      comboLinkedCount: Number(gSum[`${prefix}_combo`]) || 0,
      igdbLinkedPct: roundCoveragePct(igdbLinkedCount, eligibleGames),
      missingIgdbCount: Number(gSum[`${prefix}_miss_igdb`]) || 0,
      missingArtCount: Number(gSum[`${prefix}_miss_art`]) || 0,
      missingDateCount: Number(gSum[`${prefix}_miss_date`]) || 0,
    };
  };

  const totalReleases = Number(relRow?.total_releases) || 0;
  const verifiedReleases = Number(relRow?.verified_releases) || 0;
  const trackedTotalReleases = Number(trackedRelRow?.tracked_total) || 0;
  const trackedVerifiedReleases = Number(trackedRelRow?.tracked_verified) || 0;

  let storefrontStats: CatalogCoverageStats['storefront'];
  try {
    const [unlinkedStoreRow, soleStoreGameRow] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(*) AS unlinked_total,
                SUM(CASE WHEN cr.created_at IS NOT NULL AND cr.created_at <= datetime('now', '-14 days') THEN 1 ELSE 0 END) AS unlinked_older_14d
         FROM canonical_releases cr
         WHERE cr.source IN ('retail_catalog', 'lgn')
           AND NOT EXISTS (
             SELECT 1 FROM game_releases gr
             WHERE gr.canonical_release_id = cr.id
           )`,
      ).first<{ unlinked_total: number; unlinked_older_14d: number }>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS cnt
         FROM games g
         WHERE (g.igdb_id IS NULL OR g.igdb_id <= 0)
           AND TRIM(COALESCE(g.retail_store, '')) != ''
           AND NOT (
             g.metadata_json LIKE '%constituent_games%'
             AND json_valid(g.metadata_json)
             AND COALESCE(json_array_length(json_extract(g.metadata_json, '$.constituent_games')), 0) >= 2
           )
           AND NOT EXISTS (
             SELECT 1 FROM game_releases gr
             WHERE gr.game_id = g.stable_id
               AND COALESCE(gr.verified_source, '') NOT IN ('', 'retail_catalog', 'lgn')
           )`,
      ).first<{ cnt: number }>(),
    ]);
    storefrontStats = {
      unlinkedTotal: Number(unlinkedStoreRow?.unlinked_total) || 0,
      unlinkedOlderThan14d: Number(unlinkedStoreRow?.unlinked_older_14d) || 0,
      soleStorefrontGamesMissingIgdb: Number(soleStoreGameRow?.cnt) || 0,
    };
  } catch {
    // Minimal test schemas may omit canonical_releases.created_at or games.retail_store
  }

  const stats: CatalogCoverageStats = {
    computedAt: new Date().toISOString(),
    totalGames: Number(gSum['overall_total']) || 0,
    totalReleases,
    verifiedReleases,
    verifiedPct: roundCoveragePct(verifiedReleases, totalReleases),
    trackedTotalReleases,
    trackedVerifiedReleases,
    trackedVerifiedPct: roundCoveragePct(
      trackedVerifiedReleases,
      trackedTotalReleases,
    ),
    igdb: {
      tracked: toBucket('tracked'),
      modernWestern: toBucket('mw'),
      modern: toBucket('modern'),
      usaEnglishWestern: toBucket('usa'),
      western: toBucket('west'),
      overall: toBucket('overall'),
    },
    ...(storefrontStats ? { storefront: storefrontStats } : {}),
  };

  try {
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('catalog_coverage_stats', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
      .bind(JSON.stringify(stats))
      .run();
  } catch {
    // Minimal test schemas may omit sync_state
  }

  return stats;
}

export async function getBroadCatalogSeedStatus(
  env: Env,
  options?: { includeTableBounds?: boolean },
): Promise<{
  canonicalTailer: {
    cursor: number;
    canonicalMinId: number;
    canonicalMaxId: number;
    pendingCanonicalRows: number;
    writesUsedToday: number;
    dailyWriteBudget: number;
    gamesIngestedToday: number;
    releasesIngestedToday: number;
    lastUpdatedAt: string | null;
    maxGameStableId: number;
  };
  igdbRolling: {
    cursorOffset: number;
    refreshedTotal: number;
    updatedTotal: number;
    selfHealedRulesTotal: number;
    lastRunAt: string | null;
  };
  seriesDiscovery: {
    cursor: number;
    totalSeriesRules: number;
    seriesScannedTotal: number;
    discoveredGamesTotal: number;
    lastRunAt: string | null;
  };
  upstreamSources: {
    boutiquePreOrdersUpdatedAt: string | null;
    retailPreOrdersUpdatedAt: string | null;
    retailDealsUpdatedAt: string | null;
    switchRevisionsUpdatedAt: string | null;
    nsCollectorsUpdatedAt: string | null;
    amiiboCatalogUpdatedAt: string | null;
    catalogChunksUpdatedAt: string | null;
  };
  workerPlanTier: WorkerPlanTier;
  catalogDelivery: {
    mode: 'd1-edge-cache';
    version: string | null;
    totalRows: number;
    chunkCount: number;
    maxStableId: number;
    updatedAt: string | null;
  };
  workerDatSync: {
    lastRunAt: string | null;
    lastTargetsChecked: number;
    lastChangedCount: number;
    retroCursor: number;
  };
  catalogCoverage: CatalogCoverageStats | null;
}> {
  const includeTableBounds = options?.includeTableBounds ?? true;
  const todayStr = new Date().toISOString().slice(0, 10);
  let cursor = 0;
  let writesUsedToday = 0;
  let gamesIngestedToday = 0;
  let releasesIngestedToday = 0;
  let lastUpdatedAt: string | null = null;
  let igdbSyncOffset = 0;
  let igdbRollingStats = {
    refreshedTotal: 0,
    updatedTotal: 0,
    selfHealedRulesTotal: 0,
    lastRunAt: null as string | null,
  };
  let boutiquePreOrdersUpdatedAt: string | null = null;
  let retailPreOrdersUpdatedAt: string | null = null;
  let retailDealsUpdatedAt: string | null = null;
  let switchRevisionsUpdatedAt: string | null = null;
  let nsCollectorsUpdatedAt: string | null = null;
  let amiiboCatalogUpdatedAt: string | null = null;
  let catalogChunksUpdatedAt: string | null = null;
  let seriesDiscoveryCursor = 0;
  let seriesDiscoveryStats = {
    seriesScannedTotal: 0,
    discoveredGamesTotal: 0,
    lastRunAt: null as string | null,
  };
  let workerPlanTier: WorkerPlanTier = 'paid';
  let catalogDelivery: {
    mode: 'd1-edge-cache';
    version: string | null;
    totalRows: number;
    chunkCount: number;
    maxStableId: number;
    updatedAt: string | null;
  } = {
    mode: 'd1-edge-cache',
    version: null,
    totalRows: 0,
    chunkCount: 0,
    maxStableId: 0,
    updatedAt: null,
  };
  let workerDatSync = {
    lastRunAt: null as string | null,
    lastTargetsChecked: 0,
    lastChangedCount: 0,
    retroCursor: 0,
  };

  let catalogCoverage: CatalogCoverageStats | null = null;
  try {
    const { results } = await env.DB.prepare(
      `SELECT key, value, updated_at FROM sync_state
       WHERE key IN (
         'catalog_seed_cursor',
         'catalog_seed_daily_writes',
         'igdb_sync_offset',
         'igdb_rolling_stats',
         'boutique_sync_last_run',
         'retail_preorder_sync_last_run',
         'retail_deals_last_run',
         'switch_revisions_hash',
         'nscollectors_sync_hash',
         'amiibo_catalog_hash',
         'catalog_chunks_state',
         'catalog_manifest_v1',
         'watched_series_discovery_cursor',
         'watched_series_discovery_stats',
         'worker_plan_tier',
         'worker_dat_sync_stats',
         'worker_dat_retro_cursor',
         'catalog_coverage_stats'
       )`,
    ).all<{ key: string; value: string; updated_at: string }>();

    for (const row of results || []) {
      if (row.key === 'catalog_seed_cursor') {
        const parsed = parseInt(row.value, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          cursor = parsed;
        }
        lastUpdatedAt = row.updated_at || lastUpdatedAt;
      } else if (row.key === 'catalog_seed_daily_writes') {
        try {
          const parsed = JSON.parse(row.value) as {
            date?: string;
            writes?: number;
            games?: number;
            releases?: number;
          };
          if (parsed && parsed.date === todayStr) {
            writesUsedToday = Number(parsed.writes) || 0;
            gamesIngestedToday = Number(parsed.games) || 0;
            releasesIngestedToday = Number(parsed.releases) || 0;
          }
        } catch {
          // ignore malformed JSON
        }
        lastUpdatedAt = row.updated_at || lastUpdatedAt;
      } else if (row.key === 'igdb_sync_offset') {
        const parsed = parseInt(row.value, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          igdbSyncOffset = parsed;
        }
      } else if (row.key === 'igdb_rolling_stats') {
        try {
          const parsed = JSON.parse(row.value) as {
            refreshedTotal?: number;
            updatedTotal?: number;
            selfHealedRulesTotal?: number;
            lastRunAt?: string | null;
          };
          igdbRollingStats = {
            refreshedTotal: Number(parsed?.refreshedTotal) || 0,
            updatedTotal: Number(parsed?.updatedTotal) || 0,
            selfHealedRulesTotal: Number(parsed?.selfHealedRulesTotal) || 0,
            lastRunAt: parsed?.lastRunAt || row.updated_at || null,
          };
        } catch {
          // ignore malformed JSON
        }
      } else if (row.key === 'boutique_sync_last_run') {
        boutiquePreOrdersUpdatedAt = row.updated_at || null;
      } else if (row.key === 'retail_preorder_sync_last_run') {
        retailPreOrdersUpdatedAt = row.updated_at || null;
      } else if (row.key === 'retail_deals_last_run') {
        retailDealsUpdatedAt = row.updated_at || null;
      } else if (row.key === 'switch_revisions_hash') {
        switchRevisionsUpdatedAt = row.updated_at || null;
      } else if (row.key === 'nscollectors_sync_hash') {
        nsCollectorsUpdatedAt = row.updated_at || null;
      } else if (row.key === 'amiibo_catalog_hash') {
        amiiboCatalogUpdatedAt = row.updated_at || null;
      } else if (row.key === 'catalog_chunks_state') {
        catalogChunksUpdatedAt = row.updated_at || null;
      } else if (row.key === 'catalog_manifest_v1') {
        try {
          const parsedManifest = JSON.parse(row.value) as CatalogManifest;
          catalogDelivery = {
            mode: 'd1-edge-cache',
            version: parsedManifest?.version || null,
            totalRows: Number(parsedManifest?.totalRows) || 0,
            chunkCount: Number(parsedManifest?.chunkCount) || 0,
            maxStableId: Number(parsedManifest?.maxStableId) || 0,
            updatedAt: parsedManifest?.timestamp || row.updated_at || null,
          };
          catalogChunksUpdatedAt =
            catalogDelivery.updatedAt || catalogChunksUpdatedAt;
        } catch {
          // ignore malformed JSON
        }
      } else if (row.key === 'worker_plan_tier') {
        workerPlanTier = row.value === 'free' ? 'free' : 'paid';
      } else if (row.key === 'worker_dat_retro_cursor') {
        const parsed = parseInt(row.value, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          workerDatSync.retroCursor = parsed;
        }
      } else if (row.key === 'worker_dat_sync_stats') {
        try {
          const parsedDat = JSON.parse(row.value) as {
            lastRunAt?: string | null;
            lastTargetsChecked?: number;
            lastChangedCount?: number;
            retroCursor?: number;
          };
          workerDatSync = {
            lastRunAt: parsedDat?.lastRunAt || row.updated_at || null,
            lastTargetsChecked: Number(parsedDat?.lastTargetsChecked) || 0,
            lastChangedCount: Number(parsedDat?.lastChangedCount) || 0,
            retroCursor:
              Number(parsedDat?.retroCursor ?? workerDatSync.retroCursor) || 0,
          };
        } catch {
          // ignore malformed JSON
        }
      } else if (row.key === 'watched_series_discovery_cursor') {
        const parsed = parseInt(row.value, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          seriesDiscoveryCursor = parsed;
        }
      } else if (row.key === 'watched_series_discovery_stats') {
        try {
          const parsed = JSON.parse(row.value) as {
            seriesScannedTotal?: number;
            discoveredGamesTotal?: number;
            lastRunAt?: string | null;
          };
          seriesDiscoveryStats = {
            seriesScannedTotal: Number(parsed?.seriesScannedTotal) || 0,
            discoveredGamesTotal: Number(parsed?.discoveredGamesTotal) || 0,
            lastRunAt: parsed?.lastRunAt || row.updated_at || null,
          };
        } catch {
          // ignore malformed JSON
        }
      } else if (row.key === 'catalog_coverage_stats') {
        try {
          const parsedCov = JSON.parse(row.value) as CatalogCoverageStats;
          if (parsedCov && typeof parsedCov === 'object' && parsedCov.igdb) {
            catalogCoverage = parsedCov;
          }
        } catch {
          // ignore malformed JSON
        }
      }
    }
  } catch {
    // Fallback if sync_state table is unmigrated
  }

  let canonicalMinId = 0;
  let canonicalMaxId = 0;
  let pendingCanonicalRows = 0;
  let maxGameStableId = 0;
  let totalSeriesRules = 0;
  const tailerConfig = getCanonicalTailerConfig(workerPlanTier);
  if (includeTableBounds) {
    try {
      const [minRow, maxRow, pendingRow, gameMaxRow, seriesCountRow] =
        await Promise.all([
          env.DB.prepare(
            'SELECT COALESCE(MIN(id), 0) as min_id FROM canonical_releases',
          ).first<{ min_id: number }>(),
          env.DB.prepare(
            'SELECT COALESCE(MAX(id), 0) as max_id FROM canonical_releases',
          ).first<{ max_id: number }>(),
          env.DB.prepare(
            `SELECT COUNT(*) as cnt
             FROM canonical_releases
             WHERE id > ?
               AND NOT (COALESCE(source, '') = 'nintendo_revised' AND (region = 'World' OR region IS NULL) AND serial_code IS NULL)`,
          )
            .bind(cursor)
            .first<{ cnt: number }>(),
          env.DB.prepare(
            'SELECT COALESCE(MAX(stable_id), 0) as max_stable_id FROM games',
          ).first<{ max_stable_id: number }>(),
          env.DB.prepare(
            `SELECT COUNT(DISTINCT TRIM(match_value)) as cnt
             FROM user_tracking_rules
             WHERE rule_type = 'series' AND is_ignored = 0 AND TRIM(match_value) != ''`,
          )
            .first<{ cnt: number }>()
            .catch(() => ({ cnt: 0 })),
        ]);
      canonicalMinId = Number(minRow?.min_id) || 0;
      canonicalMaxId = Number(maxRow?.max_id) || 0;
      pendingCanonicalRows = Number(pendingRow?.cnt) || 0;
      maxGameStableId = Number(gameMaxRow?.max_stable_id) || 0;
      totalSeriesRules = Number(seriesCountRow?.cnt) || 0;
    } catch {
      // Minimal test schemas may omit canonical_releases or platforms
    }
  }

  return {
    canonicalTailer: {
      cursor,
      canonicalMinId,
      canonicalMaxId,
      pendingCanonicalRows,
      writesUsedToday,
      dailyWriteBudget: tailerConfig.dailyWriteBudget,
      gamesIngestedToday,
      releasesIngestedToday,
      lastUpdatedAt,
      maxGameStableId,
    },
    igdbRolling: {
      cursorOffset: igdbSyncOffset,
      refreshedTotal: igdbRollingStats.refreshedTotal,
      updatedTotal: igdbRollingStats.updatedTotal,
      selfHealedRulesTotal: igdbRollingStats.selfHealedRulesTotal,
      lastRunAt: igdbRollingStats.lastRunAt,
    },
    seriesDiscovery: {
      cursor: seriesDiscoveryCursor,
      totalSeriesRules,
      seriesScannedTotal: seriesDiscoveryStats.seriesScannedTotal,
      discoveredGamesTotal: seriesDiscoveryStats.discoveredGamesTotal,
      lastRunAt: seriesDiscoveryStats.lastRunAt,
    },
    upstreamSources: {
      boutiquePreOrdersUpdatedAt,
      retailPreOrdersUpdatedAt,
      retailDealsUpdatedAt,
      switchRevisionsUpdatedAt,
      nsCollectorsUpdatedAt,
      amiiboCatalogUpdatedAt,
      catalogChunksUpdatedAt,
    },
    workerPlanTier,
    catalogDelivery,
    workerDatSync,
    catalogCoverage,
  };
}

/**
 * Rolling Watched-Series Discovery Cron (`watched_series_discovery`).
 * Discovers verified/likely physical console games in IGDB matching users' active
 * `rule_type = 'series'` rules, inserts missing games + releases, and triggers
 * tracking rule evaluation + watched-series Web Push notifications.
 */
export async function syncWorkerWatchedSeriesDiscovery(
  env: Env,
  options?: { seriesLimit?: number },
): Promise<{
  skipped: boolean;
  reason?: string;
  seriesScanned: number;
  ingestedGames: number;
  ingestedReleases: number;
  rulesApplied: number;
  cursor: number;
}> {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) {
    return {
      skipped: true,
      reason: 'missing_igdb_credentials',
      seriesScanned: 0,
      ingestedGames: 0,
      ingestedReleases: 0,
      rulesApplied: 0,
      cursor: 0,
    };
  }

  const ruleSeriesRows = await env.DB.prepare(
    `SELECT DISTINCT TRIM(match_value) AS series_name
     FROM user_tracking_rules
     WHERE rule_type = 'series' AND is_ignored = 0 AND TRIM(match_value) != ''
     ORDER BY series_name COLLATE NOCASE ASC`,
  ).all<{ series_name: string }>();

  const allSeries = (ruleSeriesRows.results || [])
    .map((r) => r.series_name)
    .filter(Boolean);
  if (allSeries.length === 0) {
    return {
      skipped: true,
      reason: 'no_series_rules',
      seriesScanned: 0,
      ingestedGames: 0,
      ingestedReleases: 0,
      rulesApplied: 0,
      cursor: 0,
    };
  }

  let currentCursor = 0;
  let prevStats = {
    seriesScannedTotal: 0,
    discoveredGamesTotal: 0,
    lastRunAt: null as string | null,
  };
  try {
    const { results: stateRows } = await env.DB.prepare(
      `SELECT key, value FROM sync_state
       WHERE key IN ('watched_series_discovery_cursor', 'watched_series_discovery_stats')`,
    ).all<{ key: string; value: string }>();
    for (const r of stateRows || []) {
      if (r.key === 'watched_series_discovery_cursor') {
        const n = parseInt(r.value, 10);
        if (Number.isFinite(n) && n >= 0) currentCursor = n;
      } else if (r.key === 'watched_series_discovery_stats') {
        const parsed = JSON.parse(r.value) as typeof prevStats;
        if (parsed && typeof parsed === 'object') {
          prevStats = {
            seriesScannedTotal: Number(parsed.seriesScannedTotal) || 0,
            discoveredGamesTotal: Number(parsed.discoveredGamesTotal) || 0,
            lastRunAt: parsed.lastRunAt ?? null,
          };
        }
      }
    }
  } catch {
    // Ignore sync_state fallback errors
  }

  const batchSize = Math.min(
    IGDB_MULTIQUERY_MAX,
    Math.max(1, options?.seriesLimit ?? IGDB_MULTIQUERY_MAX),
  );
  const startIdx = currentCursor % allSeries.length;
  const batchSeries: string[] = [];
  for (let i = 0; i < Math.min(batchSize, allSeries.length); i++) {
    batchSeries.push(allSeries[(startIdx + i) % allSeries.length]);
  }
  const nextCursor = (startIdx + batchSeries.length) % allSeries.length;

  const { byIgdbId: platformByIgdbId } = await loadPlatformLookupMaps(env);
  const trackedIgdbIds = Array.from(platformByIgdbId.keys()).filter(
    (id) => id > 0,
  );
  if (trackedIgdbIds.length === 0) {
    return {
      skipped: true,
      reason: 'no_tracked_platforms',
      seriesScanned: 0,
      ingestedGames: 0,
      ingestedReleases: 0,
      rulesApplied: 0,
      cursor: startIdx,
    };
  }

  const igdbPlatformList = trackedIgdbIds.join(',');
  const multiqueryBody = batchSeries
    .map((seriesName, idx) => {
      const term = sanitizeIgdbSearchTerm(seriesName);
      return `query games "s${idx}" { fields name, cover.url, cover.image_id, first_release_date, platforms.id, platforms.name, summary, genres.name, url, collections.name, franchises.name, category, game_type, ${IGDB_VERSION_PARENT_SELECT_FIELDS}, alternative_names.name, alternative_names.comment, game_localizations.name, game_localizations.region, game_localizations.region.name, game_localizations.region.identifier, game_localizations.cover.image_id, release_dates.platform, release_dates.region, release_dates.release_region, release_dates.date, remasters.id, remasters.name, remasters.platforms, expanded_games.id, expanded_games.name, expanded_games.platforms, ports.id, ports.name, ports.platforms, dlcs, expansions, standalone_expansions, involved_companies.company.name, involved_companies.publisher; where (collections.name ~ *"${term}"* | franchises.name ~ *"${term}"*) & platforms = (${igdbPlatformList}); sort first_release_date desc; limit 50; };`;
    })
    .join('\n');

  interface WatchedSeriesIgdbGame extends IgdbSearchCandidate {
    category?: number;
    game_type?: number;
    involved_companies?: Array<{
      company?: { name: string };
      publisher?: boolean;
    }>;
  }

  let mqResult: Array<{ name: string; result?: WatchedSeriesIgdbGame[] }>;
  try {
    mqResult = (await queryIGDBEdge(
      'multiquery',
      multiqueryBody,
      env,
    )) as Array<{
      name: string;
      result?: WatchedSeriesIgdbGame[];
    }>;
  } catch (err) {
    console.warn('[WatchedSeriesDiscovery] IGDB multiquery failed:', err);
    return {
      skipped: true,
      reason: 'igdb_query_failed',
      seriesScanned: 0,
      ingestedGames: 0,
      ingestedReleases: 0,
      rulesApplied: 0,
      cursor: startIdx,
    };
  }

  const candidates: Array<{
    game: WatchedSeriesIgdbGame;
    matchedSeries: string;
  }> = [];
  const seenCandIgdbIds = new Set<number>();
  for (const entry of mqResult || []) {
    // Safe regex boundary: strips series batch multiquery prefix (s0, s1, ...).
    const idx = parseInt((entry.name || '').replace(/^s/, ''), 10);
    const queriedSeries = Number.isFinite(idx) ? batchSeries[idx] : undefined;
    if (!queriedSeries) continue;
    const queriedLower = queriedSeries.trim().toLowerCase();

    for (const g of entry.result || []) {
      if (!g || !g.id || !g.name || !isOfficialIGDBGame(g)) continue;
      if (seenCandIgdbIds.has(g.id)) continue;

      const collectionsList =
        g.collections?.map((c) => c.name.trim()).filter(Boolean) || [];
      const franchisesList =
        g.franchises?.map((f) => f.name.trim()).filter(Boolean) || [];
      const collectionsStr = collectionsList.join(', ') || undefined;
      const franchisesStr = franchisesList.join(', ') || undefined;
      const computedSeries = computeGameCanonicalSeries({
        title: g.name,
        collections: collectionsStr,
        franchises: franchisesStr,
        collectionsList: collectionsList.length > 0 ? collectionsList : null,
        franchisesList: franchisesList.length > 0 ? franchisesList : null,
      });
      const belongsToSeries =
        Boolean(computedSeries) &&
        computedSeries!.toLowerCase() === queriedLower;
      if (!belongsToSeries) continue;

      seenCandIgdbIds.add(g.id);
      candidates.push({ game: g, matchedSeries: queriedSeries });
    }
  }

  let ingestedGamesCount = 0;
  let ingestedReleasesCount = 0;
  let rulesApplied = 0;

  if (candidates.length > 0) {
    const allLookupIgdbIds = Array.from(
      new Set(
        candidates
          .flatMap(({ game }) => [
            game.id,
            ...(typeof game.version_parent === 'object' &&
            game.version_parent?.id
              ? [game.version_parent.id]
              : typeof game.version_parent === 'number'
                ? [game.version_parent]
                : []),
            ...(game.remasters || []).map((r) =>
              typeof r === 'number' ? r : r.id,
            ),
            ...(game.expanded_games || []).map((r) =>
              typeof r === 'number' ? r : r.id,
            ),
            ...(game.ports || []).map((r) =>
              typeof r === 'number' ? r : r.id,
            ),
          ])
          .filter(
            (id): id is number => typeof id === 'number' && Number.isFinite(id),
          ),
      ),
    );
    const candidateTitles = Array.from(
      new Set(
        candidates
          .flatMap(({ game }) => [
            game.name!,
            typeof game.version_parent === 'object' && game.version_parent?.name
              ? game.version_parent.name
              : '',
          ])
          .filter(Boolean),
      ),
    );
    const candidateNormTitles = Array.from(
      new Set(
        candidates
          .flatMap(({ game }) => [
            normalizeTitleForMatching(game.name || ''),
            ...(typeof game.version_parent === 'object' &&
            game.version_parent?.name
              ? [normalizeTitleForMatching(game.version_parent.name)]
              : []),
            ...(game.alternative_names || []).map((a) =>
              normalizeTitleForMatching(a.name || ''),
            ),
          ])
          .filter(Boolean),
      ),
    );

    const existingSet = new Set<string>();
    const ownedRelatedPlatformSet = new Set<string>();

    for (let i = 0; i < allLookupIgdbIds.length; i += 80) {
      const chunk = allLookupIgdbIds.slice(i, i + 80);
      const ph = chunk.map(() => '?').join(',');
      const res = await env.DB.prepare(
        `SELECT stable_id, igdb_id, platform_id, title FROM games WHERE igdb_id IN (${ph})`,
      )
        .bind(...chunk)
        .all<{
          stable_id: number;
          igdb_id: number | null;
          platform_id: number;
          title: string;
        }>();
      for (const row of res.results || []) {
        if (row.igdb_id) {
          existingSet.add(`igdb-${row.igdb_id}-${row.platform_id}`);
          ownedRelatedPlatformSet.add(`${row.igdb_id}::${row.platform_id}`);
        }
        existingSet.add(
          `norm-${normalizeTitleForMatching(row.title)}-${row.platform_id}`,
        );
      }
    }

    for (let i = 0; i < candidateTitles.length; i += 80) {
      const chunk = candidateTitles.slice(i, i + 80);
      const ph = chunk.map(() => '?').join(',');
      const res = await env.DB.prepare(
        `SELECT platform_id, title FROM games WHERE (title COLLATE NOCASE) IN (${ph})`,
      )
        .bind(...chunk)
        .all<{ platform_id: number; title: string }>();
      for (const row of res.results || []) {
        existingSet.add(
          `norm-${normalizeTitleForMatching(row.title)}-${row.platform_id}`,
        );
      }
    }

    const canonicalByNorm = new Map<string, CanonicalRelease[]>();
    for (let i = 0; i < candidateNormTitles.length; i += 80) {
      const chunk = candidateNormTitles.slice(i, i + 80);
      const ph = chunk.map(() => '?').join(',');
      const res = await env.DB.prepare(
        `SELECT id, platform_id, raw_title, normalized_title, region, variants, rom_name, rom_crc, serial_code, publisher, notes, source
         FROM canonical_releases
         WHERE normalized_title IN (${ph})`,
      )
        .bind(...chunk)
        .all<CanonicalRelease>();
      for (const cr of res.results || []) {
        let list = canonicalByNorm.get(cr.normalized_title);
        if (!list) {
          list = [];
          canonicalByNorm.set(cr.normalized_title, list);
        }
        list.push(cr);
      }
    }

    const seenPlatformIds = new Set<number>();
    for (const { game } of candidates) {
      for (const igdbPid of extractIgdbPlatformIds(game.platforms)) {
        const rawPlat = platformByIgdbId.get(igdbPid);
        if (rawPlat) {
          seenPlatformIds.add(normalizeLegacyPlatformId(rawPlat.id));
        }
      }
    }
    const platGamesForGuard: Array<{
      stable_id: number;
      platform_id: number;
      title: string;
      igdb_id?: number | null;
      version_parent_igdb_id?: number | null;
      bundle_parent_id?: number | null;
      metadata_json?: string | null;
    }> = [];
    const usedNonBundleCanonIds = new Set<string>();
    const usedPlatformCrcs = new Set<string>();
    if (seenPlatformIds.size > 0) {
      try {
        const platChunks = Array.from(seenPlatformIds);
        const platPh = platChunks.map(() => '?').join(',');
        const [guardGamesRes, guardLinksRes] = await Promise.all([
          env.DB.prepare(
            `SELECT stable_id, platform_id, title, igdb_id, version_parent_igdb_id, bundle_parent_id, metadata_json
             FROM games
             WHERE platform_id IN (${platPh})`,
          )
            .bind(...platChunks)
            .all<{
              stable_id: number;
              platform_id: number;
              title: string;
              igdb_id: number | null;
              version_parent_igdb_id: number | null;
              bundle_parent_id: number | null;
              metadata_json: string | null;
            }>(),
          env.DB.prepare(
            `SELECT gr.game_id, gr.canonical_release_id, gr.variants, gr.rom_crc,
                    g.platform_id, g.title, g.igdb_id, g.version_parent_igdb_id, g.bundle_parent_id, g.metadata_json,
                    cr.raw_title AS cr_raw_title, cr.rom_name AS cr_rom_name
             FROM game_releases gr
             JOIN games g ON g.stable_id = gr.game_id
             LEFT JOIN canonical_releases cr ON cr.id = gr.canonical_release_id
             WHERE g.platform_id IN (${platPh})
               AND (gr.canonical_release_id IS NOT NULL OR (gr.rom_crc IS NOT NULL AND gr.rom_crc != ''))`,
          )
            .bind(...platChunks)
            .all<{
              game_id: number;
              canonical_release_id: number | null;
              variants: string | null;
              rom_crc: string | null;
              platform_id: number;
              title: string;
              igdb_id: number | null;
              version_parent_igdb_id: number | null;
              bundle_parent_id: number | null;
              metadata_json: string | null;
              cr_raw_title: string | null;
              cr_rom_name: string | null;
            }>(),
        ]);
        for (const pg of guardGamesRes.results || []) {
          platGamesForGuard.push(pg);
        }
        const seriesGuard = new CanonicalLinkingExclusivityGuard(
          platGamesForGuard,
        );
        for (const gl of guardLinksRes.results || []) {
          const isCompContainer = seriesGuard.isCompilationContainerGame({
            platform_id: gl.platform_id,
            title: gl.title,
            igdb_id: gl.igdb_id,
            version_parent_igdb_id: gl.version_parent_igdb_id,
            bundle_parent_id: gl.bundle_parent_id,
            metadata_json: gl.metadata_json,
          });
          if (!isCompContainer) {
            if (gl.canonical_release_id != null) {
              usedNonBundleCanonIds.add(
                `${gl.platform_id}::${gl.canonical_release_id}`,
              );
            }
            const crcUpper = (gl.rom_crc || '').trim().toUpperCase();
            if (crcUpper) {
              usedPlatformCrcs.add(`${gl.platform_id}::${crcUpper}`);
            }
          }
          if (gl.canonical_release_id != null) {
            seriesGuard.recordExistingLink(
              {
                stable_id: gl.game_id,
                platform_id: gl.platform_id,
                title: gl.title,
                igdb_id: gl.igdb_id,
                version_parent_igdb_id: gl.version_parent_igdb_id,
                bundle_parent_id: gl.bundle_parent_id,
                metadata_json: gl.metadata_json,
              },
              {
                id: gl.canonical_release_id,
                platform_id: gl.platform_id,
                raw_title: gl.cr_raw_title,
                rom_name: gl.cr_rom_name,
                variants: gl.variants,
              },
            );
          }
        }
        void seriesGuard;
      } catch {
        // Minimal test schemas safeguard
      }
    }
    const seriesExclusivityGuard = new CanonicalLinkingExclusivityGuard(
      platGamesForGuard,
    );
    if (seenPlatformIds.size > 0) {
      try {
        const platChunks = Array.from(seenPlatformIds);
        const platPh = platChunks.map(() => '?').join(',');
        const guardLinksRes = await env.DB.prepare(
          `SELECT gr.game_id, gr.canonical_release_id, gr.variants,
                  g.platform_id, g.title, g.igdb_id, g.version_parent_igdb_id, g.bundle_parent_id, g.metadata_json,
                  cr.raw_title AS cr_raw_title, cr.rom_name AS cr_rom_name
           FROM game_releases gr
           JOIN games g ON g.stable_id = gr.game_id
           LEFT JOIN canonical_releases cr ON cr.id = gr.canonical_release_id
           WHERE g.platform_id IN (${platPh})
             AND gr.canonical_release_id IS NOT NULL`,
        )
          .bind(...platChunks)
          .all<{
            game_id: number;
            canonical_release_id: number;
            variants: string | null;
            platform_id: number;
            title: string;
            igdb_id: number | null;
            version_parent_igdb_id: number | null;
            bundle_parent_id: number | null;
            metadata_json: string | null;
            cr_raw_title: string | null;
            cr_rom_name: string | null;
          }>();
        for (const gl of guardLinksRes.results || []) {
          seriesExclusivityGuard.recordExistingLink(
            {
              stable_id: gl.game_id,
              platform_id: gl.platform_id,
              title: gl.title,
              igdb_id: gl.igdb_id,
              version_parent_igdb_id: gl.version_parent_igdb_id,
              bundle_parent_id: gl.bundle_parent_id,
              metadata_json: gl.metadata_json,
            },
            {
              id: gl.canonical_release_id,
              platform_id: gl.platform_id,
              raw_title: gl.cr_raw_title,
              rom_name: gl.cr_rom_name,
              variants: gl.variants,
            },
          );
        }
      } catch {
        // Minimal test schemas safeguard
      }
    }

    const MAX_SERIES_DISCOVERY_GAMES_PER_RUN = 25;
    const usedSlugs = new Set<string>();
    const newlyIngestedForRules: Array<{
      stableId: number;
      platformId: number;
      canonicalSeries?: string | null;
      seriesTrackable?: boolean;
      title?: string;
      platformName?: string | null;
      gameSlug?: string;
      releases: Array<{ id: string; region: string | null }>;
    }> = [];

    for (const { game, matchedSeries } of candidates) {
      if (ingestedGamesCount >= MAX_SERIES_DISCOVERY_GAMES_PER_RUN) break;
      const gPlats = extractIgdbPlatformIds(game.platforms);
      const publisher =
        game.involved_companies?.find((ic) => ic.publisher)?.company?.name ||
        null;
      const altNames = (game.alternative_names || [])
        .map((a) => a.name)
        .filter(Boolean);
      const titleNorm = normalizeTitleForMatching(game.name || '');
      const igdbMeta = toIgdbGameMeta(game);
      const canonicalSeries =
        computeGameCanonicalSeries({
          title: game.name!,
          collections: igdbMeta.collections ?? undefined,
          franchises: igdbMeta.franchises ?? undefined,
          collectionsList: igdbMeta.collections_list,
          franchisesList: igdbMeta.franchises_list,
          metadata_json: igdbMeta.metadata_json,
        }) || matchedSeries;

      const candidateCanonicals = [
        ...(canonicalByNorm.get(titleNorm) || []),
        ...altNames.flatMap(
          (an) => canonicalByNorm.get(normalizeTitleForMatching(an)) || [],
        ),
      ];

      const seenLocalPlatIds = new Set<number>();
      for (const igdbPid of gPlats) {
        if (ingestedGamesCount >= MAX_SERIES_DISCOVERY_GAMES_PER_RUN) break;
        const localPlat = platformByIgdbId.get(igdbPid);
        if (!localPlat) continue;
        const effectiveLocalPid = normalizeLegacyPlatformId(localPlat.id);
        if (seenLocalPlatIds.has(effectiveLocalPid)) continue;
        seenLocalPlatIds.add(effectiveLocalPid);

        const platIgdbMeta = toIgdbGameMeta(game, {
          targetIgdbPlatformIds: [igdbPid],
        });
        const effTitle = platIgdbMeta.name || game.name!;
        const effNorm = normalizeTitleForMatching(effTitle);
        const effSeries =
          computeGameCanonicalSeries({
            title: effTitle,
            collections: platIgdbMeta.collections ?? undefined,
            franchises: platIgdbMeta.franchises ?? undefined,
            collectionsList: platIgdbMeta.collections_list,
            franchisesList: platIgdbMeta.franchises_list,
            metadata_json: platIgdbMeta.metadata_json,
          }) || canonicalSeries;
        const effCanonicals =
          effNorm !== titleNorm
            ? [...(canonicalByNorm.get(effNorm) || []), ...candidateCanonicals]
            : candidateCanonicals;

        if (
          existingSet.has(
            `igdb-${platIgdbMeta.igdb_id}-${effectiveLocalPid}`,
          ) ||
          existingSet.has(`norm-${effNorm}-${effectiveLocalPid}`)
        ) {
          continue;
        }

        const detection = detectPhysicalReleaseStatus({
          gameTitle: effTitle,
          platformId: effectiveLocalPid,
          parentPlatformId: null,
          alternativeNames: game.alternative_names,
          firstReleaseDate: platIgdbMeta.first_release_date,
          platformLaunchDate: localPlat.launchDate,
          publisher,
          igdbCategory: game.game_type ?? game.category,
          canonicalReleases: effCanonicals,
        });

        // Require verified_physical to avoid auto-ingesting unverified likely_physical entries
        if (detection.physical_status !== 'verified_physical') {
          continue;
        }

        const isSuppressed = shouldSuppressCrossGenBasePlatform({
          game: {
            id: platIgdbMeta.igdb_id,
            name: effTitle,
            first_release_date: platIgdbMeta.first_release_date,
            remasters: (game.remasters || []).filter(
              (r): r is IgdbRelatedEditionRef =>
                typeof r === 'object' && r !== null,
            ),
            expanded_games: (game.expanded_games || []).filter(
              (r): r is IgdbRelatedEditionRef =>
                typeof r === 'object' && r !== null,
            ),
            ports: (game.ports || []).filter(
              (r): r is IgdbRelatedEditionRef =>
                typeof r === 'object' && r !== null,
            ),
          },
          igdbPlatformId: igdbPid,
          platformLaunchDate: localPlat.launchDate,
          isBaseVerifiedPhysicalOnPlatform:
            detection.physical_status === 'verified_physical',
          isRelatedIgdbIdOwnedOnPlatform: (relIgdbId: number) =>
            ownedRelatedPlatformSet.has(`${relIgdbId}::${effectiveLocalPid}`),
        });
        if (isSuppressed) continue;

        const platReleaseDate = resolveIgdbPlatformReleaseDate(
          platIgdbMeta.release_dates,
          igdbPid,
          localPlat.launchDate,
          'USA',
          platIgdbMeta.first_release_date,
        );

        const sortedMatched = [...detection.matched_releases].sort(
          (a, b) =>
            getCanonicalSourcePriority(a.source) -
            getCanonicalSourcePriority(b.source),
        );
        const claimableReleases: typeof sortedMatched = [];
        for (const cr of sortedMatched) {
          if (usedNonBundleCanonIds.has(`${effectiveLocalPid}::${cr.id}`)) {
            continue;
          }
          const crCrc = (cr.rom_crc || '').trim().toUpperCase();
          if (crCrc && usedPlatformCrcs.has(`${effectiveLocalPid}::${crCrc}`)) {
            continue;
          }
          if (
            !seriesExclusivityGuard.canClaim(
              {
                stable_id: -1,
                platform_id: effectiveLocalPid,
                title: effTitle,
                igdb_id: platIgdbMeta.igdb_id,
                igdb_game_type: platIgdbMeta.game_type ?? null,
                version_parent_igdb_id:
                  platIgdbMeta.version_parent_igdb_id ?? null,
                bundle_parent_id: null,
                metadata_json: platIgdbMeta.metadata_json ?? null,
              },
              {
                id: cr.id,
                platform_id: effectiveLocalPid,
                raw_title: cr.raw_title,
                rom_name: cr.rom_name,
                variants: cr.variants,
                packin_host_normalized_title: cr.packin_host_normalized_title,
              },
            )
          ) {
            continue;
          }
          if (
            isCoarseReleaseSubsumedByExisting(
              claimableReleases.map((prev) => ({
                region: prev.region || 'USA',
                variants: isStorefrontExistenceSource(prev.source)
                  ? null
                  : prev.variants ||
                    platIgdbMeta.resolved_variant_label ||
                    null,
                source: prev.source ?? null,
              })),
              {
                region: cr.region || 'USA',
                variants: isStorefrontExistenceSource(cr.source)
                  ? null
                  : cr.variants || platIgdbMeta.resolved_variant_label || null,
                source: cr.source ?? null,
              },
            )
          ) {
            continue;
          }
          claimableReleases.push(cr);
        }
        if (claimableReleases.length === 0) continue;
        const releasesToCreate = claimableReleases.map((cr, idx) => {
          const relReg = cr.region || 'USA';
          return {
            slugSuffix:
              cr.rom_crc ||
              cr.serial_code ||
              cr.rom_name ||
              cr.region ||
              `rel-${idx + 1}`,
            region: relReg,
            variants: isStorefrontExistenceSource(cr.source)
              ? null
              : cr.variants || platIgdbMeta.resolved_variant_label || null,
            romName: cr.rom_name || null,
            romCrc: cr.rom_crc || null,
            releaseDate: platReleaseDate,
            imageUrl: resolveIgdbLocalizedCoverUrl(
              platIgdbMeta.game_localizations,
              relReg,
              platIgdbMeta.image_url,
            ),
            canonicalReleaseId: cr.id,
            verifiedSource: cr.source ?? null,
            serialCode: cr.serial_code ?? null,
            canonicalTitle: cr.raw_title ?? null,
            publisher: cr.publisher ?? null,
            notes: cr.notes ?? null,
          };
        });

        const inserted = await insertCatalogGameWithReleases(env, {
          title: effTitle,
          platformId: effectiveLocalPid,
          platformSlugHint: localPlat.displayName || localPlat.name,
          region: 'USA',
          canonicalSeries: effSeries,
          igdbMeta: platIgdbMeta,
          usedSlugs,
          releases: releasesToCreate,
        });
        if (!inserted) continue;
        const insertedDescriptor = {
          stable_id: -1,
          platform_id: effectiveLocalPid,
          title: effTitle,
          igdb_id: platIgdbMeta.igdb_id,
          igdb_game_type: platIgdbMeta.game_type ?? null,
          version_parent_igdb_id: platIgdbMeta.version_parent_igdb_id ?? null,
          bundle_parent_id: null,
          metadata_json: platIgdbMeta.metadata_json ?? null,
        };
        const isInsertedComp =
          seriesExclusivityGuard.isCompilationContainerGame(insertedDescriptor);
        for (const cr of claimableReleases) {
          seriesExclusivityGuard.markClaimed(insertedDescriptor, {
            id: cr.id,
            platform_id: effectiveLocalPid,
            raw_title: cr.raw_title,
            rom_name: cr.rom_name,
            variants: cr.variants,
            packin_host_normalized_title: cr.packin_host_normalized_title,
          });
          if (!isInsertedComp) {
            usedNonBundleCanonIds.add(`${effectiveLocalPid}::${cr.id}`);
            const crCrc = (cr.rom_crc || '').trim().toUpperCase();
            if (crCrc) {
              usedPlatformCrcs.add(`${effectiveLocalPid}::${crCrc}`);
            }
          }
        }

        existingSet.add(`igdb-${platIgdbMeta.igdb_id}-${effectiveLocalPid}`);
        existingSet.add(`norm-${effNorm}-${effectiveLocalPid}`);
        ingestedGamesCount++;
        ingestedReleasesCount += inserted.insertedReleases.length;
        newlyIngestedForRules.push({
          stableId: inserted.stableId,
          platformId: localPlat.id,
          canonicalSeries: effSeries,
          seriesTrackable: isSeriesTrackable({
            title: effTitle,
            collections: platIgdbMeta.collections,
            franchises: platIgdbMeta.franchises,
          }),
          title: effTitle,
          platformName: localPlat.displayName || localPlat.name,
          gameSlug: inserted.gameSlug,
          ...(inserted.existingReleaseIds
            ? {
                existingReleaseIds: inserted.existingReleaseIds,
                isExistingCatalogGame: true,
              }
            : {}),
          releases: inserted.insertedReleases,
        });
      }
    }

    if (newlyIngestedForRules.length > 0) {
      rulesApplied = await evaluateTrackingRulesForNewGames(
        env,
        newlyIngestedForRules,
        { notifySubscribers: true },
      );
      invalidateSeriesScanCache();
      await invalidateCatalogManifest(env);
      await markDbDirty(env);
    }
  }

  const nextStats = {
    seriesScannedTotal: prevStats.seriesScannedTotal + batchSeries.length,
    discoveredGamesTotal: prevStats.discoveredGamesTotal + ingestedGamesCount,
    lastRunAt: new Date().toISOString(),
  };

  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES ('watched_series_discovery_cursor', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      ).bind(String(nextCursor)),
      env.DB.prepare(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES ('watched_series_discovery_stats', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      ).bind(JSON.stringify(nextStats)),
    ]);
  } catch {
    // Ignore sync_state errors in minimal test schemas
  }

  return {
    skipped: false,
    seriesScanned: batchSeries.length,
    ingestedGames: ingestedGamesCount,
    ingestedReleases: ingestedReleasesCount,
    rulesApplied,
    cursor: nextCursor,
  };
}

/**
 * Steady-State Canonical Tailer (`DAILY_CATALOG_WRITE_BUDGET = 60,000` writes/day).
 * Materializes any newly added verified `canonical_releases` rows (`id > catalog_seed_cursor`)
 * into `games` + `game_releases` and evaluates `user_tracking_rules`.
 */
export async function syncWorkerBroadCatalogPopulation(env: Env): Promise<{
  skipped: boolean;
  reason?: string;
  cursor: number;
  ingestedGames: number;
  ingestedReleases: number;
  writesUsed: number;
  igdbMatched?: number;
  igdbTransientError?: boolean;
}> {
  const status = await getBroadCatalogSeedStatus(env, {
    includeTableBounds: false,
  });
  const tail = status.canonicalTailer;
  const tailerConfig = getCanonicalTailerConfig(status.workerPlanTier);

  if (tail.writesUsedToday >= tailerConfig.dailyWriteBudget) {
    return {
      skipped: true,
      reason: 'daily_budget_reached',
      cursor: tail.cursor,
      ingestedGames: 0,
      ingestedReleases: 0,
      writesUsed: 0,
    };
  }

  const tickWriteBudget = Math.min(
    tailerConfig.tickWriteBudget,
    tailerConfig.dailyWriteBudget - tail.writesUsedToday,
  );

  const currentCursor = tail.cursor;

  const sliceRes = await env.DB.prepare(
    `SELECT id, platform_id, raw_title, normalized_title, region, variants, also_released_as, packin_host_normalized_title, rom_name, rom_crc, serial_code, source
     FROM canonical_releases
     WHERE id > ?
       AND NOT (COALESCE(source, '') = 'nintendo_revised' AND (region = 'World' OR region IS NULL) AND serial_code IS NULL)
     ORDER BY id ASC
     LIMIT ?`,
  )
    .bind(currentCursor, tailerConfig.sliceLimit)
    .all<{
      id: number;
      platform_id: number;
      raw_title: string;
      normalized_title: string;
      region: string | null;
      variants: string | null;
      also_released_as: string | null;
      packin_host_normalized_title: string | null;
      rom_name: string | null;
      rom_crc: string | null;
      serial_code: string | null;
      source: string | null;
    }>();

  const slice = sliceRes.results || [];
  if (slice.length === 0) {
    return {
      skipped: true,
      reason: 'up_to_date',
      cursor: currentCursor,
      ingestedGames: 0,
      ingestedReleases: 0,
      writesUsed: 0,
    };
  }

  // Group slice rows by (platform_id, effective normalized title) where pack-in demo
  // discs route directly to their retail host game (`packin_host_normalized_title`).
  const groupsMap = new Map<
    string,
    {
      platform_id: number;
      normalized_title: string;
      raw_title: string;
      sampleRegion: string | null;
      sampleRomName: string | null;
      hasNonPackInInSlice: boolean;
      minSliceId: number;
      maxSliceId: number;
      sliceCrcs: Set<string>;
      sliceCanonicalIds: Set<number>;
      isRetailCatalog: boolean;
    }
  >();
  // Re-apply the current non-retail format filter and storefront hardware/multi-box bundle guard.
  const sliceMaxId = slice.reduce((m, r) => Math.max(m, r.id), currentCursor);
  for (const row of slice) {
    if (
      isIgnoredFormatRelease(row.raw_title, row.rom_name || '', row.platform_id)
    ) {
      continue;
    }
    if (
      row.source === 'retail_catalog' &&
      isStorefrontNonGameOrMultiBoxBundle(row.raw_title)
    ) {
      continue;
    }
    const isPackInRow = Boolean(row.packin_host_normalized_title?.trim());
    const cleanedTitle =
      row.source === 'retail_catalog'
        ? cleanRetailTitle(row.raw_title) || row.raw_title
        : row.raw_title;
    const effectiveNorm = isPackInRow
      ? row.packin_host_normalized_title!.trim()
      : row.normalized_title;
    const key = `${row.platform_id}::${effectiveNorm}`;
    const crcUpper = (row.rom_crc || '').trim().toUpperCase();
    const existing = groupsMap.get(key);
    if (!existing) {
      const sliceCrcs = new Set<string>();
      if (crcUpper) sliceCrcs.add(crcUpper);
      const sliceCanonicalIds = new Set<number>();
      if (row.id > 0) sliceCanonicalIds.add(row.id);
      groupsMap.set(key, {
        platform_id: row.platform_id,
        normalized_title: effectiveNorm,
        raw_title: cleanedTitle,
        sampleRegion: row.region ?? null,
        sampleRomName: row.rom_name ?? null,
        hasNonPackInInSlice: !isPackInRow,
        minSliceId: row.id,
        maxSliceId: row.id,
        sliceCrcs,
        sliceCanonicalIds,
        isRetailCatalog: row.source === 'retail_catalog',
      });
    } else {
      if (!isPackInRow && !existing.hasNonPackInInSlice) {
        existing.raw_title = cleanedTitle;
        existing.sampleRegion = row.region ?? existing.sampleRegion;
        existing.sampleRomName = row.rom_name ?? existing.sampleRomName;
        existing.hasNonPackInInSlice = true;
        existing.isRetailCatalog = row.source === 'retail_catalog';
      } else if (!existing.sampleRegion && row.region) {
        existing.sampleRegion = row.region;
      }
      if (!existing.sampleRomName && row.rom_name) {
        existing.sampleRomName = row.rom_name;
      }
      if (row.id < existing.minSliceId) {
        existing.minSliceId = row.id;
      }
      if (row.id > existing.maxSliceId) {
        existing.maxSliceId = row.id;
      }
      if (crcUpper) existing.sliceCrcs.add(crcUpper);
      if (row.id > 0) existing.sliceCanonicalIds.add(row.id);
    }
  }

  if (groupsMap.size === 0) {
    // Entire slice was non-retail: just advance the cursor past it.
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('catalog_seed_cursor', ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    )
      .bind(String(sliceMaxId))
      .run();
    return {
      skipped: false,
      cursor: sliceMaxId,
      ingestedGames: 0,
      ingestedReleases: 0,
      writesUsed: 0,
      igdbMatched: 0,
    };
  }

  const distinctPlatforms = Array.from(
    new Set(Array.from(groupsMap.values()).map((g) => g.platform_id)),
  );
  const distinctPlatformsWithSiblings =
    expandPlatformsWithRevisionSiblings(distinctPlatforms);
  const platformPlaceholders = distinctPlatforms.map(() => '?').join(',');
  const gameLookupPlaceholders = distinctPlatformsWithSiblings
    .map(() => '?')
    .join(',');
  const [platformsRes, existingGamesRes] = await Promise.all([
    env.DB.prepare(
      `SELECT id, display_name, igdb_id, launch_date FROM platforms WHERE id IN (${platformPlaceholders})`,
    )
      .bind(...distinctPlatforms)
      .all<{
        id: number;
        display_name: string;
        igdb_id: number | null;
        launch_date: string | null;
      }>(),
    env.DB.prepare(
      `SELECT stable_id, id, title, platform_id, igdb_id, version_parent_igdb_id, canonical_series, collections, franchises, bundle_parent_id, metadata_json
       FROM games
       WHERE platform_id IN (${gameLookupPlaceholders})`,
    )
      .bind(...distinctPlatformsWithSiblings)
      .all<{
        stable_id: number;
        id: string;
        title: string;
        platform_id: number;
        igdb_id: number | null;
        version_parent_igdb_id: number | null;
        canonical_series: string | null;
        collections: string | null;
        franchises: string | null;
        bundle_parent_id: number | null;
        metadata_json: string | null;
      }>(),
  ]);

  const platformNameById = new Map<number, string>();
  const platformIgdbIdById = new Map<number, number | null>();
  const platformLaunchDateById = new Map<number, string | null>();
  for (const p of platformsRes.results || []) {
    platformNameById.set(p.id, p.display_name);
    platformIgdbIdById.set(p.id, p.igdb_id ?? null);
    platformLaunchDateById.set(p.id, p.launch_date ?? null);
  }

  interface ExistingCatalogGameMeta {
    stable_id: number;
    id: string;
    title: string;
    platform_id: number;
    igdb_id: number | null;
    version_parent_igdb_id: number | null;
    canonical_series: string | null;
    collections: string | null;
    franchises: string | null;
    bundle_parent_id: number | null;
    metadata_json: string | null;
  }

  const existingGamesList = existingGamesRes.results || [];
  const broadExclusivityGuard = new CanonicalLinkingExclusivityGuard(
    existingGamesList,
  );
  const exactGameByPlatformNorm = new Map<string, ExistingCatalogGameMeta>();
  const existingGameByPlatformNorm = new Map<string, ExistingCatalogGameMeta>();
  const existingGamesByPlatformLinkerKey = new Map<
    string,
    ExistingCatalogGameMeta[]
  >();
  const existingGameByPlatformIgdb = new Map<string, ExistingCatalogGameMeta>();
  const existingGameByPlatformCrc = new Map<string, ExistingCatalogGameMeta>();
  const maxSortByPlatform = new Map<number, number>();

  const isIncomingTitleStructuralComp = (
    platformId: number,
    rawTitle: string,
    igdbMeta?: IgdbGameMeta | null,
  ): boolean =>
    isStructuralCompilationOrBundle({
      title: rawTitle,
      platform_id: platformId,
      igdb_id: igdbMeta?.igdb_id ?? null,
      igdb_game_type: igdbMeta?.game_type ?? null,
      version_parent_igdb_id: igdbMeta?.version_parent_igdb_id ?? null,
      metadata_json: igdbMeta?.metadata_json ?? null,
      hasStandaloneGame: (cand) =>
        broadExclusivityGuard.hasEntity(platformId, cand),
    }) || findCanonicalBundle(rawTitle, platformId) !== null;

  const existingGameAlternativesById = new Map<
    number,
    Array<{ name: string; comment?: string }>
  >();
  const IGDB_REGION_ID_TO_COMMENT: Record<number, string> = {
    1: 'North American title',
    2: 'Korean title',
    3: 'Japanese title',
    4: 'European title',
    5: 'Australian title',
    6: 'New Zealand title',
    7: 'Chinese title',
    8: 'Worldwide',
  };

  const indexGameLinkerKeys = (
    meta: ExistingCatalogGameMeta,
    extraTitles: string[] = [],
  ): void => {
    const addLinkerKey = (lk: string): void => {
      if (!lk) return;
      const mapKey = `${meta.platform_id}::${lk}`;
      const bucket = existingGamesByPlatformLinkerKey.get(mapKey);
      if (bucket) {
        if (!bucket.some((x) => x.stable_id === meta.stable_id)) {
          bucket.push(meta);
        }
      } else {
        existingGamesByPlatformLinkerKey.set(mapKey, [meta]);
      }
    };

    const titlesToIndex = [meta.title, ...extraTitles];
    if (meta.igdb_id == null) {
      const unlinkedStubBase = extractPhysicalEditionForVariant(
        meta.title,
      ).baseTitle;
      if (
        unlinkedStubBase &&
        unlinkedStubBase.length >= 3 &&
        unlinkedStubBase !== meta.title
      ) {
        titlesToIndex.push(unlinkedStubBase);
      }
    }
    for (const srcTitle of titlesToIndex) {
      for (const lk of buildCanonicalLinkerMatchKeys(srcTitle)) {
        addLinkerKey(lk);
      }
    }
    if (
      meta.metadata_json &&
      (meta.metadata_json.includes('"alternative_names"') ||
        meta.metadata_json.includes('"game_localizations"'))
    ) {
      try {
        const parsed = JSON.parse(meta.metadata_json) as {
          alternative_names?: Array<{ name?: string; comment?: string }>;
          game_localizations?: Array<{
            name?: string;
            region?: number | { name?: string };
          }>;
        };
        const altEntries: Array<{ name: string; comment?: string }> = [];
        const isMetaComp =
          broadExclusivityGuard.isCompilationContainerGame(meta);
        for (const alt of parsed.alternative_names || []) {
          const altName = (alt?.name || '').trim();
          const altComment = String(alt?.comment || '');
          // Safe regex boundary: counts whitespace-delimited words in IGDB alias to allow descriptive 3+-word abbreviations (`C5`).
          const altWordCount = altName.split(/\s+/).filter(Boolean).length;
          // Safe regex boundary: excludes executable filenames and IGDB comment flags (executable/acronym/working title/short, plus <3-word abbreviations).
          const isBlockedAbbrev =
            /abbreviation/i.test(altComment) && altWordCount < 3;
          const isOwnedByOtherOnPlat =
            !isMetaComp &&
            broadExclusivityGuard.hasVerbatimOwnerOnPlatform(
              meta.platform_id,
              altName,
              meta.stable_id,
              meta.igdb_id,
            );
          if (
            altName.length >= 4 &&
            // Safe regex boundary: rejects executable filename extensions in alternate-name strings.
            !/\.(?:exe|app|bat|sh)$/i.test(altName) &&
            // Safe regex boundary: rejects non-title IGDB alias qualifiers (`executable`, `acronym`, `working title`, `short`).
            !/executable|acronym|working\s+title|short/i.test(altComment) &&
            !isBlockedAbbrev &&
            !isOwnedByOtherOnPlat
          ) {
            altEntries.push({
              name: altName,
              comment: altComment || undefined,
            });
            addLinkerKey(normalizeTitleForMatching(altName));
            const numeralVol = normalizeSafeSequelNumerals(
              // Safe regex boundary: abbreviates full word volume -> vol when indexing alternate linker keys.
              altName.replace(/\bvolume\b/gi, 'vol'),
            );
            if (numeralVol !== altName) {
              addLinkerKey(normalizeTitleForMatching(numeralVol));
            }
          }
        }
        for (const loc of parsed.game_localizations || []) {
          const locName = (loc?.name || '').trim();
          if (locName.length < 2) continue;
          const locComment =
            typeof loc.region === 'number'
              ? IGDB_REGION_ID_TO_COMMENT[loc.region]
              : loc.region && typeof loc.region.name === 'string'
                ? loc.region.name
                : undefined;
          altEntries.push({ name: locName, comment: locComment });
          if (locName.length >= 4) {
            addLinkerKey(normalizeTitleForMatching(locName));
          }
        }
        if (altEntries.length > 0) {
          existingGameAlternativesById.set(meta.stable_id, altEntries);
        }
      } catch {
        // ignore malformed metadata_json
      }
    }
  };

  for (const g of existingGamesList) {
    const meta: ExistingCatalogGameMeta = {
      stable_id: g.stable_id,
      id: g.id,
      title: g.title,
      platform_id: g.platform_id,
      igdb_id: g.igdb_id ?? null,
      version_parent_igdb_id: g.version_parent_igdb_id ?? null,
      canonical_series: g.canonical_series ?? null,
      collections: g.collections ?? null,
      franchises: g.franchises ?? null,
      bundle_parent_id: g.bundle_parent_id ?? null,
      metadata_json: g.metadata_json ?? null,
    };
    if (
      g.bundle_parent_id == null &&
      g.igdb_id != null &&
      g.igdb_id > 0 &&
      !existingGameByPlatformIgdb.has(`${g.platform_id}::${g.igdb_id}`)
    ) {
      existingGameByPlatformIgdb.set(`${g.platform_id}::${g.igdb_id}`, meta);
    }
    const norm = normalizeTitleForMatching(g.title);
    if (norm && !exactGameByPlatformNorm.has(`${g.platform_id}::${norm}`)) {
      exactGameByPlatformNorm.set(`${g.platform_id}::${norm}`, meta);
    }
    const strippedNorm = normalizeTitleForMatching(
      stripEditionSuffix(g.title, {
        hasEntity: (cand) =>
          broadExclusivityGuard.hasEntity(g.platform_id, cand),
      }),
    );
    if (
      strippedNorm &&
      !existingGameByPlatformNorm.has(`${g.platform_id}::${strippedNorm}`)
    ) {
      existingGameByPlatformNorm.set(`${g.platform_id}::${strippedNorm}`, meta);
    }
    if (norm) {
      existingGameByPlatformNorm.set(`${g.platform_id}::${norm}`, meta);
    }
    indexGameLinkerKeys(meta);
  }

  const matchesCompilationPerDiscPrefix = (
    candTitle: string,
    relTitle: string,
  ): boolean => {
    if (!relTitle.includes(' - ')) return false;
    const cNorm = normalizeTitleForMatching(candTitle);
    if (!cNorm || cNorm.length < 5) return false;
    const parts = relTitle.split(' - ');
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join(' - ').trim();
      if (
        prefix &&
        normalizeTitleForMatching(prefix) === cNorm &&
        areCanonicalTitlesSequelCompatible(prefix, candTitle)
      ) {
        return true;
      }
    }
    return false;
  };

  const isCompilationGameMatchingIncomingRelease = (
    cand: ExistingCatalogGameMeta,
    platformId: number,
    rawTitle: string,
    igdbMeta?: IgdbGameMeta | null,
    sampleRegion?: string | null,
    sampleRomName?: string | null,
  ): boolean => {
    const cleanRelTitle = cleanCanonicalDisplayTitle(rawTitle) || rawTitle;
    const rawNoExt = (sampleRomName || cleanRelTitle)
      // Safe regex boundary: strips deterministic ROM extensions before alternative-name region validation.
      .replace(/\.(?:xiso\.iso|[a-z0-9]{2,4})$/i, '')
      .trim();
    const alts = existingGameAlternativesById.get(cand.stable_id);
    if (matchesCompilationPerDiscPrefix(cand.title, cleanRelTitle)) {
      return true;
    }
    if (
      alts &&
      alts.length > 0 &&
      gameMatchesReleaseWithAlternatives(
        cand.title,
        cleanRelTitle,
        rawNoExt,
        platformId,
        alts,
        sampleRegion,
        {
          isCompilationGame:
            broadExclusivityGuard.isCompilationContainerGame(cand),
          isTitleOwnedByOtherGame: (candTitle) =>
            broadExclusivityGuard.hasVerbatimOwnerOnPlatform(
              cand.platform_id,
              candTitle,
              cand.stable_id,
              cand.igdb_id,
            ),
        },
      ) &&
      (normalizeTitleForMatching(cand.title) !==
        normalizeTitleForMatching(cleanRelTitle) ||
        areCanonicalTitlesSequelCompatible(rawTitle, cand.title))
    ) {
      return true;
    }
    if (
      areCanonicalTitlesSequelCompatible(rawTitle, cand.title) &&
      gameMatchesReleaseWithAlternatives(
        cand.title,
        cleanRelTitle,
        rawNoExt,
        platformId,
        undefined,
        sampleRegion,
      )
    ) {
      return true;
    }
    if (
      igdbMeta?.igdb_id != null &&
      cand.igdb_id != null &&
      igdbMeta.igdb_id === cand.igdb_id
    ) {
      return true;
    }
    return false;
  };

  const findExistingGameByIncomingLinkerKeys = (
    platformId: number,
    rawTitle: string,
    igdbMeta?: IgdbGameMeta | null,
    sampleRegion?: string | null,
    sampleRomName?: string | null,
  ): ExistingCatalogGameMeta | null => {
    const isComp = isIncomingTitleStructuralComp(
      platformId,
      rawTitle,
      igdbMeta,
    );
    const cleanRelTitle = cleanCanonicalDisplayTitle(rawTitle) || rawTitle;
    const rawNoExt = (sampleRomName || cleanRelTitle)
      // Safe regex boundary: strips deterministic ROM extensions before alternative-name region validation.
      .replace(/\.(?:xiso\.iso|[a-z0-9]{2,4})$/i, '')
      .trim();
    const keyCandidates = new Set<string>(
      buildCanonicalLinkerMatchKeys(rawTitle),
    );
    const extractedBase = extractPhysicalEditionForVariant(rawTitle, {
      hasEntity: (cand) => broadExclusivityGuard.hasEntity(platformId, cand),
    }).baseTitle;
    if (extractedBase && extractedBase !== rawTitle) {
      for (const lk of buildCanonicalLinkerMatchKeys(extractedBase)) {
        keyCandidates.add(lk);
      }
    }
    const compPrefixKeyCandidates = new Set<string>();
    if (cleanRelTitle.includes(' - ')) {
      const dashParts = cleanRelTitle.split(' - ');
      for (let i = 1; i < dashParts.length; i++) {
        const prefix = dashParts.slice(0, i).join(' - ').trim();
        if (prefix.length >= 5) {
          for (const lk of buildCanonicalLinkerMatchKeys(prefix)) {
            if (!keyCandidates.has(lk)) compPrefixKeyCandidates.add(lk);
          }
        }
      }
    }
    const allLookupKeys = [
      ...Array.from(keyCandidates).map((lk) => ({ lk, prefixOnly: false })),
      ...Array.from(compPrefixKeyCandidates).map((lk) => ({
        lk,
        prefixOnly: true,
      })),
    ];
    const matches = new Map<number, ExistingCatalogGameMeta>();
    for (const { lk, prefixOnly } of allLookupKeys) {
      const bucket =
        existingGamesByPlatformLinkerKey.get(`${platformId}::${lk}`) || [];
      for (const cand of bucket) {
        const candIsComp =
          broadExclusivityGuard.isCompilationContainerGame(cand);
        if (prefixOnly && !candIsComp) continue;
        if (
          broadExclusivityGuard.isEditionOwnedByAnotherGame(
            cand,
            rawTitle,
            platformId,
          )
        ) {
          continue;
        }
        // Safe regex boundary: prevents standalone Bonus Disc entries from claiming standard non-bonus canonical releases.
        if (
          /\bbonus(?:\s+content)?\s+(?:disc|dvd|cd)\b/i.test(cand.title) &&
          !/\bbonus\b/i.test(rawTitle)
        ) {
          continue;
        }
        const alts = existingGameAlternativesById.get(cand.stable_id);
        const matchedViaAlt =
          !buildCanonicalLinkerMatchKeys(cand.title).includes(lk) &&
          Boolean(alts && alts.length > 0);
        if (candIsComp === isComp) {
          const seqOk =
            areCanonicalTitlesSequelCompatible(rawTitle, cand.title) ||
            (candIsComp &&
              isCompilationGameMatchingIncomingRelease(
                cand,
                platformId,
                rawTitle,
                igdbMeta,
                sampleRegion,
                sampleRomName,
              )) ||
            (matchedViaAlt &&
              gameMatchesReleaseWithAlternatives(
                cand.title,
                cleanRelTitle,
                rawNoExt,
                platformId,
                alts,
                sampleRegion,
                {
                  isCompilationGame: candIsComp,
                  isTitleOwnedByOtherGame: (candTitle) =>
                    broadExclusivityGuard.hasVerbatimOwnerOnPlatform(
                      cand.platform_id,
                      candTitle,
                      cand.stable_id,
                      cand.igdb_id,
                    ),
                },
              ));
          if (!seqOk) {
            continue;
          }
          if (
            alts &&
            alts.length > 0 &&
            (sampleRegion || sampleRomName) &&
            matchedViaAlt &&
            !gameMatchesReleaseWithAlternatives(
              cand.title,
              cleanRelTitle,
              rawNoExt,
              platformId,
              alts,
              sampleRegion,
              {
                isCompilationGame: candIsComp,
                isTitleOwnedByOtherGame: (candTitle) =>
                  broadExclusivityGuard.hasVerbatimOwnerOnPlatform(
                    cand.platform_id,
                    candTitle,
                    cand.stable_id,
                    cand.igdb_id,
                  ),
              },
            )
          ) {
            continue;
          }
          matches.set(cand.stable_id, cand);
        } else if (
          candIsComp &&
          !isComp &&
          (cand.igdb_id != null ||
            hasMetadataConstituentGames(cand.metadata_json)) &&
          (igdbMeta?.igdb_id == null || igdbMeta.igdb_id === cand.igdb_id) &&
          isCompilationGameMatchingIncomingRelease(
            cand,
            platformId,
            rawTitle,
            igdbMeta,
            sampleRegion,
            sampleRomName,
          )
        ) {
          matches.set(cand.stable_id, cand);
        }
      }
    }
    if (matches.size === 1) {
      return Array.from(matches.values())[0];
    }
    if (matches.size > 1) {
      const withIgdb = Array.from(matches.values()).filter(
        (m) => m.igdb_id != null && m.igdb_id > 0,
      );
      if (withIgdb.length === 1) return withIgdb[0];
    }
    return null;
  };

  // Pre-fetch existing game holders for slice canonical_release_ids via idx_game_releases_canonical_release_id
  // so broadExclusivityGuard and holder resolution see prior links across the whole catalog.
  const allSliceCanonIds = new Set<number>();
  for (const group of groupsMap.values()) {
    for (const cid of group.sliceCanonicalIds) {
      allSliceCanonIds.add(cid);
    }
  }
  const existingGamesByCanonicalId = new Map<
    number,
    ExistingCatalogGameMeta[]
  >();
  if (allSliceCanonIds.size > 0) {
    const cidList = Array.from(allSliceCanonIds);
    for (let i = 0; i < cidList.length; i += 80) {
      const chunk = cidList.slice(i, i + 80);
      const ph = chunk.map(() => '?').join(',');
      const holderRes = await env.DB.prepare(
        `SELECT gr.canonical_release_id, gr.variants,
                g.stable_id, g.id, g.title, g.platform_id, g.igdb_id, g.version_parent_igdb_id,
                g.canonical_series, g.collections, g.franchises, g.bundle_parent_id, g.metadata_json,
                cr.raw_title AS cr_raw_title, cr.rom_name AS cr_rom_name
         FROM game_releases gr
         JOIN games g ON g.stable_id = gr.game_id
         LEFT JOIN canonical_releases cr ON cr.id = gr.canonical_release_id
         WHERE gr.canonical_release_id IN (${ph})`,
      )
        .bind(...chunk)
        .all<
          ExistingCatalogGameMeta & {
            canonical_release_id: number;
            variants: string | null;
            cr_raw_title: string | null;
            cr_rom_name: string | null;
          }
        >();
      for (const row of holderRes.results || []) {
        broadExclusivityGuard.recordExistingLink(row, {
          id: row.canonical_release_id,
          platform_id: row.platform_id,
          raw_title: row.cr_raw_title,
          rom_name: row.cr_rom_name,
          variants: row.variants,
        });
        const list = existingGamesByCanonicalId.get(row.canonical_release_id);
        if (list) {
          if (!list.some((x) => x.stable_id === row.stable_id)) {
            list.push(row);
          }
        } else {
          existingGamesByCanonicalId.set(row.canonical_release_id, [row]);
        }
      }
    }
  }

  const findExistingGameByCanonicalHolders = (
    platformId: number,
    canonicalIds: Iterable<number>,
    rawTitle: string,
    igdbMeta?: IgdbGameMeta | null,
    sampleRegion?: string | null,
    sampleRomName?: string | null,
  ): ExistingCatalogGameMeta | null => {
    const incomingIsComp = isIncomingTitleStructuralComp(
      platformId,
      rawTitle,
      igdbMeta,
    );
    const matches = new Map<number, ExistingCatalogGameMeta>();
    for (const cid of canonicalIds) {
      for (const holder of existingGamesByCanonicalId.get(cid) || []) {
        if (holder.platform_id !== platformId) continue;
        const holderIsComp =
          broadExclusivityGuard.isCompilationContainerGame(holder);
        const igdbLinkedMatch =
          igdbMeta?.igdb_id != null &&
          holder.igdb_id != null &&
          (holder.igdb_id === igdbMeta.igdb_id ||
            igdbMeta.version_parent_igdb_id === holder.igdb_id ||
            holder.version_parent_igdb_id === igdbMeta.igdb_id);
        if (
          igdbMeta?.igdb_id != null &&
          holder.igdb_id != null &&
          !igdbLinkedMatch
        ) {
          continue;
        }
        if (holderIsComp) {
          if (!igdbLinkedMatch) {
            if (
              igdbMeta?.igdb_id != null &&
              holder.igdb_id != null &&
              igdbMeta.igdb_id !== holder.igdb_id
            ) {
              continue;
            }
            if (
              !isCompilationGameMatchingIncomingRelease(
                holder,
                platformId,
                rawTitle,
                igdbMeta,
                sampleRegion,
                sampleRomName,
              )
            ) {
              continue;
            }
          }
        } else if (incomingIsComp) {
          // Never collapse an incoming multi-game combo pack into a standalone constituent single game.
          if (!igdbLinkedMatch) continue;
        } else {
          if (
            !igdbLinkedMatch &&
            !areCanonicalTitlesSequelCompatible(rawTitle, holder.title)
          ) {
            continue;
          }
        }
        if (
          broadExclusivityGuard.isEditionOwnedByAnotherGame(
            holder,
            rawTitle,
            platformId,
          )
        ) {
          continue;
        }
        matches.set(holder.stable_id, holder);
      }
    }
    if (matches.size === 1) {
      return Array.from(matches.values())[0];
    }
    if (matches.size > 1) {
      const withIgdb = Array.from(matches.values()).filter(
        (m) => m.igdb_id != null && m.igdb_id > 0,
      );
      if (withIgdb.length === 1) return withIgdb[0];
    }
    return null;
  };

  // Pre-fetch existing (platform_id, rom_crc) matches via idx_game_releases_rom_crc
  // for candidate non-compilation groups not already matched by title.
  const unmatchedSliceCrcs = new Set<string>();
  for (const [key, group] of groupsMap) {
    if (existingGameByPlatformNorm.has(key)) continue;
    if (isIncomingTitleStructuralComp(group.platform_id, group.raw_title)) {
      continue;
    }
    for (const crc of group.sliceCrcs) {
      unmatchedSliceCrcs.add(crc);
    }
  }
  if (unmatchedSliceCrcs.size > 0) {
    const crcVariants = Array.from(unmatchedSliceCrcs).flatMap((c) => {
      const lower = c.toLowerCase();
      return lower === c ? [c] : [c, lower];
    });
    for (let i = 0; i < crcVariants.length; i += 80) {
      const chunk = crcVariants.slice(i, i + 80);
      const ph = chunk.map(() => '?').join(',');
      const crcRes = await env.DB.prepare(
        `SELECT gr.rom_crc, g.stable_id, g.id, g.title, g.platform_id, g.igdb_id, g.version_parent_igdb_id,
                g.canonical_series, g.collections, g.franchises, g.bundle_parent_id, g.metadata_json
         FROM game_releases gr
         JOIN games g ON g.stable_id = gr.game_id
         WHERE gr.rom_crc IN (${ph})
           AND gr.rom_crc IS NOT NULL
           AND gr.rom_crc != ''`,
      )
        .bind(...chunk)
        .all<ExistingCatalogGameMeta & { rom_crc: string }>();
      for (const row of crcRes.results || []) {
        if (broadExclusivityGuard.isCompilationContainerGame(row)) {
          continue;
        }
        const k = `${row.platform_id}::${row.rom_crc.trim().toUpperCase()}`;
        if (!existingGameByPlatformCrc.has(k)) {
          existingGameByPlatformCrc.set(k, row);
        }
      }
    }
  }

  let tickWritesUsed = 0;
  let ingestedGamesCount = 0;
  let ingestedReleasesCount = 0;
  let igdbMatchedCount = 0;
  let anyReleasesChanged = false;
  let nextCursor = currentCursor;
  let nextGameStableId: number | null = null;

  // Resolve IGDB metadata up front for groups that will be inserted, so each new game
  // row carries igdb_id / cover / summary in its single INSERT (no follow-up UPDATE).
  const igdbLookupItems: Array<{
    key: string;
    title: string;
    normalizedTitle: string;
    igdbPlatformId: number | null;
    trackerPlatformId?: number | null;
    platformLaunchDate?: string | null;
  }> = [];
  for (const [key, group] of groupsMap) {
    if (existingGameByPlatformNorm.has(key)) continue;
    if (
      findExistingGameByIncomingLinkerKeys(
        group.platform_id,
        group.raw_title,
        null,
        group.sampleRegion,
        group.sampleRomName,
      )
    ) {
      continue;
    }
    if (
      findExistingGameByCanonicalHolders(
        group.platform_id,
        group.sliceCanonicalIds,
        group.raw_title,
        null,
        group.sampleRegion,
        group.sampleRomName,
      )
    ) {
      continue;
    }
    if (!group.hasNonPackInInSlice) continue;
    const title = cleanCanonicalDisplayTitle(group.raw_title);
    igdbLookupItems.push({
      key,
      title,
      normalizedTitle: normalizeTitleForMatching(title),
      igdbPlatformId: platformIgdbIdById.get(group.platform_id) ?? null,
      trackerPlatformId: group.platform_id,
      platformLaunchDate: platformLaunchDateById.get(group.platform_id) ?? null,
    });
  }
  let igdbHadTransientError = false;
  const igdbMetaByGroup = await fetchIgdbMetadataForTitles(
    env,
    igdbLookupItems,
    {
      onTransientError: () => {
        igdbHadTransientError = true;
      },
    },
  );
  const newlyIngestedForTracking: Array<{
    stableId: number;
    platformId: number;
    igdbId?: number | null;
    hasVerifiedCombo?: boolean;
    canonicalSeries: string;
    seriesTrackable: boolean;
    title?: string;
    platformName?: string | null;
    gameSlug?: string;
    existingReleaseIds?: string[];
    isExistingCatalogGame?: boolean;
    releases: Array<{
      id: string;
      region: string | null;
      variants?: string | null;
      romName?: string | null;
    }>;
  }> = [];

  let stoppedEarly = false;
  let minUnfinishedSliceId = Number.POSITIVE_INFINITY;
  const orderedGroups = Array.from(groupsMap.values()).sort(
    (a, b) => a.minSliceId - b.minSliceId,
  );
  for (const group of orderedGroups) {
    type CanonicalGroupReleaseRow = {
      id: number;
      raw_title: string;
      region: string | null;
      variants: string | null;
      also_released_as: string | null;
      packin_host_normalized_title: string | null;
      rom_name: string | null;
      rom_crc: string | null;
      serial_code: string | null;
      publisher: string | null;
      notes?: string | null;
      source: string | null;
    };
    // Fetch verified canonical releases via two indexed queries (primary title + pack-in host)
    const [allRelRes, packInRelRes] = await Promise.all([
      env.DB.prepare(
        `SELECT id, raw_title, region, variants, also_released_as, packin_host_normalized_title, rom_name, rom_crc, serial_code, publisher, notes, source
         FROM canonical_releases
         WHERE platform_id = ?
           AND normalized_title = ?
           AND packin_host_normalized_title IS NULL
           AND NOT (COALESCE(source, '') = 'nintendo_revised' AND (region = 'World' OR region IS NULL) AND serial_code IS NULL)
         ORDER BY id ASC`,
      )
        .bind(group.platform_id, group.normalized_title)
        .all<CanonicalGroupReleaseRow>(),
      env.DB.prepare(
        `SELECT id, raw_title, region, variants, also_released_as, packin_host_normalized_title, rom_name, rom_crc, serial_code, publisher, notes, source
         FROM canonical_releases
         WHERE platform_id = ?
           AND packin_host_normalized_title = ?
         ORDER BY id ASC`,
      )
        .bind(group.platform_id, group.normalized_title)
        .all<CanonicalGroupReleaseRow>(),
    ]);

    const combinedRelMap = new Map<number, CanonicalGroupReleaseRow>();
    for (const r of allRelRes.results || []) {
      combinedRelMap.set(r.id, r);
    }
    for (const r of packInRelRes.results || []) {
      combinedRelMap.set(r.id, r);
    }

    const canonicalRels = Array.from(combinedRelMap.values())
      .sort((a, b) => a.id - b.id)
      .filter(
        (r) =>
          !isIgnoredFormatRelease(
            r.raw_title,
            r.rom_name || '',
            group.platform_id,
          ) &&
          !(
            r.source === 'retail_catalog' &&
            isStorefrontNonGameOrMultiBoxBundle(r.raw_title)
          ),
      );
    if (canonicalRels.length === 0) {
      nextCursor = Math.max(nextCursor, group.maxSliceId);
      continue;
    }

    const hasPrimaryCanonical = canonicalRels.some(
      (r) => !r.packin_host_normalized_title,
    );

    const hasAuthoritativeNonTier4Source = canonicalRels.some(
      (r) => r.source !== 'retail_catalog' && r.source !== 'lgn',
    );
    const siblingPlatformId = getHardwareRevisionSiblingPlatformId(
      group.platform_id,
    );

    const isValidMatchForGroup = (cand: ExistingCatalogGameMeta): boolean => {
      const desc = {
        ...cand,
        alternative_names:
          existingGameAlternativesById.get(cand.stable_id) ?? null,
      };
      return canonicalRels.some(
        (cr) =>
          broadExclusivityGuard.validateMatchSequelAndAlias(desc, cr).valid,
      );
    };

    const groupKey = `${group.platform_id}::${group.normalized_title}`;
    const igdbMeta = igdbMetaByGroup.get(groupKey) || null;
    const directExactGame = exactGameByPlatformNorm.get(groupKey) || null;
    let existingGame =
      directExactGame && isValidMatchForGroup(directExactGame)
        ? directExactGame
        : null;
    if (!existingGame) {
      const fallbackCand =
        existingGameByPlatformNorm.get(groupKey) ||
        findExistingGameByIncomingLinkerKeys(
          group.platform_id,
          group.raw_title,
          igdbMeta,
          group.sampleRegion,
          group.sampleRomName,
        );
      if (
        fallbackCand &&
        !broadExclusivityGuard.isEditionOwnedByAnotherGame(
          fallbackCand,
          group.raw_title,
          group.platform_id,
        ) &&
        isValidMatchForGroup(fallbackCand)
      ) {
        existingGame = fallbackCand;
      }
    }
    if (!existingGame && igdbMeta?.igdb_id) {
      const igdbCand =
        existingGameByPlatformIgdb.get(
          `${group.platform_id}::${igdbMeta.igdb_id}`,
        ) || null;
      if (
        igdbCand &&
        !broadExclusivityGuard.isEditionOwnedByAnotherGame(
          igdbCand,
          group.raw_title,
          group.platform_id,
        ) &&
        isValidMatchForGroup(igdbCand)
      ) {
        existingGame = igdbCand;
      }
    }
    if (
      !existingGame &&
      !hasAuthoritativeNonTier4Source &&
      siblingPlatformId !== null
    ) {
      const siblingKey = `${siblingPlatformId}::${group.normalized_title}`;
      const sibCand =
        exactGameByPlatformNorm.get(siblingKey) ||
        existingGameByPlatformNorm.get(siblingKey) ||
        findExistingGameByIncomingLinkerKeys(
          siblingPlatformId,
          group.raw_title,
          igdbMeta,
          group.sampleRegion,
          group.sampleRomName,
        ) ||
        (igdbMeta?.igdb_id
          ? existingGameByPlatformIgdb.get(
              `${siblingPlatformId}::${igdbMeta.igdb_id}`,
            ) || null
          : null);
      if (
        sibCand &&
        !broadExclusivityGuard.isEditionOwnedByAnotherGame(
          sibCand,
          group.raw_title,
          group.platform_id,
        ) &&
        isValidMatchForGroup(sibCand)
      ) {
        existingGame = sibCand;
      }
    }
    if (!existingGame) {
      existingGame = findExistingGameByCanonicalHolders(
        group.platform_id,
        canonicalRels.map((cr) => cr.id),
        group.raw_title,
        igdbMeta,
        group.sampleRegion,
        group.sampleRomName,
      );
    }
    if (
      !existingGame &&
      !isIncomingTitleStructuralComp(
        group.platform_id,
        group.raw_title,
        igdbMeta,
      )
    ) {
      for (const cr of canonicalRels) {
        const crcUpper = (cr.rom_crc || '').trim().toUpperCase();
        if (!crcUpper) continue;
        const crcMatch = existingGameByPlatformCrc.get(
          `${group.platform_id}::${crcUpper}`,
        );
        if (
          crcMatch &&
          (!igdbMeta?.igdb_id ||
            !crcMatch.igdb_id ||
            igdbMeta.igdb_id === crcMatch.igdb_id) &&
          !broadExclusivityGuard.isEditionOwnedByAnotherGame(
            crcMatch,
            cr.raw_title || group.raw_title,
            group.platform_id,
          )
        ) {
          existingGame = crcMatch;
          break;
        }
      }
    }

    const platIgdbId = platformIgdbIdById.get(group.platform_id) ?? null;
    const platLaunchDate =
      platformLaunchDateById.get(group.platform_id) ?? null;

    if (existingGame) {
      // Attach any newly discovered regional or revision releases past the cursor to the existing game,
      // preferring to upgrade coarse rows or link matching unlinked stub rows in place rather than inserting duplicate releases.
      let existingRels: Array<{
        id: string;
        region: string | null;
        variants: string | null;
        rom_name: string | null;
        rom_crc: string | null;
        serial_code?: string | null;
        verified_source?: string | null;
        canonical_release_id: number | null;
      }>;
      try {
        const existingRelRes = await env.DB.prepare(
          'SELECT id, region, variants, rom_name, rom_crc, serial_code, verified_source, canonical_release_id FROM game_releases WHERE game_id = ?',
        )
          .bind(existingGame.stable_id)
          .all<{
            id: string;
            region: string | null;
            variants: string | null;
            rom_name: string | null;
            rom_crc: string | null;
            serial_code: string | null;
            verified_source: string | null;
            canonical_release_id: number | null;
          }>();
        existingRels = existingRelRes.results || [];
      } catch {
        const fallbackRelRes = await env.DB.prepare(
          'SELECT id, region, variants, rom_name, rom_crc, canonical_release_id FROM game_releases WHERE game_id = ?',
        )
          .bind(existingGame.stable_id)
          .all<{
            id: string;
            region: string | null;
            variants: string | null;
            rom_name: string | null;
            rom_crc: string | null;
            canonical_release_id: number | null;
          }>();
        existingRels = fallbackRelRes.results || [];
      }
      for (const er of existingRels) {
        if (er.canonical_release_id != null) {
          broadExclusivityGuard.recordExistingLink(existingGame, {
            id: er.canonical_release_id,
            platform_id: existingGame.platform_id,
            variants: er.variants,
            rom_name: er.rom_name,
          });
        }
      }
      const candIdsToCheck = canonicalRels
        .map((c) => c.id)
        .filter((id) => id > 0);
      if (candIdsToCheck.length > 0) {
        for (let i = 0; i < candIdsToCheck.length; i += 80) {
          const chunk = candIdsToCheck.slice(i, i + 80);
          const candPh = chunk.map(() => '?').join(',');
          const externalHolders = await env.DB.prepare(
            `SELECT gr.game_id, gr.canonical_release_id, gr.variants,
                    g.platform_id, g.title, g.igdb_id, g.version_parent_igdb_id, g.bundle_parent_id, g.metadata_json,
                    cr.raw_title AS cr_raw_title, cr.rom_name AS cr_rom_name
             FROM game_releases gr
             JOIN games g ON g.stable_id = gr.game_id
             LEFT JOIN canonical_releases cr ON cr.id = gr.canonical_release_id
             WHERE gr.canonical_release_id IN (${candPh})
               AND gr.game_id != ?`,
          )
            .bind(...chunk, existingGame.stable_id)
            .all<{
              game_id: number;
              canonical_release_id: number;
              variants: string | null;
              platform_id: number;
              title: string;
              igdb_id: number | null;
              version_parent_igdb_id: number | null;
              bundle_parent_id: number | null;
              metadata_json: string | null;
              cr_raw_title: string | null;
              cr_rom_name: string | null;
            }>();
          for (const h of externalHolders.results || []) {
            broadExclusivityGuard.recordExistingLink(
              {
                stable_id: h.game_id,
                platform_id: h.platform_id,
                title: h.title,
                igdb_id: h.igdb_id,
                version_parent_igdb_id: h.version_parent_igdb_id,
                bundle_parent_id: h.bundle_parent_id,
                metadata_json: h.metadata_json,
              },
              {
                id: h.canonical_release_id,
                platform_id: h.platform_id,
                raw_title: h.cr_raw_title,
                rom_name: h.cr_rom_name,
                variants: h.variants,
              },
            );
          }
        }
      }
      const existingCanonicalIds = new Set(
        existingRels
          .map((r) => r.canonical_release_id)
          .filter((id): id is number => id !== null && id !== undefined),
      );
      const existingCrcs = new Set(
        existingRels
          .map((r) => (r.rom_crc || '').trim().toUpperCase())
          .filter(Boolean),
      );
      const verifiedOrNamedRels: Array<{
        id: string;
        region: string | null;
        variants: string | null;
        rom_name: string | null;
        rom_crc: string | null;
        serial_code?: string | null;
        verified_source?: string | null;
        canonical_release_id: number | null;
      }> = existingRels.filter(
        (r) => r.canonical_release_id != null || Boolean(r.rom_name),
      );
      const unlinkedRels = existingRels.filter(
        (r) => r.canonical_release_id == null && !r.rom_name,
      );

      type PlannedReleaseOp =
        | { kind: 'upgrade'; targetId: string; cr: CanonicalGroupReleaseRow }
        | { kind: 'link'; unlinkedId: string; cr: CanonicalGroupReleaseRow }
        | { kind: 'insert'; cr: CanonicalGroupReleaseRow };
      const releaseOps: PlannedReleaseOp[] = [];
      const sortedCanonicalRels = [...canonicalRels].sort(
        (a, b) =>
          getCanonicalSourcePriority(a.source) -
          getCanonicalSourcePriority(b.source),
      );

      for (const cr of sortedCanonicalRels) {
        if (cr.id <= currentCursor) continue;
        if (existingCanonicalIds.has(cr.id)) continue;
        if (
          !broadExclusivityGuard.canClaim(existingGame, {
            id: cr.id,
            platform_id: group.platform_id,
            raw_title: cr.raw_title,
            rom_name: cr.rom_name,
            variants: cr.variants,
            packin_host_normalized_title: cr.packin_host_normalized_title,
          })
        ) {
          continue;
        }
        const crCrc = (cr.rom_crc || '').trim().toUpperCase();
        if (crCrc && existingCrcs.has(crCrc)) continue;
        const crReg = (cr.region || 'USA').trim();
        const rawVariant = isStorefrontExistenceSource(cr.source)
          ? null
          : cr.variants ||
            (broadExclusivityGuard.hasEntity(group.platform_id, cr.raw_title)
              ? null
              : extractPhysicalEditionForVariant(cr.raw_title, {
                  hasEntity: (cand) =>
                    broadExclusivityGuard.hasEntity(group.platform_id, cand),
                }).edition) ||
            igdbMeta?.resolved_variant_label ||
            null;
        const effectiveVariant =
          rawVariant &&
          isVariantRedundantWithTitleOrMedia(rawVariant, {
            gameTitle: existingGame.title,
          }) &&
          // Safe regex boundary: preserves Switch cartridge Rev <N> variant tags even when other metadata matches title.
          !/\bRev\s+\d+\b/i.test(rawVariant)
            ? null
            : rawVariant;

        const upgradeTarget = findUpgradeableCoarseRelease(existingRels, {
          region: crReg,
          variants: effectiveVariant,
          source: cr.source ?? null,
          rom_name: cr.rom_name ?? null,
          rom_crc: cr.rom_crc ?? null,
          serial_code: cr.serial_code ?? null,
        });
        if (upgradeTarget) {
          const upgradedVar = isStorefrontExistenceSource(
            upgradeTarget.verified_source,
          )
            ? effectiveVariant
            : (upgradeTarget.variants ?? effectiveVariant ?? null);
          existingCanonicalIds.add(cr.id);
          broadExclusivityGuard.markClaimed(existingGame, {
            id: cr.id,
            platform_id: group.platform_id,
            raw_title: cr.raw_title,
            rom_name: cr.rom_name,
            variants: upgradedVar,
            packin_host_normalized_title: cr.packin_host_normalized_title,
          });
          upgradeTarget.canonical_release_id = cr.id;
          upgradeTarget.verified_source = cr.source ?? null;
          upgradeTarget.variants = upgradedVar;
          upgradeTarget.rom_name = cr.rom_name || upgradeTarget.rom_name;
          upgradeTarget.rom_crc = cr.rom_crc || upgradeTarget.rom_crc;
          upgradeTarget.serial_code =
            cr.serial_code || upgradeTarget.serial_code || null;
          verifiedOrNamedRels.push(upgradeTarget);
          if (crCrc) existingCrcs.add(crCrc);
          releaseOps.push({
            kind: 'upgrade',
            targetId: upgradeTarget.id,
            cr: { ...cr, variants: upgradedVar },
          });
          continue;
        }

        if (
          isCoarseReleaseSubsumedByExisting(existingRels, {
            region: crReg,
            variants: effectiveVariant,
            source: cr.source ?? null,
          })
        ) {
          continue;
        }

        const redundantNullCrc =
          !crCrc &&
          verifiedOrNamedRels.some((vr) =>
            isRedundantNullCrcReleaseForExisting(
              vr,
              {
                region: crReg,
                variants: effectiveVariant,
                rom_crc: null,
                serial_code: cr.serial_code,
              },
              existingGame.title,
            ),
          );
        if (redundantNullCrc) continue;
        const crVar = (effectiveVariant || 'Standard').trim();

        const unlinkedIdx = unlinkedRels.findIndex(
          (ur) =>
            regionsOverlap(ur.region, crReg) &&
            (!ur.variants || ur.variants.trim() === crVar),
        );
        if (unlinkedIdx >= 0) {
          const [claimed] = unlinkedRels.splice(unlinkedIdx, 1);
          existingCanonicalIds.add(cr.id);
          broadExclusivityGuard.markClaimed(existingGame, {
            id: cr.id,
            platform_id: group.platform_id,
            raw_title: cr.raw_title,
            rom_name: cr.rom_name,
            variants: effectiveVariant,
            packin_host_normalized_title: cr.packin_host_normalized_title,
          });
          claimed.canonical_release_id = cr.id;
          claimed.verified_source = cr.source ?? null;
          claimed.variants = claimed.variants || effectiveVariant;
          claimed.serial_code = claimed.serial_code || cr.serial_code || null;
          verifiedOrNamedRels.push(claimed);
          if (crCrc) existingCrcs.add(crCrc);
          releaseOps.push({
            kind: 'link',
            unlinkedId: claimed.id,
            cr: { ...cr, variants: effectiveVariant },
          });
          continue;
        }

        const alreadyCovered = verifiedOrNamedRels.some((vr) =>
          isExistingReleaseCoveringCandidate(
            vr,
            {
              region: crReg,
              variants: effectiveVariant,
              rom_crc: cr.rom_crc ?? null,
              rom_name: cr.rom_name ?? null,
              serial_code: cr.serial_code ?? null,
            },
            existingGame.title,
          ),
        );
        if (alreadyCovered) continue;

        existingCanonicalIds.add(cr.id);
        broadExclusivityGuard.markClaimed(existingGame, {
          id: cr.id,
          platform_id: group.platform_id,
          raw_title: cr.raw_title,
          rom_name: cr.rom_name,
          variants: effectiveVariant,
          packin_host_normalized_title: cr.packin_host_normalized_title,
        });
        const pendingRel = {
          id: `pending-${cr.id}`,
          region: crReg,
          variants: effectiveVariant,
          rom_name: cr.rom_name || null,
          rom_crc: cr.rom_crc || null,
          serial_code: cr.serial_code || null,
          verified_source: cr.source || null,
          canonical_release_id: cr.id,
        };
        verifiedOrNamedRels.push(pendingRel);
        existingRels.push(pendingRel);
        if (crCrc) existingCrcs.add(crCrc);
        releaseOps.push({
          kind: 'insert',
          cr: { ...cr, variants: effectiveVariant },
        });
      }

      if (releaseOps.length > 0) {
        const estimatedNewRelWrites = releaseOps.length * 7;
        if (
          tickWritesUsed > 0 &&
          tickWritesUsed + estimatedNewRelWrites > tickWriteBudget
        ) {
          stoppedEarly = true;
          minUnfinishedSliceId = Math.min(
            minUnfinishedSliceId,
            group.minSliceId,
          );
          break;
        }

        const usedRelSlugs = new Set<string>(existingRels.map((r) => r.id));
        const relStatements: D1PreparedStatement[] = [];
        const addedReleasesForExisting: Array<{
          id: string;
          region: string | null;
          variants?: string | null;
          romName?: string | null;
          canonicalReleaseId?: number | null;
          verifiedSource?: string | null;
        }> = [];
        let insertedHere = 0;

        for (const op of releaseOps) {
          const cr = op.cr;
          const relRegion = cr.region || 'USA';
          const relReleaseDate = igdbMeta
            ? resolveIgdbPlatformReleaseDate(
                igdbMeta.release_dates,
                platIgdbId,
                platLaunchDate,
                relRegion,
                igdbMeta.first_release_date,
              )
            : null;
          const relImageUrl = igdbMeta
            ? resolveIgdbLocalizedCoverUrl(
                igdbMeta.game_localizations,
                relRegion,
                igdbMeta.image_url,
              )
            : null;
          if (op.kind === 'upgrade') {
            relStatements.push(
              env.DB.prepare(
                `UPDATE game_releases
                 SET canonical_release_id = ?,
                     verified_source = ?,
                     variants = ?,
                     also_released_as = COALESCE(also_released_as, ?),
                     rom_name = COALESCE(rom_name, ?),
                     rom_crc = CASE
                       WHEN rom_crc IS NOT NULL THEN rom_crc
                       WHEN ? IS NOT NULL AND ? != ''
                         AND NOT EXISTS (
                           SELECT 1 FROM game_releases gr3
                           WHERE gr3.game_id = game_releases.game_id
                             AND UPPER(gr3.rom_crc) = UPPER(?)
                             AND gr3.id != game_releases.id
                         ) THEN ?
                       ELSE NULL
                     END,
                     release_date = COALESCE(release_date, ?),
                     serial_code = COALESCE(serial_code, ?),
                     canonical_title = COALESCE(?, canonical_title),
                     publisher = COALESCE(publisher, ?),
                     notes = COALESCE(notes, ?),
                     image_url = COALESCE(image_url, ?)
                 WHERE id = ?
                   AND NOT EXISTS (
                     SELECT 1 FROM game_releases gr2
                     WHERE gr2.game_id = game_releases.game_id
                       AND gr2.canonical_release_id = ?
                       AND gr2.id != game_releases.id
                   )`,
              ).bind(
                cr.id,
                cr.source || null,
                cr.variants || null,
                cr.also_released_as || null,
                cr.rom_name || null,
                cr.rom_crc || null,
                cr.rom_crc || null,
                cr.rom_crc || null,
                cr.rom_crc || null,
                relReleaseDate,
                cr.serial_code || null,
                cr.raw_title || null,
                cr.publisher || null,
                cr.notes || null,
                relImageUrl,
                op.targetId,
                cr.id,
              ),
            );
            continue;
          }
          if (op.kind === 'link') {
            relStatements.push(
              env.DB.prepare(
                `UPDATE game_releases
                 SET canonical_release_id = ?,
                     variants = COALESCE(variants, ?),
                     also_released_as = COALESCE(also_released_as, ?),
                     rom_name = COALESCE(rom_name, ?),
                     rom_crc = CASE
                       WHEN rom_crc IS NOT NULL THEN rom_crc
                       WHEN ? IS NOT NULL AND ? != ''
                         AND NOT EXISTS (
                           SELECT 1 FROM game_releases gr3
                           WHERE gr3.game_id = game_releases.game_id
                             AND UPPER(gr3.rom_crc) = UPPER(?)
                             AND gr3.id != game_releases.id
                         ) THEN ?
                       ELSE NULL
                     END,
                     release_date = COALESCE(release_date, ?),
                     verified_source = ?,
                     serial_code = ?,
                     canonical_title = ?,
                     publisher = ?,
                     notes = ?,
                     image_url = COALESCE(image_url, ?)
                 WHERE id = ?
                   AND canonical_release_id IS NULL
                   AND NOT EXISTS (
                     SELECT 1 FROM game_releases gr2
                     WHERE gr2.game_id = game_releases.game_id
                       AND gr2.canonical_release_id = ?
                       AND gr2.id != game_releases.id
                   )`,
              ).bind(
                cr.id,
                cr.variants || null,
                cr.also_released_as || null,
                cr.rom_name || null,
                cr.rom_crc || null,
                cr.rom_crc || null,
                cr.rom_crc || null,
                cr.rom_crc || null,
                relReleaseDate,
                cr.source || null,
                cr.serial_code || null,
                cr.raw_title || null,
                cr.publisher || null,
                cr.notes || null,
                relImageUrl,
                op.unlinkedId,
                cr.id,
              ),
            );
            continue;
          }

          const relSlug = nextSequentialReleaseId(
            existingGame.stable_id,
            usedRelSlugs,
          );
          addedReleasesForExisting.push({
            id: relSlug,
            region: relRegion,
            variants: cr.variants || null,
            romName: cr.rom_name || null,
            canonicalReleaseId: cr.id,
            verifiedSource: cr.source || null,
          });
          insertedHere++;
          relStatements.push(
            env.DB.prepare(
              `INSERT INTO game_releases (
                 id, game_id, region, variants, also_released_as, rom_name, rom_crc, release_date, canonical_release_id,
                 verified_source, serial_code, canonical_title, publisher, notes, image_url
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT DO NOTHING`,
            ).bind(
              relSlug,
              existingGame.stable_id,
              relRegion,
              cr.variants || null,
              cr.also_released_as || null,
              cr.rom_name || null,
              cr.rom_crc || null,
              relReleaseDate,
              cr.id,
              cr.source || null,
              cr.serial_code || null,
              cr.raw_title || null,
              cr.publisher || null,
              cr.notes || null,
              relImageUrl,
            ),
          );
        }

        if (relStatements.length > 0) {
          await env.DB.batch(relStatements);
          anyReleasesChanged = true;
        }

        if (addedReleasesForExisting.length > 0) {
          const existingCanonicalSeries =
            existingGame.canonical_series ||
            computeGameCanonicalSeries({
              title: existingGame.title,
              collections: existingGame.collections ?? undefined,
              franchises: existingGame.franchises ?? undefined,
            });
          newlyIngestedForTracking.push({
            stableId: existingGame.stable_id,
            platformId: existingGame.platform_id,
            igdbId: existingGame.igdb_id ?? null,
            canonicalSeries: existingCanonicalSeries,
            seriesTrackable: isSeriesTrackable({
              title: existingGame.title,
              collections: existingGame.collections,
              franchises: existingGame.franchises,
            }),
            title: existingGame.title,
            platformName:
              platformNameById.get(existingGame.platform_id) ||
              platformNameById.get(group.platform_id) ||
              null,
            gameSlug: existingGame.id || String(existingGame.stable_id),
            existingReleaseIds: existingRels.map((r) => r.id),
            isExistingCatalogGame: true,
            releases: addedReleasesForExisting,
          });
        }
        tickWritesUsed += estimatedNewRelWrites;
        ingestedReleasesCount += insertedHere;
      }

      nextCursor = Math.max(nextCursor, group.maxSliceId);
      continue;
    }

    if (!hasPrimaryCanonical) {
      nextCursor = Math.max(nextCursor, group.maxSliceId);
      continue;
    }

    // Never drop or unverified-discard Tier-4 retail groups if IGDB suffered a transient outage;
    // keep contiguous progress up to the first unfinished group's earliest row.
    if (
      igdbHadTransientError &&
      !hasAuthoritativeNonTier4Source &&
      !igdbMeta?.igdb_id
    ) {
      stoppedEarly = true;
      minUnfinishedSliceId = Math.min(minUnfinishedSliceId, group.minSliceId);
      break;
    }

    // Estimate billable writes: 1 game row + 6 always-populated indexes (+1 partial idx_games_igdb_id
    // when igdb_id is set) + M release rows (M * (1 + 6) = 7M writes)
    const estimatedWrites = (igdbMeta ? 8 : 7) + canonicalRels.length * 7;
    if (
      tickWritesUsed > 0 &&
      tickWritesUsed + estimatedWrites > tickWriteBudget
    ) {
      stoppedEarly = true;
      minUnfinishedSliceId = Math.min(minUnfinishedSliceId, group.minSliceId);
      break;
    }

    const primaryRels = canonicalRels.filter(
      (r) => !r.packin_host_normalized_title,
    );
    const prefPool = primaryRels.length > 0 ? primaryRels : canonicalRels;
    const preferredRel =
      prefPool.find(
        (r) =>
          r.region === 'USA' ||
          r.region === 'World' ||
          (r.region && r.region.includes('USA')),
      ) || prefPool[0];
    const rawDisplaySrc =
      preferredRel.source === 'retail_catalog'
        ? cleanRetailTitle(preferredRel.raw_title || group.raw_title) ||
          cleanCanonicalDisplayTitle(preferredRel.raw_title || group.raw_title)
        : cleanCanonicalDisplayTitle(preferredRel.raw_title || group.raw_title);
    const sourceTitle = broadExclusivityGuard.hasEntity(
      group.platform_id,
      rawDisplaySrc,
    )
      ? rawDisplaySrc
      : resolveEditionSplitWithCatalog(rawDisplaySrc, (cand) =>
          broadExclusivityGuard.hasEntity(group.platform_id, cand),
        )?.base ||
        extractPhysicalEditionForVariant(rawDisplaySrc).baseTitle ||
        rawDisplaySrc;
    const displayTitle = resolveCanonicalDisplayTitle(
      sourceTitle,
      igdbMeta?.name,
    );
    const displayNorm = normalizeTitleForMatching(displayTitle);

    let resolvedComboJson: string | null = null;
    if (!hasAuthoritativeNonTier4Source && !igdbMeta?.igdb_id) {
      const identity = await resolveTier4PositiveIdentity(env, {
        igdbMeta: null,
        rawTitle: preferredRel.raw_title || group.raw_title || displayTitle,
        platformId: group.platform_id,
        platIgdbId,
        platLaunchDate,
        region: preferredRel.region || 'USA',
      });
      if (!identity) {
        nextCursor = Math.max(nextCursor, group.maxSliceId);
        continue;
      }
      resolvedComboJson = identity.comboConstituentsJson;
    }

    // Check if this new game is a disc-2+ child of an already-ingested multi-disc bundle
    let bundleParentId: number | null = null;
    let bundleDiscNumber: number | null = null;
    for (const bundle of CANONICAL_BUNDLES) {
      const childSpec = bundle.includedGames.find(
        (inc) =>
          inc.discNumber > 1 &&
          inc.platformId === group.platform_id &&
          normalizeTitleForMatching(inc.title) === displayNorm,
      );
      if (!childSpec) continue;
      const parentNorm = normalizeTitleForMatching(bundle.parentTitle);
      const cachedParent = existingGameByPlatformNorm.get(
        `${bundle.parentPlatformId}::${parentNorm}`,
      );
      if (cachedParent) {
        bundleParentId = cachedParent.stable_id;
        bundleDiscNumber = childSpec.discNumber;
        break;
      }
      const parentRow = await env.DB.prepare(
        `SELECT stable_id FROM games WHERE title = ? COLLATE NOCASE AND platform_id = ? LIMIT 1`,
      )
        .bind(bundle.parentTitle, bundle.parentPlatformId)
        .first<{ stable_id: number }>();
      if (parentRow?.stable_id) {
        bundleParentId = parentRow.stable_id;
        bundleDiscNumber = childSpec.discNumber;
        break;
      }
    }

    const platformName =
      platformNameById.get(group.platform_id) ||
      `platform-${group.platform_id}`;
    const canonicalSeries = computeGameCanonicalSeries({
      title: displayTitle,
      collections: igdbMeta?.collections ?? undefined,
      franchises: igdbMeta?.franchises ?? undefined,
      collectionsList: igdbMeta?.collections_list,
      franchisesList: igdbMeta?.franchises_list,
      metadata_json: igdbMeta?.metadata_json ?? resolvedComboJson ?? null,
    });
    const gameRegion = preferredRel.region || 'USA';
    const nextSort = (maxSortByPlatform.get(group.platform_id) ?? 1000) + 1;
    maxSortByPlatform.set(group.platform_id, nextSort);

    let igdbConflictTarget: {
      stable_id: number;
      id: string;
      title: string;
      igdb_id?: number | null;
      version_parent_igdb_id?: number | null;
      bundle_parent_id?: number | null;
      metadata_json?: string | null;
    } | null = null;
    if (bundleParentId === null && igdbMeta?.igdb_id && igdbMeta.igdb_id > 0) {
      const cachedConflict = existingGameByPlatformIgdb.get(
        `${group.platform_id}::${igdbMeta.igdb_id}`,
      );
      if (cachedConflict && cachedConflict.bundle_parent_id == null) {
        igdbConflictTarget = cachedConflict;
      }
    }
    if (!igdbConflictTarget && bundleParentId === null) {
      const displayPlatKey = `${group.platform_id}::${displayNorm}`;
      const displayCand =
        exactGameByPlatformNorm.get(displayPlatKey) ||
        findExistingGameByIncomingLinkerKeys(
          group.platform_id,
          displayTitle,
          igdbMeta,
          group.sampleRegion,
          group.sampleRomName,
        );
      if (
        displayCand &&
        displayCand.bundle_parent_id == null &&
        (!igdbMeta?.igdb_id ||
          !displayCand.igdb_id ||
          displayCand.igdb_id === igdbMeta.igdb_id ||
          igdbMeta.version_parent_igdb_id === displayCand.igdb_id ||
          displayCand.version_parent_igdb_id === igdbMeta.igdb_id) &&
        !broadExclusivityGuard.isEditionOwnedByAnotherGame(
          displayCand,
          group.raw_title,
          group.platform_id,
        ) &&
        isValidMatchForGroup(displayCand)
      ) {
        igdbConflictTarget = displayCand;
      }
    }

    const orderedNewCanonicalRels = [...canonicalRels].sort(
      (a, b) =>
        getCanonicalSourcePriority(a.source) -
        getCanonicalSourcePriority(b.source),
    );
    const candidateNewDescriptor = {
      stable_id: -1,
      platform_id: group.platform_id,
      title: displayTitle,
      igdb_id: igdbMeta?.igdb_id ?? null,
      igdb_game_type: igdbMeta?.game_type ?? null,
      version_parent_igdb_id: igdbMeta?.version_parent_igdb_id ?? null,
      bundle_parent_id: bundleParentId,
      metadata_json: igdbMeta?.metadata_json ?? resolvedComboJson ?? null,
    };
    const isCandidateNewComp = broadExclusivityGuard.isCompilationContainerGame(
      candidateNewDescriptor,
    );

    const seenNewCanIds = new Set<number>();
    const seenNewCrcs = new Set<string>();
    const acceptedNewRels: Array<{
      region: string | null;
      variants: string | null;
      rom_name?: string | null;
      rom_crc?: string | null;
      serial_code?: string | null;
      verified_source?: string | null;
    }> = [];
    const preparedNewRels: Array<{
      cr: (typeof orderedNewCanonicalRels)[number];
      relRegion: string;
      effectiveRelVariant: string | null;
      crcUpper: string;
    }> = [];
    for (const cr of orderedNewCanonicalRels) {
      if (seenNewCanIds.has(cr.id)) continue;
      seenNewCanIds.add(cr.id);
      if (
        !broadExclusivityGuard.canClaim(candidateNewDescriptor, {
          id: cr.id,
          platform_id: group.platform_id,
          raw_title: cr.raw_title,
          rom_name: cr.rom_name,
          variants: cr.variants,
          packin_host_normalized_title: cr.packin_host_normalized_title,
        })
      ) {
        continue;
      }
      const crcUpper = (cr.rom_crc || '').trim().toUpperCase();
      if (crcUpper) {
        if (seenNewCrcs.has(crcUpper)) continue;
        if (
          !isCandidateNewComp &&
          existingGameByPlatformCrc.has(`${group.platform_id}::${crcUpper}`)
        ) {
          continue;
        }
      }
      const relRegion = cr.region || gameRegion;
      const effectiveRelVariant = isStorefrontExistenceSource(cr.source)
        ? null
        : cr.variants ||
          (broadExclusivityGuard.hasEntity(group.platform_id, cr.raw_title)
            ? null
            : extractPhysicalEditionForVariant(cr.raw_title, {
                hasEntity: (cand) =>
                  broadExclusivityGuard.hasEntity(group.platform_id, cand),
              }).edition) ||
          igdbMeta?.resolved_variant_label ||
          null;
      if (
        isCoarseReleaseSubsumedByExisting(acceptedNewRels, {
          region: relRegion,
          variants: effectiveRelVariant,
          source: cr.source || null,
        }) ||
        acceptedNewRels.some(
          (ar) =>
            isIdenticalPhysicalMediaSignature(
              ar,
              {
                region: relRegion,
                variants: effectiveRelVariant,
                rom_crc: cr.rom_crc || null,
                rom_name: cr.rom_name || null,
                serial_code: cr.serial_code || null,
              },
              displayTitle,
            ) ||
            isRedundantNullCrcReleaseForExisting(
              ar,
              {
                region: relRegion,
                variants: effectiveRelVariant,
                rom_crc: cr.rom_crc || null,
                serial_code: cr.serial_code || null,
              },
              displayTitle,
            ),
        )
      ) {
        continue;
      }
      if (crcUpper) seenNewCrcs.add(crcUpper);
      acceptedNewRels.push({
        region: relRegion,
        variants: effectiveRelVariant,
        rom_name: cr.rom_name || null,
        rom_crc: cr.rom_crc || null,
        serial_code: cr.serial_code || null,
        verified_source: cr.source || null,
      });
      preparedNewRels.push({
        cr,
        relRegion,
        effectiveRelVariant,
        crcUpper,
      });
    }
    if (!igdbConflictTarget && preparedNewRels.length === 0) {
      nextCursor = Math.max(nextCursor, group.maxSliceId);
      continue;
    }

    let stableId = 0;
    let candidateGameId = '';
    if (!igdbConflictTarget) {
      const baseStableId: number =
        nextGameStableId ?? (await allocateNextGameStableId(env));
      stableId = baseStableId;
      nextGameStableId = baseStableId + 1;
      candidateGameId = String(stableId);
      let inserted = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        candidateGameId = String(stableId);
        try {
          await env.DB.prepare(
            `INSERT INTO games (
               stable_id, id, title, platform_id, sort_index, region,
               canonical_series,
               igdb_id, igdb_url, image_url, summary, genres, collections, franchises, version_parent_igdb_id, version_title, metadata_json,
               bundle_parent_id, bundle_disc_number
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
            .bind(
              stableId,
              candidateGameId,
              displayTitle,
              group.platform_id,
              nextSort,
              gameRegion,
              canonicalSeries,
              igdbMeta?.igdb_id ?? null,
              igdbMeta?.igdb_url ?? null,
              igdbMeta?.image_url ?? null,
              igdbMeta?.summary ?? null,
              igdbMeta?.genres ?? null,
              igdbMeta?.collections ?? null,
              igdbMeta?.franchises ?? null,
              igdbMeta?.version_parent_igdb_id ?? null,
              igdbMeta?.version_title ?? null,
              igdbMeta?.metadata_json ?? resolvedComboJson ?? null,
              bundleParentId,
              bundleDiscNumber,
            )
            .run();
          inserted = true;
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Safe regex boundary: matches SQLite/D1 UNIQUE constraint violation error text during canonical game insert.
          if (/UNIQUE constraint failed/i.test(msg)) {
            if (
              bundleParentId === null &&
              igdbMeta?.igdb_id &&
              igdbMeta.igdb_id > 0
            ) {
              const dbConflict = await env.DB.prepare(
                `SELECT stable_id, id, title, igdb_id, version_parent_igdb_id, bundle_parent_id, metadata_json
                 FROM games
                 WHERE igdb_id = ? AND +platform_id = ? AND bundle_parent_id IS NULL
                 LIMIT 1`,
              )
                .bind(igdbMeta.igdb_id, group.platform_id)
                .first<{
                  stable_id: number;
                  id: string;
                  title: string;
                  igdb_id: number | null;
                  version_parent_igdb_id: number | null;
                  bundle_parent_id: number | null;
                  metadata_json: string | null;
                }>();
              if (dbConflict?.stable_id) {
                igdbConflictTarget = dbConflict;
                break;
              }
            }
            if (attempt < 2) {
              stableId = (await allocateNextGameStableId(env)) + attempt + 1;
              nextGameStableId = stableId + 1;
              continue;
            }
          }
          throw err;
        }
      }
      if (!inserted && !igdbConflictTarget) {
        nextCursor = Math.max(nextCursor, group.maxSliceId);
        continue;
      }
    }

    if (igdbConflictTarget) {
      const targetDescriptor = {
        stable_id: igdbConflictTarget.stable_id,
        platform_id: group.platform_id,
        title: igdbConflictTarget.title,
        igdb_id: igdbConflictTarget.igdb_id ?? igdbMeta?.igdb_id ?? null,
        igdb_game_type:
          igdbConflictTarget.igdb_id != null
            ? undefined
            : (igdbMeta?.game_type ?? null),
        version_parent_igdb_id:
          igdbConflictTarget.version_parent_igdb_id ?? null,
        bundle_parent_id: igdbConflictTarget.bundle_parent_id ?? null,
        metadata_json: igdbConflictTarget.metadata_json ?? null,
      };
      const isConflictTargetComp =
        broadExclusivityGuard.isCompilationContainerGame(targetDescriptor);
      const attachableRels = canonicalRels.filter(
        (cr) =>
          broadExclusivityGuard.canClaim(targetDescriptor, {
            id: cr.id,
            platform_id: group.platform_id,
            raw_title: cr.raw_title,
            rom_name: cr.rom_name,
            variants: cr.variants,
            packin_host_normalized_title: cr.packin_host_normalized_title,
          }) &&
          !(
            cr.rom_crc &&
            !isConflictTargetComp &&
            (() => {
              const holder = existingGameByPlatformCrc.get(
                `${group.platform_id}::${cr.rom_crc.trim().toUpperCase()}`,
              );
              return (
                holder && holder.stable_id !== igdbConflictTarget.stable_id
              );
            })()
          ),
      );
      const conflictReleases = attachableRels.map((cr, idx) => {
        const relRegion = cr.region || gameRegion;
        const effectiveVariant =
          cr.variants ||
          (broadExclusivityGuard.hasEntity(group.platform_id, cr.raw_title)
            ? null
            : extractPhysicalEditionForVariant(cr.raw_title, {
                hasEntity: (cand) =>
                  broadExclusivityGuard.hasEntity(group.platform_id, cand),
              }).edition) ||
          igdbMeta?.resolved_variant_label ||
          null;
        return {
          slugSuffix:
            cr.rom_crc ||
            cr.serial_code ||
            cr.rom_name ||
            relRegion ||
            `rel-${idx + 1}`,
          region: relRegion,
          variants: effectiveVariant,
          romName: cr.rom_name || null,
          romCrc: cr.rom_crc || null,
          releaseDate: igdbMeta
            ? resolveIgdbPlatformReleaseDate(
                igdbMeta.release_dates,
                platIgdbId,
                platLaunchDate,
                relRegion,
                igdbMeta.first_release_date,
              )
            : null,
          canonicalReleaseId: cr.id,
          verifiedSource: cr.source || null,
          serialCode: cr.serial_code || null,
          canonicalTitle: cr.raw_title || null,
          publisher: cr.publisher || null,
          notes: cr.notes || null,
        };
      });
      const attached = await attachReleasesToExistingCatalogGame(
        env,
        igdbConflictTarget,
        {
          region: gameRegion,
          igdbMeta,
          releases: conflictReleases,
        },
      );
      const targetMeta: ExistingCatalogGameMeta = {
        stable_id: igdbConflictTarget.stable_id,
        id: igdbConflictTarget.id,
        title: igdbConflictTarget.title,
        platform_id: group.platform_id,
        igdb_id: igdbConflictTarget.igdb_id ?? igdbMeta?.igdb_id ?? null,
        version_parent_igdb_id:
          igdbConflictTarget.version_parent_igdb_id ?? null,
        canonical_series: canonicalSeries,
        collections: igdbMeta?.collections ?? null,
        franchises: igdbMeta?.franchises ?? null,
        bundle_parent_id: igdbConflictTarget.bundle_parent_id ?? null,
        metadata_json: igdbConflictTarget.metadata_json ?? null,
      };
      if (targetMeta.igdb_id && targetMeta.igdb_id > 0) {
        existingGameByPlatformIgdb.set(
          `${group.platform_id}::${targetMeta.igdb_id}`,
          targetMeta,
        );
      }
      for (const cr of attachableRels) {
        broadExclusivityGuard.markClaimed(targetDescriptor, {
          id: cr.id,
          platform_id: group.platform_id,
          raw_title: cr.raw_title,
          rom_name: cr.rom_name,
          variants: cr.variants,
          packin_host_normalized_title: cr.packin_host_normalized_title,
        });
        const crcUpper = (cr.rom_crc || '').trim().toUpperCase();
        if (crcUpper && !isConflictTargetComp) {
          existingGameByPlatformCrc.set(
            `${group.platform_id}::${crcUpper}`,
            targetMeta,
          );
        }
      }
      if (attached.insertedReleases.length > 0) {
        newlyIngestedForTracking.push({
          stableId: igdbConflictTarget.stable_id,
          platformId: group.platform_id,
          igdbId: targetMeta.igdb_id ?? null,
          hasVerifiedCombo: Boolean(resolvedComboJson),
          canonicalSeries,
          seriesTrackable: isSeriesTrackable({
            title: igdbConflictTarget.title,
            collections: igdbMeta?.collections,
            franchises: igdbMeta?.franchises,
          }),
          title: igdbConflictTarget.title,
          platformName,
          gameSlug: igdbConflictTarget.id,
          existingReleaseIds: attached.existingReleaseIds,
          isExistingCatalogGame: true,
          releases: attached.insertedReleases,
        });
      }
      tickWritesUsed += Math.max(1, attached.insertedReleases.length * 7);
      ingestedReleasesCount += attached.insertedReleases.length;
      nextCursor = Math.max(nextCursor, group.maxSliceId);
      continue;
    }

    nextGameStableId = Math.max(nextGameStableId ?? 0, stableId + 1);
    if (igdbMeta) igdbMatchedCount++;

    const newGameMeta: ExistingCatalogGameMeta = {
      stable_id: stableId,
      id: candidateGameId,
      title: displayTitle,
      platform_id: group.platform_id,
      igdb_id: igdbMeta?.igdb_id ?? null,
      version_parent_igdb_id: igdbMeta?.version_parent_igdb_id ?? null,
      canonical_series: canonicalSeries,
      collections: igdbMeta?.collections ?? null,
      franchises: igdbMeta?.franchises ?? null,
      bundle_parent_id: bundleParentId,
      metadata_json: igdbMeta?.metadata_json ?? resolvedComboJson ?? null,
    };
    const newGameDescriptor = {
      ...candidateNewDescriptor,
      stable_id: stableId,
    };
    broadExclusivityGuard.registerGame(newGameDescriptor);
    existingGameByPlatformNorm.set(
      `${group.platform_id}::${group.normalized_title}`,
      newGameMeta,
    );
    if (displayNorm) {
      exactGameByPlatformNorm.set(
        `${group.platform_id}::${displayNorm}`,
        newGameMeta,
      );
      existingGameByPlatformNorm.set(
        `${group.platform_id}::${displayNorm}`,
        newGameMeta,
      );
    }
    indexGameLinkerKeys(newGameMeta);
    if (
      bundleParentId == null &&
      newGameMeta.igdb_id != null &&
      newGameMeta.igdb_id > 0
    ) {
      existingGameByPlatformIgdb.set(
        `${group.platform_id}::${newGameMeta.igdb_id}`,
        newGameMeta,
      );
    }

    // If this newly inserted game is the parent of a multi-disc bundle whose child
    // disc was already ingested earlier, attach the child now.
    const parentBundleDef = findCanonicalBundle(
      displayTitle,
      group.platform_id,
    );
    if (parentBundleDef) {
      for (const inc of parentBundleDef.includedGames) {
        if (inc.discNumber <= 1) continue;
        const childNorm = normalizeTitleForMatching(inc.title);
        const cachedChild = existingGameByPlatformNorm.get(
          `${inc.platformId}::${childNorm}`,
        );
        let childStableId = cachedChild?.stable_id ?? null;
        if (childStableId == null) {
          const childRow = await env.DB.prepare(
            `SELECT stable_id FROM games WHERE title = ? COLLATE NOCASE AND platform_id = ? AND bundle_parent_id IS NULL LIMIT 1`,
          )
            .bind(inc.title, inc.platformId)
            .first<{ stable_id: number }>();
          childStableId = childRow?.stable_id ?? null;
        }
        if (childStableId != null && childStableId !== stableId) {
          const linkRes = await env.DB.prepare(
            `UPDATE games SET bundle_parent_id = ?, bundle_disc_number = ? WHERE stable_id = ? AND bundle_parent_id IS NULL`,
          )
            .bind(stableId, inc.discNumber, childStableId)
            .run();
          if ((linkRes.meta?.changes ?? 0) > 0) {
            tickWritesUsed += 8;
            if (cachedChild) {
              cachedChild.bundle_parent_id = stableId;
            }
          }
        }
      }
    }

    const relStatements: D1PreparedStatement[] = [];
    const addedReleases: Array<{
      id: string;
      region: string | null;
      variants?: string | null;
      romName?: string | null;
      canonicalReleaseId?: number | null;
      verifiedSource?: string | null;
    }> = [];

    let relIdx = 0;
    for (const {
      cr,
      relRegion,
      effectiveRelVariant,
      crcUpper,
    } of preparedNewRels) {
      relIdx++;
      broadExclusivityGuard.markClaimed(newGameDescriptor, {
        id: cr.id,
        platform_id: group.platform_id,
        raw_title: cr.raw_title,
        rom_name: cr.rom_name,
        variants: effectiveRelVariant,
        packin_host_normalized_title: cr.packin_host_normalized_title,
      });
      if (crcUpper && !isCandidateNewComp) {
        existingGameByPlatformCrc.set(
          `${group.platform_id}::${crcUpper}`,
          newGameMeta,
        );
      }
      const relSlug = `${stableId}-${relIdx}`;
      const relReleaseDate = igdbMeta
        ? resolveIgdbPlatformReleaseDate(
            igdbMeta.release_dates,
            platIgdbId,
            platLaunchDate,
            relRegion,
            igdbMeta.first_release_date,
          )
        : null;
      const relImageUrl = igdbMeta
        ? resolveIgdbLocalizedCoverUrl(
            igdbMeta.game_localizations,
            relRegion,
            igdbMeta.image_url,
          )
        : null;
      addedReleases.push({
        id: relSlug,
        region: relRegion,
        variants: effectiveRelVariant,
        romName: cr.rom_name || null,
        canonicalReleaseId: cr.id,
        verifiedSource: cr.source || null,
      });

      relStatements.push(
        env.DB.prepare(
          `INSERT INTO game_releases (
             id, game_id, region, variants, also_released_as, rom_name, rom_crc, release_date, canonical_release_id,
             verified_source, serial_code, canonical_title, publisher, notes, image_url
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
        ).bind(
          relSlug,
          stableId,
          relRegion,
          effectiveRelVariant,
          cr.also_released_as || null,
          cr.rom_name || null,
          cr.rom_crc || null,
          relReleaseDate,
          cr.id,
          cr.source || null,
          cr.serial_code || null,
          cr.raw_title || null,
          cr.publisher || null,
          cr.notes || null,
          relImageUrl,
        ),
      );
    }

    if (relStatements.length > 0) {
      await env.DB.batch(relStatements);
    }

    if (bundleParentId == null) {
      newlyIngestedForTracking.push({
        stableId: stableId,
        platformId: group.platform_id,
        igdbId: igdbMeta?.igdb_id ?? null,
        hasVerifiedCombo: Boolean(resolvedComboJson),
        canonicalSeries: canonicalSeries,
        seriesTrackable: isSeriesTrackable({
          title: displayTitle,
          collections: igdbMeta?.collections,
          franchises: igdbMeta?.franchises,
        }),
        title: displayTitle,
        platformName,
        gameSlug: candidateGameId,
        releases: addedReleases,
      });
    }

    tickWritesUsed += (igdbMeta ? 8 : 7) + relStatements.length * 7;
    ingestedGamesCount++;
    ingestedReleasesCount += relStatements.length;
    nextCursor = Math.max(nextCursor, group.maxSliceId);
  }

  // Keep contiguous cursor strictly below the earliest slice row of any unfinished group;
  // when every group completed, also advance past filtered non-retail rows.
  if (stoppedEarly && Number.isFinite(minUnfinishedSliceId)) {
    nextCursor = Math.max(currentCursor, minUnfinishedSliceId - 1);
  } else if (!stoppedEarly) {
    nextCursor = Math.max(nextCursor, sliceMaxId);
  }

  if (newlyIngestedForTracking.length > 0) {
    const matchedSeekingRows = await evaluateTrackingRulesForNewGames(
      env,
      newlyIngestedForTracking,
      { notifySubscribers: true },
    );
    // Each user_game_releases row insert incurs 1 + 1 = 2 billable writes
    const ruleWrites = matchedSeekingRows * 2;
    tickWritesUsed += ruleWrites;
    invalidateSeriesScanCache();
    await markDbDirty(env);
    await markCatalogChunksDirty(env);
  } else if (anyReleasesChanged) {
    await markDbDirty(env);
    await markCatalogChunksDirty(env);
  }

  const todayStr = new Date().toISOString().slice(0, 10);
  const updatedDaily = {
    date: todayStr,
    writes: tail.writesUsedToday + tickWritesUsed,
    games: tail.gamesIngestedToday + ingestedGamesCount,
    releases: tail.releasesIngestedToday + ingestedReleasesCount,
  };

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('catalog_seed_cursor', ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    ).bind(String(nextCursor)),
    env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('catalog_seed_daily_writes', ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    ).bind(JSON.stringify(updatedDaily)),
  ]);

  return {
    skipped: false,
    cursor: nextCursor,
    ingestedGames: ingestedGamesCount,
    ingestedReleases: ingestedReleasesCount,
    writesUsed: tickWritesUsed,
    igdbMatched: igdbMatchedCount,
    igdbTransientError: igdbHadTransientError,
  };
}

/**
 * Synchronizes the Amiibo figure, card, yarn, band, and wooden-block catalog from AmiiboAPI
 * (`https://amiiboapi.org/api/amiibo/`) into Cloudflare D1 during the daily cron window.
 *
 * Uses a SHA-256 hash guard (`amiibo_catalog_hash` in `sync_state`) so unchanged days incur
 * 0 D1 table reads and 0 writes. When upstream items are added or regional release dates update,
 * expands multi-pose Amiibo (`MULTI_POSE_AMIIBO_EXPANSIONS`), auto-creates new `toy_series` rows,
 * chunks writes within `maxWritesPerRun` to respect Free Tier write limits, and evaluates
 * `user_tracking_rules` for newly added items.
 */
export async function syncWorkerAmiiboCatalog(
  env: Env,
  options: { maxWritesPerRun?: number } = {},
): Promise<{
  checked: boolean;
  hashMatch: boolean;
  addedCount: number;
  updatedCount: number;
  writesUsed: number;
}> {
  const maxWritesPerRun = options.maxWritesPerRun ?? 6000;
  const response = await fetch('https://amiiboapi.org/api/amiibo/?showusage', {
    headers: { 'User-Agent': 'CollectionTracker/1.0' },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    throw new Error(`AmiiboAPI failed: ${response.status}`);
  }

  let rawText = '';
  let data: {
    amiibo?: Array<{
      head: string;
      tail: string;
      name: string;
      amiiboSeries: string;
      gameSeries?: string;
      type?: string;
      image?: string;
      release?: {
        na?: string | null;
        jp?: string | null;
        eu?: string | null;
        au?: string | null;
      };
    }>;
  } | null = null;

  if (typeof response.text === 'function') {
    rawText = await response.text();
    if (rawText.trim()) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }
  }
  if (!data && typeof response.json === 'function') {
    data = (await response.json().catch(() => null)) as typeof data;
    if (data && !rawText) {
      rawText = JSON.stringify(data);
    }
  }

  const amiiboList = data?.amiibo;
  if (!Array.isArray(amiiboList) || amiiboList.length === 0) {
    return {
      checked: true,
      hashMatch: false,
      addedCount: 0,
      updatedCount: 0,
      writesUsed: 0,
    };
  }

  const encoder = new TextEncoder();
  const hashBuffer = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode('v2||' + (rawText || JSON.stringify(amiiboList))),
  );
  const currentHash = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const lastHashRow = await env.DB.prepare(
    "SELECT value FROM sync_state WHERE key = 'amiibo_catalog_hash'",
  ).first<{ value: string }>();

  if (lastHashRow?.value === currentHash) {
    return {
      checked: true,
      hashMatch: true,
      addedCount: 0,
      updatedCount: 0,
      writesUsed: 0,
    };
  }

  interface ExistingAmiiboRow {
    stable_id: number;
    id: string;
    name: string;
    amiibo_id: string | null;
    series_id: string | null;
    series: string | null;
    type: string | null;
    image_url: string | null;
    release_date: string | null;
    region: string | null;
    metadata_json: string | null;
    sort_index: number | null;
  }

  const [existingToysRes, existingSeriesRes, ignoredRes] = await Promise.all([
    env.DB.prepare(
      `SELECT stable_id, id, name, amiibo_id, series_id, series, type, image_url, release_date, region, metadata_json, sort_index
       FROM toys WHERE line = 'amiibo'`,
    ).all<ExistingAmiiboRow>(),
    env.DB.prepare(
      `SELECT id, name FROM toy_series WHERE line = 'amiibo'`,
    ).all<{ id: string; name: string }>(),
    env.DB.prepare(`SELECT id FROM ignored_items`).all<{ id: string }>(),
  ]);

  const ignoredSet = new Set<string>(
    (ignoredRes.results || []).map((r) => r.id),
  );
  const seriesIdByNameLower = new Map<string, string>();
  for (const s of existingSeriesRes.results || []) {
    seriesIdByNameLower.set(s.name.toLowerCase().trim(), s.id);
  }

  const existingById = new Map<string, ExistingAmiiboRow>();
  const existingByAmiiboId = new Map<string, ExistingAmiiboRow>();
  const existingByNameLower = new Map<string, ExistingAmiiboRow>();
  let maxSortIndex = 0;

  for (const row of existingToysRes.results || []) {
    if (row.id) existingById.set(row.id, row);
    if (row.amiibo_id) existingByAmiiboId.set(row.amiibo_id, row);
    if (row.name) existingByNameLower.set(row.name.toLowerCase().trim(), row);
    if (row.sort_index && row.sort_index > maxSortIndex) {
      maxSortIndex = row.sort_index;
    }
  }

  const slugify = slugifySegment;

  interface CandidateAmiiboItem {
    id: string;
    amiibo_id: string;
    name: string;
    series_name: string;
    type: string;
    image_url: string | null;
    release_date: string | null;
    region: string;
    metadata_json: string | null;
    isMultiPose: boolean;
  }

  const candidates: CandidateAmiiboItem[] = [];
  for (const a of amiiboList) {
    const amiiboId = `${a.head || ''}${a.tail || ''}`.trim();
    if (!amiiboId || !a.name) continue;
    const cleanName = a.name.toLowerCase().trim();
    const lowerSeries = (a.amiiboSeries || '').toLowerCase();
    const lowerGame = (a.gameSeries || '').toLowerCase();
    if (
      lowerSeries.includes('skylanders') ||
      lowerGame.includes('skylanders') ||
      cleanName.includes('hammer slam bowser') ||
      cleanName.includes('turbo charge donkey kong')
    ) {
      continue;
    }

    const effectiveSeries =
      a.amiiboSeries === 'Others' && a.gameSeries
        ? a.gameSeries
        : a.amiiboSeries || 'Other';

    const {
      region: defaultRegion,
      defaultDate,
      metadataJson,
    } = resolveAmiiboRegionsAndMetadata(a.release);

    const poseExpansions = MULTI_POSE_AMIIBO_EXPANSIONS[amiiboId];
    if (poseExpansions && poseExpansions.length > 0) {
      for (const p of poseExpansions) {
        const poseName = `${a.name}${p.nameSuffix}`;
        const poseId = p.slugSuffix ? `${amiiboId}${p.slugSuffix}` : amiiboId;
        candidates.push({
          id: poseId,
          amiibo_id: amiiboId,
          name: poseName,
          series_name: effectiveSeries,
          type: a.type || 'Figure',
          image_url: a.image || null,
          release_date: defaultDate,
          region: defaultRegion,
          metadata_json: metadataJson,
          isMultiPose: true,
        });
      }
      continue;
    }

    candidates.push({
      id: amiiboId,
      amiibo_id: amiiboId,
      name: a.name,
      series_name: effectiveSeries,
      type: a.type || 'Figure',
      image_url: a.image || null,
      release_date: defaultDate,
      region: defaultRegion,
      metadata_json: metadataJson,
      isMultiPose: false,
    });
  }

  const seriesStatements: D1PreparedStatement[] = [];
  const toyStatements: D1PreparedStatement[] = [];
  const newlyAddedToys: Array<{
    id: string;
    line: string;
    series: string;
    region: string | null;
  }> = [];

  let writesUsed = 0;
  let addedCount = 0;
  let updatedCount = 0;
  let stoppedEarly = false;

  for (const cand of candidates) {
    if (ignoredSet.has(cand.id) || ignoredSet.has(cand.amiibo_id)) {
      continue;
    }

    const existing = cand.isMultiPose
      ? existingById.get(cand.id) ||
        existingByNameLower.get(cand.name.toLowerCase().trim())
      : existingById.get(cand.id) ||
        existingByAmiiboId.get(cand.amiibo_id) ||
        existingByNameLower.get(cand.name.toLowerCase().trim());

    if (!existing) {
      // 1 toy row + 5 secondary indexes = 6 billable writes (+2 if creating a new toy_series row)
      const seriesKey = cand.series_name.toLowerCase().trim();
      let seriesId = seriesIdByNameLower.get(seriesKey) || null;
      const needsNewSeries = !seriesId && Boolean(seriesKey);
      const estimatedWrites = 6 + (needsNewSeries ? 2 : 0);

      if (writesUsed > 0 && writesUsed + estimatedWrites > maxWritesPerRun) {
        stoppedEarly = true;
        break;
      }

      if (needsNewSeries) {
        seriesId = `amiibo-${slugify(cand.series_name)}`;
        seriesIdByNameLower.set(seriesKey, seriesId);
        seriesStatements.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO toy_series (id, line, name) VALUES (?, 'amiibo', ?)`,
          ).bind(seriesId, cand.series_name),
        );
      }

      maxSortIndex++;
      toyStatements.push(
        env.DB.prepare(
          `INSERT INTO toys (
             id, name, line, series_id, series, type, release_date,
             image_url, amiibo_id, verified, metadata_json, sort_index, region
           ) VALUES (?, ?, 'amiibo', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        ).bind(
          cand.id,
          cand.name,
          seriesId,
          cand.series_name,
          cand.type,
          cand.release_date,
          cand.image_url,
          cand.amiibo_id,
          cand.metadata_json,
          maxSortIndex,
          cand.region,
        ),
      );

      const newRow: ExistingAmiiboRow = {
        stable_id: 0,
        id: cand.id,
        name: cand.name,
        amiibo_id: cand.amiibo_id,
        series_id: seriesId,
        series: cand.series_name,
        type: cand.type,
        image_url: cand.image_url,
        release_date: cand.release_date,
        region: cand.region,
        metadata_json: cand.metadata_json,
        sort_index: maxSortIndex,
      };
      existingById.set(cand.id, newRow);
      if (!cand.isMultiPose) {
        existingByAmiiboId.set(cand.amiibo_id, newRow);
      }
      existingByNameLower.set(cand.name.toLowerCase().trim(), newRow);

      newlyAddedToys.push({
        id: cand.id,
        line: 'amiibo',
        series: cand.series_name,
        region: cand.region,
      });

      writesUsed += estimatedWrites;
      addedCount++;
    } else {
      const regionChanged = Boolean(
        cand.region && existing.region !== cand.region,
      );
      const dateChanged = Boolean(
        cand.release_date && existing.release_date !== cand.release_date,
      );
      const imageMissing = Boolean(!existing.image_url && cand.image_url);
      const amiiboIdMissing = Boolean(!existing.amiibo_id && cand.amiibo_id);

      let mergedMetaJson = existing.metadata_json;
      let metaChanged = false;
      if (cand.metadata_json) {
        try {
          const candMeta = JSON.parse(cand.metadata_json) as {
            releases?: Record<string, string>;
          };
          const existMeta = existing.metadata_json
            ? (JSON.parse(existing.metadata_json) as Record<string, unknown>)
            : {};
          const existReleases = (existMeta['releases'] || {}) as Record<
            string,
            string
          >;
          const candReleases = candMeta.releases || {};
          for (const [reg, dt] of Object.entries(candReleases)) {
            if (dt && existReleases[reg] !== dt) {
              existReleases[reg] = dt;
              metaChanged = true;
            }
          }
          if (metaChanged) {
            existMeta['releases'] = existReleases;
            mergedMetaJson = JSON.stringify(existMeta);
          }
        } catch {
          // Ignore malformed metadata_json
        }
      }

      if (
        regionChanged ||
        dateChanged ||
        imageMissing ||
        amiiboIdMissing ||
        metaChanged
      ) {
        if (writesUsed > 0 && writesUsed + 6 > maxWritesPerRun) {
          stoppedEarly = true;
          break;
        }
        toyStatements.push(
          env.DB.prepare(
            `UPDATE toys
             SET region = ?,
                 release_date = COALESCE(?, release_date),
                 image_url = COALESCE(image_url, ?),
                 amiibo_id = COALESCE(amiibo_id, ?),
                 metadata_json = ?,
                 verified = 1
             WHERE stable_id = ?`,
          ).bind(
            cand.region || existing.region || 'USA',
            cand.release_date,
            cand.image_url,
            cand.amiibo_id,
            mergedMetaJson,
            existing.stable_id,
          ),
        );
        writesUsed += 6;
        updatedCount++;
      }
    }
  }

  for (let i = 0; i < seriesStatements.length; i += 100) {
    await env.DB.batch(seriesStatements.slice(i, i + 100));
  }
  for (let i = 0; i < toyStatements.length; i += 100) {
    await env.DB.batch(toyStatements.slice(i, i + 100));
  }

  if (newlyAddedToys.length > 0) {
    const matchedToyRuleRows = await evaluateTrackingRulesForNewToys(
      env,
      newlyAddedToys,
      { notifySubscribers: true },
    );
    writesUsed += matchedToyRuleRows * 2;
  }

  let compatWritesUsed = 0;
  if (!stoppedEarly) {
    const [compatAmiiboRes, hybridToysRes, nintendoGamesRes] =
      await Promise.all([
        env.DB.prepare(
          `SELECT stable_id, id, name, line, series, type, amiibo_id, metadata_json
           FROM toys WHERE line = 'amiibo'`,
        ).all<ToyCompatibilityToyInput>(),
        env.DB.prepare(
          `SELECT stable_id, id, name, line, series, type, amiibo_id, metadata_json
           FROM toys
           WHERE name IN ('Hammer Slam Bowser', 'Dark Hammer Slam Bowser', 'Turbo Charge Donkey Kong', 'Dark Turbo Charge Donkey Kong')`,
        ).all<ToyCompatibilityToyInput>(),
        env.DB.prepare(
          `SELECT stable_id, title, platform_id
           FROM games
           WHERE platform_id IN (23, 24, 25, 26, 27)`,
        ).all<ToyCompatibilityGameInput>(),
      ]);

    const compatToys: ToyCompatibilityToyInput[] = [
      ...(compatAmiiboRes.results || []),
      ...(hybridToysRes.results || []).filter((t) => t.line === 'Skylanders'),
    ];
    const desiredCompat: ToyGameCompatibilityRow[] =
      buildAmiiboCompatibilityEntries(
        amiiboList as AmiiboApiUsageItem[],
        compatToys,
        nintendoGamesRes.results || [],
      );

    if (desiredCompat.length > 0) {
      const targetToyIds = Array.from(
        new Set(desiredCompat.map((r) => r.toy_stable_id)),
      );
      const existingCompatRows = await queryChunkedByColumn(
        env.DB,
        `SELECT toy_stable_id, game_stable_id, can_read, can_write, description
         FROM toy_game_compatibility WHERE toy_stable_id`,
        targetToyIds,
      );
      const existingCompatMap = new Map<
        string,
        { can_read: number; can_write: number; description: string | null }
      >();
      for (const row of existingCompatRows) {
        const key = `${Number(row['toy_stable_id'])}:${Number(row['game_stable_id'])}`;
        existingCompatMap.set(key, {
          can_read: Number(row['can_read'] ?? 1),
          can_write: Number(row['can_write'] ?? 0),
          description: (row['description'] as string | null) ?? null,
        });
      }

      const compatStatements: D1PreparedStatement[] = [];
      for (const row of desiredCompat) {
        const existingCompat = existingCompatMap.get(
          `${row.toy_stable_id}:${row.game_stable_id}`,
        );
        if (
          existingCompat &&
          existingCompat.can_read === row.can_read &&
          existingCompat.can_write === row.can_write &&
          existingCompat.description === row.description
        ) {
          continue;
        }
        // WITHOUT ROWID PK + 1 secondary index = 2 billable writes per changed row
        if (writesUsed > 0 && writesUsed + 2 > maxWritesPerRun) {
          stoppedEarly = true;
          break;
        }
        compatStatements.push(
          env.DB.prepare(
            `INSERT INTO toy_game_compatibility (toy_stable_id, game_stable_id, can_read, can_write, description)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(toy_stable_id, game_stable_id) DO UPDATE SET
               can_read = excluded.can_read,
               can_write = excluded.can_write,
               description = excluded.description
             WHERE toy_game_compatibility.can_read IS NOT excluded.can_read
                OR toy_game_compatibility.can_write IS NOT excluded.can_write
                OR toy_game_compatibility.description IS NOT excluded.description`,
          ).bind(
            row.toy_stable_id,
            row.game_stable_id,
            row.can_read,
            row.can_write,
            row.description,
          ),
        );
        writesUsed += 2;
        compatWritesUsed += 2;
      }

      for (let i = 0; i < compatStatements.length; i += 100) {
        await env.DB.batch(compatStatements.slice(i, i + 100));
      }
    }
  }

  if (addedCount > 0 || updatedCount > 0) {
    await invalidateToysCatalogChunk(env);
    await markCatalogChunksDirty(env);
  }
  if (addedCount > 0 || updatedCount > 0 || compatWritesUsed > 0) {
    await markDbDirty(env);
  }

  if (!stoppedEarly) {
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('amiibo_catalog_hash', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
      .bind(currentHash)
      .run();
    writesUsed += 1;
  }

  return {
    checked: true,
    hashMatch: false,
    addedCount,
    updatedCount,
    writesUsed,
  };
}
