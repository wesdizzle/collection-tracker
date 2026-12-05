/**
 * STAGE 2 OFFLINE CATALOG REMEDIATION & PK-DIFF SQL GENERATOR
 *
 * Clones `data/remote_baseline.db` into an isolated staging SQLite database
 * (`scripts/temp/stage2_staged.db`), applies the complete approved Stage 2 pipeline
 * locally without mutating `remote_baseline.db`:
 *   1. Option 2A curated physical seeds (`migrations/seed_undumped_physical_releases.sql`)
 *   2. Full multi-source canonical synchronization (`syncCanonicalSources` with `skipReconcile: true`)
 *   3. `C3` `normalized_title` recomputation & `A1`/`A2`/`A4` duplicate canonical consolidation
 *   4. `#57049-3` unlink & `C4d` existing-link re-validation across `game_releases`
 *   5. `OD1` The Messenger split (`#1667` / `#1668` + 3-step `journal_entries` swap `1758` <-> `1757`)
 *   6. Full DAT + `D9` reconciliation (`reconcileGameReleasesWithCanonical`) + non-DAT pass
 *      with `C1` release-date disambiguation, IGDB `alternative_names`, and `#62096-1 -> 1208102`
 *   7. `OD2` (22 phantom/duplicate IDs), approved `OD3` (incl. conditional `10088-1`/`10089-1`),
 *      all remaining untracked unverified releases, and orphan 0-release `games` cleanup
 *   8. `D3` shared `user_tracking_rules` evaluation (source-verified only) & `sync_state` dirty flags
 *   9. Primary-key diff SQL emission (`scripts/temp/stage2_remediation.sql`), FK+UNIQUE replay
 *      verification on an isolated copy of the baseline DB, and JSON audit reporting.
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  CanonicalLinkingExclusivityGuard,
  LinkingCanonicalDescriptor,
  LinkingGameDescriptor,
  cleanTitleWithoutParentheticals,
  getCanonicalSourcePriority,
  isCoarseReleaseSubsumedByExisting,
  isStorefrontExistenceSource,
  regionsOverlap,
  serialCodesOverlap,
} from '../shared/canonical_releases.js';
import { computeGameCanonicalSeriesWithSource } from '../shared/canonical_series.js';
import {
  LEGACY_PLATFORM_CONSOLIDATION,
  getHardwareRevisionSiblingPlatformId,
} from '../shared/igdb_platforms.js';
import { SUPERSEDED_RELEASE_PAIRS } from '../shared/special_labels.js';
import {
  buildCanonicalLinkerMatchKeys,
  findMatchingReleaseTitleWithAlternatives,
  normalizeTitleForMatching,
  stripEditionSuffix,
} from '../shared/title_matching.js';
import {
  TrackingRuleCandidateRelease,
  TrackingRuleDefinition,
  buildReleaseMediaSlotMap,
  selectTrackingRuleTargetsForGame,
} from '../shared/tracking_rules.js';
import { auditSqlCost, auditSqlDataInvariants } from './d1_cost_guard.js';
import { reconcileGameReleasesWithCanonical } from './lib/reconcile_releases.js';
import {
  RetailBackCatalogSnapshot,
  parseRetailBackCatalogReleaseDates,
} from './lib/sources/retail_backcatalog.js';
import { syncCanonicalSources } from './sync_canonical_sources.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

export const OD2_RELEASE_IDS = [
  '38-2',
  '39-2',
  '41-1',
  '42-2',
  '652-2',
  '1043-2',
  '1049-1',
  '1901-2',
  '1926-5',
  '1985-2',
  '2150-2',
  '2256-2',
  '2289-2',
  '2293-1',
  '2294-1',
  '2295-2',
  '2349-2',
  '2441-1',
  '3455-2',
  '3566-2',
  '3633-2',
  '3981-2',
] as const;

export const OD3_UNCONDITIONAL_RELEASE_IDS = [
  '57049-3',
  '3132-1',
  '2905-1',
] as const;

export const OD3_CONDITIONAL_RELEASE_IDS = ['10088-1', '10089-1'] as const;

export const STEP_GH_APPROVED_DELETE_RELEASE_IDS = [
  '64500-1',
  '59473-6',
  '59448-1',
  '59466-4',
  '59488-2',
  '59489-2',
  '59607-4',
] as const;

export interface Stage2GeneratorOptions {
  baselinePath?: string;
  stagedPath?: string;
  sqlPath?: string;
  reportPath?: string;
  sourcesDir?: string;
  datsDir?: string;
  option2aSqlPath?: string;
  maxCostGuardWrites?: number;
}

export interface C4dUnlinkedRecord {
  releaseId: string;
  gameId: number;
  platformId: number;
  gameTitle: string;
  canonicalReleaseId: number;
  canonicalRawTitle: string;
  ownershipStatus: number | null;
  reason: string;
}

export interface Stage2TrackedUnverifiedRow {
  userId: number;
  ownershipStatus: number;
  hasMedia: number;
  hasCase: number;
  hasManual: number;
  releaseId: string;
  gameId: number;
  platformId: number;
  gameTitle: string;
  region: string | null;
  variants: string | null;
  romName: string | null;
}

export interface Stage2Report {
  generatedAt: string;
  baselinePath: string;
  stagedPath: string;
  sqlPath: string;
  reportPath: string;
  c3RecomputedCount: number;
  consolidatedDuplicateCanonicalsCount: number;
  c4dUnlinkedCount: number;
  c4dUnlinked: C4dUnlinkedRecord[];
  od1Applied: {
    deletedRelease1668_2: boolean;
    updated1668_1: boolean;
    updated1667_1: boolean;
    swappedJournals: boolean;
  };
  linkedNonDatPostReconcile: number;
  consolidatedDuplicateReleasesCount: number;
  od2DeletedIds: string[];
  od3DeletedIds: string[];
  od3PreservedIds: string[];
  stepGhDeletedIds: string[];
  untrackedUnverifiedDeletedCount: number;
  untrackedUnverifiedWithRomDeletedCount: number;
  orphanGamesDeletedCount: number;
  d3InsertedUserReleasesCount: number;
  remainingTrackedUnverifiedCount: number;
  remainingTrackedUnverified: Stage2TrackedUnverifiedRow[];
  remainingUntrackedUnverifiedCount: number;
  vitaOwnedTotal: number;
  vitaOwnedVerified: number;
  replayVerified: boolean;
  costGuardDryRun: {
    passed: boolean;
    estimatedTotalWrites: number;
    statementCount: number;
    fullTableScans: number;
    invariantPassed: boolean;
    invariantErrors: string[];
  };
  warnings: string[];
}

interface CanonicalRow {
  id: number;
  platform_id: number;
  raw_title: string;
  normalized_title: string;
  region: string | null;
  variants: string | null;
  rom_name: string | null;
  rom_crc: string | null;
  serial_code: string | null;
  barcode: string | null;
  publisher: string | null;
  notes: string | null;
  source: string;
  created_at: string | null;
  also_released_as: string | null;
  packin_host_normalized_title: string | null;
  redump_disc_id: number | null;
}

interface GameRow extends Record<string, unknown> {
  stable_id: number;
  id: string | null;
  title: string;
  platform_id: number;
  igdb_id: number | null;
  collections: string | null;
  franchises: string | null;
  canonical_series: string | null;
  metadata_json: string | null;
  bundle_parent_id: number | null;
  version_parent_igdb_id: number | null;
  version_title: string | null;
}

function escapeSql(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : 'NULL';
  }
  if (typeof val === 'bigint') return val.toString();
  // Safe regex boundary: standard SQL single-quote escaping for generated seed SQL literals.
  return `'${String(val).replace(/'/g, "''")}'`;
}

function getColumnNames(db: Database.Database, table: string): string[] {
  return (db.pragma(`table_info("${table}")`) as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

function parseMetadataAlternatives(
  metadataJson: string | null | undefined,
): Array<{ name: string; comment?: string }> {
  if (!metadataJson) return [];
  const alts: Array<{ name: string; comment?: string }> = [];
  try {
    const parsed = JSON.parse(metadataJson) as {
      alternative_names?: Array<{ name?: string; comment?: string } | string>;
      game_localizations?: Array<
        { name?: string; region?: { name?: string } | string } | string
      >;
    };
    if (Array.isArray(parsed.alternative_names)) {
      for (const alt of parsed.alternative_names) {
        if (typeof alt === 'string') {
          if (alt.trim()) alts.push({ name: alt.trim() });
        } else if (alt && typeof alt.name === 'string' && alt.name.trim()) {
          alts.push({ name: alt.name.trim(), comment: alt.comment });
        }
      }
    }
    if (Array.isArray(parsed.game_localizations)) {
      for (const loc of parsed.game_localizations) {
        if (typeof loc === 'string') {
          if (loc.trim()) alts.push({ name: loc.trim() });
        } else if (loc && typeof loc.name === 'string' && loc.name.trim()) {
          const regionComment =
            typeof loc.region === 'string'
              ? loc.region
              : loc.region && typeof loc.region.name === 'string'
                ? loc.region.name
                : undefined;
          alts.push({ name: loc.name.trim(), comment: regionComment });
        }
      }
    }
  } catch {
    // Ignore malformed metadata JSON
  }
  return alts;
}

function parseIgdbGameType(
  metadataJson: string | null | undefined,
): number | null {
  if (!metadataJson) return null;
  try {
    const parsed = JSON.parse(metadataJson) as { game_type?: unknown };
    return typeof parsed.game_type === 'number' ? parsed.game_type : null;
  } catch {
    return null;
  }
}

function extractYear(rawDate: string | null | undefined): number | null {
  if (!rawDate) return null;
  // Safe regex boundary: extracts 4-digit calendar year from structured release dates.
  const m = /\b(19\d\d|20\d\d)\b/.exec(rawDate);
  return m ? Number(m[1]) : null;
}

function buildParentPlatformMap(): Map<number, number> {
  const m = new Map<number, number>();
  for (const [child, parent] of Object.entries(LEGACY_PLATFORM_CONSOLIDATION)) {
    m.set(Number(child), parent);
  }
  return m;
}

function buildGameDescriptor(g: GameRow): LinkingGameDescriptor {
  return {
    stable_id: g.stable_id,
    platform_id: g.platform_id,
    title: g.title,
    igdb_id: g.igdb_id,
    igdb_game_type: parseIgdbGameType(g.metadata_json),
    version_parent_igdb_id: g.version_parent_igdb_id,
    bundle_parent_id: g.bundle_parent_id,
    metadata_json: g.metadata_json,
    alternative_names: parseMetadataAlternatives(g.metadata_json),
  };
}

function buildCanonicalDescriptor(
  cr: CanonicalRow,
): LinkingCanonicalDescriptor {
  return {
    id: cr.id,
    platform_id: cr.platform_id,
    raw_title: cr.raw_title,
    region: cr.region,
    variants: cr.variants,
    rom_name: cr.rom_name,
    source: cr.source,
    packin_host_normalized_title: cr.packin_host_normalized_title,
  };
}

function isSeriesTrackableForRule(game: GameRow): boolean {
  const res = computeGameCanonicalSeriesWithSource({
    title: game.title,
    collections: game.collections ?? undefined,
    franchises: game.franchises ?? undefined,
    metadata_json: game.metadata_json ?? null,
  });
  if (res.source !== 'title_fallback') {
    return true;
  }
  const normTitle = normalizeTitleForMatching(
    stripEditionSuffix(game.title || ''),
  );
  const normSeries = normalizeTitleForMatching(res.series || '');
  return Boolean(normSeries && normTitle && normSeries !== normTitle);
}

function loadReleaseDatesFromSources(sourcesDir: string): Map<string, string> {
  const combined = new Map<string, string>();
  const retailPath = path.join(sourcesDir, 'retail_backcatalog.json');
  if (fs.existsSync(retailPath)) {
    try {
      const snapshot = JSON.parse(
        fs.readFileSync(retailPath, 'utf8'),
      ) as RetailBackCatalogSnapshot;
      for (const [k, v] of parseRetailBackCatalogReleaseDates(snapshot)) {
        combined.set(k, v);
      }
    } catch {
      // Ignore corrupt/partial retail snapshot in test scenarios
    }
  }
  return combined;
}

function computeExpectedNormalizedTitle(cr: CanonicalRow): string {
  if (cr.source === 'dat') {
    const cleanBase = cleanTitleWithoutParentheticals(cr.raw_title);
    return (
      normalizeTitleForMatching(cleanBase) ||
      normalizeTitleForMatching(cr.raw_title)
    );
  }
  return normalizeTitleForMatching(cr.raw_title);
}

function recomputeAndConsolidateCanonicalReleases(
  db: Database.Database,
  warnings: string[],
): {
  recomputedCount: number;
  consolidatedCount: number;
} {
  const rows = db
    .prepare(
      `SELECT id, platform_id, raw_title, normalized_title, region, variants,
              rom_name, rom_crc, serial_code, barcode, publisher, notes, source,
              created_at, also_released_as, packin_host_normalized_title,
              redump_disc_id
       FROM canonical_releases
       ORDER BY id ASC`,
    )
    .all() as CanonicalRow[];

  const updateNormStmt = db.prepare(
    `UPDATE canonical_releases SET normalized_title = ? WHERE id = ?`,
  );
  let recomputedCount = 0;
  for (const row of rows) {
    const expected = computeExpectedNormalizedTitle(row);
    if (expected && expected !== row.normalized_title) {
      updateNormStmt.run(expected, row.id);
      row.normalized_title = expected;
      recomputedCount++;
    }
  }

  // Group duplicate non-DAT canonical rows or identical-ROM DAT duplicates on (platform_id, normalized_title, region, variants)
  const buckets = new Map<string, CanonicalRow[]>();
  for (const row of rows) {
    const regKey = (row.region || '').trim().toLowerCase();
    const varKey = (row.variants || '').trim().toLowerCase();
    const mediaKey = row.rom_name
      ? `rom:${row.rom_name.trim().toLowerCase()}`
      : 'nodat';
    const key = `${row.platform_id}::${row.normalized_title}::${regKey}::${varKey}::${mediaKey}`;
    const list = buckets.get(key) || [];
    list.push(row);
    buckets.set(key, list);
  }

  const getLinkedReleasesStmt = db.prepare(
    `SELECT gr.id, gr.game_id, gr.rom_crc,
            COALESCE(ugr.ownership_status, 0) AS ownership_status,
            COALESCE(ugr.has_media, 0) AS has_media,
            COALESCE(ugr.has_case, 0) AS has_case,
            COALESCE(ugr.has_manual, 0) AS has_manual
     FROM game_releases gr
     LEFT JOIN user_game_releases ugr ON ugr.release_id = gr.id
     WHERE gr.canonical_release_id = ?`,
  );
  const findExistingKeepLinkStmt = db.prepare(
    `SELECT gr.id,
            COALESCE(ugr.ownership_status, 0) AS ownership_status,
            COALESCE(ugr.has_media, 0) AS has_media,
            COALESCE(ugr.has_case, 0) AS has_case,
            COALESCE(ugr.has_manual, 0) AS has_manual
     FROM game_releases gr
     LEFT JOIN user_game_releases ugr ON ugr.release_id = gr.id
     WHERE gr.game_id = ? AND gr.canonical_release_id = ? AND gr.id != ?
     LIMIT 1`,
  );
  const hasCrcCollisionStmt = db.prepare(
    `SELECT 1 FROM game_releases WHERE game_id = ? AND UPPER(rom_crc) = UPPER(?) AND id != ? LIMIT 1`,
  );
  const updateKeepMetaStmt = db.prepare(
    `UPDATE canonical_releases
     SET serial_code = COALESCE(serial_code, ?),
         barcode = COALESCE(barcode, ?),
         publisher = COALESCE(publisher, ?),
         notes = COALESCE(notes, ?),
         also_released_as = COALESCE(also_released_as, ?),
         packin_host_normalized_title = COALESCE(packin_host_normalized_title, ?),
         redump_disc_id = COALESCE(redump_disc_id, ?)
     WHERE id = ?`,
  );
  const repointReleaseStmt = db.prepare(
    `UPDATE game_releases
     SET canonical_release_id = ?,
         rom_crc = CASE WHEN ? = 1 THEN NULL ELSE rom_crc END,
         verified_source = ?,
         serial_code = ?,
         canonical_title = ?,
         publisher = ?,
         notes = ?
     WHERE id = ?`,
  );
  const unlinkReleaseStmt = db.prepare(
    `UPDATE game_releases
     SET canonical_release_id = NULL,
         verified_source = NULL,
         serial_code = NULL,
         canonical_title = NULL,
         publisher = NULL,
         notes = NULL
     WHERE id = ?`,
  );
  const deleteUserReleaseZeroStmt = db.prepare(
    `DELETE FROM user_game_releases WHERE release_id = ?`,
  );
  const deleteGameReleaseStmt = db.prepare(
    `DELETE FROM game_releases WHERE id = ?`,
  );
  const deleteCanonStmt = db.prepare(
    `DELETE FROM canonical_releases WHERE id = ?`,
  );

  let consolidatedCount = 0;

  for (const group of buckets.values()) {
    if (group.length <= 1) continue;

    group.sort((a, b) => {
      const prioDiff =
        getCanonicalSourcePriority(a.source) -
        getCanonicalSourcePriority(b.source);
      if (prioDiff !== 0) return prioDiff;
      const bcDiff = (a.barcode ? 0 : 1) - (b.barcode ? 0 : 1);
      if (bcDiff !== 0) return bcDiff;
      const serDiff = (a.serial_code ? 0 : 1) - (b.serial_code ? 0 : 1);
      if (serDiff !== 0) return serDiff;
      const pubDiff = (a.publisher ? 0 : 1) - (b.publisher ? 0 : 1);
      if (pubDiff !== 0) return pubDiff;
      return a.id - b.id;
    });

    const keepers: CanonicalRow[] = [];
    for (const candidate of group) {
      const matchKeeper = keepers.find((keep) => {
        if (
          keep.serial_code &&
          candidate.serial_code &&
          !serialCodesOverlap(keep.serial_code, candidate.serial_code)
        ) {
          return false;
        }
        return true;
      });
      if (!matchKeeper) {
        keepers.push(candidate);
        continue;
      }

      const linked = getLinkedReleasesStmt.all(candidate.id) as Array<{
        id: string;
        game_id: number;
        rom_crc: string | null;
        ownership_status: number;
        has_media: number;
        has_case: number;
        has_manual: number;
      }>;

      let skipMerge = false;
      for (const lr of linked) {
        const dupIsTracked =
          lr.ownership_status > 0 ||
          lr.has_media === 1 ||
          lr.has_case === 1 ||
          lr.has_manual === 1;
        const keepLink = findExistingKeepLinkStmt.get(
          lr.game_id,
          matchKeeper.id,
          lr.id,
        ) as
          | {
              id: string;
              ownership_status: number;
              has_media: number;
              has_case: number;
              has_manual: number;
            }
          | undefined;
        if (keepLink && dupIsTracked) {
          const keepIsTracked =
            keepLink.ownership_status > 0 ||
            keepLink.has_media === 1 ||
            keepLink.has_case === 1 ||
            keepLink.has_manual === 1;
          if (keepIsTracked) {
            skipMerge = true;
            warnings.push(
              `Skipped consolidating canonical_release ${candidate.id} into ${matchKeeper.id} because game_id=${lr.game_id} tracks both rows`,
            );
            break;
          }
        }
      }
      if (skipMerge) {
        keepers.push(candidate);
        continue;
      }

      updateKeepMetaStmt.run(
        candidate.serial_code,
        candidate.barcode,
        candidate.publisher,
        candidate.notes ?? null,
        candidate.also_released_as,
        candidate.packin_host_normalized_title,
        candidate.redump_disc_id,
        matchKeeper.id,
      );
      matchKeeper.serial_code ||= candidate.serial_code;
      matchKeeper.barcode ||= candidate.barcode;
      matchKeeper.publisher ||= candidate.publisher;
      matchKeeper.notes ||= candidate.notes;
      matchKeeper.also_released_as ||= candidate.also_released_as;

      for (const lr of linked) {
        const dupIsTracked =
          lr.ownership_status > 0 ||
          lr.has_media === 1 ||
          lr.has_case === 1 ||
          lr.has_manual === 1;
        const keepLink = findExistingKeepLinkStmt.get(
          lr.game_id,
          matchKeeper.id,
          lr.id,
        ) as
          | {
              id: string;
              ownership_status: number;
              has_media: number;
              has_case: number;
              has_manual: number;
            }
          | undefined;
        if (keepLink) {
          if (dupIsTracked) {
            deleteUserReleaseZeroStmt.run(keepLink.id);
            deleteGameReleaseStmt.run(keepLink.id);
            const crcCollide =
              lr.rom_crc &&
              hasCrcCollisionStmt.get(lr.game_id, lr.rom_crc, lr.id)
                ? 1
                : 0;
            repointReleaseStmt.run(
              matchKeeper.id,
              crcCollide,
              matchKeeper.source,
              matchKeeper.serial_code,
              matchKeeper.raw_title,
              matchKeeper.publisher,
              matchKeeper.notes ?? null,
              lr.id,
            );
          } else {
            unlinkReleaseStmt.run(lr.id);
          }
        } else {
          const crcCollide =
            lr.rom_crc && hasCrcCollisionStmt.get(lr.game_id, lr.rom_crc, lr.id)
              ? 1
              : 0;
          repointReleaseStmt.run(
            matchKeeper.id,
            crcCollide,
            matchKeeper.source,
            matchKeeper.serial_code,
            matchKeeper.raw_title,
            matchKeeper.publisher,
            matchKeeper.notes ?? null,
            lr.id,
          );
        }
      }

      deleteCanonStmt.run(candidate.id);
      consolidatedCount++;
    }
  }

  return { recomputedCount, consolidatedCount };
}

function runC4dUnlinkAndRomancingPrep(
  db: Database.Database,
): C4dUnlinkedRecord[] {
  // Unlink #57049-3 before C4d so #62096-1 is free to claim 1208102
  db.prepare(
    `UPDATE game_releases
     SET canonical_release_id = NULL,
         rom_name = NULL,
         rom_crc = NULL,
         verified_source = NULL,
         serial_code = NULL,
         canonical_title = NULL,
         publisher = NULL,
         notes = NULL
     WHERE id = '57049-3' AND canonical_release_id IS NOT NULL`,
  ).run();

  const games = db
    .prepare(
      `SELECT stable_id, id, title, platform_id, igdb_id, collections, franchises,
              canonical_series, metadata_json, bundle_parent_id, version_parent_igdb_id,
              version_title
       FROM games`,
    )
    .all() as GameRow[];
  const gameById = new Map<number, GameRow>();
  const gameDescById = new Map<number, LinkingGameDescriptor>();
  const guard = new CanonicalLinkingExclusivityGuard(
    games.map((g) => {
      gameById.set(g.stable_id, g);
      const desc = buildGameDescriptor(g);
      gameDescById.set(g.stable_id, desc);
      return desc;
    }),
    buildParentPlatformMap(),
  );

  const linkedRows = db
    .prepare(
      `SELECT gr.id AS release_id, gr.game_id, gr.canonical_release_id,
              cr.id AS cr_id, cr.platform_id AS cr_platform_id, cr.raw_title,
              cr.normalized_title, cr.region AS cr_region, cr.variants AS cr_variants,
              cr.rom_name AS cr_rom_name, cr.source AS cr_source,
              cr.packin_host_normalized_title,
              (SELECT MAX(ugr.ownership_status) FROM user_game_releases ugr WHERE ugr.release_id = gr.id) AS ownership_status
       FROM game_releases gr
       JOIN canonical_releases cr ON cr.id = gr.canonical_release_id
       WHERE gr.canonical_release_id IS NOT NULL
       ORDER BY gr.id ASC`,
    )
    .all() as Array<{
    release_id: string;
    game_id: number;
    canonical_release_id: number;
    cr_id: number;
    cr_platform_id: number;
    raw_title: string;
    normalized_title: string;
    cr_region: string | null;
    cr_variants: string | null;
    cr_rom_name: string | null;
    cr_source: string;
    packin_host_normalized_title: string | null;
    ownership_status: number | null;
  }>;

  const unlinked: C4dUnlinkedRecord[] = [];
  const unlinkStmt = db.prepare(
    `UPDATE game_releases
     SET canonical_release_id = NULL,
         rom_name = NULL,
         rom_crc = NULL,
         verified_source = NULL,
         serial_code = NULL,
         canonical_title = NULL,
         publisher = NULL,
         notes = NULL
     WHERE id = ?`,
  );

  for (const row of linkedRows) {
    const g = gameById.get(row.game_id);
    const gameDesc = gameDescById.get(row.game_id);
    if (!g || !gameDesc) continue;
    const canonDesc: LinkingCanonicalDescriptor = {
      id: row.cr_id,
      platform_id: row.cr_platform_id,
      raw_title: row.raw_title,
      region: row.cr_region,
      variants: row.cr_variants,
      rom_name: row.cr_rom_name,
      source: row.cr_source,
      packin_host_normalized_title: row.packin_host_normalized_title,
    };

    const res = guard.validateMatchSequelAndAlias(gameDesc, canonDesc);
    if (!res.valid) {
      unlinkStmt.run(row.release_id);
      unlinked.push({
        releaseId: row.release_id,
        gameId: row.game_id,
        platformId: g.platform_id,
        gameTitle: g.title,
        canonicalReleaseId: row.canonical_release_id,
        canonicalRawTitle: row.raw_title,
        ownershipStatus: row.ownership_status,
        reason: res.reason || 'validation_failed',
      });
    } else {
      guard.recordExistingLink(gameDesc, canonDesc);
    }
  }

  return unlinked;
}

function applyOd1TheMessengerFix(db: Database.Database): {
  deletedRelease1668_2: boolean;
  updated1668_1: boolean;
  updated1667_1: boolean;
  swappedJournals: boolean;
} {
  let deletedRelease1668_2 = false;
  let updated1668_1 = false;
  let updated1667_1 = false;
  let swappedJournals = false;

  const rel1668_2 = db
    .prepare(`SELECT id FROM game_releases WHERE id = '1668-2' LIMIT 1`)
    .get() as { id: string } | undefined;
  if (rel1668_2) {
    const activeState = db
      .prepare(
        `SELECT 1 FROM user_game_releases WHERE release_id = '1668-2' AND ownership_status > 0 LIMIT 1`,
      )
      .get();
    if (!activeState) {
      db.prepare(
        `DELETE FROM user_game_releases WHERE release_id = '1668-2'`,
      ).run();
      db.prepare(`DELETE FROM game_releases WHERE id = '1668-2'`).run();
      deletedRelease1668_2 = true;
    }
  }

  const cr1191406 = db
    .prepare(
      `SELECT id, raw_title, serial_code, publisher, notes, source FROM canonical_releases WHERE id = 1191406`,
    )
    .get() as
    | {
        id: number;
        raw_title: string;
        serial_code: string | null;
        publisher: string | null;
        notes: string | null;
        source: string;
      }
    | undefined;
  const cr1191405 = db
    .prepare(
      `SELECT id, raw_title, serial_code, publisher, notes, source FROM canonical_releases WHERE id = 1191405`,
    )
    .get() as
    | {
        id: number;
        raw_title: string;
        serial_code: string | null;
        publisher: string | null;
        notes: string | null;
        source: string;
      }
    | undefined;

  if (cr1191406) {
    const info = db
      .prepare(
        `UPDATE game_releases
         SET canonical_release_id = ?,
             rom_name = NULL,
             rom_crc = NULL,
             verified_source = ?,
             serial_code = ?,
             canonical_title = ?,
             publisher = ?,
             notes = ?
         WHERE id = '1668-1'`,
      )
      .run(
        cr1191406.id,
        cr1191406.source,
        cr1191406.serial_code,
        cr1191406.raw_title,
        cr1191406.publisher,
        cr1191406.notes ?? null,
      );
    updated1668_1 = info.changes > 0;
  }

  if (cr1191405) {
    const info = db
      .prepare(
        `UPDATE game_releases
         SET canonical_release_id = ?,
             rom_name = NULL,
             rom_crc = NULL,
             verified_source = ?,
             serial_code = ?,
             canonical_title = ?,
             publisher = ?,
             notes = ?
         WHERE id = '1667-1'`,
      )
      .run(
        cr1191405.id,
        cr1191405.source,
        cr1191405.serial_code,
        cr1191405.raw_title,
        cr1191405.publisher,
        cr1191405.notes ?? null,
      );
    updated1667_1 = info.changes > 0;
  }

  const j1757 = db
    .prepare(`SELECT id, release_id FROM journal_entries WHERE id = 1757`)
    .get() as { id: number; release_id: string | null } | undefined;
  const j1758 = db
    .prepare(`SELECT id, release_id FROM journal_entries WHERE id = 1758`)
    .get() as { id: number; release_id: string | null } | undefined;

  if (
    j1757 &&
    j1758 &&
    j1758.release_id === '1667-1' &&
    j1757.release_id === '1668-1'
  ) {
    db.prepare(
      `UPDATE journal_entries SET release_id = '1667-1' WHERE id = 1757`,
    ).run();
    db.prepare(
      `UPDATE journal_entries SET release_id = '1668-1' WHERE id = 1758`,
    ).run();
    swappedJournals = true;
  }

  return {
    deletedRelease1668_2,
    updated1668_1,
    updated1667_1,
    swappedJournals,
  };
}

function linkNonDatAndKnownPostReconcile(
  db: Database.Database,
  sourcesDir: string,
): number {
  let linkedCount = 0;

  // Explicitly link #62096-1 -> 1208102 once #57049-3 has been unlinked
  const rel62096 = db
    .prepare(
      `SELECT id, game_id, canonical_release_id FROM game_releases WHERE id = '62096-1'`,
    )
    .get() as
    | { id: string; game_id: number; canonical_release_id: number | null }
    | undefined;
  const cr1208102 = db
    .prepare(
      `SELECT id, raw_title, serial_code, publisher, notes, source FROM canonical_releases WHERE id = 1208102`,
    )
    .get() as
    | {
        id: number;
        raw_title: string;
        serial_code: string | null;
        publisher: string | null;
        notes: string | null;
        source: string;
      }
    | undefined;
  if (rel62096 && rel62096.canonical_release_id == null && cr1208102) {
    const holder = db
      .prepare(
        `SELECT id FROM game_releases WHERE canonical_release_id = 1208102 LIMIT 1`,
      )
      .get();
    if (!holder) {
      db.prepare(
        `UPDATE game_releases
         SET canonical_release_id = ?,
             verified_source = ?,
             serial_code = ?,
             canonical_title = ?,
             publisher = ?,
             notes = ?
         WHERE id = '62096-1'`,
      ).run(
        cr1208102.id,
        cr1208102.source,
        cr1208102.serial_code,
        cr1208102.raw_title,
        cr1208102.publisher,
        cr1208102.notes,
      );
      linkedCount++;
    }
  }

  const games = db
    .prepare(
      `SELECT stable_id, id, title, platform_id, igdb_id, collections, franchises,
              canonical_series, metadata_json, bundle_parent_id, version_parent_igdb_id,
              version_title
       FROM games`,
    )
    .all() as GameRow[];
  const gameById = new Map<number, GameRow>();
  const gameDescById = new Map<number, LinkingGameDescriptor>();
  const guard = new CanonicalLinkingExclusivityGuard(
    games.map((g) => {
      gameById.set(g.stable_id, g);
      const desc = buildGameDescriptor(g);
      gameDescById.set(g.stable_id, desc);
      return desc;
    }),
    buildParentPlatformMap(),
  );

  const canonicals = db
    .prepare(
      `SELECT id, platform_id, raw_title, normalized_title, region, variants,
              rom_name, rom_crc, serial_code, barcode, publisher, notes, source,
              created_at, also_released_as, packin_host_normalized_title,
              redump_disc_id
       FROM canonical_releases
       ORDER BY id ASC`,
    )
    .all() as CanonicalRow[];
  const canonById = new Map<number, CanonicalRow>();
  const nonDatPoolByPlat = new Map<
    number,
    { rows: CanonicalRow[]; byKey: Map<string, CanonicalRow[]> }
  >();

  for (const cr of canonicals) {
    canonById.set(cr.id, cr);
    if (cr.source === 'dat') continue;
    let pool = nonDatPoolByPlat.get(cr.platform_id);
    if (!pool) {
      pool = { rows: [], byKey: new Map<string, CanonicalRow[]>() };
      nonDatPoolByPlat.set(cr.platform_id, pool);
    }
    pool.rows.push(cr);
    const keys = new Set<string>([
      cr.normalized_title,
      ...buildCanonicalLinkerMatchKeys(cr.raw_title),
    ]);
    for (const k of keys) {
      if (!k) continue;
      const bucket = pool.byKey.get(k) || [];
      if (!bucket.includes(cr)) {
        bucket.push(cr);
        pool.byKey.set(k, bucket);
      }
    }
  }

  const claimedCanonicalIdsByGame = new Map<number, Set<number>>();
  const linkedExisting = db
    .prepare(
      `SELECT id, game_id, canonical_release_id FROM game_releases WHERE canonical_release_id IS NOT NULL`,
    )
    .all() as Array<{
    id: string;
    game_id: number;
    canonical_release_id: number;
  }>;
  for (const row of linkedExisting) {
    const gd = gameDescById.get(row.game_id);
    const cr = canonById.get(row.canonical_release_id);
    if (gd && cr) {
      guard.recordExistingLink(gd, buildCanonicalDescriptor(cr));
    }
    const used =
      claimedCanonicalIdsByGame.get(row.game_id) || new Set<number>();
    used.add(row.canonical_release_id);
    claimedCanonicalIdsByGame.set(row.game_id, used);
  }

  const retailReleaseDates = loadReleaseDatesFromSources(sourcesDir);
  const unlinked = db
    .prepare(
      `SELECT gr.id, gr.game_id, gr.region, gr.variants, gr.rom_name, gr.release_date,
              COALESCE((SELECT MAX(ugr.ownership_status) FROM user_game_releases ugr WHERE ugr.release_id = gr.id), 0) AS ownership_status
       FROM game_releases gr
       WHERE gr.canonical_release_id IS NULL
       ORDER BY ownership_status DESC, gr.id ASC`,
    )
    .all() as Array<{
    id: string;
    game_id: number;
    region: string | null;
    variants: string | null;
    rom_name: string | null;
    release_date: string | null;
    ownership_status: number;
  }>;

  const updateLinkStmt = db.prepare(
    `UPDATE game_releases
     SET canonical_release_id = ?,
         verified_source = ?,
         serial_code = ?,
         canonical_title = ?,
         publisher = ?,
         notes = ?,
         barcode = COALESCE(barcode, ?),
         variants = COALESCE(variants, ?)
     WHERE id = ?`,
  );

  for (const rel of unlinked) {
    const g = gameById.get(rel.game_id);
    const gd = gameDescById.get(rel.game_id);
    if (!g || !gd) continue;
    const platId =
      LEGACY_PLATFORM_CONSOLIDATION[g.platform_id] ?? g.platform_id;
    const pool = nonDatPoolByPlat.get(platId);
    if (!pool) continue;

    const searchKeys = new Set<string>([
      normalizeTitleForMatching(g.title),
      ...buildCanonicalLinkerMatchKeys(g.title),
    ]);
    for (const alt of gd.alternative_names || []) {
      const altNorm = normalizeTitleForMatching(alt.name);
      if (altNorm) searchKeys.add(altNorm);
      for (const k of buildCanonicalLinkerMatchKeys(alt.name)) {
        if (k) searchKeys.add(k);
      }
    }

    const existingCanonRows = Array.from(
      claimedCanonicalIdsByGame.get(rel.game_id) || [],
    )
      .map((cid) => canonById.get(cid))
      .filter((c): c is CanonicalRow => Boolean(c));
    const grYear = extractYear(rel.release_date);
    const relVarLower = (rel.variants || '').trim().toLowerCase();

    const candidates: Array<{
      cr: CanonicalRow;
      exactNorm: boolean;
      variantRank: number;
      yearDiff: number;
    }> = [];
    const seenIds = new Set<number>();

    for (const k of searchKeys) {
      for (const cand of pool.byKey.get(k) || []) {
        if (seenIds.has(cand.id)) continue;
        seenIds.add(cand.id);
        if (claimedCanonicalIdsByGame.get(rel.game_id)?.has(cand.id)) continue;
        if (
          rel.region &&
          cand.region &&
          !regionsOverlap(rel.region, cand.region)
        ) {
          continue;
        }

        const candVarLower = (cand.variants || '').trim().toLowerCase();
        const candTitleLower = (cand.raw_title || '').trim().toLowerCase();
        // Safe regex boundary: strips trailing `"edition(s)"` word from release variant for abbreviated retail title comparison (`Borderlands 3 Deluxe`).
        const relVarCore = relVarLower.replace(/\s+editions?$/i, '').trim();
        const candTitleCarriesVariant = Boolean(
          relVarLower &&
          (candTitleLower.includes(relVarLower) ||
            (relVarCore.length >= 4 && candTitleLower.endsWith(relVarCore))),
        );
        const isSupersededPair = SUPERSEDED_RELEASE_PAIRS.some(
          (pair) =>
            pair.platformId === g.platform_id &&
            (normalizeTitleForMatching(g.title) ===
              pair.supersetNormalizedTitle ||
              normalizeTitleForMatching(cand.raw_title) ===
                pair.supersetNormalizedTitle),
        );

        let variantRank: number;
        if (relVarLower) {
          if (candVarLower === relVarLower) {
            variantRank = 0;
          } else if (
            (candVarLower &&
              (candVarLower.includes(relVarLower) ||
                relVarLower.includes(candVarLower))) ||
            candTitleCarriesVariant
          ) {
            variantRank = 1;
          } else if (isSupersededPair) {
            variantRank = 2;
          } else {
            continue;
          }
        } else {
          // Skip demo/trial/prototype canonical releases for standard unvarianted rows
          // Safe regex boundary: rejects non-retail Demo/Beta/Proto/Alpha tags for unvarianted standard releases.
          if (
            cand.variants &&
            /\b(?:Demo|Beta|Proto|Trial|Alpha)\b/i.test(cand.variants)
          ) {
            continue;
          }
          variantRank = candVarLower === '' ? 0 : 1;
        }

        const hasExactVariantPair = Boolean(
          relVarLower &&
          ((candVarLower && relVarLower === candVarLower) ||
            candTitleCarriesVariant),
        );
        if (
          !hasExactVariantPair &&
          isCoarseReleaseSubsumedByExisting(existingCanonRows, {
            source: cand.source,
            variants: cand.variants,
            region: cand.region,
          })
        ) {
          continue;
        }

        const candDesc = buildCanonicalDescriptor(cand);
        if (!guard.canClaim(gd, candDesc)) continue;

        // Verify direct or IGDB alternative title parity
        const directCompat =
          normalizeTitleForMatching(g.title) === cand.normalized_title ||
          buildCanonicalLinkerMatchKeys(g.title).some((gk) =>
            buildCanonicalLinkerMatchKeys(cand.raw_title).includes(gk),
          );
        if (!directCompat) {
          const altRes = findMatchingReleaseTitleWithAlternatives(
            g.title,
            cand.raw_title,
            undefined,
            g.platform_id,
            gd.alternative_names ?? undefined,
            cand.region,
            {
              isCompilationGame: false,
              isTitleOwnedByOtherGame: (t) =>
                guard.hasVerbatimOwnerOnPlatform(
                  g.platform_id,
                  t,
                  g.stable_id,
                  g.igdb_id,
                ),
            },
          );
          if (!altRes.matched) continue;
        }

        let yearDiff = 9999;
        if (grYear !== null && retailReleaseDates.size > 0) {
          const candRegion = cand.region || rel.region || 'USA';
          const candDateStr =
            retailReleaseDates.get(
              `${cand.platform_id}::${cand.normalized_title}::${candRegion}`,
            ) ||
            retailReleaseDates.get(
              `${cand.platform_id}::${cand.normalized_title}::USA`,
            );
          const candYear = extractYear(candDateStr);
          if (candYear !== null) {
            yearDiff = Math.abs(candYear - grYear);
          }
        }

        candidates.push({
          cr: cand,
          exactNorm:
            cand.normalized_title === normalizeTitleForMatching(g.title),
          variantRank,
          yearDiff,
        });
      }
    }

    if (candidates.length === 0) continue;

    candidates.sort((a, b) => {
      const exactDiff = (a.exactNorm ? 0 : 1) - (b.exactNorm ? 0 : 1);
      if (exactDiff !== 0) return exactDiff;
      if (a.variantRank !== b.variantRank) return a.variantRank - b.variantRank;
      const aDateKnown = a.yearDiff < 9999 ? 0 : 1;
      const bDateKnown = b.yearDiff < 9999 ? 0 : 1;
      if (aDateKnown === 0 && bDateKnown === 0 && a.yearDiff !== b.yearDiff) {
        return a.yearDiff - b.yearDiff;
      }
      const prioDiff =
        getCanonicalSourcePriority(a.cr.source) -
        getCanonicalSourcePriority(b.cr.source);
      if (prioDiff !== 0) return prioDiff;
      const storefrontDiff =
        (isStorefrontExistenceSource(a.cr.source) ? 1 : 0) -
        (isStorefrontExistenceSource(b.cr.source) ? 1 : 0);
      if (storefrontDiff !== 0) return storefrontDiff;
      return a.cr.id - b.cr.id;
    });

    const winner = candidates[0].cr;
    updateLinkStmt.run(
      winner.id,
      winner.source,
      winner.serial_code,
      winner.raw_title,
      winner.publisher,
      winner.notes ?? null,
      winner.barcode,
      rel.variants ? null : winner.variants,
      rel.id,
    );
    guard.markClaimed(gd, buildCanonicalDescriptor(winner));
    const used =
      claimedCanonicalIdsByGame.get(rel.game_id) || new Set<number>();
    used.add(winner.id);
    claimedCanonicalIdsByGame.set(rel.game_id, used);
    linkedCount++;
  }

  return linkedCount;
}

function consolidateSameGameDuplicateReleases(
  db: Database.Database,
  c4dUnlinkedIds: Set<string>,
): { consolidatedCount: number; consolidatedSourceReleaseIds: string[] } {
  let consolidatedCount = 0;
  const consolidatedSourceReleaseIds: string[] = [];

  interface DupReleaseRow {
    id: string;
    game_id: number;
    game_title: string;
    platform_id: number;
    region: string | null;
    variants: string | null;
    rom_name: string | null;
    rom_crc: string | null;
    barcode: string | null;
    serial_code: string | null;
    canonical_release_id: number | null;
    verified_source: string | null;
    canonical_title: string | null;
    publisher: string | null;
    notes: string | null;
    c_raw_title: string | null;
    c_variants: string | null;
  }

  interface UserRelRow {
    user_id: number;
    release_id: string;
    ownership_status: number;
    has_media: number;
    has_case: number;
    has_manual: number;
  }

  const normalizeVariantKey = (raw: string | null | undefined): string =>
    (raw || '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .sort()
      .join('|');

  const multiReleaseGameIds = db
    .prepare(
      `SELECT game_id FROM game_releases GROUP BY game_id HAVING COUNT(*) > 1`,
    )
    .all() as Array<{ game_id: number }>;

  const loadRelsStmt = db.prepare(
    `SELECT gr.id, gr.game_id, g.title AS game_title, g.platform_id,
            gr.region, gr.variants, gr.rom_name, gr.rom_crc, gr.barcode,
            gr.serial_code, gr.canonical_release_id, gr.verified_source,
            gr.canonical_title, gr.publisher, gr.notes,
            cr.raw_title AS c_raw_title, cr.variants AS c_variants
     FROM game_releases gr
     JOIN games g ON g.stable_id = gr.game_id
     LEFT JOIN canonical_releases cr ON cr.id = gr.canonical_release_id
     WHERE gr.game_id = ?
     ORDER BY gr.id ASC`,
  );
  const loadUgrByRelStmt = db.prepare(
    `SELECT user_id, release_id, ownership_status, has_media, has_case, has_manual
     FROM user_game_releases
     WHERE release_id = ?`,
  );
  const clearSiblingCanonStmt = db.prepare(
    `UPDATE game_releases SET canonical_release_id = NULL, rom_crc = NULL WHERE id = ?`,
  );
  const transferCanonStmt = db.prepare(
    `UPDATE game_releases
     SET canonical_release_id = ?,
         verified_source = ?,
         serial_code = ?,
         canonical_title = ?,
         publisher = ?,
         notes = ?,
         barcode = COALESCE(barcode, ?),
         rom_name = COALESCE(rom_name, ?),
         rom_crc = COALESCE(rom_crc, ?),
         variants = ?,
         region = ?
     WHERE id = ?`,
  );
  const upsertUgrStmt = db.prepare(
    `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media, has_case, has_manual)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, release_id) DO UPDATE SET
       ownership_status = CASE
         WHEN user_game_releases.ownership_status = 1 OR excluded.ownership_status = 1 THEN 1
         WHEN user_game_releases.ownership_status = 2 OR excluded.ownership_status = 2 THEN 2
         ELSE user_game_releases.ownership_status
       END,
       has_media = MAX(user_game_releases.has_media, excluded.has_media),
       has_case = MAX(user_game_releases.has_case, excluded.has_case),
       has_manual = MAX(user_game_releases.has_manual, excluded.has_manual)`,
  );
  const delUgrByRelStmt = db.prepare(
    `DELETE FROM user_game_releases WHERE release_id = ?`,
  );
  const delRelStmt = db.prepare(`DELETE FROM game_releases WHERE id = ?`);

  const mergeUsersInto = (sourceRelId: string, targetRelId: string): void => {
    const srcUsers = loadUgrByRelStmt.all(sourceRelId) as UserRelRow[];
    for (const u of srcUsers) {
      upsertUgrStmt.run(
        u.user_id,
        targetRelId,
        u.ownership_status,
        u.has_media,
        u.has_case,
        u.has_manual,
      );
    }
    delUgrByRelStmt.run(sourceRelId);
  };

  for (const { game_id: gameId } of multiReleaseGameIds) {
    let rels = loadRelsStmt.all(gameId) as DupReleaseRow[];
    if (rels.length < 2) continue;

    // Pass 1: Owned / physical-part unlinked row takes over canonical link from lower-tracked sibling (#3130-1 <- #3130-6, #3352-1 <- #3352-2)
    const deletedIds = new Set<string>();
    for (const u of rels) {
      if (deletedIds.has(u.id) || u.canonical_release_id != null) continue;
      const uUsers = loadUgrByRelStmt.all(u.id) as UserRelRow[];
      const uHasOwnedOrMedia = uUsers.some(
        (r) =>
          r.ownership_status === 1 ||
          r.has_media === 1 ||
          r.has_case === 1 ||
          r.has_manual === 1,
      );
      if (!uHasOwnedOrMedia) continue;

      const sibling = rels.find((s) => {
        if (
          deletedIds.has(s.id) ||
          s.id === u.id ||
          s.canonical_release_id == null
        ) {
          return false;
        }
        const sUsers = loadUgrByRelStmt.all(s.id) as UserRelRow[];
        const sHasOwnedOrMedia = sUsers.some(
          (r) =>
            r.ownership_status === 1 ||
            r.has_media === 1 ||
            r.has_case === 1 ||
            r.has_manual === 1,
        );
        if (sHasOwnedOrMedia) return false;
        const regMatch = regionsOverlap(
          u.region || 'World',
          s.region || 'World',
        );
        if (!regMatch) return false;
        // Safe regex boundary: refuses taking over non-retail Demo/Beta/Proto sibling discs unless target shares the variant.
        if (
          s.c_variants &&
          /\b(?:Demo|Beta|Proto|Trial|Alpha)\b/i.test(s.c_variants) &&
          !u.variants
        ) {
          return false;
        }
        return true;
      });
      if (!sibling) continue;

      const sCanonId = sibling.canonical_release_id!;
      clearSiblingCanonStmt.run(sibling.id);
      const mergedVariants =
        sibling.variants &&
        u.variants &&
        sibling.variants.toLowerCase().includes(u.variants.toLowerCase())
          ? sibling.variants
          : u.variants || sibling.variants;
      const mergedRegion =
        !u.region || u.region === 'World'
          ? sibling.region || u.region
          : u.region;
      transferCanonStmt.run(
        sCanonId,
        sibling.verified_source,
        sibling.serial_code,
        sibling.canonical_title ?? sibling.c_raw_title,
        sibling.publisher,
        sibling.notes ?? null,
        sibling.barcode,
        sibling.rom_name,
        sibling.rom_crc,
        mergedVariants,
        mergedRegion,
        u.id,
      );
      u.canonical_release_id = sCanonId;
      mergeUsersInto(sibling.id, u.id);
      delRelStmt.run(sibling.id);
      deletedIds.add(sibling.id);
      consolidatedSourceReleaseIds.push(sibling.id);
      consolidatedCount++;
    }

    if (deletedIds.size > 0) {
      rels = loadRelsStmt.all(gameId) as DupReleaseRow[];
    }

    // Pass 2: Stale unlinked wishlist/stub duplicates with no physical media collapse onto surviving verified sibling in exact same region
    for (const u of rels) {
      if (u.canonical_release_id != null) continue;
      const uUsers = loadUgrByRelStmt.all(u.id) as UserRelRow[];
      const uHasPhysical = uUsers.some(
        (r) => r.has_media === 1 || r.has_case === 1 || r.has_manual === 1,
      );
      if (uHasPhysical) continue;

      const uReg = (u.region || '').trim();
      const uVarKey = normalizeVariantKey(u.variants);
      const uVarLower = (u.variants || '').trim().toLowerCase();
      const gTitleLower = u.game_title.toLowerCase();

      const surviving = rels.find((v) => {
        if (v.id === u.id || v.canonical_release_id == null) return false;
        const vReg = (v.region || '').trim();
        if (uReg !== vReg) return false;

        const vVarKey = normalizeVariantKey(v.variants);
        const vCanonVarKey = normalizeVariantKey(v.c_variants);
        if (
          uVarKey &&
          (uVarKey === vVarKey || (vCanonVarKey && uVarKey === vCanonVarKey))
        ) {
          return true;
        }
        const isBothSwitch2Gkc =
          u.platform_id === 27 &&
          (u.variants || '').includes('Game-Key Card') &&
          ((v.variants || '').includes('Game-Key Card') ||
            (v.c_variants || '').includes('Game-Key Card'));
        if (isBothSwitch2Gkc) {
          return true;
        }
        const echoesTitleEdition = Boolean(
          uVarLower &&
          gTitleLower.includes(uVarLower) &&
          (v.canonical_title || v.c_raw_title || '')
            .toLowerCase()
            .includes(uVarLower),
        );
        if (echoesTitleEdition) {
          return true;
        }
        if (c4dUnlinkedIds.has(u.id)) {
          return true;
        }
        return false;
      });
      if (!surviving) continue;

      mergeUsersInto(u.id, surviving.id);
      delRelStmt.run(u.id);
      consolidatedSourceReleaseIds.push(u.id);
      consolidatedCount++;
    }
  }

  return { consolidatedCount, consolidatedSourceReleaseIds };
}

function applyApprovedDeletionsAndOrphanCleanup(db: Database.Database): {
  od2DeletedIds: string[];
  od3DeletedIds: string[];
  od3PreservedIds: string[];
  stepGhDeletedIds: string[];
  untrackedUnverifiedDeletedCount: number;
  untrackedUnverifiedWithRomDeletedCount: number;
  orphanGamesDeletedCount: number;
} {
  const od2DeletedIds: string[] = [];
  const od3DeletedIds: string[] = [];
  const od3PreservedIds: string[] = [];
  const stepGhDeletedIds: string[] = [];

  const checkExistsStmt = db.prepare(
    `SELECT id, canonical_release_id FROM game_releases WHERE id = ?`,
  );
  const delUgrByRelStmt = db.prepare(
    `DELETE FROM user_game_releases WHERE release_id = ?`,
  );
  const delRelStmt = db.prepare(`DELETE FROM game_releases WHERE id = ?`);

  for (const rid of OD2_RELEASE_IDS) {
    const row = checkExistsStmt.get(rid) as { id: string } | undefined;
    if (row) {
      delUgrByRelStmt.run(rid);
      delRelStmt.run(rid);
      od2DeletedIds.push(rid);
    }
  }

  for (const rid of OD3_UNCONDITIONAL_RELEASE_IDS) {
    const row = checkExistsStmt.get(rid) as { id: string } | undefined;
    if (row) {
      delUgrByRelStmt.run(rid);
      delRelStmt.run(rid);
      od3DeletedIds.push(rid);
    }
  }

  for (const rid of OD3_CONDITIONAL_RELEASE_IDS) {
    const row = checkExistsStmt.get(rid) as
      { id: string; canonical_release_id: number | null } | undefined;
    if (!row) continue;
    if (row.canonical_release_id === null) {
      delUgrByRelStmt.run(rid);
      delRelStmt.run(rid);
      od3DeletedIds.push(rid);
    } else {
      od3PreservedIds.push(rid);
    }
  }

  for (const rid of STEP_GH_APPROVED_DELETE_RELEASE_IDS) {
    const row = checkExistsStmt.get(rid) as
      { id: string; canonical_release_id: number | null } | undefined;
    if (!row) continue;
    if (row.canonical_release_id === null) {
      delUgrByRelStmt.run(rid);
      delRelStmt.run(rid);
      stepGhDeletedIds.push(rid);
    }
  }

  const withRomCntRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM game_releases gr
       WHERE gr.canonical_release_id IS NULL
         AND gr.rom_name IS NOT NULL
         AND TRIM(gr.rom_name) != ''
         AND NOT EXISTS (
           SELECT 1 FROM user_game_releases ugr
           WHERE ugr.release_id = gr.id
             AND (ugr.ownership_status > 0 OR ugr.has_media = 1 OR ugr.has_case = 1 OR ugr.has_manual = 1)
         )`,
    )
    .get() as { cnt: number };

  db.prepare(
    `DELETE FROM user_game_releases
     WHERE (ownership_status = 0 OR ownership_status IS NULL)
       AND has_media = 0
       AND has_case = 0
       AND has_manual = 0
       AND release_id IN (
         SELECT id FROM game_releases WHERE canonical_release_id IS NULL
       )
       AND NOT EXISTS (
         SELECT 1 FROM user_game_releases u2
         WHERE u2.release_id = user_game_releases.release_id
           AND (u2.ownership_status > 0 OR u2.has_media = 1 OR u2.has_case = 1 OR u2.has_manual = 1)
       )`,
  ).run();

  const delUntrackedRes = db
    .prepare(
      `DELETE FROM game_releases
       WHERE canonical_release_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM user_game_releases ugr
           WHERE ugr.release_id = game_releases.id
             AND (ugr.ownership_status > 0 OR ugr.has_media = 1 OR ugr.has_case = 1 OR ugr.has_manual = 1)
         )`,
    )
    .run();

  const delOrphanGamesRes = db
    .prepare(
      `DELETE FROM games
       WHERE NOT EXISTS (SELECT 1 FROM game_releases gr WHERE gr.game_id = games.stable_id)
         AND NOT EXISTS (SELECT 1 FROM user_games ug WHERE ug.game_id = games.stable_id)
         AND NOT EXISTS (
           SELECT 1 FROM journal_entries je
           JOIN game_releases gr ON gr.id = je.release_id
           WHERE gr.game_id = games.stable_id
         )
         AND NOT EXISTS (SELECT 1 FROM toy_game_compatibility tgc WHERE tgc.game_stable_id = games.stable_id)
         AND NOT EXISTS (SELECT 1 FROM games child WHERE child.bundle_parent_id = games.stable_id)`,
    )
    .run();

  return {
    od2DeletedIds,
    od3DeletedIds,
    od3PreservedIds,
    stepGhDeletedIds,
    untrackedUnverifiedDeletedCount: delUntrackedRes.changes,
    untrackedUnverifiedWithRomDeletedCount: withRomCntRow.cnt,
    orphanGamesDeletedCount: delOrphanGamesRes.changes,
  };
}

function applySharedTrackingRulesAndDirtyFlags(db: Database.Database): number {
  const rules = db
    .prepare(
      `SELECT r.user_id, r.rule_type, r.match_value, r.target_status, r.region_scope, r.is_ignored,
              COALESCE(u.home_region, 'USA') AS home_region,
              COALESCE(u.auto_seek_release_scope, 'one_per_game') AS auto_seek_release_scope
       FROM users u
       JOIN user_tracking_rules r ON r.user_id = u.id
       WHERE u.id > 0 AND r.rule_type IN ('series', 'platform')`,
    )
    .all() as TrackingRuleDefinition[];

  let inserted = 0;
  if (rules.length > 0) {
    const platNameById = new Map<number, string>();
    const plats = db
      .prepare(
        `SELECT id, COALESCE(display_name, name) AS dname FROM platforms`,
      )
      .all() as Array<{ id: number; dname: string }>;
    for (const p of plats) {
      platNameById.set(p.id, p.dname);
    }

    const games = db
      .prepare(
        `SELECT stable_id, id, title, platform_id, igdb_id, collections, franchises,
                canonical_series, metadata_json, bundle_parent_id, version_parent_igdb_id,
                version_title
         FROM games`,
      )
      .all() as GameRow[];
    const relsByGame = new Map<number, TrackingRuleCandidateRelease[]>();
    const allRels = db
      .prepare(
        `SELECT id, game_id, region, variants, rom_name, rom_crc, serial_code, notes, canonical_release_id, verified_source
         FROM game_releases`,
      )
      .all() as Array<{
      id: string;
      game_id: number;
      region: string | null;
      variants: string | null;
      rom_name: string | null;
      rom_crc: string | null;
      serial_code: string | null;
      notes: string | null;
      canonical_release_id: number | null;
      verified_source: string | null;
    }>;
    for (const r of allRels) {
      const list = relsByGame.get(r.game_id) || [];
      list.push({
        id: r.id,
        region: r.region,
        variants: r.variants,
        romName: r.rom_name,
        romCrc: r.rom_crc,
        serialCode: r.serial_code,
        notes: r.notes,
        canonicalReleaseId: r.canonical_release_id,
        verifiedSource: r.verified_source,
      });
      relsByGame.set(r.game_id, list);
    }

    const pendingPairs = games.flatMap((g) => {
      const releases = relsByGame.get(g.stable_id) || [];
      if (releases.length === 0) return [];
      const fallbackPlat = platNameById.get(g.platform_id) ?? null;
      return selectTrackingRuleTargetsForGame(
        {
          stableId: g.stable_id,
          platformId: g.platform_id,
          igdbId: g.igdb_id,
          canonicalSeries: g.canonical_series,
          seriesTrackable: isSeriesTrackableForRule(g),
          title: g.title,
          platformName: fallbackPlat,
          gameSlug: g.id || String(g.stable_id),
          existingReleaseIds: releases.map((r) => r.id),
          isExistingCatalogGame: true,
          releases,
        },
        rules,
        fallbackPlat,
      );
    });

    const userIds = Array.from(new Set(pendingPairs.map((p) => p.userId)));
    const upsertStmt = db.prepare(
      `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media)
       VALUES (?, ?, ?, 0)
       ON CONFLICT(user_id, release_id) DO UPDATE SET
         ownership_status = excluded.ownership_status
       WHERE user_game_releases.ownership_status = 0`,
    );

    for (const uid of userIds) {
      const userPairs = pendingPairs.filter((p) => p.userId === uid);
      const existingRows = db
        .prepare(
          `SELECT release_id, ownership_status FROM user_game_releases WHERE user_id = ?`,
        )
        .all(uid) as Array<{ release_id: string; ownership_status: number }>;
      const existingStatusByRel = new Map<string, number>(
        existingRows.map((r) => [r.release_id, r.ownership_status]),
      );
      const trackedGames = db
        .prepare(
          `SELECT DISTINCT g.stable_id, g.platform_id, g.title, g.igdb_id
           FROM user_game_releases ugr
           JOIN game_releases gr ON gr.id = ugr.release_id
           JOIN games g ON g.stable_id = gr.game_id
           WHERE ugr.user_id = ? AND ugr.ownership_status > 0`,
        )
        .all(uid) as Array<{
        stable_id: number;
        platform_id: number;
        title: string;
        igdb_id: number | null;
      }>;

      const queuedOnePerGame = new Set<number>();
      const queuedUniqueMediaSlots = new Set<string>();
      const slotMapCacheByGame = new Map<number, Map<string, string>>();
      for (const p of userPairs) {
        const siblingPid = getHardwareRevisionSiblingPlatformId(p.platformId);
        const normItemTitle = normalizeTitleForMatching(p.itemTitle);
        const alreadyEquivalent = trackedGames.some((owned) => {
          if (owned.stable_id === p.gameStableId) return false;
          const sameOrSibling =
            owned.platform_id === p.platformId ||
            (siblingPid !== null && owned.platform_id === siblingPid);
          if (
            p.igdbId &&
            p.igdbId > 0 &&
            owned.igdb_id === p.igdbId &&
            sameOrSibling
          ) {
            return true;
          }
          return Boolean(
            sameOrSibling &&
            normItemTitle &&
            normalizeTitleForMatching(owned.title) === normItemTitle,
          );
        });
        if (alreadyEquivalent) continue;

        if (p.releaseScope === 'one_per_game') {
          if (queuedOnePerGame.has(p.gameStableId)) continue;
          if (
            p.allGameReleaseIds.some(
              (rid) => (existingStatusByRel.get(rid) ?? 0) > 0,
            )
          ) {
            continue;
          }
          queuedOnePerGame.add(p.gameStableId);
        } else if (p.releaseScope === 'unique_media') {
          const slotUniqueKey = `${p.gameStableId}::${p.mediaSlotKey ?? p.releaseId}`;
          if (queuedUniqueMediaSlots.has(slotUniqueKey)) continue;
          let slotIds = p.siblingSlotReleaseIds;
          if (!slotIds) {
            const gameRels = relsByGame.get(p.gameStableId) || [];
            let sMap = slotMapCacheByGame.get(p.gameStableId);
            if (!sMap) {
              sMap = buildReleaseMediaSlotMap(gameRels);
              slotMapCacheByGame.set(p.gameStableId, sMap);
            }
            const tgtRel = gameRels.find((r) => r.id === p.releaseId);
            const tgtSlot = sMap.get(p.releaseId) ?? 'base';
            slotIds = tgtRel
              ? gameRels
                  .filter(
                    (r) =>
                      (sMap!.get(r.id) ?? 'base') === tgtSlot &&
                      ((!r.region && !tgtRel.region) ||
                        regionsOverlap(r.region, tgtRel.region)),
                  )
                  .map((r) => r.id)
              : [p.releaseId];
          }
          if (slotIds.some((rid) => (existingStatusByRel.get(rid) ?? 0) > 0)) {
            continue;
          }
          queuedUniqueMediaSlots.add(slotUniqueKey);
        } else {
          const st = existingStatusByRel.get(p.releaseId);
          if (st !== undefined && st !== 0) continue;
        }

        const res = upsertStmt.run(uid, p.releaseId, p.targetStatus);
        inserted += res.changes;
      }
    }
  }

  const dirtyUpsert = db.prepare(
    `INSERT INTO sync_state (key, value, updated_at)
     VALUES (?, ?, '2026-12-01 00:00:00')
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at
     WHERE sync_state.value IS NOT excluded.value`,
  );
  dirtyUpsert.run('db_dirty', '1');
  dirtyUpsert.run('canonical_releases_dirty', '1');
  dirtyUpsert.run('catalog_chunks_dirty', '1');
  dirtyUpsert.run('serialstation_cursor_offset', '0');
  dirtyUpsert.run('maintenance_pause_crons', '0');
  return inserted;
}

function rowValuesDiffer(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  cols: string[],
): boolean {
  for (const col of cols) {
    const va = a[col] === undefined ? null : a[col];
    const vb = b[col] === undefined ? null : b[col];
    if (va !== vb) return true;
  }
  return false;
}

function buildUpdateSetClause(
  row: Record<string, unknown>,
  cols: string[],
): string {
  return cols.map((col) => `${col} = ${escapeSql(row[col])}`).join(', ');
}

function buildInsertStatement(
  table: string,
  row: Record<string, unknown>,
  cols: string[],
): string {
  return `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => escapeSql(row[c])).join(', ')});`;
}

function buildPkDiffSql(
  baselineDb: Database.Database,
  stagedDb: Database.Database,
): string {
  const lines: string[] = [
    '-- Stage 2 PK-diff remediation SQL (generated deterministically against remote_baseline.db)',
    `-- Generated at: ${new Date().toISOString()}`,
    '',
  ];

  // Helper to load rows keyed by single PK or composite key
  const loadKeyed = <T extends Record<string, unknown>>(
    db: Database.Database,
    table: string,
    keyFn: (r: T) => string,
    orderCol: string,
  ): { cols: string[]; map: Map<string, T> } => {
    const cols = getColumnNames(db, table);
    const map = new Map<string, T>();
    const rows = db
      .prepare(`SELECT ${cols.join(', ')} FROM ${table} ORDER BY ${orderCol}`)
      .all() as T[];
    for (const r of rows) {
      map.set(keyFn(r), r);
    }
    return { cols, map };
  };

  const jeBase = loadKeyed(
    baselineDb,
    'journal_entries',
    (r) => String(r['id']),
    'id ASC',
  );
  const jeStg = loadKeyed(
    stagedDb,
    'journal_entries',
    (r) => String(r['id']),
    'id ASC',
  );

  const ugrBase = loadKeyed(
    baselineDb,
    'user_game_releases',
    (r) => `${r['user_id']}::${r['release_id']}`,
    'user_id ASC, release_id ASC',
  );
  const ugrStg = loadKeyed(
    stagedDb,
    'user_game_releases',
    (r) => `${r['user_id']}::${r['release_id']}`,
    'user_id ASC, release_id ASC',
  );

  const ugBase = loadKeyed(
    baselineDb,
    'user_games',
    (r) => `${r['user_id']}::${r['game_id']}`,
    'user_id ASC, game_id ASC',
  );
  const ugStg = loadKeyed(
    stagedDb,
    'user_games',
    (r) => `${r['user_id']}::${r['game_id']}`,
    'user_id ASC, game_id ASC',
  );

  const grBase = loadKeyed(
    baselineDb,
    'game_releases',
    (r) => String(r['id']),
    'id ASC',
  );
  const grStg = loadKeyed(
    stagedDb,
    'game_releases',
    (r) => String(r['id']),
    'id ASC',
  );

  const gBase = loadKeyed(
    baselineDb,
    'games',
    (r) => String(r['stable_id']),
    'stable_id ASC',
  );
  const gStg = loadKeyed(
    stagedDb,
    'games',
    (r) => String(r['stable_id']),
    'stable_id ASC',
  );

  const crBase = loadKeyed(
    baselineDb,
    'canonical_releases',
    (r) => String(r['id']),
    'id ASC',
  );
  const crStg = loadKeyed(
    stagedDb,
    'canonical_releases',
    (r) => String(r['id']),
    'id ASC',
  );

  const ssBase = loadKeyed(
    baselineDb,
    'sync_state',
    (r) => String(r['key']),
    'key ASC',
  );
  const ssStg = loadKeyed(
    stagedDb,
    'sync_state',
    (r) => String(r['key']),
    'key ASC',
  );

  // 1. journal_entries
  lines.push('-- 1. Journal entry updates');
  const jeChanged: Array<{
    id: number;
    base: Record<string, unknown>;
    stg: Record<string, unknown>;
  }> = [];
  for (const [k, stgRow] of jeStg.map.entries()) {
    const baseRow = jeBase.map.get(k);
    if (baseRow && rowValuesDiffer(baseRow, stgRow, jeStg.cols)) {
      jeChanged.push({
        id: Number(k),
        base: baseRow,
        stg: stgRow,
      });
    }
  }
  for (const item of jeChanged) {
    const nonPkCols = jeStg.cols.filter((c) => c !== 'id');
    lines.push(
      `UPDATE journal_entries SET ${buildUpdateSetClause(item.stg, nonPkCols)} WHERE id = ${item.id};`,
    );
  }

  // 2. Delete removed user_game_releases and user_games before removing game_releases / games
  lines.push('-- 2. Delete removed user tracking rows');
  for (const [k, baseRow] of ugrBase.map.entries()) {
    if (!ugrStg.map.has(k)) {
      lines.push(
        `DELETE FROM user_game_releases WHERE user_id = ${Number(baseRow['user_id'])} AND release_id = ${escapeSql(baseRow['release_id'])};`,
      );
    }
  }
  for (const [k, baseRow] of ugBase.map.entries()) {
    if (!ugStg.map.has(k)) {
      lines.push(
        `DELETE FROM user_games WHERE user_id = ${Number(baseRow['user_id'])} AND game_id = ${Number(baseRow['game_id'])};`,
      );
    }
  }

  // 3. Delete removed game_releases (clears any FK refs to canonical_releases/games before their deletes)
  lines.push('-- 3. Delete removed and untracked unverified game_releases');
  for (const [k] of grBase.map.entries()) {
    if (!grStg.map.has(k)) {
      lines.push(`DELETE FROM game_releases WHERE id = ${escapeSql(k)};`);
    }
  }

  // 4. Pre-clear game_releases whose canonical_release_id or rom_crc changes (or becomes NULL) to prevent FK/UNIQUE conflicts
  lines.push(
    '-- 4. Unlink / pre-clear modified game_releases before canonical mutations',
  );
  const grChanged: Array<{
    id: string;
    base: Record<string, unknown>;
    stg: Record<string, unknown>;
  }> = [];
  for (const [k, stgRow] of grStg.map.entries()) {
    const baseRow = grBase.map.get(k);
    if (baseRow && rowValuesDiffer(baseRow, stgRow, grStg.cols)) {
      grChanged.push({ id: k, base: baseRow, stg: stgRow });
    }
  }
  const grPreClearedIds = new Set<string>();
  for (const item of grChanged) {
    const canonChanged =
      (item.base['canonical_release_id'] ?? null) !==
      (item.stg['canonical_release_id'] ?? null);
    const crcChanged =
      String(item.base['rom_crc'] ?? '').toUpperCase() !==
      String(item.stg['rom_crc'] ?? '').toUpperCase();
    const baseCanonMissingInStaged =
      item.base['canonical_release_id'] != null &&
      !crStg.map.has(String(item.base['canonical_release_id']));
    if (canonChanged || crcChanged || baseCanonMissingInStaged) {
      grPreClearedIds.add(item.id);
      if (
        item.base['canonical_release_id'] != null ||
        item.base['rom_crc'] != null
      ) {
        lines.push(
          `UPDATE game_releases SET canonical_release_id = NULL, rom_crc = NULL WHERE id = ${escapeSql(item.id)};`,
        );
      }
    }
  }

  // 5. Delete orphan 0-release games
  lines.push('-- 5. Delete orphan 0-release games');
  for (const [k] of gBase.map.entries()) {
    if (!gStg.map.has(k)) {
      lines.push(`DELETE FROM games WHERE stable_id = ${Number(k)};`);
    }
  }

  // 6. Delete obsolete / consolidated canonical_releases
  lines.push('-- 6. Delete obsolete and consolidated canonical_releases');
  for (const [k] of crBase.map.entries()) {
    if (!crStg.map.has(k)) {
      lines.push(`DELETE FROM canonical_releases WHERE id = ${Number(k)};`);
    }
  }

  // 7. canonical_releases collision-clear, updates, and inserts
  lines.push('-- 7. Update and insert canonical_releases');
  const crChanged: Array<{
    id: number;
    base: Record<string, unknown>;
    stg: Record<string, unknown>;
  }> = [];
  for (const [k, stgRow] of crStg.map.entries()) {
    const baseRow = crBase.map.get(k);
    if (baseRow && rowValuesDiffer(baseRow, stgRow, crStg.cols)) {
      crChanged.push({ id: Number(k), base: baseRow, stg: stgRow });
    }
  }
  const activeCrCrcOwners = new Map<string, number>();
  for (const [k, r] of crBase.map.entries()) {
    if (!crStg.map.has(k)) continue;
    const crc = String(r['rom_crc'] ?? '').toUpperCase();
    if (crc) {
      activeCrCrcOwners.set(`${r['platform_id']}::${crc}`, Number(k));
    }
  }
  const crNeedsCrcClear = new Set<number>();
  for (const item of crChanged) {
    const baseCrc = String(item.base['rom_crc'] ?? '').toUpperCase();
    const stgCrc = String(item.stg['rom_crc'] ?? '').toUpperCase();
    const platChanged = item.base['platform_id'] !== item.stg['platform_id'];
    if (stgCrc && (baseCrc !== stgCrc || platChanged)) {
      const targetKey = `${item.stg['platform_id']}::${stgCrc}`;
      const holder = activeCrCrcOwners.get(targetKey);
      if (holder !== undefined && holder !== item.id) {
        if (baseCrc) crNeedsCrcClear.add(item.id);
        crNeedsCrcClear.add(holder);
      }
    }
  }
  for (const id of crNeedsCrcClear) {
    lines.push(
      `UPDATE canonical_releases SET rom_crc = NULL WHERE id = ${id};`,
    );
  }
  const crNonPkCols = crStg.cols.filter((c) => c !== 'id');
  for (const item of crChanged) {
    lines.push(
      `UPDATE canonical_releases SET ${buildUpdateSetClause(item.stg, crNonPkCols)} WHERE id = ${item.id};`,
    );
  }
  for (const [k, stgRow] of crStg.map.entries()) {
    if (!crBase.map.has(k)) {
      lines.push(
        buildInsertStatement('canonical_releases', stgRow, crStg.cols),
      );
    }
  }

  // 8. games updates and inserts
  lines.push('-- 8. Update and insert games');
  const gNonPkCols = gStg.cols.filter((c) => c !== 'stable_id');
  for (const [k, stgRow] of gStg.map.entries()) {
    const baseRow = gBase.map.get(k);
    if (!baseRow) {
      lines.push(buildInsertStatement('games', stgRow, gStg.cols));
    } else if (rowValuesDiffer(baseRow, stgRow, gNonPkCols)) {
      lines.push(
        `UPDATE games SET ${buildUpdateSetClause(stgRow, gNonPkCols)} WHERE stable_id = ${Number(k)};`,
      );
    }
  }

  // 9. game_releases updates and inserts
  lines.push('-- 9. Apply final updates and inserts to game_releases');
  const grNonPkCols = grStg.cols.filter((c) => c !== 'id');
  for (const item of grChanged) {
    const touchedAnyNonClear = grNonPkCols.some((c) => {
      if (
        grPreClearedIds.has(item.id) &&
        (c === 'canonical_release_id' || c === 'rom_crc')
      ) {
        return item.stg[c] !== null && item.stg[c] !== undefined;
      }
      return (item.base[c] ?? null) !== (item.stg[c] ?? null);
    });
    if (!touchedAnyNonClear) continue;
    lines.push(
      `UPDATE game_releases SET ${buildUpdateSetClause(item.stg, grNonPkCols)} WHERE id = ${escapeSql(item.id)};`,
    );
  }
  for (const [k, stgRow] of grStg.map.entries()) {
    if (!grBase.map.has(k)) {
      lines.push(buildInsertStatement('game_releases', stgRow, grStg.cols));
    }
  }

  // 10. user_games & user_game_releases updates and inserts
  lines.push('-- 10. Upsert user tracking state');
  const ugNonPkCols = ugStg.cols.filter(
    (c) => c !== 'user_id' && c !== 'game_id',
  );
  for (const [k, stgRow] of ugStg.map.entries()) {
    const baseRow = ugBase.map.get(k);
    if (!baseRow) {
      lines.push(buildInsertStatement('user_games', stgRow, ugStg.cols));
    } else if (rowValuesDiffer(baseRow, stgRow, ugNonPkCols)) {
      lines.push(
        `UPDATE user_games SET ${buildUpdateSetClause(stgRow, ugNonPkCols)} WHERE user_id = ${Number(stgRow['user_id'])} AND game_id = ${Number(stgRow['game_id'])};`,
      );
    }
  }
  const ugrNonPkCols = ugrStg.cols.filter(
    (c) => c !== 'user_id' && c !== 'release_id',
  );
  for (const [k, stgRow] of ugrStg.map.entries()) {
    const baseRow = ugrBase.map.get(k);
    if (!baseRow) {
      lines.push(
        buildInsertStatement('user_game_releases', stgRow, ugrStg.cols),
      );
    } else if (rowValuesDiffer(baseRow, stgRow, ugrNonPkCols)) {
      lines.push(
        `UPDATE user_game_releases SET ${buildUpdateSetClause(stgRow, ugrNonPkCols)} WHERE user_id = ${Number(stgRow['user_id'])} AND release_id = ${escapeSql(stgRow['release_id'])};`,
      );
    }
  }

  // 11. sync_state dirty flags & updates
  lines.push('-- 11. Sync state updates');
  const ssNonPkCols = ssStg.cols.filter((c) => c !== 'key');
  for (const [k, stgRow] of ssStg.map.entries()) {
    const baseRow = ssBase.map.get(k);
    if (!baseRow) {
      lines.push(
        `INSERT INTO sync_state (key, value, updated_at) VALUES (${escapeSql(stgRow['key'])}, ${escapeSql(stgRow['value'])}, ${escapeSql(stgRow['updated_at'])}) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE sync_state.value IS NOT excluded.value;`,
      );
    } else if (rowValuesDiffer(baseRow, stgRow, ssNonPkCols)) {
      lines.push(
        `UPDATE sync_state SET ${buildUpdateSetClause(stgRow, ssNonPkCols)} WHERE key = ${escapeSql(k)};`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

function replayAndVerifySql(
  baselinePath: string,
  stagedDb: Database.Database,
  sqlText: string,
): boolean {
  const replayPath = path.join(
    os.tmpdir(),
    `stage2_replay_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.db`,
  );
  fs.copyFileSync(baselinePath, replayPath);
  const replayDb = new Database(replayPath);
  try {
    replayDb.pragma('foreign_keys = ON');
    replayDb.exec(sqlText);
    const fkViolations = replayDb.pragma('foreign_key_check') as unknown[];
    if (fkViolations.length > 0) {
      throw new Error(
        `Replay foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations.slice(0, 5))}`,
      );
    }

    const tablesToCheck: Array<{ name: string; order: string }> = [
      { name: 'canonical_releases', order: 'id ASC' },
      { name: 'games', order: 'stable_id ASC' },
      { name: 'game_releases', order: 'id ASC' },
      { name: 'user_game_releases', order: 'user_id ASC, release_id ASC' },
      { name: 'user_games', order: 'user_id ASC, game_id ASC' },
      { name: 'journal_entries', order: 'id ASC' },
    ];
    for (const t of tablesToCheck) {
      const cols = getColumnNames(stagedDb, t.name);
      const stgRows = stagedDb
        .prepare(`SELECT ${cols.join(', ')} FROM ${t.name} ORDER BY ${t.order}`)
        .all();
      const repRows = replayDb
        .prepare(`SELECT ${cols.join(', ')} FROM ${t.name} ORDER BY ${t.order}`)
        .all();
      if (stgRows.length !== repRows.length) {
        throw new Error(
          `Replay row count mismatch on ${t.name}: staged=${stgRows.length}, replayed=${repRows.length}`,
        );
      }
      for (let i = 0; i < stgRows.length; i++) {
        if (JSON.stringify(stgRows[i]) !== JSON.stringify(repRows[i])) {
          throw new Error(
            `Replay row mismatch on ${t.name} index ${i}: staged=${JSON.stringify(stgRows[i])}, replayed=${JSON.stringify(repRows[i])}`,
          );
        }
      }
    }
    return true;
  } finally {
    replayDb.close();
    if (fs.existsSync(replayPath)) {
      fs.rmSync(replayPath, { force: true });
    }
  }
}

export async function generateStage2Remediation(
  options: Stage2GeneratorOptions = {},
): Promise<Stage2Report> {
  const baselinePath = path.resolve(
    options.baselinePath ??
      path.join(PROJECT_ROOT, 'data', 'remote_baseline.db'),
  );
  const stagedPath = path.resolve(
    options.stagedPath ??
      path.join(PROJECT_ROOT, 'scripts', 'temp', 'stage2_staged.db'),
  );
  const sqlPath = path.resolve(
    options.sqlPath ??
      path.join(PROJECT_ROOT, 'scripts', 'temp', 'stage2_remediation.sql'),
  );
  const reportPath = path.resolve(
    options.reportPath ??
      path.join(PROJECT_ROOT, 'scripts', 'temp', 'stage2_report.json'),
  );
  const sourcesDir = path.resolve(
    options.sourcesDir ?? path.join(PROJECT_ROOT, 'data', 'sources'),
  );
  const datsDir = path.resolve(
    options.datsDir ?? path.join(PROJECT_ROOT, 'dats'),
  );
  const option2aSqlPath = path.resolve(
    options.option2aSqlPath ??
      path.join(
        PROJECT_ROOT,
        'migrations',
        'seed_undumped_physical_releases.sql',
      ),
  );

  if (!fs.existsSync(baselinePath)) {
    throw new Error(`Baseline DB not found: ${baselinePath}`);
  }
  if (path.resolve(baselinePath) === path.resolve(stagedPath)) {
    throw new Error('Refusing to stage in-place over remote_baseline.db.');
  }

  fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
  fs.mkdirSync(path.dirname(sqlPath), { recursive: true });
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.copyFileSync(baselinePath, stagedPath);

  const warnings: string[] = [];
  const baselineDb = new Database(baselinePath, { readonly: true });
  const stagedDb = new Database(stagedPath);

  try {
    stagedDb.pragma('foreign_keys = ON');

    // Step 1: Apply Option 2A seed SQL
    if (fs.existsSync(option2aSqlPath)) {
      stagedDb.exec(fs.readFileSync(option2aSqlPath, 'utf8'));
    }

    // Step 2: Sync all canonical sources without reconciling yet
    await syncCanonicalSources({
      db: stagedDb,
      sources: ['all'],
      sourcesDir,
      datsDir,
      skipReconcile: true,
      skipLinkNonDat: true,
    });

    // Step 3: Recompute normalized_title (C3) & consolidate duplicate canonical_releases (A1/A2/A4)
    const { recomputedCount, consolidatedCount } =
      recomputeAndConsolidateCanonicalReleases(stagedDb, warnings);

    // Step 4: Unlink #57049-3 + C4d existing-link re-validation
    const c4dUnlinked = runC4dUnlinkAndRomancingPrep(stagedDb);

    // Step 5: OD1 The Messenger split + journal swap
    const od1Applied = applyOd1TheMessengerFix(stagedDb);

    // Step 6: DAT + D9 reconciliation followed by non-DAT + C1 date disambiguation + #62096-1
    await reconcileGameReleasesWithCanonical(stagedDb, { dryRun: false });
    const linkedNonDatPostReconcile = linkNonDatAndKnownPostReconcile(
      stagedDb,
      sourcesDir,
    );
    const c4dUnlinkedSet = new Set(c4dUnlinked.map((u) => u.releaseId));
    const dupConsolidation = consolidateSameGameDuplicateReleases(
      stagedDb,
      c4dUnlinkedSet,
    );
    const consolidatedDuplicateReleasesCount =
      dupConsolidation.consolidatedCount;

    // Step 7: OD2, approved OD3, untracked unverified deletions, and orphan 0-release games cleanup
    const delStats = applyApprovedDeletionsAndOrphanCleanup(stagedDb);

    // Step 8: Shared D3 tracking rules (source-verified only) & sync_state dirty flags
    const d3InsertedUserReleasesCount =
      applySharedTrackingRulesAndDirtyFlags(stagedDb);

    // Audit remaining unverified releases
    const remainingTrackedRaw = stagedDb
      .prepare(
        `SELECT ugr.user_id AS userId,
                ugr.ownership_status AS ownershipStatus,
                ugr.has_media AS hasMedia,
                ugr.has_case AS hasCase,
                ugr.has_manual AS hasManual,
                gr.id AS releaseId,
                gr.game_id AS gameId,
                g.platform_id AS platformId,
                g.title AS gameTitle,
                gr.region AS region,
                gr.variants AS variants,
                gr.rom_name AS romName
         FROM user_game_releases ugr
         JOIN game_releases gr ON gr.id = ugr.release_id
         JOIN games g ON g.stable_id = gr.game_id
         WHERE gr.canonical_release_id IS NULL
           AND (ugr.ownership_status > 0 OR ugr.has_media = 1 OR ugr.has_case = 1 OR ugr.has_manual = 1)
         ORDER BY ugr.ownership_status ASC, g.platform_id ASC, gr.id ASC`,
      )
      .all() as Stage2TrackedUnverifiedRow[];

    const remainingUntrackedRow = stagedDb
      .prepare(
        `SELECT COUNT(*) AS cnt FROM game_releases WHERE canonical_release_id IS NULL`,
      )
      .get() as { cnt: number };

    const vitaStats = stagedDb
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN gr.canonical_release_id IS NOT NULL THEN 1 ELSE 0 END) AS verified
         FROM user_game_releases ugr
         JOIN game_releases gr ON gr.id = ugr.release_id
         JOIN games g ON g.stable_id = gr.game_id
         WHERE g.platform_id = 33
           AND ugr.ownership_status = 1`,
      )
      .get() as { total: number; verified: number | null };

    // Step 9: Emit PK-diff SQL and verify replay + cost guard dry-run
    const sqlText = buildPkDiffSql(baselineDb, stagedDb);
    fs.writeFileSync(sqlPath, sqlText, 'utf8');

    const replayVerified = replayAndVerifySql(baselinePath, stagedDb, sqlText);

    const allowReleaseRemoval = Array.from(
      new Set([
        ...delStats.od2DeletedIds,
        ...delStats.od3DeletedIds,
        ...delStats.stepGhDeletedIds,
        ...dupConsolidation.consolidatedSourceReleaseIds,
      ]),
    );
    const invResult = auditSqlDataInvariants(sqlPath, baselinePath, {
      allowReleaseStateRemoval: allowReleaseRemoval,
    });
    const costAudit = auditSqlCost(
      sqlPath,
      options.maxCostGuardWrites ?? 1_000_000,
      baselinePath,
    );

    const report: Stage2Report = {
      generatedAt: new Date().toISOString(),
      baselinePath,
      stagedPath,
      sqlPath,
      reportPath,
      c3RecomputedCount: recomputedCount,
      consolidatedDuplicateCanonicalsCount: consolidatedCount,
      c4dUnlinkedCount: c4dUnlinked.length,
      c4dUnlinked,
      od1Applied,
      linkedNonDatPostReconcile,
      consolidatedDuplicateReleasesCount,
      od2DeletedIds: delStats.od2DeletedIds,
      od3DeletedIds: delStats.od3DeletedIds,
      od3PreservedIds: delStats.od3PreservedIds,
      stepGhDeletedIds: delStats.stepGhDeletedIds,
      untrackedUnverifiedDeletedCount: delStats.untrackedUnverifiedDeletedCount,
      untrackedUnverifiedWithRomDeletedCount:
        delStats.untrackedUnverifiedWithRomDeletedCount,
      orphanGamesDeletedCount: delStats.orphanGamesDeletedCount,
      d3InsertedUserReleasesCount,
      remainingTrackedUnverifiedCount: remainingTrackedRaw.length,
      remainingTrackedUnverified: remainingTrackedRaw,
      remainingUntrackedUnverifiedCount: remainingUntrackedRow.cnt,
      vitaOwnedTotal: vitaStats.total,
      vitaOwnedVerified: vitaStats.verified ?? 0,
      replayVerified,
      costGuardDryRun: {
        passed:
          costAudit.isWithinBudget &&
          costAudit.unindexedScans.length === 0 &&
          invResult.passed,
        estimatedTotalWrites: costAudit.totalBillableWrites,
        statementCount: costAudit.statementCount,
        fullTableScans: costAudit.unindexedScans.length,
        invariantPassed: invResult.passed,
        invariantErrors: invResult.errors,
      },
      warnings,
    };

    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
    return report;
  } finally {
    baselineDb.close();
    stagedDb.close();
  }
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const opts: Stage2GeneratorOptions = {};
  for (const arg of args) {
    if (arg.startsWith('--baseline='))
      opts.baselinePath = arg.slice('--baseline='.length);
    else if (arg.startsWith('--staged='))
      opts.stagedPath = arg.slice('--staged='.length);
    else if (arg.startsWith('--sql='))
      opts.sqlPath = arg.slice('--sql='.length);
    else if (arg.startsWith('--report='))
      opts.reportPath = arg.slice('--report='.length);
    else if (arg.startsWith('--sources-dir='))
      opts.sourcesDir = arg.slice('--sources-dir='.length);
    else if (arg.startsWith('--dats-dir='))
      opts.datsDir = arg.slice('--dats-dir='.length);
    else if (arg.startsWith('--max-writes=')) {
      const n = Number(arg.slice('--max-writes='.length));
      if (Number.isFinite(n) && n > 0) opts.maxCostGuardWrites = n;
    }
  }

  const report = await generateStage2Remediation(opts);
  console.log(
    '\n===============================================================',
  );
  console.log('Stage 2 Remediation Summary');
  console.log(
    '===============================================================',
  );
  console.log(`- C3 normalized_title updates : ${report.c3RecomputedCount}`);
  console.log(
    `- Consolidated dup canonicals  : ${report.consolidatedDuplicateCanonicalsCount}`,
  );
  console.log(`- C4d unlinked releases        : ${report.c4dUnlinkedCount}`);
  console.log(
    `- OD1 applied                  : ${JSON.stringify(report.od1Applied)}`,
  );
  console.log(
    `- Linked non-DAT post-reconcile: ${report.linkedNonDatPostReconcile}`,
  );
  console.log(
    `- Consolidated dup releases    : ${report.consolidatedDuplicateReleasesCount}`,
  );
  console.log(
    `- OD2 deleted                  : ${report.od2DeletedIds.length} / ${OD2_RELEASE_IDS.length}`,
  );
  console.log(
    `- OD3 deleted                  : ${report.od3DeletedIds.join(', ') || '(none)'}`,
  );
  console.log(
    `- OD3 preserved (verified)     : ${report.od3PreservedIds.join(', ') || '(none)'}`,
  );
  console.log(
    `- Step G->H stubs deleted      : ${report.stepGhDeletedIds.join(', ') || '(none)'}`,
  );
  console.log(
    `- Untracked unverified deleted : ${report.untrackedUnverifiedDeletedCount} (with rom_name: ${report.untrackedUnverifiedWithRomDeletedCount})`,
  );
  console.log(
    `- Orphan 0-release games del   : ${report.orphanGamesDeletedCount}`,
  );
  console.log(
    `- D3 user tracking inserted    : ${report.d3InsertedUserReleasesCount}`,
  );
  console.log(
    `- Owned Vita carts verified    : ${report.vitaOwnedVerified} / ${report.vitaOwnedTotal}`,
  );
  console.log(
    `- Remaining tracked unverified : ${report.remainingTrackedUnverifiedCount}`,
  );
  console.log(`- Replay FK+parity verified    : ${report.replayVerified}`);
  console.log(
    `- Cost guard & invariants      : passed=${report.costGuardDryRun.passed}, writes=${report.costGuardDryRun.estimatedTotalWrites}, scans=${report.costGuardDryRun.fullTableScans}`,
  );
  console.log(`- Report written to            : ${report.reportPath}`);
  console.log(`- SQL written to               : ${report.sqlPath}`);
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectEntry) {
  runCli().catch((err) => {
    console.error('[Stage2Generator] Failed:', err);
    process.exit(1);
  });
}
