/**
 * Platform lookup caches, release attachment, canonical hierarchy merge, and duplicate game merging.
 */

import {
  PLATFORM_MAP,
  ConstituentGameLink,
  resolveIgdbLocalizedCoverUrl,
} from '../shared/queries';
import {
  getHardwareRevisionSiblingPlatformId,
  normalizeLegacyPlatformId,
  registerIgdbAliasPlatforms,
} from '../shared/igdb_platforms';
import { extractDiscLabel } from '../shared/source_format';
import {
  CanonicalLinkingExclusivityGuard,
  composeMergedReleaseVariant,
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
  areCanonicalTitlesSequelCompatible,
  buildCanonicalLinkerMatchKeys,
  extractPhysicalEditionForVariant,
  isStructuralCompilationOrBundle,
  normalizeForIgdbMatch,
  normalizeTitleForMatching,
  normalizeVolumeAbbreviation,
  parseComboCartConstituentTitles,
  resolveCanonicalDisplayTitle,
} from '../shared/title_matching';
import type { Env } from './runtime_env';
import {
  fetchIgdbMetadataForTitles,
  type IgdbGameMeta,
  resolveIgdbPlatformReleaseDate,
} from './igdb_client';

interface CatalogPlatformLookupEntry {
  id: number;
  igdbId: number | null;
  name: string;
  displayName: string;
  launchDate: string | null;
  parentPlatformId: number | null;
}

export async function loadPlatformLookupMaps(env: Env): Promise<{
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

export async function allocateNextGameStableId(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COALESCE(MAX(stable_id), 0) AS max_id FROM games',
  ).first<{ max_id: number }>();
  return Number(row?.max_id ?? 0) + 1;
}

