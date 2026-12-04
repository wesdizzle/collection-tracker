/**
 * CENTRALIZED IGDB <-> TRACKER PLATFORM COMPATIBILITY LAYER
 *
 * PlayStation VR (`165`) and PlayStation VR2 (`390`) are tracked on IGDB as
 * standalone platform IDs, whereas physical catalog sources and user tracking
 * consolidate them under PlayStation 4 (`34`) and PlayStation 5 (`35`).
 *
 * Outbound IGDB queries expand `34 -> [48, 165]` and `35 -> [167, 390]`, and
 * inbound IGDB responses fold `165 -> 34` and `390 -> 35`.
 */

/** Retired child platform IDs mapped to their canonical base tracker platform IDs. */
export const LEGACY_PLATFORM_CONSOLIDATION: Record<number, number> = {
  51: 34, // PlayStation VR -> PlayStation 4
  52: 35, // PlayStation VR2 -> PlayStation 5
  53: 13, // Famicom -> Nintendo Entertainment System / Famicom
};

/**
 * Hardware-revision cartridge platforms whose physical releases are backward/forward
 * compatible or commonly grouped under the parent console on retail storefronts
 * (`Nintendo 3DS` 23 <-> `New Nintendo 3DS` 25, `Game Boy` 14 <-> `Game Boy Color` 18).
 */
export const HARDWARE_REVISION_SIBLING_MAP: Record<number, number> = {
  23: 25,
  25: 23,
  14: 18,
  18: 14,
  56: 57,
  57: 56,
};

/** Returns the paired hardware-revision sibling platform ID, if any. */
export function getHardwareRevisionSiblingPlatformId(
  platformId: number,
): number | null {
  return HARDWARE_REVISION_SIBLING_MAP[platformId] ?? null;
}

/** Maps IGDB platform IDs to Collection Tracker base platform IDs. */
export const IGDB_PLATFORM_TO_TRACKER_PLATFORM: Record<number, number> = {
  18: 13, // Nintendo Entertainment System
  99: 13, // Family Computer -> NES / Famicom
  19: 15, // Super Nintendo Entertainment System
  58: 15, // Super Famicom -> SNES / Super Famicom
  48: 34, // PlayStation 4
  165: 34, // PlayStation VR -> PlayStation 4
  167: 35, // PlayStation 5
  390: 35, // PlayStation VR2 -> PlayStation 5
  123: 57, // WonderSwan Color
  124: 57, // SwanCrystal -> WonderSwan Color
};

/** Companion IGDB platform IDs queried together for a unified tracker platform. */
export const TRACKER_PLATFORM_TO_IGDB_QUERY_IDS: Record<
  number,
  readonly number[]
> = {
  6: [62, 410], // Atari Jaguar + Atari Jaguar CD
  9: [80, 79], // Neo Geo AES + Neo Geo MVS
  12: [377, 80, 79], // Neo Geo X + Neo Geo AES/MVS
  13: [18, 99], // NES + Family Computer
  15: [19, 58], // SNES + Super Famicom
  25: [137, 37], // New Nintendo 3DS + Nintendo 3DS
  34: [48, 165], // PS4 + PSVR
  35: [167, 390], // PS5 + PSVR2
  57: [123, 124], // WonderSwan Color + SwanCrystal
};

/** Alias IGDB platform IDs (`[aliasId, primaryIgdbId]`) merged onto a shared local platform. */
export const IGDB_PLATFORM_ALIAS_PAIRS: ReadonlyArray<
  readonly [aliasIgdbId: number, primaryIgdbId: number]
> = [
  [99, 18], // Family Computer -> NES
  [58, 19], // Super Famicom -> SNES
  [165, 48], // PlayStation VR -> PS4
  [390, 167], // PlayStation VR2 -> PS5
  [124, 123], // SwanCrystal -> WonderSwan Color
];

/**
 * Normalizes retired PSVR (`51`) and PSVR2 (`52`) tracker platform IDs onto PS4 (`34`) and PS5 (`35`).
 */
export function normalizeLegacyPlatformId(platformId: number): number {
  return LEGACY_PLATFORM_CONSOLIDATION[platformId] ?? platformId;
}

/**
 * Returns the companion IGDB platform IDs paired with `igdbPlatformId`
 * (NES/Famicom, SNES/Super Famicom, Jaguar/Jaguar CD, Neo Geo AES/MVS/X,
 * New 3DS->3DS, PS4/PSVR, PS5/PSVR2).
 */
export function getIgdbCompanionPlatformIds(igdbPlatformId: number): number[] {
  switch (igdbPlatformId) {
    case 18:
      return [18, 99];
    case 99:
      return [99, 18];
    case 19:
      return [19, 58];
    case 58:
      return [58, 19];
    case 62:
      return [62, 410];
    case 410:
      return [410, 62];
    case 80:
      return [80, 79];
    case 79:
      return [79, 80];
    case 377:
      return [377, 80, 79];
    case 137:
      return [137, 37];
    case 48:
      return [48, 165];
    case 165:
      return [165, 48];
    case 167:
      return [167, 390];
    case 390:
      return [390, 167];
    case 123:
      return [123, 124];
    case 124:
      return [124, 123];
    default:
      return [igdbPlatformId];
  }
}

/**
 * Returns outbound IGDB platform IDs to query for a Collection Tracker `trackerPlatformId`,
 * expanding PS4 (`34`) -> `[48, 165]` and PS5 (`35`) -> `[167, 390]`.
 */
export function getIgdbQueryPlatformIds(
  trackerPlatformId: number,
  defaultIgdbId?: number | null,
): number[] {
  const normalizedId = normalizeLegacyPlatformId(trackerPlatformId);
  const mapped = TRACKER_PLATFORM_TO_IGDB_QUERY_IDS[normalizedId];
  if (mapped) {
    return [...mapped];
  }
  if (
    typeof defaultIgdbId === 'number' &&
    Number.isFinite(defaultIgdbId) &&
    defaultIgdbId > 0
  ) {
    return getIgdbCompanionPlatformIds(defaultIgdbId);
  }
  return [];
}

/**
 * Resolves an incoming IGDB platform ID onto a Collection Tracker base platform ID,
 * folding IGDB PSVR (`165`) -> PS4 (`34`) and PSVR2 (`390`) -> PS5 (`35`).
 */
export function mapIgdbPlatformIdToTrackerPlatformId(
  igdbId: number,
  fallbackTrackerId?: number | null,
): number | null {
  if (IGDB_PLATFORM_TO_TRACKER_PLATFORM[igdbId] !== undefined) {
    return IGDB_PLATFORM_TO_TRACKER_PLATFORM[igdbId];
  }
  if (
    typeof fallbackTrackerId === 'number' &&
    Number.isFinite(fallbackTrackerId)
  ) {
    return normalizeLegacyPlatformId(fallbackTrackerId);
  }
  return null;
}

/**
 * Registers secondary/VR IGDB platform aliases (Famicom, Super Famicom, PSVR, PSVR2)
 * onto an `igdbId -> platform` lookup map without creating separate tracker platforms.
 */
export function registerIgdbAliasPlatforms<T>(byIgdbId: Map<number, T>): void {
  for (const [aliasIgdbId, primaryIgdbId] of IGDB_PLATFORM_ALIAS_PAIRS) {
    const primary = byIgdbId.get(primaryIgdbId);
    if (primary && !byIgdbId.has(aliasIgdbId)) {
      byIgdbId.set(aliasIgdbId, primary);
    }
  }
}
