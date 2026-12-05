/**
 * SHARED SQL QUERIES
 *
 * These templates are used by both the Cloudflare Worker (D1) and the
 * Local API Server (better-sqlite3). Centralizing these prevents
 * logic drift between production and development environments.
 */

export { DEFAULT_USER_HOME_REGION } from './source_format';
import {
  DEFAULT_USER_HOME_REGION,
  DISC_ROLE_INDICATORS,
  extractDiscLabel,
  isCompilationDiscSubtitle,
  isRegionMatchingHome,
  isRegionOrLanguageOrDisc,
  isTrueEditionOrRevisionVariant,
} from './source_format.js';
import {
  normalizeInvertedArticle,
  normalizeTitleForMatching,
  parseSwitch2EditionTitle,
  stripStructuralStoreFraming,
} from './title_matching.js';
import {
  BOX_SET_DEFINITIONS,
  BOX_SET_DISC_LABELS,
  BOX_SET_ROM_GROUPING_MAP,
  BoxSetCompanionSpec,
  VOUCHER_BUNDLES_MISSING_IN_SOURCES,
  RETAIL_PACKIN_DISCS,
  STANDALONE_BONUS_DISC_LINKS,
  SUPERSEDED_RELEASE_PAIRS,
  findRetailPackInDisc,
  normalizeForLabelMatch,
  rewriteRedumpDiscLabelQuirk,
  shouldSuppressRedumpDiscVariant,
} from './special_labels.js';
import { hasVoucherOrCodeInBoxNote } from './tracking_rules.js';

/**
 * Builds the flat catalog list SQL query (`CatalogMediaRow`: 1 row per physical media unit in `game_releases`).
 * Flat rows keep R2 catalog chunks compact and enable O(1) user overlay merging; virtual Retail Release (SKU)
 * grouping happens in `groupCatalogMediaIntoReleases` on the frontend.
 */
const VERIFIED_CANONICAL_SOURCES_SQL =
  "'nintendo_revised', 'dat', 'nscollectors', 'nscollectors_upcoming', 'serialstation', 'ps5db', 'psvitadb', 'curated_physical', 'mame', 'neogeo_x', 'lgn', 'retail_catalog'";

export const CATALOG_CHUNK_SCHEMA_VERSION = 'v2';

export function buildGamesListQuery(userId?: number | null): string {
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?
       LEFT JOIN user_games ug ON ug.game_id = g.stable_id AND ug.user_id = ?`
    : '';

  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';
  const playStatusCol = userId ? 'COALESCE(ug.play_status, 0)' : '0';
  const queuedCol = userId ? 'COALESCE(ug.queued, 0)' : '0';

  return `
    SELECT COALESCE(r.id, g.id) as id,
           g.id as game_id,
           g.stable_id,
           COALESCE(r.canonical_title, g.title) as title,
           g.title as base_title,
           r.canonical_title as raw_title,
           g.series,
           g.canonical_series,
           r.release_date as release_date,
           g.platform_id,
           ${queuedCol} as queued,
           g.sort_index,
           COALESCE(r.image_url, g.image_url) as image_url,
           ${playStatusCol} as play_status,
           g.igdb_id,
           g.igdb_url,
           g.genres,
           g.collections,
           g.franchises,
           CASE
             WHEN g.metadata_json IS NULL THEN NULL
             WHEN g.metadata_json NOT LIKE '%alternative_names%' AND g.metadata_json NOT LIKE '%game_localizations%' AND g.metadata_json NOT LIKE '%constituent_games%' THEN NULL
             WHEN json_valid(g.metadata_json) THEN json_object(
               'alternative_names', json_extract(g.metadata_json, '$.alternative_names'),
               'game_localizations', json_extract(g.metadata_json, '$.game_localizations'),
               'constituent_games', json_extract(g.metadata_json, '$.constituent_games')
             )
             ELSE NULL
           END as metadata_json,
           g.barcode,
           g.bundle_parent_id,
           g.bundle_disc_number,
           COALESCE(bc.bundle_count, 0) as bundle_count,
           ${ownershipCol} as ownership_status,
           COALESCE(r.region, g.region) as region,
           r.variants,
           r.also_released_as,
           r.rom_name,
           r.rom_crc,
           ${hasMediaCol} as has_media,
           ${hasCaseCol} as has_case,
           ${hasManualCol} as has_manual,
           g.retail_price,
           g.retail_regular_price,
           g.retail_discount_pct,
           COALESCE(g.retail_on_sale, 0) as retail_on_sale,
           g.retail_store,
           g.retail_url,
           g.retail_updated_at,
           p.display_name as display_name,
           p.display_name as platform,
           p.brand as brand,
           p.launch_date as platform_launch_date,
           p.image_url as platform_logo,
           r.canonical_release_id,
           r.verified_source as source,
           r.serial_code as serial_code,
           CASE
             WHEN r.verified_source IN (${VERIFIED_CANONICAL_SOURCES_SQL}) OR r.rom_name IS NOT NULL THEN 1
             ELSE 0
           END as is_source_verified
    FROM games g 
    LEFT JOIN game_releases r ON g.stable_id = r.game_id
    ${userJoin}
    LEFT JOIN platforms p ON g.platform_id = p.id
    LEFT JOIN (
        SELECT bundle_parent_id, COUNT(*) as bundle_count 
        FROM games 
        WHERE bundle_parent_id IS NOT NULL 
        GROUP BY bundle_parent_id
    ) bc ON g.stable_id = bc.bundle_parent_id
    WHERE 1=1
  `;
}

export const GAMES_LIST_QUERY = buildGamesListQuery(null);

export const CATALOG_GAMES_CHUNK_SIZE = 3500;
export const CATALOG_GAMES_PER_CHUNK = 1500;

export const CATALOG_MAX_GAME_STABLE_ID_QUERY = `
  SELECT COALESCE(MAX(stable_id), 0) AS max_stable_id FROM games
`;

export const CATALOG_MAX_TOY_STABLE_ID_QUERY = `
  SELECT COALESCE(MAX(stable_id), 0) AS max_stable_id FROM toys
`;

export const GAMES_HAS_MANY_ROWS_QUERY = `
  SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM games LIMIT 501)
`;

/**
 * Resolves the inclusive upper `stable_id` bound for the next `LIMIT` games
 * after `stable_id > ?` using the primary key B-tree (`SEARCH games USING INTEGER PRIMARY KEY (rowid>?)`),
 * automatically skipping any deleted-ID gaps in 0 extra row reads.
 */
export const CATALOG_GAMES_CHUNK_BOUND_QUERY = `
  SELECT COALESCE(MAX(stable_id), 0) AS end_stable_id
  FROM (
    SELECT stable_id
    FROM games
    WHERE stable_id > ?
    ORDER BY stable_id ASC
    LIMIT ?
  )
`;

/**
 * Queries a deterministic, user-agnostic slice of the base games + releases catalog
 * bounded strictly by primary key (`g.stable_id > ? AND g.stable_id <= ?`) for
 * pre-processed R2 chunk generation and single-chunk fallback writes without OFFSET scans.
 */
export function buildCatalogGamesChunkQuery(): string {
  return `
    ${buildGamesListQuery(null)}
    AND g.stable_id > ?
    AND g.stable_id <= ?
    ORDER BY g.stable_id ASC, COALESCE(r.id, g.id) ASC
  `;
}

/**
 * Queries catalog games added after a daily R2 snapshot's `maxStableId`
 * (using the primary key index on `games.stable_id`).
 */
export function buildCatalogDeltaGamesQuery(userId?: number | null): string {
  return `
    ${buildGamesListQuery(userId)}
    AND g.stable_id > ?
  `;
}

export const USER_GAME_RELEASES_OVERLAY_QUERY = `
  SELECT release_id, ownership_status, has_media, has_case, has_manual
  FROM user_game_releases
  WHERE user_id = ?
    AND (
      ownership_status > 0
      OR has_media > 0
      OR has_case > 0
      OR has_manual > 0
    )
`;

export const USER_GAMES_OVERLAY_QUERY = `
  SELECT game_id, play_status, queued
  FROM user_games
  WHERE user_id = ?
    AND (play_status > 0 OR queued > 0)
`;

export const USER_TOYS_OVERLAY_QUERY = `
  SELECT toy_id, ownership_status
  FROM user_toys
  WHERE user_id = ?
    AND ownership_status > 0
`;

export const ACTIVE_GAMES_LIST_WHERE_CLAUSE = `
  AND (
    g.stable_id IN (
      SELECT r_act.game_id
      FROM user_game_releases ugr_act
      JOIN game_releases r_act ON r_act.id = ugr_act.release_id
      WHERE ugr_act.user_id = ?
        AND (
          ugr_act.ownership_status > 0
          OR ugr_act.has_media > 0
          OR ugr_act.has_case > 0
          OR ugr_act.has_manual > 0
        )
      UNION
      SELECT ug_act.game_id
      FROM user_games ug_act
      WHERE ug_act.user_id = ?
        AND (ug_act.play_status > 0 OR ug_act.queued > 0)
    )
    OR g.retail_on_sale = 1
    OR g.stable_id IN (
      SELECT r_up.game_id
      FROM game_releases r_up
      WHERE r_up.release_date >= DATE('now')
    )
    OR g.bundle_parent_id > 0
  )
  AND (
    COALESCE(ugr.ownership_status, 0) > 0
    OR COALESCE(ugr.has_media, 0) > 0
    OR COALESCE(ugr.has_case, 0) > 0
    OR COALESCE(ugr.has_manual, 0) > 0
    OR COALESCE(ug.play_status, 0) > 0
    OR COALESCE(ug.queued, 0) > 0
    OR COALESCE(g.retail_on_sale, 0) = 1
    OR (g.retail_price IS NOT NULL AND g.retail_price > 0)
    OR r.release_date >= DATE('now')
    OR g.bundle_parent_id IS NOT NULL
  )
`;

export const ACTIVE_GAMES_PUBLIC_WHERE_CLAUSE = `
  AND g.stable_id IN (
    SELECT g_sale.stable_id FROM games g_sale WHERE g_sale.retail_on_sale = 1
    UNION
    SELECT +r_up.game_id FROM game_releases r_up WHERE r_up.release_date >= DATE('now')
    UNION
    SELECT +g_bun.stable_id FROM games g_bun WHERE g_bun.bundle_parent_id > 0
  )
  AND (
    COALESCE(g.retail_on_sale, 0) = 1
    OR (g.retail_price IS NOT NULL AND g.retail_price > 0)
    OR r.release_date >= DATE('now')
    OR g.bundle_parent_id IS NOT NULL
  )
`;

export function buildGameDetailQuery(userId?: number | null): string {
  const candidateJoin = userId
    ? `LEFT JOIN user_game_releases ugr_sub ON ugr_sub.release_id = r2.id AND ugr_sub.user_id = ?`
    : '';
  const ownedOrderClause = userId
    ? 'COALESCE(ugr_sub.ownership_status, 0) DESC, '
    : '';

  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?
       LEFT JOIN user_games ug ON ug.game_id = g.stable_id AND ug.user_id = ?`
    : '';

  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';
  const playStatusCol = userId ? 'COALESCE(ug.play_status, 0)' : '0';
  const queuedCol = userId ? 'COALESCE(ug.queued, 0)' : '0';

  return `
     SELECT COALESCE(r.id, g.id) as id,
            g.id as game_id,
            g.stable_id,
            COALESCE(r.canonical_title, g.title) as title,
            g.title as base_title,
            r.canonical_title as raw_title,
            g.series,
            g.canonical_series,
            COALESCE(
              r.release_date,
              (SELECT r2.release_date FROM game_releases r2 WHERE r2.game_id = g.stable_id AND r2.release_date IS NOT NULL LIMIT 1)
            ) as release_date,
            g.platform_id,
            ${queuedCol} as queued,
            g.sort_index,
            COALESCE(r.image_url, g.image_url) as image_url,
            ${playStatusCol} as play_status,
            g.igdb_id,
            g.igdb_url,
            g.version_parent_igdb_id,
            g.version_title,
            g.summary,
            g.genres,
            g.collections,
            g.franchises,
            g.metadata_json,
            g.barcode,
            g.bundle_parent_id,
            g.bundle_disc_number,
            (SELECT COUNT(*) FROM games bc WHERE bc.bundle_parent_id = g.stable_id) as bundle_count,
            ${ownershipCol} as ownership_status,
            COALESCE(r.region, g.region) as region,
            r.variants,
            r.also_released_as,
            r.rom_name,
            r.rom_crc,
            ${hasMediaCol} as has_media,
            ${hasCaseCol} as has_case,
            ${hasManualCol} as has_manual,
            g.retail_price,
            g.retail_regular_price,
            g.retail_discount_pct,
            COALESCE(g.retail_on_sale, 0) as retail_on_sale,
            g.retail_store,
            g.retail_url,
            g.retail_updated_at,
            p.display_name as display_name,
            p.display_name as platform,
            p.brand as brand,
            p.launch_date as platform_launch_date,
            p.image_url as platform_logo,
            r.canonical_release_id,
            r.verified_source as source,
            r.serial_code as serial_code,
            CASE
              WHEN r.verified_source IN (${VERIFIED_CANONICAL_SOURCES_SQL}) OR r.rom_name IS NOT NULL THEN 1
              ELSE 0
            END as is_source_verified
     FROM games g 
     LEFT JOIN game_releases r ON r.id = COALESCE(
         (SELECT id FROM game_releases WHERE id = ? AND game_id = g.stable_id LIMIT 1),
         (SELECT r2.id
          FROM game_releases r2
          ${candidateJoin}
          WHERE r2.game_id = g.stable_id
          ORDER BY ${ownedOrderClause}(CASE WHEN r2.region = g.region THEN 0 ELSE 1 END) ASC, r2.id ASC
          LIMIT 1)
     )
     ${userJoin}
     LEFT JOIN platforms p ON g.platform_id = p.id
     WHERE g.stable_id = (
         SELECT stable_id FROM games WHERE stable_id = ?
         UNION ALL
         SELECT game_id FROM game_releases WHERE id = ?
         UNION ALL
         SELECT stable_id FROM games WHERE id = ?
         LIMIT 1
     )
  `;
}

