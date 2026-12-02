/**
 * Scheduled storefront syncs for retail deals, pre-orders, back-catalog crawls, and boutique stores.
 */

import { normalizeLegacyPlatformId } from '../shared/igdb_platforms';
import {
  isCanonicalNoiseTitle,
  CanonicalRelease,
} from '../shared/canonical_releases';
import {
  extractPhysicalEditionForVariant,
  generateEditionSplitCandidates,
  normalizeTitleForMatching,
  resolveCanonicalDisplayTitle,
} from '../shared/title_matching';
import { computeGameCanonicalSeries } from '../shared/canonical_series';
import {
  fetchAllRetailDeals,
  fetchAllRetailPreOrders,
  fetchRetailBackCatalogSlice,
  parseRetailBackCatalogSliceCursor,
  matchRetailGameProduct,
  matchRetailToyProduct,
  resolveRetailPlatformId,
  cleanRetailTitle,
  CandidateGame,
  CandidateToy,
  RetailDealItem,
} from '../shared/retail';
import {
  buildStorefrontCanonicalCandidate,
  classifyStorefrontProduct,
  resolveStorefrontPublisher,
} from '../shared/storefront_classifier';
import {
  fetchBoutiquePreOrders,
  fetchLimitedGameNewsReleases,
  BoutiquePreOrder,
} from '../shared/physical_feeds';
import { type Env, invalidateSeriesScanCache } from './runtime_env';
import {
  fetchIgdbMetadataForTitles,
  type IgdbGameMeta,
  mergeMetadataJsonFields,
} from './igdb_client';
import {
  invalidateCatalogManifest,
  invalidateToysCatalogChunk,
  markCanonicalReleasesDirty,
  markCatalogChunksDirty,
  markDbDirty,
} from './catalog_snapshots';
import {
  applyWorkerCanonicalHierarchyMerge,
  ensureCanonicalReleaseForRetailOrBoutique,
  expandPlatformsWithRevisionSiblings,
  findIgdbWithRevisionSibling,
  findMatchWithRevisionSibling,
  handleMatchedCategoryAExistingBase,
  insertCatalogGameWithReleases,
  loadPlatformLookupMaps,
  loadWorkerCanonicalMergeRows,
  PlatformCatalogDedupeIndex,
  resolveTier4PositiveIdentity,
  verifyExistingGameReleasesWithCanonical,
  type WorkerCanonicalMergeRow,
} from './catalog_mutations';
import {
  buildBoutiqueFallbackGameId,
  dispatchDealPushNotifications,
  dispatchPhysicalAnnouncementNotifications,
  evaluateTrackingRulesForNewGames,
  isSeriesTrackable,
  parseValidGtinBarcode,
  slugifySegment,
} from './tracking_and_notifications';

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
    const dealClass = classifyStorefrontProduct({
      store: deal.store,
      title: deal.name,
      platform: deal.platform,
      productType: deal.productType,
      tags: deal.tags,
      categories: deal.categories,
      attributes: deal.attributes,
      condition: deal.condition,
      manufacturer: deal.manufacturer,
      categoryHint: deal.categoryHint,
      regionHint: deal.region,
    });
    if (deal.categoryHint !== 'toy' && !dealClass.isPhysicalGame) {
      continue;
    }
    const dealRegion = dealClass.region || 'USA';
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
      if (
        meta &&
        !dealClass.isBudgetReprint &&
        (meta.needsVerify || dealEditionVariant)
      ) {
        const didVerify = await verifyExistingGameReleasesWithCanonical(env, {
          gameId: stableId,
          platformId: meta.platform_id,
          title: meta.title,
          region: dealRegion,
          variants: dealEditionVariant ?? null,
          barcode: parseValidGtinBarcode(deal.upc),
          publisher: dealClass.publisher,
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
        resolvedRegion: string;
        resolvedPublisher: string | null;
      }
    >();

    for (const item of deals) {
      if (matchedDealItems.has(item) || item.categoryHint === 'toy') {
        continue;
      }
      const platformId = resolveRetailPlatformId(item.platform, item.name);
      if (!platformId || platformId <= 0) continue;
      const itemClass = classifyStorefrontProduct({
        store: item.store,
        title: item.name,
        platformId,
        platform: item.platform,
        productType: item.productType,
        tags: item.tags,
        categories: item.categories,
        attributes: item.attributes,
        condition: item.condition,
        manufacturer: item.manufacturer,
        categoryHint: item.categoryHint,
        regionHint: item.region,
      });
      if (!itemClass.isPhysicalGame || itemClass.isBudgetReprint) {
        continue;
      }
      const cleanedTitle = cleanRetailTitle(item.name);
      if (
        !cleanedTitle ||
        cleanedTitle.length < 2 ||
        isCanonicalNoiseTitle(cleanedTitle, platformId, null)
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
        resolvedRegion: itemClass.region || 'USA',
        resolvedPublisher: itemClass.publisher,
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
          region: entry.resolvedRegion,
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
        const dealPublisher = entry.resolvedPublisher;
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
                region: entry.resolvedRegion,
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
            region: entry.resolvedRegion,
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
          region: entry.resolvedRegion,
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
              slugSuffix:
                validBarcode || slugifySegment(entry.resolvedRegion) || 'usa',
              region: entry.resolvedRegion,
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
      resolvedRegion: string;
      resolvedPublisher: string | null;
    }
  >();

  let cappedIngest = false;
  for (const po of preOrders) {
    const platformId = resolveRetailPlatformId(po.platform, po.name);
    const poClass = classifyStorefrontProduct({
      store: po.store,
      title: po.name,
      platformId,
      platform: po.platform,
      productType: po.productType,
      tags: po.tags,
      categories: po.categories,
      attributes: po.attributes,
      condition: po.condition,
      manufacturer: po.manufacturer,
      categoryHint: po.categoryHint,
      regionHint: po.region,
    });
    if (!poClass.isPhysicalGame) {
      continue;
    }
    const resolvedRegion = poClass.region || 'USA';
    const cleanedTitle = cleanRetailTitle(po.name);
    if (!cleanedTitle || cleanedTitle.length < 2) continue;
    const normTitle = normalizeTitleForMatching(cleanedTitle);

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
      if (
        matchedMeta &&
        !poClass.isBudgetReprint &&
        (matchedMeta.needsVerify || poEditionVariant)
      ) {
        const didVerify = await verifyExistingGameReleasesWithCanonical(env, {
          gameId: matchedId,
          platformId: matchedMeta.platform_id,
          title: matchedMeta.title,
          region: resolvedRegion,
          variants: poEditionVariant ?? null,
          barcode: parseValidGtinBarcode(po.upc),
          publisher: poClass.publisher,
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
      poClass.isBudgetReprint ||
      isCanonicalNoiseTitle(cleanedTitle, platformId, null)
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
        resolvedRegion,
        resolvedPublisher: poClass.publisher,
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
        region: entry.resolvedRegion,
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
      const itemPublisher = entry.resolvedPublisher;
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
              region: entry.resolvedRegion,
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
          region: entry.resolvedRegion,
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
        region: entry.resolvedRegion,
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
            slugSuffix:
              validBarcode || slugifySegment(entry.resolvedRegion) || 'usa',
            region: entry.resolvedRegion,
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
    const candidate = buildStorefrontCanonicalCandidate({
      store: item.store,
      source: 'retail_catalog',
      platformId: normalizeLegacyPlatformId(rawPlatformId),
      rawTitle: item.name,
      platform: item.platform,
      productType: item.productType,
      tags: item.tags,
      categories: item.categories,
      attributes: item.attributes,
      condition: item.condition,
      manufacturer: item.manufacturer,
      barcode: parseValidGtinBarcode(item.upc),
      categoryHint: item.categoryHint,
      regionHint: item.region,
      defaultRegion: 'USA',
    });
    if (!candidate) continue;
    const key = `${candidate.platform_id}::${candidate.normalized_title}::${candidate.region}::${candidate.variants || ''}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    canonicalRows.push({
      platform_id: candidate.platform_id,
      raw_title: candidate.raw_title,
      normalized_title: candidate.normalized_title,
      region: candidate.region,
      variants: candidate.variants,
      rom_name: null,
      rom_crc: null,
      serial_code: null,
      barcode: candidate.barcode,
      publisher: candidate.publisher,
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

      const boutiqueClass = classifyStorefrontProduct({
        store: po.store,
        title: po.rawTitle || po.cleanTitle,
        platformId: effectivePlatformId,
        productType: po.productType,
        tags: po.tags,
        edition: po.edition,
        categoryHint: 'game',
        regionHint: po.region,
      });
      const isNonGameBoutiqueItem =
        !boutiqueClass.isPhysicalGame ||
        boutiqueClass.isBudgetReprint ||
        isCanonicalNoiseTitle(po.cleanTitle, effectivePlatformId, po.edition);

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
