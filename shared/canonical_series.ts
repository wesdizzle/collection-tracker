/**
 * CANONICAL SERIES COMPUTATION LOGIC & HELPERS
 *
 * Provides deterministic rules and heuristics for mapping video game titles
 * and IGDB metadata (collections, franchises) to unified canonical series names.
 */

import { extractSeriesTitleStem } from './title_matching.js';

export interface GameMetadata {
  title: string;
  collections?: string;
  franchises?: string;
  collectionsList?: readonly string[] | null;
  franchisesList?: readonly string[] | null;
  metadata_json?: string | null;
}

export interface IgdbGroupSeriesRow extends GameMetadata {
  stable_id: number;
  igdb_id?: number | null;
  version_parent_igdb_id?: number | null;
}

const MAXIS_SIM_TITLES = new Set([
  'simant',
  'simcity',
  'simcopter',
  'simearth',
  'simfarm',
  'simlife',
  'simisle',
  'simpark',
  'simsafari',
  'simtheme',
  'simtower',
  'simtown',
  'simtunes',
  'simanimals',
  'simsville',
  'simhealth',
  'simcoaster',
  'simgolf',
]);

/**
 * Explicit title/tag redirects for localized names, spin-offs, and multi-game bundles.
 * Null values represent non-franchise or marketing collections that should be ignored.
 */
export const EXPLICIT_SPINOFF_REDIRECTS: Record<string, string | null> = {
  // Historical cross-IP renames and localized titles
  "Gargoyle's Quest": "Ghosts 'n Goblins",
  "Gargoyle's Quest II": "Ghosts 'n Goblins",
  "Demon's Crest": "Ghosts 'n Goblins",
  'Final Fantasy Legend': 'SaGa',
  'The Final Fantasy Legend': 'SaGa',
  'Final Fantasy Legend II': 'SaGa',
  'Final Fantasy Legend III': 'SaGa',
  'Romancing SaGa': 'SaGa',
  'Final Fantasy Adventure': 'Mana',
  'Harvest Moon (old)': 'Story of Seasons',
  'Harvest Moon GBC': 'Story of Seasons',
  'Harvest Moon (new)': 'Harvest Moon',
  "Snake's Revenge": 'Metal Gear',
  'Tetris Plus': 'Tetris',
  'The Typing of the Dead': 'The House of the Dead',
  'Typing of the Dead': 'The House of the Dead',
  'Kid Dracula': 'Castlevania',
  'Itadaki Street': 'Fortune Street',

  // Anton franchise (Summitsphere)
  Antonball: 'Anton',
  'Antonball Deluxe': 'Anton',
  Antonblast: 'Anton',

  // Red Dead Redemption umbrella
  'Red Dead': 'Red Dead Redemption',
  'Red Dead Revolver': 'Red Dead Redemption',

  // Tomb Raider umbrella for Lara Croft
  'The Lara Croft Collection': 'Tomb Raider',
  'Lara Croft': 'Tomb Raider',

  // Donkey Kong spin-offs
  'Diddy Kong Racing DS': 'Donkey Kong',
  'Diddy Kong Racing': 'Donkey Kong',
  'DK: Jungle Climber': 'Donkey Kong',
  'DK: King of Swing': 'Donkey Kong',

  // Pokémon standalone spin-offs without "Pokémon" in title
  'Detective Pikachu': 'Pokémon',
  'Detective Pikachu Returns': 'Pokémon',
  PokéPark: 'Pokémon',

  // EarthBound Japanese Mother tags
  'EarthBound Beginnings': 'EarthBound',
  Mother: 'EarthBound',
  'Mother 1+2': 'EarthBound',

  // Multi-game compilations / special bundles
  'Child of Light: Ultimate Edition + Valiant Hearts: The Great War':
    'Child of Light + Valiant Hearts',
  'Heavy Rain & Beyond: Two Souls Collection':
    'Heavy Rain & Beyond: Two Souls Collection',
  'Heavy Rain & Beyond: Two Souls - Collection':
    'Heavy Rain & Beyond: Two Souls Collection',
  'Beyond: Two Souls': 'Beyond: Two Souls',
  'Anno: Mutationem': 'Anno: Mutationem',
  'Murdered: Soul Suspect': 'Murdered: Soul Suspect',
  Xenogears: 'Xenogears',
  'Anniversary Collection Arcade Classics': 'Konami Arcade Classics',
  'Arcade Classics': 'Konami Arcade Classics',
  'Triple Pack: Trials HD, Limbo, Splosion Man': 'Xbox Live Arcade',
  'Dead Cells: Return to Castlevania Edition': 'Dead Cells',

  // Super Scope
  'Super Scope': 'Super Scope 6',

  // Raving Rabbids franchise redirects
  Rabbids: 'Raving Rabbids',
  'Rabbids Invasion': 'Raving Rabbids',

  // Spyro the Dragon
  'Spyro: Season': 'Spyro the Dragon',

  // Spinoff naming prefixes and missing-metadata overrides
  'Super Bomberman': 'Bomberman',
  'Super Bomberman R': 'Bomberman',
  'Ms. Pac-Man': 'Pac-Man',
  'Captain Toad': 'Captain Toad',
  'Captain Toad: Treasure Tracker': 'Captain Toad',
  'Pokémon Colosseum Bonus Disc': 'Pokémon',
  'Bubsy 3D': 'Bubsy',
  'Bubsy 3D: Furbitten Planet': 'Bubsy',
  'RollerCoaster Tycoon Joyride': 'RollerCoaster Tycoon',
  'Far Cry Instincts': 'Far Cry',
  'Minecraft Dungeons': 'Minecraft',
  'Minecraft: Story Mode': 'Minecraft',
  'Classic NES Series: Excitebike': 'Excitebike',

  // Marketing, non-franchise, or hardware series that must be ignored (null)
  'PopCap Hits!': null,
  Skittles: null,
  'Nintendo Selects': null,
  'Classic Series': null,
  'NES Series': null,
  'Classic NES Series': null,
  'Famicom Mini': null,
  'NES Classics': null,
  'Mike Tyson': null,
  'Light Gun Series': null,
  'Robot Series': null,
  Amiibo: null,
  'Sega Ages': null,
  'Nintendo Sports': null,
  'Action Series': null,
  'Programmable Series': null,
  'Sports Series': null,
  'Touch! Generations': null,
  MLBPA: null,
  NHLPA: null,
  'NFL Players Association': null,
  'SEGA SPORTS': null,
  'Sega Sports': null,
  Pinball: null,
  Simple: null,
  'Simple 1500': null,
  'Simple 2000': null,
  'Simple DS Series': null,
  'Simple Wii Series': null,
  SuperLite: null,
  'SuperLite 1500': null,
  'Value 1500': null,
  Wii: null,
  'Kawasaki Motors': null,
};

/**
 * Authoritative casing and formatting lookup table.
 */
export const CANONICAL_NAME_MAP: Record<string, string> = {
  sonicthehedgehog: 'Sonic the Hedgehog',
  watchdogs: 'Watch Dogs',
  earthbound: 'EarthBound',
  mother: 'EarthBound',
  earthboundbeginnings: 'EarthBound',
  eccothedolphin: 'Ecco the Dolphin',
  dccomics: 'DC',
  dc: 'DC',
  marvel: 'Marvel',
  lego: 'LEGO',
  pokmon: 'Pokémon',
  pokemon: 'Pokémon',
  banjokazooie: 'Banjo-Kazooie',
  vivapinata: 'Viva Piñata',
  xenoblade: 'Xenoblade Chronicles',
  xenobladechronicles: 'Xenoblade Chronicles',
  nights: 'Nights into Dreams',
  nightsintodreams: 'Nights into Dreams',
  hyperlight: 'Hyper Light Drifter',
  hyperlightdrifter: 'Hyper Light Drifter',
  dirt: 'DiRT',
  jleague: 'J.League',
  jeopardy: 'Jeopardy!',
  ghostsngoblins: "Ghosts 'n Goblins",
  monsterrancher: 'Monster Rancher',
  rapala: 'Rapala',
  thebigs: 'The BIGS',
  farmingsimulator: 'Farming Simulator',
  spongebobsquarepants: 'SpongeBob SquarePants',
  rbibaseball: 'R.B.I. Baseball',
  klax: 'Klax',
  qbert: 'Q*bert',
  thehouseofthedead: 'The House of the Dead',
  waynesworld: "Wayne's World",
  cabela: "Cabela's",
  cabelas: "Cabela's",
  hawx: 'H.A.W.X.',
  shinchan: 'Shin chan',
  formula1: 'F1',
  formulaone: 'F1',
  f1: 'F1',
  ben10: 'Ben 10',
  vigilante8: 'Vigilante 8',
};

