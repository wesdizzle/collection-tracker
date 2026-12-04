/**
 * PURE SOURCE FORMAT & STRING MATCHING UTILITIES
 *
 * Lightweight, zero-dependency string extraction, region extraction, variant extraction,
 * and platform matching routines.
 *
 * Safe for execution across both Cloudflare Workers edge isolates and local Node runtimes.
 */

import {
  BOX_SET_DISC_LABELS,
  findRetailPackInDisc,
  getCuratedReleaseTags,
  isRetailHostEmulatorExtractTag,
  resolveRedumpMultiDiscRegionQuirk,
  shouldSuppressRedumpDiscVariant,
} from './special_labels.js';

/**
 * Interface representing a platform database record.
 */
export interface PlatformRecord {
  id: number;
  name: string;
  display_name: string;
}

// Safe regex boundary: matches standardized Redump/No-Intro DAT parenthetical disc/side
// tokens (`(Disc 1)`, `(Side A)`, `(Ichi)`, `(Ni)`), never game titles.
export const NUMBERED_DISC_REGEX =
  /^(?:disc|disco|disque|disk|side)\s+[a-zA-Z0-9]+(?:\s+of\s+[0-9]+|\s*[/\\\\]\s*[0-9]+)?$/i;

/**
 * Matches Japanese counting disc indicators: Ichi, Ni, San, Yon, Shi, Go.
 */
// Safe regex boundary: closed 6-word set of Japanese cardinal disc-numbering markers in Redump parentheticals.
export const JP_DISC_REGEX = /^(?:ichi|ni|san|yon|shi|go)$/i;

// Safe regex boundary: strips container/ROM image file extensions (including multi-part `.xiso.iso`) from DAT filenames before map lookup.
export const STRIP_ROM_EXTENSION_RE = /\.(?:xiso\.iso|[a-z0-9]{2,4})$/i;

// Safe regex boundary: closed pack-in companion disc descriptor markers (`Demo`, `Trial Edition`, `Bonus Disc`, `Sampler`).
export const PACK_IN_COMPANION_DISC_RE =
  /\b(?:demo|trial\s+edition|bonus\s+disc|sampler)\b/i;

export function stripRomExtension(filename: string | null | undefined): string {
  if (!filename) return '';
  return filename.replace(STRIP_ROM_EXTENSION_RE, '').trim();
}

export function isPackInCompanionDiscLabel(
  text: string | null | undefined,
): boolean {
  if (!text) return false;
  return PACK_IN_COMPANION_DISC_RE.test(text);
}

/**
 * Extracts a numeric disc/side ordering ordinal from structured `disc_label` or fallback
 * DAT `rom_name` so multi-disc releases sort deterministically (1, 2, ..., 99).
 */
export function extractDiscOrdinal(rel: {
  disc_label?: unknown;
  rom_name?: unknown;
}): number {
  const label = String(rel.disc_label || '');
  // Safe regex boundary: matches leading Redump/No-Intro disc ordinal at start of structured `disc_label`.
  let m = label.match(/^(?:disc|disco|disque|disk)\s+(\d+)/i);
  if (m) return parseInt(m[1], 10);
  const rom = String(rel.rom_name || '');
  // Safe regex boundary: fallback extraction of closed disc ordinal word+digits from DAT `rom_name`.
  m = rom.match(/\b(?:disc|disco|disque|disk)\s*(\d+)/i);
  if (m) return parseInt(m[1], 10);
  return 99;
}

/**
 * Recognized disc-role parentheticals that identify a disc's function within
 * a multi-disc retail box rather than a separate edition/variant.
 */
export const DISC_ROLE_INDICATORS = new Set<string>([
  'play disc',
  'data disc',
  'data installation disc',
  'installation disc',
  'install disc',
  'game disc',
  'key disc',
  'install',
  'play',
  'single player',
  'single-player',
  'multiplayer',
  'campaign',
  'campanha',
  'add-on disc',
  'add-on content disc',
  'expansion disk',
  'expansion disc',
  'additional content packs install disc',
  'zusaetzliche inhaltspacks installations-disc',
  'tsuika contents disc',
  'dlc installer',
  'voice over pack',
  'game',
]);

/**
 * Compilation-scoped per-disc game subtitles.
 * Keyed by lowercase compilation release prefix so that standalone releases of those
 * games (e.g., standalone Batman: Arkham Asylum or Heavy Rain) are never affected.
 */
export const COMPILATION_DISC_SUBTITLES: Record<string, ReadonlySet<string>> = {
  'batman - return to arkham': new Set(['arkham asylum', 'arkham city']),
  'bioshock - the collection': new Set([
    'bioshock-bioshock 2 disc',
    'bioshock infinite disc',
  ]),
  'bioshock - ultimate rapture edition': new Set([
    'bioshock - bonus content',
    'bioshock 2 - bonus content',
  ]),
  'heavy rain & beyond - two souls collection': new Set([
    'heavy rain',
    'beyond - two souls',
  ]),
};

/**
 * Checks if a parenthetical inner string is a compilation-scoped disc subtitle
 * when evaluated against the full release/ROM name.
 */
