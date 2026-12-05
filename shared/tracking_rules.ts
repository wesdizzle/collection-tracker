/**
 * SHARED TRACKING RULES SELECTION LOGIC
 *
 * Pure source-verified candidate selection for user series/platform tracking rules
 * (`user_tracking_rules`), shared identically by Worker autonomous ingestion/crons
 * and Stage 2 offline catalog remediation.
 */

import { normalizeRegionTokens, regionsOverlap } from './canonical_releases.js';
import {
  isPackInCompanionDemoRom,
  isRegionMatchingHome,
} from './source_format.js';

export type AutoSeekReleaseScope =
  'one_per_game' | 'unique_media' | 'all_releases';

export function normalizeAutoSeekReleaseScope(
  value: unknown,
): AutoSeekReleaseScope {
  if (value === 'all_releases') return 'all_releases';
  if (value === 'unique_media') return 'unique_media';
  return 'one_per_game';
}

export interface TrackingRuleDefinition {
  user_id: number;
  rule_type: 'series' | 'platform';
  match_value: string;
  target_status: number;
  region_scope: string;
  home_region: string;
  auto_seek_release_scope?: string | null;
  is_ignored?: number | boolean;
}

export interface TrackingRuleCandidateRelease {
  id: string;
  region: string | null;
  variants?: string | null;
  romName?: string | null;
  romCrc?: string | null;
  serialCode?: string | null;
  notes?: string | null;
  canonicalReleaseId?: number | string | null;
  verifiedSource?: string | null;
  isSourceVerified?: boolean | number | null;
}

export interface TrackingRuleGameInput {
  stableId: number;
  platformId: number;
  igdbId?: number | null;
  canonicalSeries?: string | null;
  /** false when canonicalSeries is only the game's own title (must not match series rules). */
  seriesTrackable?: boolean;
  title?: string;
  platformName?: string | null;
  gameSlug?: string;
  existingReleaseIds?: string[];
  isExistingCatalogGame?: boolean;
  isStorefrontUnlinked?: boolean;
  releases: TrackingRuleCandidateRelease[];
}

export interface PendingTrackingRuleTarget {
  userId: number;
  gameStableId: number;
  platformId: number;
  igdbId: number | null;
  releaseId: string;
  targetStatus: number;
  releaseScope: AutoSeekReleaseScope;
  allGameReleaseIds: string[];
  siblingSlotReleaseIds?: string[];
  mediaSlotKey?: string;
  matchedSeriesName: string | null;
  itemTitle: string;
  alertTitle: string;
  alertKeySuffix: string | null;
  itemSlug: string;
  platformName: string | null;
}

// Safe regex boundary: closed set of digital voucher / code-in-box packaging phrases in release notes.
const VOUCHER_OR_CODE_IN_BOX_RE =
  /\b(?:voucher|code\s+in\s+(?:the\s+)?box|download\s+code|digital\s+(?:code|voucher)|single[- ]use\s+(?:code|voucher))\b/i;

// Safe regex boundary: closed DAT/Nintendo Revised revision tokens (`Rev 1`, `Rev A`, `Rev 001`, `v1.1`).
const EXPLICIT_MEDIA_REVISION_RE =
  /\b(?:rev(?:ision)?\s*([a-z]|\d+(?:\.\d+)*)|v(\d+\.\d+(?:\.\d+)*[a-z]?))\b/i;

export function hasVoucherOrCodeInBoxNote(
  notes: string | null | undefined,
): boolean {
  if (!notes || !notes.trim()) return false;
  return VOUCHER_OR_CODE_IN_BOX_RE.test(notes);
}

/**
 * Extracts a normalized physical media revision token (e.g. `REV:1`, `REV:A`, `V:1.01`)
 * from release `variants` or DAT `romName`. Treats initial base revisions (`Rev 000`, `Rev 0`, `v1.0`)
 * as `null` so base prints share the canonical `base` media slot.
 */
export function extractExplicitMediaRevisionToken(
  variants?: string | null,
  romName?: string | null,
): string | null {
  const sources = [variants || '', romName || ''];
  for (const src of sources) {
    if (!src.trim()) continue;
    const match = EXPLICIT_MEDIA_REVISION_RE.exec(src);
    if (!match) continue;
    if (match[1]) {
      // Safe regex boundary: strips leading zeros from numeric cartridge/disc revision tokens (`001` -> `1`).
      const cleaned = match[1].trim().replace(/^0+(?=\d)/, '');
      if (cleaned === '0') continue;
      return `REV:${cleaned.toUpperCase()}`;
    }
    if (match[2]) {
      const ver = match[2].trim();
      // Safe regex boundary: treats `v1.0` / `v1.00` base semantic versions as initial base slot.
      if (/^1(?:\.0+)+$/i.test(ver)) continue;
      return `V:${ver.toUpperCase()}`;
    }
  }
  return null;
}