function getSpinoffRedirect(key: string): string | null | undefined {
  return Object.prototype.hasOwnProperty.call(EXPLICIT_SPINOFF_REDIRECTS, key)
    ? EXPLICIT_SPINOFF_REDIRECTS[key]
    : undefined;
}

function getCanonicalName(normKey: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(CANONICAL_NAME_MAP, normKey)
    ? CANONICAL_NAME_MAP[normKey]
    : undefined;
}

/**
 * Titles with numbers integral to the IP that must not have trailing digits stripped.
 */
export const PROTECTED_NUMBERED_TITLES: string[] = [
  'Mighty No. 9',
  'Area 51',
  'Cyberpunk 2077',
  '1942',
  '1943',
  '1944',
  '1080 Snowboarding',
  '1080 Avalanche',
  'Q.U.B.E.',
  'Q.U.B.E. 2',
  'BFG 9000',
  'Space Channel 5',
  'The Wonderful 101',
  'Super Scope 6',
  'Castlevania: Dracula X',
  'Formula 1',
  'Ben 10',
  'Vigilante 8',
  'Big Hero 6',
  'Golgo 13',
  'Road 96',
  '1 vs. 100',
  '1 vs 100',
  '4 in 1',
  'Zoey 101',
  'Strikers 1945',
  'Stellar 7',
  'Eyeshield 21',
  'Alarm for Cobra 11',
  'Spartan X',
  'GoldenEye 007',
  'Gunvolt Chronicles: Luminous Avenger iX',
];

// Safe regex boundary: preserves internal commas inside numeric thousands,
// corporate suffixes, and explicit multi-word titles when splitting comma-delimited tags.
const PROTECTED_TAG_COMMAS: Array<[RegExp, string]> = [
  [/(\d),(?=\d{3}\b)/g, '$1\u0000'],
  [/,\s*(?=(?:Inc\.|Ltd\.|LLC|Jr\.|Sr\.)(?:\s*(?:,|$)))/gi, '\u0000 '],
  [/\bEd,\s*Edd n Eddy\b/gi, 'Ed\u0000 Edd n Eddy'],
  [/\bPapers,\s*Please\b/gi, 'Papers\u0000 Please'],
  [/\bYes,\s*Your Grace\b/gi, 'Yes\u0000 Your Grace'],
  [/\bHey You,\s*Pikachu!/gi, 'Hey You\u0000 Pikachu!'],
  [/\bPlease,\s*Don't Touch Anything\b/gi, "Please\u0000 Don't Touch Anything"],
  [/\bMou,\s*Shimasen Kara\./gi, 'Mou\u0000 Shimasen Kara.'],
];

/**
 * Splits a comma-delimited IGDB collections/franchises string while preserving
 * internal commas inside numbers (`40,000`), corporate names (`Monsters, Inc.`),
 * and known multi-word titles (`Ed, Edd n Eddy`).
 */
export function splitIgdbTagList(raw?: string): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean);
      }
    } catch {
      // Fall through to legacy string splitting
    }
  }
  let safe = raw;
  for (const [re, repl] of PROTECTED_TAG_COMMAS) {
    safe = safe.replace(re, repl);
  }
  return safe
    .split(',')
    .map((s) => s.replaceAll('\u0000', ',').trim())
    .filter(Boolean);
}

function resolveStructuredOrCommaTags(
  raw: string | undefined,
  explicitList: readonly string[] | null | undefined,
  metaJson: string | null | undefined,
  metaKey: 'collections_list' | 'franchises_list',
): string[] {
  if (Array.isArray(explicitList) && explicitList.length > 0) {
    return explicitList
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
  }
  if (metaJson && metaJson.includes(metaKey)) {
    try {
      const parsed = JSON.parse(metaJson) as Record<string, unknown>;
      const list = parsed?.[metaKey];
      if (Array.isArray(list) && list.length > 0) {
        return list
          .map((item) => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean);
      }
    } catch {
      // Fall back to string tag splitting
    }
  }
  return splitIgdbTagList(raw);
}

/**
 * Strips non-alphanumeric characters and converts string to lowercase.
 */