export function isCompilationDiscSubtitle(
  content: string,
  fullReleaseName?: string | null,
): boolean {
  if (!fullReleaseName) return false;
  const normContent = content.toLowerCase().trim();
  const normRelease = fullReleaseName.toLowerCase().trim();
  for (const [prefix, subtitles] of Object.entries(
    COMPILATION_DISC_SUBTITLES,
  )) {
    if (normRelease.startsWith(prefix) && subtitles.has(normContent)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks if a parenthetical inner string is a disc/side or disc-role indicator.
 */
export function isDiscOrRoleIndicator(
  content: string,
  fullReleaseName?: string | null,
): boolean {
  const normalized = content.toLowerCase().trim();
  if (NUMBERED_DISC_REGEX.test(normalized)) return true;
  if (JP_DISC_REGEX.test(normalized)) return true;
  if (DISC_ROLE_INDICATORS.has(normalized)) return true;
  if (isCompilationDiscSubtitle(normalized, fullReleaseName)) return true;
  return false;
}

const REGIONS_MAP: Record<string, string> = {
  usa: 'USA',
  europe: 'Europe',
  japan: 'Japan',
  world: 'World',
  asia: 'Asia',
  france: 'France',
  germany: 'Germany',
  australia: 'Australia',
  uk: 'UK',
  'united kingdom': 'UK',
  canada: 'Canada',
  korea: 'Korea',
  brazil: 'Brazil',
  spain: 'Spain',
  italy: 'Italy',
  netherlands: 'Netherlands',
  sweden: 'Sweden',
  russia: 'Russia',
  china: 'China',
  taiwan: 'Taiwan',
  portugal: 'Portugal',
  denmark: 'Denmark',
  norway: 'Norway',
  finland: 'Finland',
  'hong kong': 'Hong Kong',
  hongkong: 'Hong Kong',
  latam: 'Latin America',
  'latin america': 'Latin America',
  nz: 'New Zealand',
  'new zealand': 'New Zealand',
  scandinavia: 'Scandinavia',
  poland: 'Poland',
  austria: 'Austria',
  switzerland: 'Switzerland',
  ireland: 'Ireland',
  turkey: 'Turkey',
  'united arab emirates': 'United Arab Emirates',
  uae: 'United Arab Emirates',
  greece: 'Greece',
  'south africa': 'South Africa',
  india: 'India',
  mexico: 'Mexico',
  belgium: 'Belgium',
  israel: 'Israel',
  croatia: 'Croatia',
  czech: 'Czech Republic',
  hungary: 'Hungary',
  slovakia: 'Slovakia',
};

const RECOGNIZED_REGIONS = new Set<string>([
  ...Object.keys(REGIONS_MAP),
  'unknown',
]);

const RECOGNIZED_LANGUAGES = new Set<string>([
  'en',
  'fr',
  'de',
  'es',
  'it',
  'nl',
  'pt',
  'sv',
  'no',
  'da',
  'fi',
  'pl',
  'ru',
  'ja',
  'zh',
  'ko',
  'el',
  'tr',
  'uk',
  'ar',
  'he',
  'th',
  'vi',
  'cs',
  'hu',
  'hr',
  'sk',
  'ro',
  'hi',
  'bg',
  'ca',
  'sl',
  'is',
  'id',
  'lt',
  'lv',
  'et',
  'sr',
  'ms',
  'tl',
  'af',
  'eu',
  'gl',
  'hant',
  'hans',
  'zh-hant',
  'zh-hans',
  'pt-br',
  'pt-pt',
  'es-xl',
  'es-la',
  'es-es',
  'fr-ca',
  'en-gb',
  'en-us',
  'm1',
  'm2',
  'm3',
  'm4',
  'm5',
  'm6',
  'm7',
  'm8',
  'm9',
  'multi1',
  'multi2',
  'multi3',
  'multi4',
  'multi5',
  'multi6',
  'multi7',
  'multi8',
  'multi9',
  'english',
  'french',
  'german',
  'spanish',
  'italian',
  'dutch',
  'portuguese',
  'swedish',
  'norwegian',
  'danish',
  'finnish',
  'polish',
  'russian',
  'japanese',
  'chinese',
  'korean',
  'czech',
  'hungarian',
  'greek',
  'turkish',
  'arabic',
  'hebrew',
  'thai',
  'vietnamese',
  'croatian',
  'slovak',
  'romanian',
  'hindi',
  'bulgarian',
  'catalan',
  'slovenian',
  'icelandic',
  'indonesian',
]);

/**
 * Checks if a string content consists entirely of regions, languages, or disc indicators.
 * Used to separate variants from language/region/disc parentheticals.
 *
 * @param content Parenthetical inner content.
 * @returns True if it is a region, language, or disc, false otherwise.
 */
export function isRegionOrLanguageOrDisc(
  content: string,
  fullReleaseName?: string | null,
): boolean {
  const normalized = content.toLowerCase().trim();
  if (!normalized) return true;

  if (isDiscOrRoleIndicator(normalized, fullReleaseName)) return true;
  if (RECOGNIZED_REGIONS.has(normalized)) return true;

  // First split by comma, slash, or plus to keep multi-word regions (e.g., "United Kingdom", "Latin America")
  // and hyphenated language tags (e.g., "Zh-Hant", "Pt-BR") intact.
  // Safe regex boundary: splits No-Intro/Redump comma/slash/plus tag delimiters inside closed parentheticals.
  const commaSegments = normalized.split(/[,/+\\]+/);
  const allCommaSegmentsMatch = commaSegments.every((seg) => {
    const s = seg.trim();
    if (!s) return true;
    return RECOGNIZED_REGIONS.has(s) || RECOGNIZED_LANGUAGES.has(s);
  });
  if (allCommaSegmentsMatch) return true;

  // Fallback token split for space/hyphen-separated language/region lists
  // Safe regex boundary: splits space/hyphen/delimiter-separated DAT region and language codes for exact Set lookup.
  const parts = normalized.split(/[\s,/\-\\+]+/);
  return parts.every((part) => {
    const p = part.trim();
    if (!p) return true;
    return RECOGNIZED_REGIONS.has(p) || RECOGNIZED_LANGUAGES.has(p);
  });
}

/**
 * Extracts all pure language parenthetical token lists (e.g. `['En', 'Fr', 'De']`)
 * from a DAT release name while ignoring region/disc parentheticals.
 */
// Safe regex boundary: extracts closed DAT parenthetical tokens (delimited by `(...)`)
// for recognized ISO language codes rather than matching game title prose.
function extractPureLanguageTuples(releaseName: string): string[][] {
  const matches = releaseName.match(/\(([^)]+)\)/g);
  if (!matches) return [];
  const tuples: string[][] = [];

  for (const rawMatch of matches) {
    const inner = rawMatch.slice(1, -1).trim();
    const innerLower = inner.toLowerCase();
    if (!innerLower || RECOGNIZED_REGIONS.has(innerLower)) continue;
    // Safe regex boundary: splits delimited ISO language codes inside pure DAT language parentheticals.
    const rawTokens = inner
      .split(/[,/+\\]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (
      rawTokens.length > 0 &&
      rawTokens.every((t) => {
        const lower = t.toLowerCase();
        return (
          RECOGNIZED_LANGUAGES.has(lower) && !RECOGNIZED_REGIONS.has(lower)
        );
      })
    ) {
      tuples.push(rawTokens);
    }
  }
  return tuples;
}

/**
 * Extracts a canonical comma-joined multi-language tuple (e.g. `"En,Fr,De"`, `"Es,It"`)
 * from a DAT release filename or title when present.
 */
export function extractLanguageTuple(releaseName: string): string | null {
  const tuples = extractPureLanguageTuples(releaseName);
  if (tuples.length === 0) return null;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const group of tuples) {
    for (const token of group) {
      const lower = token.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      deduped.push(token);
    }
  }
  return deduped.length > 0 ? deduped.join(',') : null;
}

/**
 * Checks if a release name contains a language parenthetical that excludes English
 * (e.g. "(Fr,De)", "(Es,It)", "(De)", "(Ja)").
 * Used during DAT deduplication to prefer unrestricted or English-inclusive releases
 * over non-English-only regional sub-prints.
 */
export function hasNonEnglishOnlyLanguageTag(releaseName: string): boolean {
  const englishTokens = new Set(['en', 'en-us', 'en-gb', 'english']);
  for (const tokens of extractPureLanguageTuples(releaseName)) {
    if (!tokens.some((t) => englishTokens.has(t.toLowerCase()))) {
      return true;
    }
  }
  return false;
}

/**
 * Determines whether a parenthetical on a numbered multi-disc release is a true
 * edition/revision/hardware variant (returns true) vs. a per-disc content subtitle
 * like "(Red Dead Redemption Single Player)", "(Subsistence)", "(Dante)" (returns false).
 */
// Safe regex boundary: classifies closed DAT parenthetical variant/revision tags on
// multi-disc releases rather than freeform game entity titles.
export function isTrueEditionOrRevisionVariant(content: string): boolean {
  const lower = content.toLowerCase().trim();

  // 1. Revisions, versions, firmware, and Sony/Nintendo serial/build codes
  // Safe regex boundary: matches closed DAT revision/firmware/serial tags (`Rev A`, `v1.01`, `CUSA-12345`).
  if (
    /^(?:rev\s*(?:[a-z]|\d+(?:\.\d+)*)\b|v\d+(?:\.\d+)*[a-z]?|alt(?:\s+\d+)?|fw\d+(?:\.\d+)*|cusa-\d+|second printing)$/i.test(
      lower,
    )
  ) {
    return true;
  }

  // 2. Pre-release, demo, prototype, sample, kiosk
  // Safe regex boundary: matches finite Redump/No-Intro pre-release stage qualifiers inside parentheticals.
  if (
    /\b(?:beta|proto|prototype|demo|kiosk|sample|promo|taikenban)\b/i.test(
      lower,
    )
  ) {
    return true;
  }

  // 3. Structural retail edition/exclusivity phrases, budget lines, hardware enhancements, and boutique reprint imprints
  if (
    // Safe regex boundary: matches finite DAT parenthetical edition/budget imprint/hardware/boutique labels.
    /\b(?:edition|version|reprint|rerel|re-?release|exclusive|deluxe|goty|game of the year|greatest hits|platinum|playstation.*the best|rockstar classics|classics?|nintendo selects|player'?s choice|shindou|genteiban|shokai|tokubetsu|premium|bundle)\b/i.test(
      lower,
    ) ||
    // Safe regex boundary: matches hardware feature / digital platform / boutique publisher DAT parentheticals.
    /\b(?:edc|sgb|gb compatible|ndsi|virtual console|switch online|lodgenet|sega channel|e-reader|retro-bit|iam8bit|limited run)\b/i.test(
      lower,
    ) ||
    // Safe regex boundary: exact closed set of US big-box retailer exclusive DAT parenthetical tags.
    /^(?:walmart|gamestop|best buy|target|amazon)$/i.test(lower)
  ) {
    return true;
  }

  return false;
}

/**
 * Extracts region codes from a release title.
 *
 * @param name The raw release name containing parentheses.
 * @returns Comma-separated region string or null.
 */
export function extractRegions(name: string): string | null {
  if (!name) return null;

  const quirkRegion = resolveRedumpMultiDiscRegionQuirk(name);
  if (quirkRegion) {
    return quirkRegion;
  }

  const found: string[] = [];
  // Safe regex boundary: non-nested `([^)]+)` scanner extracting DAT parenthetical region tags.
  const parentheticalMatches = name.match(/\(([^)]+)\)/g);
  if (parentheticalMatches) {
    for (const match of parentheticalMatches) {
      const content = match.slice(1, -1);
      // Split by comma or slash first to preserve multi-word regions like "United Kingdom", "Latin America", "Hong Kong"
      // Safe regex boundary: splits comma/slash DAT region delimiters while preserving multi-word country names.
      const segments = content.split(/[,/]+/);
      for (const seg of segments) {
        const cleanSeg = seg.trim().toLowerCase();
        if (REGIONS_MAP[cleanSeg]) {
          const mapped = REGIONS_MAP[cleanSeg];
          if (!found.includes(mapped)) {
            found.push(mapped);
          }
          continue;
        }
        // Fallback: split by whitespace if segment wasn't a multi-word region
        // Safe regex boundary: splits space-delimited short region codes inside parenthetical tags.
        const parts = cleanSeg.split(/\s+/);
        for (const part of parts) {
          const cleanPart = part.trim().toLowerCase();
          if (REGIONS_MAP[cleanPart]) {
            const mapped = REGIONS_MAP[cleanPart];
            if (!found.includes(mapped)) {
              found.push(mapped);
            }
          }
        }
      }
    }
  }
  return found.length > 0 ? found.join(', ') : null;
}

/**
 * Extracts variant indicators (such as 'Beta', 'Proto', 'Rev 1', 'Greatest Hits',
 * 'Nintendo Selects', 'Superseded') from a release title while ignoring regions,
 * languages, disc indicators, and per-disc subtitles on multi-disc sets.
 *
 * @param name Raw release name containing parenthetical variants.
 * @param platformId Optional platform ID for curated special-label and superseded lookups.
 * @returns Comma-separated list of variants, or null.
 */
export function extractVariants(
  name: string,
  platformId?: number,
): string | null {
  if (!name) return null;

  const found: string[] = [];
  // Safe regex boundary: non-nested `([^)]+)` scanner extracting closed DAT parenthetical variant tags.
  const parentheticalMatches = name.match(/\(([^)]+)\)/g);

  // Check if this release is a numbered multi-disc entry (e.g. (Disc 1), (Disco 2), (Disque 1))
  const hasNumberedDisc = Boolean(
    parentheticalMatches?.some((m) => {
      const inner = m.slice(1, -1).trim();
      return NUMBERED_DISC_REGEX.test(inner) || JP_DISC_REGEX.test(inner);
    }),
  );

  const isDateToken = (token: string): boolean =>
    // Safe regex boundary: strict ISO/dot/slash build-date/timestamp token inside DAT parenthetical (`1998-07-16`).
    /^(?:19|20)\d{2}(?:[-./]\d{1,2}(?:[-./]\d{1,2}(?:[T\s_-][0-9a-z:.]+)?)?)?$/i.test(
      token.trim(),
    ) ||
    // Safe regex boundary: strict DD-MM-YYYY / MM-DD-YYYY build-date token inside DAT parenthetical.
    /^\d{1,2}[-./]\d{1,2}[-./](?:19|20)\d{2}$/.test(token.trim());

  if (parentheticalMatches) {
    for (const match of parentheticalMatches) {
      const rawContent = match.slice(1, -1).trim();
      if (!isRegionOrLanguageOrDisc(rawContent, name)) {
        // Ignore pure build dates and timestamps on Beta/Proto/Demo/Debug ROMs (e.g. "1998-07-16", "2006-12-14 17.05")
        if (isDateToken(rawContent)) {
          continue;
        }
        // Strip comma-separated build dates inside compound parentheticals (e.g. "Climax, 2004-05-31" -> "Climax")
        const content = rawContent
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && !isDateToken(s))
          .join(', ');
        if (!content) {
          continue;
        }
        // If this is a numbered multi-disc release, ignore per-disc content subtitles
        // (e.g. "(Red Dead Redemption Single Player)", "(Undead Nightmare and Multiplayer)",
        // "(Subsistence)", "(Persistence)", "(Existence)", "(Dante)", "(Lucia)")
        if (hasNumberedDisc && !isTrueEditionOrRevisionVariant(content)) {
          continue;
        }
        if (shouldSuppressRedumpDiscVariant(name, hasNumberedDisc, content)) {
          continue;
        }
        if (!found.includes(content)) {
          found.push(content);
        }
      }
    }
  }

  // Append curated special-label tags (e.g. Nintendo Selects, Platinum Hits, Greatest Hits,
  // New Play Control!, Player's Choice, Essentials, Classic NES Series) and Superseded tag
  const regionStr = extractRegions(name);
  const curatedTags = getCuratedReleaseTags(name, regionStr, platformId);
  for (const tag of curatedTags) {
    if (
      !found.some((existing) => existing.toLowerCase() === tag.toLowerCase())
    ) {
      found.push(tag);
    }
  }

  return found.length > 0 ? found.join(', ') : null;
}

