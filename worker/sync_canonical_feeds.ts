/**
 * Scheduled syncs for No-Intro/Redump DATs, NSCollectors, PS5DB, PSVitaDB, SerialStation, and Switch revisions.
 */

import { isPlatformMatch } from '../shared/source_format';
import {
  CanonicalLinkingExclusivityGuard,
  cleanTitleWithoutParentheticals,
  deduplicateDatReleases,
  isCoarseExistenceSource,
  isStorefrontExistenceSource,
  isCoarseReleaseSubsumedByExisting,
  isExistingReleaseCoveringCandidate,
  regionsOverlap,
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
  buildCanonicalLinkerMatchKeys,
  extractPhysicalEditionForVariant,
  formatSwitch2EditionTitle,
  normalizeInvertedArticle,
  normalizeSwitch2EditionTitle,
  normalizeTitleForMatching,
  parseSwitch2EditionTitle,
  resolveCanonicalDisplayTitle,
  stripEditionSuffix,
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
import { resolveIgdbGroupCanonicalSeries } from '../shared/canonical_series';
import { reconcileIgdbGroupCanonicalSeries } from './sync_igdb_catalog';
import {
  NSCOLLECTORS_TABS,
  getNsCollectorsCsvUrl,
  parseNsCollectorsCsv,
} from '../shared/nscollectors';
import {
  type Env,
  invalidateEdgeApiCache,
  invalidateSeriesScanCache,
  resolveWorkerPlanTier,
  WORKER_DAT_RETRO_CURSOR_KEY,
  WORKER_DAT_SYNC_META_PREFIX,
  WORKER_DAT_SYNC_STATS_KEY,
} from './runtime_env';
import { fetchIgdbMetadataForTitles, type IgdbGameMeta } from './igdb_client';
import {
  invalidateCatalogManifest,
  markCanonicalReleasesDirty,
  markCatalogChunksDirty,
  markDbDirty,
} from './catalog_snapshots';
import {
  applyWorkerCanonicalHierarchyMerge,
  insertCatalogGameWithReleases,
  loadPlatformLookupMaps,
  loadWorkerCanonicalMergeRows,
  nextSequentialReleaseId,
  type WorkerCanonicalMergeRow,
} from './catalog_mutations';
import {
  evaluateTrackingRulesForNewGames,
  isSeriesTrackable,
} from './tracking_and_notifications';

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
    'v6||' + tabContents.map((t) => `${t.tab.gid}:${t.csv}`).join('||');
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

      // Promote bare Switch 2 titles or non-Option-A monikers when verified Nintendo Switch 2 Edition releases attach.
      if (g.platform_id === 27) {
        const sw2FromRel = crs
          .map((cr) => parseSwitch2EditionTitle(cr.raw_title))
          .find((p): p is NonNullable<typeof p> => Boolean(p));
        const existingSw2 = parseSwitch2EditionTitle(g.title);
        const promotedTitle = existingSw2
          ? formatSwitch2EditionTitle(
              existingSw2.baseTitle,
              existingSw2.expansion ?? sw2FromRel?.expansion ?? null,
            )
          : sw2FromRel &&
              normalizeTitleForMatching(sw2FromRel.baseTitle) ===
                normalizeTitleForMatching(g.title)
            ? formatSwitch2EditionTitle(g.title, sw2FromRel.expansion)
            : null;
        if (promotedTitle && promotedTitle !== g.title) {
          g.title = promotedTitle;
          gameStatements.push(
            env.DB.prepare(
              `UPDATE games SET title = ? WHERE stable_id = ? AND title IS NOT ?`,
            ).bind(promotedTitle, g.stable_id, promotedTitle),
          );
        }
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
    'v3||' + nonEmptyTabs.map((t) => `${t.tab.id}:${t.csv}`).join('||');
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
    const unlinkRelStmts: D1PreparedStatement[] = [];
    const deleteRelStmts: D1PreparedStatement[] = [];
    const deleteCanonStmts: D1PreparedStatement[] = [];

    let userIds: number[] = [];
    try {
      const usersRes = await env.DB.prepare('SELECT id FROM users').all<{
        id: number;
      }>();
      userIds = (usersRes.results || []).map((u) => u.id);
    } catch {
      userIds = [];
    }

    const hasReleaseJournalEntry = async (
      releaseId: string,
    ): Promise<boolean> => {
      if (userIds.length === 0 || !releaseId) return false;
      try {
        const jRow = await env.DB.prepare(
          `SELECT 1 AS ok FROM journal_entries
           WHERE release_id = ?
           LIMIT 1`,
        )
          .bind(releaseId)
          .first<{ ok: number }>();
        return Boolean(jRow);
      } catch {
        // Minimal test schemas may omit journal_entries
      }
      return false;
    };

    for (const canonId of cancelledCanonicalIds) {
      const relRows = await env.DB.prepare(
        `SELECT r.id, r.game_id
         FROM game_releases r
         WHERE r.canonical_release_id = ?`,
      )
        .bind(canonId)
        .all<{ id: string; game_id: number }>();

      for (const rel of relRows.results || []) {
        let hasUserHeld: boolean;
        try {
          const heldRow = await env.DB.prepare(
            `SELECT 1 AS ok FROM user_game_releases
             WHERE release_id = ?
               AND (ownership_status IN (1, 3) OR has_media = 1 OR has_case = 1 OR has_manual = 1)
             LIMIT 1`,
          )
            .bind(rel.id)
            .first<{ ok: number }>();
          hasUserHeld = Boolean(heldRow);
        } catch {
          hasUserHeld = false;
        }

        const relJournal = await hasReleaseJournalEntry(rel.id);

        if (hasUserHeld || relJournal) {
          unlinkRelStmts.push(
            env.DB.prepare(
              `UPDATE game_releases
               SET canonical_release_id = NULL, verified_source = NULL
               WHERE id = ?`,
            ).bind(rel.id),
          );
        } else {
          affectedGameIds.add(rel.game_id);
          cancelledReleasesRemoved++;
          deleteRelStmts.push(
            env.DB.prepare(`DELETE FROM game_releases WHERE id = ?`).bind(
              rel.id,
            ),
          );
        }
      }

      deleteCanonStmts.push(
        env.DB.prepare(`DELETE FROM canonical_releases WHERE id = ?`).bind(
          canonId,
        ),
      );
    }

    for (let i = 0; i < unlinkRelStmts.length; i += 100) {
      await env.DB.batch(unlinkRelStmts.slice(i, i + 100));
    }
    for (let i = 0; i < deleteRelStmts.length; i += 100) {
      await env.DB.batch(deleteRelStmts.slice(i, i + 100));
    }

    const deleteCompatStmts: D1PreparedStatement[] = [];
    const deleteGameStmts: D1PreparedStatement[] = [];
    for (const gid of affectedGameIds) {
      const remaining = await env.DB.prepare(
        `SELECT 1 AS ok FROM game_releases WHERE game_id = ? LIMIT 1`,
      )
        .bind(gid)
        .first<{ ok: number }>();
      if (remaining) continue;

      let hasUserGame: boolean;
      try {
        const ugRow = await env.DB.prepare(
          `SELECT 1 AS ok FROM user_games
           WHERE game_id = ? AND (play_status > 0 OR queued = 1)
           LIMIT 1`,
        )
          .bind(gid)
          .first<{ ok: number }>();
        hasUserGame = Boolean(ugRow);
      } catch {
        hasUserGame = false;
      }
      if (hasUserGame) continue;

      deleteCompatStmts.push(
        env.DB.prepare(
          `DELETE FROM toy_game_compatibility WHERE game_stable_id = ?`,
        ).bind(gid),
      );
      deleteGameStmts.push(
        env.DB.prepare(`DELETE FROM games WHERE stable_id = ?`).bind(gid),
      );
    }

    if (deleteCompatStmts.length > 0) {
      try {
        for (let i = 0; i < deleteCompatStmts.length; i += 100) {
          await env.DB.batch(deleteCompatStmts.slice(i, i + 100));
        }
      } catch {
        // Minimal test schemas may omit toy_game_compatibility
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
            r.serial_code, cr.raw_title AS cr_raw_title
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
    serial_code: string | null;
    cr_raw_title: string | null;
  }>();

  // Extract Switch 2 category-prefixed 5-character serial key (`LN-ALZLB`, `LB-AAAAH`, `LP-ABCVA`)
  // so Switch 2 Editions (`LN-`), native Switch 2 cards (`LB-`), and Game-Key Cards (`LP-`)
  // never collide on shared 4-char codes like `AAAA` or separate DLC reprints like `ALZLD`.
  const extractSw2SerialKey5 = (
    serialCode: string | null | undefined,
  ): string | null => {
    if (!serialCode) return null;
    // Safe regex boundary: extracts Switch 2 category-prefixed 5-char cart product key (`LN-XXXXX`/`LB-XXXXX`/`LP-XXXXX`).
    const m = serialCode
      .trim()
      .toUpperCase()
      .match(/^(L[NBP])-(?:H-)?([A-Z0-9]{5})\b/);
    return m ? `${m[1]}-${m[2]}` : null;
  };

  const existingGameBySw2Serial5 = new Map<string, number>();
  const existingRelsByGame = new Map<
    number,
    Array<{
      id: string;
      game_id: number;
      region: string | null;
      variants: string | null;
      canonical_release_id: number | null;
      verified_source: string | null;
      serial_code: string | null;
    }>
  >();
  for (const rel of existingRelsRes.results || []) {
    const arr = existingRelsByGame.get(rel.game_id) || [];
    arr.push(rel);
    existingRelsByGame.set(rel.game_id, arr);
    const ownerGame = nsGameById.get(rel.game_id);
    if (ownerGame?.platform_id === 27 && rel.serial_code) {
      const sk = extractSw2SerialKey5(rel.serial_code);
      if (sk && !existingGameBySw2Serial5.has(sk)) {
        existingGameBySw2Serial5.set(sk, rel.game_id);
      }
    }
    if (rel.canonical_release_id != null) {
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
    if (existingStableId === undefined && entry.masterTitle) {
      const masterNorm = normalizeTitleForMatching(entry.masterTitle);
      const masterStrippedNorm = normalizeTitleForMatching(
        stripEditionSuffix(entry.masterTitle, {
          hasEntity: (cand) =>
            nsExclusivityGuard.hasEntity(cr.platform_id, cand),
        }),
      );
      const masterCandId =
        (masterNorm
          ? (exactGameByPlatformNorm.get(`${cr.platform_id}::${masterNorm}`) ??
            existingGameByPlatformNorm.get(`${cr.platform_id}::${masterNorm}`))
          : undefined) ??
        (masterStrippedNorm
          ? existingGameByPlatformNorm.get(
              `${cr.platform_id}::${masterStrippedNorm}`,
            )
          : undefined);
      if (masterCandId !== undefined) {
        const masterGame = nsGameById.get(masterCandId);
        if (
          masterGame &&
          nsExclusivityGuard.validateMatchSequelAndAlias(masterGame, {
            platform_id: cr.platform_id,
            raw_title: entry.masterTitle,
            variants: cr.variants,
          }).valid
        ) {
          existingStableId = masterCandId;
        }
      }
    }
    if (
      existingStableId === undefined &&
      cr.platform_id === 27 &&
      cr.serial_code
    ) {
      const serialKey5 = extractSw2SerialKey5(cr.serial_code);
      if (serialKey5) {
        const serialCandId = existingGameBySw2Serial5.get(serialKey5);
        if (serialCandId !== undefined) {
          existingStableId = serialCandId;
        }
      }
    }
    if (existingStableId !== undefined) {
      matchedGames++;
      if (cr.platform_id === 27 && cr.serial_code) {
        const serialKey5 = extractSw2SerialKey5(cr.serial_code);
        if (serialKey5 && !existingGameBySw2Serial5.has(serialKey5)) {
          existingGameBySw2Serial5.set(serialKey5, existingStableId);
        }
      }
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
            (r.canonical_release_id == null ||
              (isStorefrontExistenceSource(r.verified_source) &&
                !r.serial_code)) &&
            regionsOverlap(r.region, cr.region || 'USA'),
        );
        if (unlinked) {
          const wasCoarseUpgrade = unlinked.canonical_release_id != null;
          unlinked.canonical_release_id = canonId;
          unlinked.verified_source = cr.source;
          unlinked.serial_code = unlinked.serial_code ?? cr.serial_code ?? null;
          nsExclusivityGuard.markClaimed(targetGame, {
            id: canonId,
            platform_id: cr.platform_id,
            raw_title: cr.raw_title,
            variants: cr.variants,
          });
          if (wasCoarseUpgrade) {
            upgradedReleases++;
          } else {
            linkedReleases++;
          }
          linkOrUpgradeStmts.push(
            env.DB.prepare(
              `UPDATE game_releases
                 SET canonical_release_id = ?,
                     verified_source = ?,
                     serial_code = COALESCE(serial_code, ?),
                     canonical_title = COALESCE(?, canonical_title),
                     publisher = COALESCE(?, publisher),
                     notes = COALESCE(?, notes),
                     variants = COALESCE(?, variants),
                     release_date = COALESCE(?, release_date)
                 WHERE id = ?
                   AND (canonical_release_id IS NULL OR verified_source IN ('lgn', 'retail_catalog'))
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
        // Promote Switch 2 game titles lacking the Switch 2 Edition moniker or using non-Option-A formatting
        // when corroborated by an explicit moniker title or NS1-compatible LN- cart ID.
        if (cr.platform_id === 27 && targetGame) {
          const sw2Parsed = parseSwitch2EditionTitle(cr.raw_title);
          const isCorroboratedLn =
            entry.ns1Compatible === true &&
            // Safe regex boundary: checks Nintendo Switch 2 Edition hardware cart prefix `LN-`.
            /^LN-/i.test(cr.serial_code || '');
          const existingSw2 = parseSwitch2EditionTitle(targetGame.title);
          let nextSw2Title: string | null = null;
          if (existingSw2) {
            nextSw2Title = formatSwitch2EditionTitle(
              existingSw2.baseTitle,
              existingSw2.expansion ?? sw2Parsed?.expansion ?? null,
            );
          } else if (sw2Parsed || isCorroboratedLn) {
            nextSw2Title = formatSwitch2EditionTitle(
              targetGame.title,
              sw2Parsed?.expansion ?? null,
            );
          }
          if (nextSw2Title && nextSw2Title !== targetGame.title) {
            targetGame.title = nextSw2Title;
            linkOrUpgradeStmts.push(
              env.DB.prepare(
                `UPDATE games SET title = ? WHERE stable_id = ? AND title IS NOT ?`,
              ).bind(nextSw2Title, targetGame.stable_id, nextSw2Title),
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
      .map(([key, entry]) => {
        const lookupTitle = entry.masterTitle || entry.release.raw_title;
        return {
          key,
          title: lookupTitle,
          normalizedTitle: normalizeTitleForMatching(lookupTitle),
          igdbPlatformId:
            platformById.get(entry.release.platform_id)?.igdbId ?? null,
        };
      })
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
              serial_code: cr.serial_code ?? null,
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
      const rawResolvedTitle = resolveCanonicalDisplayTitle(
        extractedEd.baseTitle || cr.raw_title,
        igdbMeta?.name,
      );
      const canonicalTitle =
        cr.platform_id === 27 && parseSwitch2EditionTitle(rawResolvedTitle)
          ? normalizeSwitch2EditionTitle(rawResolvedTitle)
          : rawResolvedTitle;
      const canonicalSeries = resolveIgdbGroupCanonicalSeries([
        {
          stable_id: 0,
          igdb_id: igdbMeta?.igdb_id ?? null,
          title: canonicalTitle,
          collections: igdbMeta?.collections ?? undefined,
          franchises: igdbMeta?.franchises ?? undefined,
          collectionsList: igdbMeta?.collections_list,
          franchisesList: igdbMeta?.franchises_list,
          metadata_json: igdbMeta?.metadata_json ?? null,
        },
      ]);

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
      const ingestedIgdbIds = Array.from(pendingIngest.keys())
        .map((k) => igdbMetaMap.get(k)?.igdb_id)
        .filter((id): id is number => typeof id === 'number' && id > 0);
      if (ingestedIgdbIds.length > 0) {
        await reconcileIgdbGroupCanonicalSeries(env, ingestedIgdbIds);
      }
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
  if (addedCanonical > 0 || linkedReleases > 0 || linkedCanonicalMutated) {
    await markCatalogChunksDirty(env);
    await markDbDirty(env);
    await invalidateEdgeApiCache(undefined, { invalidateCatalog: true });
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
