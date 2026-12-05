/**
 * Scheduled IGDB backfill, unmatched retry, watched-series discovery, and canonical catalog tailer.
 */

import {
  isOfficialIGDBGame,
  parseGameMetadataOnce,
  resolveIgdbLocalizedCoverUrl,
  type IgdbLocalizationEntry,
} from '../shared/queries';
import {
  getHardwareRevisionSiblingPlatformId,
  normalizeLegacyPlatformId,
} from '../shared/igdb_platforms';
import {
  isIgnoredFormatRelease,
  stripRomExtension,
} from '../shared/source_format';
import {
  CANONICAL_BUNDLES,
  CanonicalLinkingExclusivityGuard,
  detectPhysicalReleaseStatus,
  findCanonicalBundle,
  findUpgradeableCoarseRelease,
  getCanonicalSourcePriority,
  isCanonicalNoiseTitle,
  isCoarseReleaseSubsumedByExisting,
  isExistingReleaseCoveringCandidate,
  isIdenticalPhysicalMediaSignature,
  isPlatformSourceComplete,
  isRedundantNullCrcReleaseForExisting,
  isStorefrontExistenceSource,
  isVariantRedundantWithTitleOrMedia,
  regionsOverlap,
  CanonicalRelease,
} from '../shared/canonical_releases';
import {
  areCanonicalTitlesSequelCompatible,
  buildCanonicalLinkerMatchKeys,
  cleanCanonicalDisplayTitle,
  cleanTitleForIgdbLookup,
  extractPhysicalEditionForVariant,
  formatSwitch2EditionTitle,
  gameMatchesReleaseWithAlternatives,
  hasMetadataConstituentGames,
  isStructuralCompilationOrBundle,
  normalizeForIgdbMatch,
  normalizeSafeSequelNumerals,
  normalizeSwitch2EditionTitle,
  normalizeTitleForMatching,
  parseSwitch2EditionTitle,
  resolveCanonicalDisplayTitle,
  resolveEditionSplitWithCatalog,
  stripEditionSuffix,
} from '../shared/title_matching';
import {
  computeGameCanonicalSeries,
  resolveIgdbGroupCanonicalSeries,
  type IgdbGroupSeriesRow,
} from '../shared/canonical_series';
import { cleanRetailTitle } from '../shared/retail';
import { classifyStorefrontProduct } from '../shared/storefront_classifier';
import {
  type Env,
  getCanonicalTailerConfig,
  invalidateEdgeApiCache,
  invalidateSeriesScanCache,
  resolveWorkerPlanTier,
} from './runtime_env';
import {
  classifyIgdbVersionParentEdition,
  extractIgdbCoverImageUrl,
  extractIgdbPlatformIds,
  fetchIgdbMetadataForTitles,
  IGDB_MULTIQUERY_MAX,
  IGDB_VERSION_PARENT_SELECT_FIELDS,
  type IgdbGameMeta,
  type IgdbRelatedEditionRef,
  type IgdbReleaseDateEntry,
  type IgdbSearchCandidate,
  mergeMetadataJsonFields,
  normalizeIgdbGameLocalizations,
  queryIGDBEdge,
  resolveIgdbPlatformReleaseDate,
  sanitizeIgdbSearchTerm,
  shouldSuppressCrossGenBasePlatform,
  toIgdbGameMeta,
  type VersionParentMediaContext,
} from './igdb_client';
import {
  getBroadCatalogSeedStatus,
  invalidateCatalogManifest,
  markCatalogChunksDirty,
  markDbDirty,
} from './catalog_snapshots';
import {
  allocateNextGameStableId,
  attachReleasesToExistingCatalogGame,
  expandPlatformsWithRevisionSiblings,
  insertCatalogGameWithReleases,
  loadPlatformLookupMaps,
  mergeDuplicateGameIntoTarget,
  nextSequentialReleaseId,
  resolveComboCartConstituentsFromDbOrIgdb,
  resolveComboConstituentTitlesForPlatform,
  resolveTier4PositiveIdentity,
} from './catalog_mutations';
import {
  evaluateTrackingRulesForNewGames,
  isSeriesTrackable,
  promoteNewlyTrackableOwnedGames,
} from './tracking_and_notifications';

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
/**
 * Reconciles `canonical_series` deterministically across all platform rows sharing any
 * touched `igdb_id` (plus child editions referencing it via `version_parent_igdb_id`),
 * enforcing one-way parent -> child tag inheritance and identical sibling series assignment.
 */
