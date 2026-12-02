/**
 * IGDB OAuth token lifecycle, MultiQuery search client, edition parsing, and metadata match helpers.
 */

import type { IgdbLocalizationEntry } from '../shared/queries';
import {
  getIgdbCompanionPlatformIds,
  getIgdbQueryPlatformIds,
} from '../shared/igdb_platforms';
import {
  buildDetailedIgdbMatchVariants,
  cleanTitleForIgdbLookup,
  extractPhysicalEditionForVariant,
  extractTitleSequelSignature,
  generateEditionSplitCandidates,
  normalizeDotHackSpelling,
  normalizeForIgdbMatch,
  normalizeTitleForMatching,
  parseComboCartConstituentTitles,
  stripIgdbEditionWrapper,
} from '../shared/title_matching';
import { type Env, workerCacheState } from './runtime_env';

export interface IgdbReleaseDateEntry {
  platform?: number | { id: number };
  region?: number;
  release_region?: number;
  date?: number;
}

export interface IgdbRelatedEditionRef {
  id: number;
  name?: string;
  platforms?: Array<number | { id: number }>;
}

const IGDB_RELEASE_REGION_PREFERENCES: Record<
  string,
  { primary: number[]; secondary: number[] }
> = {
  NA: { primary: [2], secondary: [8] },
  USA: { primary: [2], secondary: [8] },
  US: { primary: [2], secondary: [8] },
  'NORTH AMERICA': { primary: [2], secondary: [8] },
  CANADA: { primary: [2], secondary: [8] },
  EU: { primary: [1], secondary: [8] },
  EUROPE: { primary: [1], secondary: [8] },
  UK: { primary: [1], secondary: [8] },
  GERMANY: { primary: [1], secondary: [8] },
  FRANCE: { primary: [1], secondary: [8] },
  SPAIN: { primary: [1], secondary: [8] },
  ITALY: { primary: [1], secondary: [8] },
  AU: { primary: [3], secondary: [1, 8] },
  AUSTRALIA: { primary: [3], secondary: [1, 8] },
  NZ: { primary: [4, 3], secondary: [1, 8] },
  'NEW ZEALAND': { primary: [4, 3], secondary: [1, 8] },
  JP: { primary: [5], secondary: [7, 8] },
  JAPAN: { primary: [5], secondary: [7, 8] },
  AS: { primary: [7, 5], secondary: [8] },
  ASIA: { primary: [7, 5], secondary: [8] },
  KR: { primary: [9], secondary: [7, 8] },
  KOREA: { primary: [9], secondary: [7, 8] },
  CH: { primary: [6], secondary: [7, 8] },
  CHINA: { primary: [6], secondary: [7, 8] },
  BR: { primary: [10], secondary: [2, 8] },
  BRAZIL: { primary: [10], secondary: [2, 8] },
  WW: { primary: [8], secondary: [2, 1, 5] },
  WORLD: { primary: [8], secondary: [2, 1, 5] },
  WORLDWIDE: { primary: [8], secondary: [2, 1, 5] },
};

export function extractIgdbPlatformIds(
  platforms?: Array<number | { id: number }>,
): number[] {
  if (!Array.isArray(platforms)) return [];
  const out: number[] = [];
  for (const p of platforms) {
    const id = typeof p === 'number' ? p : p?.id;
    if (typeof id === 'number' && Number.isFinite(id)) {
      out.push(id);
    }
  }
  return out;
}

function toIsoDateFromIgdbValue(
  val: number | string | null | undefined,
): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    // Safe regex boundary: validates strict ISO YYYY-MM-DD calendar date format.
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    const iso = new Date(val * 1000).toISOString().split('T')[0];
    // Safe regex boundary: verifies serialized Unix-epoch date produces strict ISO YYYY-MM-DD format.
    return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
  }
  return null;
}

function subtractDaysFromIsoDate(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms - days * 86400 * 1000).toISOString().split('T')[0];
}

/**
 * Resolves the platform-specific (and region-preferred) ISO release date (`YYYY-MM-DD`)
 * from an IGDB `release_dates` array, enforcing hardware launch date floors and supporting
 * companion hardware IDs (Famicom `99` <-> NES `18`, Super Famicom `58` <-> SNES `19`,
 * PlayStation VR `165` <-> PS4 `48`, PlayStation VR2 `390` <-> PS5 `167`).
 * Only falls back to `fallbackFirstReleaseDate` when no platform-specific entry exists
 * and `fallbackFirstReleaseDate >= platformLaunchDate`.
 */
export function resolveIgdbPlatformReleaseDate(
  releaseDates: IgdbReleaseDateEntry[] | undefined | null,
  igdbPlatformId: number | null | undefined,
  platformLaunchDate: string | null | undefined,
  preferredRegion?: string | null,
  fallbackFirstReleaseDate?: number | string | null,
): string | null {
  const launchFloor = toIsoDateFromIgdbValue(platformLaunchDate);
  const fallbackIso = toIsoDateFromIgdbValue(fallbackFirstReleaseDate);

  if (
    !igdbPlatformId ||
    !Array.isArray(releaseDates) ||
    releaseDates.length === 0
  ) {
    if (fallbackIso && (!launchFloor || fallbackIso >= launchFloor)) {
      return fallbackIso;
    }
    return null;
  }

  const regionParts = (preferredRegion || 'USA')
    .split(',')
    .map((p) => p.trim().toUpperCase())
    .filter(Boolean);
  const isJapanPreferred =
    regionParts.length > 0 &&
    (regionParts[0] === 'JAPAN' || regionParts[0] === 'JP');

  const primaryRegionIds = new Set<number>();
  const secondaryRegionIds = new Set<number>();
  for (const part of regionParts) {
    const pref = IGDB_RELEASE_REGION_PREFERENCES[part];
    if (pref) {
      for (const r of pref.primary) primaryRegionIds.add(r);
      for (const r of pref.secondary) secondaryRegionIds.add(r);
    }
  }
  if (primaryRegionIds.size === 0) {
    primaryRegionIds.add(2);
    secondaryRegionIds.add(8);
  }

  const platformCandidates: Array<{ platId: number; floor: string | null }> =
    [];
  if (igdbPlatformId === 18 || igdbPlatformId === 99) {
    if (isJapanPreferred || igdbPlatformId === 99) {
      platformCandidates.push(
        { platId: 99, floor: '1983-07-15' },
        { platId: 18, floor: '1983-07-15' },
      );
    } else {
      platformCandidates.push(
        { platId: 18, floor: launchFloor || '1985-10-18' },
        { platId: 99, floor: '1983-07-15' },
      );
    }
  } else if (igdbPlatformId === 19 || igdbPlatformId === 58) {
    if (isJapanPreferred || igdbPlatformId === 58) {
      platformCandidates.push(
        { platId: 58, floor: '1990-11-21' },
        { platId: 19, floor: '1990-11-21' },
      );
    } else {
      platformCandidates.push(
        { platId: 19, floor: launchFloor || '1991-08-23' },
        { platId: 58, floor: '1990-11-21' },
      );
    }
  } else if (igdbPlatformId === 48 || igdbPlatformId === 165) {
    const primary = igdbPlatformId;
    const secondary = igdbPlatformId === 48 ? 165 : 48;
    platformCandidates.push(
      { platId: primary, floor: launchFloor || '2013-11-15' },
      { platId: secondary, floor: '2013-11-15' },
    );
  } else if (igdbPlatformId === 167 || igdbPlatformId === 390) {
    const primary = igdbPlatformId;
    const secondary = igdbPlatformId === 167 ? 390 : 167;
    platformCandidates.push(
      { platId: primary, floor: launchFloor || '2020-11-12' },
      { platId: secondary, floor: '2020-11-12' },
    );
  } else {
    platformCandidates.push({ platId: igdbPlatformId, floor: launchFloor });
  }

  for (const { platId, floor } of platformCandidates) {
    const explicitPlatFloor = floor ? subtractDaysFromIsoDate(floor, 60) : null;
    const validForPlat: Array<{ isoDate: string; reg: number | undefined }> =
      [];
    for (const entry of releaseDates) {
      const entryPlat =
        typeof entry.platform === 'number'
          ? entry.platform
          : entry.platform?.id;
      if (entryPlat !== platId) continue;
      const isoDate = toIsoDateFromIgdbValue(entry.date);
      if (!isoDate) continue;
      if (explicitPlatFloor && isoDate < explicitPlatFloor) continue;
      const reg = entry.release_region ?? entry.region;
      validForPlat.push({ isoDate, reg });
    }

    if (validForPlat.length === 0) continue;

    validForPlat.sort((a, b) => a.isoDate.localeCompare(b.isoDate));

    const primaryMatch = validForPlat.find(
      (v) => v.reg !== undefined && primaryRegionIds.has(v.reg),
    );
    if (primaryMatch) return primaryMatch.isoDate;

    const secondaryMatch = validForPlat.find(
      (v) =>
        v.reg === undefined || v.reg === null || secondaryRegionIds.has(v.reg),
    );
    if (secondaryMatch) return secondaryMatch.isoDate;

    return validForPlat[0].isoDate;
  }

  if (fallbackIso && (!launchFloor || fallbackIso >= launchFloor)) {
    return fallbackIso;
  }
  return null;
}

/**
 * Determines whether a base game candidate on a target platform should be suppressed
 * because its global `first_release_date` predates `platformLaunchDate` and IGDB links
 * a dedicated Remaster, Expanded Game, or Port on that target platform (or because a
 * related edition on that platform is already owned in the user's collection).
 */
