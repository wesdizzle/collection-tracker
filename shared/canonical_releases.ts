/**
 * CANONICAL RELEASES & PHYSICAL VERIFICATION ENGINE
 *
 * Provides high-performance physical release normalization, deduplication,
 * multi-tier confirmation heuristics, and physical publisher catalog matching.
 *
 * Designed to operate within zero-cost constraints across Cloudflare Workers (D1/R2)
 * and local SQLite environments.
 */

import {
  areCanonicalTitlesSequelCompatible,
  buildCanonicalLinkerMatchKeys,
  extractPhysicalEditionForVariant,
  extractTitleSequelSignature,
  findMatchingReleaseTitleWithAlternatives,
  gameMatchesReleaseWithAlternatives,
  generateEditionSplitCandidates,
  hasMetadataConstituentGames,
  isStructuralCompilationOrBundle,
  normalizeTitleForMatching,
  parseComboCartConstituentTitles,
  titlesMatch,
} from './title_matching.js';
import {
  extractDiscLabel,
  extractLanguageTuple,
  extractRegions,
  extractVariants,
  isCuratedPsvrDemoDiscTitle,
  isIgnoredFormatRelease,
} from './source_format.js';
import {
  BOX_SET_ROM_GROUPING_MAP,
  SUPERSEDED_RELEASE_PAIRS,
  VOUCHER_BUNDLES_MISSING_IN_SOURCES,
  findRetailPackInDisc,
  normalizeForLabelMatch,
  type VoucherBundleDefinition,
} from './special_labels.js';
import { normalizeLegacyPlatformId } from './igdb_platforms.js';
export { VOUCHER_BUNDLES_MISSING_IN_SOURCES, type VoucherBundleDefinition };

export interface CanonicalRelease {
  id?: number;
  platform_id: number;
  raw_title: string;
  normalized_title: string;
  region: string | null;
  variants: string | null;
  also_released_as?: string | null;
  packin_host_normalized_title?: string | null;
  redump_disc_id?: number | null;
  rom_name: string | null;
  rom_crc: string | null;
  serial_code?: string | null;
  barcode?: string | null;
  publisher?: string | null;
  source:
    | 'dat'
    | 'nintendo_revised'
    | 'nscollectors'
    | 'nscollectors_upcoming'
    | 'serialstation'
    | 'ps5db'
    | 'psvitadb'
    | 'curated_physical'
    | 'mame'
    | 'neogeo_x'
    | 'lgn'
    | 'retail_catalog'
    | 'igdb_physical'
    | 'publisher_whitelist'
    | 'barcode'
    | 'custom';
}

export type ReleaseMedium =
  | 'physical_retail'
  | 'physical_limited'
  | 'digital_extracted_rom'
  | 'digital_native'
  | 'unreleased_prototype';

export type PhysicalStatus =
  | 'verified_physical'
  | 'likely_physical'
  | 'digital_extracted_rom'
  | 'digital_only'
  | 'unreleased_prototype'
  | 'unverified';

export interface OriginMetadata {
  origin_type:
    | 'virtual_console'
    | 'nintendo_switch_online'
    | 'classic_mini'
    | 'compilation_extraction'
    | 'digital_translation'
    | 'prototype';
  origin_platform?: string;
  origin_channel?: string;
  origin_year?: number;
  origin_package_title?: string;
  target_hardware?: string;
  notes?: string;
}

export interface PhysicalVerificationResult {
  physical_status: PhysicalStatus;
  verification_tier: number; // 1 = DAT/Redump, 2 = Barcode/Publisher/IGDB, 3 = Heuristic Fluff/Extracted, 0 = Unverified
  is_physical: boolean;
  reasons: string[];
  matched_releases: CanonicalRelease[];
  physical_regions: string[];
  origin_metadata?: OriginMetadata;
}

export interface IncludedBundleGame {
  title: string;
  platformId: number;
  discNumber: number;
  romNamePattern: string;
  notes?: string;
}

export interface BundleDefinition {
  parentTitle: string;
  parentPlatformId: number;
  bundleType:
    | 'same_platform_multidisc'
    | 'cross_platform_multidisc'
    | 'compilation_cart';
  includedGames: IncludedBundleGame[];
}

export const CANONICAL_BUNDLES: BundleDefinition[] = [
  {
    parentTitle: 'Bayonetta 2',
    parentPlatformId: 24, // Wii U
    bundleType: 'same_platform_multidisc',
    includedGames: [
      {
        title: 'Bayonetta 2',
        platformId: 24,
        discNumber: 1,
        romNamePattern: 'Bayonetta 2',
        notes: 'Primary retail game (Disc 1)',
      },
      {
        title: 'Bayonetta',
        platformId: 24,
        discNumber: 2,
        romNamePattern: 'Bayonetta',
        notes: 'Included full game (Disc 2)',
      },
    ],
  },
  {
    parentTitle: 'Rodea the Sky Soldier',
    parentPlatformId: 24, // Wii U
    bundleType: 'cross_platform_multidisc',
    includedGames: [
      {
        title: 'Rodea the Sky Soldier',
        platformId: 24, // Wii U
        discNumber: 1,
        romNamePattern: 'Rodea the Sky Soldier',
        notes: 'Wii U primary version (Disc 1)',
      },
      {
        title: 'Rodea the Sky Soldier',
        platformId: 22, // Wii
        discNumber: 2,
        romNamePattern: 'Rodea the Sky Soldier',
        notes: 'Original Wii version on physical bonus disc (Disc 2)',
      },
    ],
  },
];

/**
 * Finds a bundle definition by parent title and platform ID.
 */
export function findCanonicalBundle(
  title: string,
  platformId: number,
): BundleDefinition | null {
  if (!title) return null;
  const norm = normalizeTitleForMatching(
    cleanTitleWithoutParentheticals(title),
  );
  for (const b of CANONICAL_BUNDLES) {
    if (b.parentPlatformId !== platformId) continue;
    if (normalizeTitleForMatching(b.parentTitle) === norm) return b;
  }
  return null;
}

/**
 * Curated list of known physical-only or boutique physical console publishers.
 * Matching these provides a high-confidence Tier 2 physical release signal.
 */
export const PHYSICAL_PUBLISHERS_ALLOWLIST = new Set<string>([
  'limited run games',
  'super rare games',
  'strictly limited games',
  'special reserve games',
  'red art games',
  'signature edition games',
  'signature edition',
  'fangamer',
  'iam8bit',
  "pix'n love",
  'pix n love',
  'eastasiasoft',
  'play-asia',
  'nippon ichi software',
  'nis america',
  'pqube',
  'merge games',
  'maximum games',
  'aksys games',
  'microids',
  'inin games',
  'clear river games',
  'physical only',
  'warpfrog',
  'numskull games',
  'first press games',
  'premium edition games',
  'vgnysoft',
  'retro-bit',
  'forever limited',
  'badland publishing',
]);

export const PHYSICAL_PUBLISHERS_WHITELIST = PHYSICAL_PUBLISHERS_ALLOWLIST;

/**
 * Keywords in titles or metadata that indicate digital-only or emulation wrappers.
 */
export const DIGITAL_TITLE_KEYWORDS = [
  'virtual console',
  'nintendo switch online',
  'arcade archives',
  'sega ages',
  'psn digital',
  'xbox live arcade',
  'aca neogeo',
  'digital deluxe',
  'starter pack',
  'season pass',
  'expansion pass',
  'dlc quest',
];

/**
 * Extracts a serial code (e.g. SLUS-20001, CUSA-12345, HAC-P-AAAAA) from a release title or ROM filename.
 */
export function extractSerialCode(name: string): string | null {
  if (!name) return null;

  // Safe regex boundary: extracts fixed hardware serial formats (Sony SLUS/CUSA/PPSA-XXXXX,
  // Nintendo HAC/CTR/NTR/RVL/WUP-[PA]-XXXXX, Sega T/MK/HDR-XXXXX).
  const patterns = [
    /\b([A-Z]{3,4}-\d{4,5})\b/i,
    /\b((?:HAC|CTR|NTR|RVL|WUP)-[PA]-[A-Z0-9]{4,5})\b/i,
  ];

  for (const pattern of patterns) {
    const match = name.match(pattern);
    if (match) {
      return match[1].toUpperCase();
    }
  }

  return null;
}

/**
 * Normalizes a title to a clean string stripped of parentheticals for canonical storage.
 */