function getPreferredSlotSortTuple(rel: TrackingRuleCandidateRelease): number {
  let score = 0;
  if (hasVoucherOrCodeInBoxNote(rel.notes)) score += 100;
  if (rel.variants && rel.variants.trim()) score += 10;
  if (!rel.romCrc || !rel.romCrc.trim()) score += 2;
  return score;
}

export function isVerifiedDistinctMediaRelease(
  rel: TrackingRuleCandidateRelease,
  baseCrcUpper?: string | null,
): boolean {
  const crcUpper = (rel.romCrc || '').trim().toUpperCase();
  if (hasVoucherOrCodeInBoxNote(rel.notes)) {
    if (!crcUpper) return false;
    if (baseCrcUpper && crcUpper === baseCrcUpper) return false;
  }
  if (crcUpper.length > 0) return true;
  if ((rel.verifiedSource || '').trim().toLowerCase() === 'nintendo_revised') {
    return true;
  }
  return extractExplicitMediaRevisionToken(rel.variants, rel.romName) !== null;
}

/**
 * Computes a stable media slot key for each release of a game so that:
 * - Unvarianted Standard releases and packaging/voucher variants sharing no distinct revision
 *   or divergent CRC share the `'base'` slot (symmetric: owning Gold satisfies Standard).
 * - Distinct revisions (`Rev 001`, `Rev 1`, `Rev A`, `v1.1`) or divergent verified `romCrc`s
 *   receive distinct slot keys (`'rev:...'` / `'crc:...'`).
 */
export function buildReleaseMediaSlotMap(
  allGameReleases: TrackingRuleCandidateRelease[],
): Map<string, string> {
  const result = new Map<string, string>();
  if (!allGameReleases || allGameReleases.length === 0) return result;

  // Group overlapping regions into connected components so e.g. 'USA' and 'World'
  // (or 'USA' and 'USA, Europe') share base CRC resolution when computing slots.
  const regionGroups: Array<{
    releases: TrackingRuleCandidateRelease[];
  }> = [];

  for (const rel of allGameReleases) {
    const tokens = normalizeRegionTokens(rel.region);
    let targetGroup = regionGroups.find((g) =>
      g.releases.some((other) => {
        if (
          tokens.size === 0 &&
          normalizeRegionTokens(other.region).size === 0
        ) {
          return true;
        }
        return regionsOverlap(rel.region, other.region);
      }),
    );
    if (!targetGroup) {
      targetGroup = { releases: [] };
      regionGroups.push(targetGroup);
    }
    targetGroup.releases.push(rel);
  }

  for (const group of regionGroups) {
    // Identify primary base CRC in this region group (prefer non-voucher, non-revised, unvarianted).
    const unrevisedWithCrc = group.releases
      .filter((r) => {
        const crc = (r.romCrc || '').trim();
        if (!crc) return false;
        if (hasVoucherOrCodeInBoxNote(r.notes)) return false;
        return (
          extractExplicitMediaRevisionToken(r.variants, r.romName) === null
        );
      })
      .sort(
        (a, b) =>
          getPreferredSlotSortTuple(a) - getPreferredSlotSortTuple(b) ||
          a.id.localeCompare(b.id),
      );
    const primaryBaseCrc =
      unrevisedWithCrc[0]?.romCrc?.trim().toUpperCase() || null;

    for (const rel of group.releases) {
      const revToken = extractExplicitMediaRevisionToken(
        rel.variants,
        rel.romName,
      );
      const crcUpper = (rel.romCrc || '').trim().toUpperCase();
      const isVoucher = hasVoucherOrCodeInBoxNote(rel.notes);

      if (isVoucher && (!crcUpper || crcUpper === primaryBaseCrc)) {
        result.set(rel.id, 'base');
      } else if (revToken) {
        result.set(rel.id, `rev:${revToken}`);
      } else if (crcUpper && primaryBaseCrc && crcUpper !== primaryBaseCrc) {
        result.set(rel.id, `crc:${crcUpper}`);
      } else {
        result.set(rel.id, 'base');
      }
    }
  }

  return result;
}

/**
 * Computes which sibling `Seeking (2)` releases on the same game are satisfied when
 * `toggledRelease` transitions to `Owned (1)` or `Ordered (3)`, preserving
 * `Owned (1)`, `Ordered (3)`, and `Priority Seeking (4)`.
 */
