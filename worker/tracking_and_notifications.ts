/**
 * Series tracking rules, Amiibo compatibility sync, and Web Push launch/deal notifications.
 */

import { getHardwareRevisionSiblingPlatformId } from '../shared/igdb_platforms';
import {
  isPackInCompanionDemoRom,
  isRegionMatchingHome,
} from '../shared/source_format';
import { regionsOverlap } from '../shared/canonical_releases';
import {
  normalizeTitleForMatching,
  stripEditionSuffix,
} from '../shared/title_matching';
import { MULTI_POSE_AMIIBO_EXPANSIONS } from '../shared/amiibo_poses';
import {
  AMIIBO_CONSOLE_PLATFORMS,
  AMIIBO_HYBRID_SKYLANDER_NAMES,
  AmiiboApiUsageItem,
  ToyCompatibilityGameInput,
  ToyCompatibilityToyInput,
  ToyGameCompatibilityRow,
  buildAmiiboCompatibilityEntries,
} from '../shared/toy_compatibility';
import { computeGameCanonicalSeriesWithSource } from '../shared/canonical_series';
import { RetailDealItem } from '../shared/retail';
import {
  type AutoSeekReleaseScope,
  type TrackingRuleCandidateRelease,
  TrackingRuleGameInput,
  buildReleaseMediaSlotMap,
  isTrackingReleaseSourceVerified,
  normalizeAutoSeekReleaseScope,
  selectSatisfiedSiblingSeekingReleaseIds,
  selectTrackingRuleTargetsForGame,
} from '../shared/tracking_rules';
import {
  sendWebPushNotification,
  resolveVapidSubject,
  WebPushNotificationPayload,
} from './web_push';
import { BoutiquePreOrder } from '../shared/physical_feeds';
import {
  DealNotificationPreferences,
  LaunchDayScope,
} from '../src/app/core/models/collection.models';
import { type Env, normalizeAutoSeekRegionScope } from './runtime_env';
import {
  invalidateToysCatalogChunk,
  markCatalogChunksDirty,
  markDbDirty,
  queryChunkedByColumn,
} from './catalog_snapshots';
import { loadPlatformLookupMaps } from './catalog_mutations';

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
    let releaseScope: AutoSeekReleaseScope = 'one_per_game';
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
      `SELECT g.stable_id, g.id as game_slug, g.platform_id, g.igdb_id, g.title, g.collections, g.franchises,
              r.id as release_id, COALESCE(r.region, g.region) as region, r.variants, r.rom_name,
              r.rom_crc, r.serial_code, r.notes,
              r.canonical_release_id, r.verified_source,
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
        igdb_id: number | null;
        title: string | null;
        collections: string | null;
        franchises: string | null;
        release_id: string;
        region: string | null;
        variants: string | null;
        rom_name: string | null;
        rom_crc: string | null;
        serial_code: string | null;
        notes: string | null;
        canonical_release_id: number | null;
        verified_source: string | null;
        ownership_status: number;
      }>();

    // Load all games this user already tracks to deduplicate across hardware-revision sibling platforms (e.g. 23<->25, 14<->18)
    const userTrackedGames: Array<{
      stable_id: number;
      platform_id: number | null;
      title: string | null;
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
        .bind(userId)
        .all<{
          stable_id: number;
          platform_id: number | null;
          title: string | null;
          igdb_id: number | null;
        }>();
      for (const row of trackedRows.results || []) {
        userTrackedGames.push(row);
      }
    } catch {
      // Minimal test mocks without full games/game_releases columns
    }

    const untrackableGames = new Set<number>();
    const gameMetaById = new Map<
      number,
      {
        gameSlug: string;
        platformId: number | null;
        igdbId: number | null;
        title: string;
      }
    >();
    const byGame = new Map<
      number,
      Array<{
        release_id: string;
        region: string | null;
        variants: string | null;
        rom_name: string | null;
        rom_crc: string | null;
        serial_code: string | null;
        notes: string | null;
        canonical_release_id: number | null;
        verified_source: string | null;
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
          igdbId: row.igdb_id ?? null,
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

    const ignoredPlatforms =
      (await loadIgnoredPlatformsByUser(env, [userId])).get(userId) ??
      new Set<number>();

    const statements: D1PreparedStatement[] = [];
    const addedItems: Array<{ stableId: number; releaseId: string }> = [];
    for (const [stableId, rels] of byGame.entries()) {
      if (stableId === gameStableId) continue;
      // Siblings that only share a generic title-derived series are not real series members
      if (untrackableGames.has(stableId)) continue;

      const meta = gameMetaById.get(stableId);
      if (meta?.platformId != null && ignoredPlatforms.has(meta.platformId)) {
        continue;
      }
      const siblingPid =
        meta?.platformId != null
          ? getHardwareRevisionSiblingPlatformId(meta.platformId)
          : null;
      const normTitle = normalizeTitleForMatching(meta?.title || '');
      const alreadyOwnedOrTrackedEquivalent = userTrackedGames.some((owned) => {
        if (owned.stable_id === stableId) return false;
        const sameOrSiblingPlatform =
          owned.platform_id === (meta?.platformId ?? null) ||
          (siblingPid !== null && owned.platform_id === siblingPid);
        if (!sameOrSiblingPlatform) return false;
        if (meta?.igdbId && meta.igdbId > 0 && owned.igdb_id === meta.igdbId) {
          return true;
        }
        return Boolean(
          normTitle &&
          normalizeTitleForMatching(owned.title || '') === normTitle,
        );
      });
      if (alreadyOwnedOrTrackedEquivalent) continue;

      const matchingRels = rels.filter(
        (r) =>
          isTrackingReleaseSourceVerified({
            id: r.release_id,
            region: r.region,
            canonicalReleaseId: r.canonical_release_id,
            romName: r.rom_name,
            romCrc: r.rom_crc,
            serialCode: r.serial_code,
            notes: r.notes,
            isSourceVerified: Boolean(
              r.verified_source && r.verified_source.trim().length > 0,
            ),
          }) &&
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
      } else if (releaseScope === 'unique_media') {
        const candidateInputs: TrackingRuleCandidateRelease[] = rels.map(
          (r) => ({
            id: r.release_id,
            region: r.region,
            variants: r.variants,
            romName: r.rom_name,
            romCrc: r.rom_crc,
            serialCode: r.serial_code,
            notes: r.notes,
            canonicalReleaseId: r.canonical_release_id,
            verifiedSource: r.verified_source,
          }),
        );
        const slotMap = buildReleaseMediaSlotMap(candidateInputs);
        const chosenBySlot: typeof matchingRels = [];
        for (const cand of matchingRels) {
          const candSlot = slotMap.get(cand.release_id) ?? 'base';
          const alreadyPicked = chosenBySlot.some(
            (prev) =>
              (slotMap.get(prev.release_id) ?? 'base') === candSlot &&
              ((!prev.region && !cand.region) ||
                regionsOverlap(prev.region, cand.region)),
          );
          if (alreadyPicked) continue;
          const slotSatisfied = rels.some(
            (other) =>
              Number(other.ownership_status) > 0 &&
              (slotMap.get(other.release_id) ?? 'base') === candSlot &&
              ((!other.region && !cand.region) ||
                regionsOverlap(other.region, cand.region)),
          );
          if (slotSatisfied) continue;
          chosenBySlot.push(cand);
          statements.push(
            env.DB.prepare(
              `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media)
               VALUES (?, ?, ?, 0)
               ON CONFLICT(user_id, release_id) DO UPDATE SET
                 ownership_status = excluded.ownership_status
               WHERE user_game_releases.ownership_status = 0`,
            ).bind(userId, cand.release_id, targetStatus),
          );
          addedItems.push({ stableId, releaseId: cand.release_id });
        }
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
            platformId: meta?.platformId ?? null,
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
 * Loads per-user sets of explicitly ignored platform IDs (`rule_type = 'platform' AND is_ignored = 1`).
 */
export async function loadIgnoredPlatformsByUser(
  env: Env,
  userIds: number[],
): Promise<Map<number, Set<number>>> {
  const result = new Map<number, Set<number>>();
  const uniqueUserIds = Array.from(
    new Set(userIds.filter((id) => Number.isInteger(id) && id > 0)),
  );
  if (uniqueUserIds.length === 0) return result;

  try {
    for (let i = 0; i < uniqueUserIds.length; i += 50) {
      const chunk = uniqueUserIds.slice(i, i + 50);
      const ph = chunk.map(() => '?').join(',');
      const rows = await env.DB.prepare(
        `SELECT user_id, match_value
         FROM user_tracking_rules
         WHERE user_id IN (${ph}) AND rule_type = 'platform' AND is_ignored = 1`,
      )
        .bind(...chunk)
        .all<{ user_id: number; match_value: string }>();
      for (const row of rows.results || []) {
        const pid = Number(row.match_value);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        let set = result.get(row.user_id);
        if (!set) {
          set = new Set<number>();
          result.set(row.user_id, set);
        }
        set.add(pid);
      }
    }
  } catch {
    // Minimal test schemas may omit user_tracking_rules
  }
  return result;
}

/**
 * Resets Seeking (2) user_game_releases back to None (0) for every game
 * assigned to a given canonical series when ignoring or removing a series rule.
 */
export async function clearSeekingReleasesForSeries(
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
 * Resets Seeking (2) user_game_releases back to None (0) for every game
 * belonging to an ignored/uncollected platform (`PrioritySeeking` 4, `Ordered` 3,
 * and `Owned` 1 are preserved).
 */
export async function clearSeekingReleasesForPlatform(
  env: Env,
  userId: number,
  platformId: number,
): Promise<number> {
  const clearRes = await env.DB.prepare(
    `UPDATE user_game_releases
     SET ownership_status = 0
     WHERE user_id = ?
       AND ownership_status = 2
       AND release_id IN (
         SELECT r.id FROM game_releases r
         JOIN games g ON g.stable_id = r.game_id
         WHERE g.platform_id = ?
       )`,
  )
    .bind(userId, platformId)
    .run();
  return Number(clearRes.meta?.changes || 0);
}

/**
 * Evaluates active `user_tracking_rules` (series and platform rules) for newly added games
 * and automatically marks matching releases as Seeking (2) or PrioritySeeking (4).
 */
export function parseValidGtinBarcode(
  upc: string | null | undefined,
): string | null {
  const trimmed = (upc || '').trim();
  // Safe regex boundary: validates standardized 8..14 digit UPC/EAN/JAN/GTIN-14 retail barcodes.
  return /^\d{8,14}$/.test(trimmed) ? trimmed : null;
}

export function buildBoutiqueFallbackGameId(
  store: string,
  title: string,
): string {
  // Safe regex boundary: normalizes retail store name into an ASCII slug prefix for uncataloged pre-order IDs.
  const storeSlug = store.toLowerCase().replace(/[^a-z0-9]/g, '-');
  return `boutique-${storeSlug}-${encodeURIComponent(title)}`;
}

export function slugifySegment(value: string): string {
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

export interface WatchedSeriesAlertItem {
  userId: number;
  itemType: 'game' | 'toy';
  itemId: string;
  title: string;
  series: string;
  platformId?: number | null;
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

    const ignoredPlatformsByUser = await loadIgnoredPlatformsByUser(
      env,
      subscriptions.map((s) => s.user_id || 1),
    );

    for (const sub of subscriptions) {
      const subUserId = sub.user_id || 1;
      const userItems = byUser.get(subUserId);
      if (!userItems || userItems.length === 0) continue;

      const userIgnoredPlatforms = ignoredPlatformsByUser.get(subUserId);
      const visibleUserItems =
        userIgnoredPlatforms && userIgnoredPlatforms.size > 0
          ? userItems.filter(
              (item) =>
                item.platformId == null ||
                !userIgnoredPlatforms.has(Number(item.platformId)),
            )
          : userItems;
      if (visibleUserItems.length === 0) continue;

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
      const gameItems = visibleUserItems.filter(
        (item) => item.itemType === 'game',
      );
      const toyItems = visibleUserItems.filter(
        (item) => item.itemType === 'toy',
      );
      const itemGroups: Array<{
        kind: 'game' | 'toy';
        subset: WatchedSeriesAlertItem[];
      }> = [];
      if (gameItems.length > 0) {
        itemGroups.push({ kind: 'game', subset: gameItems });
      }
      if (toyItems.length > 0) {
        itemGroups.push({ kind: 'toy', subset: toyItems });
      }

      for (const { kind, subset } of itemGroups) {
        if (subset.length > 1) {
          const lines = subset.map(
            (item) =>
              `• ${item.title}${item.platformName ? ` (${item.platformName})` : ''}${item.series ? ` — ${item.series}` : ''}`,
          );
          const chunks = buildMultiLineNotificationBodies(lines);
          const batchIds = Array.from(
            new Set(subset.map((item) => String(item.itemId))),
          );
          const targetUrl =
            kind === 'toy'
              ? `/collection/toys?reset=1&ownership=all&ids=${batchIds.map(encodeURIComponent).join(',')}`
              : `/collection/games?reset=1&ownership=all&ids=${batchIds.map(encodeURIComponent).join(',')}`;
          chunks.forEach((body, idx) => {
            const suffix =
              chunks.length > 1 ? ` (${idx + 1}/${chunks.length})` : '';
            payloadsToSend.push({
              title: `✨ ${subset.length} New Watched Series Additions${suffix}`,
              body,
              icon: '/icons/icon-192.png',
              badge: '/icons/badge-96.png',
              data: {
                url: targetUrl,
              },
            });
          });
        } else {
          const item = subset[0];
          payloadsToSend.push({
            title: `✨ New in ${item.series || 'Watched Series'}: ${item.title}`,
            body: `Added to your Seeking list${item.platformName ? ` (${item.platformName})` : ''}.`,
            icon: '/icons/icon-192.png',
            badge: '/icons/badge-96.png',
            data: {
              url:
                item.itemType === 'toy'
                  ? `/toy/${item.itemId}`
                  : `/game/${item.itemId}`,
            },
          });
        }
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
      is_ignored?: number | boolean;
    }> = [];
    try {
      const { results: ruleRows } = await env.DB.prepare(
        `SELECT r.user_id, r.rule_type, r.match_value, r.target_status, r.region_scope, r.is_ignored,
                COALESCE(u.home_region, 'USA') as home_region,
                COALESCE(u.auto_seek_release_scope, 'one_per_game') as auto_seek_release_scope
         FROM users u
         CROSS JOIN user_tracking_rules r
         WHERE u.id > 0 AND r.user_id = u.id AND r.rule_type IN ('series', 'platform')`,
      ).all<{
        user_id: number;
        rule_type: 'series' | 'platform';
        match_value: string;
        target_status: number;
        region_scope: string;
        is_ignored: number;
        home_region: string;
        auto_seek_release_scope: string;
      }>();
      rules = ruleRows || [];
    } catch {
      const { results: ruleRows } = await env.DB.prepare(
        `SELECT r.user_id, r.rule_type, r.match_value, r.target_status, r.region_scope, r.is_ignored,
                COALESCE(u.home_region, 'USA') as home_region
         FROM users u
         CROSS JOIN user_tracking_rules r
         WHERE u.id > 0 AND r.user_id = u.id AND r.rule_type IN ('series', 'platform')`,
      ).all<{
        user_id: number;
        rule_type: 'series' | 'platform';
        match_value: string;
        target_status: number;
        region_scope: string;
        is_ignored: number;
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
      const existingMultiGameIds = new Set<number>();
      for (const p of pairs) {
        releaseIdsToCheck.add(p.releaseId);
        if (
          p.releaseScope === 'one_per_game' ||
          p.releaseScope === 'unique_media'
        ) {
          for (const rid of p.allGameReleaseIds) {
            releaseIdsToCheck.add(rid);
          }
          if (
            p.releaseScope === 'unique_media' &&
            p.allGameReleaseIds.some(
              (rid) => !(p.siblingSlotReleaseIds ?? []).includes(rid),
            )
          ) {
            existingMultiGameIds.add(p.gameStableId);
          }
        }
      }
      const existingSlotSiblingsByTargetKey = new Map<string, string[]>();
      if (existingMultiGameIds.size > 0) {
        try {
          const dbRelsByGame = new Map<
            number,
            Array<
              TrackingRuleCandidateRelease & {
                id: string;
              }
            >
          >();
          const gids = Array.from(existingMultiGameIds);
          for (let i = 0; i < gids.length; i += 80) {
            const chunk = gids.slice(i, i + 80);
            const ph = chunk.map(() => '?').join(',');
            const relRes = await env.DB.prepare(
              `SELECT id, game_id, region, variants, rom_name, rom_crc, serial_code, notes, verified_source
               FROM game_releases
               WHERE game_id IN (${ph})`,
            )
              .bind(...chunk)
              .all<{
                id: string;
                game_id: number;
                region: string | null;
                variants: string | null;
                rom_name: string | null;
                rom_crc: string | null;
                serial_code: string | null;
                notes: string | null;
                verified_source: string | null;
              }>();
            for (const r of relRes.results || []) {
              releaseIdsToCheck.add(r.id);
              let list = dbRelsByGame.get(r.game_id);
              if (!list) {
                list = [];
                dbRelsByGame.set(r.game_id, list);
              }
              list.push({
                id: r.id,
                region: r.region,
                variants: r.variants,
                romName: r.rom_name,
                romCrc: r.rom_crc,
                serialCode: r.serial_code,
                notes: r.notes,
                verifiedSource: r.verified_source,
              });
            }
          }
          for (const p of pairs) {
            if (p.releaseScope !== 'unique_media') continue;
            const fullRels = dbRelsByGame.get(p.gameStableId);
            if (!fullRels || fullRels.length === 0) continue;
            const slotMap = buildReleaseMediaSlotMap(fullRels);
            const targetRel = fullRels.find((r) => r.id === p.releaseId);
            if (!targetRel) continue;
            const targetSlot = slotMap.get(targetRel.id) ?? 'base';
            const sibIds = fullRels
              .filter(
                (r) =>
                  (slotMap.get(r.id) ?? 'base') === targetSlot &&
                  ((!r.region && !targetRel.region) ||
                    regionsOverlap(r.region, targetRel.region)),
              )
              .map((r) => r.id);
            existingSlotSiblingsByTargetKey.set(
              `${p.gameStableId}::${p.releaseId}`,
              sibIds,
            );
          }
        } catch {
          // Minimal test schemas may omit some game_releases columns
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
      const queuedUniqueMediaSlots = new Set<string>();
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
        } else if (p.releaseScope === 'unique_media') {
          const slotUniqueKey = `${p.gameStableId}::${p.mediaSlotKey ?? p.releaseId}`;
          if (queuedUniqueMediaSlots.has(slotUniqueKey)) continue;
          const slotIds = existingSlotSiblingsByTargetKey.get(
            `${p.gameStableId}::${p.releaseId}`,
          ) ??
            p.siblingSlotReleaseIds ?? [p.releaseId];
          const hasSlotActive = slotIds.some(
            (rid) => (existingStatusByRel.get(rid) ?? 0) > 0,
          );
          if (hasSlotActive) continue;
          queuedUniqueMediaSlots.add(slotUniqueKey);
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
              platformId: p.platformId,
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
 * Automatically clears satisfied `Seeking (2)` sibling releases (`ownership_status = 0`)
 * when a release transitions to `Owned (1)` or `Ordered (3)`, honoring the user's
 * `auto_seek_release_scope` (`one_per_game` or `unique_media`) while preserving
 * `Owned (1)`, `Ordered (3)`, and `Priority Seeking (4)`.
 */
export async function clearSatisfiedSiblingSeekingReleases(
  env: Env,
  userId: number,
  toggledReleases: Array<{ id: string; gameId: number }>,
): Promise<string[]> {
  if (!userId || !toggledReleases || toggledReleases.length === 0) return [];
  try {
    let rawScope: string | null = 'one_per_game';
    try {
      const userRow = await env.DB.prepare(
        "SELECT COALESCE(auto_seek_release_scope, 'one_per_game') as auto_seek_release_scope FROM users WHERE id = ?",
      )
        .bind(userId)
        .first<{ auto_seek_release_scope: string }>();
      rawScope = userRow?.auto_seek_release_scope ?? 'one_per_game';
    } catch {
      rawScope = 'one_per_game';
    }
    const scope = normalizeAutoSeekReleaseScope(rawScope);
    if (scope === 'all_releases') return [];

    const gameIds = Array.from(
      new Set(toggledReleases.map((r) => r.gameId).filter((g) => g > 0)),
    );
    if (gameIds.length === 0) return [];

    interface SiblingReleaseRow {
      id: string;
      game_id: number;
      region: string | null;
      variants: string | null;
      rom_name: string | null;
      rom_crc?: string | null;
      serial_code?: string | null;
      notes?: string | null;
      verified_source?: string | null;
    }

    const allReleasesByGame = new Map<number, SiblingReleaseRow[]>();
    const allCandidateIds: string[] = [];

    for (let i = 0; i < gameIds.length; i += 80) {
      const chunk = gameIds.slice(i, i + 80);
      const ph = chunk.map(() => '?').join(',');
      let rows: SiblingReleaseRow[] = [];
      try {
        const res = await env.DB.prepare(
          `SELECT id, game_id, region, variants, rom_name, rom_crc, serial_code, notes, verified_source
           FROM game_releases
           WHERE game_id IN (${ph})`,
        )
          .bind(...chunk)
          .all<SiblingReleaseRow>();
        rows = res.results || [];
      } catch {
        const res = await env.DB.prepare(
          `SELECT id, game_id, region, variants, rom_name
           FROM game_releases
           WHERE game_id IN (${ph})`,
        )
          .bind(...chunk)
          .all<SiblingReleaseRow>();
        rows = res.results || [];
      }
      for (const r of rows) {
        allCandidateIds.push(r.id);
        let list = allReleasesByGame.get(r.game_id);
        if (!list) {
          list = [];
          allReleasesByGame.set(r.game_id, list);
        }
        list.push(r);
      }
    }

    if (allCandidateIds.length === 0) return [];

    const statusByRelId = new Map<string, number>();
    for (let i = 0; i < allCandidateIds.length; i += 80) {
      const chunk = allCandidateIds.slice(i, i + 80);
      const ph = chunk.map(() => '?').join(',');
      const res = await env.DB.prepare(
        `SELECT release_id, ownership_status
         FROM user_game_releases
         WHERE user_id = ? AND release_id IN (${ph})`,
      )
        .bind(userId, ...chunk)
        .all<{ release_id: string; ownership_status: number }>();
      for (const row of res.results || []) {
        statusByRelId.set(row.release_id, Number(row.ownership_status || 0));
      }
    }

    const toggledSet = new Set(toggledReleases.map((r) => r.id));
    const clearedSet = new Set<string>();

    for (const toggled of toggledReleases) {
      const gameRels = allReleasesByGame.get(toggled.gameId) || [];
      const toggledRow = gameRels.find((r) => r.id === toggled.id);
      if (!toggledRow) continue;

      const relInputs = gameRels.map((r) => ({
        id: r.id,
        region: r.region,
        variants: r.variants,
        romName: r.rom_name,
        romCrc: r.rom_crc ?? null,
        serialCode: r.serial_code ?? null,
        notes: r.notes ?? null,
        verifiedSource: r.verified_source ?? null,
        ownershipStatus: statusByRelId.get(r.id) ?? 0,
      }));
      const toggledInput = relInputs.find((r) => r.id === toggled.id);
      if (!toggledInput) continue;

      const satisfiedIds = selectSatisfiedSiblingSeekingReleaseIds({
        scope,
        toggledRelease: toggledInput,
        allGameReleases: relInputs,
      });
      for (const sid of satisfiedIds) {
        if (!toggledSet.has(sid)) {
          clearedSet.add(sid);
        }
      }
    }

    const clearedIds = Array.from(clearedSet);
    if (clearedIds.length > 0) {
      const stmts = clearedIds.map((rid) =>
        env.DB.prepare(
          `UPDATE user_game_releases
           SET ownership_status = 0
           WHERE user_id = ? AND release_id = ? AND ownership_status = 2`,
        ).bind(userId, rid),
      );
      for (let i = 0; i < stmts.length; i += 100) {
        await env.DB.batch(stmts.slice(i, i + 100));
      }
    }
    return clearedIds;
  } catch {
    return [];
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
    const ignoredPlatformsByUser = await loadIgnoredPlatformsByUser(
      env,
      subscribedUserIds,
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
      const userIgnoredPlatforms = ignoredPlatformsByUser.get(subUserId);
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

        if (
          effectiveOwnership !== 3 &&
          effectiveOwnership !== 4 &&
          userIgnoredPlatforms?.has(game.platform_id)
        ) {
          continue;
        }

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
        const dealIds = Array.from(new Set(matchedGames.map((m) => m.slug)));
        const batchUrl = `/collection/games?reset=1&ownership=all&ids=${dealIds.map(encodeURIComponent).join(',')}`;
        chunks.forEach((body, idx) => {
          const suffix =
            chunks.length > 1 ? ` (${idx + 1}/${chunks.length})` : '';
          payloadsToSend.push({
            title: `Deal Alerts: ${matchedGames.length} Games On Sale${suffix}`,
            body,
            icon: '/icons/icon-192.png',
            badge: '/icons/badge-96.png',
            data: {
              url: batchUrl,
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

export async function dispatchPhysicalAnnouncementNotifications(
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
    const ignoredPlatformsByUser = await loadIgnoredPlatformsByUser(
      env,
      subscribedUserIds,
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
      const userIgnoredPlatforms = ignoredPlatformsByUser.get(subUserId);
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
            if (
              game.platform_id &&
              userIgnoredPlatforms?.has(game.platform_id)
            ) {
              return false;
            }
            return scopeUncataloged;
          }

          const userState =
            game.stable_id !== undefined
              ? userOwnershipByGame.get(`${subUserId}:${game.stable_id}`)
              : undefined;
          const subOwnershipStatus = userState?.ownership_status ?? 0;
          if (
            subOwnershipStatus !== 3 &&
            subOwnershipStatus !== 4 &&
            game.platform_id &&
            userIgnoredPlatforms?.has(game.platform_id)
          ) {
            return false;
          }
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
        const batchStableIds = Array.from(
          new Set(
            matchedForSub
              .map((m) => m.game.stable_id)
              .filter((id): id is number => id != null && id > 0)
              .map(String),
          ),
        );
        const batchUrl =
          batchStableIds.length > 0
            ? `/collection/games?reset=1&ownership=all&ids=${batchStableIds.join(',')}`
            : '/collection/games?reset=1&ownership=all';
        chunks.forEach((body, idx) => {
          const suffix =
            chunks.length > 1 ? ` (${idx + 1}/${chunks.length})` : '';
          payloadsToSend.push({
            title: `📦 ${matchedForSub.length} Physical Editions Announced${suffix}`,
            body,
            icon: '/icons/icon-192.png',
            badge: '/icons/badge-96.png',
            data: {
              url: batchUrl,
            },
          });
        });
      } else {
        const top = matchedForSub[0];
        const titleEdition = top.preOrder.edition
          ? ` (${top.preOrder.edition})`
          : '';
        const url =
          top.isUncataloged || !top.game.stable_id
            ? `/collection/games?reset=1&ownership=all&search=${encodeURIComponent(top.preOrder.cleanTitle)}`
            : `/game/${top.game.stable_id}`;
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
    const ignoredPlatformsByUser = await loadIgnoredPlatformsByUser(
      env,
      subscribedUserIds,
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
      const seenGames = new Set<string>();
      for (const rel of allLaunchingToday) {
        candidateDedupKeys.push(
          `launch_notified:${userId}:${rel.release_id}:${rel.release_date}`,
        );
        const gameKey = `launch_notified:${userId}:game:${rel.stable_id}:${rel.release_date}`;
        if (!seenGames.has(gameKey)) {
          seenGames.add(gameKey);
          candidateDedupKeys.push(gameKey);
        }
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

    const normalizeLaunchScope = (raw: unknown): LaunchDayScope => {
      if (raw === 'priority_and_ordered' || raw === 'tracked_only') {
        return raw;
      }
      return 'tracked_and_series';
    };

    for (const sub of subscriptions) {
      const subUserId = Number(sub.user_id || 1);
      const subHomeRegion = sub.home_region || 'USA';
      let prefs: Partial<DealNotificationPreferences> = {};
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
      const launchScope = normalizeLaunchScope(prefs.launch_day_scope);
      const userSeriesRules = seriesRulesByUser.get(subUserId);
      const userOwnedGames = ownedGamesByUser.get(subUserId);
      const userIgnoredPlatforms = ignoredPlatformsByUser.get(subUserId);

      // Deduplicate per (user, game stable_id) so multi-disc / multi-variant launches never spam duplicate banners
      interface LaunchCandidate {
        stableId: number;
        releaseId: string;
        releaseDate: string;
        title: string;
        platformName: string;
        releaseRegion: string | null;
        reason: string;
        priorityRank: number;
        matchesHomeRegion: boolean;
      }
      const bestByGame = new Map<number, LaunchCandidate>();
      const notifiedGamesToday = new Set<number>();
      const releaseIdsByGame = new Map<number, string[]>();

      for (const rel of allLaunchingToday) {
        const gameList = releaseIdsByGame.get(rel.stable_id) ?? [];
        gameList.push(rel.release_id);
        releaseIdsByGame.set(rel.stable_id, gameList);

        const relDedupKey = `launch_notified:${subUserId}:${rel.release_id}:${rel.release_date}`;
        const gameDedupKey = `launch_notified:${subUserId}:game:${rel.stable_id}:${rel.release_date}`;
        if (
          alreadyNotifiedSet.has(relDedupKey) ||
          alreadyNotifiedSet.has(gameDedupKey)
        ) {
          notifiedGamesToday.add(rel.stable_id);
          continue;
        }
      }

      for (const rel of allLaunchingToday) {
        if (notifiedGamesToday.has(rel.stable_id)) {
          continue;
        }
        if (userPlatforms && !userPlatforms.has(rel.platform_id)) {
          continue;
        }

        const relStatus =
          statusByUserRelease.get(`${subUserId}:${rel.release_id}`) ?? 0;
        const isPlatformIgnored = Boolean(
          userIgnoredPlatforms?.has(Number(rel.platform_id)),
        );
        let reason: string | null = null;
        let priorityRank = 0;

        if (relStatus === 3) {
          reason = 'Ordered';
          priorityRank = 4;
        } else if (relStatus === 4) {
          reason = 'Priority Seeking';
          priorityRank = 3;
        } else if (
          !isPlatformIgnored &&
          relStatus === 2 &&
          launchScope !== 'priority_and_ordered' &&
          !userOwnedGames?.has(rel.stable_id)
        ) {
          reason = 'Seeking';
          priorityRank = 2;
        } else if (
          !isPlatformIgnored &&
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
            priorityRank = 1;
          }
        }

        if (!reason) {
          continue;
        }

        const matchesHome = regionsOverlap(rel.release_region, subHomeRegion);
        const existing = bestByGame.get(rel.stable_id);
        if (
          !existing ||
          priorityRank > existing.priorityRank ||
          (priorityRank === existing.priorityRank &&
            matchesHome &&
            !existing.matchesHomeRegion)
        ) {
          bestByGame.set(rel.stable_id, {
            stableId: rel.stable_id,
            releaseId: rel.release_id,
            releaseDate: rel.release_date,
            title: rel.title,
            platformName: rel.platform_name,
            releaseRegion: rel.release_region,
            reason,
            priorityRank,
            matchesHomeRegion: matchesHome,
          });
        }
      }

      const matchedGames = Array.from(bestByGame.values()).sort((a, b) =>
        a.title.localeCompare(b.title),
      );
      if (matchedGames.length === 0) {
        continue;
      }

      const payloadsToSend: WebPushNotificationPayload[] = [];
      if (matchedGames.length === 1) {
        const item = matchedGames[0];
        const regionTag = item.releaseRegion ? ` • ${item.releaseRegion}` : '';
        payloadsToSend.push({
          title: `${item.title} launches today!`,
          body: `${item.title} (${item.platformName}${regionTag}) releases today — ${item.reason}!`,
          icon: '/icons/icon-192.png',
          badge: '/icons/badge-96.png',
          data: {
            url: `/game/${item.stableId}?release=${encodeURIComponent(item.releaseId)}`,
          },
        });
      } else {
        const lines = matchedGames.map((item) => {
          const regionTag = item.releaseRegion
            ? ` • ${item.releaseRegion}`
            : '';
          return `• ${item.title} (${item.platformName}${regionTag}) — ${item.reason}`;
        });
        const chunks = buildMultiLineNotificationBodies(lines);
        const launchIds = matchedGames.map((item) => String(item.stableId));
        const batchUrl = `/collection/games?reset=1&ownership=all&ids=${launchIds.join(',')}`;
        const multiTitle =
          matchedGames.length === 2
            ? `${matchedGames[0].title} & 1 more launch today!`
            : `🎉 ${matchedGames.length} Games Launch Today`;
        chunks.forEach((body, idx) => {
          const suffix =
            chunks.length > 1 ? ` (${idx + 1}/${chunks.length})` : '';
          payloadsToSend.push({
            title: `${multiTitle}${suffix}`,
            body,
            icon: '/icons/icon-192.png',
            badge: '/icons/badge-96.png',
            data: {
              url: batchUrl,
            },
          });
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
      if (sendRes.dispatchedCount > 0) {
        for (const item of matchedGames) {
          succeededDedupKeys.add(
            `launch_notified:${subUserId}:game:${item.stableId}:${item.releaseDate}`,
          );
          for (const rid of releaseIdsByGame.get(item.stableId) || [
            item.releaseId,
          ]) {
            succeededDedupKeys.add(
              `launch_notified:${subUserId}:${rid}:${item.releaseDate}`,
            );
          }
        }
      }
      if (sendRes.purged) {
        purgedCount++;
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
    const hybridNames = Array.from(
      new Set(
        Object.values(AMIIBO_HYBRID_SKYLANDER_NAMES)
          .flat()
          .map((n) => n.toLowerCase()),
      ),
    );
    const consolePlatformIds = Array.from(
      new Set(Object.values(AMIIBO_CONSOLE_PLATFORMS).flat()),
    );
    const hybridPlaceholders = hybridNames.map(() => '?').join(', ');
    const consolePlaceholders = consolePlatformIds.map(() => '?').join(', ');
    const [compatAmiiboRes, hybridToysRes, nintendoGamesRes] =
      await Promise.all([
        env.DB.prepare(
          `SELECT stable_id, id, name, line, series, type, amiibo_id, metadata_json
           FROM toys WHERE line = 'amiibo'`,
        ).all<ToyCompatibilityToyInput>(),
        env.DB.prepare(
          `SELECT stable_id, id, name, line, series, type, amiibo_id, metadata_json
           FROM toys
           WHERE LOWER(name) IN (${hybridPlaceholders})`,
        )
          .bind(...hybridNames)
          .all<ToyCompatibilityToyInput>(),
        env.DB.prepare(
          `SELECT stable_id, title, platform_id
           FROM games
           WHERE platform_id IN (${consolePlaceholders})`,
        )
          .bind(...consolePlatformIds)
          .all<ToyCompatibilityGameInput>(),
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
