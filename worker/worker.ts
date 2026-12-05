/**
 * Production Cloudflare Worker entrypoint (`fetch` and `scheduled`) and public API re-exports.
 */

import { getIgdbCompanionPlatformIds } from '../shared/igdb_platforms';
import { cleanCanonicalDisplayTitle } from '../shared/title_matching';
import { isSecureOrigin } from './auth';
import { purgeSingleExpiredPriceShard } from './market_pricing';
import { PRICE_CACHE_SHARD_COUNT } from '../shared/market_pricing';
import {
  BACKUP_CANONICAL_CHUNKS_STATE_KEY,
  BACKUP_CATALOG_CHUNKS_STATE_KEY,
  type Env,
  logCronExecution,
  MAINTENANCE_PAUSE_CRONS_KEY,
  R2_BACKUP_CANONICAL_MANIFEST_KEY,
  R2_BACKUP_CATALOG_MANIFEST_KEY,
  R2_GAMES_ACTIVE_LITE_KEY,
  resolveWorkerPlanTier,
  withSecurityHeaders,
} from './runtime_env';
import {
  performCanonicalReleasesBackup,
  performChunkedCatalogBackup,
  performScheduledBackup,
  recomputeCatalogCoverageStats,
  writeLiteBackupSnapshots,
} from './catalog_snapshots';
import {
  syncWorkerAmiiboCatalog,
  syncWorkerLaunchDayNotifications,
} from './tracking_and_notifications';
import {
  syncWorkerDats,
  syncWorkerNsCollectors,
  syncWorkerPs5Db,
  syncWorkerPsVitaDb,
  syncWorkerSerialStation,
  syncWorkerSwitchRevisions,
} from './sync_canonical_feeds';
import {
  syncWorkerBoutiquePreOrders,
  syncWorkerRetailBackCatalog,
  syncWorkerRetailDeals,
  syncWorkerRetailPreOrders,
} from './sync_storefronts';
import {
  syncWorkerBroadCatalogPopulation,
  syncWorkerIgdbSeriesAndCanonical,
  syncWorkerUnmatchedIgdbRetry,
  syncWorkerWatchedSeriesDiscovery,
} from './sync_igdb_catalog';
import { handleFetch } from './http_routes';

export {
  type Env,
  DEFAULT_ADMIN_SESSION_DAYS,
  getEdgeCache,
  type EdgeCacheInvalidationOptions,
  invalidateEdgeApiCache,
  resetWorkerRateLimits,
  invalidateSeriesScanCache,
  getCachedPlatformMetadata,
  R2_META_LITE_KEY,
  R2_TOYS_LITE_KEY,
  R2_TOY_COMPAT_LITE_KEY,
  R2_GAMES_ACTIVE_LITE_KEY,
  R2_BACKUP_CHUNK_PREFIX,
  R2_BACKUP_CATALOG_MANIFEST_KEY,
  R2_BACKUP_CANONICAL_MANIFEST_KEY,
  BACKUP_CATALOG_CHUNKS_STATE_KEY,
  BACKUP_CANONICAL_CHUNKS_STATE_KEY,
  BACKUP_GAMES_CHUNK_SIZE,
  BACKUP_RELEASES_CHUNK_SIZE,
  BACKUP_CANONICAL_CHUNK_SIZE,
  CATALOG_MANIFEST_STATE_KEY,
  CATALOG_CHUNKS_DIRTY_KEY,
  MAINTENANCE_PAUSE_CRONS_KEY,
  WORKER_PLAN_TIER_KEY,
  type WorkerPlanTier,
  WORKER_DAT_SYNC_META_PREFIX,
  WORKER_DAT_RETRO_CURSOR_KEY,
  WORKER_DAT_SYNC_STATS_KEY,
  resolveWorkerPlanTier,
  X_CATALOG_PARTIAL_HEADER,
  X_CATALOG_VERSION_HEADER,
  X_CATALOG_TOTAL_ROWS_HEADER,
  X_CATALOG_CHUNK_SIZE_HEADER,
  X_CATALOG_CHUNK_COUNT_HEADER,
  X_CATALOG_SOURCE_HEADER,
  MAX_FALLBACK_SNAPSHOT_BYTES,
  MAX_GAMES_LITE_SNAPSHOT_BYTES,
  type CatalogManifest,
  getSessionSecret,
  withSecurityHeaders,
  getOidcIssuer,
  getOidcClientId,
  getAccountHubUrl,
  isAuthorizedAdmin,
  isMarketPricingAuthorized,
  logCronExecution,
  DAILY_CATALOG_WRITE_BUDGET,
  PAID_TIER_CATALOG_WRITE_BUDGET,
  PAID_TIER_TAILER_SLICE_LIMIT,
  PAID_TIER_TAILER_TICK_WRITE_BUDGET,
  FREE_TIER_TAILER_SLICE_LIMIT,
  FREE_TIER_TAILER_TICK_WRITE_BUDGET,
  getCanonicalTailerConfig,
} from './runtime_env';