export async function reconcileIgdbGroupCanonicalSeries(
  env: Env,
  igdbIds: Iterable<number | null | undefined>,
): Promise<number> {
  const uniqueIds = Array.from(
    new Set(
      Array.from(igdbIds).filter(
        (id): id is number =>
          typeof id === 'number' && Number.isFinite(id) && id > 0,
      ),
    ),
  );
  if (uniqueIds.length === 0) return 0;

  type DbGroupRow = IgdbGroupSeriesRow & { canonical_series: string | null };
  const allRowsByStableId = new Map<number, DbGroupRow>();

  try {
    for (let i = 0; i < uniqueIds.length; i += 40) {
      const chunk = uniqueIds.slice(i, i + 40);
      const ph = chunk.map(() => '?').join(',');
      const res = await env.DB.prepare(
        `SELECT stable_id, title, igdb_id, version_parent_igdb_id, collections, franchises, canonical_series, metadata_json
         FROM games
         WHERE igdb_id IN (${ph}) OR version_parent_igdb_id IN (${ph})`,
      )
        .bind(...chunk, ...chunk)
        .all<DbGroupRow>();
      for (const row of res.results || []) {
        allRowsByStableId.set(row.stable_id, row);
      }
    }
  } catch {
    return 0;
  }

  if (allRowsByStableId.size === 0) return 0;

  const extraGroupIds = new Set<number>();
  const neededParentIds = new Set<number>();
  const knownByIgdb = new Map<number, DbGroupRow[]>();
  for (const row of allRowsByStableId.values()) {
    if (row.igdb_id && row.igdb_id > 0) {
      const arr = knownByIgdb.get(row.igdb_id) || [];
      arr.push(row);
      knownByIgdb.set(row.igdb_id, arr);
      if (!uniqueIds.includes(row.igdb_id)) {
        extraGroupIds.add(row.igdb_id);
      }
    }
    if (row.version_parent_igdb_id && row.version_parent_igdb_id > 0) {
      neededParentIds.add(row.version_parent_igdb_id);
    }
  }

  // Pull complete sibling sets for any child groups or missing parent rows
  const missingLookupIds = Array.from(
    new Set([...extraGroupIds, ...neededParentIds]),
  ).filter((id) => !uniqueIds.includes(id));
  for (let i = 0; i < missingLookupIds.length; i += 80) {
    const chunk = missingLookupIds.slice(i, i + 80);
    const ph = chunk.map(() => '?').join(',');
    const res = await env.DB.prepare(
      `SELECT stable_id, title, igdb_id, version_parent_igdb_id, collections, franchises, canonical_series, metadata_json
       FROM games
       WHERE igdb_id IN (${ph})`,
    )
      .bind(...chunk)
      .all<DbGroupRow>();
    for (const row of res.results || []) {
      allRowsByStableId.set(row.stable_id, row);
    }
  }

  const groupsByIgdb = new Map<number, DbGroupRow[]>();
  const parentByIgdb = new Map<number, DbGroupRow>();
  for (const row of allRowsByStableId.values()) {
    if (!row.igdb_id || row.igdb_id <= 0) continue;
    const arr = groupsByIgdb.get(row.igdb_id) || [];
    arr.push(row);
    groupsByIgdb.set(row.igdb_id, arr);
    if (!parentByIgdb.has(row.igdb_id)) {
      parentByIgdb.set(row.igdb_id, row);
    }
  }

  const updateStmts: D1PreparedStatement[] = [];
  for (const groupRows of groupsByIgdb.values()) {
    const expectedSeries = resolveIgdbGroupCanonicalSeries(
      groupRows,
      parentByIgdb,
    );
    if (!expectedSeries) continue;
    for (const row of groupRows) {
      if (row.canonical_series !== expectedSeries) {
        updateStmts.push(
          env.DB.prepare(
            `UPDATE games SET canonical_series = ? WHERE stable_id = ? AND canonical_series IS NOT ?`,
          ).bind(expectedSeries, row.stable_id, expectedSeries),
        );
      }
    }
  }

  for (let i = 0; i < updateStmts.length; i += 100) {
    await env.DB.batch(updateStmts.slice(i, i + 100));
  }
  return updateStmts.length;
}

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
      !classifyStorefrontProduct({
        title: row.title,
        platformId: row.platform_id,
        categoryHint: 'game',
      }).isPhysicalGame ||
      isCanonicalNoiseTitle(row.title, row.platform_id, null)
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
  const touchedIgdbIds = new Set<number>();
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

    const baseDisplayTitle =
      meta.resolved_variant_label && meta.name
        ? meta.name
        : resolveCanonicalDisplayTitle(game.title, meta.name);
    let hasNs2Alt = false;
    if (
      game.platform_id === 27 &&
      !parseSwitch2EditionTitle(baseDisplayTitle) &&
      meta.metadata_json
    ) {
      try {
        const parsedMeta = JSON.parse(meta.metadata_json) as {
          alternative_names?: Array<{ name?: string }>;
        };
        if (Array.isArray(parsedMeta.alternative_names)) {
          hasNs2Alt = parsedMeta.alternative_names.some((a) =>
            Boolean(parseSwitch2EditionTitle(a?.name)),
          );
        }
      } catch {
        // ignore malformed metadata_json
      }
    }
    const nextTitle =
      game.platform_id === 27 &&
      (hasNs2Alt || parseSwitch2EditionTitle(baseDisplayTitle))
        ? normalizeSwitch2EditionTitle(
            hasNs2Alt && !parseSwitch2EditionTitle(baseDisplayTitle)
              ? formatSwitch2EditionTitle(baseDisplayTitle)
              : baseDisplayTitle,
          )
        : baseDisplayTitle;
    if (meta.igdb_id && meta.igdb_id > 0) {
      touchedIgdbIds.add(meta.igdb_id);
    }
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
  if (touchedIgdbIds.size > 0) {
    const reconciled = await reconcileIgdbGroupCanonicalSeries(
      env,
      touchedIgdbIds,
    );
    tickWritesUsed += reconciled * 10;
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
        const nextTitle = canonicalMeta.name
          ? parseSwitch2EditionTitle(canonicalMeta.name)
            ? normalizeSwitch2EditionTitle(canonicalMeta.name)
            : canonicalMeta.name
          : game.title;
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
  const seriesReconcileIds = new Set<number>();
  for (const g of batchGames) {
    if (g.igdb_id && g.igdb_id > 0) seriesReconcileIds.add(g.igdb_id);
  }
  if (seriesReconcileIds.size > 0) {
    await reconcileIgdbGroupCanonicalSeries(env, seriesReconcileIds);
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
    let seriesExclusivityGuard: CanonicalLinkingExclusivityGuard | null = null;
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
        seriesExclusivityGuard = new CanonicalLinkingExclusivityGuard(
          platGamesForGuard,
        );
        for (const gl of guardLinksRes.results || []) {
          const isCompContainer =
            seriesExclusivityGuard.isCompilationContainerGame({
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
        }
      } catch {
        // Minimal test schemas safeguard
      }
    }
    if (!seriesExclusivityGuard) {
      seriesExclusivityGuard = new CanonicalLinkingExclusivityGuard(
        platGamesForGuard,
      );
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
    const isStorefrontRow =
      row.source === 'retail_catalog' || row.source === 'lgn';
    if (
      isStorefrontRow &&
      (!classifyStorefrontProduct({
        store: row.source === 'lgn' ? 'Limited Game News' : undefined,
        title: row.raw_title,
        platformId: row.platform_id,
        regionHint: row.region,
        categoryHint: 'game',
      }).isPhysicalGame ||
        isCanonicalNoiseTitle(row.raw_title, row.platform_id, row.variants))
    ) {
      continue;
    }
    const isPackInRow = Boolean(row.packin_host_normalized_title?.trim());
    const cleanedTitle = isStorefrontRow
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
    const rawNoExt = stripRomExtension(sampleRomName || cleanRelTitle);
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
    const rawNoExt = stripRomExtension(sampleRomName || cleanRelTitle);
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
            (r.source === 'retail_catalog' || r.source === 'lgn') &&
            (!classifyStorefrontProduct({
              store: r.source === 'lgn' ? 'Limited Game News' : undefined,
              title: r.raw_title,
              platformId: group.platform_id,
              regionHint: r.region,
              categoryHint: 'game',
            }).isPhysicalGame ||
              isCanonicalNoiseTitle(r.raw_title, group.platform_id, r.variants))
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
      preferredRel.source === 'retail_catalog' || preferredRel.source === 'lgn'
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
    const resolvedDisplayTitle = resolveCanonicalDisplayTitle(
      sourceTitle,
      igdbMeta?.name,
    );
    const displayTitle =
      group.platform_id === 27 && parseSwitch2EditionTitle(resolvedDisplayTitle)
        ? normalizeSwitch2EditionTitle(resolvedDisplayTitle)
        : resolvedDisplayTitle;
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
    const ingestedIgdbIds = newlyIngestedForTracking
      .map((g) => g.igdbId)
      .filter((id): id is number => typeof id === 'number' && id > 0);
    if (ingestedIgdbIds.length > 0) {
      await reconcileIgdbGroupCanonicalSeries(env, ingestedIgdbIds);
    }
    // Each user_game_releases row insert incurs 1 + 1 = 2 billable writes
    const ruleWrites = matchedSeekingRows * 2;
    tickWritesUsed += ruleWrites;
    invalidateSeriesScanCache();
    await markDbDirty(env);
    await markCatalogChunksDirty(env);
    await invalidateEdgeApiCache(undefined, { invalidateCatalog: true });
  } else if (anyReleasesChanged) {
    await markDbDirty(env);
    await markCatalogChunksDirty(env);
    await invalidateEdgeApiCache(undefined, { invalidateCatalog: true });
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
