/**
 * SHARED TRACKING RULES SELECTION LOGIC
 *
 * Pure source-verified candidate selection for user series/platform tracking rules
 * (`user_tracking_rules`), shared identically by Worker autonomous ingestion/crons
 * and Stage 2 offline catalog remediation.
 */

import {
  isPackInCompanionDemoRom,
  isRegionMatchingHome,
} from './source_format.js';

export type AutoSeekReleaseScope = 'one_per_game' | 'all_releases';

export function normalizeAutoSeekReleaseScope(
  value: unknown,
): AutoSeekReleaseScope {
  return value === 'all_releases' ? 'all_releases' : 'one_per_game';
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
  matchedSeriesName: string | null;
  itemTitle: string;
  alertTitle: string;
  alertKeySuffix: string | null;
  itemSlug: string;
  platformName: string | null;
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
      pending.push({
        userId,
        gameStableId: game.stableId,
        platformId: game.platformId,
        igdbId: game.igdbId ?? null,
        releaseId: targetRel.id,
        targetStatus: match.targetStatus,
        releaseScope: match.releaseScope,
        allGameReleaseIds,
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