export const GAME_DETAIL_QUERY = buildGameDetailQuery(null);

export function getGameDetailQueryParams(
  id: string,
  userId?: number | null,
  releaseId?: string | null,
): unknown[] {
  const trimmed = (id || '').trim();
  // Safe regex boundary: checks numeric `games.stable_id` parameter vs slug ID strings.
  const numericStableId = /^\d+$/.test(trimmed) ? Number(trimmed) : -1;
  const effectiveReleaseId = (releaseId || '').trim() || trimmed;
  if (userId) {
    return [
      effectiveReleaseId,
      userId,
      userId,
      userId,
      numericStableId,
      trimmed,
      trimmed,
    ];
  }
  return [effectiveReleaseId, numericStableId, trimmed, trimmed];
}

/**
 * Queries all individual physical media rows (`PhysicalMedia` / `game_releases`) belonging to a Platform Game
 * (`games.stable_id`), enriched with per-user `has_media`, `ownership_status`, `has_case`, and `has_manual`.
 */
export function buildGameReleasesByGameIdQuery(
  userId?: number | null,
  isAll?: boolean,
): string {
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?`
    : '';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';

  const orderClause = isAll
    ? `ORDER BY COALESCE(r.rom_name, r.id) ASC`
    : `ORDER BY
        CASE
          WHEN r.region IS ? THEN 0
          WHEN r.region = 'World' THEN 1
          WHEN r.region IS NULL THEN 2
          ELSE 3
        END ASC,
        r.variants ASC,
        COALESCE(r.rom_name, r.id) ASC`;

  return `
     SELECT r.id, r.game_id, r.region, r.variants, r.also_released_as, r.rom_name, r.rom_crc,
            ${hasMediaCol} as has_media,
            ${ownershipCol} as ownership_status,
            COALESCE(r.canonical_title, r.also_released_as) as title,
            COALESCE(
              r.release_date,
              (SELECT r2.release_date FROM game_releases r2 WHERE r2.game_id = r.game_id AND r2.release_date IS NOT NULL LIMIT 1)
            ) as release_date,
            r.image_url,
            ${hasCaseCol} as has_case,
            ${hasManualCol} as has_manual,
            r.canonical_release_id, r.verified_source as source,
            CASE
              WHEN r.verified_source IN (${VERIFIED_CANONICAL_SOURCES_SQL}) OR r.rom_name IS NOT NULL THEN 1
              ELSE 0
            END as is_source_verified,
            r.serial_code as serial_code, r.publisher as publisher, r.notes as comments
     FROM game_releases r
     ${userJoin}
     WHERE r.game_id = ?
     ${orderClause}
  `;
}

export const GAME_RELEASES_BY_GAME_ID_QUERY = buildGameReleasesByGameIdQuery(
  null,
  false,
);
export const GAME_ALL_RELEASES_BY_GAME_ID_QUERY =
  buildGameReleasesByGameIdQuery(null, true);

export function buildBundledGamesByParentQuery(userId?: number | null): string {
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?`
    : '';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';

  return `
    SELECT g.stable_id,
           g.id,
           g.title,
           g.platform_id,
           g.bundle_disc_number,
           COALESCE(r.rom_name, g.title) as rom_name,
           ${hasMediaCol} as has_media,
           p.display_name as platform_name,
           p.display_name as platform
    FROM games g
    LEFT JOIN game_releases r ON g.stable_id = r.game_id
    ${userJoin}
    LEFT JOIN platforms p ON g.platform_id = p.id
    WHERE g.bundle_parent_id = ?
    ORDER BY g.bundle_disc_number ASC, g.title ASC
`;
}

export const BUNDLED_GAMES_BY_PARENT_QUERY =
  buildBundledGamesByParentQuery(null);

export const PLATFORMS_LIST_QUERY = `
    SELECT p.* FROM platforms p
    WHERE p.id NOT IN (0, 51, 52, 53)
    ORDER BY p.launch_date IS NULL ASC, p.launch_date ASC, p.id ASC
`;

export function buildToysListQuery(userId?: number | null): string {
  const userJoin = userId
    ? `LEFT JOIN user_toys ut ON ut.toy_id = f.id AND ut.user_id = ?`
    : '';
  const ownershipCol = userId ? 'COALESCE(ut.ownership_status, 0)' : '0';

  return `
    SELECT f.*,
           COALESCE(f.retail_on_sale, 0) as retail_on_sale,
           ${ownershipCol} as ownership_status,
           fs.line as series_line,
           COALESCE(CASE WHEN f.line = 'Skylanders' THEN NULL ELSE f.series END, fs.name) as series_name,
           fs.sort_index as series_index
    FROM toys f
    ${userJoin}
    LEFT JOIN toy_series fs ON f.series_id = fs.id
  `;
}

export const TOYS_LIST_QUERY = buildToysListQuery(null);

export const TOYS_DELTA_LIST_QUERY = `
  ${buildToysListQuery(null)}
  WHERE f.stable_id > ?
`;

export function buildToyDetailQuery(userId?: number | null): string {
  const userJoin = userId
    ? `LEFT JOIN user_toys ut ON ut.toy_id = f.id AND ut.user_id = ?`
    : '';
  const ownershipCol = userId ? 'COALESCE(ut.ownership_status, 0)' : '0';

  return `
    SELECT f.*,
           COALESCE(f.retail_on_sale, 0) as retail_on_sale,
           ${ownershipCol} as ownership_status,
           fs.line as series_line,
           COALESCE(CASE WHEN f.line = 'Skylanders' THEN NULL ELSE f.series END, fs.name) as series_name,
           fs.sort_index as series_index
    FROM toys f
    ${userJoin}
    LEFT JOIN toy_series fs ON f.series_id = fs.id
    WHERE f.id = ?
  `;
}

export const TOY_DETAIL_QUERY = buildToyDetailQuery(null);

export function buildCompatibleToysForGameQuery(
  userId?: number | null,
): string {
  const userJoin = userId
    ? `LEFT JOIN user_toys ut ON ut.toy_id = t.id AND ut.user_id = ?`
    : '';
  const ownershipCol = userId ? 'COALESCE(ut.ownership_status, 0)' : '0';

  return `
    SELECT t.stable_id,
           t.id,
           t.name,
           t.line,
           COALESCE(CASE WHEN t.line = 'Skylanders' THEN NULL ELSE t.series END, fs.name) as series_name,
           t.type,
           t.image_url,
           ${ownershipCol} as ownership_status,
           c.can_read,
           c.can_write,
           c.description
    FROM toy_game_compatibility c
    JOIN toys t ON t.stable_id = c.toy_stable_id
    LEFT JOIN toy_series fs ON t.series_id = fs.id
    ${userJoin}
    WHERE c.game_stable_id = ?
    ORDER BY fs.sort_index IS NULL ASC,
             fs.sort_index ASC,
             t.sort_index IS NULL ASC,
             t.sort_index ASC,
             t.name ASC
  `;
}

export function buildCompatibleGamesForToyQuery(
  userId?: number | null,
): string {
  const ownershipExpr = userId
    ? `COALESCE((
         SELECT ugr.ownership_status
         FROM game_releases r
         CROSS JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?
         WHERE r.game_id = g.stable_id
           AND COALESCE(ugr.ownership_status, 0) > 0
         ORDER BY CASE ugr.ownership_status
                    WHEN 1 THEN 1
                    WHEN 3 THEN 2
                    WHEN 4 THEN 3
                    WHEN 2 THEN 4
                    ELSE 5
                  END ASC
         LIMIT 1
       ), 0)`
    : '0';

  return `
    SELECT g.stable_id,
           g.id,
           g.title,
           g.platform_id,
           p.display_name as platform_name,
           g.image_url,
           ${ownershipExpr} as ownership_status,
           c.can_read,
           c.can_write,
           c.description
    FROM toy_game_compatibility c
    JOIN games g ON g.stable_id = c.game_stable_id
    LEFT JOIN platforms p ON g.platform_id = p.id
    WHERE c.toy_stable_id = ?
    ORDER BY p.launch_date IS NULL ASC,
             p.launch_date ASC,
             g.platform_id ASC,
             g.title ASC
  `;
}

/**
 * Common Sorters and Filters can also be added here if they share SQL syntax.
 */
export const GAMES_ORDER_BY = `
    ORDER BY p.launch_date IS NULL ASC,
             p.launch_date ASC, 
             g.platform_id ASC, 
             CASE WHEN COALESCE(g.canonical_series, g.title) COLLATE NOCASE LIKE 'the %' THEN SUBSTR(COALESCE(g.canonical_series, g.title), 5) WHEN COALESCE(g.canonical_series, g.title) COLLATE NOCASE LIKE 'a %' THEN SUBSTR(COALESCE(g.canonical_series, g.title), 3) ELSE COALESCE(g.canonical_series, g.title) END COLLATE NOCASE ASC, 
             r.release_date IS NULL ASC, r.release_date ASC, g.sort_index IS NULL ASC, g.sort_index ASC, 
             CASE WHEN g.title COLLATE NOCASE LIKE 'the %' THEN SUBSTR(g.title, 5) WHEN g.title COLLATE NOCASE LIKE 'a %' THEN SUBSTR(g.title, 3) ELSE g.title END COLLATE NOCASE ASC,
             CASE 
               WHEN r.variants IS NULL THEN 0 
               WHEN r.variants LIKE '%beta%' OR r.variants LIKE '%proto%' OR r.variants LIKE '%demo%' OR r.variants LIKE '%kiosk%' OR r.variants LIKE '%sample%' OR r.variants LIKE '%promo%' THEN 2 
               ELSE 1 
             END ASC,
             COALESCE(r.region, '') ASC,
             COALESCE(r.id, g.id) ASC
`;

/**
 * Checks if the filename contains a disc indicator (e.g. "Disc 1", "(Disco 2)", "(Disque 1)", "(Play Disc)").
 */