export {
  type IgdbReleaseDateEntry,
  type IgdbRelatedEditionRef,
  extractIgdbPlatformIds,
  resolveIgdbPlatformReleaseDate,
  shouldSuppressCrossGenBasePlatform,
  getEdgeTwitchToken,
  queryIGDBEdge,
  type IgdbVersionParentInfo,
  type IgdbGameMeta,
  type IgdbSearchCandidate,
  type VersionParentMediaContext,
  classifyIgdbVersionParentEdition,
  mergeMetadataJsonFields,
  mergeMetadataJsonWithVersionParent,
  buildIgdbSearchTokens,
  selectStrictIgdbMatch,
  fetchIgdbMetadataForTitles,
} from './igdb_client';

export {
  loadMetaSnapshotForFallback,
  loadToysSnapshotForFallback,
  loadToyCompatSnapshotForFallback,
  loadGamesSnapshotForFallback,
  loadOverlaySnapshotForFallback,
  writeLiteBackupSnapshots,
  resolveCatalogManifest,
  performScheduledBackup,
  markDbDirty,
  markCanonicalReleasesDirty,
  markCatalogChunksDirty,
  type BackupCatalogManifest,
  type BackupCanonicalManifest,
  getBackupChunkR2Key,
  performChunkedCatalogBackup,
  performCanonicalReleasesBackup,
  type CatalogCoverageBucket,
  type CatalogCoverageStats,
  recomputeCatalogCoverageStats,
  getBroadCatalogSeedStatus,
} from './catalog_snapshots';

export {
  OidcStorageUnavailableError,
  syncOrResolveOidcUser,
  resolveSessionUser,
} from './oidc_users';

export {
  resolveTier4PositiveIdentity,
  type WorkerCanonicalMergeRow,
  applyWorkerCanonicalHierarchyMerge,
  mergeDuplicateGameIntoTarget,
  resolveComboCartConstituentsFromDbOrIgdb,
} from './catalog_mutations';

export {
  resolveAmiiboRegionsAndMetadata,
  isSeriesTrackable,
  applyReactiveSeriesAutoTracking,
  promoteNewlyTrackableOwnedGames,
  buildMultiLineNotificationBodies,
  type WatchedSeriesAlertItem,
  dispatchWatchedSeriesNotifications,
  evaluateTrackingRulesForNewGames,
  evaluateTrackingRulesForNewToys,
  dispatchDealPushNotifications,
  syncWorkerLaunchDayNotifications,
  syncWorkerAmiiboCatalog,
} from './tracking_and_notifications';

export {
  syncWorkerSwitchRevisions,
  syncWorkerNsCollectors,
  syncWorkerDats,
  syncWorkerPs5Db,
  syncWorkerPsVitaDb,
  syncWorkerSerialStation,
} from './sync_canonical_feeds';

export {
  syncWorkerRetailDeals,
  syncWorkerRetailPreOrders,
  syncWorkerRetailBackCatalog,
  syncWorkerBoutiquePreOrders,
} from './sync_storefronts';

export {
  type IgdbSeriesSyncOptions,
  DAILY_IGDB_RETRY_WRITE_BUDGET,
  DAILY_IGDB_RETRY_PAID_WRITE_BUDGET,
  reconcileIgdbGroupCanonicalSeries,
  syncWorkerUnmatchedIgdbRetry,
  syncWorkerIgdbSeriesAndCanonical,
  syncWorkerWatchedSeriesDiscovery,
  syncWorkerBroadCatalogPopulation,
} from './sync_igdb_catalog';

export { cleanCanonicalDisplayTitle };

export { getIgdbCompanionPlatformIds };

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