/**
 * Extracts a human-readable per-disc label (e.g., "Disc 1 • Red Dead Redemption Single Player",
 * "Play Disc", "Add-On Disc") from a ROM filename for display in the detail view.
 */
export function extractDiscLabel(
  romName: string | null | undefined,
): string | null {
  if (!romName) return null;
  const baseLower = romName
    // Safe regex boundary: strips fixed ROM extension (`.xiso.iso` or 2..4 char ext) prior to box-set lookup.
    .replace(/\.(?:xiso\.iso|[a-z0-9]{2,4})$/i, '')
    .trim()
    .toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BOX_SET_DISC_LABELS, baseLower)) {
    return BOX_SET_DISC_LABELS[baseLower];
  }
  // Safe regex boundary: non-nested `([^)]+)` scanner extracting DAT disc number and subtitle tags.
  const parentheticalMatches = romName.match(/\(([^)]+)\)/g);
  if (!parentheticalMatches) return null;

  let discNumberPart: string | null = null;
  let subtitlePart: string | null = null;

  for (const match of parentheticalMatches) {
    const content = match.slice(1, -1).trim();
    const lower = content.toLowerCase();
    if (NUMBERED_DISC_REGEX.test(lower)) {
      discNumberPart = content;
    } else if (
      DISC_ROLE_INDICATORS.has(lower) ||
      isCompilationDiscSubtitle(lower, romName)
    ) {
      subtitlePart = content;
    } else if (
      discNumberPart &&
      !isRegionOrLanguageOrDisc(content, romName) &&
      !isTrueEditionOrRevisionVariant(content)
    ) {
      subtitlePart = content;
    }
  }

  if (discNumberPart && subtitlePart) {
    return `${discNumberPart} — ${subtitlePart}`;
  }
  return discNumberPart || subtitlePart || null;
}