export function shouldSuppressCrossGenBasePlatform(options: {
  game: {
    id: number;
    name?: string | null;
    first_release_date?: number | string | null;
    remasters?: IgdbRelatedEditionRef[];
    expanded_games?: IgdbRelatedEditionRef[];
    ports?: IgdbRelatedEditionRef[];
  };
  igdbPlatformId: number;
  platformLaunchDate?: string | null;
  isBaseVerifiedPhysicalOnPlatform?: boolean;
  isRelatedIgdbIdOwnedOnPlatform?: (relatedIgdbId: number) => boolean;
}): boolean {
  const {
    game,
    igdbPlatformId,
    platformLaunchDate,
    isBaseVerifiedPhysicalOnPlatform = false,
    isRelatedIgdbIdOwnedOnPlatform,
  } = options;

  const related = [
    ...(game.remasters || []),
    ...(game.expanded_games || []),
    ...(game.ports || []),
  ];
  if (related.length === 0) return false;

  const targetPlatSet = new Set(getIgdbCompanionPlatformIds(igdbPlatformId));
  const launchFloor = toIsoDateFromIgdbValue(platformLaunchDate);
  const firstRelIso = toIsoDateFromIgdbValue(game.first_release_date);
  const predatesPlatformLaunch = Boolean(
    launchFloor && firstRelIso && firstRelIso < launchFloor,
  );
  const normBaseName = normalizeTitleForMatching(game.name || '');

  for (const rel of related) {
    if (!rel || typeof rel.id !== 'number' || rel.id === game.id) continue;
    const relPlats = extractIgdbPlatformIds(rel.platforms);
    const relOnPlatform =
      relPlats.length === 0 || relPlats.some((pid) => targetPlatSet.has(pid));
    if (!relOnPlatform) continue;

    const isOwned = Boolean(isRelatedIgdbIdOwnedOnPlatform?.(rel.id));
    const normRelName = normalizeTitleForMatching(rel.name || '');
    const isSameOrRemasterName =
      !normRelName ||
      normRelName === normBaseName ||
      normRelName === `${normBaseName}remastered` ||
      normRelName.startsWith(normBaseName);

    if (isOwned && (predatesPlatformLaunch || normRelName === normBaseName)) {
      return true;
    }

    if (
      predatesPlatformLaunch &&
      !isBaseVerifiedPhysicalOnPlatform &&
      isSameOrRemasterName &&
      relPlats.some((pid) => targetPlatSet.has(pid))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Retrieves a valid Twitch Access Token for IGDB API queries.
 * Caches token in isolate memory to avoid redundant authentication requests.
 */
export async function getEdgeTwitchToken(env: Env): Promise<string | null> {
  if (
    workerCacheState.cachedTwitchToken &&
    workerCacheState.cachedTwitchToken.expiresAt > Date.now()
  ) {
    return workerCacheState.cachedTwitchToken.token;
  }
  const clientId = env.TWITCH_CLIENT_ID;
  const clientSecret = env.TWITCH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return null;
  }
  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'client_credentials',
  });
  const res = await fetch(
    `https://id.twitch.tv/oauth2/token?${params.toString()}`,
    {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
    },
  );
  if (!res.ok) {
    throw new Error(`Twitch OAuth failed: ${res.status} ${res.statusText}`);
  }
  const data = (await res.json()) as {
    access_token: string;
    expires_in: number;
  };
  workerCacheState.cachedTwitchToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 60) * 1000,
  };
  return data.access_token;
}

/**
 * Executes a query against the IGDB API endpoint.
 */
export async function queryIGDBEdge(
  endpoint: string,
  query: string,
  env: Env,
): Promise<unknown[]> {
  const token = await getEdgeTwitchToken(env);
  if (!token || !env.TWITCH_CLIENT_ID) {
    throw new Error(
      'IGDB credentials (TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET) not configured in Cloudflare Worker.',
    );
  }
  const url = `https://api.igdb.com/v4/${endpoint}`;
  const init: RequestInit = {
    method: 'POST',
    headers: {
      'Client-ID': env.TWITCH_CLIENT_ID,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'text/plain',
    },
    body: query,
    signal: AbortSignal.timeout(20000),
  };
  let res = await fetch(url, init);
  if (res.status === 429) {
    const retryAfterHeader = res.headers?.get?.('Retry-After');
    const parsedSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
    const delayMs = Number.isFinite(parsedSec)
      ? Math.max(0, Math.min(2000, Math.round(parsedSec * 1000)))
      : 1000;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
  }
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`IGDB API Error (${res.status}): ${errText}`);
  }
  return (await res.json()) as unknown[];
}

export function extractIgdbCoverImageUrl(cover?: {
  image_id?: string | null;
  url?: string | null;
}): string | null {
  if (cover?.image_id) {
    return `https://images.igdb.com/igdb/image/upload/t_cover_big/${cover.image_id}.jpg`;
  }
  if (cover?.url) {
    return (
      cover.url.startsWith('//') ? `https:${cover.url}` : cover.url
    ).replace('/t_thumb/', '/t_cover_big/');
  }
  return null;
}

export function normalizeIgdbGameLocalizations(
  locs: readonly IgdbLocalizationEntry[] | null | undefined,
): IgdbLocalizationEntry[] {
  if (!Array.isArray(locs) || locs.length === 0) return [];
  const normalized: IgdbLocalizationEntry[] = [];
  for (const loc of locs) {
    if (!loc || typeof loc !== 'object') continue;
    const regionObj =
      typeof loc.region === 'object' && loc.region !== null ? loc.region : null;
    const regionId =
      typeof loc.region === 'number'
        ? loc.region
        : regionObj?.id != null
          ? Number(regionObj.id)
          : null;
    const regionName = loc.region_name ?? regionObj?.name ?? null;
    const regionIdentifier =
      loc.region_identifier ?? regionObj?.identifier ?? null;
    const coverObj =
      typeof loc.cover === 'object' && loc.cover !== null ? loc.cover : null;
    const coverImageId = loc.cover_image_id ?? coverObj?.image_id ?? null;
    normalized.push({
      ...(loc.name ? { name: loc.name } : {}),
      ...(regionId != null && Number.isFinite(regionId)
        ? { region: regionId }
        : {}),
      ...(regionName ? { region_name: regionName } : {}),
      ...(regionIdentifier ? { region_identifier: regionIdentifier } : {}),
      ...(coverImageId ? { cover_image_id: coverImageId } : {}),
    });
  }
  return normalized;
}

export interface IgdbVersionParentInfo {
  id?: number;
  name?: string;
  url?: string;
  summary?: string;
  cover?: { image_id?: string; url?: string };
  genres?: Array<{ name: string }>;
  collections?: Array<{ name: string }>;
  franchises?: Array<{ name: string }>;
  platforms?: Array<number | { id: number }>;
  category?: number;
  game_type?: number;
  first_release_date?: number | string | null;
  release_dates?: IgdbReleaseDateEntry[];
  alternative_names?: Array<{ name: string; comment?: string }>;
  game_localizations?: IgdbLocalizationEntry[];
  dlcs?: number[];
  expansions?: number[];
  standalone_expansions?: number[];
}

export interface IgdbGameMeta {
  igdb_id: number;
  name: string | null;
  igdb_url: string | null;
  image_url: string | null;
  summary: string | null;
  genres: string | null;
  collections: string | null;
  franchises: string | null;
  collections_list?: string[];
  franchises_list?: string[];
  first_release_date: number | string | null;
  release_dates: IgdbReleaseDateEntry[];
  game_localizations?: IgdbLocalizationEntry[];
  metadata_json: string | null;
  game_type?: number | null;
  igdb_version_parent_id?: number | null;
  resolved_variant_label?: string | null;
  version_parent_igdb_id?: number | null;
  version_title?: string | null;
}

export interface IgdbSearchCandidate {
  id: number;
  name?: string;
  url?: string;
  summary?: string;
  first_release_date?: number | string | null;
  category?: number;
  game_type?: number;
  cover?: { image_id?: string; url?: string };
  version_parent?: IgdbVersionParentInfo | number | null;
  genres?: Array<{ name: string }>;
  collections?: Array<{ name: string }>;
  franchises?: Array<{ name: string }>;
  platforms?: Array<number | { id: number }>;
  alternative_names?: Array<{ name: string; comment?: string }>;
  game_localizations?: IgdbLocalizationEntry[];
  release_dates?: IgdbReleaseDateEntry[];
  remasters?: Array<number | IgdbRelatedEditionRef>;
  expanded_games?: Array<number | IgdbRelatedEditionRef>;
  ports?: Array<number | IgdbRelatedEditionRef>;
  dlcs?: number[];
  expansions?: number[];
  standalone_expansions?: number[];
}

export interface VersionParentMediaContext {
  sharesSingleBaseMedia?: boolean;
  hasDivergentPhysicalMedia?: boolean;
}

// Safe regex boundary: matches upstream voucher / Code-in-a-Box storefront and Switch revision
// labels (`code in a box`, `download code only`) that carry no physical game ROM.
const IGDB_VP_VOUCHER_OR_CIAB_RE =
  /\b(?:code[\s-]+in[\s-]+(?:a[\s-]+)?box|download\s+code\s+only)\b|\bno\s+(?:game|disc|cart(?:ridge)?)\s+(?:included|inside)\b/i;

function parseIgdbTimestampSeconds(
  value: number | string | null | undefined,
): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return null;
}