export function selectSatisfiedSiblingSeekingReleaseIds(params: {
  scope: AutoSeekReleaseScope;
  toggledRelease: TrackingRuleCandidateRelease;
  allGameReleases: Array<
    TrackingRuleCandidateRelease & { ownershipStatus: number }
  >;
}): string[] {
  const { scope, toggledRelease, allGameReleases } = params;
  if (scope === 'all_releases') return [];
  if (!allGameReleases || allGameReleases.length === 0) return [];

  if (scope === 'one_per_game') {
    return allGameReleases
      .filter(
        (r) => r.id !== toggledRelease.id && Number(r.ownershipStatus) === 2,
      )
      .map((r) => r.id);
  }

  // scope === 'unique_media'
  const slotMap = buildReleaseMediaSlotMap(allGameReleases);
  const toggledSlot = slotMap.get(toggledRelease.id) ?? 'base';

  return allGameReleases
    .filter((r) => {
      if (r.id === toggledRelease.id) return false;
      if (Number(r.ownershipStatus) !== 2) return false;
      const siblingSlot = slotMap.get(r.id) ?? 'base';
      if (siblingSlot !== toggledSlot) return false;
      if (!toggledRelease.region && !r.region) return true;
      return regionsOverlap(toggledRelease.region, r.region);
    })
    .map((r) => r.id);
}

/**
 * Returns true only when a release has confirmed physical source verification
 * (`canonical_release_id IS NOT NULL`, verified DAT `rom_name`, or explicit
 * `isSourceVerified` flag). Unverified placeholder rows must never be auto-wishlisted.
 */
export function isTrackingReleaseSourceVerified(
  rel: TrackingRuleCandidateRelease,
): boolean {
  if (rel.canonicalReleaseId != null) {
    const cid = Number(rel.canonicalReleaseId);
    if (Number.isFinite(cid) && cid > 0) return true;
  }
  if (rel.romName && rel.romName.trim().length > 0) return true;
  return rel.isSourceVerified === true || Number(rel.isSourceVerified) === 1;
}

/**
 * Resolves all matching `(user, release)` pairs for a single game given active
 * `user_tracking_rules`, enforcing physical source verification before auto-wishlisting.
 */