export const UNCONDITIONALLY_IGNORED_REDUMP_CATEGORIES = new Set<string>([
  'coverdiscs',
  'demos',
  'video',
  'preproduction',
]);

export const IGDB_MATCHED_REDUMP_CATEGORIES = new Set<string>([
  'multimedia',
  'applications',
  'audio',
]);

export const IGNORED_REDUMP_CATEGORIES = new Set<string>([
  ...UNCONDITIONALLY_IGNORED_REDUMP_CATEGORIES,
  ...IGDB_MATCHED_REDUMP_CATEGORIES,
]);

/**
 * Matches the three retail boxed PlayStation VR Demo Disc volumes (1.0, 2.0, 3)
 * cataloged under PS4 `<category>Demos</category>` in Redump DATs despite being
 * official physical retail PSVR pack-in box discs.
 */
const REDUMP_OPTICAL_PLATFORM_IDS = new Set<number>([
  1, 10, 20, 22, 24, 28, 29, 30, 31, 32, 34, 35, 39, 42, 43, 46, 47, 48, 49, 50,
]);

// Modern physical flash-card consoles (Switch, Switch 2, PS Vita) release native retail collections
// under `(Best Collection)` / `(QUByte Classics)` rather than retro ROM emulator dumps.
const MODERN_FLASH_CARD_PLATFORM_IDS = new Set<number>([26, 27, 33]);