function resolveEarliestIgdbReleaseTimestampSeconds(
  firstReleaseDate: number | string | null | undefined,
  releaseDates: IgdbReleaseDateEntry[] | undefined,
  targetIgdbPlatformIds?: number | number[] | null,
): number | null {
  const allowedIds =
    targetIgdbPlatformIds == null
      ? null
      : Array.isArray(targetIgdbPlatformIds)
        ? targetIgdbPlatformIds.filter((n) => Number.isFinite(n) && n > 0)
        : targetIgdbPlatformIds > 0
          ? [targetIgdbPlatformIds]
          : null;
  let earliestPlatTs: number | null = null;
  for (const rd of releaseDates || []) {
    const rdPlat =
      typeof rd.platform === 'object' && rd.platform !== null
        ? Number(rd.platform.id)
        : Number(rd.platform);
    if (allowedIds && allowedIds.length > 0 && !allowedIds.includes(rdPlat)) {
      continue;
    }
    const ts = parseIgdbTimestampSeconds(rd.date);
    if (ts !== null && (earliestPlatTs === null || ts < earliestPlatTs)) {
      earliestPlatTs = ts;
    }
  }
  if (earliestPlatTs !== null) return earliestPlatTs;
  return parseIgdbTimestampSeconds(firstReleaseDate);
}

function extractVersionEditionLabel(
  childName: string | null | undefined,
  parentName: string | null | undefined,
): string | null {
  // Safe regex boundary: collapses whitespace runs in IGDB child/parent game names.
  const cleanChild = (childName || '').replace(/\s+/g, ' ').trim();
  if (!cleanChild) return null;
  // Safe regex boundary: collapses whitespace runs in IGDB version_parent.name.
  const cleanParent = (parentName || '').replace(/\s+/g, ' ').trim();
  if (
    cleanParent &&
    cleanChild.length > cleanParent.length &&
    cleanChild.toLowerCase().startsWith(cleanParent.toLowerCase())
  ) {
    // Safe regex boundary: strips leading separator punctuation after peeling version_parent prefix.
    const rest = cleanChild
      .slice(cleanParent.length)
      .replace(/^[\s:\-–—/|]+/, '')
      .trim();
    if (rest.length >= 2) return rest;
  }
  const extracted = extractPhysicalEditionForVariant(cleanChild).edition;
  return extracted || cleanChild;
}

export function classifyIgdbVersionParentEdition(
  candidate: {
    id: number;
    name?: string | null;
    category?: number;
    game_type?: number;
    first_release_date?: number | string | null;
    release_dates?: IgdbReleaseDateEntry[];
    dlcs?: number[];
    expansions?: number[];
    standalone_expansions?: number[];
    version_parent?: IgdbVersionParentInfo | number | null;
  },
  targetIgdbPlatformIds?: number | number[] | null,
  mediaContext?: VersionParentMediaContext,
): {
  classification: 'packaging' | 'followup';
  parentIgdbId: number;
  parentName: string;
  parent: IgdbVersionParentInfo;
  editionTitle: string | null;
} | null {
  const vp =
    typeof candidate.version_parent === 'object' &&
    candidate.version_parent !== null
      ? candidate.version_parent
      : null;
  if (!vp || !vp.id || !Number.isFinite(Number(vp.id)) || Number(vp.id) <= 0) {
    return null;
  }
  const parentIgdbId = Number(vp.id);
  if (parentIgdbId === Number(candidate.id)) return null;
  const parentName = (vp.name || '').trim();
  if (!parentName) return null;

  const vpPlatforms = extractIgdbPlatformIds(vp.platforms);
  if (vpPlatforms.length === 0) return null;
  if (targetIgdbPlatformIds != null) {
    const allowedIds = Array.isArray(targetIgdbPlatformIds)
      ? targetIgdbPlatformIds.filter((n) => Number.isFinite(n) && n > 0)
      : targetIgdbPlatformIds > 0
        ? [targetIgdbPlatformIds]
        : [];
    if (
      allowedIds.length > 0 &&
      !allowedIds.some((pid) => vpPlatforms.includes(pid))
    ) {
      return null;
    }
  }

  const parentNorm = normalizeTitleForMatching(parentName);
  const candName = (candidate.name || '').trim();
  const isEditionOfVersionParent = generateEditionSplitCandidates(
    candName,
  ).some(
    (s) =>
      s.kind !== 'plus' && normalizeTitleForMatching(s.base) === parentNorm,
  );
  if (
    !isEditionOfVersionParent &&
    parseComboCartConstituentTitles(candName).length >= 2
  ) {
    return null;
  }
  const editionTitle = extractVersionEditionLabel(candidate.name, parentName);
  const combinedLabel = `${candidate.name || ''} ${editionTitle || ''}`;

  // Step 1: Voucher-only / Code-in-a-Box editions share base media (or no physical game cart) -> Category A
  if (IGDB_VP_VOUCHER_OR_CIAB_RE.test(combinedLabel)) {
    return {
      classification: 'packaging',
      parentIgdbId,
      parentName,
      parent: vp,
      editionTitle,
    };
  }

  // Step 2: Complete-source physical media identity (same single disc/ROM vs divergent media)
  if (
    mediaContext?.sharesSingleBaseMedia &&
    !mediaContext.hasDivergentPhysicalMedia
  ) {
    return {
      classification: 'packaging',
      parentIgdbId,
      parentName,
      parent: vp,
      editionTitle,
    };
  }
  if (mediaContext?.hasDivergentPhysicalMedia) {
    return {
      classification: 'followup',
      parentIgdbId,
      parentName,
      parent: vp,
      editionTitle,
    };
  }

  // Step 3: IGDB structural causality — Expanded Game (game_type 9) or >=90d post-DLC/expansion edition
  const childKind = Number(candidate.game_type ?? candidate.category ?? 0);
  const childTs = resolveEarliestIgdbReleaseTimestampSeconds(
    candidate.first_release_date,
    candidate.release_dates,
    targetIgdbPlatformIds,
  );
  const parentTs = resolveEarliestIgdbReleaseTimestampSeconds(
    vp.first_release_date,
    vp.release_dates,
    targetIgdbPlatformIds,
  );
  const daysAfterParent =
    childTs !== null && parentTs !== null ? (childTs - parentTs) / 86400 : null;
  const parentHasPostLaunchAddons =
    (vp.dlcs?.length ?? 0) > 0 ||
    (vp.expansions?.length ?? 0) > 0 ||
    (vp.standalone_expansions?.length ?? 0) > 0;
  const hasPostLaunchDelta = daysAfterParent !== null && daysAfterParent >= 90;
  const isFollowUp =
    childKind === 9 ||
    (hasPostLaunchDelta &&
      (parentHasPostLaunchAddons ||
        childKind === 3 ||
        childKind === 8 ||
        childKind === 10 ||
        childKind === 11));
  const classification: 'packaging' | 'followup' = isFollowUp
    ? 'followup'
    : 'packaging';

  return {
    classification,
    parentIgdbId,
    parentName,
    parent: vp,
    editionTitle,
  };
}

export function mergeMetadataJsonFields(
  baseMetadataJson: string | null | undefined,
  updates: {
    versionParentIgdbId?: number | null;
    versionTitle?: string | null;
    clearVersionParent?: boolean;
    collectionsList?: readonly string[] | null;
    franchisesList?: readonly string[] | null;
    constituentGames?: unknown[] | null;
    gameType?: number | null;
    igdbVersionParentId?: number | null;
  },
): string | null {
  let obj: Record<string, unknown> = {};
  if (baseMetadataJson) {
    try {
      const parsed = JSON.parse(baseMetadataJson) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = { ...parsed };
      }
    } catch {
      // Fall back to fresh metadata object
    }
  }
  if (updates.clearVersionParent) {
    delete obj['version_parent_igdb_id'];
    delete obj['version_title'];
  } else if (
    updates.versionParentIgdbId != null &&
    Number.isFinite(updates.versionParentIgdbId) &&
    updates.versionParentIgdbId > 0
  ) {
    obj['version_parent_igdb_id'] = updates.versionParentIgdbId;
    if (updates.versionTitle && updates.versionTitle.trim()) {
      obj['version_title'] = updates.versionTitle.trim();
    }
  }
  if (updates.collectionsList && updates.collectionsList.length > 0) {
    obj['collections_list'] = Array.from(updates.collectionsList);
  }
  if (updates.franchisesList && updates.franchisesList.length > 0) {
    obj['franchises_list'] = Array.from(updates.franchisesList);
  }
  if (updates.constituentGames && updates.constituentGames.length > 0) {
    obj['constituent_games'] = updates.constituentGames;
  }
  if (updates.gameType != null && Number.isFinite(updates.gameType)) {
    obj['game_type'] = Number(updates.gameType);
  }
  if (
    updates.igdbVersionParentId != null &&
    Number.isFinite(updates.igdbVersionParentId) &&
    updates.igdbVersionParentId > 0
  ) {
    obj['igdb_version_parent_id'] = Number(updates.igdbVersionParentId);
  }
  return Object.keys(obj).length > 0 ? JSON.stringify(obj) : null;
}

export function mergeMetadataJsonWithVersionParent(
  baseMetadataJson: string | null | undefined,
  parentIgdbId: number,
  versionTitle: string | null | undefined,
): string {
  return (
    mergeMetadataJsonFields(baseMetadataJson, {
      versionParentIgdbId: parentIgdbId,
      versionTitle,
    }) || '{}'
  );
}

export const IGDB_VERSION_PARENT_SELECT_FIELDS =
  'version_parent.id, version_parent.name, version_parent.url, version_parent.summary, version_parent.genres.name, version_parent.collections.name, version_parent.franchises.name, version_parent.platforms, version_parent.category, version_parent.game_type, version_parent.alternative_names.name, version_parent.alternative_names.comment, version_parent.game_localizations.name, version_parent.game_localizations.region, version_parent.game_localizations.region.name, version_parent.game_localizations.region.identifier, version_parent.game_localizations.cover.image_id, version_parent.cover.image_id, version_parent.cover.url, version_parent.first_release_date, version_parent.release_dates.platform, version_parent.release_dates.region, version_parent.release_dates.release_region, version_parent.release_dates.date, version_parent.dlcs, version_parent.expansions, version_parent.standalone_expansions';

