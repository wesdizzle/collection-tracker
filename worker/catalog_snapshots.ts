/**
 * R2 catalog/backup snapshots, manifest resolution, fallback queries, and coverage calculation.
 */

import {
  getRomGroupingKey,
  getRelatedGameIdsForCompanion,
  getRelatedGameTitlesForCompanion,
  CompanionDiscCandidateRow,
  enrichGameDetailWithCompanionsAndVouchers,
  parseGameMetadataOnce,
  resolveLocalizedReleaseTitle,
  postProcessGameListRows,
  postProcessToyListRows,
  buildGamesListQuery,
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
  buildToysListQuery,
  DEFAULT_USER_HOME_REGION,
} from '../shared/queries';
import { normalizeLegacyPlatformId } from '../shared/igdb_platforms';
import {
  extractDiscOrdinal,
  isPackInCompanionDiscLabel,
} from '../shared/source_format';
import { normalizeAutoSeekReleaseScope } from '../shared/tracking_rules';
import { SessionUser } from './auth';
import {
  performScheduledBackup as kitPerformScheduledBackup,
  loadR2LatestSnapshot,
  resetR2SnapshotCache,
  isD1QuotaOrReadError,
  R2BackupSnapshot,
} from '@wesdizzle/app-kit/worker';
import {
  BACKUP_CANONICAL_CHUNK_SIZE,
  BACKUP_CANONICAL_CHUNKS_STATE_KEY,
  BACKUP_CATALOG_CHUNKS_STATE_KEY,
  BACKUP_GAMES_CHUNK_SIZE,
  BACKUP_RELEASES_CHUNK_SIZE,
  BACKUP_TABLES,
  CATALOG_CHUNKS_DIRTY_KEY,
  CATALOG_MANIFEST_STATE_KEY,
  type CatalogManifest,
  type DbGame,
  type DbUserRow,
  type Env,
  getCanonicalTailerConfig,
  getEdgeCache,
  MAX_FALLBACK_SNAPSHOT_BYTES,
  MAX_GAMES_LITE_SNAPSHOT_BYTES,
  normalizeAutoSeekRegionScope,
  R2_BACKUP_CANONICAL_MANIFEST_KEY,
  R2_BACKUP_CATALOG_MANIFEST_KEY,
  R2_BACKUP_CHUNK_PREFIX,
  R2_GAMES_ACTIVE_LITE_KEY,
  R2_META_LITE_KEY,
  R2_TOY_COMPAT_LITE_KEY,
  R2_TOYS_LITE_KEY,
  type SnapshotTables,
  workerCacheState,
  type WorkerPlanTier,
} from './runtime_env';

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

export async function queryChunkedByColumn(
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
  if (
    workerCacheState.cachedCatalogManifest &&
    workerCacheState.cachedCatalogManifest.expiresAt > Date.now()
  ) {
    return workerCacheState.cachedCatalogManifest.manifest;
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
          workerCacheState.cachedCatalogManifest = {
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

    workerCacheState.cachedCatalogManifest = {
      manifest,
      expiresAt: Date.now() + 60_000,
    };
    return manifest;
  } catch {
    return null;
  }
}

export async function invalidateCatalogManifest(env: Env): Promise<void> {
  workerCacheState.cachedCatalogManifest = null;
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

export async function invalidateToysCatalogChunk(_env: Env): Promise<void> {
  workerCacheState.cachedCatalogToys = null;
}

async function loadBaseToysCatalogChunk(env: Env): Promise<{
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  maxStableId: number;
  timestamp: string;
} | null> {
  if (
    workerCacheState.cachedCatalogToys &&
    workerCacheState.cachedCatalogToys.expiresAt > Date.now()
  ) {
    return workerCacheState.cachedCatalogToys;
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
    workerCacheState.cachedCatalogToys = cached;
    return cached;
  } catch {
    return null;
  }
}

export async function executeToysListWithR2Catalog(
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

export function snapshotRowToDbUserRow(
  row: Record<string, unknown>,
): DbUserRow {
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

export function resolvePublicUserFromSnapshot(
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

export async function resolveUserProfileWithFallback(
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

export function buildPlatformsFromSnapshot(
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

export function buildGamesListFromSnapshot(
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

export function applyGameDetailReleasePartitionAndTitles(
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
    const packInReleases = typedResults.filter(
      (r) =>
        !primaryReleases.some((pr) => pr.id === r.id) &&
        (r.region === game.region || (!r.region && game.region === 'USA')) &&
        (isPackInCompanionDiscLabel(String(r.variants || '')) ||
          isPackInCompanionDiscLabel(String(r.rom_name || ''))),
    );
    if (packInReleases.length > 0) {
      primaryReleases = [...primaryReleases, ...packInReleases];
    }
    game.releases = primaryReleases;
    game.other_releases = typedResults.filter(
      (r) => !primaryReleases.some((pr) => pr.id === r.id),
    );
  }

  if (game.releases.length > 1) {
    game.releases.sort(
      (a, b) =>
        extractDiscOrdinal(a) - extractDiscOrdinal(b) ||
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

export function buildGameDetailFromSnapshot(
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
      string | null | undefined) ??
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

export function buildToysListFromSnapshot(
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

export function buildToyDetailFromSnapshot(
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

export function buildCompatibleToysFromSnapshots(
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

export function buildCompatibleGamesFromSnapshots(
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

export function buildJournalEntriesFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  userId: number,
): Array<Record<string, unknown>> {
  const entries = snapshot.tables?.['journal_entries'] || [];
  return entries
    .filter((e) => Number(e['user_id']) === userId)
    .sort((a, b) => {
      const aDate = String(a['purchase_date'] || '');
      const bDate = String(b['purchase_date'] || '');
      if (bDate !== aDate) return bDate.localeCompare(aDate);
      return Number(b['id'] || 0) - Number(a['id'] || 0);
    });
}

export function findJournalEntriesFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  userId: number,
  releaseId: string | null,
  toyId: string | null,
): Array<Record<string, unknown>> {
  const entries = snapshot.tables?.['journal_entries'] || [];
  return entries
    .filter((e) => {
      if (Number(e['user_id']) !== userId) return false;
      if (releaseId) return String(e['release_id'] || '') === releaseId;
      if (toyId) return String(e['toy_id'] || '') === toyId;
      return false;
    })
    .sort((a, b) => {
      const aDate = String(a['purchase_date'] || '');
      const bDate = String(b['purchase_date'] || '');
      if (bDate !== aDate) return bDate.localeCompare(aDate);
      return Number(b['id'] || 0) - Number(a['id'] || 0);
    });
}

export function findJournalEntryFromSnapshot(
  snapshot: R2BackupSnapshot<SnapshotTables>,
  userId: number,
  releaseId: string | null,
  toyId: string | null,
): Record<string, unknown> | null {
  return (
    findJournalEntriesFromSnapshot(snapshot, userId, releaseId, toyId)[0] ||
    null
  );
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
  workerCacheState.cachedCatalogManifest = null;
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

export async function executeGamesListQuery(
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

export async function buildCollectionOverlayPayload(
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
      workerCacheState.cachedCatalogDeltaGames &&
      workerCacheState.cachedCatalogDeltaGames.key === deltaCacheKeyStr &&
      workerCacheState.cachedCatalogDeltaGames.expiresAt > Date.now()
    ) {
      baseDelta = workerCacheState.cachedCatalogDeltaGames.rows;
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
          workerCacheState.cachedCatalogDeltaGames = {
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
      workerCacheState.cachedCatalogDeltaGames = {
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