export function isCuratedPsvrDemoDiscTitle(
  title: string | null | undefined,
): boolean {
  if (!title) return false;
  // Safe regex boundary: strips container image extension before matching the three curated PSVR Demo Disc titles.
  const cleaned = title
    .trim()
    .replace(/\.(?:iso|cue|bin|chd|pkg|zip|7z)$/i, '')
    .trim();
  // Safe regex boundary: matches the three curated boxed retail PS4 PSVR Demo Disc releases.
  return /^playstation\s+vr\s+demo\s+disc(?:\s+(?:2(?:\.0)?|3))?(?:\s*(?:\([^)]*\)|\[[^\]]*\]))*$/i.test(
    cleaned,
  );
}

/**
 * Determines whether a release or ROM should be ignored based on global,
 * authoritative Redump `<category>`, or platform-specific rules.
 *
 * @param releaseName The clean release title.
 * @param romName The ROM filename.
 * @param platformId The platform ID.
 * @param datCategory Optional Redump XML `<category>` tag value.
 * @returns True if the release is ignored, false otherwise.
 */
export function isIgnoredFormatRelease(
  releaseName: string,
  romName: string,
  platformId?: number,
  datCategory?: string | null,
  options?: { allowConditionalCategories?: boolean },
): boolean {
  // Retail pack-in bonus discs (e.g. Mega Man Legends 2 Demo inside Tron Bonne) are legitimate commercial media
  if (findRetailPackInDisc(romName)) {
    return false;
  }

  // The three retail boxed PSVR Demo Discs are official physical PS4 (34) media
  // even when categorized under Redump `<category>Demos</category>`.
  if (
    isCuratedPsvrDemoDiscTitle(releaseName) ||
    isCuratedPsvrDemoDiscTitle(romName)
  ) {
    if (platformId === 34) return false;
  }

  // Honor authoritative Redump XML <category> classification (retaining Games,
  // Add-Ons on optical disc platforms, Bonus Discs, Educational, and unclassified entries;
  // retaining Applications/Multimedia/Audio only when matched against an IGDB-cataloged game on the platform).
  const normalizedCategory = datCategory?.trim().toLowerCase() || '';
  if (normalizedCategory) {
    if (UNCONDITIONALLY_IGNORED_REDUMP_CATEGORIES.has(normalizedCategory)) {
      return true;
    }
    if (
      IGDB_MATCHED_REDUMP_CATEGORIES.has(normalizedCategory) &&
      !options?.allowConditionalCategories
    ) {
      return true;
    }
  }

  const romLower = romName.toLowerCase();
  const relLower = releaseName.toLowerCase();
  const lastDot = romLower.lastIndexOf('.');
  const ext = lastDot !== -1 ? romLower.substring(lastDot) : '';

  const badExtensions = [
    '.tmd',
    '.tik',
    '.cert',
    '.app',
    '.cetk',
    '.pkg',
    '.unh',
    '.bcn',
  ];
  if (badExtensions.includes(ext)) return true;

  const isNonOpticalPlatform =
    platformId !== undefined
      ? !REDUMP_OPTICAL_PLATFORM_IDS.has(platformId)
      : false;
  const isCartridgeExtension =
    ext === '.sfc' ||
    ext === '.z64' ||
    ext === '.nes' ||
    ext === '.fds' ||
    ext === '.gb' ||
    ext === '.gbc' ||
    ext === '.gba' ||
    ext === '.nds' ||
    ext === '.dsi' ||
    ext === '.3ds' ||
    ext === '.md' ||
    ext === '.sms' ||
    ext === '.gg' ||
    ext === '.pce' ||
    ext === '.ngc' ||
    ext === '.ngp' ||
    ext === '.a26' ||
    ext === '.a52' ||
    ext === '.a78' ||
    ext === '.col' ||
    ext === '.int' ||
    ext === '.lnx' ||
    ext === '.jag' ||
    ext === '.j64' ||
    ext === '.rom' ||
    ext === '.lyx' ||
    ext === '.32x' ||
    ext === '.sgx';
  if (
    normalizedCategory === 'add-ons' &&
    (isNonOpticalPlatform || isCartridgeExtension)
  ) {
    return true;
  }

  // PlayStation Vita (Platform 33): Support canonical .psv images and .zip archives; reject .vpk
  if (platformId === 33) {
    if (ext === '.vpk') {
      return true;
    }
    if (ext !== '.psv' && ext !== '.zip' && ext !== '.7z' && ext !== '') {
      return true;
    }
  }

  if (romLower.startsWith('tmd.')) return true;
  const nameWithoutExt =
    lastDot !== -1 ? romLower.substring(0, lastDot) : romLower;
  // Safe regex boundary: rejects purely numeric internal Sony/PS3 disc/title IDs (`0001`, `1.00`).
  if (/^\d+(\.\d+)*$/.test(romLower) || /^\d+(\.\d+)*$/.test(nameWithoutExt)) {
    return true;
  }

  const combined = `${relLower} ${romLower}`;
  if (
    (platformId !== 33 && combined.includes('[b]')) ||
    combined.includes('[bios]') ||
    // Safe regex boundary: matches hardware boot ROM and factory diagnostic/aging/hardware-adapter non-game cartridges in DAT filenames.
    /\bboot\s+rom\b/i.test(combined) ||
    // Safe regex boundary: finite factory/kiosk/test/modem hardware cartridge vocabulary defined in No-Intro/Redump naming conventions.
    /\b(?:test\s+cartridge|64dd\s+hardware\s+test|aging\s+(?:cassette|cartridge|program|ver\.?)|snsp\s+aging|atari\s+pam\b|development\s+card|lcd\s+tester|production\s+test\s+program|kid\s+vid\s+voice\s+module|nitro-eva|ntr\s+aging|monitor\s+test|controller\s+tester|demonstration\s+cartridge|arcade\s+peripheral|pp-aa\d+\s*-\s*pusher\s*-\s*program|noe\s+movie\s+player|fmc\s+disk\s+card\s+checker|color\s*(?:&|and)\s*switch\s+test|super\s+famicom\s+box|nintendo\s+64\s+modem|nintendo\s+ds\s+title\s+recommendation\s+program|xband)\b/i.test(
      combined,
    )
  ) {
    return true;
  }

  // Virtual Genesis Lock-On combination ROMs (combining Sonic & Knuckles + Sonic 1/2/3)
  if (
    // Safe regex boundary: rejects Redump/No-Intro virtual Genesis Sonic & Knuckles Lock-On composite images.
    /\bsonic\s*(?:&|and)\s*knuckles\s*\+/i.test(combined) ||
    // Safe regex boundary: rejects `(Lock-On Combination)` composite dumps on Mega Drive / Genesis (`platformId === 37`).
    (/\+\s*.+\(lock-on(?:\s+combination)?\)/i.test(combined) &&
      (platformId === undefined || platformId === 37))
  ) {
    return true;
  }

  // Explicit optical Video CD / CD-i Video parenthetical tags
  // Safe regex boundary: rejects closed DAT parenthetical `(Video)` / `(CD-i Video)` non-game discs.
  if (/\((?:cd-i\s+|digital\s+)?video\)/i.test(combined)) {
    return true;
  }

  // Conservative multi-word non-parenthetical demos and magazine coverdiscs
  // Safe regex boundary: matches non-game magazine coverdiscs, kiosk demos, and preview/trial promo discs.
  const nonParenNoiseRegex =
    /\b(?:interactive\s+multi-?game\s+demo\s+disc|interactive\s+cd\s+sampler|playstation\s+underground|jampack|kiosk\s+demo|demo\s+disc|trial\s+disc|preview\s+disc|preview\s+trailer|official\s+(?:u\.?s\.?\s+)?playstation\s+magazine|playstation\s+official\s+magazine|official\s+xbox\s+magazine|famitsu\s+wave|dengeki\s+playstation|dreamcast\s+magazine)\b/i;
  // Optical cheat/boot utility discs belong strictly to optical platforms (so Atari 2600 "Codebreaker" is preserved).
  // Safe regex boundary: matches closed optical cheat/boot utility disc names only on optical Redump disc platforms.
  const opticalCheatBootRegex =
    /\b(?:action\s+replay|gameshark|codebreaker|swap\s+magic|xploder|memory\s+card\s+manager)\b/i;
  const isOpticalTarget =
    (platformId === undefined || REDUMP_OPTICAL_PLATFORM_IDS.has(platformId)) &&
    !isCartridgeExtension;
  if (
    nonParenNoiseRegex.test(relLower) ||
    nonParenNoiseRegex.test(romLower) ||
    (isOpticalTarget &&
      (opticalCheatBootRegex.test(relLower) ||
        opticalCheatBootRegex.test(romLower))) ||
    // Safe regex boundary: rejects bonus video promo discs prefixed with `Exclusive Movie:` / `Exclusive Movie -`.
    /^(?:exclusive\s+movie)\s*[-:]/i.test(relLower.trim()) ||
    // Safe regex boundary: rejects non-game promotional pack-in `Gift Fossil`.
    /\bgift\s+fossil\b/i.test(relLower) ||
    // Safe regex boundary: rejects DAT bonus content trailers suffixed `- Bonus Content`.
    /\s+-\s+bonus\s+content$/i.test(relLower.trim())
  ) {
    return true;
  }

  // Safe regex boundary: non-nested `([^)]+)` scanner inspecting DAT parenthetical classification tags.
  const parentheticals = combined.match(/\(([^)]+)\)/g);
  if (parentheticals) {
    for (const rawParen of parentheticals) {
      const inner = rawParen.slice(1, -1).trim();
      // Ignore unreleased prototypes, development betas, kiosk demos, samples, and non-game utility/test programs
      if (
        // Safe regex boundary: finite No-Intro/Redump non-retail prototype/demo/promo/debug/broadcast parenthetical tags.
        /\b(?:beta|proto|prototype|demo|kiosk|sample|taikenban|trial version|promo|test program|enhancement chip|interactive sampler cd|demonstration movie|sdk|debug(?:\s+version)?|developer\s+card|menu\s+cart|save\s+data|nintendo\s+game\s+seminar(?:\s+\d+)?|nintendo\s+channel)\b/i.test(
          inner,
        ) ||
        ((isNonOpticalPlatform || isCartridgeExtension) &&
          // Safe regex boundary: rejects non-optical cartridge `(Add-on)` hardware adapter dumps.
          /^add-on$/i.test(inner)) ||
        // Safe regex boundary: rejects DAT `(Program)` / `(Application)` non-game utility dumps.
        /^(?:program|application)$/i.test(inner)
      ) {
        return true;
      }
      // Safe regex boundary: DAT format filter rejects non-game coverdiscs, cheats, and
      // cartridge emulator-extract tags (`Collection`/`Anthology` only on non-Redump platforms;
      // optical Redump budget collections use structural platform identity).
      if (
        /\b(?:virtual console|switch online|classic mini|genesis mini|mega drive mini|lodgenet|sega channel|e-reader|evercade|psn|xbla|eshop|wiiware|minis|dlc|update|manual|digital|all-stars|flashback|smash\s+pack|classics?\s+mini(?:\s+mix)?|retro\s+(?:rewind\s+)?collection|arcade\s+archives|museum\s+archives|capcom\s+town|ds\s+broadcast|wii\s+broadcast)\b/i.test(
          inner,
        ) ||
        ((platformId === undefined ||
          (!REDUMP_OPTICAL_PLATFORM_IDS.has(platformId) &&
            (!MODERN_FLASH_CARD_PLATFORM_IDS.has(platformId) ||
              isCartridgeExtension))) &&
          // Safe regex boundary: filters `(Collection)`/`(Anthology)` emulator extract tags on retro cartridge DATs (or retro cart extensions), preserving native Switch/Vita retail collections.
          /\b(?:collection|anthology)\b/i.test(inner)) ||
        isRetailHostEmulatorExtractTag(inner, platformId)
      ) {
        return true;
      }
      if (platformId !== undefined) {
        const crossPlatformTokens = inner
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);
        // Safe regex boundary: bounded parenthetical cross-platform host console extract tokens (`(Switch)`, `(PS4)`, etc.).
        const CROSS_PLATFORM_EXTRACT_NAMES: Array<{
          pattern: RegExp;
          nativeIds: number[];
        }> = [
          {
            pattern: /^(?:(?:nintendo\s+)?switch(?:\s*2)?|nsw2?)$/,
            nativeIds: [26, 27],
          },
          { pattern: /^wii\s*u$/, nativeIds: [24] },
          { pattern: /^ps\s*vita$/, nativeIds: [33] },
          { pattern: /^(?:playstation\s*4|ps4)$/, nativeIds: [34] },
          { pattern: /^(?:playstation\s*5|ps5)$/, nativeIds: [35] },
        ];
        if (
          crossPlatformTokens.some((tok) =>
            CROSS_PLATFORM_EXTRACT_NAMES.some(
              (rule) =>
                rule.pattern.test(tok) && !rule.nativeIds.includes(platformId),
            ),
          )
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Maps a platform name from a DAT file header to a database platform definition.
 * Uses explicit string fallbacks followed by exact and substring matching.
 *
 * @param datPlatformName Platform name declared in the DAT file header.
 * @param targetPlatform The database platform record we are trying to match.
 * @returns True if the DAT platform maps to the target platform, false otherwise.
 */
export function isPlatformMatch(
  datPlatformName: string,
  targetPlatform: PlatformRecord,
): boolean {
  // Safe regex boundary: matches DAT platform header normalization tokens across upstream Redump/No-Intro names.
  if (/\bcommodore\b/i.test(datPlatformName) && targetPlatform.id === 17) {
    return false;
  }

  // Safe regex boundary: normalizes DAT header HTML entities, manufacturers, and dump format suffixes before exact comparison.
  const normalize = (s: string) =>
    s
      .replace(/&amp;/gi, ' and ')
      .replace(/&/g, ' and ')
      .replace(/\(parent-clone\)/gi, '')
      .replace(/parent-clone/gi, '')
      .toLowerCase()
      .replace(
        /\b(unofficial|nintendo|sony|sega|microsoft|philips|atari|tiger|snk|nec|panasonic|mattel|coleco|bandai|casio|fujitsu|interton|pce|tg16|interactive multimedia system|interactive multiplayer|interactive multimedia|video computer system|mark iii|bigendian|byteswapped|headered|headerless|decrypted|encrypted|bin|lyx|a78|j64|jag|abs|cof|rom|psvgamesd|blackfinpsv|nonpdrm|parentclone|parent clone)\b/gi,
        '',
      )
      .replace(/[^a-z0-9]/g, '');

  const datClean = normalize(datPlatformName);
  const targetClean = normalize(
    targetPlatform.display_name || targetPlatform.name,
  );

  // Exact match on normalized names
  if (datClean && targetClean && datClean === targetClean) {
    return true;
  }

  // Mega Drive / Genesis combined DAT header match
  if (
    datClean === 'megadrivegenesis' &&
    (targetClean === 'genesis' || targetClean === 'megadrive')
  ) {
    return true;
  }

  // Explicit mappings from DAT headers/names to database platform IDs
  const explicitPlatformMap: Record<string, number> = {
    // Disc systems (Redump)
    '3do': 1,
    '3dointeractivemultiplayer': 1,
    jaguarcd: 6,
    neogeocd: 10,
    gamecube: 20,
    nintendogamecube: 20,
    wii: 22,
    wiiu: 24,
    cdi: 28,
    philipscdi: 28,
    playstation: 29,
    playstation2: 30,
    playstationportable: 31,
    psp: 31,
    playstation3: 32,
    playstationvita: 33,
    psvita: 33,
    playstation4: 34,
    playstation5: 35,
    segacd: 39,
    megacd: 39,
    megacdandcd: 39,
    megacdcd: 39,
    megacdandsegacd: 39,
    megacdsegacd: 39,
    saturn: 42,
    segasaturn: 42,
    dreamcast: 43,
    pcenginecd: 46,
    turbografxcd: 46,
    pcenginecdandturbografxcd: 46,
    pcenginecdturbografxcd: 46,
    xbox: 47,
    xbox360: 48,
    xboxone: 49,
    xboxseriesx: 50,
    xboxseries: 50,

    // Cartridge & Diskette systems (No-Intro)
    atari2600: 2,
    '2600': 2,
    atari5200: 3,
    '5200': 3,
    atari7800: 4,
    '7800': 4,
    lynx: 5,
    atarilynx: 5,
    jaguar: 6,
    atarijaguar: 6,
    colecovision: 7,
    intellivision: 8,
    neogeoaes: 9,
    neogeopocketcolor: 11,
    neogeopocket: 11,
    'entertainment system': 13,
    entertainmentsystem: 13,
    nintendoentertainmentsystem: 13,
    nes: 13,
    gameboy: 14,
    superentertainmentsystem: 15,
    supernintendoentertainmentsystem: 15,
    snes: 15,
    sufamiturbo: 15,
    virtualboy: 16,
    '64': 17,
    nintendo64: 17,
    n64: 17,
    gameboycolor: 18,
    gbc: 18,
    gameboyadvance: 19,
    gba: 19,
    ds: 21,
    nintendods: 21,
    dsi: 21,
    nintendodsi: 21,
    '3ds': 23,
    nintendo3ds: 23,
    new3ds: 25,
    newnintendo3ds: 25,
    switch: 26,
    nintendoswitch: 26,
    mastersystem: 36,
    genesis: 37,
    megadrive: 37,
    megadrivegenesis: 37,
    gamegear: 38,
    pico: 40,
    '32x': 41,
    gamecom: 44,
    turbografx16: 45,
    pcengine: 45,
    pcengineturbografx16: 45,
    supergrafx: 45,
    pcenginesupergrafx: 45,
    famicom: 13,
    familycomputer: 13,
    famicomdisksystem: 54,
    familycomputerdisksystem: 54,
    familycomputerdisksystemfds: 54,
    fds: 54,
    nintendo64dd: 55,
    '64dd': 55,
    wonderswan: 56,
    wonderswancolor: 57,
    pokemonmini: 58,
    pokmonmini: 58,
    evercade: 59,
    blazeentertainmentevercade: 59,
    amigacd32: 60,
    commodoreamigacd32: 60,
    magnavoxodyssey2: 61,
    odyssey2: 61,
    videopac: 61,
    magnavoxodysseyvideopac: 61,
    vectrex: 62,
    gcevectrex: 62,
    sg1000: 63,
    sg1000sc3000: 63,
    pcfx: 64,
    pcfxandpcfxga: 64,
    pcfxpcfxga: 64,
    fairchildchannelf: 65,
    channelf: 65,
    ballyastrocade: 66,
    astrocade: 66,
    emersonarcadia2001: 67,
    arcadia2001: 67,
    watarasupervision: 68,
    supervision: 68,
    commodorecdtv: 69,
    commodoreamigacdtv: 69,
    amigacdtv: 69,
    cdtv: 69,
    playdia: 70,
    playdiaquickinteractivesystem: 70,
    supercassettevision: 71,
    epochsupercassettevision: 71,
    applepippin: 72,
    applebandaipippin: 72,
    pippin: 72,
    welbackmegaduck: 73,
    megaduck: 73,
    megaduckcougarboy: 73,
    gizmondo: 74,
    vmlabsnuon: 75,
    nuon: 75,
    casioloopy: 76,
    loopy: 76,
  };

  const matchedId = explicitPlatformMap[datClean];
  if (matchedId && matchedId === targetPlatform.id) {
    return true;
  }

  return false;
}

/**
 * DEFAULT USER HOME REGION
 * Defaults to 'USA'.
 */
export const DEFAULT_USER_HOME_REGION = 'USA';

/**
 * Regional hierarchy lookup map.
 * Defines which broader geographical regions encompass each country or sub-region.
 * Note: 'World' contains all regions by definition and is evaluated directly.
 */
export const REGION_ANCESTORS: Record<string, string[]> = {
  // North America
  usa: ['north america', 'americas'],
  canada: ['north america', 'americas'],
  mexico: ['north america', 'americas', 'latin america'],

  // Europe & European countries
  uk: ['europe', 'pal'],
  'united kingdom': ['europe', 'pal'],
  ireland: ['europe', 'pal'],
  france: ['europe', 'pal'],
  germany: ['europe', 'pal'],
  italy: ['europe', 'pal'],
  spain: ['europe', 'pal'],
  portugal: ['europe', 'pal'],
  netherlands: ['europe', 'pal'],
  austria: ['europe', 'pal'],
  switzerland: ['europe', 'pal'],
  sweden: ['europe', 'scandinavia', 'pal'],
  norway: ['europe', 'scandinavia', 'pal'],
  denmark: ['europe', 'scandinavia', 'pal'],
  finland: ['europe', 'scandinavia', 'pal'],
  scandinavia: ['europe', 'pal'],
  poland: ['europe', 'pal'],
  russia: ['europe'],
  greece: ['europe', 'pal'],
  turkey: ['europe'],

  // Asia
  japan: ['asia'],
  korea: ['asia'],
  china: ['asia'],
  taiwan: ['asia'],
  'hong kong': ['asia'],

  // Oceania
  australia: ['oceania', 'pal'],
  'new zealand': ['oceania', 'pal'],

  // Americas
  brazil: ['americas', 'latin america'],
  'latin america': ['americas'],
};

/**
 * Checks whether an item's region tag matches the user's home region, taking
 * regional hierarchies and superset containers into account.
 *
 * Rules:
 * - Empty / null item region is considered not matching.
 * - If an item is labeled 'World', it satisfies all home regions.
 * - If an item region exactly matches the home region (case-insensitive), it matches.
 * - If an item region is a recognized ancestor of the home region (e.g. item is 'Europe'
 *   and home region is 'UK', or item is 'North America' and home region is 'USA'), it matches.
 * - Handles comma-separated multi-region strings (e.g. 'USA, Europe', 'Japan, Asia', 'Japan, USA').
 *
 * @param itemRegion The comma-delimited or single region from the game/toy (e.g. 'USA', 'World', 'Europe').
 * @param homeRegion The user's home region (defaults to DEFAULT_USER_HOME_REGION = 'USA').
 */
export function isRegionMatchingHome(
  itemRegion: string | null | undefined,
  homeRegion: string = DEFAULT_USER_HOME_REGION,
): boolean {
  if (!itemRegion) return false;
  const cleanHome = homeRegion.trim().toLowerCase();
  if (!cleanHome) return false;

  const itemTokens = itemRegion
    .split(',')
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);

  if (itemTokens.length === 0) return false;

  // 'World' contains everything
  if (itemTokens.includes('world')) {
    return true;
  }

  // Direct match
  if (itemTokens.includes(cleanHome)) {
    return true;
  }

  // Check if any item token is an ancestor region containing the home region
  const homeAncestors = REGION_ANCESTORS[cleanHome] || [];
  for (const ancestor of homeAncestors) {
    if (itemTokens.includes(ancestor)) {
      return true;
    }
  }

  // Also check reverse if the user's home region is a broader region (e.g. user set home to 'Europe')
  // and the item is tagged with a sub-region (e.g. 'UK')
  for (const token of itemTokens) {
    const tokenAncestors = REGION_ANCESTORS[token] || [];
    if (tokenAncestors.includes(cleanHome)) {
      return true;
    }
  }

  return false;
}

/**
 * Identifies pack-in companion demo discs cataloged separately in DATs that belong
 * inside a retail host release rather than standing alone as an auto-sought game.
 */
export function isPackInCompanionDemoRom(
  platformId: number | null | undefined,
  romName: string | null | undefined,
): boolean {
  if (!romName || platformId === null || platformId === undefined) {
    return false;
  }
  return findRetailPackInDisc(romName)?.hostPlatformId === platformId;
}