export const IGDB_MULTIQUERY_MAX = 10;

const IGDB_SEARCH_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'in',
  'of',
  'for',
  'with',
  'on',
  'at',
  'to',
  'by',
  'or',
  'from',
  'version',
  'edition',
  'vs',
  'vol',
  'volume',
  'featuring',
  'ft',
  'presents',
  'disney',
  'sega',
  'nintendo',
  'sony',
  'microsoft',
  'capcom',
  'konami',
  'namco',
  'square',
  'enix',
  'atari',
  'ubisoft',
  'ea',
  'marvel',
  'sid',
  'meier',
  'meiers',
  'tom',
  'clancy',
  'clancys',
  'lego',
  'nickelodeon',
  'lara',
  'croft',
  'walt',
  'pictures',
  'dreamworks',
  'hedgehog',
  'ds',
  'gba',
  'gbc',
  'n64',
  'nes',
  'snes',
  'ps3',
  'ps2',
  'ps1',
  'wii',
  'xbox',
  '3ds',
  'ps4',
  'ps5',
  'psvr',
  'psvr2',
  'nsw',
  'nsw2',
]);

export function sanitizeIgdbSearchTerm(title: string): string {
  // Safe regex boundary: escapes/strips Apicalypse search delimiter characters (quotes, backslashes, newlines, braces, semicolons).
  return (title || '')
    .replace(/["\\]/g, '')
    .replace(/[\r\n;{}]/g, ' ')
    .trim();
}

// Safe regex boundary: matches closed Arabic/Roman first-installment tokens (`1`/`I`) when expanding IGDB query variants.
const INTERCHANGEABLE_FIRST_NUMERAL_RE = /^(?:1|i)$/i;

// Safe regex boundary: matches closed low sequel numerals (`2-4`/`II-IV`) for IGDB search token variant expansion.
const INTERCHANGEABLE_SMALL_NUMERAL_RE = /^(?:[2-4]|ii|iii|iv)$/i;

/**
 * Extracts up to 4 longest significant alphanumeric tokens for IGDB `multiquery`
 * substring predicates so DAT punctuation differences (like `" - "` vs `":"`),
 * stripped edition/retail wrappers, dual-region ` ~ ` splits, and Roman/Arabic
 * sequel numerals still match upstream IGDB entries.
 */
export function buildIgdbSearchTokens(title: string): string[] {
  const rawLookup = cleanTitleForIgdbLookup(title || '') || title || '';
  // Safe regex boundary: splits dual-region ROM titles on standardized Redump/No-Intro " ~ " delimiter.
  const halves = rawLookup
    .split(/\s+~\s+/)
    .map((h) => h.trim())
    .filter(Boolean);
  const preferredHalf =
    halves.length > 1
      ? // Safe regex boundary: prefers secondary English Latin-letter half over first transliterated half when querying IGDB.
        halves.find((h, idx) => idx > 0 && /[a-z]/i.test(h)) || halves[0]
      : halves[0] || rawLookup;
  const wrapperStripped =
    stripIgdbEditionWrapper(preferredHalf) || preferredHalf;

  // Safe regex boundary: normalizes apostrophes/possessives and strips Apicalypse quotes/backslashes prior to Unicode token extraction.
  const cleaned = wrapperStripped
    .replace(/[\u2018\u2019\u201B\u2032`]/g, "'")
    .replace(/'s\b/gi, '')
    .replace(/["\\]/g, '');
  // Safe regex boundary: extracts Unicode letter/number tokens for Apicalypse substring clauses.
  const raw = cleaned.match(/[\p{L}\p{N}]+/gu) || [];
  const filtered = raw.filter(
    (t) =>
      // Safe regex boundary: keeps single-character Unicode numeral tokens alongside multi-char words.
      (t.length >= 2 || /^\p{N}$/u.test(t)) &&
      !IGDB_SEARCH_STOPWORDS.has(t.toLowerCase()),
  );
  let pool = filtered.length > 0 ? filtered : raw.filter((t) => t.length >= 1);

  // Drop interchangeable sequel numerals ('1'/'I' when >=2 non-numeral tokens remain,
  // or small '2'-'4'/'II'-'IV' when >=3 non-numeral tokens remain) so Roman vs Arabic
  // differences don't block IGDB substring search, while keeping two-digit sports years ('06').
  const nonNumeralCount = pool.filter(
    (t) =>
      !INTERCHANGEABLE_FIRST_NUMERAL_RE.test(t) &&
      !INTERCHANGEABLE_SMALL_NUMERAL_RE.test(t) &&
      // Safe regex boundary: checks purely ASCII digit token when counting non-numeral query words.
      !/^\d+$/.test(t),
  ).length;
  if (nonNumeralCount >= 2) {
    const withoutInterchangeable = pool.filter((t) => {
      if (INTERCHANGEABLE_FIRST_NUMERAL_RE.test(t)) return false;
      if (nonNumeralCount >= 3 && INTERCHANGEABLE_SMALL_NUMERAL_RE.test(t)) {
        return false;
      }
      return true;
    });
    if (withoutInterchangeable.length > 0) {
      pool = withoutInterchangeable;
    }
  }

  if (pool.length === 0) {
    pool = [sanitizeIgdbSearchTerm(title)].filter(Boolean);
  }
  const uniq: string[] = [];
  const seen = new Set<string>();
  for (const t of pool) {
    const key = t.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      uniq.push(t);
    }
  }
  uniq.sort((a, b) => b.length - a.length);
  return uniq.slice(0, 4);
}

const NON_MAINLINE_IGDB_CATEGORIES = new Set<number>([1, 2, 5, 6, 7, 13, 14]);

const MODERN_BOUTIQUE_IGDB_PLATFORMS = new Set<number>([
  48, 49, 130, 167, 169, 508,
]);

// Safe regex boundary: structural tie-in/episodic subtitle pattern (e.g. "The Video Game",
// "A Telltale Games Series") strictly gated by single-match IGDB platform ambiguity rejection.
const STRUCTURAL_TIEIN_OR_EPISODIC_SUBTITLE_RE =
  /^(?:the\s+(?:official\s+)?(?:video\s*)?game(?:\s+of\b.*)?|(?:a|the)\s+telltale(?:\s+games)?\s+series|the\s+complete\s+(?:first\s+season|adventure)|(?:the\s+)?complete\s+season)$/i;

function isMainlineOrRemasterCandidate(c: IgdbSearchCandidate): boolean {
  if (
    c.game_type != null &&
    NON_MAINLINE_IGDB_CATEGORIES.has(Number(c.game_type))
  ) {
    return false;
  }
  if (
    c.category != null &&
    NON_MAINLINE_IGDB_CATEGORIES.has(Number(c.category))
  ) {
    return false;
  }
  return true;
}

function splitTitlePrefixAndSubtitle(
  title: string,
): { prefix: string; subtitle: string } | null {
  // Safe regex boundary: splits Title: Subtitle or Title - Subtitle at first colon/dash delimiter.
  const m = (title || '')
    .trim()
    .match(/^([^:–—-]+?)\s*(?::|\s+[-–—]\s+)\s*(.+)$/);
  if (!m) return null;
  return { prefix: m[1].trim(), subtitle: m[2].trim() };
}

function splitTrailingSubtitle(
  title: string,
): { prefix: string; subtitle: string } | null {
  const trimmed = (title || '').trim();
  // Safe regex boundary: scans trailing colon delimiters to isolate rightmost subtitle clause.
  const colonMatches = Array.from(trimmed.matchAll(/\s*:\s+/g));
  // Safe regex boundary: scans spaced dash delimiters to isolate rightmost subtitle clause.
  const dashMatches = Array.from(trimmed.matchAll(/\s+[-–—]\s+/g));
  let bestIdx = -1;
  let bestLen = 0;
  for (const m of [...colonMatches, ...dashMatches]) {
    if (m.index !== undefined && m.index > bestIdx) {
      bestIdx = m.index;
      bestLen = m[0].length;
    }
  }
  if (bestIdx <= 0) return null;
  const prefix = trimmed.slice(0, bestIdx).trim();
  const subtitle = trimmed.slice(bestIdx + bestLen).trim();
  if (!prefix || !subtitle) return null;
  return { prefix, subtitle };
}

function extractBenignPrefixCandidates(title: string): string[] {
  const prefixes: string[] = [];
  let cur = (title || '').trim();
  for (let i = 0; i < 3; i++) {
    const split = splitTrailingSubtitle(cur);
    if (
      !split ||
      !STRUCTURAL_TIEIN_OR_EPISODIC_SUBTITLE_RE.test(split.subtitle)
    ) {
      break;
    }
    prefixes.push(split.prefix);
    cur = split.prefix;
  }
  return prefixes;
}

function hasDistinctiveShortTitle(title: string): boolean {
  const trimmed = (title || '').trim();
  // Safe regex boundary: splits whitespace tokens to ensure benign prefix fallback is not a bare 1-word stem.
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return true;
  return trimmed.length >= 5 && extractTitleSequelSignature(trimmed).length > 0;
}

/**
 * 3-tier strict IGDB candidate selector with sequel-parity and ambiguity rejection:
 *  - Tier 1: Exact normalized match (across cleaned, base-edition, swapped, and split variants)
 *            with primary name > alternative > localized precedence and native remaster upgrade.
 *  - Tier 2: Unique non-DLC native remaster / port / edition wrapper on `igdbPlatformId`.
 *  - Tier 3: Unique non-DLC benign-subtitle or longer-query-prefix match on `igdbPlatformId`.
 * Any ambiguity (>1 match in Tier 2 or Tier 3), short single-word alias collision,
 * or sequel mismatch is rejected (`null`).
 */
export function selectStrictIgdbMatch(
  candidates: IgdbSearchCandidate[],
  normalizedTitle: string,
  igdbPlatformId: number,
  options?: {
    platformLaunchDate?: string | null;
    hasBaseCanonicalRelease?: boolean;
    rawTitle?: string;
    companionPlatformIds?: number[];
  },
): IgdbSearchCandidate | null {
  if (!normalizedTitle) return null;
  const companionIds = new Set(
    options?.companionPlatformIds && options.companionPlatformIds.length > 0
      ? options.companionPlatformIds
      : getIgdbCompanionPlatformIds(igdbPlatformId),
  );
  const onPlatform = (candidates || []).filter((c) =>
    extractIgdbPlatformIds(c.platforms).some((pid) => companionIds.has(pid)),
  );
  if (onPlatform.length === 0) return null;

  const isModernPlatform = Array.from(companionIds).some((pid) =>
    MODERN_BOUTIQUE_IGDB_PLATFORMS.has(pid),
  );
  const rawTitle = options?.rawTitle?.trim() || '';
  const variantObjs = rawTitle
    ? buildDetailedIgdbMatchVariants(rawTitle, {
        allowBareSpecial: isModernPlatform,
        splitSlashAliases: companionIds.has(80),
      })
    : [];
  const variantMeta = variantObjs.map((v) => ({
    raw: v.title,
    isTildeHalf: v.isTildeHalf,
    // Safe regex boundary: counts whitespace-delimited words in variant title for Tier 3 prefix length guard.
    wordCount: v.title.split(/\s+/).filter(Boolean).length,
    strictNorm: normalizeTitleForMatching(v.title),
    igdbNorm: normalizeForIgdbMatch(v.title),
    sequelSig: extractTitleSequelSignature(v.title).join(','),
  }));
  const fallbackRawEntry = {
    raw: rawTitle,
    isTildeHalf: false,
    // Safe regex boundary: counts whitespace-delimited words in raw title for Tier 3 prefix length guard.
    wordCount: rawTitle.split(/\s+/).filter(Boolean).length,
    strictNorm: normalizedTitle,
    igdbNorm: rawTitle ? normalizeForIgdbMatch(rawTitle) : normalizedTitle,
    sequelSig: rawTitle ? extractTitleSequelSignature(rawTitle).join(',') : '',
  };
  const allEntries = variantMeta.length > 0 ? variantMeta : [fallbackRawEntry];

  const primaryExactEntry =
    variantMeta.length > 0 ? variantMeta[0] : fallbackRawEntry;
  const matchesEntryList = (
    candStr: string,
    entries: typeof allEntries,
    isPrimaryField: boolean,
  ): boolean => {
    if (!candStr) return false;
    const candStrict = normalizeTitleForMatching(candStr);
    const candIgdb = normalizeForIgdbMatch(candStr);
    const candSeq = rawTitle
      ? extractTitleSequelSignature(candStr).join(',')
      : '';
    return entries.some((entry) => {
      if (rawTitle && candSeq !== entry.sequelSig) return false;
      // Single-word regional ` ~ ` split halves (e.g. "Capture") cannot match vague
      // third-party alternative/localized names such as Wall-Defender's French alias.
      if (!isPrimaryField && entry.isTildeHalf && entry.wordCount < 2) {
        return false;
      }
      if (rawTitle) {
        return Boolean(entry.igdbNorm && candIgdb === entry.igdbNorm);
      }
      return Boolean(
        (entry.strictNorm && candStrict === entry.strictNorm) ||
        (entry.igdbNorm && candIgdb === entry.igdbNorm),
      );
    });
  };

  const resolveTier1ForEntries = (
    entries: typeof allEntries,
  ): IgdbSearchCandidate | null => {
    const matchesPrimaryName = (c: IgdbSearchCandidate) =>
      matchesEntryList(c.name || '', entries, true);
    const matchesAlternativeName = (c: IgdbSearchCandidate) =>
      (c.alternative_names || []).some((a) =>
        matchesEntryList(a.name || '', entries, false),
      );
    const matchesLocalized = (c: IgdbSearchCandidate) =>
      (c.game_localizations || []).some((l) =>
        matchesEntryList(l.name || '', entries, false),
      );

    const exactMatches = onPlatform.filter(
      (c) =>
        matchesPrimaryName(c) ||
        matchesAlternativeName(c) ||
        matchesLocalized(c),
    );
    if (exactMatches.length === 0) return null;

    const entryNormSet = new Set(
      entries
        .flatMap((e) => (rawTitle ? [e.igdbNorm] : [e.strictNorm, e.igdbNorm]))
        .filter(Boolean),
    );
    for (const match of exactMatches) {
      const relatedIds = new Set<number>(
        [
          ...(match.remasters || []),
          ...(match.expanded_games || []),
          ...(match.ports || []),
        ]
          .map((r) => (typeof r === 'number' ? r : r?.id))
          .filter(
            (id): id is number => typeof id === 'number' && id !== match.id,
          ),
      );
      const launchFloor = toIsoDateFromIgdbValue(options?.platformLaunchDate);
      const firstRelIso = toIsoDateFromIgdbValue(match.first_release_date);
      const predatesLaunch = Boolean(
        launchFloor && firstRelIso && firstRelIso < launchFloor,
      );

      if (
        !options?.hasBaseCanonicalRelease &&
        (predatesLaunch || relatedIds.size > 0)
      ) {
        const relatedCandidate = onPlatform.find((c) => {
          if (c.id === match.id) return false;
          const cNorm = normalizeTitleForMatching(c.name || '');
          const cIgdb = normalizeForIgdbMatch(c.name || '');
          if (relatedIds.has(c.id)) {
            if (entryNormSet.has(cNorm) || entryNormSet.has(cIgdb)) return true;
            if (
              predatesLaunch &&
              Array.from(entryNormSet).some((n) => cNorm === `${n}remastered`)
            ) {
              return true;
            }
          }
          if (
            predatesLaunch &&
            Array.from(entryNormSet).some((n) => cNorm === `${n}remastered`)
          ) {
            return true;
          }
          return false;
        });
        if (relatedCandidate) {
          return relatedCandidate;
        }
      }
    }

    const byName = onPlatform.find(matchesPrimaryName);
    if (byName) return byName;
    const byAlternative = onPlatform.find(matchesAlternativeName);
    if (byAlternative) return byAlternative;
    return onPlatform.find(matchesLocalized) || null;
  };

  // Tier 1a: Exact unstripped match first (preserves distinct editions when IGDB has them)
  const exactUnstripped = resolveTier1ForEntries([primaryExactEntry]);
  if (exactUnstripped) return exactUnstripped;

  // Tier 1b: Exact match across cleaned/edition-stripped/swapped/split variants
  if (allEntries.length > 1) {
    const exactVariant = resolveTier1ForEntries(allEntries.slice(1));
    if (exactVariant) return exactVariant;
  }

  // Tier 2: Unique non-DLC native remaster / port / edition wrapper on platform
  const mainlineOnPlatform = onPlatform.filter(isMainlineOrRemasterCandidate);
  const tier2Matches = mainlineOnPlatform.filter((c) => {
    const candNames: Array<{ str: string; isPrimary: boolean }> = [
      { str: c.name || '', isPrimary: true },
      ...(c.alternative_names || []).map((a) => ({
        str: a.name || '',
        isPrimary: false,
      })),
      ...(c.game_localizations || []).map((l) => ({
        str: l.name || '',
        isPrimary: false,
      })),
    ].filter((n) => Boolean(n.str));
    return candNames.some(({ str: candStr, isPrimary }) => {
      const stripped = stripIgdbEditionWrapper(candStr, {
        allowBareSpecial: true,
      });
      if (!stripped || stripped.toLowerCase() === candStr.toLowerCase()) {
        return false;
      }
      const candSeq = rawTitle
        ? extractTitleSequelSignature(candStr).join(',')
        : '';
      const candStrippedIgdb = normalizeForIgdbMatch(stripped);
      const candStrippedStrict = normalizeTitleForMatching(stripped);
      return allEntries.some((entry) => {
        if (!isPrimary && entry.isTildeHalf && entry.wordCount < 2) {
          return false;
        }
        if (rawTitle && candSeq !== entry.sequelSig) return false;
        if (rawTitle) {
          return Boolean(entry.igdbNorm && candStrippedIgdb === entry.igdbNorm);
        }
        return Boolean(
          (entry.igdbNorm && candStrippedIgdb === entry.igdbNorm) ||
          (entry.strictNorm && candStrippedStrict === entry.strictNorm),
        );
      });
    });
  });

  if (tier2Matches.length === 1) return tier2Matches[0];
  if (tier2Matches.length > 1) return null;

  const collapseTier3EditionDuplicates = (
    cands: IgdbSearchCandidate[],
  ): IgdbSearchCandidate | null => {
    if (cands.length === 1) return cands[0];
    if (cands.length === 0) return null;
    const byBase = new Map<string, IgdbSearchCandidate[]>();
    for (const c of cands) {
      const name = (c.name || '').trim();
      const base =
        stripIgdbEditionWrapper(name, { allowBareSpecial: true }) || name;
      const key = normalizeForIgdbMatch(base);
      if (!key) return null;
      const list = byBase.get(key) || [];
      list.push(c);
      byBase.set(key, list);
    }
    if (byBase.size !== 1) return null;
    const group = Array.from(byBase.values())[0];
    group.sort((a, b) => {
      const aClean = (a.name || '').trim();
      const bClean = (b.name || '').trim();
      const aIsBase =
        stripIgdbEditionWrapper(aClean, { allowBareSpecial: true }) === aClean;
      const bIsBase =
        stripIgdbEditionWrapper(bClean, { allowBareSpecial: true }) === bClean;
      if (aIsBase !== bIsBase) return aIsBase ? -1 : 1;
      if (aClean.length !== bClean.length) return aClean.length - bClean.length;
      return a.id - b.id;
    });
    return group[0];
  };

  // Tier 2b: Unique non-DLC trailing DX / Remaster <-> Remastered wrapper on platform
  // Safe regex boundary: strictly normalizes reissue trailer spelling when matching a unique
  // mainline platform-native IGDB entity.
  const DX_OR_REMASTER_TRAILER_RE =
    /\s*(?:[:\-–—]\s*|\s+)(?:dx|hd\s+remaster(?:ed)?|remaster(?:ed)?)$/i;
  if (tier2Matches.length === 0) {
    const dxMatches = mainlineOnPlatform.filter((c) => {
      const candBase = (c.name || '')
        .trim()
        .replace(DX_OR_REMASTER_TRAILER_RE, '')
        .trim();
      const candSeq = rawTitle
        ? extractTitleSequelSignature(c.name || '').join(',')
        : '';
      const candBaseNorm = normalizeForIgdbMatch(candBase);
      if (!candBaseNorm) return false;
      return allEntries.some((entry) => {
        if (rawTitle && candSeq !== entry.sequelSig) return false;
        const entryNoDx = normalizeForIgdbMatch(
          entry.raw.replace(DX_OR_REMASTER_TRAILER_RE, '').trim(),
        );
        return Boolean(entryNoDx && candBaseNorm === entryNoDx);
      });
    });
    if (dxMatches.length === 1) return dxMatches[0];
  }

  // Tier 2c: Unique non-DLC missing series-prefix or shared-brand trailing subtitle match
  if (tier2Matches.length === 0 && rawTitle) {
    const prefixMatches = mainlineOnPlatform.filter((c) => {
      const candNames = [
        c.name || '',
        ...(c.alternative_names || []).map((a) => a.name || ''),
        ...(c.game_localizations || []).map((l) => l.name || ''),
      ].filter(Boolean);
      const candSeq = extractTitleSequelSignature(c.name || '').join(',');
      return candNames.some((candStr) => {
        const candSplit = splitTitlePrefixAndSubtitle(candStr);
        if (!candSplit || candSplit.prefix.length < 3) return false;
        const suffixIgdb = normalizeForIgdbMatch(candSplit.subtitle);
        if (!suffixIgdb) return false;
        if (
          allEntries.some(
            (entry) =>
              !entry.isTildeHalf &&
              hasDistinctiveShortTitle(entry.raw) &&
              candSeq === entry.sequelSig &&
              entry.igdbNorm === suffixIgdb,
          )
        ) {
          return true;
        }
        // Shared-brand trailing subtitle ("Star Wars Jedi Outcast" -> "Star Wars: Jedi Knight II - Jedi Outcast")
        const trailSplit = splitTrailingSubtitle(candStr);
        if (!trailSplit) return false;
        const brandNorm = normalizeForIgdbMatch(candSplit.prefix);
        const lastNorm = normalizeForIgdbMatch(trailSplit.subtitle);
        // Safe regex boundary: counts whitespace words (>= 2) in shared-brand trailing subtitle.
        const lastWords = trailSplit.subtitle.split(/\s+/).filter(Boolean);
        const lastSeq = extractTitleSequelSignature(trailSplit.subtitle).join(
          ',',
        );
        if (
          brandNorm.length >= 6 &&
          lastNorm.length >= 8 &&
          lastWords.length >= 2
        ) {
          const combinedNorm = `${brandNorm}${lastNorm}`;
          return allEntries.some(
            (entry) =>
              !entry.isTildeHalf &&
              entry.igdbNorm === combinedNorm &&
              entry.sequelSig === lastSeq,
          );
        }
        return false;
      });
    });
    if (prefixMatches.length === 1) return prefixMatches[0];
  }

  // Tier 2d: Unique platform-native remake/remaster/expanded port (game_type/category 8..11)
  if (tier2Matches.length === 0 && rawTitle) {
    const remasterMatches = mainlineOnPlatform.filter((c) => {
      const kind = Number(c.game_type ?? c.category ?? 0);
      if (kind < 8 || kind > 11) return false;
      const candName = (c.name || '').trim();
      if (!candName || parseComboCartConstituentTitles(candName).length >= 2) {
        return false;
      }
      const candSeq = extractTitleSequelSignature(candName).join(',');
      const delimitedTrail = splitTrailingSubtitle(candName);
      const candTrail =
        delimitedTrail ??
        (() => {
          // Safe regex boundary: extracts single trailing non-delimited reissue word from IGDB remake/remaster entry.
          const sp = candName.match(/^(.{4,}?)\s+([A-Za-z0-9'-]+)$/);
          return sp ? { prefix: sp[1].trim(), subtitle: sp[2].trim() } : null;
        })();
      if (!candTrail) return false;
      if (
        // Safe regex boundary: blocks episodic chapter/part/volume installments from Tier 2d remaster matching.
        /\b(?:episode|chapter|part|vol(?:ume)?)\b/i.test(candTrail.subtitle)
      ) {
        return false;
      }
      const isExpandedDelimitedEdition =
        // Safe regex boundary: counts whitespace words (<= 4) in delimited IGDB remake/remaster subtitle.
        Boolean(delimitedTrail) && candTrail.subtitle.split(/\s+/).length <= 4;
      const isSingleTrailingReissueToken =
        delimitedTrail === null &&
        // Safe regex boundary: rejects purely numeric sequels from un-delimited single-token remaster match.
        !/^\d+$/.test(candTrail.subtitle) &&
        // Safe regex boundary: validates single alphabetic reissue token (HD, Royal, Reload, etc.).
        /^[a-z][a-z0-9'-]{1,15}$/i.test(candTrail.subtitle);
      if (!isExpandedDelimitedEdition && !isSingleTrailingReissueToken) {
        return false;
      }
      const baseNorm = normalizeForIgdbMatch(candTrail.prefix);
      return allEntries.some(
        (entry) =>
          !entry.isTildeHalf &&
          hasDistinctiveShortTitle(entry.raw) &&
          candSeq === entry.sequelSig &&
          entry.igdbNorm === baseNorm,
      );
    });
    if (remasterMatches.length === 1) return remasterMatches[0];
  }

  // Tier 3: Unique non-DLC benign-subtitle, longer-query-prefix, or truncated-subtitle match on platform
  if (!rawTitle) return null;
  const tier3Matches = mainlineOnPlatform.filter((c) => {
    const candName = (c.name || '').trim();
    if (!candName) return false;
    const candSeq = extractTitleSequelSignature(candName).join(',');
    const candSplit = splitTitlePrefixAndSubtitle(candName);

    return allEntries.some((entry) => {
      if (candSeq !== entry.sequelSig) return false;
      const candNorm = normalizeForIgdbMatch(candName);
      const qNorm = entry.igdbNorm;
      if (!candNorm || !qNorm) return false;

      // 3a: Query bare <-> Candidate has a structural tie-in or episodic subtitle
      // (blocks distinct subtitled games/sequels like "Ghost Recon 2: Summit Strike")
      if (
        candSplit &&
        normalizeForIgdbMatch(candSplit.prefix) === qNorm &&
        hasDistinctiveShortTitle(entry.raw) &&
        STRUCTURAL_TIEIN_OR_EPISODIC_SUBTITLE_RE.test(candSplit.subtitle)
      ) {
        return true;
      }

      // 3b: Query trailing benign subtitle <-> Candidate bare (e.g. "The Hobbit - The Prelude..." <-> "The Hobbit")
      const benignPrefixes = extractBenignPrefixCandidates(entry.raw);
      if (
        benignPrefixes.some(
          (prefix) =>
            normalizeForIgdbMatch(prefix) === candNorm &&
            hasDistinctiveShortTitle(candName),
        )
      ) {
        return true;
      }

      // 3c: Truncated long source title ("Like a Dragon: Pirate Yakuza" -> "Like a Dragon: Pirate Yakuza in Hawaii")
      if (
        !entry.isTildeHalf &&
        entry.wordCount >= 4 &&
        qNorm.length >= 16 &&
        candNorm.startsWith(qNorm) &&
        candNorm.length > qNorm.length
      ) {
        return true;
      }

      return false;
    });
  });

  if (tier3Matches.length === 1) return tier3Matches[0];
  const collapsedTier3 = collapseTier3EditionDuplicates(tier3Matches);
  if (collapsedTier3) return collapsedTier3;

  // Tier 3d: Reverse unique numbered-series console subtitle fallback on modern platforms when storefront/canonical
  // carries a descriptive subtitle omitted from IGDB (e.g. "9th Dawn III: Shadow of Erthil" -> "9th Dawn III").
  if (tier3Matches.length === 0 && isModernPlatform) {
    const queryPrefix = splitTitlePrefixAndSubtitle(
      cleanTitleForIgdbLookup(rawTitle) || rawTitle,
    );
    if (
      queryPrefix &&
      // Safe regex boundary: ensures Tier 3d reverse subtitle prefix has >= 2 whitespace tokens.
      queryPrefix.prefix.split(/\s+/).length >= 2 &&
      hasDistinctiveShortTitle(queryPrefix.prefix) &&
      extractTitleSequelSignature(queryPrefix.prefix).length > 0
    ) {
      const prefixNorm = normalizeForIgdbMatch(queryPrefix.prefix);
      const querySeq = extractTitleSequelSignature(rawTitle).join(',');
      if (prefixNorm && prefixNorm.length >= 6) {
        const candWithSamePrefix = onPlatform.filter((c) => {
          const cNorm = normalizeForIgdbMatch(c.name || '');
          return Boolean(cNorm && cNorm.startsWith(prefixNorm));
        });
        const exactBaseMatches = mainlineOnPlatform.filter((c) => {
          const candName = (c.name || '').trim();
          return (
            candWithSamePrefix.length === 1 &&
            normalizeForIgdbMatch(candName) === prefixNorm &&
            extractTitleSequelSignature(candName).join(',') === querySeq
          );
        });
        if (exactBaseMatches.length === 1) return exactBaseMatches[0];
      }
    }
  }
  return null;
}

export function toIgdbGameMeta(
  c: IgdbSearchCandidate,
  options?: { targetIgdbPlatformIds?: number | number[] | null },
): IgdbGameMeta {
  const vpClass = classifyIgdbVersionParentEdition(
    c,
    options?.targetIgdbPlatformIds ?? null,
  );
  if (vpClass?.classification === 'packaging') {
    const p = vpClass.parent;
    const rawParentType = p.game_type ?? p.category ?? null;
    const parentGameType =
      rawParentType != null && Number.isFinite(Number(rawParentType))
        ? Number(rawParentType)
        : null;
    const imageUrl =
      extractIgdbCoverImageUrl(p.cover) ?? extractIgdbCoverImageUrl(c.cover);
    const firstReleaseDate =
      p.first_release_date ?? c.first_release_date ?? null;
    const releaseDates =
      p.release_dates && p.release_dates.length > 0
        ? p.release_dates
        : c.release_dates || [];
    const locs = normalizeIgdbGameLocalizations(
      p.game_localizations && p.game_localizations.length > 0
        ? p.game_localizations
        : c.game_localizations || [],
    );
    const alts =
      p.alternative_names && p.alternative_names.length > 0
        ? p.alternative_names
        : c.alternative_names || [];
    const collections =
      (p.collections && p.collections.length > 0
        ? p.collections
        : c.collections
      )
        ?.map((x) => x.name.trim())
        .filter(Boolean) || [];
    const franchises =
      (p.franchises && p.franchises.length > 0 ? p.franchises : c.franchises)
        ?.map((x) => x.name.trim())
        .filter(Boolean) || [];
    const metaObj: Record<string, unknown> = {};
    if (locs.length > 0 || alts.length > 0) {
      metaObj['game_localizations'] = locs;
      metaObj['alternative_names'] = alts;
    }
    if (collections.length > 0) metaObj['collections_list'] = collections;
    if (franchises.length > 0) metaObj['franchises_list'] = franchises;
    if (parentGameType !== null) metaObj['game_type'] = parentGameType;
    return {
      igdb_id: vpClass.parentIgdbId,
      name: vpClass.parentName,
      igdb_url: p.url || c.url || null,
      image_url: imageUrl,
      summary: p.summary || c.summary || null,
      genres:
        (p.genres && p.genres.length > 0 ? p.genres : c.genres)
          ?.map((g) => g.name)
          .join(', ') || null,
      collections: collections.join(', ') || null,
      franchises: franchises.join(', ') || null,
      collections_list: collections.length > 0 ? collections : undefined,
      franchises_list: franchises.length > 0 ? franchises : undefined,
      first_release_date: firstReleaseDate,
      release_dates: releaseDates,
      ...(locs.length > 0 ? { game_localizations: locs } : {}),
      metadata_json:
        Object.keys(metaObj).length > 0 ? JSON.stringify(metaObj) : null,
      ...(parentGameType !== null ? { game_type: parentGameType } : {}),
      resolved_variant_label: vpClass.editionTitle,
    };
  }

  const vp =
    typeof c.version_parent === 'object' && c.version_parent !== null
      ? c.version_parent
      : null;
  const rawGameType = c.game_type ?? c.category ?? null;
  const resolvedGameType =
    rawGameType != null && Number.isFinite(Number(rawGameType))
      ? Number(rawGameType)
      : null;
  const resolvedVpId =
    vp?.id && Number.isFinite(Number(vp.id)) && Number(vp.id) > 0
      ? Number(vp.id)
      : typeof c.version_parent === 'number' &&
          Number.isFinite(c.version_parent) &&
          c.version_parent > 0
        ? c.version_parent
        : null;
  const imageUrl =
    extractIgdbCoverImageUrl(c.cover) ?? extractIgdbCoverImageUrl(vp?.cover);
  const firstReleaseDate =
    c.first_release_date ?? vp?.first_release_date ?? null;
  const releaseDates =
    c.release_dates && c.release_dates.length > 0
      ? c.release_dates
      : vp?.release_dates || [];
  const normalizedLocs = normalizeIgdbGameLocalizations(
    c.game_localizations && c.game_localizations.length > 0
      ? c.game_localizations
      : vp?.game_localizations || [],
  );
  const hasLocalized =
    normalizedLocs.length > 0 ||
    (c.alternative_names && c.alternative_names.length > 0);
  const collections =
    c.collections?.map((x) => x.name.trim()).filter(Boolean) || [];
  const franchises =
    c.franchises?.map((x) => x.name.trim()).filter(Boolean) || [];
  const baseObj: Record<string, unknown> = {};
  if (hasLocalized) {
    baseObj['game_localizations'] = normalizedLocs;
    baseObj['alternative_names'] = c.alternative_names || [];
  }
  if (collections.length > 0) baseObj['collections_list'] = collections;
  if (franchises.length > 0) baseObj['franchises_list'] = franchises;
  if (resolvedGameType !== null) baseObj['game_type'] = resolvedGameType;
  if (resolvedVpId !== null) baseObj['igdb_version_parent_id'] = resolvedVpId;
  const baseMetaJson =
    Object.keys(baseObj).length > 0 ? JSON.stringify(baseObj) : null;
  const metadataJson =
    vpClass?.classification === 'followup'
      ? mergeMetadataJsonFields(baseMetaJson, {
          versionParentIgdbId: vpClass.parentIgdbId,
          versionTitle: vpClass.editionTitle,
          gameType: resolvedGameType,
          igdbVersionParentId: resolvedVpId,
        })
      : baseMetaJson;
  return {
    igdb_id: c.id,
    name: c.name?.trim() || null,
    igdb_url: c.url || null,
    image_url: imageUrl,
    summary: c.summary || null,
    genres: c.genres?.map((g) => g.name).join(', ') || null,
    collections: collections.join(', ') || null,
    franchises: franchises.join(', ') || null,
    collections_list: collections.length > 0 ? collections : undefined,
    franchises_list: franchises.length > 0 ? franchises : undefined,
    first_release_date: firstReleaseDate,
    release_dates: releaseDates,
    ...(normalizedLocs.length > 0
      ? { game_localizations: normalizedLocs }
      : {}),
    metadata_json: metadataJson,
    ...(resolvedGameType !== null ? { game_type: resolvedGameType } : {}),
    ...(resolvedVpId !== null ? { igdb_version_parent_id: resolvedVpId } : {}),
    ...(vpClass?.classification === 'followup'
      ? {
          version_parent_igdb_id: vpClass.parentIgdbId,
          version_title: vpClass.editionTitle,
        }
      : {}),
  };
}

/**
 * Batch-resolves IGDB metadata for catalog titles via IGDB `multiquery`
 * (≤10 sub-queries per request). Never throws: on missing credentials or IGDB
 * errors it returns whatever was resolved so far (possibly an empty map).
 */
export async function fetchIgdbMetadataForTitles(
  env: Env,
  items: Array<{
    key: string;
    title: string;
    normalizedTitle: string;
    igdbPlatformId: number | null;
    trackerPlatformId?: number | null;
    platformLaunchDate?: string | null;
  }>,
  options?: {
    paceDelayMs?: number;
    enableSearchFallback?: boolean;
    maxSearchFallbacks?: number;
    onTransientError?: (err: unknown) => void;
  },
): Promise<Map<string, IgdbGameMeta>> {
  const out = new Map<string, IgdbGameMeta>();
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) return out;

  const eligible = items.filter(
    (i) =>
      ((i.igdbPlatformId && i.igdbPlatformId > 0) ||
        (i.trackerPlatformId != null &&
          getIgdbQueryPlatformIds(i.trackerPlatformId, i.igdbPlatformId)
            .length > 0)) &&
      i.normalizedTitle &&
      buildIgdbSearchTokens(i.title).length > 0,
  );
  const paceDelayMs = options?.paceDelayMs ?? (eligible.length > 30 ? 280 : 0);
  const enableSearchFallback =
    options?.enableSearchFallback ?? eligible.length <= 50;
  const maxSearchFallbacks = options?.maxSearchFallbacks ?? 8;
  let igdbRequestsSent = 0;
  let searchFallbacksUsed = 0;

  const resolveItemPlatformIds = (item: (typeof eligible)[number]): number[] =>
    item.trackerPlatformId != null
      ? getIgdbQueryPlatformIds(item.trackerPlatformId, item.igdbPlatformId)
      : getIgdbCompanionPlatformIds(item.igdbPlatformId as number);

  const matchCandidatesForItem = (
    item: (typeof eligible)[number],
    candidates: IgdbSearchCandidate[],
  ): IgdbSearchCandidate | null => {
    const resolvedPlatformIds = resolveItemPlatformIds(item);
    const effectiveIgdbPlatformId =
      item.igdbPlatformId && item.igdbPlatformId > 0
        ? item.igdbPlatformId
        : (resolvedPlatformIds[0] ?? 0);
    return selectStrictIgdbMatch(
      candidates,
      item.normalizedTitle,
      effectiveIgdbPlatformId,
      {
        rawTitle: item.title,
        platformLaunchDate: item.platformLaunchDate,
        companionPlatformIds: resolvedPlatformIds,
      },
    );
  };

  const runChunkPass = async (
    chunk: typeof eligible,
    getQueryTokens: (item: (typeof eligible)[number]) => string[],
  ) => {
    const body = chunk
      .map((item, idx) => {
        const tokens = getQueryTokens(item);
        if (tokens.length === 0) return null;
        const resolvedPlatformIds = resolveItemPlatformIds(item);
        if (resolvedPlatformIds.length === 0) return null;
        const platformIds = resolvedPlatformIds.join(',');
        const buildFieldClause = (field: string) =>
          tokens.length === 1
            ? `${field} ~ *"${tokens[0]}"*`
            : `(${tokens.map((t) => `${field} ~ *"${t}"*`).join(' & ')})`;
        // NOTE: IGDB `search` returns no rows inside multiquery sub-queries, and inner `*`
        // wildcards inside quotes are treated literally, so AND separate token substring filters
        // and apply strict normalized matching locally.
        return `query games "q${idx}" { fields id, name, url, summary, first_release_date, category, game_type, cover.image_id, cover.url, ${IGDB_VERSION_PARENT_SELECT_FIELDS}, genres.name, collections.name, franchises.name, platforms, alternative_names.name, alternative_names.comment, game_localizations.name, game_localizations.region, game_localizations.region.name, game_localizations.region.identifier, game_localizations.cover.image_id, release_dates.platform, release_dates.region, release_dates.release_region, release_dates.date, remasters, expanded_games, ports, dlcs, expansions, standalone_expansions; where platforms = (${platformIds}) & (${buildFieldClause('name')} | ${buildFieldClause('alternative_names.name')} | ${buildFieldClause('game_localizations.name')}); sort id asc; limit 50; };`;
      })
      .filter((q): q is string => Boolean(q))
      .join('\n');
    if (!body) return;
    if (igdbRequestsSent > 0 && paceDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, paceDelayMs));
    }
    igdbRequestsSent++;
    const res = (await queryIGDBEdge('multiquery', body, env)) as Array<{
      name: string;
      result?: IgdbSearchCandidate[];
    }>;
    for (const entry of res || []) {
      // Safe regex boundary: strips query index prefix (`q0`, `q1`, ...) returned by IGDB multiquery responses.
      const idx = parseInt((entry.name || '').replace(/^q/, ''), 10);
      const item = Number.isFinite(idx) ? chunk[idx] : undefined;
      if (!item) continue;
      const match = matchCandidatesForItem(item, entry.result || []);
      if (match) {
        out.set(
          item.key,
          toIgdbGameMeta(match, {
            targetIgdbPlatformIds: resolveItemPlatformIds(item),
          }),
        );
      }
    }
  };

  for (let start = 0; start < eligible.length; start += IGDB_MULTIQUERY_MAX) {
    const chunk = eligible.slice(start, start + IGDB_MULTIQUERY_MAX);
    try {
      await runChunkPass(chunk, (item) => buildIgdbSearchTokens(item.title));
      // Safe regex boundary: matches standardized Redump/No-Intro `" ~ "` dual-region title separator on retries.
      const tildeRetries = chunk.filter(
        (item) => !out.has(item.key) && /\s+~\s+/.test(item.title),
      );
      if (tildeRetries.length > 0) {
        await runChunkPass(tildeRetries, (item) => {
          // Safe regex boundary: splits dual-region ROM titles on `" ~ "` validated above.
          const halves = item.title
            .split(/\s+~\s+/)
            .map((h) => h.trim())
            .filter(Boolean);
          return buildIgdbSearchTokens(halves[0] || item.title);
        });
      }
      const subtitlePrefixRetries = chunk
        .map((item) => {
          // Safe regex boundary: skips dual-region `" ~ "` titles already retried via `tildeRetries`.
          if (out.has(item.key) || /\s+~\s+/.test(item.title)) return null;
          const cleaned = cleanTitleForIgdbLookup(item.title) || item.title;
          const benignPrefixes = extractBenignPrefixCandidates(cleaned);
          const targetPrefix =
            benignPrefixes.length > 0
              ? benignPrefixes[benignPrefixes.length - 1]
              : '';
          if (!targetPrefix || !hasDistinctiveShortTitle(targetPrefix)) {
            return null;
          }
          return { item, targetPrefix };
        })
        .filter(
          (
            entry,
          ): entry is {
            item: (typeof eligible)[number];
            targetPrefix: string;
          } => entry !== null,
        );
      if (subtitlePrefixRetries.length > 0) {
        const prefixByKey = new Map(
          subtitlePrefixRetries.map((e) => [e.item.key, e.targetPrefix]),
        );
        await runChunkPass(
          subtitlePrefixRetries.map((e) => e.item),
          (item) =>
            buildIgdbSearchTokens(prefixByKey.get(item.key) || item.title),
        );
      }

      // Neo Geo AES/X dual Japanese/English ` / ` dumps: retry per slash half
      // Safe regex boundary: matches Redump/MAME dual-language `" / "` title delimiter for Neo Geo (`platformId === 80`) retries.
      const neoGeoSlashRetries = chunk.filter(
        (item) =>
          !out.has(item.key) &&
          // Safe regex boundary: matches bilingual " / " title separator for Neo Geo retries.
          /\s+\/\s+/.test(item.title) &&
          resolveItemPlatformIds(item).includes(80),
      );
      if (neoGeoSlashRetries.length > 0) {
        for (const halfIdx of [1, 0]) {
          const pending = neoGeoSlashRetries.filter(
            (item) => !out.has(item.key),
          );
          if (pending.length === 0) break;
          await runChunkPass(pending, (item) => {
            // Safe regex boundary: splits bilingual Neo Geo title halves on `" / "`.
            const parts = item.title
              .split(/\s+\/\s+/)
              .map((p) => p.trim())
              .filter(Boolean);
            return buildIgdbSearchTokens(parts[halfIdx] || item.title);
          });
        }
      }

      // Split camelCase boundary tokens on retry (e.g. "WhiteDay" -> "White Day")
      // so compound proper nouns like "SingStar" stay intact on the primary pass.
      // Safe regex boundary: detects fused camelCase word boundaries (`WhiteDay`) for secondary IGDB token search.
      const camelCaseRetries = chunk.filter(
        (item) => !out.has(item.key) && /[a-z][A-Z]/.test(item.title),
      );
      if (camelCaseRetries.length > 0) {
        await runChunkPass(camelCaseRetries, (item) =>
          buildIgdbSearchTokens(
            // Safe regex boundary: inserts word space at ASCII lower-to-upper and acronym-to-capital camelCase boundaries.
            item.title
              .replace(/([a-z])([A-Z])/g, '$1 $2')
              .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2'),
          ),
        );
      }

      // Relaxed top-2 token retry catches accent mismatches ("Cafe" vs "Café") and acronym noise ("PES")
      const relaxedTokenRetries = chunk.filter((item) => {
        if (out.has(item.key)) return false;
        const toks = buildIgdbSearchTokens(item.title);
        return toks.length >= 3;
      });
      if (relaxedTokenRetries.length > 0) {
        await runChunkPass(relaxedTokenRetries, (item) => {
          const toks = buildIgdbSearchTokens(item.title);
          // Safe regex boundary: closed short prefix/tag tokens (`PES`, `DOT`, `DX`, `HD`, `Special`) skipped when truncating to 2 query tokens.
          const nonAcronym = toks.filter(
            (t) => !/^(?:pes|dot|dx|hd|special)$/i.test(t),
          );
          const trimmed = nonAcronym.length >= 2 ? nonAcronym : toks;
          return trimmed.slice(0, 2);
        });
      }

      // Guarded IGDB /v4/games `search` fallback for punctuation/translation deviations (".hack//G.U.")
      if (enableSearchFallback) {
        const searchCandidates = chunk.filter(
          (item) =>
            !out.has(item.key) &&
            searchFallbacksUsed < maxSearchFallbacks &&
            resolveItemPlatformIds(item).length > 0,
        );
        for (const item of searchCandidates) {
          if (searchFallbacksUsed >= maxSearchFallbacks) break;
          const cleaned = sanitizeIgdbSearchTerm(
            normalizeDotHackSpelling(
              cleanTitleForIgdbLookup(item.title) || item.title,
            ),
          );
          if (!cleaned || cleaned.length < 3) continue;
          const platformIds = resolveItemPlatformIds(item).join(',');
          if (igdbRequestsSent > 0 && paceDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, paceDelayMs));
          }
          igdbRequestsSent++;
          searchFallbacksUsed++;
          const query = `search "${cleaned}"; fields id, name, url, summary, first_release_date, category, game_type, cover.image_id, cover.url, ${IGDB_VERSION_PARENT_SELECT_FIELDS}, genres.name, collections.name, franchises.name, platforms, alternative_names.name, alternative_names.comment, game_localizations.name, game_localizations.region, game_localizations.region.name, game_localizations.region.identifier, game_localizations.cover.image_id, release_dates.platform, release_dates.region, release_dates.release_region, release_dates.date, remasters, expanded_games, ports, dlcs, expansions, standalone_expansions; where platforms = (${platformIds}); limit 15;`;
          const found = (await queryIGDBEdge(
            'games',
            query,
            env,
          )) as IgdbSearchCandidate[];
          const match = matchCandidatesForItem(item, found || []);
          if (match) {
            out.set(
              item.key,
              toIgdbGameMeta(match, {
                targetIgdbPlatformIds: resolveItemPlatformIds(item),
              }),
            );
          }
        }
      }
    } catch (err) {
      console.error('[IGDB] multiquery metadata lookup failed:', err);
      options?.onTransientError?.(err);
      break;
    }
  }
  return out;
}