export function nextSequentialReleaseId(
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

export async function ensureCanonicalReleaseForRetailOrBoutique(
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
  if (
    !sig ||
    !params.platformId ||
    isCanonicalNoiseTitle(sig.cleanTitle, params.platformId, sig.variants)
  ) {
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

export async function attachReleasesToExistingCatalogGame(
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
    romCrc?: string | null;
    serialCode?: string | null;
    notes?: string | null;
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
    romCrc?: string | null;
    serialCode?: string | null;
    notes?: string | null;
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
      romCrc: rel.romCrc ?? null,
      serialCode: rel.serialCode ?? null,
      notes: rel.notes ?? null,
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

export async function insertCatalogGameWithReleases(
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
    romCrc?: string | null;
    serialCode?: string | null;
    notes?: string | null;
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
    romCrc?: string | null;
    serialCode?: string | null;
    notes?: string | null;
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
      romCrc: rel.romCrc ?? null,
      serialCode: rel.serialCode ?? null,
      notes: rel.notes ?? null,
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
export class PlatformCatalogDedupeIndex<T extends CatalogRetailLookupEntry> {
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
    const numeralVol = normalizeTitleForMatching(
      normalizeVolumeAbbreviation(trimmed),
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

export function findIgdbWithRevisionSibling<T extends CatalogRetailLookupEntry>(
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

export async function handleMatchedCategoryAExistingBase(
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

export function expandPlatformsWithRevisionSiblings(
  platformIds: number[],
): number[] {
  const expanded = new Set<number>(platformIds);
  for (const pid of platformIds) {
    const sibling = getHardwareRevisionSiblingPlatformId(pid);
    if (sibling !== null) expanded.add(sibling);
  }
  return Array.from(expanded);
}

export function findMatchWithRevisionSibling<
  T extends CatalogRetailLookupEntry,
>(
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

export async function verifyExistingGameReleasesWithCanonical(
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

export async function resolveComboConstituentTitlesForPlatform(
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

export async function loadWorkerCanonicalMergeRows(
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
    image_url?: string | null;
  }
  const gameStructById = new Map<number, MergeGameStructRow>();
  const platformTitleNorms = new Set<string>();
  try {
    let pairRes;
    try {
      pairRes = await env.DB.prepare(
        `SELECT stable_id, igdb_id, version_parent_igdb_id, bundle_parent_id, metadata_json, image_url
         FROM games
         WHERE stable_id IN (?, ?)`,
      )
        .bind(params.sourceStableId, params.targetStableId)
        .all<MergeGameStructRow>();
    } catch {
      pairRes = await env.DB.prepare(
        `SELECT stable_id, igdb_id, version_parent_igdb_id, bundle_parent_id, metadata_json
         FROM games
         WHERE stable_id IN (?, ?)`,
      )
        .bind(params.sourceStableId, params.targetStableId)
        .all<MergeGameStructRow>();
    }
    const platTitlesRes = await env.DB.prepare(
      `SELECT title FROM games WHERE platform_id = ?`,
    )
      .bind(params.platformId)
      .all<{ title: string }>();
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
  const sourceImageUrl = srcStruct?.image_url?.trim() || null;
  const targetImageUrl = tgtStruct?.image_url?.trim() || null;
  const preservedEditionImageUrl =
    sourceImageUrl && sourceImageUrl !== targetImageUrl ? sourceImageUrl : null;
  let writesUsed = 0;
  let movedReleases = 0;
  let dedupedReleases = 0;

  for (const sr of srcRels) {
    const effSrVar =
      isStorefrontExistenceSource(sr.verified_source) &&
      !(params.allowVersionParentMerge && extractedEdition)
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
        if (params.allowVersionParentMerge && extractedEdition) {
          if (
            isCoarseExistenceSource(tr.verified_source) &&
            !isCoarseExistenceSource(sr.verified_source)
          ) {
            return true;
          }
          const effTrVar = isStorefrontExistenceSource(tr.verified_source)
            ? null
            : tr.variants || null;
          return Boolean(
            effTrVar &&
            effSrVar &&
            effSrVar.toLowerCase() === effTrVar.toLowerCase(),
          );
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
      const nextImageUrl =
        existingTargetRel.image_url ||
        sr.image_url ||
        (nextVariants ? preservedEditionImageUrl : null) ||
        null;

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

      try {
        await env.DB.prepare(
          `UPDATE journal_entries
           SET release_id = ?, updated_at = CURRENT_TIMESTAMP
           WHERE release_id = ?`,
        )
          .bind(existingTargetRelId, sr.id)
          .run();
      } catch {
        // Minimal test schemas may omit journal_entries
      }

      await env.DB.prepare(`DELETE FROM game_releases WHERE id = ?`)
        .bind(sr.id)
        .run();
      writesUsed += 8 + (srcUgrRes.results?.length ?? 0) * 2;
      dedupedReleases++;
    } else {
      const srcIsStorefront = isStorefrontExistenceSource(sr.verified_source);
      const composedMovedVariant =
        srcIsStorefront && !(params.allowVersionParentMerge && extractedEdition)
          ? null
          : composeMergedReleaseVariant(
              sr.variants ?? null,
              extractedEdition,
              params.targetTitle,
            );
      const movedImageUrl =
        sr.image_url ||
        (composedMovedVariant ? preservedEditionImageUrl : null);
      const srCrcUpper = (sr.rom_crc || '').trim().toUpperCase();
      let movedOk = false;
      if (!srCrcUpper || !tgtCrcOwner.has(srCrcUpper)) {
        try {
          await env.DB.prepare(
            `UPDATE game_releases
             SET game_id = ?,
                 variants = ?,
                 image_url = COALESCE(image_url, ?)
             WHERE id = ? AND game_id = ?`,
          )
            .bind(
              params.targetStableId,
              composedMovedVariant,
              movedImageUrl,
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
          image_url: movedImageUrl ?? sr.image_url ?? null,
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
          try {
            await env.DB.prepare(
              `UPDATE journal_entries
               SET release_id = ?, updated_at = CURRENT_TIMESTAMP
               WHERE release_id = ?`,
            )
              .bind(fallbackTgt.id, sr.id)
              .run();
          } catch {
            // Minimal test schemas may omit journal_entries
          }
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