export function hasDiscIndicator(filename: string | null | undefined): boolean {
  if (!filename) {
    return false;
  }
  // Safe regex boundary: matches structured No-Intro/Redump disc tokens `(Disc N)` or delimited `Side A` markers without matching plain spaces before `Side` in game titles.
  const discRegex =
    /(?:[-_\s]*\(?((?:disc|disco|disque|disk)\s+[a-zA-Z0-9]+(?:\s+of\s+[0-9]+|\s*[/\\\\]\s*[0-9]+)?)\)?|(?:\(|[-_]\s*)(side\s+[a-zA-Z0-9]+(?:\s+of\s+[0-9]+|\s*[/\\\\]\s*[0-9]+)?)\)?)/i;
  if (discRegex.test(filename)) return true;

  // Safe regex boundary: matches bounded Japanese parenthetical disc-counting tokens `(Ichi)`..`(Go)` in DAT filenames.
  if (/[-_\s]*\((?:ichi|ni|san|yon|shi|go)\)/i.test(filename)) return true;

  // Safe regex boundary: non-nested `([^)]+)` scanner extracting DAT parenthetical tags for exact Set/helper lookup.
  const parentheticals = filename.match(/\(([^)]+)\)/g);
  if (parentheticals) {
    for (const m of parentheticals) {
      const inner = m.slice(1, -1).trim().toLowerCase();
      if (
        DISC_ROLE_INDICATORS.has(inner) ||
        isCompilationDiscSubtitle(inner, filename)
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Strips disc-specific markers, per-disc subtitles, and file extensions from a ROM filename.
 */
export function stripDiscIndicator(
  filename: string | null | undefined,
): string {
  if (!filename) {
    return '';
  }

  // Extract base name without file extension (if any)
  let base = filename;
  const lastDot = filename.lastIndexOf('.');
  if (lastDot !== -1) {
    const extCandidate = filename.slice(lastDot);
    // Safe regex boundary: fixed 1..5 alphanumeric ROM extension suffix after final dot.
    if (/^\.[a-zA-Z0-9]{1,5}$/.test(extCandidate)) {
      base = filename.slice(0, lastDot);
    }
  }

  const baseLower = base.toLowerCase();
  const hasNumberedDisc =
    // Safe regex boundary: matches structured No-Intro/Redump numbered disc or delimited side markers on bounded ROM basenames.
    /(?:[-_\s]*\(?((?:disc|disco|disque|disk)\s+[a-zA-Z0-9]+(?:\s+of\s+[0-9]+|\s*[/\\\\]\s*[0-9]+)?)\)?|(?:\(|[-_]\s*)(side\s+[a-zA-Z0-9]+(?:\s+of\s+[0-9]+|\s*[/\\\\]\s*[0-9]+)?)\)?)/i.test(
      base,
    ) ||
    // Safe regex boundary: matches bounded Japanese parenthetical disc-counting tokens `(Ichi)`..`(Go)`.
    /[-_\s]*\((?:ichi|ni|san|yon|shi|go)\)/i.test(base);

  // Normalize cross-region companion Disc 2s via the centralized Redump multi-disc quirk registry
  base = rewriteRedumpDiscLabelQuirk(base);

  // Regex to match and strip typical disc indicators (e.g. "Disc 1", "Disco 2", "Disque 1", "(Disc A)")
  // Safe regex boundary: strips bounded Redump/No-Intro disc or delimited side numbering tokens prior to grouping.
  base = base.replace(
    /(?:[-_\s]*\(?((?:disc|disco|disque|disk)\s+[a-zA-Z0-9]+(?:\s+of\s+[0-9]+|\s*[/\\\\]\s*[0-9]+)?)\)?|(?:\(|[-_]\s*)(side\s+[a-zA-Z0-9]+(?:\s+of\s+[0-9]+|\s*[/\\\\]\s*[0-9]+)?)\)?)/gi,
    '',
  );

  // Strip Japanese parenthetical counting indicators (e.g. "Ichi", "Ni" etc.)
  // Safe regex boundary: strips bounded Japanese parenthetical disc-counting tokens `(Ichi)`..`(Go)`.
  base = base.replace(/[-_\s]*\((?:ichi|ni|san|yon|shi|go)\)/gi, '');

  // Strip disc-role indicators and per-disc subtitles while preserving regions and true editions/revisions
  // Safe regex boundary: non-nested `([^)]+)` parenthetical walker delegating content classification to Set/helper checks.
  base = base.replace(/\s*\(([^)]+)\)/g, (match, innerRaw: string) => {
    const inner = innerRaw.trim();
    const innerLower = inner.toLowerCase();
    if (
      DISC_ROLE_INDICATORS.has(innerLower) ||
      isCompilationDiscSubtitle(innerLower, filename)
    ) {
      return '';
    }
    if (
      hasNumberedDisc &&
      !isRegionOrLanguageOrDisc(inner, filename) &&
      !isTrueEditionOrRevisionVariant(inner)
    ) {
      return '';
    }
    if (
      shouldSuppressRedumpDiscVariant(baseLower, hasNumberedDisc, innerLower)
    ) {
      return '';
    }
    return match;
  });

  // Normalize extra spaces and trim any trailing separator characters
  // Safe regex boundary: collapses whitespaceRuns after stripping parenthetical DAT tags.
  base = base.replace(/\s+/g, ' ').trim();
  // Safe regex boundary: strips single trailing separator character left after stripping disc markers.
  base = base.replace(/[-_]$/, '').trim();

  return base.toLowerCase();
}

/**
 * Returns a robust grouping key for ROMs to correctly handle multi-disc sets
 * while separating single-disc releases with different names/modifiers.
 */
export function getRomGroupingKey(filename: string | null | undefined): string {
  if (!filename) {
    return '';
  }
  const lastDot = filename.lastIndexOf('.');
  const base = lastDot !== -1 ? filename.slice(0, lastDot) : filename;
  const baseLower = base.toLowerCase();
  if (
    Object.prototype.hasOwnProperty.call(BOX_SET_ROM_GROUPING_MAP, baseLower)
  ) {
    return BOX_SET_ROM_GROUPING_MAP[baseLower];
  }
  if (hasDiscIndicator(filename)) {
    return `multi:${stripDiscIndicator(filename)}`;
  }
  // For single-disc releases, group only by exact filename (without extension)
  return `single:${baseLower}`;
}

export function buildTargetedCompanionByCrcQuery(
  userId?: number | null,
): string {
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?`
    : '';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';
  return `
    SELECT r.id, r.game_id, r.region, r.variants, r.also_released_as, r.rom_name, r.rom_crc,
           COALESCE(r.image_url, g.image_url) as image_url,
           ${hasMediaCol} as has_media, ${ownershipCol} as ownership_status, r.release_date,
           ${hasCaseCol} as has_case, ${hasManualCol} as has_manual,
           g.title as game_title, g.platform_id
    FROM game_releases r
    ${userJoin}
    JOIN games g ON r.game_id = g.stable_id
    WHERE r.rom_crc = ? AND r.id != ?
  `;
}

export const TARGETED_COMPANION_BY_CRC_QUERY =
  buildTargetedCompanionByCrcQuery(null);

export function buildTargetedCompanionByCrcBatchQuery(
  userId?: number | null,
  crcCount: number = 1,
): string {
  const safeCount = Math.max(1, Math.floor(crcCount));
  const placeholders = Array.from({ length: safeCount }, () => '?').join(', ');
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?`
    : '';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';
  return `
    SELECT r.id, r.game_id, r.region, r.variants, r.also_released_as, r.rom_name, r.rom_crc,
           COALESCE(r.image_url, g.image_url) as image_url,
           ${hasMediaCol} as has_media, ${ownershipCol} as ownership_status, r.release_date,
           ${hasCaseCol} as has_case, ${hasManualCol} as has_manual,
           g.title as game_title, g.platform_id
    FROM game_releases r
    ${userJoin}
    JOIN games g ON r.game_id = g.stable_id
    WHERE r.rom_crc IN (${placeholders}) AND r.rom_crc IS NOT NULL AND r.rom_crc != ''
  `;
}

export function buildTargetedCompanionByGameIdQuery(
  userId?: number | null,
): string {
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?`
    : '';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';
  return `
    SELECT r.id, r.game_id, r.region, r.variants, r.also_released_as, r.rom_name, r.rom_crc,
           COALESCE(r.image_url, g.image_url) as image_url,
           ${hasMediaCol} as has_media, ${ownershipCol} as ownership_status, r.release_date,
           ${hasCaseCol} as has_case, ${hasManualCol} as has_manual,
           g.title as game_title, g.platform_id
    FROM game_releases r
    ${userJoin}
    JOIN games g ON r.game_id = g.stable_id
    WHERE g.stable_id = ? AND r.rom_name IS NOT NULL
  `;
}

export const TARGETED_COMPANION_BY_GAME_ID_QUERY =
  buildTargetedCompanionByGameIdQuery(null);

export function buildTargetedCompanionByTitleQuery(
  userId?: number | null,
): string {
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?`
    : '';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';
  return `
    SELECT r.id, r.game_id, r.region, r.variants, r.also_released_as, r.rom_name, r.rom_crc,
           COALESCE(r.image_url, g.image_url) as image_url,
           ${hasMediaCol} as has_media, ${ownershipCol} as ownership_status, r.release_date,
           ${hasCaseCol} as has_case, ${hasManualCol} as has_manual,
           g.title as game_title, g.platform_id
    FROM game_releases r
    ${userJoin}
    JOIN games g ON r.game_id = g.stable_id
    WHERE g.platform_id = ? AND g.title = ? AND r.rom_name IS NOT NULL
  `;
}

export const TARGETED_COMPANION_BY_TITLE_QUERY =
  buildTargetedCompanionByTitleQuery(null);

export function buildTargetedCompanionByIgdbIdQuery(
  userId?: number | null,
): string {
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?`
    : '';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';
  return `
    SELECT r.id, r.game_id, r.region, r.variants, r.also_released_as, r.rom_name, r.rom_crc,
           COALESCE(r.image_url, g.image_url) as image_url,
           ${hasMediaCol} as has_media, ${ownershipCol} as ownership_status, r.release_date,
           ${hasCaseCol} as has_case, ${hasManualCol} as has_manual,
           g.title as game_title, g.platform_id,
           g.igdb_id as game_igdb_id,
           g.version_parent_igdb_id as game_version_parent_igdb_id,
           g.version_title as game_version_title,
           g.metadata_json as game_metadata_json
    FROM game_releases r
    ${userJoin}
    JOIN games g ON r.game_id = g.stable_id
    WHERE g.igdb_id = ? AND +g.platform_id = ?
  `;
}

export function buildTargetedCompanionByVersionParentQuery(
  userId?: number | null,
): string {
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?`
    : '';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';
  return `
    SELECT r.id, r.game_id, r.region, r.variants, r.also_released_as, r.rom_name, r.rom_crc,
           COALESCE(r.image_url, g.image_url) as image_url,
           ${hasMediaCol} as has_media, ${ownershipCol} as ownership_status, r.release_date,
           ${hasCaseCol} as has_case, ${hasManualCol} as has_manual,
           g.title as game_title, g.platform_id,
           g.igdb_id as game_igdb_id,
           g.version_parent_igdb_id as game_version_parent_igdb_id,
           g.version_title as game_version_title,
           g.metadata_json as game_metadata_json
    FROM game_releases r
    ${userJoin}
    JOIN games g ON r.game_id = g.stable_id
    WHERE g.version_parent_igdb_id = ? AND +g.platform_id = ?
  `;
}

export function buildVersionParentChildrenCompanionQuery(
  userId?: number | null,
  byCanonicalSeries = false,
): string {
  const userJoin = userId
    ? `LEFT JOIN user_game_releases ugr ON ugr.release_id = r.id AND ugr.user_id = ?`
    : '';
  const hasMediaCol = userId ? 'COALESCE(ugr.has_media, 0)' : '0';
  const ownershipCol = userId ? 'COALESCE(ugr.ownership_status, 0)' : '0';
  const hasCaseCol = userId ? 'COALESCE(ugr.has_case, 0)' : '0';
  const hasManualCol = userId ? 'COALESCE(ugr.has_manual, 0)' : '0';
  const scopeClause = byCanonicalSeries
    ? `g.canonical_series = ? AND +g.platform_id = ?`
    : `g.title >= ? COLLATE NOCASE AND g.title < ? COLLATE NOCASE AND +g.platform_id = ?`;
  return `
    SELECT r.id, r.game_id, r.region, r.variants, r.also_released_as, r.rom_name, r.rom_crc,
           COALESCE(r.image_url, g.image_url) as image_url,
           ${hasMediaCol} as has_media, ${ownershipCol} as ownership_status, r.release_date,
           ${hasCaseCol} as has_case, ${hasManualCol} as has_manual,
           g.title as game_title, g.platform_id,
           g.igdb_id as game_igdb_id,
           g.version_parent_igdb_id as game_version_parent_igdb_id,
           g.version_title as game_version_title,
           g.metadata_json as game_metadata_json
    FROM game_releases r
    ${userJoin}
    JOIN games g ON r.game_id = g.stable_id
    WHERE ${scopeClause}
      AND (
        g.version_parent_igdb_id IS NOT NULL
        OR g.metadata_json LIKE '%"version_parent_igdb_id":%'
      )
  `;
}

export const PLATFORM_RELEASES_FOR_COMPANION_QUERY = `
    SELECT r.id, r.game_id, r.region, r.variants, r.also_released_as, r.rom_name, r.rom_crc,
           COALESCE(r.image_url, g.image_url) as image_url,
           0 as has_media, 0 as ownership_status, r.release_date,
           0 as has_case, 0 as has_manual,
           g.title as game_title, g.platform_id
    FROM game_releases r
    JOIN games g ON r.game_id = g.stable_id
    WHERE g.platform_id = ? AND r.rom_name IS NOT NULL
    ORDER BY r.rom_name ASC
`;

/**
 * Returns any related game titles that should be queried for companion candidate releases
 * (e.g. standalone game titles for box sets, box set titles for standalone games, or Superseded pairs).
 */
export function getRelatedGameTitlesForCompanion(game: {
  stable_id?: number;
  title?: string;
  platform_id?: number;
  rom_name?: string | null;
}): string[] {
  if (!game || !game.platform_id) return [];
  const relatedTitles = new Set<string>();
  const romLower = (game.rom_name || '').toLowerCase();
  const normRomTitle = normalizeForLabelMatch(
    game.rom_name || game.title || '',
  );
  const normGameTitle = normalizeForLabelMatch(game.title || '');

  for (const pair of SUPERSEDED_RELEASE_PAIRS) {
    if (pair.platformId !== game.platform_id) continue;
    const isSuperset =
      (pair.supersetStableId !== undefined &&
        pair.supersetStableId === game.stable_id &&
        (!pair.supersetRomMarker ||
          romLower.includes(pair.supersetRomMarker))) ||
      normRomTitle === pair.supersetNormalizedTitle ||
      normGameTitle === pair.supersetNormalizedTitle;
    if (isSuperset) relatedTitles.add(pair.originalDisplayTitle);

    const isOriginal =
      (pair.originalStableId !== undefined &&
        pair.originalStableId === game.stable_id) ||
      normRomTitle === pair.originalNormalizedTitle ||
      normGameTitle === pair.originalNormalizedTitle;
    if (isOriginal) relatedTitles.add(pair.supersetDisplayTitle);
  }

  for (const boxSet of BOX_SET_DEFINITIONS) {
    if (boxSet.platformId !== game.platform_id) continue;
    if (normGameTitle === boxSet.boxSetNormTitle) {
      for (const disc of boxSet.discs) {
        relatedTitles.add(disc.standaloneDisplayTitle);
      }
    }
    const matchesDisc = boxSet.discs.some(
      (d) =>
        d.standaloneNormTitle === normGameTitle ||
        d.standaloneNormTitle === normRomTitle,
    );
    if (matchesDisc) {
      relatedTitles.add(boxSet.boxSetDisplayTitle);
    }
  }

  for (const link of STANDALONE_BONUS_DISC_LINKS) {
    if (link.platformId !== game.platform_id) continue;
    if (
      game.stable_id === link.bonusDiscStableId ||
      normGameTitle === link.bonusDiscNormTitle
    ) {
      relatedTitles.add(link.parentGameDisplayTitle);
    }
    if (
      game.stable_id === link.parentGameStableId ||
      normGameTitle === link.parentGameNormTitle
    ) {
      relatedTitles.add(link.bonusDiscDisplayTitle);
    }
  }

  for (const packIn of RETAIL_PACKIN_DISCS) {
    if (packIn.hostPlatformId !== game.platform_id) continue;
    if (normGameTitle === packIn.hostGameNormTitle) {
      relatedTitles.add(packIn.companionGameTitle);
    }
    if (normGameTitle === normalizeForLabelMatch(packIn.companionGameTitle)) {
      relatedTitles.add(packIn.hostGameDisplayTitle);
    }
  }

  return Array.from(relatedTitles);
}

/**
 * Returns any related game stable_ids that should be queried for companion candidate releases
 * (e.g. partner games in Superseded pairs such as Oblivion vs Oblivion GOTY).
 */
export function getRelatedGameIdsForCompanion(game: {
  stable_id?: number;
  title?: string;
  platform_id?: number;
  rom_name?: string | null;
}): number[] {
  if (!game || !game.platform_id) return [];
  const relatedStableIds = new Set<number>();
  const romLower = (game.rom_name || '').toLowerCase();
  const normRomTitle = normalizeForLabelMatch(
    game.rom_name || game.title || '',
  );
  const normGameTitle = normalizeForLabelMatch(game.title || '');

  for (const pair of SUPERSEDED_RELEASE_PAIRS) {
    if (pair.platformId !== game.platform_id) continue;

    const isSuperset =
      (!pair.supersetRomMarker || romLower.includes(pair.supersetRomMarker)) &&
      ((pair.supersetStableId !== undefined &&
        pair.supersetStableId === game.stable_id) ||
        normRomTitle === pair.supersetNormalizedTitle ||
        normGameTitle === pair.supersetNormalizedTitle);

    if (isSuperset && pair.originalStableId) {
      relatedStableIds.add(pair.originalStableId);
    }

    const isOriginal =
      (pair.originalStableId !== undefined &&
        pair.originalStableId === game.stable_id) ||
      normRomTitle === pair.originalNormalizedTitle ||
      normGameTitle === pair.originalNormalizedTitle;

    if (isOriginal && pair.supersetStableId) {
      relatedStableIds.add(pair.supersetStableId);
    }
  }

  for (const link of STANDALONE_BONUS_DISC_LINKS) {
    if (link.platformId !== game.platform_id) continue;
    if (
      game.stable_id === link.bonusDiscStableId ||
      normGameTitle === link.bonusDiscNormTitle
    ) {
      relatedStableIds.add(link.parentGameStableId);
    }
    if (
      game.stable_id === link.parentGameStableId ||
      normGameTitle === link.parentGameNormTitle
    ) {
      relatedStableIds.add(link.bonusDiscStableId);
    }
  }

  return Array.from(relatedStableIds);
}

/**
 * Checks if a game release row matches a box set disc specification.
 */
export function matchesBoxSetDiscSpec(
  rel: Record<string, unknown>,
  spec: BoxSetCompanionSpec,
): boolean {
  const rName = String(rel['rom_name'] || '');
  const rNameNorm = normalizeForLabelMatch(rName);
  const rNameLower = rName.toLowerCase();
  const alsoReleasedAs = String(rel['also_released_as'] || '');
  const alsoTokens = alsoReleasedAs
    .split(',')
    .map((s) => normalizeForLabelMatch(s))
    .filter(Boolean);

  if (
    spec.companionRomFilter &&
    !rNameLower.includes(spec.companionRomFilter.toLowerCase())
  ) {
    return false;
  }

  if (rNameNorm === spec.standaloneNormTitle) return true;
  if (alsoTokens.includes(spec.standaloneNormTitle)) return true;
  if (normalizeForLabelMatch(alsoReleasedAs) === spec.standaloneNormTitle)
    return true;

  return false;
}

export interface CompanionDiscCandidateRow {
  id: string;
  game_id: number;
  region: string | null;
  variants: string | null;
  also_released_as?: string | null;
  rom_name: string | null;
  rom_crc: string | null;
  image_url?: string | null;
  has_media: number;
  ownership_status: number;
  release_date: string | null;
  has_case?: number;
  has_manual?: number;
  game_title: string;
  platform_id: number;
  game_igdb_id?: number | null;
  game_version_parent_igdb_id?: number | null;
  game_version_title?: string | null;
  game_metadata_json?: string | null;
  disc_label?: string | null;
  is_companion_base_disc?: boolean;
  companion_game_id?: string;
  companion_stable_id?: number;
  companion_game_title?: string;
}

export interface SharedMediaReleaseLink {
  id: string;
  game_id?: number;
  stable_id?: number;
  title: string;
  region: string | null;
  variants: string | null;
  rom_name: string | null;
  image_url?: string | null;
  ownership_status: number;
  has_media: number;
}

function regionsOverlap(
  regionA: string | null | undefined,
  regionB: string | null | undefined,
): boolean {
  const tokensA = (regionA || '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const tokensB = (regionB || '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  if (tokensA.includes('world') || tokensB.includes('world')) return true;
  return tokensA.some((t) => tokensB.includes(t));
}

/**
 * Enriches a game detail response with:
 * 1. Per-disc labels (`disc_label`) on `game.releases`.
 * 2. Case 1 (When viewing a GOTY/expanded release or Box Set):
 *    Attaches matching regional companion discs from standalone releases (with their
 *    `has_media` and a link back to the standalone release) without altering `ownership_status`.
 * 3. Case 2 (When viewing a Superseded original release or a standalone game included in a Box Set):
 *    Attaches `shared_media_releases` linking forward to the GOTY/expanded release(s) or Box Set(s).
 * 4. Case 3 (When viewing a Physical Release that bundled companion games via digital vouchers):
 *    Attaches `voucher_notes` detailing the voucher companion contents without creating phantom entries.
 */
export function enrichGameDetailWithCompanionsAndVouchers(
  game: {
    id?: string;
    stable_id?: number;
    title?: string;
    base_title?: string | null;
    platform_id?: number;
    igdb_id?: number | string | null;
    version_parent_igdb_id?: number | null;
    version_title?: string | null;
    canonical_series?: string | null;
    metadata_json?: string | null;
    region?: string | null;
    variants?: string | null;
    rom_name?: string | null;
    releases?: Array<Record<string, unknown>>;
    shared_media_releases?: SharedMediaReleaseLink[];
    voucher_notes?: string[];
  },
  platformReleases: CompanionDiscCandidateRow[],
): void {
  if (!game || !game.releases) return;

  // 1. Attach human-readable disc_label and companion links to each release row
  for (const rel of game.releases) {
    const rName = (rel['rom_name'] as string | null) || null;
    // Safe regex boundary: strips deterministic ROM file extension before `BOX_SET_DISC_LABELS` lookup.
    const rNameWithoutExt = (rName || '')
      .replace(/\.(?:xiso\.iso|[a-z0-9]{2,4})$/i, '')
      .trim()
      .toLowerCase();
    const packIn = findRetailPackInDisc(rName || '');
    if (packIn) {
      rel['disc_label'] = packIn.discLabel;
      rel['companion_game_id'] = packIn.companionGameSlug;
      rel['companion_game_title'] = packIn.companionGameTitle;
    } else {
      rel['disc_label'] =
        (Object.prototype.hasOwnProperty.call(
          BOX_SET_DISC_LABELS,
          rNameWithoutExt,
        )
          ? BOX_SET_DISC_LABELS[rNameWithoutExt]
          : undefined) || extractDiscLabel(rName);
    }
  }

  const romLower = (game.rom_name || '').toLowerCase();
  const normRomTitle = normalizeForLabelMatch(
    game.rom_name || game.title || '',
  );
  const normGameTitle = normalizeForLabelMatch(game.title || '');
  const regTokens = (game.region || '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const scoreCandidate = (c: CompanionDiscCandidateRow): number => {
    let score = 0;
    if ((c.region || '').toLowerCase() === (game.region || '').toLowerCase()) {
      score += 100;
    } else if (
      (c.region || '')
        .toLowerCase()
        .split(',')
        .map((s) => s.trim())[0] === regTokens[0]
    ) {
      score += 50;
    }
    if (c.has_media === 1) score += 25;
    if (c.ownership_status === 1) score += 10;
    const cVar = (c.variants || '').toLowerCase();
    if (!cVar || cVar === 'superseded') score += 5;
    return score;
  };

  // 2. Check if this release is the Superset (GOTY/Expanded or 2-Disc Bonus Edition) side of a SupersededReleasePair (Case 1)
  for (const pair of SUPERSEDED_RELEASE_PAIRS) {
    if (pair.platformId !== game.platform_id) continue;

    const isSupersetMatch =
      (!pair.supersetRomMarker || romLower.includes(pair.supersetRomMarker)) &&
      ((pair.supersetStableId !== undefined &&
        pair.supersetStableId === game.stable_id) ||
        normRomTitle === pair.supersetNormalizedTitle ||
        normGameTitle === pair.supersetNormalizedTitle);

    if (!isSupersetMatch) continue;
    if (
      pair.excludedRegions?.some((ex) => regTokens.includes(ex)) ||
      !regTokens.some((r) => pair.applicableRegions.includes(r))
    ) {
      continue;
    }

    // Only prepend companion Disc 1 if this release group doesn't already contain a Disc 1
    // Safe regex boundary: checks closed parenthetical Disc-1 / Disco-1 / Disque-1 / Disk-1 ROM label.
    const alreadyHasDisc1 = game.releases.some((r) =>
      /\((?:disc|disco|disque|disk)\s+1\b/i.test(String(r['rom_name'] || '')),
    );
    if (alreadyHasDisc1) continue;

    // Find candidate original base game releases on the same platform
    const candidates = platformReleases.filter((cand) => {
      const candRomLower = (cand.rom_name || '').toLowerCase();
      // Safe regex boundary: skips closed non-retail beta/proto/demo/bonus ROM candidates when pairing companion Disc 1.
      if (
        /\b(beta|proto|prototype|demo|kiosk|sample|promo|taikenban|title update|bonus)\b/i.test(
          candRomLower,
        ) ||
        candRomLower.startsWith('tu_')
      ) {
        return false;
      }
      if (
        pair.supersetRomMarker &&
        candRomLower.includes(pair.supersetRomMarker)
      ) {
        return false;
      }
      if (
        pair.originalExcludeMarker &&
        candRomLower.includes(pair.originalExcludeMarker)
      ) {
        return false;
      }
      const candNorm = normalizeForLabelMatch(cand.rom_name || cand.game_title);
      if (candNorm !== pair.originalNormalizedTitle) return false;
      return regionsOverlap(game.region, cand.region);
    });

    if (candidates.length > 0) {
      candidates.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
      const bestBase = candidates[0];
      const bestGroupKey = getRomGroupingKey(bestBase.rom_name);
      const baseDiscs = bestGroupKey.startsWith('multi:')
        ? candidates
            .filter(
              (c) =>
                c.game_id === bestBase.game_id &&
                c.region === bestBase.region &&
                c.variants === bestBase.variants &&
                getRomGroupingKey(c.rom_name) === bestGroupKey,
            )
            .sort((a, b) => (a.rom_name || '').localeCompare(b.rom_name || ''))
        : [bestBase];

      if (pair.isBonusEdition) {
        const bonusDiscNum = baseDiscs.length + 1;
        for (const rel of game.releases) {
          if (!rel['disc_label']) {
            rel['disc_label'] = `Disc ${bonusDiscNum} (Bonus Disc)`;
          }
        }
      }

      for (let i = baseDiscs.length - 1; i >= 0; i--) {
        const d = baseDiscs[i];
        const discLabel =
          baseDiscs.length > 1
            ? `Disc ${i + 1} (Base Game)`
            : 'Disc 1 (Base Game)';
        game.releases.unshift({
          id: d.id,
          game_id: d.game_id,
          region: d.region,
          variants: d.variants,
          also_released_as: d.also_released_as,
          rom_name: d.rom_name,
          rom_crc: d.rom_crc,
          has_media: d.has_media,
          ownership_status: d.ownership_status,
          release_date: d.release_date,
          disc_label: discLabel,
          is_companion_base_disc: true,
          companion_game_id: d.id,
          companion_stable_id: d.game_id,
          companion_game_title: pair.originalDisplayTitle,
        });
      }
    }
  }

  // 3. Check if this release is a Multi-Game Box Set in BOX_SET_DEFINITIONS
  for (const boxSet of BOX_SET_DEFINITIONS) {
    if (boxSet.platformId !== game.platform_id) continue;
    if (normGameTitle !== boxSet.boxSetNormTitle) continue;

    for (const spec of boxSet.discs) {
      // First, label any concrete discs already inside game.releases
      for (const rel of game.releases) {
        if (matchesBoxSetDiscSpec(rel, spec)) {
          if (!rel['disc_label'] || rel['disc_label'] === 'Disc') {
            rel['disc_label'] = spec.discLabel;
          }
        }
      }

      // Find standalone game's best matching release in this region
      const candidates = platformReleases.filter((cand) => {
        if (cand.game_id === game.stable_id) return false;
        const candRomLower = (cand.rom_name || '').toLowerCase();
        // Safe regex boundary: excludes closed beta/proto/demo/bonus ROM files when resolving box-set standalone discs.
        if (
          /\b(beta|proto|prototype|demo|kiosk|sample|promo|taikenban|title update|bonus)\b/i.test(
            candRomLower,
          ) ||
          candRomLower.startsWith('tu_') ||
          candRomLower.includes('\\')
        ) {
          return false;
        }
        if (
          spec.companionRomFilter &&
          !candRomLower.includes(spec.companionRomFilter.toLowerCase())
        ) {
          return false;
        }
        const candGameNorm = normalizeForLabelMatch(cand.game_title);
        const candRomNorm = normalizeForLabelMatch(
          cand.rom_name || cand.game_title,
        );
        if (
          candGameNorm !== spec.standaloneNormTitle &&
          candRomNorm !== spec.standaloneNormTitle
        ) {
          return false;
        }
        return regionsOverlap(game.region, cand.region);
      });

      if (candidates.length === 0) continue;
      candidates.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
      const bestStandalone = candidates[0];

      if (spec.isVirtualCompanion) {
        // Avoid adding a virtual companion disc if a re-homed disc for that same standalone game is already in game.releases
        const alreadyPresent = game.releases.some((r) => {
          const rRomLower = String(r['rom_name'] || '').toLowerCase();
          if (
            spec.companionRomFilter &&
            !rRomLower.includes(spec.companionRomFilter.toLowerCase())
          ) {
            return false;
          }
          return (
            normalizeForLabelMatch(String(r['rom_name'] || '')) ===
            spec.standaloneNormTitle
          );
        });
        if (!alreadyPresent) {
          game.releases.push({
            id: bestStandalone.id,
            game_id: bestStandalone.game_id,
            region: bestStandalone.region,
            variants: bestStandalone.variants,
            also_released_as: bestStandalone.also_released_as,
            rom_name: bestStandalone.rom_name,
            rom_crc: bestStandalone.rom_crc,
            has_media: bestStandalone.has_media,
            ownership_status: bestStandalone.ownership_status,
            release_date: bestStandalone.release_date,
            disc_label: spec.discLabel,
            is_companion_base_disc: true,
            companion_game_id: bestStandalone.id,
            companion_stable_id: bestStandalone.game_id,
            companion_game_title: spec.standaloneDisplayTitle,
          });
        }
      } else {
        // For concrete discs already inside game.releases, attach a link to the standalone game release
        for (const rel of game.releases) {
          if (matchesBoxSetDiscSpec(rel, spec)) {
            rel['companion_game_id'] = bestStandalone.id;
            rel['companion_stable_id'] = bestStandalone.game_id;
            rel['companion_game_title'] = spec.standaloneDisplayTitle;
          }
        }
      }
    }
  }

  // Sort multi-disc sets sequentially by Disc number (Disc 1, Disc 2, Disc 3, ...)
  if (game.releases && game.releases.length > 1) {
    const extractDiscOrder = (rel: Record<string, unknown>): number => {
      const label = String(rel['disc_label'] || '');
      // Safe regex boundary: extracts numeric disc index from standardized `Disc N` / `Disco N` / `Disk N` UI labels.
      let m = label.match(/^(?:disc|disco|disque|disk)\s+(\d+)/i);
      if (m) return parseInt(m[1], 10);
      const rom = String(rel['rom_name'] || '');
      // Safe regex boundary: fallback disc number extraction from standardized Redump ROM `(Disc N)` tag.
      m = rom.match(/\b(?:disc|disco|disque|disk)\s*(\d+)/i);
      if (m) return parseInt(m[1], 10);
      return 99;
    };
    game.releases.sort(
      (a, b) =>
        extractDiscOrder(a) - extractDiscOrder(b) ||
        String(a['rom_name'] || '').localeCompare(String(b['rom_name'] || '')),
    );
  }

  // 4. Check if this release is the Superseded (Original) side of a SupersededReleasePair (Case 2)
  const sharedLinks: SharedMediaReleaseLink[] = [];
  for (const pair of SUPERSEDED_RELEASE_PAIRS) {
    if (pair.platformId !== game.platform_id) continue;

    const isOriginalMatch =
      ((pair.originalStableId !== undefined &&
        pair.originalStableId === game.stable_id) ||
        normRomTitle === pair.originalNormalizedTitle ||
        normGameTitle === pair.originalNormalizedTitle) &&
      (!pair.supersetRomMarker || !romLower.includes(pair.supersetRomMarker)) &&
      (!pair.originalExcludeMarker ||
        !romLower.includes(pair.originalExcludeMarker));

    if (!isOriginalMatch) continue;
    if (
      pair.excludedRegions?.some((ex) => regTokens.includes(ex)) ||
      !regTokens.some((r) => pair.applicableRegions.includes(r))
    ) {
      continue;
    }

    // Find all matching superseding (GOTY/expanded) releases on the platform that share this Disc 1
    const supersetMatches = platformReleases.filter((cand) => {
      if (cand.id === game.id) return false;
      const candRomLower = (cand.rom_name || '').toLowerCase();
      const candNorm = normalizeForLabelMatch(cand.rom_name || cand.game_title);
      const isSupersetCand =
        (pair.supersetStableId !== undefined &&
          cand.game_id === pair.supersetStableId &&
          (!pair.supersetRomMarker ||
            candRomLower.includes(pair.supersetRomMarker))) ||
        candNorm === pair.supersetNormalizedTitle ||
        (pair.supersetRomMarker &&
          candNorm === pair.originalNormalizedTitle &&
          candRomLower.includes(pair.supersetRomMarker));
      if (!isSupersetCand) return false;
      if (
        pair.excludedRegions?.some((ex) =>
          (cand.region || '').toLowerCase().includes(ex),
        )
      ) {
        return false;
      }
      return regionsOverlap(game.region, cand.region);
    });

    for (const sup of supersetMatches) {
      if (!sharedLinks.some((s) => s.id === sup.id)) {
        sharedLinks.push({
          id: sup.id,
          game_id: sup.game_id,
          stable_id: sup.game_id,
          title: pair.supersetDisplayTitle || sup.game_title,
          region: sup.region,
          variants: sup.variants,
          rom_name: sup.rom_name,
          image_url: sup.image_url ?? null,
          ownership_status: sup.ownership_status,
          has_media: sup.has_media,
        });
      }
    }
  }

  // 5. Check if this standalone game is included in any Multi-Game Box Set in BOX_SET_DEFINITIONS
  for (const boxSet of BOX_SET_DEFINITIONS) {
    if (boxSet.platformId !== game.platform_id) continue;
    if (normGameTitle === boxSet.boxSetNormTitle) continue;

    const matchingSpec = boxSet.discs.find(
      (d) =>
        d.standaloneNormTitle === normGameTitle ||
        d.standaloneNormTitle === normRomTitle,
    );
    if (!matchingSpec) continue;

    const boxSetMatches = platformReleases.filter((cand) => {
      if (cand.id === game.id) return false;
      if (normalizeForLabelMatch(cand.game_title) !== boxSet.boxSetNormTitle) {
        return false;
      }
      return regionsOverlap(game.region, cand.region);
    });

    if (boxSetMatches.length > 0) {
      // Group by (game_id, region) and prefer the disc row whose rom_name matches this standalone game
      const byRegion = new Map<string, CompanionDiscCandidateRow>();
      for (const cand of boxSetMatches) {
        const regKey = `${cand.game_id}::${(cand.region || '').toLowerCase()}`;
        const existing = byRegion.get(regKey);
        const candMatchesStandalone = matchesBoxSetDiscSpec(
          cand as unknown as Record<string, unknown>,
          matchingSpec,
        );
        if (!existing || candMatchesStandalone) {
          byRegion.set(regKey, cand);
        }
      }

      for (const boxCand of byRegion.values()) {
        if (!sharedLinks.some((s) => s.id === boxCand.id)) {
          sharedLinks.push({
            id: boxCand.id,
            game_id: boxCand.game_id,
            stable_id: boxCand.game_id,
            title: boxSet.boxSetDisplayTitle,
            region: boxCand.region,
            variants: boxCand.variants,
            rom_name: boxCand.rom_name,
            image_url: boxCand.image_url ?? null,
            ownership_status: boxCand.ownership_status,
            has_media: boxCand.has_media,
          });
        }
      }
    }
  }

  // 5b. Check if this standalone game has companion pack-in media included in another host release
  for (const packIn of RETAIL_PACKIN_DISCS) {
    if (packIn.hostPlatformId !== game.platform_id) continue;
    const isStandaloneMatch =
      game.id === packIn.companionGameSlug ||
      normGameTitle === normalizeForLabelMatch(packIn.companionGameTitle);
    if (!isStandaloneMatch) continue;

    for (const cand of platformReleases) {
      if (
        normalizeForLabelMatch(cand.game_title) === packIn.hostGameNormTitle
      ) {
        if (!sharedLinks.some((s) => s.id === cand.id)) {
          sharedLinks.push({
            id: cand.id,
            game_id: cand.game_id,
            stable_id: cand.game_id,
            title: `${packIn.hostGameDisplayTitle} (${packIn.discLabel})`,
            region: cand.region,
            variants: cand.variants,
            rom_name: cand.rom_name,
            image_url: cand.image_url ?? null,
            ownership_status: cand.ownership_status,
            has_media: cand.has_media,
          });
        }
      }
    }
  }

  // 5c. Check if this game is part of a Standalone Bonus Disc <-> Parent Game link
  for (const link of STANDALONE_BONUS_DISC_LINKS) {
    if (link.platformId !== game.platform_id) continue;

    const isBonusDisc =
      game.stable_id === link.bonusDiscStableId ||
      normGameTitle === link.bonusDiscNormTitle;
    const isParentGame =
      game.stable_id === link.parentGameStableId ||
      normGameTitle === link.parentGameNormTitle;

    if (!isBonusDisc && !isParentGame) continue;

    const targetStableId = isBonusDisc
      ? link.parentGameStableId
      : link.bonusDiscStableId;
    const targetNormTitle = isBonusDisc
      ? link.parentGameNormTitle
      : link.bonusDiscNormTitle;
    const targetDisplayTitle = isBonusDisc
      ? `${link.parentGameDisplayTitle} (${link.relationshipLabel})`
      : `${link.bonusDiscDisplayTitle} (${link.relationshipLabel})`;

    const partnerCandidates = platformReleases.filter((cand) => {
      if (cand.id === game.id) return false;
      if (
        cand.game_id !== targetStableId &&
        normalizeForLabelMatch(cand.game_title) !== targetNormTitle
      ) {
        return false;
      }
      return regionsOverlap(game.region, cand.region);
    });

    for (const partCand of partnerCandidates) {
      if (!sharedLinks.some((s) => s.id === partCand.id)) {
        sharedLinks.push({
          id: partCand.id,
          game_id: partCand.game_id,
          stable_id: partCand.game_id,
          title: targetDisplayTitle,
          region: partCand.region,
          variants: partCand.variants,
          rom_name: partCand.rom_name,
          image_url: partCand.image_url ?? null,
          ownership_status: partCand.ownership_status,
          has_media: partCand.has_media,
        });
      }
    }
  }

  // 5d. Check bidirectional IGDB version_parent links (Category B expanded follow-up <-> Base game)
  const gameMeta = parseGameMetadataOnce(game.metadata_json);
  const gameIgdbId = game.igdb_id ? Number(game.igdb_id) : null;
  const rawParentIgdbId =
    game.version_parent_igdb_id ?? gameMeta?.version_parent_igdb_id ?? null;
  const parentIgdbId = rawParentIgdbId ? Number(rawParentIgdbId) : null;
  if (
    parentIgdbId ||
    (gameIgdbId && Number.isFinite(gameIgdbId) && gameIgdbId > 0)
  ) {
    const bestByGameId = new Map<
      number,
      { cand: CompanionDiscCandidateRow; title: string; score: number }
    >();
    for (const cand of platformReleases) {
      if (cand.game_id === game.stable_id) continue;
      if (cand.platform_id !== game.platform_id) continue;
      let linkTitle: string | null = null;
      if (
        parentIgdbId &&
        cand.game_igdb_id != null &&
        Number(cand.game_igdb_id) === parentIgdbId
      ) {
        linkTitle = `${cand.game_title} (Base Release)`;
      } else if (gameIgdbId && gameIgdbId > 0) {
        const candMeta = parseGameMetadataOnce(cand.game_metadata_json);
        const candParentIgdb = Number(
          cand.game_version_parent_igdb_id ??
            candMeta?.version_parent_igdb_id ??
            0,
        );
        if (candParentIgdb === gameIgdbId) {
          const vTitle = (
            cand.game_version_title ||
            candMeta?.version_title ||
            ''
          ).trim();
          linkTitle =
            vTitle &&
            !cand.game_title.toLowerCase().includes(vTitle.toLowerCase())
              ? `${cand.game_title} (${vTitle})`
              : cand.game_title;
        }
      }
      if (!linkTitle) continue;
      const candScore = scoreCandidate(cand);
      const prev = bestByGameId.get(cand.game_id);
      if (!prev || candScore > prev.score) {
        bestByGameId.set(cand.game_id, {
          cand,
          title: linkTitle,
          score: candScore,
        });
      }
    }
    for (const { cand, title } of bestByGameId.values()) {
      if (
        !sharedLinks.some((s) => s.id === cand.id || s.game_id === cand.game_id)
      ) {
        sharedLinks.push({
          id: cand.id,
          game_id: cand.game_id,
          stable_id: cand.game_id,
          title,
          region: cand.region,
          variants: cand.variants,
          rom_name: cand.rom_name,
          image_url: cand.image_url ?? null,
          ownership_status: cand.ownership_status,
          has_media: cand.has_media,
        });
      }
    }
  }

  if (sharedLinks.length > 0) {
    game.shared_media_releases = sharedLinks;
  }

  // 6. Promote D1-ingested Nintendo Revised download-code comments into `voucher_notes`,
  //    then fall back to VOUCHER_BUNDLES_MISSING_IN_SOURCES for the 4 upstream-omitted boxes.
  const normBaseTitle = normalizeForLabelMatch(game.base_title || '');
  const voucherNotes: string[] = [];
  // Safe regex boundary: detects Nintendo Revised spreadsheet download-code / voucher comments for Switch carts.
  const NINTENDO_REVISED_VOUCHER_RE =
    /\b(?:download\s+code|download\s+only|download\s+is\s+required|free\s+downloads?\s+from\s+e?shop|full\s+game\s+download|only\s+on\s+cart|voucher|patch\s+is\s+required|none\s+of\s+the\s+(?:two|three)\s+games)\b/i;

  for (const rel of game.releases) {
    const rawComments = String(rel['comments'] ?? '').trim();
    if (!rawComments) continue;
    const relSource = String(rel['source'] ?? rel['verified_source'] ?? '')
      .trim()
      .toLowerCase();
    const isVoucherComment =
      relSource === 'nintendo_revised'
        ? NINTENDO_REVISED_VOUCHER_RE.test(rawComments)
        : hasVoucherOrCodeInBoxNote(rawComments);
    if (isVoucherComment && !voucherNotes.includes(rawComments)) {
      voucherNotes.push(rawComments);
    }
  }

  if (voucherNotes.length === 0) {
    for (const bundle of VOUCHER_BUNDLES_MISSING_IN_SOURCES) {
      if (bundle.platformId !== game.platform_id) continue;
      if (
        bundle.regions &&
        bundle.regions.length > 0 &&
        regTokens.length > 0 &&
        !regTokens.some((r) => bundle.regions!.includes(r))
      ) {
        continue;
      }
      const titleCandidates = [
        normBaseTitle,
        normGameTitle,
        normRomTitle,
      ].filter(Boolean);
      const isParentMatch = titleCandidates.some(
        (cand) =>
          cand === bundle.parentNormalizedTitle ||
          (bundle.aliases ? bundle.aliases.includes(cand) : false),
      );
      if (isParentMatch && !voucherNotes.includes(bundle.note)) {
        voucherNotes.push(bundle.note);
      }
    }
  }
  if (voucherNotes.length > 0) {
    game.voucher_notes = voucherNotes;
  }
}

/** Backward-compatible export alias */
export { enrichGameDetailWithCompanionsAndVouchers as enrichGameDetailWithCompanionDiscs };

// Map of database platform display names to IGDB platform IDs
export const PLATFORM_MAP: Record<string, number> = {
  '3DO Interactive Multiplayer': 50,
  'Atari 2600': 59,
  'Atari Video Computer System': 59,
  'Atari 5200': 66,
  'Atari 5200 SuperSystem': 66,
  'Atari 7800': 60,
  'Atari 7800 ProSystem': 60,
  'Atari Lynx': 61,
  'Atari Jaguar': 62,
  ColecoVision: 68,
  Intellivision: 67,
  'Neo Geo Pocket Color': 120,
  'Nintendo Entertainment System': 18,
  'Game Boy': 33,
  'Super Nintendo Entertainment System': 19,
  'Super Famicom': 58,
  'Virtual Boy': 87,
  'Nintendo 64': 4,
  'Nintendo 64DD': 416,
  'Game Boy Color': 22,
  'Game Boy Advance': 24,
  'Nintendo GameCube': 21,
  'Nintendo DS': 20,
  Wii: 5,
  'Nintendo 3DS': 37,
  'Wii U': 41,
  'New Nintendo 3DS': 137,
  'Nintendo Switch': 130,
  'Nintendo Switch 2': 508,
  PlayStation: 7,
  'PlayStation 2': 8,
  'PlayStation Portable': 38,
  'PlayStation 3': 9,
  'PlayStation Vita': 46,
  'PlayStation 4': 48,
  'PlayStation 5': 167,
  'Sega Master System': 64,
  'Sega Genesis': 29,
  'Sega Game Gear': 35,
  'Game Gear': 35,
  'Sega CD': 78,
  'Sega 32X': 30,
  'Sega Saturn': 32,
  Dreamcast: 23,
  'TurboGrafx-16': 86,
  'TurboGrafx 16': 86,
  Xbox: 11,
  'Xbox 360': 12,
  'Xbox One': 49,
  'Xbox Series X': 169,
  'Game.com': 379,
  'Neo Geo AES': 80,
  'Neo Geo Advanced Entertainment System': 80,
  'Neo Geo CD': 136,
  'Neo Geo X': 377,
  'Philips CD-i': 117,
  'Sega Pico': 339,
  'TurboGrafx-CD': 150,
  'TurboGrafx CD': 150,
  'PlayStation VR': 165,
  'PlayStation VR2': 390,
  Famicom: 99,
  'Family Computer': 99,
  'Famicom Disk System': 51,
  'Family Computer Disk System': 51,
};

const IGDB_LOCALIZATION_REGION_IDS: Record<string, number[]> = {
  NA: [1, 8],
  USA: [1, 8],
  US: [1, 8],
  'North America': [1, 8],
  Canada: [1, 8],
  JP: [3, 7, 8],
  Japan: [3, 7, 8],
  Asia: [7, 3, 8],
  EU: [4, 8],
  Europe: [4, 8],
  UK: [4, 8],
  Germany: [4, 8],
  France: [4, 8],
  Spain: [4, 8],
  Italy: [4, 8],
  AU: [5, 4, 8],
  Australia: [5, 4, 8],
  Korea: [2, 7, 8],
  World: [1, 4, 3, 8],
};

function formatCoverUrl(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  const replaced = rawUrl.replace('t_thumb', 't_cover_big');
  return replaced.startsWith('http') ? replaced : `https:${replaced}`;
}

export interface IgdbLocalizationEntry {
  name?: string;
  region?:
    number | { id?: number; name?: string | null; identifier?: string | null };
  region_name?: string | null;
  region_identifier?: string | null;
  cover?: { url?: string | null; image_id?: string | null } | number | null;
  cover_image_id?: string | null;
}

const IGDB_LOCALIZATION_REGION_NAME_TOKENS: Record<string, number> = {
  europe: 4,
  eu: 4,
  pal: 4,
  'en-gb': 4,
  'fr-fr': 4,
  'de-de': 4,
  'es-es': 4,
  'it-it': 4,
  'north america': 1,
  na: 1,
  us: 1,
  usa: 1,
  'en-us': 1,
  korea: 2,
  kr: 2,
  'ko-kr': 2,
  japan: 3,
  jp: 3,
  'ja-jp': 3,
  australia: 5,
  au: 5,
  'en-au': 5,
  asia: 7,
  as: 7,
  worldwide: 8,
  world: 8,
};

function resolveLocalizationRegionId(
  loc: IgdbLocalizationEntry,
): number | null {
  if (typeof loc.region === 'number' && Number.isFinite(loc.region)) {
    return loc.region;
  }
  if (loc.region && typeof loc.region === 'object') {
    const rawIdentifier = (loc.region.identifier || '').trim().toLowerCase();
    const rawName = (loc.region.name || '').trim().toLowerCase();
    if (rawIdentifier && IGDB_LOCALIZATION_REGION_NAME_TOKENS[rawIdentifier]) {
      return IGDB_LOCALIZATION_REGION_NAME_TOKENS[rawIdentifier];
    }
    if (rawName && IGDB_LOCALIZATION_REGION_NAME_TOKENS[rawName]) {
      return IGDB_LOCALIZATION_REGION_NAME_TOKENS[rawName];
    }
    if (typeof loc.region.id === 'number' && Number.isFinite(loc.region.id)) {
      return loc.region.id;
    }
  }
  const extraToken = (loc.region_identifier || loc.region_name || '')
    .trim()
    .toLowerCase();
  if (extraToken && IGDB_LOCALIZATION_REGION_NAME_TOKENS[extraToken]) {
    return IGDB_LOCALIZATION_REGION_NAME_TOKENS[extraToken];
  }
  return null;
}

function extractLocalizationCoverUrl(
  loc: IgdbLocalizationEntry,
): string | null {
  if (loc.cover && typeof loc.cover === 'object') {
    if (loc.cover.image_id) {
      return `https://images.igdb.com/igdb/image/upload/t_cover_big/${loc.cover.image_id}.jpg`;
    }
    if (loc.cover.url) {
      return formatCoverUrl(loc.cover.url);
    }
  }
  if (loc.cover_image_id) {
    return `https://images.igdb.com/igdb/image/upload/t_cover_big/${loc.cover_image_id}.jpg`;
  }
  return null;
}

export function resolveRegionalCoverUrl(
  game: {
    cover?: { url?: string | null; image_id?: string | null };
    game_localizations?: IgdbLocalizationEntry[];
  },
  regionStr?: string | null,
): string | null {
  const defaultCover = game.cover?.image_id
    ? `https://images.igdb.com/igdb/image/upload/t_cover_big/${game.cover.image_id}.jpg`
    : formatCoverUrl(game.cover?.url);
  if (
    !regionStr ||
    !game.game_localizations ||
    game.game_localizations.length === 0
  ) {
    return defaultCover;
  }

  const parts = regionStr
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  for (const part of parts) {
    const candidateRegionIds =
      IGDB_LOCALIZATION_REGION_IDS[part] ||
      IGDB_LOCALIZATION_REGION_IDS[part.toUpperCase()];
    if (!candidateRegionIds) continue;

    for (const regId of candidateRegionIds) {
      for (const loc of game.game_localizations) {
        if (resolveLocalizationRegionId(loc) !== regId) continue;
        const locCover = extractLocalizationCoverUrl(loc);
        if (locCover) {
          return locCover;
        }
      }
    }
  }

  return defaultCover;
}

/**
 * Resolves a distinct release-level regional cover URL from IGDB `game_localizations`
 * when it differs from the game's primary `gameCoverUrl`.
 */
export function resolveIgdbLocalizedCoverUrl(
  localizations: IgdbLocalizationEntry[] | undefined | null,
  releaseRegion: string | null | undefined,
  gameCoverUrl: string | null | undefined,
): string | null {
  if (!releaseRegion || !localizations || localizations.length === 0) {
    return null;
  }
  const resolved = resolveRegionalCoverUrl(
    {
      cover: gameCoverUrl ? { url: gameCoverUrl } : undefined,
      game_localizations: localizations,
    },
    releaseRegion,
  );
  if (!resolved) return null;
  if (gameCoverUrl && resolved === gameCoverUrl) return null;
  return resolved;
}

export const OFFICIAL_IGDB_CATEGORIES = [
  0,
  3,
  8,
  9,
  10,
  11,
  13,
  14,
  undefined,
  null,
];

export const IGDB_HACK_KEYWORDS = [
  ' hack:',
  ' hack)',
  ' hack!',
  ' hack\n',
  'level hack',
  'fan translation',
  'patched version',
  'fan-made',
  'fanmade',
  'fan project',
  'unofficial',
  'rom hack',
  'romhack',
  ' graphics mod ',
  ' graphics mod:',
  ' a mod for ',
  ' this mod ',
  ' modded ',
  ' mod:',
  ' mod)',
];

/**
 * Checks whether an IGDB game object represents an official release rather than
 * a ROM hack, fan modification, or fan game fork.
 */
export function isOfficialIGDBGame(game: {
  name?: string | null;
  summary?: string | null;
  category?: number;
  game_type?: number;
}): boolean {
  const cat = game.game_type ?? game.category;
  if (cat === 5 || cat === 12) return false;
  if (!OFFICIAL_IGDB_CATEGORIES.includes(cat)) return false;

  const lowerName = (game.name || '').toLowerCase();
  const lowerSummary = (game.summary || '').toLowerCase();
  const isHack = IGDB_HACK_KEYWORDS.some(
    (kw) => lowerName.includes(kw) || lowerSummary.includes(kw),
  );
  if (isHack) return false;

  return true;
}

/**
 * COLLECTION JOURNAL & PROVENANCE QUERIES AND HELPERS
 */

export interface JournalEntryRow {
  id: number;
  user_id?: number;
  release_id: string | null;
  toy_id: string | null;
  purchase_date: string | null;
  is_approximate_date: number;
  price_paid: number | null;
  merchant: string | null;
  gifted_by: string | null;
  receipt_url: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export const RESOLVE_CANONICAL_GAME_ID_QUERY = `
  SELECT CAST(stable_id AS TEXT) as game_id, id as legacy_id FROM games WHERE stable_id = ?
  UNION ALL
  SELECT CAST(stable_id AS TEXT) as game_id, id as legacy_id FROM games WHERE id = ?
  UNION ALL
  SELECT CAST(g.stable_id AS TEXT) as game_id, g.id as legacy_id FROM games g JOIN game_releases r ON r.game_id = g.stable_id WHERE r.id = ?
  LIMIT 1
`;

export function getResolveCanonicalGameIdParams(
  rawId: string,
): [number, string, string] {
  const trimmed = (rawId || '').trim();
  // Safe regex boundary: checks numeric `games.stable_id` parameter vs slug ID strings.
  const numericId = /^\d+$/.test(trimmed) ? Number(trimmed) : -1;
  return [numericId, trimmed, trimmed];
}

export const JOURNAL_ENTRY_BY_ID_QUERY = `
  SELECT id, user_id, release_id, toy_id, purchase_date, is_approximate_date, price_paid,
         merchant, gifted_by, receipt_url, notes, created_at, updated_at
  FROM journal_entries
  WHERE id = ? AND user_id = ?
  LIMIT 1
`;

export const JOURNAL_ENTRIES_BY_RELEASE_QUERY = `
  SELECT id, user_id, release_id, toy_id, purchase_date, is_approximate_date, price_paid,
         merchant, gifted_by, receipt_url, notes, created_at, updated_at
  FROM journal_entries
  WHERE user_id = ? AND release_id = ?
  ORDER BY COALESCE(purchase_date, '') DESC, id DESC
`;

export const JOURNAL_ENTRIES_BY_TOY_QUERY = `
  SELECT id, user_id, release_id, toy_id, purchase_date, is_approximate_date, price_paid,
         merchant, gifted_by, receipt_url, notes, created_at, updated_at
  FROM journal_entries
  WHERE user_id = ? AND toy_id = ?
  ORDER BY COALESCE(purchase_date, '') DESC, id DESC
`;

export const JOURNAL_ENTRIES_ALL_QUERY = `
  SELECT id, user_id, release_id, toy_id, purchase_date, is_approximate_date, price_paid,
         merchant, gifted_by, receipt_url, notes, created_at, updated_at
  FROM journal_entries
  WHERE user_id = ?
  ORDER BY COALESCE(purchase_date, '') DESC, id DESC
`;

export const INSERT_JOURNAL_ENTRY_QUERY = `
  INSERT INTO journal_entries (
    user_id, release_id, toy_id, purchase_date, is_approximate_date, price_paid,
    merchant, gifted_by, receipt_url, notes, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
`;

export const UPDATE_JOURNAL_ENTRY_BY_ID_QUERY = `
  UPDATE journal_entries
  SET release_id = ?,
      toy_id = ?,
      purchase_date = ?,
      is_approximate_date = ?,
      price_paid = ?,
      merchant = ?,
      gifted_by = ?,
      receipt_url = ?,
      notes = ?,
      updated_at = CURRENT_TIMESTAMP
  WHERE id = ? AND user_id = ?
`;

export const DELETE_JOURNAL_ENTRY_BY_ID_QUERY = `
  DELETE FROM journal_entries
  WHERE id = ? AND user_id = ?
`;

export const DELETE_JOURNAL_ENTRIES_BY_RELEASE_QUERY = `
  DELETE FROM journal_entries
  WHERE user_id = ? AND release_id = ?
`;

export const DELETE_JOURNAL_ENTRIES_BY_TOY_QUERY = `
  DELETE FROM journal_entries
  WHERE user_id = ? AND toy_id = ?
`;

/**
 * Normalizes a journal date string (`YYYY-MM-DD`, `YYYY-MM`, `YYYY`, or prefixed with `~` / `around`)
 * into a clean ISO date prefix and an explicit `is_approximate_date` integer flag (0 or 1).
 */
export function normalizeJournalDatePayload(
  rawDate: string | null | undefined,
  explicitIsApprox?: boolean | number | null,
): { purchaseDate: string | null; isApproximateDate: number } {
  if (!rawDate || !rawDate.trim()) {
    return {
      purchaseDate: null,
      isApproximateDate: explicitIsApprox ? 1 : 0,
    };
  }

  let cleaned = rawDate.trim();
  let autoApprox = Boolean(explicitIsApprox);

  // Safe regex boundary: strips optional approximation prefix ("~", "around", "circa") in journal date strings.
  if (/^(?:~|around\b|circa\b)/i.test(cleaned)) {
    autoApprox = true;
    cleaned = cleaned.replace(/^(?:~|around\b|circa\b)\s*/i, '').trim();
  }

  // Match YYYY, YYYY-MM, or YYYY-MM-DD
  // Safe regex boundary: parses strict YYYY or YYYY-MM partial ISO dates as approximate.
  if (/^\d{4}$/.test(cleaned) || /^\d{4}-\d{2}$/.test(cleaned)) {
    return {
      purchaseDate: cleaned,
      isApproximateDate: 1,
    };
  }

  // Safe regex boundary: validates strict YYYY-MM-DD ISO calendar date format.
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) {
    return {
      purchaseDate: cleaned,
      isApproximateDate: autoApprox ? 1 : 0,
    };
  }

  return {
    purchaseDate: cleaned,
    isApproximateDate: autoApprox ? 1 : 0,
  };
}

/**
 * Normalizes a merchant name, stripping eBay seller parentheticals (e.g. `eBay (hrlcksgames)` -> `eBay`).
 */
export function normalizeMerchantName(
  merchant: string | null | undefined,
): string | null {
  if (!merchant || !merchant.trim()) return null;
  const trimmed = merchant.trim();
  // Safe regex boundary: collapses `eBay (<seller>)` merchant provenance strings to canonical `eBay`.
  if (/^ebay\s*\(/i.test(trimmed) || /^ebay$/i.test(trimmed)) {
    return 'eBay';
  }
  return trimmed;
}

/**
 * Normalizes a receipt or order verification URL.
 * Accepts full http/https URLs directly; also expands bare 15-16 char hex Gmail IDs
 * into complete Gmail deep-links so the database always stores a full URL.
 */
export function normalizeReceiptUrl(
  urlOrId: string | null | undefined,
): string | null {
  if (!urlOrId || !urlOrId.trim()) return null;
  const trimmed = urlOrId.trim();
  // Safe regex boundary: validates HTTP/HTTPS scheme and no whitespace before storing receipt URLs.
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    return trimmed;
  }
  // Safe regex boundary: validates 15-16-hex Gmail message ID tokens for deep-link expansion.
  if (/^[0-9a-f]{15,16}$/i.test(trimmed)) {
    return `https://mail.google.com/mail/u/0/#all/${trimmed}`;
  }
  return null;
}

// Safe regex boundary: matches Unicode CJK, Kana, and Hangul ranges to identify native East Asian alternate titles.
const NATIVE_ASIAN_SCRIPT_REGEX =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

export interface ConstituentGameLink {
  stable_id: number | null;
  igdb_id: number;
  title: string;
  igdb_url: string | null;
  image_url: string | null;
  release_date: string | null;
}

export interface ParsedGameMetadata {
  alternative_names?: Array<{ name?: string; comment?: string }>;
  game_localizations?: Array<{ region?: number; name?: string }>;
  constituent_games?: ConstituentGameLink[];
  version_parent_igdb_id?: number;
  version_title?: string;
}

export function parseGameMetadataOnce(
  metadataJsonOrObj: string | ParsedGameMetadata | null | undefined,
): ParsedGameMetadata | null {
  if (!metadataJsonOrObj) return null;
  if (typeof metadataJsonOrObj === 'object') return metadataJsonOrObj;
  if (
    !metadataJsonOrObj.includes('alternative_names') &&
    !metadataJsonOrObj.includes('game_localizations') &&
    !metadataJsonOrObj.includes('constituent_games') &&
    !metadataJsonOrObj.includes('version_parent_igdb_id')
  ) {
    return null;
  }
  try {
    return JSON.parse(metadataJsonOrObj) as ParsedGameMetadata;
  } catch {
    return null;
  }
}

/**
 * Returns true when `canonicalTitle` and `gameTitle` represent the exact same underlying
 * title and differ only by punctuation, separator style (`–` vs `-` vs `:` vs `|`),
 * casing, inverted catalog articles (`, The`), storefront framing, or Switch 2 Edition
 * moniker formatting noise. Genuine localized/alternate titles return `false`.
 */
function isCanonicalTitleNoiseOnlyDiff(
  canonicalTitle: string,
  gameTitle: string,
): boolean {
  const cClean = normalizeInvertedArticle(canonicalTitle.trim());
  const gClean = normalizeInvertedArticle(gameTitle.trim());
  if (!cClean || !gClean) return false;
  if (cClean === gClean) return true;

  const cNorm = normalizeTitleForMatching(cClean);
  const gNorm = normalizeTitleForMatching(gClean);
  if (cNorm && gNorm && cNorm === gNorm) {
    return true;
  }

  // Also ignore superficial Switch 2 Edition / storefront framing differences on the exact same base title
  const cFramed = stripStructuralStoreFraming(cClean);
  const gFramed = stripStructuralStoreFraming(gClean);
  const cStem = parseSwitch2EditionTitle(cFramed)?.baseTitle ?? cFramed;
  const gStem = parseSwitch2EditionTitle(gFramed)?.baseTitle ?? gFramed;
  const cStemNorm = normalizeTitleForMatching(cStem);
  const gStemNorm = normalizeTitleForMatching(gStem);
  return Boolean(cStemNorm && gStemNorm && cStemNorm === gStemNorm);
}

/**
 * Resolves the appropriate localized or alternate release title from IGDB metadata_json
 * (game_localizations and alternative_names) or canonical source raw_title.
 * Respects the native language for each release region (e.g. Japanese Kanji/Kana, Korean Hangul).
 */
export function resolveLocalizedReleaseTitle(
  gameTitle: string,
  releaseRegion: string | null | undefined,
  metadataJson: string | ParsedGameMetadata | null | undefined,
  canonicalTitle: string | null | undefined,
  homeRegion: string = DEFAULT_USER_HOME_REGION,
): string {
  const regLower = (releaseRegion || '').toLowerCase();
  const parsed = parseGameMetadataOnce(metadataJson);

  // If the release includes the user's local/home region, prefer the local language
  if (isRegionMatchingHome(releaseRegion, homeRegion)) {
    if (parsed) {
      if (Array.isArray(parsed.alternative_names)) {
        const usAlt = parsed.alternative_names.find(
          (a) =>
            // Safe regex boundary: matches structured IGDB `alternative_names.comment` North America/USA qualifiers.
            /north america|united states|\busa\b|\bus title\b/i.test(
              a.comment || '',
            ) &&
            a.name &&
            !NATIVE_ASIAN_SCRIPT_REGEX.test(a.name),
        );
        if (usAlt?.name) return usAlt.name;
      }
      if (Array.isArray(parsed.game_localizations)) {
        const loc = parsed.game_localizations.find(
          (l) => l.region === 1 && l.name,
        );
        if (loc?.name) return loc.name;
      }
    }

    if (
      canonicalTitle &&
      canonicalTitle.trim() &&
      !isCanonicalTitleNoiseOnlyDiff(canonicalTitle, gameTitle) &&
      !NATIVE_ASIAN_SCRIPT_REGEX.test(canonicalTitle)
    ) {
      return normalizeInvertedArticle(canonicalTitle.trim());
    }
    return gameTitle;
  }

  if (parsed) {
    // Check Japan / Asian regions
    if (regLower.includes('japan') || regLower.includes('jp')) {
      // 1. Check alternative_names for native Japanese script first
      if (Array.isArray(parsed.alternative_names)) {
        // Safe regex boundary: matches IGDB `alternative_names.comment` Japanese localization notes with native script.
        const jpNative = parsed.alternative_names.find(
          (a) =>
            /japanese|japan/i.test(a.comment || '') &&
            a.name &&
            NATIVE_ASIAN_SCRIPT_REGEX.test(a.name),
        );
        if (jpNative?.name) return jpNative.name;
      }

      // 2. Check game_localizations for region 3 (Japan)
      if (Array.isArray(parsed.game_localizations)) {
        const loc = parsed.game_localizations.find(
          (l) => l.region === 3 && l.name,
        );
        if (loc?.name) return loc.name;
      }

      // 3. Fallback to any Japanese alternative name
      if (Array.isArray(parsed.alternative_names)) {
        // Safe regex boundary: matches IGDB `alternative_names.comment` Japanese localization notes without script filter.
        const jpAlt = parsed.alternative_names.find(
          (a) => /japanese|japan/i.test(a.comment || '') && a.name,
        );
        if (jpAlt?.name) return jpAlt.name;
      }
    } else if (regLower.includes('korea')) {
      if (Array.isArray(parsed.alternative_names)) {
        const koNative = parsed.alternative_names.find(
          (a) =>
            // Safe regex boundary: matches IGDB Korean localization notes paired with Unicode Hangul syllables (`U+AC00-D7AF`).
            /korean|korea/i.test(a.comment || '') &&
            a.name &&
            // Safe regex boundary: Unicode Hangul syllable block range (`U+AC00-D7AF`).
            /[\uac00-\ud7af]/.test(a.name),
        );
        if (koNative?.name) return koNative.name;
      }
      if (Array.isArray(parsed.game_localizations)) {
        const loc = parsed.game_localizations.find(
          (l) => l.region === 2 && l.name,
        );
        if (loc?.name) return loc.name;
      }
      if (Array.isArray(parsed.alternative_names)) {
        // Safe regex boundary: matches IGDB `alternative_names.comment` Korean localization notes.
        const koAlt = parsed.alternative_names.find(
          (a) => /korean|korea/i.test(a.comment || '') && a.name,
        );
        if (koAlt?.name) return koAlt.name;
      }
    } else if (
      regLower.includes('china') ||
      regLower.includes('taiwan') ||
      regLower.includes('hong kong')
    ) {
      if (Array.isArray(parsed.alternative_names)) {
        const zhNative = parsed.alternative_names.find(
          (a) =>
            // Safe regex boundary: matches IGDB Chinese/Taiwan/HK localization notes.
            /chinese|taiwan|hong kong/i.test(a.comment || '') &&
            a.name &&
            // Safe regex boundary: Unicode CJK Han ideograph blocks (`U+3400-4DBF`, `U+4E00-9FFF`).
            /[\u3400-\u4dbf\u4e00-\u9fff]/.test(a.name),
        );
        if (zhNative?.name) return zhNative.name;
      }
    } else if (regLower.includes('spain') || regLower.includes('spanish')) {
      if (Array.isArray(parsed.alternative_names)) {
        // Safe regex boundary: matches IGDB Spanish localization comment tag.
        const esAlt = parsed.alternative_names.find(
          (a) => /spanish|spain/i.test(a.comment || '') && a.name,
        );
        if (esAlt?.name) return esAlt.name;
      }
    } else if (regLower.includes('germany') || regLower.includes('german')) {
      if (Array.isArray(parsed.alternative_names)) {
        // Safe regex boundary: matches IGDB German localization comment tag.
        const deAlt = parsed.alternative_names.find(
          (a) => /german/i.test(a.comment || '') && a.name,
        );
        if (deAlt?.name) return deAlt.name;
      }
    } else if (regLower.includes('france') || regLower.includes('french')) {
      if (Array.isArray(parsed.alternative_names)) {
        // Safe regex boundary: matches IGDB French localization comment tag.
        const frAlt = parsed.alternative_names.find(
          (a) => /french|france/i.test(a.comment || '') && a.name,
        );
        if (frAlt?.name) return frAlt.name;
      }
    } else if (regLower.includes('italy') || regLower.includes('italian')) {
      if (Array.isArray(parsed.alternative_names)) {
        // Safe regex boundary: matches IGDB Italian localization comment tag.
        const itAlt = parsed.alternative_names.find(
          (a) => /italian|italy/i.test(a.comment || '') && a.name,
        );
        if (itAlt?.name) return itAlt.name;
      }
    } else if (regLower.includes('europe') || regLower.includes('pal')) {
      if (Array.isArray(parsed.game_localizations)) {
        const loc = parsed.game_localizations.find(
          (l) => l.region === 4 && l.name,
        );
        if (loc?.name) return loc.name;
      }
      if (Array.isArray(parsed.alternative_names)) {
        // Safe regex boundary: matches IGDB European/PAL localization comment tag.
        const euAlt = parsed.alternative_names.find(
          (a) => /europe|pal/i.test(a.comment || '') && a.name,
        );
        if (euAlt?.name) return euAlt.name;
      }
    }
  }

  if (
    canonicalTitle &&
    canonicalTitle.trim() &&
    !isCanonicalTitleNoiseOnlyDiff(canonicalTitle, gameTitle)
  ) {
    return normalizeInvertedArticle(canonicalTitle.trim());
  }
  return gameTitle;
}

/**
 * Enriches a game list row with its localized release title, extracts any
 * distinct cross-language search names into `searchableNames`, and strips
 * bulky `metadata_json` and `raw_title` fields before
 * serializing the `/api/games` or `/api/u/:username/games` payload.
 * Parses `metadata_json` at most once per row.
 */
export function enrichAndStripGameListRow(
  row: Record<string, unknown>,
  homeRegion?: string | null,
  preParsedMetadata?: ParsedGameMetadata | null,
  preExtractedNames?: string[] | null,
): void {
  const metadataJson = (row['metadata_json'] as string) || null;
  const parsedMetadata =
    preParsedMetadata !== undefined
      ? preParsedMetadata
      : parseGameMetadataOnce(metadataJson);

  if (row['region'] && (parsedMetadata || row['raw_title'])) {
    row['title'] = resolveLocalizedReleaseTitle(
      (row['base_title'] || row['title'] || '') as string,
      row['region'] as string | null,
      parsedMetadata,
      (row['raw_title'] || row['title'] || '') as string,
      homeRegion || undefined,
    );
  }
  if (preExtractedNames !== undefined) {
    if (preExtractedNames && preExtractedNames.length > 0) {
      const titleLower = String(row['title'] || '')
        .trim()
        .toLowerCase();
      const baseLower = String(row['base_title'] || '')
        .trim()
        .toLowerCase();
      const filtered: string[] = [];
      for (const n of preExtractedNames) {
        const lower = n.toLowerCase();
        if (lower !== titleLower && lower !== baseLower) {
          filtered.push(n);
        }
      }
      if (filtered.length > 0) {
        row['searchableNames'] = filtered;
      }
    }
  } else if (parsedMetadata) {
    const titleLower = String(row['title'] || '')
      .trim()
      .toLowerCase();
    const baseLower = String(row['base_title'] || '')
      .trim()
      .toLowerCase();
    const extraNames = new Set<string>();
    const collect = (items?: Array<{ name?: string }>) => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        const n = item?.name?.trim();
        if (!n) continue;
        const lower = n.toLowerCase();
        if (lower !== titleLower && lower !== baseLower) {
          extraNames.add(n);
        }
      }
    };
    collect(parsedMetadata.alternative_names);
    collect(parsedMetadata.game_localizations);
    if (extraNames.size > 0) {
      row['searchableNames'] = Array.from(extraNames);
    }
  }
  if (
    Array.isArray(parsedMetadata?.constituent_games) &&
    parsedMetadata.constituent_games.length > 0
  ) {
    row['constituent_games'] = parsedMetadata.constituent_games;
  }
  row['metadata_json'] = undefined;
  row['raw_title'] = undefined;
}

function stripLeadingArticleLower(str: string): string {
  const lower = str.toLowerCase();
  if (lower.startsWith('the ')) return lower.slice(4);
  if (lower.startsWith('a ')) return lower.slice(2);
  return lower;
}

function getGameListVariantPriority(variants: unknown): number {
  if (variants == null || variants === '') return 0;
  const lower = String(variants).toLowerCase();
  if (
    lower.includes('beta') ||
    lower.includes('proto') ||
    lower.includes('demo') ||
    lower.includes('kiosk') ||
    lower.includes('sample') ||
    lower.includes('promo')
  ) {
    return 2;
  }
  return 1;
}

/**
 * Post-processes game list rows in JavaScript:
 * 1. Resolves fallback sibling `release_date` per `stable_id` without a correlated SQL subquery.
 * 2. Enriches localized titles and strips bulky metadata columns via `enrichAndStripGameListRow`
 *    (parsing `metadata_json` at most once per row).
 * 3. Precomputes sort keys once per row (Schwartzian transform) and sorts in-place using
 *    the canonical `GAMES_ORDER_BY` ordering, staying comfortably under Cloudflare's 10ms CPU budget.
 */
export function postProcessGameListRows(
  rows: Record<string, unknown>[],
  homeRegion?: string | null,
): void {
  if (!rows || rows.length === 0) return;

  const fallbackReleaseByStableId = new Map<number, string>();
  for (const row of rows) {
    const stableId = row['stable_id'] as number | undefined;
    const relDate = row['release_date'] as string | null | undefined;
    if (
      stableId !== undefined &&
      relDate &&
      !fallbackReleaseByStableId.has(stableId)
    ) {
      fallbackReleaseByStableId.set(stableId, relDate);
    }
  }

  const keyed = new Array<{
    row: Record<string, unknown>;
    plat0: number;
    launch: string | null;
    launchNull: number;
    parentPlat: number;
    plat: number;
    seriesKey: string;
    rel: string | null;
    relNull: number;
    sort: number | null;
    sortNull: number;
    titleKey: string;
    varPrio: number;
    reg: string;
    id: string;
  }>(rows.length);

  const parsedMetadataByStableId = new Map<number, ParsedGameMetadata | null>();
  const candidateNamesByStableId = new Map<number, string[] | null>();
  const articleLowerCache = new Map<string, string>();
  const variantPriorityCache = new Map<string, number>();

  const getCachedArticleLower = (raw: string): string => {
    let val = articleLowerCache.get(raw);
    if (val === undefined) {
      val = stripLeadingArticleLower(raw);
      articleLowerCache.set(raw, val);
    }
    return val;
  };

  const getCachedVariantPrio = (raw: unknown): number => {
    if (raw == null || raw === '') return 0;
    const key = String(raw);
    let val = variantPriorityCache.get(key);
    if (val === undefined) {
      val = getGameListVariantPriority(key);
      variantPriorityCache.set(key, val);
    }
    return val;
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row['release_date'] && row['stable_id'] !== undefined) {
      row['release_date'] =
        fallbackReleaseByStableId.get(Number(row['stable_id'])) ?? null;
    }
    const stableId =
      row['stable_id'] !== undefined ? Number(row['stable_id']) : undefined;
    let cachedMeta: ParsedGameMetadata | null | undefined;
    let cachedNames: string[] | null | undefined;
    if (stableId !== undefined) {
      if (parsedMetadataByStableId.has(stableId)) {
        cachedMeta = parsedMetadataByStableId.get(stableId) ?? null;
        cachedNames = candidateNamesByStableId.get(stableId) ?? null;
      } else {
        const rawMeta =
          (row['metadata_json'] as string | ParsedGameMetadata | null) || null;
        cachedMeta = rawMeta ? parseGameMetadataOnce(rawMeta) : null;
        parsedMetadataByStableId.set(stableId, cachedMeta);
        if (cachedMeta) {
          const nameSet = new Set<string>();
          for (const list of [
            cachedMeta.alternative_names,
            cachedMeta.game_localizations,
          ]) {
            if (!Array.isArray(list)) continue;
            for (const item of list) {
              const n = item?.name?.trim();
              if (n) nameSet.add(n);
            }
          }
          cachedNames = nameSet.size > 0 ? Array.from(nameSet) : null;
        } else {
          cachedNames = null;
        }
        candidateNamesByStableId.set(stableId, cachedNames);
      }
    }
    enrichAndStripGameListRow(row, homeRegion, cachedMeta, cachedNames);

    const launch = (row['platform_launch_date'] as string | null) || null;
    const rel = (row['release_date'] as string | null) || null;
    const rawSort = row['sort_index'] as number | null | undefined;
    const sort = rawSort === null || rawSort === undefined ? null : rawSort;
    const plat = Number(row['platform_id'] ?? 0);
    const rawSeries = String(
      row['canonical_series'] || row['base_title'] || row['title'] || '',
    );
    const rawTitle = String(row['base_title'] || row['title'] || '');

    keyed[i] = {
      row,
      plat0: row['platform_id'] === 0 ? 1 : 0,
      launch,
      launchNull: launch === null ? 1 : 0,
      parentPlat: plat,
      plat,
      seriesKey: getCachedArticleLower(rawSeries),
      rel,
      relNull: rel === null ? 1 : 0,
      sort,
      sortNull: sort === null ? 1 : 0,
      titleKey: getCachedArticleLower(rawTitle),
      varPrio: getCachedVariantPrio(row['variants']),
      reg: String(row['region'] ?? ''),
      id: String(row['id'] ?? ''),
    };
  }

  keyed.sort((a, b) => {
    if (a.plat0 !== b.plat0) return a.plat0 - b.plat0;
    if (a.launchNull !== b.launchNull) return a.launchNull - b.launchNull;
    if (a.launch !== null && b.launch !== null && a.launch !== b.launch) {
      return a.launch < b.launch ? -1 : 1;
    }
    if (a.parentPlat !== b.parentPlat) return a.parentPlat - b.parentPlat;
    if (a.plat !== b.plat) return a.plat - b.plat;
    if (a.seriesKey !== b.seriesKey) return a.seriesKey < b.seriesKey ? -1 : 1;
    if (a.relNull !== b.relNull) return a.relNull - b.relNull;
    if (a.rel !== null && b.rel !== null && a.rel !== b.rel) {
      return a.rel < b.rel ? -1 : 1;
    }
    if (a.sortNull !== b.sortNull) return a.sortNull - b.sortNull;
    if (a.sort !== null && b.sort !== null && a.sort !== b.sort) {
      return a.sort - b.sort;
    }
    if (a.titleKey !== b.titleKey) return a.titleKey < b.titleKey ? -1 : 1;
    if (a.varPrio !== b.varPrio) return a.varPrio - b.varPrio;
    if (a.reg !== b.reg) return a.reg < b.reg ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });

  for (let i = 0; i < keyed.length; i++) {
    rows[i] = keyed[i].row;
  }
}

function getToyAmiiboTypeOrder(line: unknown, type: unknown): number {
  if (line !== 'amiibo') return 1;
  switch (type) {
    case 'Figure':
      return 1;
    case 'Yarn':
      return 2;
    case 'Block':
      return 3;
    case 'Band':
      return 4;
    default:
      return 5;
  }
}

/**
 * Sorts toy list rows in-place in JavaScript using precomputed Schwartzian sort keys,
 * avoiding SQLite's `USE TEMP B-TREE FOR ORDER BY` (+1,490 D1 `rows_read` per call),
 * and optionally resolves regional release_date from metadata_json.releases.
 */
export function postProcessToyListRows(
  rows: Record<string, unknown>[],
  homeRegion?: string | null,
): void {
  if (!rows || rows.length === 0) return;

  const targetRegion = (homeRegion || DEFAULT_USER_HOME_REGION).trim();

  const keyed = new Array<{
    row: Record<string, unknown>;
    lineKey: string;
    seriesIdx: number | null;
    seriesIdxNull: number;
    seriesNameKey: string;
    typeOrd: number;
    isAmiibo: boolean;
    sort: number | null;
    sortNull: number;
    rel: string | null;
    relNull: number;
    nameKey: string;
  }>(rows.length);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const metaRaw = row['metadata_json'] as string | null | undefined;
    if (
      metaRaw &&
      typeof metaRaw === 'string' &&
      metaRaw.includes('"releases"')
    ) {
      try {
        const parsed = JSON.parse(metaRaw) as {
          releases?: Record<string, string | null>;
        };
        if (parsed.releases && typeof parsed.releases === 'object') {
          const regDate =
            parsed.releases[targetRegion] ||
            (targetRegion === 'UK' ? parsed.releases['Europe'] : null) ||
            (targetRegion === 'Canada' ? parsed.releases['USA'] : null);
          if (regDate) {
            row['release_date'] = regDate;
          }
        }
      } catch {
        // Ignore malformed metadata_json
      }
    }
    const rawSeriesIdx = row['series_index'] as number | null | undefined;
    const seriesIdx =
      rawSeriesIdx === null || rawSeriesIdx === undefined ? null : rawSeriesIdx;
    const rawSort = row['sort_index'] as number | null | undefined;
    const sort = rawSort === null || rawSort === undefined ? null : rawSort;
    const rel = (row['release_date'] as string | null) || null;

    keyed[i] = {
      row,
      lineKey: stripLeadingArticleLower(
        String(row['series_line'] || row['line'] || ''),
      ),
      seriesIdx,
      seriesIdxNull: seriesIdx === null ? 1 : 0,
      seriesNameKey: stripLeadingArticleLower(String(row['series_name'] || '')),
      typeOrd: getToyAmiiboTypeOrder(row['line'], row['type']),
      isAmiibo: row['line'] === 'amiibo',
      sort,
      sortNull: sort === null ? 1 : 0,
      rel,
      relNull: rel === null ? 1 : 0,
      nameKey: stripLeadingArticleLower(String(row['name'] || '')),
    };
  }

  keyed.sort((a, b) => {
    if (a.lineKey !== b.lineKey) return a.lineKey < b.lineKey ? -1 : 1;
    if (a.seriesIdxNull !== b.seriesIdxNull) {
      return a.seriesIdxNull - b.seriesIdxNull;
    }
    if (
      a.seriesIdx !== null &&
      b.seriesIdx !== null &&
      a.seriesIdx !== b.seriesIdx
    ) {
      return a.seriesIdx - b.seriesIdx;
    }
    if (a.seriesNameKey !== b.seriesNameKey) {
      return a.seriesNameKey < b.seriesNameKey ? -1 : 1;
    }
    if (a.typeOrd !== b.typeOrd) return a.typeOrd - b.typeOrd;

    if (!a.isAmiibo && !b.isAmiibo) {
      if (a.sortNull !== b.sortNull) return a.sortNull - b.sortNull;
      if (a.sort !== null && b.sort !== null && a.sort !== b.sort) {
        return a.sort - b.sort;
      }
    }

    if (a.relNull !== b.relNull) return a.relNull - b.relNull;
    if (a.rel !== null && b.rel !== null && a.rel !== b.rel) {
      return a.rel < b.rel ? -1 : 1;
    }

    if (a.isAmiibo && b.isAmiibo) {
      if (a.sortNull !== b.sortNull) return a.sortNull - b.sortNull;
      if (a.sort !== null && b.sort !== null && a.sort !== b.sort) {
        return a.sort - b.sort;
      }
    }

    if (a.nameKey !== b.nameKey) return a.nameKey < b.nameKey ? -1 : 1;
    return 0;
  });

  for (let i = 0; i < keyed.length; i++) {
    rows[i] = keyed[i].row;
  }
}