export function cleanTitleWithoutParentheticals(rawTitle: string): string {
  // Safe regex boundary: strips DAT parenthetical/bracketed region & revision tags and normalizes whitespace.
  let title = rawTitle
    .replace(/\s*[([][^\])]*[)\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Re-order ", The" prefix
  if (title.includes(', The')) {
    title = 'The ' + title.replace(', The', '').trim();
  }
  if (title.includes(', A')) {
    title = 'A ' + title.replace(', A', '').trim();
  }

  return title;
}

/**
 * Checks if a game title or category strongly indicates a digital-only re-release or fluff.
 */
export function isDigitalFluffTitle(
  title: string,
  igdbCategory?: number,
): boolean {
  const lower = title.toLowerCase();

  // IGDB Category / Game Type Check:
  // 1 = DLC / Addon, 2 = Expansion, 5 = Mod, 6 = Episode, 7 = Season, 13 = Pack / Addon
  // Note: 3 = Bundle is intentionally NOT filtered because physical compilations/multi-packs are categorized as Bundles.
  if (igdbCategory && [1, 2, 5, 6, 7, 13].includes(igdbCategory)) {
    return true;
  }

  return DIGITAL_TITLE_KEYWORDS.some((kw) => lower.includes(kw));
}

/**
 * Checks for era discrepancy: e.g. An original release date from 1992 on a 2006/2017 platform
 * without a physical compilation package.
 *
 * @param firstReleaseYear Year of original first release (e.g. 1990)
 * @param platformLaunchYear Year platform launched (e.g. 2006 for Wii, 2017 for Switch)
 */
export function hasEraDiscrepancy(
  firstReleaseYear?: number | null,
  platformLaunchYear?: number | null,
): boolean {
  if (!firstReleaseYear || !platformLaunchYear) return false;
  // If original game came out more than 3 years before the platform even existed,
  // it is likely a digital port, Virtual Console, or retro emulation re-release.
  return firstReleaseYear < platformLaunchYear - 3;
}

/**
 * Platforms considered effectively complete in community catalog sets (No-Intro / Redump).
 * Includes 1st through 7th generation consoles/handhelds plus Nintendo 3DS, New Nintendo 3DS, and Wii U.
 */
export const COMPLETE_SOURCE_PLATFORM_IDS = new Set<number>([
  1, // 3DO Interactive Multiplayer
  2, // Atari 2600
  3, // Atari 5200
  4, // Atari 7800
  5, // Atari Lynx
  6, // Atari Jaguar
  7, // ColecoVision
  8, // Intellivision
  9, // Neo Geo AES
  10, // Neo Geo CD
  11, // Neo Geo Pocket Color
  13, // Nintendo Entertainment System
  14, // Game Boy
  15, // Super Nintendo Entertainment System
  16, // Virtual Boy
  17, // Nintendo 64
  18, // Game Boy Color
  19, // Game Boy Advance
  20, // Nintendo GameCube
  21, // Nintendo DS
  22, // Wii
  23, // Nintendo 3DS
  24, // Wii U
  25, // New Nintendo 3DS
  28, // Philips CD-i
  29, // PlayStation
  30, // PlayStation 2
  31, // PlayStation Portable
  32, // PlayStation 3
  36, // Sega Master System
  37, // Sega Genesis
  38, // Sega Game Gear
  39, // Sega CD
  40, // Sega Pico
  41, // Sega 32X
  42, // Sega Saturn
  43, // Dreamcast
  44, // Game.com
  45, // TurboGrafx-16
  46, // TurboGrafx CD
  47, // Xbox
  48, // Xbox 360
  54, // Famicom Disk System
  55, // Nintendo 64DD
]);
export const COMPLETE_DAT_PLATFORM_IDS = COMPLETE_SOURCE_PLATFORM_IDS;

/**
 * Platforms that are still active or have evolving community catalog tracking.
 * On these platforms, standard offline DAT files cannot be treated as the sole source of truth for regional releases.
 * Includes Nintendo Switch (Platform 26) and Nintendo Switch 2 (Platform 27) whose physical releases
 * are maintained via the Nintendo Revised catalog.
 */
export const ACTIVE_OR_INCOMPLETE_SOURCE_PLATFORM_IDS = new Set<number>([
  12, // Neo Geo X
  26, // Nintendo Switch
  27, // Nintendo Switch 2
  33, // PlayStation Vita
  34, // PlayStation 4
  35, // PlayStation 5
  49, // Xbox One
  50, // Xbox Series X
]);
export const ACTIVE_OR_INCOMPLETE_DAT_PLATFORM_IDS =
  ACTIVE_OR_INCOMPLETE_SOURCE_PLATFORM_IDS;

/**
 * Returns true if the given platform ID has effectively complete source catalog coverage.
 */
export function isPlatformSourceComplete(platformId: number): boolean {
  return COMPLETE_SOURCE_PLATFORM_IDS.has(
    normalizeLegacyPlatformId(platformId),
  );
}
export const isPlatformDatComplete = isPlatformSourceComplete;

/**
 * Detects the physical release status of a candidate game across all three verification tiers.
 */
export function detectPhysicalReleaseStatus(options: {
  platformId: number;
  parentPlatformId?: number | null;
  gameTitle: string;
  alternativeNames?: Array<{ name: string; comment?: string }>;
  firstReleaseDate?: string | number | null;
  platformLaunchDate?: string | null;
  publisher?: string | null;
  igdbCategory?: number;
  igdbPackaging?: number | string | null; // e.g. Physical packaging attribute
  igdbGameFormat?: string | null;
  barcode?: string | null;
  serialCode?: string | null;
  targetRegion?: string | null;
  canonicalReleases?: CanonicalRelease[];
}): PhysicalVerificationResult {
  const {
    platformId,
    parentPlatformId,
    gameTitle,
    alternativeNames,
    firstReleaseDate,
    platformLaunchDate,
    publisher,
    igdbCategory,
    igdbPackaging,
    igdbGameFormat,
    barcode,
    serialCode,
    targetRegion,
    canonicalReleases = [],
  } = options;

  const reasons: string[] = [];

  // Parse release years for Tier 3 era checks
  let firstYear: number | null = null;
  if (typeof firstReleaseDate === 'number') {
    // Unix timestamp in seconds
    firstYear = new Date(firstReleaseDate * 1000).getUTCFullYear();
  } else if (typeof firstReleaseDate === 'string' && firstReleaseDate.trim()) {
    firstYear = parseInt(firstReleaseDate.substring(0, 4), 10) || null;
  }

  let launchYear: number | null = null;
  if (platformLaunchDate) {
    launchYear = parseInt(platformLaunchDate.substring(0, 4), 10) || null;
  }

  // Tier 1: Canonical Match (No-Intro / Redump in D1/SQLite)
  const effectivePlatformId = normalizeLegacyPlatformId(platformId);
  const normTargetGameTitle = normalizeForLabelMatch(gameTitle);
  const allMatchedReleases = canonicalReleases.filter((r) => {
    const rEffectivePlat = normalizeLegacyPlatformId(r.platform_id);
    if (
      r.platform_id !== platformId &&
      rEffectivePlat !== effectivePlatformId &&
      (!parentPlatformId || r.platform_id !== parentPlatformId)
    ) {
      return false;
    }
    const rawReleaseName = r.rom_name || r.raw_title;
    const packIn = findRetailPackInDisc(rawReleaseName);
    if (packIn) {
      return (
        packIn.hostPlatformId === r.platform_id &&
        packIn.hostGameNormTitle === normTargetGameTitle
      );
    }
    return gameMatchesReleaseWithAlternatives(
      gameTitle,
      cleanTitleWithoutParentheticals(r.raw_title),
      rawReleaseName,
      r.platform_id,
      alternativeNames,
      r.region,
    );
  });

  const matchedReleases =
    targetRegion && targetRegion.trim()
      ? allMatchedReleases.filter((r) => regionsOverlap(r.region, targetRegion))
      : allMatchedReleases;

  if (matchedReleases.length > 0) {
    const regions = Array.from(
      new Set(
        matchedReleases
          .map((r) => r.region)
          .filter((reg): reg is string => Boolean(reg))
          .flatMap((reg) => reg.split(',').map((s) => s.trim())),
      ),
    );

    reasons.push(
      `Matched ${matchedReleases.length} canonical physical release variant(s) in canonical source dataset`,
    );

    return {
      physical_status: 'verified_physical',
      verification_tier: 1,
      is_physical: true,
      reasons,
      matched_releases: matchedReleases,
      physical_regions: regions,
    };
  }

  // Tier 3 Early Gate: Digital Fluff / Virtual Console / DLC Detection
  if (isDigitalFluffTitle(gameTitle, igdbCategory)) {
    reasons.push(
      'Title or category matches digital-only / DLC / expansion pattern',
    );
    return {
      physical_status: 'digital_only',
      verification_tier: 3,
      is_physical: false,
      reasons,
      matched_releases: [],
      physical_regions: [],
    };
  }

  // Check if upcoming / announced (release date in future or current/future year)
  let isUpcoming = false;
  const currentYear = new Date().getUTCFullYear();
  if (typeof firstReleaseDate === 'number') {
    isUpcoming = firstReleaseDate * 1000 > Date.now();
  } else if (typeof firstReleaseDate === 'string' && firstReleaseDate.trim()) {
    const parsed = new Date(firstReleaseDate).getTime();
    if (!isNaN(parsed)) {
      isUpcoming = parsed > Date.now();
    } else if (firstYear && firstYear >= currentYear) {
      isUpcoming = true;
    }
  } else if (firstYear && firstYear > currentYear) {
    isUpcoming = true;
  }

  if (isUpcoming) {
    const pubClean = (publisher || '').toLowerCase().trim();
    const isAllowlistedPublisher = Array.from(
      PHYSICAL_PUBLISHERS_ALLOWLIST,
    ).some((p) => pubClean.includes(p));
    const hasPhysicalSignal = Boolean(
      isAllowlistedPublisher ||
      barcode ||
      serialCode ||
      igdbPackaging ||
      (igdbGameFormat && igdbGameFormat.toLowerCase().includes('physical')),
    );
    reasons.push(
      hasPhysicalSignal
        ? 'Upcoming game with confirmed or likely physical distribution signals'
        : 'Upcoming/announced title awaiting physical release confirmation',
    );
    return {
      physical_status: hasPhysicalSignal ? 'likely_physical' : 'unverified',
      verification_tier: hasPhysicalSignal ? 2 : 0,
      is_physical: hasPhysicalSignal,
      reasons,
      matched_releases: [],
      physical_regions: hasPhysicalSignal ? ['USA', 'World'] : [],
    };
  }

  if (hasEraDiscrepancy(firstYear, launchYear)) {
    reasons.push(
      `Original release date (${firstYear}) precedes platform launch (${launchYear}) by >3 years without physical compilation match`,
    );
    return {
      physical_status: 'digital_only',
      verification_tier: 3,
      is_physical: false,
      reasons,
      matched_releases: [],
      physical_regions: [],
    };
  }

  // Tier 2: Free Signals (Publisher Allowlist, Packaging, Barcode, Serial)
  const pubClean = (publisher || '').toLowerCase().trim();
  const isAllowlistedPublisher = Array.from(PHYSICAL_PUBLISHERS_ALLOWLIST).some(
    (p) => pubClean.includes(p),
  );

  if (isAllowlistedPublisher) {
    reasons.push(`Publisher '${publisher}' is a verified physical distributor`);
    return {
      physical_status: 'likely_physical',
      verification_tier: 2,
      is_physical: true,
      reasons,
      matched_releases: [],
      physical_regions: ['USA', 'World'],
    };
  }

  if (barcode) {
    reasons.push(`Physical retail barcode present: ${barcode}`);
    return {
      physical_status: 'likely_physical',
      verification_tier: 2,
      is_physical: true,
      reasons,
      matched_releases: [],
      physical_regions: ['USA'],
    };
  }

  if (serialCode || extractSerialCode(gameTitle)) {
    const code = serialCode || extractSerialCode(gameTitle);
    reasons.push(`Physical platform serial code detected: ${code}`);
    return {
      physical_status: 'likely_physical',
      verification_tier: 2,
      is_physical: true,
      reasons,
      matched_releases: [],
      physical_regions: [],
    };
  }

  if (
    (igdbPackaging && igdbPackaging !== 0) ||
    (igdbGameFormat && igdbGameFormat.toLowerCase().includes('physical'))
  ) {
    reasons.push('IGDB release format indicates physical packaging');
    return {
      physical_status: 'likely_physical',
      verification_tier: 2,
      is_physical: true,
      reasons,
      matched_releases: [],
      physical_regions: [],
    };
  }

  // Fallback: Platforms with complete source coverage are digital only if not in source catalog
  if (
    isPlatformSourceComplete(platformId) ||
    platformId === 26 ||
    platformId === 27
  ) {
    reasons.push(
      platformId === 26 || platformId === 27
        ? 'Nintendo Switch title had no physical cartridge match in Nintendo Revised catalog'
        : 'Platform with complete source catalog coverage had no physical match',
    );
    return {
      physical_status: 'digital_only',
      verification_tier: 3,
      is_physical: false,
      reasons,
      matched_releases: [],
      physical_regions: [],
    };
  }

  // Modern console with undetermined signals
  reasons.push(
    'Modern platform title with no physical source catalog, serial, or publisher signals',
  );
  return {
    physical_status: 'unverified',
    verification_tier: 0,
    is_physical: false,
    reasons,
    matched_releases: [],
    physical_regions: [],
  };
}

/**
 * Deduplicates and aggregates raw XML DAT releases for a specific platform.
 * Merges multi-disc releases into a unified canonical entry and removes junk.
 */
export function deduplicateDatReleases(
  platformId: number,
  rawReleases: Array<{
    name: string;
    roms: Array<{ name: string; crc?: string | null; serial?: string | null }>;
    category?: string | null;
    publisher?: string | null;
    serial?: string | null;
  }>,
  options?: { igdbCatalogNormalizedTitles?: ReadonlySet<string> },
): CanonicalRelease[] {
  const baseGroupBuckets = new Map<
    string,
    Map<string, { rel: CanonicalRelease; langTuple: string }>
  >();

  for (const rel of rawReleases) {
    if (!rel.roms || rel.roms.length === 0) continue;

    const primaryRom = rel.roms[0];

    const romName = primaryRom.name;

    const cleanBase = cleanTitleWithoutParentheticals(rel.name);
    const normalized = normalizeTitleForMatching(cleanBase);
    if (!normalized) continue;

    const allowConditionalCategories = Boolean(
      options?.igdbCatalogNormalizedTitles?.has(normalized),
    );
    if (
      isIgnoredFormatRelease(rel.name, romName, platformId, rel.category, {
        allowConditionalCategories,
      })
    ) {
      continue;
    }

    const region = extractRegions(rel.name);
    const variants = extractVariants(rel.name, platformId);
    const serial =
      primaryRom.serial ||
      rel.serial ||
      extractSerialCode(rel.name) ||
      extractSerialCode(primaryRom.name);

    // Grouping key: platform + normalized title + primary region + variants + disc label
    const discLabel = extractDiscLabel(romName) || 'Single';
    const baseGroupKey = `${platformId}::${normalized}::${region || 'World'}::${variants || 'Standard'}::${discLabel}`;
    const langTuple =
      extractLanguageTuple(romName) || extractLanguageTuple(rel.name) || '';

    // Skip digital-only / non-physical DAT entries before writing to canonical_releases.
    // Both PSVgameSD and BlackFinPSV (platform 33) store physical Vita cartridge dumps as `.psv` images.
    let isPhysical = true;
    if (platformId === 33) {
      // Safe regex boundary: accepts verified `.psv` physical cartridge dumps and excludes digital PSN `.zip`/`.vpk` packages.
      isPhysical = /\.psv$/i.test(romName);
    } else if (platformId === 34 || platformId === 35) {
      // Redump optical Blu-ray dumps (.iso/.cue/.bin) represent pressed physical discs.
      // Safe regex boundary: checks standardized Redump optical image file extensions only.
      isPhysical = /\.(?:iso|cue|bin)$/i.test(romName);
    }
    if (!isPhysical) continue;

    let bucket = baseGroupBuckets.get(baseGroupKey);
    if (!bucket) {
      bucket = new Map();
      baseGroupBuckets.set(baseGroupKey, bucket);
    }

    const langKey = langTuple.toLowerCase();
    const existingEntry = bucket.get(langKey);
    if (!existingEntry) {
      bucket.set(langKey, {
        langTuple,
        rel: {
          platform_id: platformId,
          raw_title: cleanBase,
          normalized_title: normalized,
          region: region || null,
          variants: variants || null,
          rom_name: romName,
          rom_crc: primaryRom.crc || null,
          serial_code: serial || null,
          barcode: null,
          publisher: rel.publisher || null,
          source: 'dat',
        },
      });
    } else {
      const existing = existingEntry.rel;
      if (!existing.rom_crc && primaryRom.crc) {
        existing.rom_crc = primaryRom.crc;
      }
      if (!existing.serial_code && serial) {
        existing.serial_code = serial;
      }
      if (!existing.publisher && rel.publisher) {
        existing.publisher = rel.publisher;
      }
    }
  }

  // Flatten language buckets: keep single-SKU entries clean (`variants` unchanged) while
  // preserving every distinct-CRC regional/European language pressing (e.g. `(En,Fr,De)` vs `(Es,It)`).
  const flattened: CanonicalRelease[] = [];
  for (const bucket of baseGroupBuckets.values()) {
    const entries = Array.from(bucket.values());
    const distinctCrcs = new Set(
      entries
        .map((e) => (e.rel.rom_crc || '').trim().toUpperCase())
        .filter(Boolean),
    );
    const hasDistinctLanguageSkus =
      entries.length > 1 && (distinctCrcs.size > 1 || distinctCrcs.size === 0);

    for (const item of entries) {
      const entry = item.rel;
      if (hasDistinctLanguageSkus && item.langTuple) {
        const curVar = (entry.variants || '').trim();
        if (!curVar) {
          entry.variants = item.langTuple;
        } else if (
          !curVar.toLowerCase().includes(item.langTuple.toLowerCase())
        ) {
          entry.variants = `${curVar}, ${item.langTuple}`;
        }
      }
      flattened.push(entry);
    }
  }

  const dedupedByCrc: CanonicalRelease[] = [];
  const byUpperCrc = new Map<string, CanonicalRelease>();
  for (const entry of flattened) {
    const crcUpper = (entry.rom_crc || '').trim().toUpperCase();
    if (!crcUpper) {
      dedupedByCrc.push(entry);
      continue;
    }
    const prev = byUpperCrc.get(crcUpper);
    if (!prev) {
      byUpperCrc.set(crcUpper, entry);
      dedupedByCrc.push(entry);
      continue;
    }
    prev.region = mergeCanonicalRegions(prev.region, entry.region);
    if (!prev.variants && entry.variants) prev.variants = entry.variants;
    if (!prev.serial_code && entry.serial_code) {
      prev.serial_code = entry.serial_code;
    }
    if (!prev.publisher && entry.publisher) prev.publisher = entry.publisher;
  }

  return dedupedByCrc;
}

const REGION_OVERLAP_ALIAS_MAP: Record<string, string> = {
  us: 'USA',
  usa: 'USA',
  na: 'USA',
  'north america': 'USA',
  'ntsc-u': 'USA',
  esrb: 'USA',
  americas: 'USA',
  eu: 'Europe',
  eur: 'Europe',
  europe: 'Europe',
  pal: 'Europe',
  uk: 'Europe',
  'united kingdom': 'Europe',
  pegi: 'Europe',
  jp: 'Japan',
  jpn: 'Japan',
  japan: 'Japan',
  'ntsc-j': 'Japan',
  cero: 'Japan',
  au: 'Australia',
  aus: 'Australia',
  australia: 'Australia',
  nz: 'New Zealand',
  'new zealand': 'New Zealand',
  kr: 'Korea',
  kor: 'Korea',
  korea: 'Korea',
  as: 'Asia',
  asi: 'Asia',
  sea: 'Asia',
  asia: 'Asia',
  asian: 'Asia',
  cn: 'China',
  chn: 'China',
  china: 'China',
  tw: 'Taiwan',
  twn: 'Taiwan',
  taiwan: 'Taiwan',
  hk: 'Hong Kong',
  'hong kong': 'Hong Kong',
  ca: 'Canada',
  canada: 'Canada',
  fr: 'France',
  france: 'France',
  de: 'Germany',
  germany: 'Germany',
  es: 'Spain',
  spain: 'Spain',
  it: 'Italy',
  italy: 'Italy',
  nl: 'Netherlands',
  netherlands: 'Netherlands',
  br: 'Brazil',
  brazil: 'Brazil',
  world: 'World',
  ww: 'World',
  global: 'World',
  'region free': 'World',
  regionfree: 'World',
};

/**
 * Splits a comma/slash-delimited region string into normalized canonical region tokens.
 */
export function normalizeRegionTokens(
  region: string | null | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!region) return out;
  // Safe regex boundary: splits comma- or slash-delimited multi-region release strings into trimmed region tokens.
  for (const part of region.split(/[,/]+/)) {
    const cleaned = part.trim();
    if (!cleaned || cleaned === '-' || cleaned.toLowerCase() === 'n/a') {
      continue;
    }
    const mapped = REGION_OVERLAP_ALIAS_MAP[cleaned.toLowerCase()];
    out.add(mapped || cleaned.toLowerCase());
  }
  return out;
}