export function normalize(s: string): string {
  // Safe regex boundary: folds arbitrary title/tag strings into an alphanumeric slug for comparison.
  return (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Safe regex boundary: strips explicit creator/publisher banners ("Tom Clancy's", "Sid Meier's",
// "Disney's", "Disney-Pixar") while keeping non-possessive brand umbrellas (`Disney Infinity`,
// `Disney Princess`, `Disney Fairies`) intact on tags.
const CREATOR_BANNER_PREFIX_PATTERNS: readonly RegExp[] = [
  /^Sid Meier's\s+/i,
  /^Tom Clancy's\s+/i,
  /^American McGee's\s+/i,
  /^Will Wright's\s+/i,
  /^Clive Barker's\s+/i,
  /^Peter Molyneux's\s+/i,
  /^Mike Tyson's\s+/i,
  /^Classic NES Series:\s+/i,
  /^Walt Disney Pictures Presents\s+/i,
  /^Walt Disney Pictures\s+/i,
  /^Walt Disney's\s+/i,
  /^Disney(?:'s|s)\s+/i,
  /^Disney(?:'s|s)?[\s/-]+Pixar(?:'s)?\s+/i,
  /^Disney Presents\s+/i,
  /^DreamWorks(?:'s?|s'|s)\s+/i,
  /^Nickelodeon(?:'s|s)\s+/i,
  /^DreamWorks & Aardman\s+/i,
];

function stripCreatorBannerOnly(s: string): string {
  // Safe regex boundary: normalizes curly apostrophes prior to finite banner pattern removal.
  let out = s.replace(/[\u2018\u2019]/g, "'");
  for (const rx of CREATOR_BANNER_PREFIX_PATTERNS) {
    out = out.replace(rx, '');
  }
  return out;
}

const GENERIC_STUDIO_SINGLE_NOUN_STEMS = new Set([
  'infinity',
  'princess',
  'princesse',
  'prinzessinnen',
  'princesas',
  'principesse',
  'fairies',
  'universe',
  'sports',
  'channel',
  'move',
  'golf',
  'dance',
  'fit',
  'guts',
  'learning',
  'think',
  'party',
]);

/**
 * Strips known creator, studio, network umbrella, and classic reissue prefixes
 * from game titles or tags so IP comparison resolves to the underlying franchise,
 * while preserving studio-named brand umbrellas (`Disney Infinity`, `Disney Princess`,
 * `Disney Universe`, `Nickelodeon Dance`, `Nickelodeon Fit`, `Nickelodeon Guts`).
 */
export function stripCreatorPrefix(s: string): string {
  const bannerCleaned = stripCreatorBannerOnly(s);
  // Safe regex boundary: strips non-possessive leading studio banner (`Disney`, `DreamWorks`, `Nickelodeon`).
  const match = bannerCleaned.match(
    /^(Disney|DreamWorks|Nickelodeon)\s+(.+)$/i,
  );
  if (!match) return bannerCleaned;
  const candidateRest = match[2].trim();
  // Safe regex boundary: splits studio brand subtitle on colon or spaced hyphen before checking stem words.
  const baseBeforeSub = stripTrailingNumbers(
    candidateRest.split(/:|\s+-\s+/)[0].trim(),
  );
  // Safe regex boundary: counts ASCII/Latin tokens remaining after studio prefix removal.
  const words = baseBeforeSub.split(/\s+/).filter(Boolean);
  const firstWordLower = (words[0] || '').toLowerCase();
  if (
    GENERIC_STUDIO_SINGLE_NOUN_STEMS.has(firstWordLower) &&
    (firstWordLower === 'infinity' ||
      words.length === 1 ||
      // Safe regex boundary: checks optional trailing decimal version token (`2.0`, `3.0`) following a single generic studio brand noun.
      (words.length === 2 && /^\d+(?:\.\d+)*$/.test(words[1])))
  ) {
    return bannerCleaned;
  }
  return candidateRest;
}

function extractPreservedStudioBrandSeries(
  cleanTitle: string,
  titleLower: string,
  seriesRaw: readonly string[],
): string | null {
  // Safe regex boundary: matches non-possessive `<Studio> <GenericNoun>` franchise lines preserved by `stripCreatorPrefix`.
  const m = cleanTitle.match(/^(Disney|DreamWorks|Nickelodeon)\s+(\S+)/i);
  if (!m) return null;
  // Safe regex boundary: strips trailing divider punctuation from studio brand noun.
  const noun = m[2].replace(/[:\-–—.,!?]+$/, '').trim();
  if (!GENERIC_STUDIO_SINGLE_NOUN_STEMS.has(noun.toLowerCase())) {
    return null;
  }
  const brandPrefix = `${m[1]} ${noun}`;
  if (noun.toLowerCase() === 'infinity') {
    return brandPrefix;
  }
  const normBrand = normalize(brandPrefix);
  if (
    seriesRaw.some((s) => normalize(s) === normBrand) ||
    (!titleLower.includes('star wars') &&
      !titleLower.includes('lego') &&
      !titleLower.includes('marvel') &&
      !titleLower.includes('dc'))
  ) {
    return brandPrefix;
  }
  return null;
}

// Safe regex boundary: matches grammatical trailing sequence markers (Vol./Part/Episode + number
// or Roman numerals I..XVI) and Arabic sequel digits rather than classifying compilation entities.

function shouldPreserveTrailingNumber(before: string): boolean {
  const trimmed = before.trimEnd();
  if (!trimmed) return true;
  // Safe regex boundary: detects trailing algebraic/punctuation connectors before a terminal number.
  if (/[+&,\-/]$/.test(trimmed)) return true;
  // Safe regex boundary: finite English grammatical prepositions/connectors indicating non-sequel trailing numerals (`Street Fighter III: 3rd` / `Area 51`).
  return /(?:^|\s)(?:no\.?|area|cyberpunk|vs\.?|in|of|to|and|for|grades?|books?|vol\.?)$/i.test(
    trimmed,
  );
}

/**
 * Strips trailing volume/part/episode markers and sequel digits or uppercase Roman numerals up to XVI (16)
 * while preserving protected titles whose numbers are integral to the franchise name or preceded by connectors.
 */
export function stripTrailingNumbers(s: string): string {
  const sClean = s.trim();

  for (const prot of PROTECTED_NUMBERED_TITLES) {
    const protLower = prot.toLowerCase();
    const cleanLower = sClean.toLowerCase();
    if (
      cleanLower === protLower ||
      cleanLower.startsWith(protLower + ':') ||
      cleanLower.startsWith(protLower + ' -')
    ) {
      return prot;
    }
  }

  // Strip trailing Vol. / Volume / Part / Episode suffixes first
  // Safe regex boundary: structured trailing `Vol./Volume/Part/Episode <I..XVI|digits>` suffix stripping.
  let result = sClean.replace(
    /\s*(?:-|:)?\s*\b(?:Vol\.?|Volume|Part|Episode)\s+(?:XVI|XV|XIV|XIII|XII|XI|X|IX|VIII|VII|VI|V|IV|III|II|I|\d+)$/i,
    '',
  );

  // Strip uppercase Roman numerals up to XVI (16) unless preceded by a connector
  // Safe regex boundary: closed finite Roman numeral sequence tokens `I..XVI` at end of series name.
  const romanMatch =
    /^([\s\S]*?)\s+(XVI|XV|XIV|XIII|XII|XI|X|IX|VIII|VII|VI|V|IV|III|II|I)$/.exec(
      result,
    );
  if (romanMatch && !shouldPreserveTrailingNumber(romanMatch[1])) {
    result = romanMatch[1];
  }

  // Strip Arabic numbers unless preceded by protected prefixes or connectors
  // Safe regex boundary: matches trailing Arabic sequel digits for canonical series grouping.
  const arabicMatch = /^([\s\S]*?)\s+\d+$/.exec(result);
  if (arabicMatch && !shouldPreserveTrailingNumber(arabicMatch[1])) {
    result = arabicMatch[1];
  }

  return result.trim();
}

function finalizeSeriesName(series: string): string {
  // Safe regex boundary: normalizes curly apostrophes to ASCII `'` on finalized series names.
  return series.replace(/[\u2018\u2019]/g, "'");
}

const BRAND_NETWORK_UMBRELLA_NORMS = new Set([
  'disney',
  'pixar',
  'disneypixar',
  'nickelodeon',
  'cartoonnetwork',
  'dreamworks',
  'warnerbros',
  'sanrio',
  'espn',
  'tomclancy',
  'tomclancys',
  'sidmeier',
  'sidmeiers',
  'clivebarker',
  'clivebarkers',
  'americanmcgee',
  'americanmcgees',
  'willwright',
  'willwrights',
  'petermolyneux',
  'petermolyneuxs',
  'marvel',
  'dc',
  'dccomics',
  'dcuniverse',
  'marvelcinematicuniverse',
]);

const SPORTS_LEAGUE_UMBRELLA_NORMS = new Set([
  'nba',
  'nfl',
  'mlb',
  'nhl',
  'ncaa',
  'wwe',
  'wwf',
  'wcw',
  'ecw',
  'ufc',
  'fifa',
  'nascar',
  'formula1',
  'f1',
  'pga',
  'wta',
  'afl',
]);

const STANDALONE_PROTECTED_TITLES = new Set([
  'Anno: Mutationem',
  'Murdered: Soul Suspect',
  'Xenogears',
]);

export type CanonicalSeriesSource = 'curated' | 'metadata' | 'title_fallback';

/**
 * Like `computeGameCanonicalSeries`, but also reports where the series came from:
 * - `curated`: explicit redirects / hand-written franchise rules
 * - `metadata`: chosen from IGDB collections/franchises
 * - `title_fallback`: derived from the bare title (e.g. "Tennis", "Golf"); NOT a reliable series
 *   identity and must not drive automatic series tracking.
 */
export function computeGameCanonicalSeriesWithSource(game: GameMetadata): {
  series: string;
  source: CanonicalSeriesSource;
} {
  const out: { source: CanonicalSeriesSource } = { source: 'curated' };
  const series = finalizeSeriesName(
    computeGameCanonicalSeriesInternal(game, out),
  );
  return { series, source: out.source };
}

/**
 * Computes the canonical series name for a given game using hierarchical rules and scoring.
 *
 * @param game Metadata containing title and optional IGDB collections/franchises tags
 * @returns The resolved canonical series name
 */
export function computeGameCanonicalSeries(game: GameMetadata): string {
  return finalizeSeriesName(
    computeGameCanonicalSeriesInternal(game, { source: 'curated' }),
  );
}

function computeGameCanonicalSeriesInternal(
  game: GameMetadata,
  out: { source: CanonicalSeriesSource },
): string {
  const rawBannerCleanTitle = stripCreatorBannerOnly(game.title || '');
  const cleanTitle = stripCreatorPrefix(game.title || '');
  const titleLower = cleanTitle.toLowerCase();
  const rawCollections = resolveStructuredOrCommaTags(
    game.collections,
    game.collectionsList,
    game.metadata_json,
    'collections_list',
  );

  // Safe regex boundary: strips parenthetical metadata noise (`(Video Game)`, `(2018)`) from IGDB collection/franchise names.
  const cleanCollectionTag = (t: string) =>
    stripCreatorBannerOnly(t.replace(/\([^)]*\)/g, '').trim());
  // Safe regex boundary: strips parenthetical metadata noise and possessive creator banners from IGDB franchise names without corrupting brand lines (`Disney Princess`, `Disney Fairies`).
  const cleanTag = (t: string) =>
    stripCreatorBannerOnly(t.replace(/\([^)]*\)/g, '').trim());

  const seriesRaw = rawCollections
    .filter((s) => getSpinoffRedirect(s) !== null)
    .map((s: string) =>
      getSpinoffRedirect(s) !== undefined ? s : cleanCollectionTag(s),
    )
    .filter((s) => s && getSpinoffRedirect(s) !== null);
  const franchisesRaw = resolveStructuredOrCommaTags(
    game.franchises,
    game.franchisesList,
    game.metadata_json,
    'franchises_list',
  )
    .map((s: string) => cleanTag(s))
    .filter((s) => s && getSpinoffRedirect(s) !== null);

  // STEP 1A: RUNE FACTORY & HARVEST MOON / STORY OF SEASONS DISAMBIGUATION
  if (titleLower.startsWith('rune factory')) {
    return 'Rune Factory';
  }
  const isHarvestMoonOrStoryOfSeasonsTitle =
    titleLower.includes('harvest moon') ||
    titleLower.includes('story of seasons');
  if (isHarvestMoonOrStoryOfSeasonsTitle) {
    const hasHarvestMoonNew = rawCollections.some(
      (c) => c.toLowerCase() === 'harvest moon (new)',
    );
    const hasHarvestMoonOld = rawCollections.some((c) =>
      ['harvest moon (old)', 'harvest moon gbc'].includes(c.toLowerCase()),
    );
    const hasStoryOfSeasonsFranchise = franchisesRaw.some(
      (f) => normalize(f) === 'storyofseasons',
    );
    if (hasHarvestMoonNew && !hasStoryOfSeasonsFranchise) {
      return 'Harvest Moon';
    }
    if (hasHarvestMoonOld || hasStoryOfSeasonsFranchise) {
      return 'Story of Seasons';
    }
    if (
      titleLower.startsWith('harvest moon') &&
      titleLower !== 'harvest moon (old)'
    ) {
      return 'Harvest Moon';
    }
  }

  // STEP 1B: EXPLICIT TITLE REDIRECTS
  const titleRedir = getSpinoffRedirect(game.title);
  if (titleRedir !== undefined && titleRedir !== null) {
    if (STANDALONE_PROTECTED_TITLES.has(titleRedir) && seriesRaw.length === 0) {
      out.source = 'title_fallback';
    }
    return titleRedir;
  }
  const cleanRedir = getSpinoffRedirect(cleanTitle);
  if (cleanRedir !== undefined && cleanRedir !== null) {
    if (STANDALONE_PROTECTED_TITLES.has(cleanRedir) && seriesRaw.length === 0) {
      out.source = 'title_fallback';
    }
    return cleanRedir;
  }
  if (titleLower.includes('xenoblade')) {
    return 'Xenoblade Chronicles';
  }
  if (titleLower.startsWith('ghost of tsushima')) {
    return 'Ghost of Tsushima';
  }
  const preservedStudioBrand = extractPreservedStudioBrandSeries(
    cleanTitle,
    titleLower,
    seriesRaw,
  );
  if (preservedStudioBrand) {
    return preservedStudioBrand;
  }
  if (titleLower.startsWith('scribblenauts')) {
    return 'Scribblenauts';
  }
  if (titleLower.startsWith('skylanders')) {
    return 'Skylanders';
  }

  // STEP 2: MULTI-FRANCHISE COMPILATIONS & ARCADE PACKS
  if (
    titleLower.includes('namco museum') ||
    titleLower.includes('dreamcast collection') ||
    titleLower.includes("sonic's ultimate genesis collection") ||
    titleLower.includes('nes remix') ||
    titleLower.includes('nintendo land') ||
    titleLower.includes('sega 3d classics') ||
    titleLower.includes('llamasoft: the jeff minter story') ||
    seriesRaw.some((s) => normalize(s) === 'goldmasterseries') ||
    titleLower.includes('xbox live arcade')
  ) {
    if (titleLower.includes('namco museum')) return 'Namco Museum';
    if (titleLower.includes('dreamcast collection'))
      return 'Dreamcast Collection';
    if (titleLower.includes("sonic's ultimate genesis collection"))
      return "Sonic's Ultimate Genesis Collection";
    if (titleLower.includes('nes remix')) return 'NES Remix';
    if (titleLower.includes('nintendo land')) return 'Nintendo Land';
    if (titleLower.includes('sega 3d classics'))
      return 'SEGA 3D Classics Collection';
    if (
      titleLower.includes('llamasoft: the jeff minter story') ||
      seriesRaw.some((s) => normalize(s) === 'goldmasterseries')
    )
      return 'Gold Master Series';
    if (titleLower.includes('xbox live arcade')) return 'Xbox Live Arcade';
  }

  // STEP 3: SPECIFIC MULTI-FRANCHISE CROSSOVERS ("VERSUS" & OLYMPIC)
  if (
    titleLower.includes('mario & sonic') ||
    titleLower.includes('mariowa sonic')
  ) {
    return 'Mario & Sonic at the Olympic Games';
  }
  if (
    titleLower.includes('marvel vs. capcom') ||
    titleLower.includes('marvel super heroes vs. street fighter') ||
    titleLower.includes('x-men vs. street fighter') ||
    seriesRaw.some((s) => normalize(s).includes('marvelvscapcom'))
  ) {
    return 'Marvel vs. Capcom';
  }
  if (
    titleLower.includes('capcom vs. snk') ||
    titleLower.includes('snk vs. capcom')
  ) {
    return 'Capcom vs. SNK';
  }
  if (
    titleLower.includes('street fighter x tekken') ||
    titleLower.includes('tekken x street fighter')
  ) {
    return 'Street Fighter X Tekken';
  }
  if (
    titleLower.includes('mortal kombat vs. dc universe') ||
    titleLower.includes('mortal kombat vs dc universe')
  ) {
    return 'Mortal Kombat vs. DC Universe';
  }
  if (titleLower.includes('puyo puyo tetris')) {
    return 'Puyo Puyo Tetris';
  }
  if (titleLower.includes('professor layton vs. phoenix wright')) {
    return 'Professor Layton vs. Phoenix Wright: Ace Attorney';
  }
  if (
    titleLower.includes('smash bros') ||
    titleLower.includes('super smash bros')
  ) {
    return 'Super Smash Bros.';
  }

  // STEP 4: LEGO SUB-THEMES & BIONICLE
  if (
    !titleLower.startsWith('ps4 idu') &&
    (titleLower.includes('lego') ||
      titleLower.includes('bionicle') ||
      seriesRaw.some(
        (s) =>
          normalize(s).includes('lego') || normalize(s).includes('bionicle'),
      ) ||
      franchisesRaw.some(
        (f) =>
          normalize(f).includes('lego') || normalize(f).includes('bionicle'),
      ))
  ) {
    if (titleLower.includes('star wars')) return 'LEGO Star Wars';
    if (
      titleLower.includes('batman') ||
      titleLower.includes('dc super heroes') ||
      titleLower.includes('dc super-villains')
    )
      return 'LEGO Batman';
    if (titleLower.includes('marvel') || titleLower.includes('avengers'))
      return 'LEGO Marvel';
    if (titleLower.includes('harry potter')) return 'LEGO Harry Potter';
    if (titleLower.includes('indiana jones')) return 'LEGO Indiana Jones';
    if (
      titleLower.includes('lord of the rings') ||
      titleLower.includes('the hobbit')
    )
      return 'LEGO The Lord of the Rings';
    if (titleLower.includes('jurassic')) return 'LEGO Jurassic World';
    if (titleLower.includes('pirates of the caribbean'))
      return 'LEGO Pirates of the Caribbean';
    if (
      titleLower.includes('ninjago') ||
      seriesRaw.some((s) => normalize(s).includes('ninjago'))
    )
      return 'LEGO Ninjago';
    if (
      titleLower.includes('bionicle') ||
      seriesRaw.some((s) => normalize(s).includes('bionicle'))
    )
      return 'Bionicle';
    if (
      titleLower.includes('city undercover') ||
      titleLower.includes('lego city')
    )
      return 'LEGO City';
    if (titleLower.includes('the incredibles')) return 'LEGO The Incredibles';
    if (titleLower.includes('horizon')) return 'LEGO Horizon';
    if (titleLower.includes('movie')) return 'The LEGO Movie';
    if (titleLower.includes('racers')) return 'LEGO Racers';
    if (titleLower.includes('island')) return 'LEGO Island';
    return 'LEGO';
  }

  // STEP 4B: UNIFIED STAR WARS (excluding LEGO Star Wars, Disney Infinity, Angry Birds Star Wars, and cameo crossovers)
  if (
    !titleLower.includes('angry birds') &&
    (titleLower.includes('star wars') ||
      seriesRaw.some((s) => normalize(s).includes('starwars')) ||
      (franchisesRaw.some((f) => normalize(f) === 'starwars') &&
        seriesRaw.length === 0 &&
        franchisesRaw.length === 1))
  ) {
    return 'Star Wars';
  }

  // STEP 5: GENERALIZED SUPERHERO HERO & TEAM RESOLUTION (Marvel & DC)
  const isDC =
    franchisesRaw.some((f) =>
      ['dc', 'dccomics', 'dcuniverse'].includes(normalize(f)),
    ) ||
    seriesRaw.some((s) =>
      ['dc', 'dccomics', 'dcuniverse'].includes(normalize(s)),
    ) ||
    titleLower.startsWith('dc ') ||
    titleLower.includes('dc universe');

  const isMarvel =
    franchisesRaw.some((f) => normalize(f) === 'marvel') ||
    seriesRaw.some((s) => normalize(s) === 'marvel') ||
    // Safe regex boundary: anchored leading `Marvel` banner guard while excluding unrelated `Marvel Land`.
    (/^marvel(?:\b|'s)/i.test(cleanTitle) &&
      !/^marvel land\b/i.test(cleanTitle));

  // Safe regex boundary: curated flagship DC/Marvel hero series overriding IGDB's broad "Marvel"/"DC Comics" umbrella tags.
  const SUPERHERO_PATTERNS: Array<{ pattern: RegExp; series: string }> = [
    // DC
    { pattern: /\bbatman\b/i, series: 'Batman' },
    { pattern: /\bsuperman\b/i, series: 'Superman' },
    { pattern: /\bjustice league\b/i, series: 'Justice League' },
    { pattern: /\binjustice\b/i, series: 'Injustice' },
    { pattern: /\bsuicide squad\b/i, series: 'Suicide Squad' },
    { pattern: /\bgreen lantern\b/i, series: 'Green Lantern' },
    { pattern: /\bthe flash\b/i, series: 'The Flash' },
    { pattern: /\bwonder woman\b/i, series: 'Wonder Woman' },
    { pattern: /\bteen titans\b/i, series: 'Teen Titans' },
    { pattern: /\bwatchmen\b/i, series: 'Watchmen' },
    { pattern: /\bcatwoman\b/i, series: 'Catwoman' },

    // Marvel
    { pattern: /\b(?:spider-man|spiderman)\b/i, series: 'Spider-Man' },
    { pattern: /\bvenom\b/i, series: 'Spider-Man' },
    { pattern: /\bx-men\b/i, series: 'X-Men' },
    { pattern: /\bwolverine\b/i, series: 'Wolverine' },
    { pattern: /\biron man\b/i, series: 'Iron Man' },
    { pattern: /\bcaptain america\b/i, series: 'Captain America' },
    { pattern: /\b(?:the )?avengers\b/i, series: 'The Avengers' },
    { pattern: /\bdeadpool\b/i, series: 'Deadpool' },
    {
      pattern: /\bguardians of the galaxy\b/i,
      series: 'Guardians of the Galaxy',
    },
    { pattern: /\bpunisher\b/i, series: 'The Punisher' },
    { pattern: /\bfantastic (?:four|4)\b/i, series: 'Fantastic Four' },
    { pattern: /\bdaredevil\b/i, series: 'Daredevil' },
    { pattern: /\bghost rider\b/i, series: 'Ghost Rider' },
  ];

  // Specific contextual superhero rules
  if (
    titleLower.includes('blade') &&
    (titleLower.includes('marvel') ||
      titleLower.includes('vampire') ||
      isMarvel)
  ) {
    return 'Blade';
  }
  if (
    titleLower.includes('thor') &&
    (titleLower.includes('marvel') ||
      titleLower.includes('god of thunder') ||
      isMarvel)
  ) {
    return 'Thor';
  }
  if (
    // Safe regex boundary: matches standalone Marvel "Hulk" / "Incredible Hulk" while excluding Warhammer "Space Hulk" & wrestler "Hulk Hogan".
    /\bhulk\b/i.test(cleanTitle) &&
    !/\bspace hulk\b/i.test(cleanTitle) &&
    !/\bhulk hogan\b/i.test(cleanTitle) &&
    (isMarvel ||
      /\bincredible hulk\b/i.test(cleanTitle) ||
      /^hulk(?:\s*:|\s*$)/i.test(cleanTitle))
  ) {
    return 'Hulk';
  }

  // Precedence for X2 titles
  if (titleLower.startsWith('x2:')) {
    return 'X-Men';
  }

  // Check known superhero patterns against the title, picking the one appearing first
  const matchedHeroes: Array<{ series: string; index: number }> = [];
  for (const { pattern, series } of SUPERHERO_PATTERNS) {
    const match = pattern.exec(cleanTitle);
    if (match) {
      matchedHeroes.push({ series, index: match.index });
    }
  }
  if (matchedHeroes.length > 0) {
    matchedHeroes.sort((a, b) => a.index - b.index);
    return matchedHeroes[0].series;
  }

  // If game has DC or Marvel brand tags, check for hero/team tags
  if (isDC || isMarvel) {
    const COMIC_BRAND_NORMS = new Set([
      'marvel',
      'dc',
      'dccomics',
      'dcuniverse',
      'marvelcinematicuniverse',
    ]);
    const specificFranchises = franchisesRaw.filter(
      (f) => !COMIC_BRAND_NORMS.has(normalize(f)),
    );

    // Check if title contains any specific character/team franchise tag
    for (const f of specificFranchises) {
      const nf = normalize(f);
      if (nf && normalize(cleanTitle).includes(nf)) {
        return getCanonicalName(nf) || f;
      }
    }

    // If only one specific non-brand franchise exists (e.g. Silver Surfer or Swamp Thing)
    if (specificFranchises.length === 1) {
      const f = specificFranchises[0];
      if (normalize(f) !== 'fables') {
        return getCanonicalName(normalize(f)) || f;
      }
    }

    // True ensemble titles or explicit brand games
    if (
      isMarvel &&
      (titleLower.includes('marvel') ||
        franchisesRaw.some((f) => normalize(f) === 'marvel'))
    ) {
      return 'Marvel';
    }
    if (isDC && (titleLower.includes('dc') || titleLower.includes('justice'))) {
      return 'DC';
    }
  }

  // STEP 6: MUSOU / WARRIORS CROSSOVER HOST UNIVERSES
  if (
    titleLower.includes('hyrule warriors') ||
    titleLower.includes('age of calamity')
  )
    return 'The Legend of Zelda';
  if (
    titleLower.includes('fire emblem warriors') ||
    titleLower.includes('three hopes')
  )
    return 'Fire Emblem';
  if (titleLower.includes('dragon quest heroes')) return 'Dragon Quest';
  if (titleLower.includes('persona 5 strikers')) return 'Persona';
  if (
    titleLower.includes('one piece: pirate warriors') ||
    titleLower.includes('pirate warriors')
  )
    return 'One Piece';
  if (titleLower.includes('berserk and the band of the hawk')) return 'Berserk';
  if (
    titleLower.includes('dynasty warriors') ||
    seriesRaw.some((s) => normalize(s).includes('dynastywarriors'))
  )
    return 'Dynasty Warriors';
  if (
    titleLower.includes('samurai warriors') ||
    seriesRaw.some((s) => normalize(s).includes('samuraiwarriors'))
  )
    return 'Samurai Warriors';
  if (
    titleLower.includes('warriors orochi') ||
    seriesRaw.some((s) => normalize(s).includes('warriorsorochi'))
  )
    return 'Warriors Orochi';

  // STEP 7: YAKUZA / LIKE A DRAGON
  const isJudgment =
    titleLower === 'judgment' ||
    titleLower.startsWith('judgment:') ||
    titleLower.includes('lost judgment');

  if (
    titleLower.includes('yakuza') ||
    titleLower.includes('like a dragon') ||
    isJudgment ||
    franchisesRaw.some((f) =>
      ['yakuza', 'likeadragon', 'judgment'].includes(normalize(f)),
    ) ||
    seriesRaw.some((s) =>
      ['yakuza', 'likeadragon', 'judgment'].includes(normalize(s)),
    )
  ) {
    return 'Like a Dragon';
  }

  // STEP 8: GAME & WATCH & DONKEY KONG (Before Mario, excluding Mario vs. Donkey Kong)
  if (
    titleLower.includes('game & watch') ||
    seriesRaw.some((s) => normalize(s).includes('gamewatch'))
  ) {
    return 'Game & Watch';
  }
  if (
    !titleLower.includes('mario vs') &&
    (titleLower.includes('donkey kong') ||
      titleLower.includes('diddy kong') ||
      (seriesRaw.some((s) => normalize(s).includes('donkeykong')) &&
        !titleLower.includes('mario')))
  ) {
    return 'Donkey Kong';
  }

  // STEP 9: MARIO UNIVERSE & SUB-SERIES
  const isExcludedMarioTitle =
    titleLower.includes('mario andretti') ||
    titleLower.includes('mario lemieux') ||
    titleLower.startsWith('ssx on tour') ||
    titleLower.startsWith('nba street');
  // Safe regex boundary: character-word matchers partitioning Mario/Luigi/Yoshi/Wario sub-series.
  const MARIO_WORD_RE = /\b(?:mario(?:'s)?|mariowa)\b/i;
  const LUIGI_WORD_RE = /\bluigi(?:'s)?\b/i;
  const YOSHI_WORD_RE = /\byoshi(?:'s)?\b/i;
  // Safe regex boundary: distinguishes Wario / WarioWare titles from unrelated substrings.
  const WARIO_WORD_RE = /\b(?:wario(?:'s)?|warioware)\b/i;
  // Safe regex boundary: matches closed Mario-universe character names in series metadata tags.
  const hasMarioSeriesTag = seriesRaw.some((s) =>
    /\b(?:mario|luigi|yoshi|wario|warioware)\b/i.test(s),
  );
  const isMarioUniverse =
    !isExcludedMarioTitle &&
    (MARIO_WORD_RE.test(cleanTitle) ||
      LUIGI_WORD_RE.test(cleanTitle) ||
      YOSHI_WORD_RE.test(cleanTitle) ||
      WARIO_WORD_RE.test(cleanTitle) ||
      titleLower.includes('princess peach') ||
      hasMarioSeriesTag);

  if (isMarioUniverse) {
    if (
      titleLower.includes('dr. mario') ||
      titleLower.includes('dr mario') ||
      seriesRaw.some((s) => normalize(s) === 'drmario')
    )
      return 'Dr. Mario';
    if (
      titleLower.includes('mario vs. donkey kong') ||
      titleLower.includes('mario vs donkey kong')
    )
      return 'Mario vs. Donkey Kong';
    if (
      titleLower.includes('mario & luigi') ||
      (!titleLower.includes('paper mario') &&
        seriesRaw.some((s) => normalize(s) === 'marioandluigi'))
    )
      return 'Mario & Luigi';
    if (
      titleLower.includes('mario kart') ||
      seriesRaw.some((s) => normalize(s) === 'mariokart')
    )
      return 'Mario Kart';
    if (
      titleLower.includes('paper mario') ||
      seriesRaw.some((s) => normalize(s) === 'papermario')
    )
      return 'Paper Mario';
    if (
      titleLower.includes("luigi's mansion") ||
      seriesRaw.some((s) => normalize(s) === 'luigismansion')
    )
      return "Luigi's Mansion";
    if (
      titleLower.includes('mario party') ||
      seriesRaw.some((s) => normalize(s) === 'marioparty')
    )
      return 'Mario Party';
    if (
      titleLower.includes('mario golf') ||
      seriesRaw.some((s) => normalize(s) === 'mariogolf')
    )
      return 'Mario Golf';
    if (
      titleLower.includes('mario tennis') ||
      titleLower.includes('mario power tennis') ||
      seriesRaw.some((s) => normalize(s) === 'mariotennis')
    )
      return 'Mario Tennis';
    if (
      titleLower.includes('mario strikers') ||
      titleLower.includes('super mario strikers') ||
      titleLower.includes('mario smash football') ||
      titleLower.includes('mario power soccer') ||
      seriesRaw.some((s) => normalize(s) === 'mariostrikers')
    )
      return 'Mario Strikers';
    if (
      titleLower.includes('mario superstar baseball') ||
      titleLower.includes('mario super sluggers') ||
      seriesRaw.some((s) => normalize(s) === 'mariobaseball')
    )
      return 'Mario Baseball';
    if (
      titleLower.includes('warioware') ||
      titleLower.includes('wario ware') ||
      titleLower.includes('made in wario') ||
      seriesRaw.some((s) => normalize(s) === 'warioware')
    )
      return 'WarioWare';
    const hasMarioTitleOrSeries =
      MARIO_WORD_RE.test(cleanTitle) ||
      // Safe regex boundary: checks exact word `"mario"` in IGDB series tags.
      seriesRaw.some((s) => /\bmario\b/i.test(s));
    if (
      WARIO_WORD_RE.test(cleanTitle) ||
      // Safe regex boundary: checks exact word `"wario"` in IGDB series tags.
      seriesRaw.some((s) => /\bwario\b/i.test(s)) ||
      (franchisesRaw.some((f) => normalize(f) === 'wario') &&
        !hasMarioTitleOrSeries)
    )
      return 'Wario';
    if (
      YOSHI_WORD_RE.test(cleanTitle) ||
      // Safe regex boundary: checks exact word `"yoshi"` in IGDB series tags.
      seriesRaw.some((s) => /\byoshi\b/i.test(s)) ||
      (franchisesRaw.some((f) => normalize(f) === 'yoshi') &&
        !hasMarioTitleOrSeries)
    )
      return 'Yoshi';
    if (
      titleLower.includes('mario paint') ||
      titleLower.includes("mario's picross") ||
      titleLower.includes('mario clash') ||
      titleLower.includes('mario is missing') ||
      titleLower.includes("mario's time machine") ||
      titleLower.includes('mario hoops') ||
      titleLower.includes('mario sports mix') ||
      titleLower.includes('mario pinball')
    ) {
      return 'Mario';
    }
    if (
      titleLower.includes('super mario') ||
      seriesRaw.some((s) => normalize(s).includes('supermario'))
    ) {
      return 'Super Mario';
    }
    return 'Mario';
  }

  // STEP 10: DRAGON QUEST / MONSTERS
  if (
    titleLower.includes('dragon warrior') ||
    titleLower.includes('dragon quest') ||
    seriesRaw.some(
      (s) =>
        normalize(s).includes('dragonquest') ||
        normalize(s).includes('dragonwarrior'),
    )
  ) {
    return 'Dragon Quest';
  }

  // STEP 11: QUAKE
  if (titleLower.startsWith('quake')) {
    return 'Quake';
  }

  // STEP 12: CIVILIZATION
  if (titleLower.includes('civilization')) {
    return 'Civilization';
  }

  // STEP 13: PERSONA (title or primary collection/series, or uncontested franchise)
  const isTitleSonic =
    titleLower.includes('sonic riders') ||
    titleLower.includes('sonic rush') ||
    titleLower.includes('sonic the hedgehog') ||
    titleLower.includes('sonic adventure') ||
    titleLower.includes('sonic advance') ||
    titleLower.includes('sonic colors') ||
    titleLower.includes('sonic generations') ||
    titleLower.includes('sonic boom') ||
    titleLower.includes('sonic forces') ||
    titleLower.includes('sonic lost world') ||
    titleLower.includes('sonic heroes') ||
    titleLower.includes('sonic unleashed') ||
    titleLower.includes('sonic mania') ||
    titleLower.includes('sonic frontiers') ||
    titleLower.includes('team sonic racing') ||
    titleLower.includes('shadow the hedgehog') ||
    titleLower.includes('tails and the music maker') ||
    (titleLower.startsWith('sonic ') &&
      !titleLower.startsWith('sonic wings') &&
      !titleLower.startsWith('sonic spike') &&
      !seriesRaw.some((s) => normalize(s) === 'aerofighters'));

  if (
    !isTitleSonic &&
    // Safe regex boundary: matches Atlus "Persona" RPG franchise keyword in title or IGDB collection/franchise tag.
    (/\bpersona\b/i.test(cleanTitle) ||
      // Safe regex boundary: matches `"Persona..."` series tag prefix in IGDB collections.
      seriesRaw.some((s) => /^persona(?:\b|:)/i.test(s.trim())) ||
      // Safe regex boundary: matches `"Persona..."` franchise tag prefix in IGDB franchises.
      franchisesRaw.some((f) => /^persona(?:\b|:)/i.test(f.trim())))
  ) {
    return 'Persona';
  }

  // STEP 14: LORD OF THE RINGS / MIDDLE-EARTH
  if (
    titleLower.includes('lord of the rings') ||
    titleLower.includes('hobbit') ||
    titleLower.includes('middle-earth') ||
    titleLower.includes('middle earth') ||
    titleLower.includes('shadow of mordor') ||
    titleLower.includes('shadow of war') ||
    seriesRaw.some(
      (s) =>
        normalize(s).includes('lordoftherings') ||
        normalize(s).includes('middleearth'),
    )
  ) {
    return 'The Lord of the Rings';
  }

  // STEP 15: SONIC
  if (isTitleSonic) {
    return 'Sonic the Hedgehog';
  }

  // STEP 16: TOM CLANCY
  if (
    titleLower.includes('splinter cell') ||
    seriesRaw.some((s) => normalize(s).includes('splintercell'))
  )
    return 'Splinter Cell';
  if (
    titleLower.includes('ghost recon') ||
    seriesRaw.some((s) => normalize(s).includes('ghostrecon'))
  )
    return 'Ghost Recon';
  if (
    titleLower.includes('rainbow six') ||
    seriesRaw.some((s) => normalize(s).includes('rainbowsix'))
  )
    return 'Rainbow Six';
  if (
    titleLower.includes('the division') ||
    seriesRaw.some((s) => normalize(s).includes('thedivision'))
  )
    return 'The Division';

  // STEP 17: SIMS
  if (titleLower.startsWith('mysims') || titleLower.includes('mysims'))
    return 'MySims';
  if (titleLower.includes('simcity')) return 'SimCity';
  if (titleLower.startsWith('the sims') || titleLower.includes('the sims'))
    return 'The Sims';
  // Closed Maxis `Sim*` single-word legacy titles so unrelated English words (`Simon`, `Simple`, `Simulator`) never false-trigger
  const firstWordAlpha = cleanTitle
    .trim()
    // Safe regex boundary: splits leading whitespace token and strips non-letters for exact Maxis `Sim*` Set membership.
    .split(/\s+/)[0]
    ?.toLowerCase()
    .replace(/[^a-z]/g, '');
  if (
    // Safe regex boundary: matches legacy Maxis "Sim <word>" spaced titles alongside exact Maxis compound Set lookup.
    /^sim\s+/i.test(cleanTitle) ||
    (firstWordAlpha != null && MAXIS_SIM_TITLES.has(firstWordAlpha)) ||
    seriesRaw.some((s) => normalize(s) === 'sim') ||
    franchisesRaw.some((f) => normalize(f) === 'sim')
  ) {
    return 'Sim';
  }

  // STEP 18: DYNAMIC CANDIDATE SCORING (Length-Weighted, Token-Boosted, Authority-Normalized)
  const explicitRedirectNorms = new Set<string>();
  const resolvedSeriesRaw = seriesRaw.map((s) => {
    const redir = getSpinoffRedirect(s);
    if (redir) {
      explicitRedirectNorms.add(normalize(redir));
      return redir;
    }
    return s;
  });
  const resolvedFranchisesRaw = franchisesRaw
    .map((f) => {
      const redir = getSpinoffRedirect(f);
      if (redir) {
        explicitRedirectNorms.add(normalize(redir));
        return redir;
      }
      return f;
    })
    .filter((f) => {
      // Prevent cameo-only Mario/Star Fox/Castlevania franchise tags from applying when no collection is present and title doesn't match
      const nf = normalize(f);
      if (
        ['mario', 'starfox', 'evildead'].includes(nf) &&
        !titleLower.includes(f.toLowerCase())
      ) {
        return false;
      }
      return true;
    });

  // Consolidate candidate sub-collections to parent franchise (never collapse into studio/network/sports-league umbrellas)
  const consolidatedSeriesRaw = resolvedSeriesRaw.map((s) => {
    const ns = normalize(s);
    if (!resolvedFranchisesRaw.some((f) => normalize(f) === ns)) {
      for (const f of resolvedFranchisesRaw) {
        const nf = normalize(f);
        if (
          BRAND_NETWORK_UMBRELLA_NORMS.has(nf) ||
          SPORTS_LEAGUE_UMBRELLA_NORMS.has(nf)
        ) {
          continue;
        }
        const sLower = s.toLowerCase();
        const fLower = f.toLowerCase();
        const isSubCollection =
          sLower.startsWith(fLower + ':') ||
          sLower.startsWith(fLower + ' -') ||
          sLower.startsWith(fLower + ' ') ||
          sLower.startsWith(fLower + "'s ") ||
          sLower.startsWith(fLower + '’s ');
        if (isSubCollection) {
          return f;
        }
      }
    }
    return s;
  });

  const nonBrandSeries = consolidatedSeriesRaw.filter(
    (s) => !BRAND_NETWORK_UMBRELLA_NORMS.has(normalize(s)),
  );
  const nonBrandFranchises = resolvedFranchisesRaw.filter(
    (f) => !BRAND_NETWORK_UMBRELLA_NORMS.has(normalize(f)),
  );
  const rawCandidates = Array.from(
    new Set([...nonBrandSeries, ...nonBrandFranchises]),
  ).map((c) => stripTrailingNumbers(c));
  const hasNonLeagueCandidate = rawCandidates.some(
    (c) => !SPORTS_LEAGUE_UMBRELLA_NORMS.has(normalize(c)),
  );
  const candidates = hasNonLeagueCandidate
    ? rawCandidates.filter(
        (c) => !SPORTS_LEAGUE_UMBRELLA_NORMS.has(normalize(c)),
      )
    : rawCandidates;

  let hasStructuralCompilationMeta = false;
  if (game.metadata_json) {
    try {
      const metaParsed = JSON.parse(game.metadata_json) as {
        game_type?: number | null;
        igdb_version_parent_id?: number | null;
        version_parent_igdb_id?: number | null;
        constituent_games?: unknown[];
      };
      if (
        (Array.isArray(metaParsed?.constituent_games) &&
          metaParsed.constituent_games.length >= 2) ||
        (metaParsed?.game_type === 3 &&
          metaParsed?.igdb_version_parent_id == null &&
          metaParsed?.version_parent_igdb_id == null)
      ) {
        hasStructuralCompilationMeta = true;
      }
    } catch {
      // Ignore malformed metadata_json
    }
  }
  // Safe regex boundary: stop-word scoring guard only prevents arbitrary 1-franchise tie-breaking
  // on volume/anthology titles when structured IGDB/bundle metadata is absent.
  const isCompilationOrVolumeTitle =
    hasStructuralCompilationMeta ||
    /\b(collection|classics|anthology|compilation|mega pack|triple pack|double pack|combo pack|bundle|best of|vol\.?|volume)\b/i.test(
      cleanTitle,
    );
  const normTitle = normalize(cleanTitle);
  const rawNormTitle = normalize(rawBannerCleanTitle);
  const STOP_WORDS = new Set([
    'the',
    'and',
    'for',
    'vol',
    'volume',
    'collection',
    'classics',
    'classic',
    'anthology',
    'compilation',
    'pack',
    'mega',
    'triple',
    'double',
    'combo',
    'bundle',
    'best',
    'edition',
    'series',
  ]);
  const titleSignificantWords = new Set(
    cleanTitle
      .toLowerCase()
      // Safe regex boundary: splits ASCII alphanumeric tokens to score significant shared words against IGDB candidates.
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w)),
  );

  if (candidates.length > 0) {
    const scores = candidates.map((cand) => {
      let score = 0;
      const normCand = normalize(cand);

      const isCollection = nonBrandSeries.some(
        (x) => normalize(stripTrailingNumbers(x)) === normCand,
      );
      const isFranchise = nonBrandFranchises.some(
        (x) => normalize(stripTrailingNumbers(x)) === normCand,
      );

      const isExact =
        Boolean(normCand) &&
        (normTitle === normCand || rawNormTitle === normCand);
      const isPrefix =
        Boolean(normCand) &&
        !isExact &&
        (normTitle.startsWith(normCand) || rawNormTitle.startsWith(normCand));
      const isSubstring =
        Boolean(normCand) &&
        !isExact &&
        !isPrefix &&
        (normTitle.includes(normCand) || rawNormTitle.includes(normCand));
      const candWords = cand
        .toLowerCase()
        // Safe regex boundary: splits candidate series tag into ASCII alphanumeric words for overlap scoring.
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
      const sharesSignificantWord = candWords.some((w) =>
        titleSignificantWords.has(w),
      );

      if (
        isCompilationOrVolumeTitle &&
        !isExact &&
        !isPrefix &&
        !isSubstring &&
        !sharesSignificantWord
      ) {
        return { item: cand, score: 0 };
      }

      if (isFranchise) score += 5;
      if (isCollection) score += 3;
      if (explicitRedirectNorms.has(normCand)) score += 10;

      // Exact match or prefix match bonus
      if (isExact) {
        score += 45;
      } else if (isPrefix) {
        score += 20 + Math.min(normCand.length, 12);
      } else if (isSubstring) {
        score += 6 + Math.min(normCand.length, 10);
      }

      // First token match boost (e.g. "Crash" in "Crash Nitro Kart" matching first word of "Crash Bandicoot")
      // Safe regex boundary: extracts leading whitespace-delimited word from candidate, clean title, and raw title.
      const candFirstWord = (cand.split(/\s+/)[0] || '').toLowerCase();
      // Safe regex boundary: extracts first whitespace-delimited token of cleaned game title.
      const titleFirstWord = (cleanTitle.split(/\s+/)[0] || '').toLowerCase();
      // Safe regex boundary: extracts first whitespace-delimited token of raw banner-stripped game title.
      const rawTitleFirstWord = (
        rawBannerCleanTitle.split(/\s+/)[0] || ''
      ).toLowerCase();
      const hasFirstWordMatch =
        !isCompilationOrVolumeTitle &&
        candFirstWord.length >= 3 &&
        (candFirstWord === titleFirstWord ||
          candFirstWord === rawTitleFirstWord);
      if (hasFirstWordMatch) {
        score += 12;
      }

      const hasAnyTitleMatch =
        isExact ||
        isPrefix ||
        isSubstring ||
        sharesSignificantWord ||
        hasFirstWordMatch;

      if (SPORTS_LEAGUE_UMBRELLA_NORMS.has(normCand) && !hasAnyTitleMatch) {
        return { item: cand, score: 0, hasAnyTitleMatch: false };
      }

      return { item: cand, score, hasAnyTitleMatch };
    });

    const maxScore = Math.max(...scores.map((s) => s.score));
    const topScorers = scores.filter((s) => s.score === maxScore);
    const distinctTopNorm = new Set(topScorers.map((s) => normalize(s.item)));

    // When multiple distinct candidates compete with no title match (e.g. crossover games with multiple franchises like PlayStation Move Heroes),
    // do not pick one arbitrarily via string-length tie-breaker.
    if (
      maxScore <= 8 &&
      distinctTopNorm.size > 1 &&
      !topScorers[0].hasAnyTitleMatch
    ) {
      // Disqualify: competing candidates share no title match. Fall through to title fallback.
    } else {
      scores.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.item.length - a.item.length;
      });

      if (scores.length > 0 && scores[0].score > 0) {
        out.source = 'metadata';
        const winner = scores[0].item;
        const winnerRedir = getSpinoffRedirect(winner);
        if (winnerRedir) {
          return winnerRedir;
        }
        const normWinner = normalize(winner);
        const winnerCanonical = getCanonicalName(normWinner);
        if (winnerCanonical) {
          return winnerCanonical;
        }
        return winner;
      }
    }
  }

  // FALLBACK
  out.source = 'title_fallback';
  // Preserve leading Pokémon IP for tagless legacy regional DAT rows (`Pokemon - Blattgruene Edition`, `#59583`)
  // Safe regex boundary: matches closed leading `Pokémon` / `Pokemon` franchise prefix when metadata tags are absent.
  if (/^pok[eé]mon\b/i.test(cleanTitle)) {
    return 'Pokémon';
  }
  const stemmedFallbackRaw =
    nonBrandFranchises.length >= 2
      ? stripCreatorBannerOnly(extractSeriesTitleStem(game.title || ''))
      : stripCreatorPrefix(extractSeriesTitleStem(cleanTitle));
  const fallbackBase = stemmedFallbackRaw.split(':')[0].trim();
  const prefix = stripTrailingNumbers(fallbackBase);
  const prefixRedir = getSpinoffRedirect(prefix);
  if (prefixRedir) {
    return prefixRedir;
  }
  const normPrefix = normalize(prefix);
  const prefixCanonical = getCanonicalName(normPrefix);
  if (prefixCanonical) {
    return prefixCanonical;
  }
  return prefix;
}

/**
 * Resolves a single deterministic `canonical_series` across all rows sharing an `igdb_id`:
 * 1. Unions `collections` / `franchises` across same-`igdb_id` siblings.
 * 2. Applies one-way parent -> child tag inheritance across `version_parent_igdb_id`
 *    (so tag-starved child editions like `NieR: Automata YoRHa` or `Tales of Arise: Beyond the Dawn`
 *    inherit parent `collections`/`franchises` without polluting parents when a child carries a special promo tag).
 * 3. Selects one deterministic canonical representative base title for fallback consistency.
 */
export function resolveIgdbGroupCanonicalSeries(
  groupRows: readonly IgdbGroupSeriesRow[],
  parentByIgdbId?: ReadonlyMap<number, IgdbGroupSeriesRow>,
): string {
  if (groupRows.length === 0) return '';

  const collectionsSet = new Map<string, string>();
  const franchisesSet = new Map<string, string>();
  const addTag = (map: Map<string, string>, tag: string) => {
    const clean = tag.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!map.has(key)) map.set(key, clean);
  };

  for (const row of groupRows) {
    for (const c of resolveStructuredOrCommaTags(
      row.collections,
      row.collectionsList,
      row.metadata_json,
      'collections_list',
    )) {
      addTag(collectionsSet, c);
    }
    for (const f of resolveStructuredOrCommaTags(
      row.franchises,
      row.franchisesList,
      row.metadata_json,
      'franchises_list',
    )) {
      addTag(franchisesSet, f);
    }
  }

  // One-way parent -> child tag inheritance (when version_parent_igdb_id exists in lookup)
  if (parentByIgdbId) {
    for (const row of groupRows) {
      const parentId = row.version_parent_igdb_id;
      if (!parentId || !Number.isFinite(parentId)) continue;
      const parent = parentByIgdbId.get(parentId);
      if (!parent) continue;
      for (const c of resolveStructuredOrCommaTags(
        parent.collections,
        parent.collectionsList,
        parent.metadata_json,
        'collections_list',
      )) {
        addTag(collectionsSet, c);
      }
      for (const f of resolveStructuredOrCommaTags(
        parent.franchises,
        parent.franchisesList,
        parent.metadata_json,
        'franchises_list',
      )) {
        addTag(franchisesSet, f);
      }
    }
  }

  // Pick a single deterministic representative title for the group:
  // prefer single (non ` ~ ` / ` / `) titles and shortest clean stemmed base, tie-broken by stable_id.
  const rankedTitles = groupRows
    .map((r) => {
      const stemmed = extractSeriesTitleStem(r.title || '') || r.title || '';
      // Safe regex boundary: checks whether title uses Neo Geo / dual-region `~` or spaced `/` separator.
      const hasDualSep = /\s[~/]\s/.test(r.title || '') ? 1 : 0;
      return {
        raw: r.title || '',
        stemmed,
        hasDualSep,
        len: stemmed.length,
        stableId: r.stable_id,
      };
    })
    .sort((a, b) => {
      if (a.hasDualSep !== b.hasDualSep) return a.hasDualSep - b.hasDualSep;
      if (a.len !== b.len) return a.len - b.len;
      return a.stableId - b.stableId;
    });

  const repTitle = rankedTitles[0]?.stemmed || groupRows[0].title || '';
  const mergedMeta =
    groupRows.find((r) => r.metadata_json)?.metadata_json ?? null;
  const collectionsList = Array.from(collectionsSet.values());
  const franchisesList = Array.from(franchisesSet.values());
  const sharedTags = {
    collections: collectionsList.join(', ') || undefined,
    franchises: franchisesList.join(', ') || undefined,
    collectionsList: collectionsList.length > 0 ? collectionsList : null,
    franchisesList: franchisesList.length > 0 ? franchisesList : null,
    metadata_json: mergedMeta,
  };

  const firstRes = computeGameCanonicalSeriesWithSource({
    title: repTitle,
    ...sharedTags,
  });
  if (
    (collectionsList.length > 0 || franchisesList.length > 0) &&
    firstRes.source === 'title_fallback'
  ) {
    for (const entry of rankedTitles) {
      for (const candTitle of [entry.raw, entry.stemmed]) {
        if (!candTitle || candTitle === repTitle) continue;
        const altRes = computeGameCanonicalSeriesWithSource({
          title: candTitle,
          ...sharedTags,
        });
        if (altRes.source === 'metadata' || altRes.source === 'curated') {
          return altRes.series;
        }
      }
    }
  }
  return firstRes.series;
}