export function selectTrackingRuleTargetsForGame(
  game: TrackingRuleGameInput,
  rules: TrackingRuleDefinition[],
  fallbackPlatformName?: string | null,
): PendingTrackingRuleTarget[] {
  if (!game.releases || game.releases.length === 0) return [];
  if (game.isStorefrontUnlinked === true) return [];

  const verifiedReleases = game.releases.filter(
    isTrackingReleaseSourceVerified,
  );
  if (verifiedReleases.length === 0) return [];

  const seriesLower =
    game.seriesTrackable === false
      ? ''
      : (game.canonicalSeries || '').trim().toLowerCase();
  const platStr = String(game.platformId);

  const ignoredPlatformsByUser = new Map<number, Set<string>>();
  const ignoredSeriesByUser = new Map<number, Set<string>>();
  for (const rule of rules) {
    if (Number(rule.is_ignored) !== 1) continue;
    const valLower = rule.match_value.trim().toLowerCase();
    if (!valLower) continue;
    if (rule.rule_type === 'platform') {
      let set = ignoredPlatformsByUser.get(rule.user_id);
      if (!set) {
        set = new Set<string>();
        ignoredPlatformsByUser.set(rule.user_id, set);
      }
      set.add(valLower);
    } else if (rule.rule_type === 'series') {
      let set = ignoredSeriesByUser.get(rule.user_id);
      if (!set) {
        set = new Set<string>();
        ignoredSeriesByUser.set(rule.user_id, set);
      }
      set.add(valLower);
    }
  }

  const matchedByUser = new Map<
    number,
    {
      targetStatus: number;
      regionScope: string;
      homeRegion: string;
      releaseScope: AutoSeekReleaseScope;
      matchedSeriesName: string | null;
    }
  >();

  for (const rule of rules) {
    if (Number(rule.is_ignored) === 1) continue;
    const valLower = rule.match_value.trim().toLowerCase();
    const matchedSeries =
      rule.rule_type === 'series' &&
      Boolean(seriesLower) &&
      valLower === seriesLower;
    const matchedPlatform =
      rule.rule_type === 'platform' && valLower === platStr;

    if (matchedSeries || matchedPlatform) {
      const prev = matchedByUser.get(rule.user_id);
      const seriesName = matchedSeries
        ? rule.match_value.trim()
        : (prev?.matchedSeriesName ?? null);
      if (!prev || rule.target_status > prev.targetStatus) {
        matchedByUser.set(rule.user_id, {
          targetStatus: rule.target_status || 2,
          regionScope: rule.region_scope || 'home',
          homeRegion: rule.home_region || 'USA',
          releaseScope: normalizeAutoSeekReleaseScope(
            rule.auto_seek_release_scope,
          ),
          matchedSeriesName: seriesName,
        });
      } else if (matchedSeries && !prev.matchedSeriesName) {
        prev.matchedSeriesName = rule.match_value.trim();
      }
    }
  }

  if (matchedByUser.size === 0) return [];

  const allGameReleaseIds = Array.from(
    new Set([
      ...(game.existingReleaseIds ?? []),
      ...game.releases.map((r) => r.id),
    ]),
  );
  const slotMap = buildReleaseMediaSlotMap(game.releases);
  const resolvedPlatformName =
    game.platformName ?? fallbackPlatformName ?? null;
  const baseItemTitle = game.title || game.canonicalSeries || '';
  const pending: PendingTrackingRuleTarget[] = [];

  for (const [userId, match] of matchedByUser.entries()) {
    if (ignoredPlatformsByUser.get(userId)?.has(platStr)) continue;
    if (seriesLower && ignoredSeriesByUser.get(userId)?.has(seriesLower)) {
      continue;
    }
    const candidateRels = verifiedReleases.filter(
      (r) =>
        !isPackInCompanionDemoRom(game.platformId, r.romName) &&
        (match.regionScope === 'any' ||
          match.regionScope === 'all' ||
          isRegionMatchingHome(r.region, match.homeRegion) ||
          (match.homeRegion === 'USA' && r.region === 'World')),
    );
    if (candidateRels.length === 0) continue;

    let targetRels: TrackingRuleCandidateRelease[];
    if (match.releaseScope === 'all_releases') {
      targetRels = candidateRels;
    } else if (match.releaseScope === 'unique_media') {
      const sorted = [...candidateRels].sort(
        (a, b) =>
          getPreferredSlotSortTuple(a) - getPreferredSlotSortTuple(b) ||
          (a.region === 'World' ? 1 : 0) - (b.region === 'World' ? 1 : 0),
      );
      const selected: TrackingRuleCandidateRelease[] = [];
      for (const cand of sorted) {
        const candSlot = slotMap.get(cand.id) ?? 'base';
        const alreadyCovered = selected.some(
          (prev) =>
            (slotMap.get(prev.id) ?? 'base') === candSlot &&
            ((!prev.region && !cand.region) ||
              regionsOverlap(prev.region, cand.region)),
        );
        if (!alreadyCovered) {
          selected.push(cand);
        }
      }
      targetRels = selected;
    } else {
      const sorted = [...candidateRels].sort(
        (a, b) =>
          (a.variants && a.variants.trim() ? 1 : 0) -
          (b.variants && b.variants.trim() ? 1 : 0),
      );
      targetRels = [sorted[0]];
    }

    for (const targetRel of targetRels) {
      const resolvedBaseTitle =
        baseItemTitle || match.matchedSeriesName || targetRel.id;
      const trimmedVariant = targetRel.variants?.trim() || '';
      const alertTitle =
        game.isExistingCatalogGame && trimmedVariant
          ? `${resolvedBaseTitle} — ${trimmedVariant}`
          : resolvedBaseTitle;
      const targetSlot = slotMap.get(targetRel.id) ?? 'base';
      const siblingSlotReleaseIds =
        match.releaseScope === 'unique_media'
          ? game.releases
              .filter(
                (r) =>
                  (slotMap.get(r.id) ?? 'base') === targetSlot &&
                  ((!r.region && !targetRel.region) ||
                    regionsOverlap(r.region, targetRel.region)),
              )
              .map((r) => r.id)
          : undefined;
      const mediaSlotKey =
        match.releaseScope === 'unique_media'
          ? `${targetSlot}::${Array.from(normalizeRegionTokens(targetRel.region)).sort().join(',') || 'unknown'}`
          : undefined;
      pending.push({
        userId,
        gameStableId: game.stableId,
        platformId: game.platformId,
        igdbId: game.igdbId ?? null,
        releaseId: targetRel.id,
        targetStatus: match.targetStatus,
        releaseScope: match.releaseScope,
        allGameReleaseIds,
        ...(siblingSlotReleaseIds ? { siblingSlotReleaseIds } : {}),
        ...(mediaSlotKey ? { mediaSlotKey } : {}),
        matchedSeriesName: match.matchedSeriesName,
        itemTitle: resolvedBaseTitle,
        alertTitle,
        alertKeySuffix:
          game.isExistingCatalogGame && trimmedVariant
            ? trimmedVariant.toLowerCase()
            : null,
        itemSlug: String(game.stableId),
        platformName: resolvedPlatformName,
      });
    }
  }

  return pending;
}