/**
 * Returns true if two release region strings overlap once normalized (or if either
 * represents an unspecified/`World` region), avoiding false exact-string misses such
 * as `"Europe"` vs `"Europe, Australia"` or `"USA, Europe"` vs `"USA"`.
 */
export function regionsOverlap(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const setA = normalizeRegionTokens(a);
  const setB = normalizeRegionTokens(b);
  if (
    setA.size === 0 ||
    setB.size === 0 ||
    setA.has('World') ||
    setB.has('World')
  ) {
    return true;
  }
  for (const tok of setA) {
    if (setB.has(tok)) return true;
  }
  return false;
}

/**
 * Merges two release region strings into a canonical comma-delimited string without
 * duplicating overlapping aliases (or losing distinct regions when folding cross-region
 * identical-CRC releases).
 */
export function mergeCanonicalRegions(
  regA: string | null | undefined,
  regB: string | null | undefined,
): string | null {
  const a = (regA || '').trim();
  const b = (regB || '').trim();
  if (!a && !b) return null;
  if (!a) return b;
  if (!b) return a;
  const tokA = normalizeRegionTokens(a);
  const tokB = normalizeRegionTokens(b);
  if (tokA.has('World') || tokB.has('World')) return 'World';
  if (a.toLowerCase() === b.toLowerCase()) return a;

  const isSubset = (sub: Set<string>, sup: Set<string>): boolean => {
    for (const tok of sub) {
      if (!sup.has(tok)) return false;
    }
    return true;
  };
  if (isSubset(tokB, tokA)) return a;
  if (isSubset(tokA, tokB)) return b;

  const mergedParts: string[] = [];
  const seenNorm = new Set<string>();
  // Safe regex boundary: splits comma- or slash-delimited multi-region tuples during canonical region merging.
  for (const raw of [...a.split(/[,/]+/), ...b.split(/[,/]+/)]) {
    const part = raw.trim();
    if (!part) continue;
    const normSet = normalizeRegionTokens(part);
    const normKey =
      normSet.size === 1 ? Array.from(normSet)[0] : part.toLowerCase();
    if (seenNorm.has(normKey)) continue;
    seenNorm.add(normKey);
    mergedParts.push(part);
  }
  return mergedParts.length > 0 ? mergedParts.join(', ') : a;
}

/**
 * Splits a comma/slash/semicolon-delimited physical serial string (e.g.
 * `"CUSA-01022, CUSA-01022/RUS"`) into uppercase punctuation-free tokens for
 * cross-source serial matching (`CUSA01022`).
 */
export function normalizeSerialTokens(
  serial: string | null | undefined,
): string[] {
  if (!serial) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const addTok = (raw: string) => {
    // Safe regex boundary: removes fixed hyphen/whitespace punctuation within hardware serial numbers.
    const token = raw
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '');
    if (!token || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  // Safe regex boundary: splits multi-serial CSV/semicolon fields (e.g. `"CUSA-01022, CUSA-01022/RUS"`).
  for (const part of serial.split(/[,;]+/)) {
    const slashParts = part.split('/');
    if (slashParts.length === 1) {
      addTok(part);
      continue;
    }
    // Safe regex boundary: removes hyphen/whitespace characters inside serial sub-suffixes before region suffix check.
    const suffixClean = slashParts[slashParts.length - 1]
      .trim()
      .replace(/[\s-]+/g, '');
    if (slashParts.length === 2 && suffixClean.length <= 3) {
      // Preserve region-suffixed disc IDs such as CUSA-01022/RUS while also indexing base prefix
      addTok(`${slashParts[0]}${slashParts[1]}`);
      addTok(slashParts[0]);
    } else {
      for (const sp of slashParts) {
        addTok(sp);
      }
    }
  }
  return out;
}

/**
 * Returns true if two `serial_code` values share at least one normalized serial token.
 */
export function serialCodesOverlap(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const toksA = normalizeSerialTokens(a);
  if (toksA.length === 0) return false;
  const setB = new Set(normalizeSerialTokens(b));
  if (setB.size === 0) return false;
  return toksA.some((t) => setB.has(t));
}

// Safe regex boundary: extracts deterministic cartridge revision stamps (`Rev 001`),
// not game entity identity.
const EXPLICIT_CART_REVISION_RE = /\bRev\s+(\d+)\b/i;

/**
 * Returns true when an incoming variant string adds no distinct physical release
 * beyond the existing game title, ROM filename, serial code, or existing variant
 * (while preserving distinct explicit cartridge revisions such as `Rev 000` vs `Rev 001`).
 */
export function isVariantRedundantWithTitleOrMedia(
  variants: string | null | undefined,
  context: {
    gameTitle?: string | null;
    romName?: string | null;
    serialCode?: string | null;
    existingVariants?: string | null;
  },
): boolean {
  const rawVar = (variants || '').trim();
  // Safe regex boundary: treats explicit "Standard" / "Standard Edition" strings as base variant.
  if (!rawVar || /^standard(?:\s+edition)?$/i.test(rawVar)) {
    return true;
  }
  const existingVar = (context.existingVariants || '').trim();
  if (existingVar && existingVar.toLowerCase() === rawVar.toLowerCase()) {
    return true;
  }
  const incRevMatch = EXPLICIT_CART_REVISION_RE.exec(rawVar);
  const exRevMatch = existingVar
    ? EXPLICIT_CART_REVISION_RE.exec(existingVar)
    : null;
  if (incRevMatch && exRevMatch && incRevMatch[1] !== exRevMatch[1]) {
    return false;
  }

  if (context.gameTitle) {
    const varNorm = normalizeTitleForMatching(rawVar);
    const titleNorm = normalizeTitleForMatching(context.gameTitle);
    if (varNorm.length >= 4 && titleNorm.endsWith(varNorm)) {
      return true;
    }
  }

  // Safe regex boundary: normalizes non-alphanumeric chars when comparing variant labels against ROM filenames.
  const compactVar = rawVar.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (compactVar.length >= 4 && context.romName) {
    // Safe regex boundary: normalizes non-alphanumeric chars on candidate ROM filename.
    const compactRom = context.romName.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (compactRom.includes(compactVar)) {
      return true;
    }
  }

  if (context.serialCode && serialCodesOverlap(context.serialCode, rawVar)) {
    return true;
  }

  return false;
}

/**
 * Returns true when an incoming release without a ROM hash (`!rom_crc`) duplicates
 * an existing release on the same game (overlapping region + serial code) without
 * representing a genuinely distinct variant or cartridge revision.
 */
export function isRedundantNullCrcReleaseForExisting(
  existingRel: {
    region?: string | null;
    variants?: string | null;
    rom_name?: string | null;
    serial_code?: string | null;
  },
  incoming: {
    region?: string | null;
    variants?: string | null;
    rom_crc?: string | null;
    serial_code?: string | null;
  },
  gameTitle?: string | null,
): boolean {
  if (incoming.rom_crc && incoming.rom_crc.trim()) {
    return false;
  }
  if (!regionsOverlap(existingRel.region, incoming.region || 'USA')) {
    return false;
  }
  if (!serialCodesOverlap(existingRel.serial_code, incoming.serial_code)) {
    return false;
  }
  return isVariantRedundantWithTitleOrMedia(incoming.variants, {
    gameTitle,
    romName: existingRel.rom_name,
    serialCode: existingRel.serial_code,
    existingVariants: existingRel.variants,
  });
}

export const COARSE_EXISTENCE_SOURCES = new Set<string>([
  'retail_catalog',
  'lgn',
  'nscollectors',
  'nscollectors_upcoming',
]);

const STOREFRONT_EXISTENCE_SOURCES = new Set<string>(['retail_catalog', 'lgn']);

// Safe regex boundary: matches canonical "Standard" placeholder variant strings.
const STANDARD_PLACEHOLDER_VARIANT_RE =
  /^standard(?:\s+(?:edition|physical))?$/i;

// Safe regex boundary: matches standardized Nintendo Switch / Switch 2 cartridge product codes (`LA-H-XXXXX`, `LN-XXXXX`, `LP-XXXXX`).
const SWITCH_CART_PRODUCT_CODE_RE = /\bL[ANP]-(?:[A-Z]-)?([A-Z0-9]{5})\b/i;

// Safe regex boundary: closed list of retail edition keywords keeping unvarianted storefront edition listings (`Borderlands 3 Deluxe`) distinct from unvarianted Tier-1 base releases (`Borderlands 3`).
const UNEXTRACTED_EDITION_TOKEN_RE =
  /\b(?:deluxe|special|collector'?s?|complete|definitive|ultimate|gold|limited|unveiled|legacy|encore|signature|tarnished|goty)\b/i;

/** Returns true for storefront listing sources that only attest regional existence. */
export function isStorefrontExistenceSource(
  source: string | null | undefined,
): boolean {
  return STOREFRONT_EXISTENCE_SOURCES.has((source || '').trim().toLowerCase());
}

export interface StorefrontCanonicalSignature {
  cleanTitle: string;
  normalizedTitle: string;
  baseNormalizedTitle: string;
  variants: string | null;
  explicitEdition: boolean;
}

/**
 * Resolves storefront canonical signature while preserving explicit special editions
 * (non-Standard) so edition listings receive distinct `canonical_releases` identities.
 */
export function resolveStorefrontCanonicalSignature(params: {
  rawTitle: string;
  variants?: string | null;
  source: string;
}): StorefrontCanonicalSignature | null {
  const cleanTitle = (params.rawTitle || '').trim();
  const extracted = extractPhysicalEditionForVariant(cleanTitle);
  const baseNormalizedTitle = normalizeTitleForMatching(
    extracted.baseTitle || cleanTitle,
  );
  const label = params.variants?.trim() || '';
  const explicitEdition =
    Boolean(label) && !STANDARD_PLACEHOLDER_VARIANT_RE.test(label);
  const normalizedTitle = explicitEdition
    ? normalizeTitleForMatching(cleanTitle)
    : baseNormalizedTitle;
  const variants = explicitEdition
    ? label
    : isStorefrontExistenceSource(params.source)
      ? null
      : (params.variants ?? null);

  if (!cleanTitle || !normalizedTitle) {
    return null;
  }

  return {
    cleanTitle,
    normalizedTitle,
    baseNormalizedTitle,
    variants,
    explicitEdition,
  };
}

/** Returns true for coarse existence-only sources lacking hardware serials or ROM hashes. */
export function isCoarseExistenceSource(
  source: string | null | undefined,
): boolean {
  return COARSE_EXISTENCE_SOURCES.has((source || '').trim().toLowerCase());
}

/** Extracts the 5-character Nintendo Switch / Switch 2 cartridge product ID when present. */
export function normalizeSwitchCartProductCode(
  serial: string | null | undefined,
): string | null {
  if (!serial) return null;
  const m = SWITCH_CART_PRODUCT_CODE_RE.exec(serial.trim());
  return m ? m[1].toUpperCase() : null;
}

/**
 * Prevents cross-source matching from collapsing unvarianted storefront titles carrying
 * embedded edition descriptors (e.g. `Borderlands 3 Deluxe`) onto unvarianted base releases.
 */
export function hasEmbeddedEditionMismatchOnNullVariants(
  rawTitleA: string | null | undefined,
  variantsA: string | null | undefined,
  rawTitleB: string | null | undefined,
  variantsB: string | null | undefined,
): boolean {
  if ((variantsA || null) !== null || (variantsB || null) !== null) {
    return false;
  }
  return (
    UNEXTRACTED_EDITION_TOKEN_RE.test(rawTitleA || '') !==
    UNEXTRACTED_EDITION_TOKEN_RE.test(rawTitleB || '')
  );
}

/**
 * Returns true if a release row represents a coarse regional-existence placeholder
 * rather than a verified distinct media unit (CRC, serial, revision, or PS5 Limited Print).
 */
export function isCoarseExistenceRelease(rel: {
  source?: string | null;
  verified_source?: string | null;
  variants?: string | null;
  rom_crc?: string | null;
  serial_code?: string | null;
}): boolean {
  if (rel.rom_crc && rel.rom_crc.trim()) return false;
  if (rel.serial_code && rel.serial_code.trim()) return false;
  const src = (rel.verified_source ?? rel.source ?? '').trim().toLowerCase();
  if (STOREFRONT_EXISTENCE_SOURCES.has(src)) {
    return true;
  }
  const v = (rel.variants || '').trim();
  const isEmptyOrStandard = !v || STANDARD_PLACEHOLDER_VARIANT_RE.test(v);
  if (!isEmptyOrStandard) return false;
  return COARSE_EXISTENCE_SOURCES.has(src) || src === '' || src === 'ps5db';
}

export interface PhysicalMediaSignatureLike {
  region?: string | null;
  variants?: string | null;
  rom_name?: string | null;
  rom_crc?: string | null;
  serial_code?: string | null;
  source?: string | null;
  verified_source?: string | null;
}

/**
 * Returns true when two release rows share a non-empty physical ROM CRC without
 * conflicting multi-disc indicators (independent of region string).
 */
export function hasSamePhysicalRomCrc(
  a: Pick<PhysicalMediaSignatureLike, 'rom_crc' | 'rom_name'>,
  b: Pick<PhysicalMediaSignatureLike, 'rom_crc' | 'rom_name'>,
): boolean {
  const crcA = (a.rom_crc || '').trim().toUpperCase();
  const crcB = (b.rom_crc || '').trim().toUpperCase();
  if (!crcA || !crcB || crcA !== crcB) return false;
  const discA = a.rom_name ? extractDiscLabel(a.rom_name) : null;
  const discB = b.rom_name ? extractDiscLabel(b.rom_name) : null;
  if (discA && discB && discA.toLowerCase() !== discB.toLowerCase()) {
    return false;
  }
  return true;
}

/**
 * Returns true when two release rows represent the exact same physical media unit
 * (same non-empty ROM CRC in an overlapping region without distinct disc labels, OR
 * same 5-char Switch product code and cart revision in an overlapping region).
 */
export function isIdenticalPhysicalMediaSignature(
  a: PhysicalMediaSignatureLike,
  b: PhysicalMediaSignatureLike,
  gameTitle?: string | null,
): boolean {
  if (!regionsOverlap(a.region, b.region)) return false;

  if (hasSamePhysicalRomCrc(a, b)) {
    return true;
  }

  const swA = normalizeSwitchCartProductCode(a.serial_code);
  const swB = normalizeSwitchCartProductCode(b.serial_code);
  if (swA && swB && swA === swB) {
    const revA = EXPLICIT_CART_REVISION_RE.exec(a.variants || '');
    const revB = EXPLICIT_CART_REVISION_RE.exec(b.variants || '');
    if (revA && revB && revA[1] !== revB[1]) {
      return false;
    }
    const varA = (a.variants || '').trim().toLowerCase();
    const varB = (b.variants || '').trim().toLowerCase();
    if (varA === varB) return true;
    return (
      isVariantRedundantWithTitleOrMedia(b.variants, {
        gameTitle,
        romName: a.rom_name,
        serialCode: a.serial_code,
        existingVariants: a.variants,
      }) ||
      isVariantRedundantWithTitleOrMedia(a.variants, {
        gameTitle,
        romName: b.rom_name,
        serialCode: b.serial_code,
        existingVariants: b.variants,
      })
    );
  }

  return false;
}

/**
 * Returns true when `existingRel` already covers `candidate` (identical physical media
 * signature, redundant null-CRC duplicate, or overlapping region with identical variant
 * when neither carries conflicting disc numbers, distinct ROM CRCs, or distinct serials).
 */
export function isExistingReleaseCoveringCandidate(
  existingRel: PhysicalMediaSignatureLike,
  candidate: PhysicalMediaSignatureLike,
  gameTitle?: string | null,
): boolean {
  if (isIdenticalPhysicalMediaSignature(existingRel, candidate, gameTitle)) {
    return true;
  }
  if (isRedundantNullCrcReleaseForExisting(existingRel, candidate, gameTitle)) {
    return true;
  }
  if (!regionsOverlap(existingRel.region, candidate.region || 'USA')) {
    return false;
  }
  const existingVar = (existingRel.variants || 'Standard').trim().toLowerCase();
  const candVar = (candidate.variants || 'Standard').trim().toLowerCase();
  if (existingVar !== candVar) {
    return false;
  }

  const discA = existingRel.rom_name
    ? extractDiscLabel(existingRel.rom_name)
    : null;
  const discB = candidate.rom_name
    ? extractDiscLabel(candidate.rom_name)
    : null;
  if (discA && discB && discA.toLowerCase() !== discB.toLowerCase()) {
    return false;
  }
  if ((discA && !discB) || (!discA && discB)) {
    const otherDisc = (discA || discB)!.toLowerCase();
    // Safe regex boundary: matches standardized Redump disc indicator labels ("Disc 1") only.
    if (!/\bdisc\s*1\b/.test(otherDisc)) {
      return false;
    }
  }

  const crcA = (existingRel.rom_crc || '').trim().toUpperCase();
  const crcB = (candidate.rom_crc || '').trim().toUpperCase();
  if (crcA && crcB && crcA !== crcB) {
    return false;
  }

  const hasSerialA = Boolean((existingRel.serial_code || '').trim());
  const hasSerialB = Boolean((candidate.serial_code || '').trim());
  if (
    hasSerialA &&
    hasSerialB &&
    !serialCodesOverlap(existingRel.serial_code, candidate.serial_code)
  ) {
    return false;
  }

  return true;
}

/**
 * Merges an extracted retail edition label onto an existing variant string when both are
 * distinct (so both edition name and cart revision are preserved instead of overwritten).
 */
export function composeMergedReleaseVariant(
  existingVariant: string | null | undefined,
  extractedEdition: string | null | undefined,
  gameTitle?: string | null,
): string | null {
  const existing = (existingVariant || '').trim();
  const edition = (extractedEdition || '').trim();
  if (!edition) return existing || null;
  if (
    isVariantRedundantWithTitleOrMedia(edition, {
      gameTitle,
      existingVariants: existing || null,
    })
  ) {
    return existing || null;
  }
  if (!existing) return edition;
  if (existing.toLowerCase().includes(edition.toLowerCase())) {
    return existing;
  }
  if (edition.toLowerCase().includes(existing.toLowerCase())) {
    return edition;
  }
  return `${edition} — ${existing}`;
}

export interface ReleaseMergeCandidate extends PhysicalMediaSignatureLike {
  id: string;
  canonical_release_id?: number | null;
}

/**
 * Finds an existing coarse (or unlinked identical-CRC / PS5 Limited Print) release row
 * that an incoming release should upgrade in place rather than inserting a duplicate row.
 */
export function findUpgradeableCoarseRelease<T extends ReleaseMergeCandidate>(
  existingRels: T[],
  incoming: PhysicalMediaSignatureLike,
): T | undefined {
  const incRegion = incoming.region || 'USA';
  const incSource = (incoming.verified_source ?? incoming.source ?? '')
    .trim()
    .toLowerCase();
  const incCrc = (incoming.rom_crc || '').trim().toUpperCase();
  const incIsCoarse = isCoarseExistenceRelease(incoming);
  const incVarTrimmed = (incoming.variants || '').trim();

  if (incCrc) {
    const unlinkedSameCrc = existingRels.find(
      (r) =>
        r.canonical_release_id == null &&
        (r.rom_crc || '').trim().toUpperCase() === incCrc &&
        regionsOverlap(r.region, incRegion),
    );
    if (unlinkedSameCrc) return unlinkedSameCrc;
  }

  // PS5 single-print Limited Print (ps5db) symmetry with serialstation / retail_catalog
  const hasPs5WideRetailInRegion = existingRels.some(
    (r) =>
      (r.verified_source ?? r.source ?? '').trim().toLowerCase() === 'ps5db' &&
      !(r.variants || '').trim() &&
      regionsOverlap(r.region, incRegion),
  );
  if (
    incSource === 'serialstation' &&
    !incVarTrimmed &&
    !hasPs5WideRetailInRegion
  ) {
    const ltdPrint = existingRels.find(
      (r) =>
        (r.verified_source ?? r.source ?? '').trim().toLowerCase() ===
          'ps5db' &&
        (r.variants || '').trim().toLowerCase() === 'limited print' &&
        !r.serial_code &&
        regionsOverlap(r.region, incRegion),
    );
    if (ltdPrint) return ltdPrint;
  }

  const compatibleCoarse = existingRels.filter(
    (r) => isCoarseExistenceRelease(r) && regionsOverlap(r.region, incRegion),
  );
  if (compatibleCoarse.length === 0) return undefined;

  if (!incIsCoarse) {
    // Prefer upgrading an existing row with exact region match first, then lowest source priority
    return compatibleCoarse.slice().sort((a, b) => {
      const aExact =
        (a.region || '').trim().toLowerCase() === incRegion.toLowerCase()
          ? 0
          : 1;
      const bExact =
        (b.region || '').trim().toLowerCase() === incRegion.toLowerCase()
          ? 0
          : 1;
      if (aExact !== bExact) return aExact - bExact;
      return (
        getCanonicalSourcePriority(b.verified_source ?? b.source) -
        getCanonicalSourcePriority(a.verified_source ?? a.source)
      );
    })[0];
  }

  const incPrio = getCanonicalSourcePriority(incSource);
  return compatibleCoarse
    .filter(
      (r) =>
        getCanonicalSourcePriority(r.verified_source ?? r.source) > incPrio,
    )
    .sort(
      (a, b) =>
        getCanonicalSourcePriority(b.verified_source ?? b.source) -
        getCanonicalSourcePriority(a.verified_source ?? a.source),
    )[0];
}

/**
 * Returns true when an incoming coarse existence release (`retail_catalog`, `lgn`,
 * `nscollectors`, `nscollectors_upcoming`, or un-varianted `ps5db`) is already covered
 * by an existing release on the game in an overlapping region.
 */
export function isCoarseReleaseSubsumedByExisting(
  existingRels: PhysicalMediaSignatureLike[],
  incoming: PhysicalMediaSignatureLike,
): boolean {
  if (!isCoarseExistenceRelease(incoming)) return false;
  const incRegion = incoming.region || 'USA';
  const incSource = (incoming.verified_source ?? incoming.source ?? '')
    .trim()
    .toLowerCase();
  const incPrio = getCanonicalSourcePriority(incSource);

  return existingRels.some((r) => {
    if (!regionsOverlap(r.region, incRegion)) return false;
    if (!isCoarseExistenceRelease(r)) return true;
    return getCanonicalSourcePriority(r.verified_source ?? r.source) <= incPrio;
  });
}

/**
 * Authoritative source precedence hierarchy (lower numeric rank = higher authority).
 * Tier 1 (checksum/official): dat, mame, nintendo_revised
 * Tier 2 (serial/catalog DB): serialstation
 * Tier 3 (curated community): ps5db, nscollectors, neogeo_x
 * Tier 4 (verified retail/boutique/upcoming fallback): retail_catalog, lgn, nscollectors_upcoming
 */
export const CANONICAL_SOURCE_PRIORITY: Record<string, number> = {
  dat: 10,
  mame: 20,
  nintendo_revised: 30,
  serialstation: 40,
  psvitadb: 45,
  ps5db: 50,
  nscollectors: 60,
  neogeo_x: 70,
  curated_physical: 80,
  retail_catalog: 90,
  lgn: 100,
  nscollectors_upcoming: 110,
  igdb_physical: 220,
  publisher_whitelist: 230,
  barcode: 240,
  custom: 250,
};

/** Returns numeric source priority (lower = higher authority). */
export function getCanonicalSourcePriority(
  source: string | null | undefined,
): number {
  const key = (source || '').trim().toLowerCase();
  return CANONICAL_SOURCE_PRIORITY[key] ?? 999;
}

/**
 * Maps a canonical source string onto its 1–4 verification tier (or 0 for unverified/fallback).
 * Tier 4 (`retail_catalog`, `lgn`, `nscollectors_upcoming`) remains verified at the lowest priority in the hierarchy.
 */
export function getCanonicalSourceTier(
  source: string | null | undefined,
): 0 | 1 | 2 | 3 | 4 {
  switch ((source || '').trim().toLowerCase()) {
    case 'dat':
    case 'mame':
    case 'nintendo_revised':
      return 1;
    case 'serialstation':
    case 'psvitadb':
      return 2;
    case 'ps5db':
    case 'nscollectors':
    case 'neogeo_x':
    case 'curated_physical':
      return 3;
    case 'retail_catalog':
    case 'lgn':
    case 'nscollectors_upcoming':
      return 4;
    default:
      return 0;
  }
}

// Safe regex boundary: pre-linking non-DAT feed filter that discards raw demo, kiosk,
// budget-reprint, and code-in-a-box strings before IGDB/catalog entity resolution.
const NOISE_EDITION_RE =
  /^(?:(?:playstation\s+)?essentials|platinum|the\s+best|budget|demo|trial|beta|alpha)$|\b(?:playstation\s+hits|greatest\s+hits|playstation\s+essentials|platinum\s+hits|best\s+hits|bighit(?:\s+series)?|nintendo\s+selects|player'?s?\s+choice|value\s+selection|welcome\s+price|kiosk(?:\s+(?:demo|disc))?|demo\s*(?:disc|version|edition)|trial\s*(?:disc|version|edition)|beta\s*(?:test|version|build)|alpha\s*(?:test|version|build)|promo(?:tional)?(?:\s+(?:copy|disc))?|press\s*(?:kit|disc)|review\s*(?:copy|disc)|not\s+for\s+resale|nfr|prototype|code[\s-]+in[\s-]+(?:a[\s-]+)?box|ciab)\b/i;

// Safe regex boundary: closed non-retail/reprint tag inside brackets `[...]` / `(...)` stripped during noise evaluation.
const BRACKET_NOISE_TAG_RE =
  /[([][^)\]]*\b(?:beta|proto|prototype|demo|kiosk|sample|taikenban|trial(?:\s+(?:version|edition|disc))?|promo(?:tional)?|nfr|not\s+for\s+resale|press\s*(?:kit|disc)|review\s*(?:copy|disc)|playstation\s+hits|greatest\s+hits|playstation\s+essentials|essentials|platinum(?:\s+hits)?|the\s+best|best\s+hits|bighit(?:\s+series)?|nintendo\s+selects|player'?s?\s+choice|value\s+selection|welcome\s+price)\b[^)\]]*[)\]]/i;

// Safe regex boundary: matches trailing delimited budget-reprint label suffixes when normalizing feed noise.
const TRAILING_BUDGET_REPRINT_RE =
  /(?:\s*[:\-–—]\s*|\s+)(?:playstation\s+hits|greatest\s+hits|playstation\s+essentials|platinum\s+hits|best\s+hits|the\s+best|bighit\s+series|nintendo\s+selects|player'?s?\s+choice|value\s+selection|welcome\s+price)$/i;

const PLAYSTATION_PLATFORMS = new Set([29, 30, 31, 32, 33, 34, 35]);

// Safe regex boundary: matches trailing delimited PlayStation reprint/demo suffixes without matching genuine anthology titles such as "...: Classics".
const TRAILING_PS_REPRINT_RE =
  /\s*[:\-–—]\s*(?:platinum|(?:playstation\s+)?essentials|demo(?:\s+disc)?|trial(?:\s+disc)?|not\s+for\s+resale|nfr|promo(?:tional)?|press\s*kit|review\s*copy)$/i;

// Safe regex boundary: matches explicit non-game voucher/merch/demo merchandise phrases in unstructured storefront titles.
const EXPLICIT_NON_GAME_TITLE_RE =
  /\b(?:playable\s+demo|demo\s+disc|trial\s+(?:edition|version|disc)|kiosk\s+(?:demo|disc)|not\s+for\s+resale|digital\s+(?:download\s+)?code|voucher\s+only|download\s+only|code[\s-]+in[\s-]+(?:a[\s-]+)?box|season\s+pass\s+only|soundtrack\s+(?:cd|vinyl|lp|only)|art\s*book\s+only|strategy\s+guide)\b/i;

/**
 * Shared conservative noise/demo/budget-reprint filter across non-DAT sources
 * (`serialstation`, `ps5db`, `retail_catalog`, `lgn`) consistent with Redump/No-Intro DAT filtering.
 * Preserves real titles containing words like "Platinum" (e.g. "Pokémon Platinum") and the three
 * curated boxed PSVR Demo Discs on PS4 (`platformId = 34`).
 */
export function isCanonicalNoiseTitle(
  rawTitle: string,
  platformId?: number | null,
  edition?: string | null,
): boolean {
  const title = (rawTitle || '').trim();
  if (!title) return true;

  if (platformId === 34 && isCuratedPsvrDemoDiscTitle(title)) {
    return false;
  }

  if (edition && NOISE_EDITION_RE.test(edition)) {
    return true;
  }

  if (isIgnoredFormatRelease(title, '', platformId ?? undefined)) {
    return true;
  }

  if (
    BRACKET_NOISE_TAG_RE.test(title) ||
    TRAILING_BUDGET_REPRINT_RE.test(title) ||
    EXPLICIT_NON_GAME_TITLE_RE.test(title)
  ) {
    return true;
  }

  if (
    platformId != null &&
    PLAYSTATION_PLATFORMS.has(platformId) &&
    TRAILING_PS_REPRINT_RE.test(title)
  ) {
    return true;
  }

  return false;
}

export interface LinkingGameDescriptor {
  stable_id: number;
  platform_id: number;
  title: string;
  igdb_id?: number | null;
  igdb_game_type?: number | null;
  version_parent_igdb_id?: number | null;
  bundle_parent_id?: number | null;
  metadata_json?: string | null;
  alternative_names?: Array<{ name: string; comment?: string }> | null;
}

export interface LinkingCanonicalDescriptor {
  id?: number | null;
  platform_id?: number | null;
  raw_title?: string | null;
  rom_name?: string | null;
  variants?: string | null;
  region?: string | null;
  source?: string | null;
  packin_host_normalized_title?: string | null;
}

/**
 * Compares the set of unique integer sequel numerals `>= 2` extracted from two titles.
 * Used as a fallback ONLY when `titlesMatch` already confirmed a structural dash-segment
 * or repeated-abbreviation match (e.g. "P3 - Persona 3" vs "Persona 3").
 */
export function areUniqueSequelsGe2Compatible(
  titleA: string,
  titleB: string,
): boolean {
  const toGe2Set = (title: string): Set<string> => {
    const out = new Set<string>();
    for (const tok of extractTitleSequelSignature(title)) {
      const n = parseInt(tok, 10);
      if (!isNaN(n) && n >= 2) {
        out.add(String(n));
      }
    }
    return out;
  };
  const setA = toGe2Set(titleA);
  const setB = toGe2Set(titleB);
  if (setA.size !== setB.size) return false;
  for (const tok of setA) {
    if (!setB.has(tok)) return false;
  }
  return true;
}

/**
 * Enforces release exclusivity across standalone (non-bundle, non-compilation)
 * `games` rows so distinct titles cannot share a single `canonical_release_id`, and
 * prevents base games or compilations from stealing canonical releases whose distinct
 * edition or verbatim title is owned by another entry on the same platform.
 */
export class CanonicalLinkingExclusivityGuard {
  private readonly exactOwnersByPlatNorm = new Map<
    string,
    LinkingGameDescriptor[]
  >();
  private readonly parentPlatformMap?: Map<number, number>;
  private readonly usedCanonicalIdsByGame = new Map<number, Set<number>>();
  private readonly exclusiveOwnerByCanonicalId = new Map<number, number>();
  private readonly allHoldersByCanonicalId = new Map<
    number,
    LinkingGameDescriptor[]
  >();

  constructor(
    games: LinkingGameDescriptor[],
    parentPlatformMap?: Map<number, number>,
  ) {
    this.parentPlatformMap = parentPlatformMap;
    for (const g of games) {
      this.registerGame(g);
    }
  }

  /**
   * Registers an existing or newly inserted game descriptor into the platform-title
   * ownership index so subsequent claims within the same sync run observe it.
   */
  registerGame(g: LinkingGameDescriptor): void {
    const norm = normalizeTitleForMatching(g.title);
    if (!norm) return;
    const key = `${g.platform_id}::${norm}`;
    const bucket = this.exactOwnersByPlatNorm.get(key);
    if (bucket) {
      if (!bucket.some((x) => x.stable_id === g.stable_id)) {
        bucket.push(g);
      }
    } else {
      this.exactOwnersByPlatNorm.set(key, [g]);
    }
  }

  /**
   * Returns true when `game` is structurally a multi-game container (`bundle_parent_id`,
   * IGDB `game_type === 3`, persisted `constituent_games`, `CANONICAL_BUNDLES`, or an
   * unlinked multi-game combo title verified against standalone entries).
   */
  isCompilationContainerGame(
    game: Pick<
      LinkingGameDescriptor,
      | 'platform_id'
      | 'title'
      | 'igdb_id'
      | 'igdb_game_type'
      | 'version_parent_igdb_id'
      | 'bundle_parent_id'
      | 'metadata_json'
    >,
  ): boolean {
    return (
      isStructuralCompilationOrBundle({
        title: game.title,
        platform_id: game.platform_id,
        igdb_id: game.igdb_id,
        igdb_game_type: game.igdb_game_type,
        version_parent_igdb_id: game.version_parent_igdb_id,
        bundle_parent_id: game.bundle_parent_id,
        metadata_json: game.metadata_json,
        hasStandaloneGame: (cand) => this.hasEntity(game.platform_id, cand),
      }) || findCanonicalBundle(game.title, game.platform_id) !== null
    );
  }

  /**
   * Returns true if `candidateTitle` matches any game registered on `platformId`
   * (or its parent platform), for catalog-backed edition/combo resolution.
   */
  hasEntity(platformId: number, candidateTitle: string): boolean {
    const norm = normalizeTitleForMatching(candidateTitle);
    if (!norm) return false;
    if (this.exactOwnersByPlatNorm.has(`${platformId}::${norm}`)) {
      return true;
    }
    const parentId = this.parentPlatformMap?.get(platformId);
    return parentId !== undefined
      ? this.exactOwnersByPlatNorm.has(`${parentId}::${norm}`)
      : false;
  }

  private getEffectiveCanonicalTitle(
    canonical: LinkingCanonicalDescriptor,
  ): string {
    return (
      canonical.raw_title ||
      (canonical.rom_name
        ? cleanTitleWithoutParentheticals(
            // Safe regex boundary: strips deterministic ROM extensions before cleaning DAT parentheticals.
            canonical.rom_name.replace(/\.(?:xiso\.iso|[a-z0-9]{2,4})$/i, ''),
          )
        : '')
    );
  }

  /**
   * Returns true when `candidateRawTitle` is an edition wrapper of `game.title` (e.g.
   * `Grand Theft Auto: The Trilogy - The Definitive Edition` vs `Grand Theft Auto: The Trilogy`)
   * owned verbatim by a distinct entry on the platform, preventing even compilation containers
   * from stealing another edition's release.
   */
  private isSubsumedEditionOwnedByAnotherGame(
    game: Pick<
      LinkingGameDescriptor,
      'stable_id' | 'platform_id' | 'title' | 'igdb_id'
    >,
    candidateRawTitle: string | null | undefined,
    canonicalPlatformId?: number | null,
  ): boolean {
    if (
      !this.isEditionOwnedByAnotherGame(
        game,
        candidateRawTitle,
        canonicalPlatformId,
      )
    ) {
      return false;
    }
    const cleanCand =
      cleanTitleWithoutParentheticals((candidateRawTitle || '').trim()) ||
      (candidateRawTitle || '').trim();
    const gameNorm = normalizeTitleForMatching(game.title);
    if (!cleanCand || !gameNorm) return false;
    return generateEditionSplitCandidates(cleanCand).some(
      (split) => normalizeTitleForMatching(split.base) === gameNorm,
    );
  }

  /**
   * Returns true when a game/canonical pair belongs to a documented shared-disc
   * exemption (box-set children, structural compilations, demos, pack-ins, superseded discs)
   * that may legitimately share a `canonical_release_id` across distinct `games` rows.
   */
  isSharedDiscExempt(
    game: Pick<
      LinkingGameDescriptor,
      | 'stable_id'
      | 'platform_id'
      | 'title'
      | 'igdb_id'
      | 'igdb_game_type'
      | 'version_parent_igdb_id'
      | 'bundle_parent_id'
      | 'metadata_json'
    >,
    canonical: LinkingCanonicalDescriptor,
  ): boolean {
    if (game.bundle_parent_id != null) return true;
    const effectiveTitle = this.getEffectiveCanonicalTitle(canonical);
    if (
      this.isCompilationContainerGame(game) &&
      !this.isSubsumedEditionOwnedByAnotherGame(
        game,
        effectiveTitle,
        canonical.platform_id,
      )
    ) {
      return true;
    }
    if (
      canonical.raw_title &&
      parseComboCartConstituentTitles(canonical.raw_title, {
        hasStandaloneGame: (cand) => this.hasEntity(game.platform_id, cand),
      }).length >= 2 &&
      !this.isEditionOwnedByAnotherGame(
        game,
        canonical.raw_title,
        canonical.platform_id,
      )
    ) {
      return true;
    }
    if (canonical.packin_host_normalized_title) return true;
    // Safe regex boundary: recognizes explicit `(Demo)` / `(Beta)` / `(Proto)` compilation/bonus-disc markers.
    if (canonical.variants && /\bDemo\b/i.test(canonical.variants)) {
      return true;
    }
    const romName = canonical.rom_name || '';
    if (romName) {
      // Safe regex boundary: identifies explicit `(Demo)`, `(Beta)`, `(Proto)` pack-in disc tags in DAT ROM names.
      if (/\((?:Demo|Beta|Proto)\)/i.test(romName)) return true;
      if (findRetailPackInDisc(romName) !== null) return true;
      // Safe regex boundary: strips ROM extension before `BOX_SET_ROM_GROUPING_MAP` lookup.
      const baseNoExt = romName
        .replace(/\.(?:xiso\.iso|[a-z0-9]{2,4})$/i, '')
        .trim()
        .toLowerCase();
      if (BOX_SET_ROM_GROUPING_MAP[baseNoExt] !== undefined) return true;
    }
    if (
      SUPERSEDED_RELEASE_PAIRS.some(
        (pair) =>
          pair.platformId === game.platform_id &&
          (this.matchesSupersededSide(
            game.title,
            pair.originalNormalizedTitle,
          ) ||
            this.matchesSupersededSide(
              game.title,
              pair.supersetNormalizedTitle,
            )),
      )
    ) {
      return true;
    }
    return false;
  }

  /**
   * Returns true when `candidateRawTitle` belongs verbatim to another distinct game
   * on the same platform (e.g. "Overcooked: Gourmet Edition" vs base "Overcooked!").
   */
  isEditionOwnedByAnotherGame(
    game: Pick<
      LinkingGameDescriptor,
      'stable_id' | 'platform_id' | 'title' | 'igdb_id'
    >,
    candidateRawTitle: string | null | undefined,
    canonicalPlatformId?: number | null,
  ): boolean {
    const cleanCand =
      cleanTitleWithoutParentheticals((candidateRawTitle || '').trim()) ||
      (candidateRawTitle || '').trim();
    const candNorm = normalizeTitleForMatching(cleanCand);
    if (!candNorm) return false;
    const gameNorm = normalizeTitleForMatching(game.title);
    if (candNorm === gameNorm) return false;

    const platformsToCheck =
      canonicalPlatformId != null && canonicalPlatformId !== game.platform_id
        ? [game.platform_id, canonicalPlatformId]
        : [game.platform_id];
    for (const pid of platformsToCheck) {
      const owners = this.exactOwnersByPlatNorm.get(`${pid}::${candNorm}`);
      if (!owners) continue;
      if (
        owners.some(
          (o) =>
            o.stable_id !== game.stable_id &&
            (o.igdb_id == null ||
              game.igdb_id == null ||
              o.igdb_id !== game.igdb_id) &&
            areCanonicalTitlesSequelCompatible(o.title, cleanCand),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  recordExistingLink(
    game: LinkingGameDescriptor,
    canonical: LinkingCanonicalDescriptor,
  ): void {
    const cid = canonical.id;
    if (cid == null || cid <= 0) return;
    let gameSet = this.usedCanonicalIdsByGame.get(game.stable_id);
    if (!gameSet) {
      gameSet = new Set<number>();
      this.usedCanonicalIdsByGame.set(game.stable_id, gameSet);
    }
    gameSet.add(cid);
    const holders = this.allHoldersByCanonicalId.get(cid);
    if (holders) {
      if (!holders.some((x) => x.stable_id === game.stable_id)) {
        holders.push(game);
      }
    } else {
      this.allHoldersByCanonicalId.set(cid, [game]);
    }
    if (
      !this.isSharedDiscExempt(game, canonical) &&
      !this.exclusiveOwnerByCanonicalId.has(cid)
    ) {
      this.exclusiveOwnerByCanonicalId.set(cid, game.stable_id);
    }
  }

  private matchesSupersededSide(rawTitle: string, pairNorm: string): boolean {
    return (
      normalizeForLabelMatch(rawTitle) === pairNorm ||
      normalizeTitleForMatching(rawTitle) === pairNorm
    );
  }

  private hasCuratedSharedDiscAllowance(
    canonical: LinkingCanonicalDescriptor,
    game: LinkingGameDescriptor,
    holder: LinkingGameDescriptor,
  ): boolean {
    if (
      game.bundle_parent_id != null &&
      (game.bundle_parent_id === holder.stable_id ||
        holder.bundle_parent_id === game.stable_id)
    ) {
      return true;
    }
    if (canonical.packin_host_normalized_title) return true;
    const romName = canonical.rom_name || '';
    if (romName) {
      // Safe regex boundary: identifies explicit `(Demo)`, `(Beta)`, `(Proto)` pack-in disc tags in DAT ROM names.
      if (/\((?:Demo|Beta|Proto)\)/i.test(romName)) return true;
      if (findRetailPackInDisc(romName) !== null) return true;
      // Safe regex boundary: strips ROM extension before `BOX_SET_ROM_GROUPING_MAP` lookup.
      const baseNoExt = romName
        .replace(/\.(?:xiso\.iso|[a-z0-9]{2,4})$/i, '')
        .trim()
        .toLowerCase();
      if (BOX_SET_ROM_GROUPING_MAP[baseNoExt] !== undefined) return true;
    }
    return SUPERSEDED_RELEASE_PAIRS.some(
      (pair) =>
        pair.platformId === game.platform_id &&
        ((this.matchesSupersededSide(
          game.title,
          pair.originalNormalizedTitle,
        ) &&
          this.matchesSupersededSide(
            holder.title,
            pair.supersetNormalizedTitle,
          )) ||
          (this.matchesSupersededSide(
            holder.title,
            pair.originalNormalizedTitle,
          ) &&
            this.matchesSupersededSide(
              game.title,
              pair.supersetNormalizedTitle,
            ))),
    );
  }

  /**
   * Returns true when `candidateTitle` normalizes verbatim to another distinct game's primary
   * title on the same platform (blocking C4c cross-game `alternative_names` hijacks like #153-3).
   */
  hasVerbatimOwnerOnPlatform(
    platformId: number,
    candidateTitle: string | null | undefined,
    excludeStableId: number,
    excludeIgdbId?: number | null,
  ): boolean {
    const cleanCand =
      cleanTitleWithoutParentheticals((candidateTitle || '').trim()) ||
      (candidateTitle || '').trim();
    const candNorm = normalizeTitleForMatching(cleanCand);
    if (!candNorm) return false;
    const owners = this.exactOwnersByPlatNorm.get(`${platformId}::${candNorm}`);
    if (!owners) return false;
    return owners.some(
      (o) =>
        o.stable_id !== excludeStableId &&
        (o.igdb_id == null ||
          excludeIgdbId == null ||
          o.igdb_id !== excludeIgdbId) &&
        areCanonicalTitlesSequelCompatible(o.title, cleanCand),
    );
  }

  /**
   * Enforces sequel-parity and compilation-alias ownership compatibility (`C4b` / `C4c` / `C5`)
   * for both new claims (`canClaim`) and Stage 2 existing-link re-validation (`C4d`).
   */
  validateMatchSequelAndAlias(
    game: LinkingGameDescriptor,
    canonical: LinkingCanonicalDescriptor,
  ): { valid: boolean; reason?: string } {
    const effectiveTitle = this.getEffectiveCanonicalTitle(canonical);
    if (!effectiveTitle.trim()) {
      return { valid: true };
    }

    const cleanEff =
      cleanTitleWithoutParentheticals(effectiveTitle) || effectiveTitle;
    const romName = canonical.rom_name || '';

    // Documented pack-in / demo / box-set / bundle-child shared discs are exempt from 1:1 title parity.
    if (game.bundle_parent_id != null) {
      return { valid: true };
    }
    if (canonical.packin_host_normalized_title) {
      return { valid: true };
    }
    // Safe regex boundary: detects standardized "Demo" variant tag on shared demo/pack-in discs.
    if (canonical.variants && /\bDemo\b/i.test(canonical.variants)) {
      return { valid: true };
    }
    if (romName) {
      // Safe regex boundary: recognizes explicit `(Demo)` / `(Beta)` / `(Proto)` DAT tags.
      if (/\((?:Demo|Beta|Proto)\)/i.test(romName)) {
        return { valid: true };
      }
      if (findRetailPackInDisc(romName) !== null) {
        return { valid: true };
      }
      // Safe regex boundary: strips ROM extension before `BOX_SET_ROM_GROUPING_MAP` lookup.
      const baseNoExt = romName
        .replace(/\.(?:xiso\.iso|[a-z0-9]{2,4})$/i, '')
        .trim()
        .toLowerCase();
      if (BOX_SET_ROM_GROUPING_MAP[baseNoExt] !== undefined) {
        return { valid: true };
      }
    }
    const gameNorm = normalizeTitleForMatching(game.title);
    const effNorm = normalizeTitleForMatching(cleanEff);
    if (
      SUPERSEDED_RELEASE_PAIRS.some(
        (pair) =>
          pair.platformId === game.platform_id &&
          ((this.matchesSupersededSide(
            game.title,
            pair.originalNormalizedTitle,
          ) &&
            this.matchesSupersededSide(
              cleanEff,
              pair.supersetNormalizedTitle,
            )) ||
            (this.matchesSupersededSide(
              cleanEff,
              pair.originalNormalizedTitle,
            ) &&
              this.matchesSupersededSide(
                game.title,
                pair.supersetNormalizedTitle,
              ))),
      )
    ) {
      return { valid: true };
    }

    // Bonus / Companion Disc handling (e.g. "Fable II - Bonus Disc", "Gears of War 2 - Limited Edition Bonus Disc",
    // "Pokémon Colosseum Bonus Disc" <-> "Pokemon Colosseum (USA) (Bonus Disc).iso", "Quake 4 - Bonus Disc").
    // Safe regex boundary: detects physical Bonus Disc / Bonus Content Disc / Bonus DVD / Bonus CD indicators in variants or ROM names.
    const hasBonusDiscMeta =
      Boolean(
        canonical.variants &&
        /\bbonus(?:\s+content)?\s+(?:disc|dvd|cd)\b/i.test(canonical.variants),
      ) ||
      Boolean(
        romName &&
        /\((?:bonus(?:\s+content)?\s+(?:disc|dvd|cd))\)/i.test(romName),
      );
    // Safe regex boundary: detects explicit trailing `- Bonus Disc` / `- Limited Edition Bonus Disc` / `- Bonus Content Disc` on optical titles.
    const hasBonusDiscTitle =
      /(?:\s+-\s+(?:limited\s+edition\s+)?|\s+)bonus(?:\s+content)?\s+(?:disc|dvd|cd)\s*$/i.test(
        cleanEff,
      );
    if (hasBonusDiscMeta || hasBonusDiscTitle) {
      // Safe regex boundary: strips bonus-disc packaging trailers from game and canonical titles for companion parity checks.
      const stripBonusTrailer = (s: string): string =>
        s
          .replace(
            /(?:\s+-\s+(?:limited\s+edition\s+)?|\s+)bonus(?:\s+content)?\s+(?:disc|dvd|cd)\s*$/i,
            '',
          )
          .trim();
      const gameBonusBase = stripBonusTrailer(game.title);
      const effBonusBase = stripBonusTrailer(cleanEff);
      const gameBonusNorm = normalizeTitleForMatching(gameBonusBase);
      const effBonusNorm = normalizeTitleForMatching(effBonusBase);
      // Safe regex boundary: identifies standalone Bonus Disc game entries (`Pokémon Colosseum Bonus Disc`).
      const gameItselfIsBonus = /\bbonus\b/i.test(game.title);
      if (
        gameBonusNorm &&
        effBonusNorm &&
        (gameBonusNorm === effBonusNorm ||
          titlesMatch(
            gameBonusBase,
            effBonusBase,
            undefined,
            game.platform_id,
          )) &&
        (areCanonicalTitlesSequelCompatible(gameBonusBase, effBonusBase) ||
          areUniqueSequelsGe2Compatible(gameBonusBase, effBonusBase)) &&
        (gameItselfIsBonus ||
          !this.isEditionOwnedByAnotherGame(
            game,
            effBonusBase,
            canonical.platform_id,
          ))
      ) {
        return { valid: true };
      }
    }

    if (this.isCompilationContainerGame(game)) {
      const sigGame = extractTitleSequelSignature(game.title);
      const sigEff = extractTitleSequelSignature(cleanEff);
      if (
        sigGame.length > 0 &&
        sigEff.length > 0 &&
        !sigEff.every((t) => sigGame.includes(t))
      ) {
        const constituents = parseComboCartConstituentTitles(game.title, {
          hasStandaloneGame: (cand) => this.hasEntity(game.platform_id, cand),
        });
        const hasConstituentMatch = constituents.some(
          (constituent) =>
            areCanonicalTitlesSequelCompatible(constituent, cleanEff) &&
            titlesMatch(
              constituent,
              cleanEff,
              romName || undefined,
              game.platform_id,
            ),
        );
        // Safe regex boundary: strips explicit combo wrapper banners (`- Double Pack`, `- Twin Pack`, `Bundle`) before fallback `&`/`+` constituent splitting.
        const rawComboParts = game.title
          .replace(/\s*[-–—]\s*(?:Double|Twin|Combo|Dual)\s+Pack\s*$/i, '')
          // Safe regex boundary: splits compound multi-game pack clauses on ` & `, ` + `, or ` and ` separators.
          .split(/\s+(?:&|\+|and)\s+/i)
          .map((p) => p.trim())
          .filter(Boolean);
        const implicitParts =
          constituents.length >= 2 ? constituents : rawComboParts;
        const hasImplicitFirstInstallment =
          implicitParts.length >= 2 &&
          sigGame.includes('2') &&
          implicitParts.some(
            (c) => extractTitleSequelSignature(c).length === 0,
          );
        const explainedTokens = new Set([
          ...sigGame,
          ...(hasImplicitFirstInstallment ? ['1'] : []),
        ]);
        const allExplained = sigEff.every((t) => explainedTokens.has(t));
        if (!hasConstituentMatch && !allExplained) {
          return { valid: false, reason: 'compilation_sequel_mismatch' };
        }
      }
      return { valid: true };
    }

    const parsedAltEntries: Array<{ name: string; comment: string }> = [];
    if (
      game.alternative_names !== undefined &&
      game.alternative_names !== null
    ) {
      let rawList: unknown[] = [];
      if (Array.isArray(game.alternative_names)) {
        rawList = game.alternative_names;
      } else if (typeof game.alternative_names === 'string') {
        try {
          const parsed = JSON.parse(game.alternative_names);
          if (Array.isArray(parsed)) rawList = parsed;
        } catch {
          rawList = [];
        }
      }
      for (const item of rawList) {
        if (typeof item === 'string') {
          if (item.trim()) {
            parsedAltEntries.push({ name: item.trim(), comment: '' });
          }
        } else if (item && typeof item === 'object') {
          const name = (item as { name?: unknown }).name;
          const comment = (item as { comment?: unknown }).comment;
          if (typeof name === 'string' && name.trim()) {
            parsedAltEntries.push({
              name: name.trim(),
              comment: typeof comment === 'string' ? comment.trim() : '',
            });
          }
        }
      }
    }
    // Safe regex boundary: rejects internal development codenames, working titles, and executables from claiming final retail discs.
    const isBlockedAltComment = (comment: string): boolean =>
      /\b(?:working|development|dev|codename|code\s*name|beta|proto(?:type)?|executable)\b/i.test(
        comment,
      );

    // Dual-title DATs (`A ~ B`, e.g. `Breakout ~ Breakaway IV`, `Street Racer ~ Speedway II`):
    // permit when one half matches the game cleanly and any secondary half matches a non-working IGDB alias.
    if (cleanEff.includes(' ~ ')) {
      // Safe regex boundary: splits dual-title No-Intro/Redump ` ~ ` segments for independent alias verification.
      const tildeParts = cleanEff
        .split(/\s+~\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (tildeParts.length >= 2) {
        const primaryMatches = tildeParts.some(
          (part) =>
            (titlesMatch(game.title, part, undefined, game.platform_id) ||
              gameNorm === normalizeTitleForMatching(part)) &&
            (areCanonicalTitlesSequelCompatible(game.title, part) ||
              areUniqueSequelsGe2Compatible(game.title, part)),
        );
        const allPartsAccounted = tildeParts.every((part) => {
          if (
            (titlesMatch(game.title, part, undefined, game.platform_id) ||
              gameNorm === normalizeTitleForMatching(part)) &&
            (areCanonicalTitlesSequelCompatible(game.title, part) ||
              areUniqueSequelsGe2Compatible(game.title, part))
          ) {
            return true;
          }
          const partNorm = normalizeTitleForMatching(part);
          return parsedAltEntries.some((entry) => {
            if (isBlockedAltComment(entry.comment)) return false;
            const entryNorm = normalizeTitleForMatching(entry.name);
            return (
              (Boolean(partNorm) && partNorm === entryNorm) ||
              (titlesMatch(entry.name, part, undefined, game.platform_id) &&
                areCanonicalTitlesSequelCompatible(entry.name, part))
            );
          });
        });
        if (primaryMatches && allPartsAccounted) {
          return { valid: true };
        }
      }
    }

    const matchesAllowedAltEntry = (candidateTitle: string): string | null => {
      const candNorm = normalizeTitleForMatching(candidateTitle);
      const candKeys = new Set(buildCanonicalLinkerMatchKeys(candidateTitle));
      for (const entry of parsedAltEntries) {
        if (isBlockedAltComment(entry.comment)) continue;
        if (
          this.hasVerbatimOwnerOnPlatform(
            game.platform_id,
            entry.name,
            game.stable_id,
            game.igdb_id,
          )
        ) {
          continue;
        }
        const entryNorm = normalizeTitleForMatching(entry.name);
        if (
          (candNorm && entryNorm && candNorm === entryNorm) ||
          (entryNorm && candKeys.has(entryNorm)) ||
          titlesMatch(entry.name, candidateTitle, undefined, game.platform_id)
        ) {
          return entry.name;
        }
      }
      return null;
    };
    const matchesBlockedAltEntry = (candidateTitle: string): boolean => {
      const candNorm = normalizeTitleForMatching(candidateTitle);
      return parsedAltEntries.some((entry) => {
        if (!isBlockedAltComment(entry.comment)) return false;
        const entryNorm = normalizeTitleForMatching(entry.name);
        return Boolean(candNorm && entryNorm && candNorm === entryNorm);
      });
    };

    const romOpt = romName || undefined;
    const strictAltMatch =
      game.alternative_names !== undefined
        ? findMatchingReleaseTitleWithAlternatives(
            game.title,
            cleanEff,
            romOpt,
            game.platform_id,
            game.alternative_names ?? undefined,
            canonical.region,
            {
              isCompilationGame: false,
              isTitleOwnedByOtherGame: (cand) =>
                this.hasVerbatimOwnerOnPlatform(
                  game.platform_id,
                  cand,
                  game.stable_id,
                  game.igdb_id,
                ),
            },
          )
        : null;
    const allowedAltMatchedTitle =
      (strictAltMatch?.matched && strictAltMatch.matchedTitle
        ? strictAltMatch.matchedTitle
        : null) ||
      matchesAllowedAltEntry(cleanEff) ||
      (canonical.source === 'retail_catalog'
        ? matchesAllowedAltEntry(effectiveTitle)
        : null);

    // Reject matches that rely solely on a blocked Working/Development/Codename alias (e.g. #22695-9 Project Berkley).
    if (
      matchesBlockedAltEntry(cleanEff) &&
      !allowedAltMatchedTitle &&
      !titlesMatch(game.title, cleanEff, romOpt, game.platform_id) &&
      gameNorm !== effNorm
    ) {
      return { valid: false, reason: 'alias_blocked_or_unmatched' };
    }

    if (titlesMatch(game.title, cleanEff, romOpt, game.platform_id)) {
      if (
        areCanonicalTitlesSequelCompatible(game.title, effectiveTitle) ||
        areUniqueSequelsGe2Compatible(game.title, effectiveTitle)
      ) {
        return { valid: true };
      }
      if (
        allowedAltMatchedTitle &&
        (areCanonicalTitlesSequelCompatible(
          allowedAltMatchedTitle,
          effectiveTitle,
        ) ||
          areUniqueSequelsGe2Compatible(allowedAltMatchedTitle, effectiveTitle))
      ) {
        return { valid: true };
      }
      return { valid: false, reason: 'sequel_mismatch' };
    }

    const strippedGameTitle = extractPhysicalEditionForVariant(game.title, {
      hasEntity: (cand) => {
        const candNorm = normalizeTitleForMatching(cand);
        if (!candNorm || candNorm === gameNorm) return false;
        return (
          this.hasEntity(game.platform_id, cand) ||
          (Boolean(effNorm) && candNorm === effNorm)
        );
      },
    }).baseTitle;
    const strippedEffTitle = extractPhysicalEditionForVariant(cleanEff, {
      hasEntity: (cand) => {
        const candNorm = normalizeTitleForMatching(cand);
        if (!candNorm || candNorm === effNorm) return false;
        return (
          this.hasEntity(game.platform_id, cand) ||
          (Boolean(gameNorm) && candNorm === gameNorm)
        );
      },
    }).baseTitle;
    const gameKeys = new Set([
      ...buildCanonicalLinkerMatchKeys(game.title),
      ...(strippedGameTitle && strippedGameTitle !== game.title
        ? buildCanonicalLinkerMatchKeys(strippedGameTitle)
        : []),
    ]);
    const canonKeys = [
      ...buildCanonicalLinkerMatchKeys(effectiveTitle),
      ...(strippedEffTitle && strippedEffTitle !== cleanEff
        ? buildCanonicalLinkerMatchKeys(strippedEffTitle)
        : []),
    ];
    const hasDirectKeyOverlap =
      (Boolean(gameNorm) && gameNorm === effNorm) ||
      canonKeys.some((k) => gameKeys.has(k));
    if (hasDirectKeyOverlap) {
      if (
        areCanonicalTitlesSequelCompatible(game.title, effectiveTitle) ||
        areUniqueSequelsGe2Compatible(game.title, effectiveTitle)
      ) {
        return { valid: true };
      }
      return { valid: false, reason: 'sequel_mismatch' };
    }

    if (allowedAltMatchedTitle) {
      if (
        areCanonicalTitlesSequelCompatible(
          allowedAltMatchedTitle,
          effectiveTitle,
        ) ||
        areUniqueSequelsGe2Compatible(allowedAltMatchedTitle, effectiveTitle)
      ) {
        return { valid: true };
      }
      return { valid: false, reason: 'alias_sequel_mismatch' };
    }

    // Enforce explicit multi-game compilation separation when single games lack a valid alias match.
    const effConstituents = parseComboCartConstituentTitles(cleanEff, {
      hasStandaloneGame: (cand) => this.hasEntity(game.platform_id, cand),
    });
    if (
      effConstituents.length >= 2 &&
      !this.isCompilationContainerGame(game) &&
      effNorm !== gameNorm
    ) {
      return { valid: false, reason: 'compilation_sequel_mismatch' };
    }

    // Reject distinct games sharing only a franchise colon/dash prefix with zero subtitle overlap (e.g. "Star Wars: Hunters" <-> "STAR WARS: Dark Forces").
    // Safe regex boundary: splits primary franchise prefix from subtitle across `:`, spaced `-`, or `|`.
    const splitPrefixSubtitle = (titleStr: string): [string, string] | null => {
      const m = titleStr.match(/^(.{3,}?)(?:\s*:\s*|\s+[-–—|]\s+)(.+)$/);
      return m ? [m[1].trim(), m[2].trim()] : null;
    };
    const gSplit = splitPrefixSubtitle(game.title);
    const eSplit = splitPrefixSubtitle(strippedEffTitle || cleanEff);
    if (gSplit && eSplit) {
      const gp = normalizeTitleForMatching(gSplit[0]);
      const ep = normalizeTitleForMatching(eSplit[0]);
      // Safe regex boundary: tokenizes alphanumeric subtitle content words excluding stop-words and edition labels.
      const subTokens = (s: string): string[] =>
        s
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter(
            (w) =>
              w.length >= 2 &&
              ![
                'the',
                'and',
                'of',
                'in',
                'to',
                'for',
                'edition',
                'remaster',
                'remastered',
                'vhs',
              ].includes(w),
          );
      if (
        gp &&
        gp.length >= 4 &&
        gp === ep &&
        !(
          gameNorm &&
          effNorm &&
          (gameNorm.startsWith(effNorm) || effNorm.startsWith(gameNorm))
        )
      ) {
        const gSubToks = subTokens(gSplit[1]);
        const eSubToks = new Set(subTokens(eSplit[1]));
        const hasSubOverlap = gSubToks.some((t) => eSubToks.has(t));
        if (gSubToks.length > 0 && eSubToks.size > 0 && !hasSubOverlap) {
          return { valid: false, reason: 'alias_blocked_or_unmatched' };
        }
      }
    }

    // Reject if another distinct game on the same platform owns the canonical title verbatim while this game does not.
    if (
      effNorm &&
      gameNorm &&
      effNorm !== gameNorm &&
      !hasDirectKeyOverlap &&
      this.hasVerbatimOwnerOnPlatform(
        game.platform_id,
        cleanEff,
        game.stable_id,
        game.igdb_id,
      )
    ) {
      return { valid: false, reason: 'alias_blocked_or_unmatched' };
    }

    if (
      !(
        areCanonicalTitlesSequelCompatible(game.title, effectiveTitle) ||
        areUniqueSequelsGe2Compatible(game.title, effectiveTitle)
      )
    ) {
      // Allow explicit "Zero" <-> "0" localized subtitle equivalence (e.g. "Phantom Blade Zero" <-> "Phantom Blade 0").
      // Safe regex boundary: folds standalone word `Zero` to `0` strictly for fallback localized numeral check.
      const zeroFoldGame = game.title.replace(/\bzero\b/gi, '0');
      const zeroFoldEff = effectiveTitle.replace(/\bzero\b/gi, '0');
      if (
        (zeroFoldGame !== game.title || zeroFoldEff !== effectiveTitle) &&
        normalizeTitleForMatching(zeroFoldGame) ===
          normalizeTitleForMatching(zeroFoldEff)
      ) {
        return { valid: true };
      }
      return { valid: false, reason: 'sequel_mismatch' };
    }

    return { valid: true };
  }

  canClaim(
    game: LinkingGameDescriptor,
    canonical: LinkingCanonicalDescriptor,
  ): boolean {
    const cid = canonical.id;
    const effectiveTitle = this.getEffectiveCanonicalTitle(canonical);
    const isExemptContainer = this.isCompilationContainerGame(game);
    if (cid != null && cid > 0) {
      if (this.usedCanonicalIdsByGame.get(game.stable_id)?.has(cid)) {
        return false;
      }
      const existingHolders = (
        this.allHoldersByCanonicalId.get(cid) || []
      ).filter((h) => h.stable_id !== game.stable_id);
      if (
        !isExemptContainer &&
        game.igdb_id == null &&
        game.bundle_parent_id == null &&
        !hasMetadataConstituentGames(game.metadata_json) &&
        existingHolders.some(
          (h) =>
            h.platform_id === game.platform_id && h.bundle_parent_id == null,
        )
      ) {
        return false;
      }
      if (!this.isSharedDiscExempt(game, canonical)) {
        const owner = this.exclusiveOwnerByCanonicalId.get(cid);
        if (owner !== undefined && owner !== game.stable_id) {
          return false;
        }
        // Prevent a version_parent edition (e.g. Digital Expanded Edition) from sharing a
        // compilation's own canonical release on the same platform.
        if (
          game.version_parent_igdb_id != null &&
          existingHolders.some(
            (h) =>
              h.platform_id === game.platform_id &&
              h.bundle_parent_id == null &&
              this.isCompilationContainerGame(h) &&
              h.igdb_id != null &&
              h.igdb_id === game.version_parent_igdb_id,
          )
        ) {
          return false;
        }
      } else if (isExemptContainer && existingHolders.length > 0) {
        for (const holder of existingHolders) {
          if (holder.platform_id !== game.platform_id) continue;
          if (!this.isCompilationContainerGame(holder)) continue;
          if (this.hasCuratedSharedDiscAllowance(canonical, game, holder)) {
            continue;
          }
          if (game.igdb_id == null && holder.igdb_id != null) {
            return false;
          }
          const gameSeqCompatWithEffective = areCanonicalTitlesSequelCompatible(
            game.title,
            effectiveTitle,
          );
          const gameNorm = normalizeTitleForMatching(game.title);
          const holderNorm = normalizeTitleForMatching(holder.title);
          const effNorm = normalizeTitleForMatching(
            cleanTitleWithoutParentheticals(effectiveTitle) || effectiveTitle,
          );
          const stripSupersetTokens = (title: string): string =>
            normalizeTitleForMatching(
              title
                // Safe regex boundary: strips explicit multi-collection suffixes/ranges to compare shared sub-collection stems cleanly.
                .replace(
                  /\b(?:saga|trilogy|anthology|complete(?:\s+collections?)?|collections?|\d+\s*(?:\+|&)\s*\d+)\b|\s+(?:\d+|ii|iii)$/gi,
                  ' ',
                ),
            );
          const gameStem = stripSupersetTokens(game.title);
          const holderStem = stripSupersetTokens(holder.title);
          const isExplicitSupersetSubCollection =
            gameNorm !== holderNorm &&
            Boolean(effNorm) &&
            Boolean(gameStem) &&
            gameStem === holderStem &&
            (effNorm === gameNorm || effNorm === holderNorm) &&
            // Safe regex boundary: permits recognized multi-collection box sets (`Saga`, `Trilogy`, `Anthology`, `1+2`, `1 & 2`) to share sub-collection discs.
            /\b(?:saga|trilogy|anthology|complete(?:\s+collections?)?)\b|\b\d+\s*(?:\+|&)\s*\d+\b/i.test(
              `${game.title} ${holder.title}`,
            );
          if (!gameSeqCompatWithEffective && !isExplicitSupersetSubCollection) {
            return false;
          }
          if (
            game.igdb_id != null &&
            holder.igdb_id != null &&
            game.igdb_id !== holder.igdb_id &&
            !isExplicitSupersetSubCollection
          ) {
            return false;
          }
        }
      }
    }
    if (
      !isExemptContainer &&
      this.isEditionOwnedByAnotherGame(
        game,
        effectiveTitle,
        canonical.platform_id,
      )
    ) {
      return false;
    }
    if (
      isExemptContainer &&
      this.isSubsumedEditionOwnedByAnotherGame(
        game,
        effectiveTitle,
        canonical.platform_id,
      )
    ) {
      return false;
    }
    if (!this.validateMatchSequelAndAlias(game, canonical).valid) {
      return false;
    }
    return true;
  }

  markClaimed(
    game: LinkingGameDescriptor,
    canonical: LinkingCanonicalDescriptor,
  ): void {
    this.recordExistingLink(game, canonical);
  }
}
