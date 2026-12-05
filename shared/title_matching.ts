/**
 * @file title_matching.ts
 * @description Refined title normalization and matching utility library.
 * It maps and compares game titles from user collection databases against No-Intro/Redump DAT files.
 * It avoids alphabetical word scrambling, supports fractional title-slashes,
 * resolves subtitles, and handles parenthetical bonus disc collisions.
 */

/**
 * Normalizes Unicode curly quotes/apostrophes, dashes, Unicode Roman numerals (`Ⅰ–ⅿ` via NFKC),
 * and trademark symbols cleanly at ingress while preserving display multiplication symbols (`Hunter×Hunter`).
 */
export function normalizeTypography(raw: string): string {
  if (!raw) return '';
  // Safe regex boundary: strips trademark/copyright glyphs before NFKC normalization (including Unicode Roman numerals Ⅰ–ⅿ) and normalizes quotes, dashes, and whitespace.
  return raw
    .replace(/[™®©℠]/g, '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201B\u2032`]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

// Hoisted module-level historical DAT/IGDB title redirect tables so normalization
// calls avoid per-invocation object allocation on every comparison.
const HISTORICAL_DAT_TITLE_REDIRECTS: Record<string, string> = {
  anothercrabstreasure: 'anothercrabtreasure',
  earthboundbeginnings: 'mother',
  legendzeldaocarinatimelegendzeldaocarinatimemasterquesttwogamebonusdisc:
    'legendzeldaocarinatimemasterquest',
  legendzeldaocarinatimemasterquesttwogamebonusdisc:
    'legendzeldaocarinatimemasterquest',
  princepersiatrilogyhd: 'princepersiatrilogy',
  jakdaxtercollection: 'jakdaxtertrilogy',
  ratchetclankcollection: 'ratchetclanktrilogy',
  walkingdeadseasontwo: 'walkingdeadseasontwotelltalegamesseries',
  finalfantasyxx2hdremaster:
    'finalfantasyxfinalfantasyx2finalfantasyxx2hdremaster',
  sonicclassics: 'soniccompilation',
  sonichedgehogchaos: 'sonicchaos',
  sonichedgehogspinball: 'sonicspinball',
  n: 'nplus',
  lemmings3d: '3dlemmings',
  harvestmonnewbeginning: 'harvestmon3dnewbeginning',
  harvestmontaletwotowns: 'harvestmon3dtaletwotowns',
  watchmenendisnigh: 'watchmenendisnighparts12',
  classicscollection: 'classicscollectionvol1',
  metalgearsolidlegacycollection: 'metalgearsolidlegacycollection19872012',
  splintercelltrilogyhd: 'splintercelltrilogy',
  dragonlairtrilogy: 'donbluthpresentsdragonlairtrilogy',
  softwaretolworksstarwarschess: 'starwarschess',
  simcopter64: 'simcopter',
  tombraiderstarring: 'tombraider',
  bioniclegame: 'bionicle',
  grandtheftautoadvance: 'grandtheftauto',
  starwarsepisodeijedipowerbattles: 'starwarsjedipowerbattles',
  dissidia012finalfantasy: 'dissidia012duodecimfinalfantasy',
  harvestmonlostvalley: 'harvestmon3dlostvalley',
  metalgearghostbabel: 'metalgearsolid',
  wonderboyiiimonsterlair: 'monsterlair',
  raymanhodlumsrevenge: 'raymanhodlumrevenge',
  metalgearsolidspecialmissions: 'metalgearsolidvrmissions',
  okamizekkeiban: 'okamihd',
  xenosagaepisodeiijenseitsvongutundboese:
    'xenosagaepisodeiijenseitsvongutundbose',
  littlebigplanetplaystationvita: 'littlebigplanetpsvita',
  homeuniquehorroradventure: 'home',
  fireemblemthreehopes: 'fireemblemwarriorsthreehopes',
  anniversarycollectionarcadeclassics: 'arcadeclassicsanniversary',
  batmanenemywithintelltaleseries: 'batmanenemywithin',
  blastermasterzeroii: 'blastermasterzero2',
  finalfantasypixelremastercollection:
    'finalfantasyi_vipixelremastercollection',
  glover: 'gloverqubyteclassics',
  groundedfullyyoked: 'groundedfullyyolked',
  octodaddadliestcatch: 'octodaddeadliestcatch',
  oddworldmunchoddysee: 'oddworldmunchoddysseyhd',
  oddworldnewntasty: 'oddworldabeoddyseenewntasty',
  pacmance2: 'pacmanchampionship2',
  slycollection: 'slycoopercollection',
};

const PRE_SPLIT_HISTORICAL_DAT_REDIRECTS: Record<string, string> = {
  'final fantasy x/x-2 hd remaster':
    'final fantasy x - hd remaster / final fantasy x-2 - hd remaster / final fantasy x / final fantasy x-2 / final fantasy x x-2 hd remaster',
  'the amazing spider-man vs. the kingpin':
    'spider-man / spider-man vs. the kingpin / the amazing spider-man vs. the kingpin',
  "x-men: gamesmaster's legacy": "x-men - gamemaster's legacy",
  'final fantasy anthology':
    'final fantasy anthology - final fantasy v / final fantasy anthology - final fantasy vi',
  'minecraft: story mode - the complete adventure':
    'minecraft - story mode - a telltale games series - the complete adventure / minecraft - story mode - the complete adventure',
  'minecraft: story mode - season two':
    'minecraft - story mode - season two - the telltale series / minecraft - story mode - season two',
  'wave race 64 - kawasaki jet ski':
    'wave race 64 / wave race 64 - kawasaki jet ski',
  'wave race 64: kawasaki jet ski':
    'wave race 64 / wave race 64: kawasaki jet ski',
};

/**
 * Normalizes spaced `.hack` spell variants (`Dot Hack` -> `.hack`) before catalog/IGDB search.
 */
export function normalizeDotHackSpelling(title: string): string {
  if (!title) return '';
  // Safe regex boundary: restores stylized `.hack` franchise prefix from `Dot Hack` / `dot hack` sheet spellings.
  return title.replace(/\bdot\s+hack\b/gi, '.hack');
}

/**
 * Collapses spelled-out `Volume` to `vol` and applies safe sequel numeral normalization for lookup keys.
 */
export function normalizeVolumeAbbreviation(title: string): string {
  if (!title) return '';
  // Safe regex boundary: normalizes standalone word `Volume` to `vol` before sequel numeral normalization.
  return normalizeSafeSequelNumerals(title.replace(/\bvolume\b/gi, 'vol'));
}

/**
 * Strips DAT/Nintendo Revised parenthetical metadata tags, moves inverted articles forward,
 * and removes trailing orphan divider punctuation for clean canonical display titles.
 */
export function cleanCanonicalDisplayTitle(rawTitle: string): string {
  if (!rawTitle) return '';
  // Safe regex boundary: strips parenthesized/bracketed DAT metadata tags and trailing divider punctuation without mutating middle title words.
  const cleaned = normalizeInvertedArticle(
    rawTitle
      .replace(/\s*\([^)]*\)/g, '')
      .replace(/\s*\[[^\]]*\]/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .replace(/\s*[:\-–—]+\s*$/, '')
    .trim();
  return cleaned || rawTitle.trim();
}

/**
 * Converts spaced Unicode multiplication crosses (`Raiden IV × MIKADO Remix`)
 * to ASCII ` x ` for IGDB querying without disturbing compact titles like `Hunter×Hunter`.
 */
export function normalizeSpacedMultiplicationCross(raw: string): string {
  if (!raw) return '';
  // Safe regex boundary: replaces spaced Unicode multiplication cross ` × ` between non-space tokens with ` x `.
  return raw.replace(/(?<=\S)\s+[×✕]\s+(?=\S)/g, ' x ');
}

/**
 * Normalizes a game title into a canonical string by lowercasing, converting
 * symbols, removing publisher prefixes/suffixes, and stripping ignored words
 * while maintaining the natural word order.
 *
 * @param title The game title to normalize.
 * @returns The normalized title string.
 */
export function normalizeTitleForMatching(
  title: string,
  skipAliases = false,
): string {
  let t = normalizeSpacedMultiplicationCross(normalizeTypography(title))
    .toLowerCase()
    .trim();

  // Strip apostrophe-s ('s) early so publisher/franchise prefixes are cleanly removed.
  // E.g. "Disney's DuckTales" -> "Disney DuckTales" -> "DuckTales"
  // Safe regex boundary: orthographic English possessive `'s` + `&`/`$` normalization for title matching.
  t = t.replace(/'s\b/g, '');

  // Safe regex boundary: marks Roman-numeral conjunction/range pairs (`I & II`, `I-II`, `I + II`) before `&` expansion so `I & II` does not collapse to `III`.
  t = t.replace(
    /\b(i|ii|iii|iv|v|vi|vii|viii|ix|x)(?:\s*(?:&|\+|[-/·•,])\s*|\s*\.\s*(?=(?:ii|iii|iv|v|vi|vii|viii|ix|x)\b)|\s+and\s+)(?=(?:i|ii|iii|iv|v|vi|vii|viii|ix|x)(?!\s*-\s*\d)\b)/gi,
    '$1 zromsepz ',
  );

  // Safe regex boundary: expands ampersand `&` to `and` for title comparison.
  t = t.replace(/&/g, 'and');

  // Normalize visual character substitutions like $ -> s (e.g. Game$! -> Games!)
  // Safe regex boundary: replaces stylized `$` glyph with `s` in game title normalization.
  t = t.replace(/\$/g, 's');

  // Handle transliterations and macrons
  // Safe regex boundary: folds Hepburn/romaji double-vowel transliterations (`oo` -> `o`, `uu` -> `u`, `cch` -> `tch`).
  t = t.replace(/oo/g, 'o').replace(/uu/g, 'u');
  // Safe regex boundary: folds Hepburn `cch` -> `tch` consonant gemination.
  t = t.replace(/cch/g, 'tch');

  // Normalize common spelling discrepancies
  // Safe regex boundary: collapses canonical spaced/unspaced compound series spellings (`Mega Man`, `Pac Man`, `Super Mario`).
  t = t.replace(/mega\s+man/g, 'megaman');
  t = t.replace(/pac\s+man/g, 'pacman');
  t = t.replace(/super\s+mario/g, 'supermario');

  // Remove publisher prefixes/suffixes (preserving differentiating franchise nouns such as "lego" and "the hedgehog")
  // Safe regex boundary: finite table of box-art publisher/creator banner names stripped prior to core title normalization.
  t = t.replace(
    /\b(disney|sega|nintendo|sony|microsoft|capcom|konami|namco|square enix|square|enix|atari|ubisoft|ea|marvel|sid meiers?|tom clancys?|nickelodeon|lara croft)s?\b/gi,
    '',
  );

  // Normalize common special disc descriptors to "bonus disc"
  // Safe regex boundary: normalizes Japanese/English special bonus-disc descriptor adjectives.
  t = t.replace(/\b(tokusei|kakuchou|special)\s+disc\b/gi, 'bonus disc');

  // Normalize diacritics
  // Safe regex boundary: strips Unicode NFD combining diacritic marks.
  t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // Strip non-alphanumeric characters but keep spaces for word splitting
  // Safe regex boundary: strips punctuation before stop-word and trailing platform filtering.
  t = t.replace(/[^a-z0-9\s]/g, ' ');

  // Filter out trailing platform suffixes from database titles (e.g. "Plants vs. Zombies DS" -> "Plants vs. Zombies")
  // Safe regex boundary: finite set of short platform abbreviations appended to catalog titles.
  t = t.replace(
    /\b(ds|gba|gbc|n64|nes|snes|ps3|ps2|ps1|wii|xbox|3ds)\b$/gi,
    '',
  );

  // Filter out common articles and prepositions
  // Safe regex boundary: closed English stop-word set (articles/prepositions) stripped in fuzzy title normalization.
  t = t.replace(
    /\b(the|a|an|and|in|of|for|with|on|at|to|by|or|from|version|edition)\b/gi,
    '',
  );

  // Split into words, filter empty ones, and join preserving natural order
  // Safe regex boundary: splits normalized title tokens on whitespace and restores Roman-pair separator markers.
  const words = t.split(/\s+/).filter((w) => w.length > 0);
  const cleanTitle = words.join('').replace(/zromsepz/g, '_');

  if (
    !skipAliases &&
    Object.prototype.hasOwnProperty.call(
      HISTORICAL_DAT_TITLE_REDIRECTS,
      cleanTitle,
    )
  ) {
    return HISTORICAL_DAT_TITLE_REDIRECTS[cleanTitle];
  }

  return cleanTitle;
}

/**
 * Evaluates whether a database game title matches a release title.
 * Uses alternative title splitting and various matching strategies:
 * 1. Exact normalized matches.
 * 2. Dash/colon segment splitting for subtitles and acronyms.
 * 3. Middle segment removal (e.g., GTA London Mission Pack).
 * 4. Special parenthetical alignment for Bonus Discs.
 *
 * @param gameTitle The database game title.
 * @param releaseTitle The clean release title from the DAT file (parentheticals stripped).
 * @param rawReleaseName The raw release name from the DAT file (parentheticals intact).
 * @param platformId Optional database platform ID to handle platform-specific title mappings.
 * @returns True if the titles are considered a match, false otherwise.
 */
export function titlesMatch(
  gameTitle: string,
  releaseTitle: string,
  rawReleaseName?: string,
  platformId?: number,
): boolean {
  const gLower = gameTitle.toLowerCase().trim();
  if (platformId === 14 && gLower === 'the amazing spider-man 2') {
    gameTitle = 'spider-man 2';
  } else if (
    Object.prototype.hasOwnProperty.call(
      PRE_SPLIT_HISTORICAL_DAT_REDIRECTS,
      gLower,
    )
  ) {
    gameTitle = PRE_SPLIT_HISTORICAL_DAT_REDIRECTS[gLower];
  }
  const rLower = releaseTitle.toLowerCase().trim();
  if (
    Object.prototype.hasOwnProperty.call(
      PRE_SPLIT_HISTORICAL_DAT_REDIRECTS,
      rLower,
    )
  ) {
    releaseTitle = PRE_SPLIT_HISTORICAL_DAT_REDIRECTS[rLower];
  }

  // Safe regex boundary: splits compound alternative game titles on non-numeric `~` or `/` delimiters.
  const gameAlts = gameTitle
    .split(/(?<!\d)[~/](?!\d)/)
    .map((s) => s.trim())
    .filter(Boolean);

  // If the game title contains alternative delimiters, also include the full unsplit title
  // as a candidate. This is crucial for matching compilation releases (e.g., "Marble Madness / Klax").
  if (gameTitle.includes('/') || gameTitle.includes('~')) {
    gameAlts.push(gameTitle);
  }

  // Safe regex boundary: splits compound alternative release titles on non-numeric `~` or `/` delimiters.
  const releaseAlts = releaseTitle
    .split(/(?<!\d)[~/](?!\d)/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const gAlt of gameAlts) {
    for (const rAlt of releaseAlts) {
      if (matchAlternative(gAlt, rAlt, rawReleaseName)) {
        return true;
      }
    }
  }

  return false;
}

const SEQUEL_WORD_NUMBER_TOKENS = new Set([
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'first',
  'second',
  'third',
  'fourth',
]);

const SEQUEL_ROMAN_NUMERAL_TOKENS = new Set([
  'ii',
  'iii',
  'iv',
  'v',
  'vi',
  'vii',
  'viii',
  'ix',
  'x',
]);

/**
 * Compares a single game alternative title against a single release alternative title.
 *
 * @param gTitle Individual alternative game title.
 * @param rAlt Individual alternative release title.
 * @param rawReleaseName Raw release name (including parentheticals).
 * @returns True if they match, false otherwise.
 */
function matchAlternative(
  gTitle: string,
  rAlt: string,
  rawReleaseName?: string,
): boolean {
  const rawLower = rawReleaseName ? rawReleaseName.toLowerCase() : '';
  const gameLower = gTitle.toLowerCase();
  const isZeldaMQ = gameLower.includes('master quest');

  const gNorm = normalizeTitleForMatching(gTitle);
  const rNorm = normalizeTitleForMatching(rAlt);

  // 1. Sequel / Season number check to prevent matching base games to sequels or vice-versa.
  // Safe regex boundary: checks closed structural multi-in-one compilation patterns (`N games in 1`, `N-in-M`).
  const isCompilation =
    gTitle.includes('/') ||
    gTitle.includes('~') ||
    rAlt.includes('/') ||
    rAlt.includes('~') ||
    /\b\d+\s+games?\s+in\s+/i.test(gTitle) ||
    /\b\d+\s+games?\s+in\s+/i.test(rAlt) ||
    /\b\d+-in-\d+\b/i.test(gTitle) ||
    /\b\d+-in-\d+\b/i.test(rAlt);

  // Determine if the titles matched via an explicit alias mapping where their
  // base, unaliased titles differ. If so, we bypass the sequel check to allow
  // manual reconciliation overrides (e.g. matching SimCopter 64 to SimCopter).
  const baseG = normalizeTitleForMatching(gTitle, true);
  const baseR = normalizeTitleForMatching(rAlt, true);
  const matchedViaAlias = gNorm === rNorm && baseG !== baseR;

  if (!isZeldaMQ && !isCompilation && !matchedViaAlias) {
    const getNumberTokens = (str: string): Set<string> => {
      const tokens = new Set<string>();
      // Normalize hyphenated dimensions like "3-D" or "2-D" to "3d" / "2d" and Roman-list "I & II" -> "1 & II"
      // Safe regex boundary: collapses `<digits>-D` dimension tags and leading Roman `I` before sequential separators prior to token extraction.
      const lower = str
        .toLowerCase()
        .replace(/\b(\d+)-d\b/g, '$1d')
        .replace(
          /\b(i)\s*(?=(?:[,·•.&+\-/]|\band\b)\s*(?:ii|iii|iv|v|vi|vii|viii|ix|x)\b)/g,
          '1 ',
        );
      // Safe regex boundary: extracts standalone ASCII word/number tokens for closed word-number, Roman-numeral, and digit checks.
      const wordOrNumTokens = lower.match(/\b(?:[a-z]+|\d+)\b/g) || [];
      for (const tok of wordOrNumTokens) {
        if (
          SEQUEL_WORD_NUMBER_TOKENS.has(tok) ||
          SEQUEL_ROMAN_NUMERAL_TOKENS.has(tok) ||
          // Safe regex boundary: matches pure numeric sequel/year token (`^\d+$`) extracted above.
          /^\d+$/.test(tok)
        ) {
          tokens.add(tok);
        }
      }
      return tokens;
    };

    const canonicalNumber = (token: string): string => {
      const map: Record<string, string> = {
        one: '1',
        first: '1',
        two: '2',
        second: '2',
        ii: '2',
        three: '3',
        third: '3',
        iii: '3',
        four: '4',
        fourth: '4',
        iv: '4',
        five: '5',
        v: '5',
        six: '6',
        vi: '6',
        seven: '7',
        vii: '7',
        eight: '8',
        viii: '8',
        nine: '9',
        ix: '9',
        ten: '10',
        x: '10',
      };
      return map[token] || token;
    };

    const gameNums = new Set(
      Array.from(getNumberTokens(gTitle)).map(canonicalNumber),
    );
    const releaseNums = new Set(
      Array.from(getNumberTokens(rAlt)).map(canonicalNumber),
    );

    // Determine the highest sequel/season number >= 2 present in either title.
    // Since we bypass the sequel check for explicit aliases, we can safely check
    // all numeric indicators (including platform numbers like 64 or years like 1969/2005)
    // to block incorrect base-to-sequel or base-to-expansion matching.
    const allNums = new Set([...gameNums, ...releaseNums]);
    const sequelNums = Array.from(allNums).filter((n) => {
      const parsed = parseInt(n, 10);
      return !isNaN(parsed) && parsed >= 2;
    });

    for (const seqNum of sequelNums) {
      const gameHas = gameNums.has(seqNum);
      const releaseHas = releaseNums.has(seqNum);
      if (gameHas !== releaseHas) {
        return false; // Mismatch on a sequel/season number
      }
    }
  }

  // Safe regex boundary: strips explicit trailing physical "- Bonus Content Disc" suffix from comparison candidate.
  const rWithoutBonusDiscRole = rAlt
    .replace(/\s+-\s+bonus\s+content\s+disc$/i, '')
    .trim();
  const rWithoutBonusDiscNorm =
    rWithoutBonusDiscRole !== rAlt
      ? normalizeTitleForMatching(rWithoutBonusDiscRole)
      : rNorm;

  // 2. Enforce boundary check to prevent matching a standalone Bonus Disc, Tutorial Disc,
  // Standalone Add-on Pack, or Expansion Kit to a main game (or vice versa).
  // Parenthetical `(Bonus Disc)`, `(Bonus DVD)`, `(Bonus Content Disc)`, or `(Un CD Bonus)`
  // on a matching base title ARE allowed (for 2-disc Limited/Collector's Editions), whereas
  // standalone-title bonus discs (e.g. "Pokemon Colosseum Bonus Disc") and standalone
  // add-on/pre-order/tutorial packs are blocked.
  if (!isZeldaMQ && !matchedViaAlias) {
    const rBaseLower = rAlt.toLowerCase();
    const hasStandaloneBonusTitle = (str: string): boolean =>
      str.includes('bonus disc') ||
      (str.includes('bonus') && str.includes('disc')) ||
      str.includes('tokusei disc') ||
      str.includes('kakuchou disc');

    const isAddOnOrPromoPack = (str: string): boolean =>
      str.includes('pre-order bonus') ||
      str.includes('tokusei disc') ||
      str.includes('kakuchou disc') ||
      str.includes('tutorial disc') ||
      str.includes('(tutorial)') ||
      str.includes('add-on pack') ||
      str.includes('add-on content pack') ||
      str.includes('add-on doppelpack') ||
      str.includes('pack de expansion') ||
      str.includes('extension de jeu') ||
      str.includes('expansion kit');

    const gameIsBonusEntry = hasStandaloneBonusTitle(gameLower);
    const relFullLower = rawLower || rBaseLower;
    const isExactEditionBonusContentMatch =
      !gameIsBonusEntry &&
      rWithoutBonusDiscRole !== rAlt &&
      gNorm === rWithoutBonusDiscNorm;

    if (gameIsBonusEntry) {
      // A standalone Bonus Disc game entry (e.g. "Pokémon Colosseum Bonus Disc") must only match a Bonus/Tokusei/Kakuchou disc release
      if (!hasStandaloneBonusTitle(relFullLower)) {
        return false;
      }
    } else if (!isExactEditionBonusContentMatch) {
      // A standard game entry must not match standalone-title bonus discs (e.g. "Pokemon Colosseum Bonus Disc" or "Pokemon Colosseum (USA) (Bonus Disc)") or add-on/promo packs
      if (
        hasStandaloneBonusTitle(rBaseLower) ||
        (relFullLower.includes('pokemon colosseum') &&
          hasStandaloneBonusTitle(relFullLower)) ||
        isAddOnOrPromoPack(relFullLower)
      ) {
        return false;
      }
    }
  }

  // Strategy 1: Exact match on normalized strings (including Japanese ou/ō romanization equivalence
  // and trailing physical Bonus Content Disc role suffixes when the edition itself matches).
  if (
    gNorm === rNorm ||
    gNorm === rWithoutBonusDiscNorm ||
    (gNorm.length >= 6 &&
      rNorm.length >= 6 &&
      // Safe regex boundary: normalizes Commonwealth/American `"ou"` -> `"o"` vowel spelling (`Colour` vs `Color`).
      gNorm.replace(/ou/g, 'o') === rNorm.replace(/ou/g, 'o'))
  ) {
    return true;
  }

  // Do not allow parenthetical bonus discs to fuzzy-match a different base title via dash/colon splitting
  if (
    !isZeldaMQ &&
    // Safe regex boundary: rejects mismatched standalone optical bonus disc (`Bonus Disc`/`DVD`/`CD`) when base game has no `bonus` word.
    /\bbonus\s+(?:disc|dvd|cd)\b/i.test(rawLower) &&
    // Safe regex boundary: checks whether base game title itself contains the word `bonus`.
    !/\bbonus\b/i.test(gameLower)
  ) {
    return false;
  }

  // Exclude Metal Gear Solid - Special Missions or VR Missions from matching base Metal Gear Solid
  if (
    gNorm === 'metalgearsolid' &&
    (rNorm.includes('specialmissions') || rNorm.includes('vrmissions'))
  ) {
    return false;
  }

  // Strategy 2: Dash/colon segmentation split for subtitles/acronyms
  // Checks segments of both release and game titles to allow base/subtitle matches in either direction.
  // We use space-dash-space (\s+-\s+) or colon (:) to split, avoiding breaking hyphens inside words (e.g. "All-Stars" or "358-2").
  // e.g. "Tomb Raider II - Starring Lara Croft" -> matches game "Tomb Raider II"
  // e.g. "Super Mario All-Stars: Limited Edition" -> matches release "Super Mario All-Stars"
  // e.g. "Assassin's Creed Chronicles: Trilogy Pack" -> matches release "Assassin's Creed Chronicles"
  // Safe regex boundary: splits release title on spaced-dash or colon subtitle boundaries without breaking hyphenated words.
  const rSegments = rAlt
    .split(/(?:\s+-\s+|:)/)
    .map((s) => s.trim())
    .filter(Boolean);
  const rSegmentNorms = rSegments.map((s) => normalizeTitleForMatching(s));

  // Safe regex boundary: splits game title on spaced-dash or colon subtitle boundaries without breaking hyphenated words.
  const gSegments = gTitle
    .split(/(?:\s+-\s+|:)/)
    .map((s) => s.trim())
    .filter(Boolean);
  const gSegmentNorms = gSegments.map((s) => normalizeTitleForMatching(s));

  const GENERIC_DESCRIPTOR_NORMS = new Set(['pack', 'bundle', 'game']);

  const isAcronymOf = (acronym: string, fullTitle: string): boolean => {
    // Safe regex boundary: strips non-alphanumerics to test 2..6 char box-art acronym prefixes (e.g. `JSRF`).
    const cleanAcro = acronym.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    if (cleanAcro.length < 2 || cleanAcro.length > 6) return false;
    // Safe regex boundary: extracts whitespace-delimited words from full title to compare leading initials.
    const words = fullTitle.split(/\s+/).filter(Boolean);
    const initials = words.map((w) => w[0].toLowerCase()).join('');
    return initials === cleanAcro || initials.startsWith(cleanAcro);
  };

  // Only match non-edition structural box-art taglines, volume indicators, and acronym prefixes.
  // Never swallow edition/expansion segments onto base games via generic string matching.
  const isBoxArtFramingOrAcronymSegment = (
    segment: string,
    fullTitle?: string,
  ): boolean => {
    const norm = normalizeTitleForMatching(segment);
    if (!norm) return true;
    const lower = segment.toLowerCase().trim();
    if (fullTitle && isAcronymOf(segment, fullTitle)) {
      return true;
    }
    // Safe regex boundary: matches closed non-edition box-art tagline/volume prefixes (`Starring ...`, `N games in 1`, `Vol. N`, `Trilogy Pack`).
    return /^(?:starring\s+.*|\d+\s+games\s+in\s+.*|vol(?:ume)?\s*\d+|trilogy\s+pack)$/i.test(
      lower,
    );
  };

  // Non-edition framing match (e.g., "JSRF - Jet Set Radio Future", "Tomb Raider II - Starring Lara Croft")
  if (
    !GENERIC_DESCRIPTOR_NORMS.has(gNorm) &&
    gNorm.length >= 4 &&
    rSegmentNorms.includes(gNorm)
  ) {
    const unMatchedSegments = rSegments.filter(
      (s) => normalizeTitleForMatching(s) !== gNorm,
    );
    if (
      unMatchedSegments.every((s) => isBoxArtFramingOrAcronymSegment(s, gTitle))
    ) {
      return true;
    }
  }

  // Strategy 2.5: Swapped segments matching (e.g. "Super Mario World: Super Mario Advance 2" vs "Super Mario Advance 2 - Super Mario World")
  // If both titles split into multiple segments, they match if they contain the exact same set of normalized segments in any order.
  if (gSegmentNorms.length > 1 && rSegmentNorms.length > 1) {
    const gSet = new Set(gSegmentNorms);
    const rSet = new Set(rSegmentNorms);
    if (gSet.size === rSet.size && Array.from(gSet).every((s) => rSet.has(s))) {
      return true;
    }
  }

  // Strategy 3: Middle segment removal
  // e.g. "Grand Theft Auto - Mission Pack 1 - London 1969" -> matches "Grand Theft Auto: London 1969"
  // Safe regex boundary: splits release title on spaced-dash segments to compare outer head+tail segments.
  const segments = rAlt
    .split(/\s+-\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length > 2) {
    const endsStr = segments[0] + ' ' + segments[segments.length - 1];
    const endsNorm = normalizeTitleForMatching(endsStr);
    if (gNorm === endsNorm) {
      return true;
    }
  }

  // Strategy 4: Parenthetical inclusion checks (specifically for Bonus Discs/Special Discs)
  if (rawReleaseName) {
    const isSpecialDisc =
      rawLower.includes('bonus disc') ||
      rawLower.includes('tokusei disc') ||
      rawLower.includes('kakuchou disc');

    if (isSpecialDisc) {
      if (
        gTitle.toLowerCase().includes('bonus disc') ||
        gTitle.toLowerCase().includes('bonus')
      ) {
        // Strip clean regional codes to expose clean descriptor name
        const releaseWithBonus = cleanRawRegionCodes(rawLower);
        const rBonusNorm = normalizeTitleForMatching(releaseWithBonus);
        if (gNorm === rBonusNorm) {
          return true;
        }
      }
    }
  }

  return false;
}

export interface GameReleaseMatchOptions {
  /** True when the game itself is a multi-game compilation or bundle (allows matching compilation aliases). */
  isCompilationGame?: boolean;
  /** Optional predicate checking if another game on the same platform owns a candidate alias verbatim. */
  isTitleOwnedByOtherGame?: (candidateTitle: string) => boolean;
}

export interface AlternativeMatchResult {
  matched: boolean;
  matchedTitle: string | null;
  viaAlternative: boolean;
}

/**
 * Resolves whether a database game matches a canonical release using its primary title
 * or an eligible IGDB regional `alternative_names` entry, returning the exact matched string
 * so downstream sequel-parity guards compare against the matched regional alias rather than
 * rejecting legitimate cross-language numberings (e.g. Dynasty Warriors 4 == Shin Sangoku Musou 3).
 */
export function findMatchingReleaseTitleWithAlternatives(
  gameTitle: string,
  releaseTitle: string,
  rawReleaseName?: string,
  platformId?: number,
  alternativeNames?: Array<{ name: string; comment?: string }>,
  releaseRegion?: string | null,
  options?: GameReleaseMatchOptions,
): AlternativeMatchResult {
  if (titlesMatch(gameTitle, releaseTitle, rawReleaseName, platformId)) {
    return { matched: true, matchedTitle: gameTitle, viaAlternative: false };
  }

  if (!alternativeNames || alternativeNames.length === 0) {
    return { matched: false, matchedTitle: null, viaAlternative: false };
  }

  const effectiveRegion =
    `${releaseRegion || ''} ${rawReleaseName || ''}`.toLowerCase();
  // Safe regex boundary: closed regional keywords identifying Japanese releases for alternate-name gating.
  const isJapanRelease = /\b(japan|jp|jpn|asia|world)\b/i.test(effectiveRegion);
  // Safe regex boundary: closed North American country/region tokens for alternate-name gating.
  const isNorthAmericaRelease =
    /\b(usa|us|na|north america|canada|mexico|world)\b/i.test(effectiveRegion);
  // Safe regex boundary: closed Australian country/region tokens for alternate-name gating.
  const isAustraliaRelease = /\b(australia|au|pal|world)\b/i.test(
    effectiveRegion,
  );
  // Safe regex boundary: closed European country/region tokens for regional alternate-name gating.
  const isEuropeRelease =
    /\b(europe|eu|eur|uk|pal|australia|germany|france|spain|italy|netherlands|sweden|scandinavia|world)\b/i.test(
      effectiveRegion,
    );
  // Safe regex boundary: closed Russian/CIS regional tokens for alternate-name gating.
  const isRussiaRelease = /\b(russia|russian|ru|cis)\b/i.test(effectiveRegion);
  // Safe regex boundary: closed Chinese/Taiwan/HK regional tokens for alternate-name gating.
  const isChinaRelease =
    /\b(china|chinese|taiwan|hong kong|asia|world)\b/i.test(effectiveRegion);
  // Safe regex boundary: closed Korean regional tokens for alternate-name gating.
  const isKoreaRelease = /\b(korea|korean|kor|asia|world)\b/i.test(
    effectiveRegion,
  );

  const gLower = gameTitle.toLowerCase().trim();
  // Safe regex boundary: Unicode property class matching non-Latin writing scripts for regional alternate-name matching.
  const NON_LATIN_SCRIPT_REGEX =
    /[\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Thai}]/u;
  const releaseHasNonLatin =
    NON_LATIN_SCRIPT_REGEX.test(releaseTitle) ||
    (rawReleaseName ? NON_LATIN_SCRIPT_REGEX.test(rawReleaseName) : false);

  for (const alt of alternativeNames) {
    if (!alt?.name) continue;
    const altName = alt.name.trim();

    // Require at least 4 Latin alphanumeric characters to avoid matching CJK-only strings or short acronyms (e.g. "RE2", "DQ3")
    // Safe regex boundary: retains ASCII alphanumerics only to measure Latin character length.
    const alphaNum = altName.replace(/[^a-zA-Z0-9]/g, '');
    if (alphaNum.length < 4) continue;

    const commentLower = (alt.comment || '').toLowerCase();
    if (
      commentLower.includes('acronym') ||
      commentLower.includes('working title')
    ) {
      continue;
    }
    if (commentLower.includes('abbreviation')) {
      // Allow descriptive multi-word abbreviations (e.g. "Runner 2: Future Legend of Rhythm Alien")
      // while still rejecting terse tokens like "KOF 98" or "BTTF 2".
      // Safe regex boundary: splits whitespace-delimited words to count abbreviation alias word length.
      const altWordCount = altName.split(/\s+/).filter(Boolean).length;
      if (altWordCount < 3) {
        continue;
      }
    }

    // Compilation-alias ownership guard (C4c): non-compilation standalone games cannot match
    // via an IGDB alternate name onto a structural compilation or another game's verbatim title on the same platform.
    if (!options?.isCompilationGame) {
      if (
        isStructuralCompilationOrBundle({
          title: altName,
          platform_id: platformId,
        }) ||
        options?.isTitleOwnedByOtherGame?.(altName)
      ) {
        continue;
      }
    }

    // Special guard: "Super Mario Bros.: The Lost Levels" has Japanese title "Super Mario Bros. 2",
    // which must NEVER match the Western NES cartridge "Super Mario Bros. 2 (USA)".
    if (
      gLower.includes('lost levels') &&
      normalizeTitleForMatching(altName) === 'supermariobros2'
    ) {
      if (platformId !== 54 || !isJapanRelease) {
        continue;
      }
    }

    const isJapaneseComment =
      commentLower.includes('japanese') || commentLower.includes('japan');
    const isNorthAmericanComment =
      commentLower.includes('north america') ||
      commentLower.includes('american') ||
      // Safe regex boundary: matches closed IGDB alternate-name US title qualifier comments.
      /\busa?\s+title\b/.test(commentLower);
    const isAustralianComment =
      commentLower.includes('australian') || commentLower.includes('australia');
    const isEuropeanComment =
      commentLower.includes('europe') ||
      commentLower.includes('pal') ||
      commentLower.includes('uk') ||
      commentLower.includes('german') ||
      commentLower.includes('french') ||
      commentLower.includes('spanish') ||
      commentLower.includes('italian');
    const isRussianComment =
      commentLower.includes('russian') || commentLower.includes('russia');
    const isChineseComment =
      commentLower.includes('chinese') ||
      commentLower.includes('china') ||
      commentLower.includes('taiwan') ||
      commentLower.includes('hong kong');
    const isKoreanComment =
      commentLower.includes('korean') || commentLower.includes('korea');

    if (isJapaneseComment && !isJapanRelease) {
      continue;
    }
    if (isNorthAmericanComment && !isNorthAmericaRelease) {
      continue;
    }
    if (isAustralianComment && !isAustraliaRelease && !isEuropeRelease) {
      continue;
    }
    if (isEuropeanComment && !isEuropeRelease) {
      continue;
    }
    if (isRussianComment && !isRussiaRelease) {
      continue;
    }
    if (isChineseComment && !isChinaRelease) {
      continue;
    }
    if (isKoreanComment && !isKoreaRelease) {
      continue;
    }

    // Non-Latin Subtitle Stripping Guard:
    // If an alternative name contains non-Latin scripts (Cyrillic, CJK, etc.) but the release contains
    // no non-Latin characters, normalizer would strip the non-Latin subtitle/segment and collapse it into
    // a base franchise title (e.g. "Tomb Raider: Последнее откровение" -> "tombraider").
    if (NON_LATIN_SCRIPT_REGEX.test(altName) && !releaseHasNonLatin) {
      continue;
    }

    if (titlesMatch(altName, releaseTitle, rawReleaseName, platformId)) {
      return { matched: true, matchedTitle: altName, viaAlternative: true };
    }
  }

  return { matched: false, matchedTitle: null, viaAlternative: false };
}

/**
 * Evaluates whether a game matches a release title using either its primary title
 * or its IGDB regional `alternative_names` (e.g. "Biohazard" for "Resident Evil",
 * "Hoshi no Kirby" for "Kirby", "Dragon Quest" for "Dragon Warrior",
 * "Doubutsu no Mori" for "Animal Crossing").
 *
 * Enforces regional compatibility so Japanese-specific alternate titles only match
 * Japanese/Asian/World releases and never collide with Western releases of different games.
 */
export function gameMatchesReleaseWithAlternatives(
  gameTitle: string,
  releaseTitle: string,
  rawReleaseName?: string,
  platformId?: number,
  alternativeNames?: Array<{ name: string; comment?: string }>,
  releaseRegion?: string | null,
  options?: GameReleaseMatchOptions,
): boolean {
  return findMatchingReleaseTitleWithAlternatives(
    gameTitle,
    releaseTitle,
    rawReleaseName,
    platformId,
    alternativeNames,
    releaseRegion,
    options,
  ).matched;
}

/**
 * Parses numeric IGDB `game_type` (`3` = Bundle / Compilation) from a persisted
 * `games.metadata_json` blob without trusting brittle title substring matching.
 */
export function parseMetadataGameType(
  metadataJson: string | Record<string, unknown> | null | undefined,
): number | null {
  if (!metadataJson) return null;
  try {
    const parsed =
      typeof metadataJson === 'string'
        ? (JSON.parse(metadataJson) as Record<string, unknown>)
        : metadataJson;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const gt = parsed['game_type'];
      if (typeof gt === 'number' && Number.isFinite(gt)) return gt;
      if (typeof gt === 'string' && gt.trim()) {
        const n = Number(gt);
        if (Number.isFinite(n)) return n;
      }
    }
  } catch {
    // Ignore malformed metadata JSON
  }
  return null;
}

/**
 * Returns true when `metadata_json` persists two or more resolved `constituent_games`
 * (used for unlinked multi-game combo cartridges and curated multi-game boxes).
 */
export function hasMetadataConstituentGames(
  metadataJson: string | Record<string, unknown> | null | undefined,
): boolean {
  if (!metadataJson) return false;
  try {
    const parsed =
      typeof metadataJson === 'string'
        ? (JSON.parse(metadataJson) as Record<string, unknown>)
        : metadataJson;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const constituents = parsed['constituent_games'];
      return Array.isArray(constituents) && constituents.length >= 2;
    }
  } catch {
    // Ignore malformed metadata JSON
  }
  return false;
}

/**
 * Returns true when `metadata_json` persists a `version_parent_igdb_id` or raw
 * `igdb_version_parent_id` marker (meaning IGDB attaches a `version_parent` single-game
 * base entry, e.g. GOTY / Complete / DLC editions that IGDB tags `game_type = 3`).
 */
export function hasMetadataVersionParent(
  metadataJson: string | Record<string, unknown> | null | undefined,
): boolean {
  if (!metadataJson) return false;
  try {
    const parsed =
      typeof metadataJson === 'string'
        ? (JSON.parse(metadataJson) as Record<string, unknown>)
        : metadataJson;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const vp =
        parsed['version_parent_igdb_id'] ?? parsed['igdb_version_parent_id'];
      return typeof vp === 'number' && Number.isFinite(vp) && vp > 0;
    }
  } catch {
    // Ignore malformed metadata JSON
  }
  return false;
}

export interface StructuralCompilationInput {
  title?: string | null;
  platform_id?: number | null;
  igdb_id?: number | null;
  igdb_game_type?: number | null;
  version_parent_igdb_id?: number | null;
  bundle_parent_id?: number | null;
  metadata_json?: string | Record<string, unknown> | null;
  hasStandaloneGame?: (candidateTitle: string) => boolean;
}

/**
 * Identifies multi-game compilation packs, bundles, or dual-game cartridges using
 * structural/relational metadata (`bundle_parent_id`, IGDB `game_type === 3` without a
 * single-game `version_parent`, persisted `constituent_games`), or grammatical multi-game
 * delimiter parsing when no IGDB `game_type` disagrees — never brittle keyword substrings
 * like `+`, `Essentials`, `Classics`, or `Saga`.
 */
export function isStructuralCompilationOrBundle(
  input: StructuralCompilationInput,
): boolean {
  if (input.bundle_parent_id != null) return true;
  if (hasMetadataConstituentGames(input.metadata_json)) return true;
  const gameType =
    input.igdb_game_type ?? parseMetadataGameType(input.metadata_json);
  const hasVersionParent =
    (input.version_parent_igdb_id != null &&
      input.version_parent_igdb_id > 0) ||
    hasMetadataVersionParent(input.metadata_json);
  if (gameType === 3 && !hasVersionParent) return true;
  if (gameType != null) return false;
  if (
    (input.igdb_id == null || input.igdb_id <= 0 || input.hasStandaloneGame) &&
    input.title
  ) {
    return (
      parseComboCartConstituentTitles(
        input.title,
        input.hasStandaloneGame
          ? { hasStandaloneGame: input.hasStandaloneGame }
          : {},
      ).length >= 2
    );
  }
  return false;
}

/**
 * Removes standard regional identifiers in parentheses from a raw release string.
 *
 * @param str The raw release name in lowercase.
 * @returns The string with standard regional parentheses removed.
 */
function cleanRawRegionCodes(str: string): string {
  // Safe regex boundary: strips closed No-Intro/Redump lowercased parenthetical region/language codes during normalization.
  return str
    .replace(
      /\((usa|europe|japan|germany|france|australia|italy|spain|canada|korea|world|uk|brazil|asia|en|fr|de|es|it|ja|nl)\)/g,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

// Safe regex boundary: strips anchored boutique storefront catalog prefixes, merchant add-on
// suffixes, trailing inverted catalog articles, and bracketed packaging/condition tags during
// text normalization rather than asserting entity or compilation identity.
const BOUTIQUE_CATALOG_PREFIX_RE =
  /^(?:(?:(?:Nintendo\s+)?Switch(?:\s*2)?|PS[1-5]|PlayStation\s*[1-5]|PS\s*Vita|Vita|3DS|Wii\s*U)\s+)?(?:LRG|SRG|SLG|RAG|FPG|PEG|Strictly Limited(?:\s+Games)?|Limited Run(?:\s+Games)?|Super Rare(?:\s+Games)?|Red Art(?:\s+Games)?|Special Reserve(?:\s+Games)?|Premium Edition(?:\s+Games)?(?:\s+Series\s+\d+)?)\s*#?\s*\d+(?:\s*(?:&|and|\/|-)\s*#?\s*\d+)?\s*[:-]?\s*/i;

/**
 * Strips leading boutique store catalog prefixes (e.g. "LRG #500: ",
 * "Limited Run #273: ", "SRG #120: ", "Limited Run #336 & #337: ").
 */
export function stripBoutiqueCatalogPrefix(
  title: string,
  options: { stripPreOrderPrefix?: boolean } = {},
): string {
  if (!title) return '';
  let out = title;
  if (options.stripPreOrderPrefix) {
    // Safe regex boundary: strips leading `[Pre-Order]:` storefront banner tag.
    out = out.replace(/^\[?\s*pre-?order\s*\]?\s*[:-]?\s*/i, '');
  }
  // Safe regex boundary: strips anchored boutique backer tag (`BACKERS - DE#...`) and publisher catalog prefix.
  return out
    .replace(/^BACKERS\s*[-:]\s*DE#\d+\s*[-:]?\s*/i, '')
    .replace(BOUTIQUE_CATALOG_PREFIX_RE, '')
    .trim();
}

const LGN_PIPE_PLATFORM_TOKEN =
  '(?:(?:Nintendo\\s+)?Switch(?:\\s+2)?|NSW2?|PlayStation\\s*[1-5]|PS[1-5]|PlayStation\\s*Vita|PS\\s*Vita|PSVR2?|Xbox\\s+Series\\s+[XS](?:[|/]S)?|Xbox\\s+One|3DS)';

// Safe regex boundary: composes closed news-feed pipe-delimited trailing platform list (`| PlayStation 5, Xbox Series X|S`).
const LGN_PIPE_PLATFORM_TRAILER_RE = new RegExp(
  `\\s*\\|(?:\\s*,|\\s*\\/|\\s*&|\\s+and\\b|\\s+)*(?:${LGN_PIPE_PLATFORM_TOKEN})(?:\\s*,|\\s*\\/|\\s*&|\\s+and\\b|\\s+|${LGN_PIPE_PLATFORM_TOKEN})*$`,
  'i',
);

/**
 * Strips trailing pipe-delimited platform lists emitted in news headlines
 * (e.g. "Game | PlayStation 5, , Xbox Series X|S") without stripping legitimate
 * multi-game bundle separators like "Game A | Game B".
 */
export function stripLgnPlatformPipeTrailer(title: string): string {
  if (!title) return '';
  // Safe regex boundary: strips precompiled pipe-platform trailer and dangling trailing pipe/whitespace.
  return title
    .replace(LGN_PIPE_PLATFORM_TRAILER_RE, '')
    .replace(/\s*\|\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildTrailingPlatformPattern(bareSwitchPattern: string): string {
  return `(?:(?:\\((?:PS[1-5]|PSV|PSVR2?|XB1|XSX|NSW2?)\\)\\s*)?(?:Sony\\s+PlayStation\\s*VR2?|PlayStation\\s*VR2|PSVR2|PlayStation\\s*VR|PSVR|Play(?:Station|sation)\\s*[12345]|PS[12345]|PlayStation\\s*Vita|PS\\s*Vita|Vita|PlayStation\\s*Portable|PSP|New\\s+(?:Nintendo\\s+)?3DS(?:\\s*(?:&|and|/|,)\\s*(?:New\\s+)?2DS)?(?:\\s+Systems)?|Nintendo\\s*Switch\\s*2?|${bareSwitchPattern}|NSW2?|Nintendo\\s*3DS|3DS|Nintendo\\s*DS|NDS|DS|Wii\\s*U|Nintendo\\s*Wii|Wii|Game\\s*Boy\\s*Color|GBC|Game\\s*Boy\\s*Advance|GBA|Xbox\\s*Serie[sx]\\s*[XS](?:\\|[XS])?|XSX|Xbox\\s*One|XB1|Xbox\\s*360|Sega\\s*Dreamcast|Dreamcast))`;
}

const RETAIL_TRAILING_PLATFORM_PATTERN =
  buildTrailingPlatformPattern('Switch\\s*2?');
// Protects legitimate game titles ending in "Switch" (`Double Switch`, `Block & Switch`) from bare suffix stripping while keeping explicit Switch 2 / Nintendo Switch and delimited trailers intact.
const RETAIL_BARE_PLATFORM_PATTERN = buildTrailingPlatformPattern(
  '(?:Switch\\s*2|(?<!\\b(?:Double|Kill|Block\\s*(?:&|and)|Bait\\s*(?:&|and)|Flip\\s+the|Gravity|Hyper|Mind|Time|Color|Light|For)\\s)Switch)',
);

// Safe regex boundary: precompiled delimited trailing hardware platform stripper from closed platform list.
const RETAIL_DELIMITED_PLATFORM_TRAILER_RE = new RegExp(
  `(?:\\s*[-–—]\\s*|\\s+for\\s+(?:the\\s+)?)${RETAIL_TRAILING_PLATFORM_PATTERN}(?:\\s*(?:,|\\/|\\||&|\\band\\b)\\s*${RETAIL_TRAILING_PLATFORM_PATTERN})*\\s*$`,
  'i',
);
// Safe regex boundary: precompiled `[Platform]` bracketed trailing hardware stripper from closed platform list.
const RETAIL_BRACKET_PLATFORM_TRAILER_RE = new RegExp(
  `\\s*\\[${RETAIL_TRAILING_PLATFORM_PATTERN}\\]\\s*$`,
  'i',
);
// Safe regex boundary: precompiled `(Platform)` parenthesized trailing hardware stripper from closed platform list.
const RETAIL_PAREN_PLATFORM_TRAILER_RE = new RegExp(
  `\\s*\\(${RETAIL_TRAILING_PLATFORM_PATTERN}\\)\\s*$`,
  'i',
);
// Safe regex boundary: precompiled un-delimited trailing hardware platform stripper using bare-Switch protection pattern.
const RETAIL_BARE_PLATFORM_TRAILER_RE = new RegExp(
  `^(.{3,}?)\\s+${RETAIL_BARE_PLATFORM_PATTERN}$`,
  'i',
);

// Safe regex boundary: matches publisher budget/reprint line `- Pocket <Name> Series` suffix.
const TRAILING_POCKET_SERIES_RE = /\s*[-–—]\s*Pocket\s+[A-Za-z]+\s+Series\s*$/i;

// Safe regex boundary: matches storefront physical merch add-on bundles (`+ Artbook`, `Plushie Bundle`, `(w/ poster)`) attached to single games.
const RETAIL_MERCH_ADDON_SUFFIX_RE =
  /\s*(?:\+\s*(?:store\s+exclusive|exclusive\s+key\s+art|vinyl|soundtrack|ost|art\s*book|enamel\s+pin|pin\s+set|slipcover|poster|plush(?:ie)?)\b.*|\(\s*(?:with\s+exclusive\b|(?:with|w\/)\s+(?:art\s*book|poster|soundtrack|ost|keyring|keychain|cards?|pins?|slipcover|stickers?)\b)[^)]*\)|\s+(?:(?:collector['’]?s?\s+edition\s+)?plushie|special\s+book|book|yunomi\s+cup\s+(?:ce|le)|nendoroid\s+(?:doll|figure|petit|plus|pin)\s*(?:ce|le)?)\s+bundle\b.*)$/i;

/**
 * Strips single-game storefront merchandise add-ons (e.g. "+ Store Exclusive Key Art Stand",
 * "(With Exclusive MTG FF Promo Card)", "Plushie Bundle", "Book Bundle") without rejecting
 * the underlying physical release so it matches and verifies the base game cleanly.
 */
export function stripMerchAddonSuffix(title: string): string {
  if (!title) return '';
  let out = title.trim();
  for (let i = 0; i < 3; i++) {
    const next = out.replace(RETAIL_MERCH_ADDON_SUFFIX_RE, '').trim();
    if (next === out) break;
    out = next;
  }
  // Safe regex boundary: collapses whitespace runs after excising merch add-on suffix.
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Moves a trailing inverted English article (", The", ", A", ", An") to the front
 * so downstream edition extraction and IGDB lookup see natural word order.
 */
// Safe regex boundary: closed grammatical set of trailing inverted library catalog articles (`", The"`, `", Le"`, etc.).
const INVERTED_ARTICLE_RE =
  /^(.{3,}?),\s+(The|A|An|Le|La|Les|L'|El|Los|Las|Un|Una|Der|Die|Das|Ein|Eine|Il|Lo|Gli)\s*$/i;

/**
 * Moves a trailing inverted catalog article (", The", ", A", ", An", ", Le", ", La",
 * ", El", ", Der", etc.) to the front so edition extraction and IGDB lookup see natural word order.
 */
export function normalizeInvertedArticle(title: string): string {
  const trimmed = (title || '').trim();
  const match = trimmed.match(INVERTED_ARTICLE_RE);
  if (!match) return trimmed;
  const stem = match[1].trim();
  const article = match[2];
  return article.endsWith("'") ? `${article}${stem}` : `${article} ${stem}`;
}

/**
 * Closed set of region, compatibility, condition, and packaging-banner bracketed tags
 * safe to strip immediately in Candidate 1 while preserving real bracketed titles
 * (`UNDER NIGHT IN-BIRTH II [Sys:Celes]`, `D+Vine[Luv]`).
 */
// Safe regex boundary: closed storefront shipping/condition/region/compatibility metadata tokens inside balanced brackets.
const METADATA_BRACKET_INNER_RE =
  /\b(?:free\s*shipping|coming\s+soon|play\s+exclusives?|pre-?order|pre-?owned|used|new|sealed|cib|loose|disc\s+only|import|jpim|multi-?lan(?:g|guage|ugage)?|multi-?region|english|no\s+english|plays\s+in\s+english|bilingual|usa|us|can|esrb?|pegi|pal|eur(?:ope)?|jpn|japan|asia(?:n)?|mse|uae|eu\/na|eu\/us|asim|standard(?:\s+edition)?|retail(?:\s+version|\s+edition)?|extra(?:\s+elite)?\s+edition|limited(?:\s+edition)?|collector'?s?\s+edition|special\s+edition|deluxe\s+edition|retro\s+edition|steelbook|exclusive|backorder|eta\b|only\s+ships|only\s+works|compatible\s+with|requires|cart\s+revision|cart\s+type|game-key\s+card|physical\s+cart|version|unboxing|limited\s+run|lrg|srg|slg|lgn|limited\s+game\s+news|vgny|strictly\s+limited|super\s+rare|red\s+art|special\s+reserve|premium\s+edition|iam8bit|fangamer|play-asia|ps[1-5]|psv|psvr2?|xb1|xsx|nsw2?|switch(?:\s*2)?(?:\s+physical)?|3ds|nds|wii\s*u?|xbox|vita)\b/i;

// Safe regex boundary: closed trailing retail condition/region/edition storefront tags at end of title (including Game Over typo `IMPOROT` and `NEW/SEALED`).
const TRAILING_STORE_TAG_RE =
  /\s*(?:[,:\-–—]\s*(?:pal(?:\s+imporo?t)?|eur(?:ope)?(?:\s+imporo?t)?|uk(?:\s+imporo?t)?|jpn?(?:\s+imporo?t)?|japan(?:ese)?\s+imporo?t|asia(?:n)?(?:\s+(?:english|imporo?t))?|imporo?t|online\s+only|new\s*\/\s*sealed|brand\s+new(?:\s*(?:&|and)\s*sealed)?|factory\s+sealed|new|used|pre-?owned|cib|loose|complete(?:\s+in\s+box)?|sealed|disc\s+only|no\s+manual|regular\s+edition|(?:event\s+)?exclusive|retail|various\s+platforms|eu\/na|eu\/us)|\s+(?:pal(?:\s+imporo?t)?|eur(?:ope)?(?:\s+imporo?t)?|uk(?:\s+imporo?t)?|jpn?(?:\s+imporo?t)?|japan(?:ese)?\s+imporo?t|asia(?:n)?(?:\s+(?:english|imporo?t))?|online\s+only|new\s*\/\s*sealed|brand\s+new(?:\s*(?:&|and)\s*sealed)?|pre-?owned|eu\/na|eu\/us))\s*$/i;

// Used-game shop descriptions (Game Over Videogames) lack structured condition-note fields,
// so closed clerk inventory and disclaimer clauses must be peeled from trailing dash separators.
// Safe regex boundary: closed Game Over clerk disclaimers and print numbers anchored behind ` - ` or `, `.
const GAME_OVER_DISCLAIMER_AND_PRINT_RE =
  /\s*(?:[,:\-–—]\s*(?:dlc\s+(?:may\s+(?:not\s+)?(?:be\s+)?(?:included|used)|not\s+(?:on\s+disc|included))|may\s+not\s+include\s+dlc)|[-–—]\s*(?:(?:online|internet(?:\s+and\s+(?:ps\+?|xbox\s+live))?|ps\s+plus|psvr|xbox\s+live)\s+(?:connection\s+)?required|with\s+or\s+without\s+(?:ost|soundtrack|dlc|slipcover|manual|code)|psn\s+account\s+required\b|servers\s+offline|collectible(?:\s+purposes)?\s+only|all\s+non-collector\s+editions|matching\s+disc|adult\s+content\s*[-–—]\s*must\s+be\s+18|(?:limited\s+run|super\s+rare)\s*#\d+|[^-\n]+\bon\s+disc\s*[-–—]\s*[^-\n]+\bare\s+dlc|no\s+(?:[a-z]+\s+)?(?:soundtrack|manual|steelbook|slipcover|map|poster|art\s*book|cards?|pins?|keychain|coins?|figur(?:e|ine)|statue|code|dlc|plush)))\b.*$/i;

// Safe regex boundary: closed Game Over box-contents inventory lists anchored behind ` - ` (`Complete [in Box/Prism Box/Treasure Chest Box] with ...`, `- Includes Big Box...`, `- Slipcover and Steelbook with Game`).
const GAME_OVER_INVENTORY_BLURB_RE =
  /\s*[-–—]\s*(?:complete(?:\s+in\s+(?:[\w'-]+\s+){0,3}(?:box|case))?\s+with\b|includes\s+(?:both\b|big\s+box|steel\s*book|limited\s+edition\s+gwent|game\b|\d+\s+figures?|season\s+one)\b|slip\s*cover\s+and\s+(?:steel\s*book|special\s+case)\s+with\b|steel\s*book\s+with\s+game\b|(?:collectors?\s+)?(?:big|outer)\s+box\s*,|red\s+knight\s+statue\s*,|slip\s*cover\s*[,.]|yakuza\s+3,\s*4,\s*5\s+with\b|legacy\s+edition\s+game\s+and\s+steelbook\b|metal\s+(?:slip\s*)?case\s*,|steel\s*(?:book|case)\s*,|with\s+poster\s+and\s+controller\s+skin\b|game\s*(?:,|with\s+(?:ost|soundtrack)\b|\s+and\s+(?:both\s+games|slip\s*cover|steel\s*(?:book|case)|sleeve|manual|original\s+soundtrack|soundtrack|ost|cd|map|poster|art\s*book|aim\s+motion\s+controller|real\s+tone\s+cable|usb\s+guitar\s+cable)\b)).*$/i;

// Safe regex boundary: anchored leading retail banner prefixes (`Online Exclusive Edition:`, `Backers - DE#N:`).
const LEADING_STORE_BANNER_PREFIX_RE =
  /^(?:(?:online\s+exclusive(?:\s+ed(?:i)?tions?)?|backers\s*-\s*de#\d+|exclusive\s+ed(?:i)?tion))\s*[:-]\s*(.+)$/i;

/**
 * Strips anchored storefront framing, closed platform/region trailers, and balanced
 * bracketed/parenthetical tags in a convergent fixed-point loop without ever mutating
 * words inside the middle of a title.
 */
export function stripStructuralStoreFraming(
  rawTitle: string,
  options: { stripAllBrackets?: boolean; keepPreOrderParens?: boolean } = {},
): string {
  if (!rawTitle) return '';
  let cur = normalizeTypography(rawTitle);

  for (let pass = 0; pass < 6; pass++) {
    const before = cur;

    // Safe regex boundary: strips leading abbreviated retail console codes (`PS4`, `PS5`, `XB1`, `XSX`, `PSV`) iteratively when stacked (`PS4 XB1 ...`).
    cur = cur.replace(
      /^(?:XSX\s+XB1|XB1\s+XSX|XB1|XSX|PS4|PS5|PSV)\s*(?:[-–—:]\s*|\s+)/i,
      '',
    );

    cur = stripBoutiqueCatalogPrefix(stripLgnPlatformPipeTrailer(cur), {
      stripPreOrderPrefix: true,
    });
    const bannerMatch = cur.match(LEADING_STORE_BANNER_PREFIX_RE);
    if (bannerMatch && bannerMatch[1].trim().length >= 2) {
      cur = bannerMatch[1].trim();
    }

    // Drop broken unclosed trailing `[` fragments (e.g. "Popslinger - Extra Elite Edition [")
    // Safe regex boundary: trims unclosed trailing `[` fragment caused by feed title truncation.
    cur = cur.replace(/\s+\[[^\]]*$/, '').trim();

    if (options.stripAllBrackets) {
      // Safe regex boundary: unconditionally strips non-nested `(..)` and `[..]` blocks when generating Candidate 2.
      cur = cur.replace(/\s*(?:\([^)]*\)|\[[^\]]*\])\s*/g, ' ').trim();
    } else {
      cur = cur
        // Safe regex boundary: inspects non-nested `(...)` spans against metadata/version allowlist while preserving real parenthetical titles.
        .replace(/\s*\(([^)]*)\)\s*/g, (full, inner: string) => {
          const cleanInner = inner.trim();
          if (!cleanInner) return ' ';
          if (
            options.keepPreOrderParens &&
            // Safe regex boundary: closed keep-list (`Game Only`, `Bonus`, `Bonus Disc`) preserved when requested by caller.
            /^(?:game\s+only|bonus|bonus\s+disc)$/i.test(cleanInner)
          ) {
            return full;
          }
          // Only strip `(Nintendo Switch 2)` / `(Version)` if it is NOT immediately followed by `- Edition` or `Edition`,
          // which would strand a bare `: Edition` / `- Edition` tail.
          const afterSpan = cur.slice(cur.indexOf(full) + full.length);
          if (
            // Safe regex boundary: prevents stripping parenthetical metadata directly preceding a bare `Edition(s)` word.
            !/^\s*(?:[:\-–—|]\s*)?Editions?\b/i.test(afterSpan) &&
            (METADATA_BRACKET_INNER_RE.test(cleanInner) ||
              // Safe regex boundary: strips standalone `(Version)` placeholder parenthetical.
              /^\s*Version\s*$/i.test(cleanInner))
          ) {
            return ' ';
          }
          return full;
        })
        // Safe regex boundary: inspects non-nested `[...]` spans against metadata/version allowlist while preserving `[Sys:Celes]`.
        .replace(/\s*\[([^\]]*)\]\s*/g, (full, inner: string) => {
          const cleanInner = inner.trim();
          if (!cleanInner) return ' ';
          const afterSpan = cur.slice(cur.indexOf(full) + full.length);
          if (
            // Safe regex boundary: prevents stripping bracketed metadata directly preceding a bare `Edition(s)` word.
            !/^\s*(?:[:\-–—|]\s*)?Editions?\b/i.test(afterSpan) &&
            (METADATA_BRACKET_INNER_RE.test(cleanInner) ||
              // Safe regex boundary: strips storefront Switch SKU code (`[SW1]`, `[SW2]`) and `[Version]` bracket tags.
              /^(?:sw\d+|version)$/i.test(cleanInner))
          ) {
            return ' ';
          }
          return full;
        });
    }

    // Safe regex boundary: normalizes storefront typos (`Edtion`), preorder/shipping banners, Xbox Smart Delivery markers, clerk blurbs, retailer exclusives, and precompiled platform trailers.
    cur = cur
      .replace(/\b([Ee])dtions?\b/g, '$1dition')
      .replace(/^BACKERS\s*-\s*DE#\d+\s*:\s*/i, '')
      .replace(
        /\s*[-–—]\s*(?:XBOX\s+)?SMART(?:\s+DELIVERY)?(?:\s*[-–—]\s*(?:SERIES\s+[XS]|XB1).*)?$/i,
        '',
      )
      .replace(GAME_OVER_DISCLAIMER_AND_PRINT_RE, '')
      .replace(GAME_OVER_INVENTORY_BLURB_RE, '')
      .replace(
        /\s*(?:[-–—]\s*)?\bPRE-?ORDER(?:\s*[-–—]\s*ESTIMATED\s+SHIP\s+DATE\b.*)?$/i,
        '',
      )
      .replace(/\s*[-–—]?\s*ESTIMATED\s+SHIP\s+DATE\b.*$/i, '')
      .replace(TRAILING_POCKET_SERIES_RE, '')
      .replace(
        /\s*[-–—]\s*(?:VGP|PNP|Best\s+Buy|GameStop|Target|Walmart|Amazon|Play-?Asia)\s+Exclusive(?:\s+Edition)?\s*$/i,
        '',
      )
      .replace(/\s*[-–—]\s*Game(?:\s+Only)?\s*$/i, '')
      .replace(RETAIL_DELIMITED_PLATFORM_TRAILER_RE, '')
      .replace(RETAIL_BRACKET_PLATFORM_TRAILER_RE, '')
      .replace(RETAIL_PAREN_PLATFORM_TRAILER_RE, '')
      .replace(RETAIL_BARE_PLATFORM_TRAILER_RE, '$1')
      .replace(TRAILING_STORE_TAG_RE, '')
      .replace(/,\s*brand\s+new\s*$/i, '')
      .replace(/\s*Standard\s+Edition\s*$/i, '');

    cur = stripMerchAddonSuffix(cur);

    // Collapse exact duplicated store titles like "Just Shapes & Beats - Just Shapes & Beats"
    // Safe regex boundary: structural `A - A` exact-duplicate title collapse (`dupHalf[1] === dupHalf[2]`).
    const dupHalf = cur.match(/^(.{4,}?)\s*-\s*(.{4,}?)$/);
    if (
      dupHalf &&
      dupHalf[1].trim().toLowerCase() === dupHalf[2].trim().toLowerCase()
    ) {
      cur = dupHalf[1].trim();
    }

    // Safe regex boundary: collapses whitespace runs between fixed-point passes.
    cur = cur.replace(/\s+/g, ' ').trim();
    if (cur === before) break;
  }

  // Safe regex boundary: normalizes whitespace runs after inverted article reordering.
  return normalizeInvertedArticle(cur).replace(/\s+/g, ' ').trim();
}

/**
 * Emits ordered, deduplicated structural title candidates from a messy storefront listing:
 * 1. Verbatim typography-normalized with known closed platform/region trailers peeled (`[Sys:Celes]` kept intact).
 * 2. All `[...]` and `(...)` blocks unconditionally stripped + platform/banner peeled (handles unseen `[LIMIT ...]` slogans).
 * 3. Edition/packaging wrappers stripped down to the base title (`OFF Bad Human Edition` -> `OFF`).
 */
export function buildStructuralTitleCandidates(
  rawTitle: string,
  options: { allowBareSpecial?: boolean } = {},
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (val: string | null | undefined) => {
    // Safe regex boundary: collapses whitespace runs on structural title candidate.
    const trimmed = (val || '').replace(/\s+/g, ' ').trim();
    if (trimmed.length < 2) return;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(trimmed);
    }
  };

  if (!rawTitle) return candidates;
  const cand1 = stripStructuralStoreFraming(rawTitle, {
    stripAllBrackets: false,
  });
  add(cand1);

  const cand2 = stripStructuralStoreFraming(rawTitle, {
    stripAllBrackets: true,
  });
  add(cand2);

  for (const c of [cand1, cand2]) {
    if (!c) continue;
    const edSplit = splitTitleEditionSuffix(c);
    if (edSplit && !edSplit.suffix.startsWith('+')) {
      add(edSplit.base);
    }
    const stripped = stripIgdbEditionWrapper(c, {
      allowBareSpecial: options.allowBareSpecial ?? false,
    });
    if (stripped) add(stripped);
  }

  return candidates;
}

/**
 * Strips trailing preorder/ship-date notices and trailing retail platform
 * suffixes (including "Sony PlayStation VR" and store typos like "Playsation 5").
 */
export function stripRetailPreorderAndPlatformTrailer(title: string): string {
  if (!title) return '';
  return stripStructuralStoreFraming(title, { stripAllBrackets: false });
}

/**
 * Grammatical edition split candidate emitted right-to-left from title syntax without
 * relying on hardcoded edition pun/DLC keyword lists.
 */
export interface EditionSplitCandidate {
  base: string;
  suffix: string;
  kind: 'bracket' | 'plus' | 'delimited' | 'space';
}

// Safe regex boundary: syntactic guard rules for right-to-left grammatical edition split
// candidate generation (`split` candidates are verified downstream against IGDB/catalog
// entities rather than treated as standalone entity truth).
// Safe regex boundary: rejects non-English localized edition words (`Goldene Edition`, `Edizione`) when peeling English retail suffixes.
const NON_ENGLISH_EDITION_RE =
  /\b(?:goldene|silberne|kristall|rote|blaue|gelbe|smaragd|rubin|saphir|feuerrote|blattgr(?:u|ü)ne|speciale|edici[oó]n|edizione|ausgabe|auflage)\b/i;

// Safe regex boundary: prevents peeling trailing tokens preceded by prepositions, ordinals, or connectors (`Of`, `For`, `1st`, `&`).
const GENERIC_SPACE_EDITION_BASE_TAIL_GUARD_RE =
  /(?:[&+/\\:,;\-–—]|\b(?:\d+(?:st|nd|rd|th)|the|a|an|of|for|in|on|at|to|by|with|from|and|or))$/i;

// Safe regex boundary: identifies standalone platform edition markers (`Switch 2 Edition`, `Xbox One Edition`).
const PLATFORM_EDITION_ONLY_RE =
  /^(?:Nintendo\s+Switch(?:\s*2)?|Switch\s*2|Xbox\s*One)\s+Editions?$/i;

// Safe regex boundary: matches structured temporal/ordinal or hardware platform space-delimited edition phrases.
const TEMPORAL_OR_PLATFORM_SPACE_EDITION_RE =
  /^(.{2,}?)\s+((?:Year|Day|Season)\s+(?:\d+|Zero|One|Two|Three|Four|Five)\s+Editions?|(?:\d+(?:st|nd|rd|th)|First|Second|Third|Fifth|Tenth|Twentieth|Twenty-Fifth|Thirtieth|Silver|Golden)\s+Anniversary\s+Editions?|(?:Nintendo\s+)?Switch(?:\s*2)?\s+Editions?|Xbox\s+One\s+Editions?)$/i;

// Safe regex boundary: grammatical headword grammar for delimited edition/reissue/box suffixes (never treats standalone entity as truth).
const GRAMMATICAL_DELIMITED_EDITION_SUFFIX_RE =
  /^(?:(?:\S+\s+){1,2}Editions?|(?:\S+\s+){1,4}&\s*\S+\s+Editions?|Game\s+of\s+the\s+Year(?:\s+Edition)?|(?:Complete|GOTY|Game\s+of\s+the\s+Year|Deluxe|Ultimate|Definitive)(?:\s*[/&]\s*(?:Complete|GOTY|Game\s+of\s+the\s+Year|Deluxe|Ultimate|Definitive))+(?:\s+Editions?)?|(?:Nintendo\s+)?Switch(?:\s*2)?\s+Editions?|Xbox\s+One\s+Editions?|(?:Year|Day|Season)\s+(?:\d+|Zero|One|Two|Three|Four|Five)\s+Editions?|(?:The\s+)?(?:Director'?s?|Extended|Final)\s+Cut|(?:HD\s+)?Remaster(?:ed)?|Remake|GOTY|(?:\S+\s+){0,2}Exclusive(?:\s+Edition)?|(?:Premium|Collector'?s?|Treasure)\s+Box|(?:Ultra\s+)?Deluxe|Trilogy\s+Pack|Complete|Ultimate|Definitive|HD|SE)$/i;

/**
 * Generates ordered, deduplicated right-to-left grammatical edition split candidates
 * for a game title (`bracket`, `plus`, `delimited`, and `space` modifier peels).
 * Consumers verify ambiguity (`plus`, un-delimited space suffixes) against the catalog
 * or IGDB entities rather than hardcoding finite DLC/pun lists.
 */
export function generateEditionSplitCandidates(
  title: string,
): EditionSplitCandidate[] {
  // Safe regex boundary: collapses whitespace runs after typography normalization.
  const trimmed = normalizeTypography(title || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed || trimmed.length < 4) return [];

  const candidates: EditionSplitCandidate[] = [];
  const seen = new Set<string>();
  const addCand = (cand: EditionSplitCandidate) => {
    // Safe regex boundary: strips trailing separators and extra whitespace from peeled base candidate.
    const base = cand.base
      .replace(/[\s:|\-–—]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    // Safe regex boundary: strips outer curly/straight quotation marks and collapses spaces on candidate suffix.
    const suffix = cand.suffix
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    // Safe regex boundary: forbids emitting a bare orphan `"Edition"`/`"Editions"` word without any qualifier.
    if (base.length < 2 || !suffix || /^Editions?$/i.test(suffix)) return;
    if (NON_ENGLISH_EDITION_RE.test(suffix)) return;
    const key = `${cand.kind}::${base.toLowerCase()}::${suffix.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push({ base, suffix, kind: cand.kind });
    }
  };

  // 1. Trailing parenthetical/bracketed packaging edition wrappers ("Sea of Stars (Retail Edition)", "[RETRO EDITION]")
  // Safe regex boundary: extracts closed trailing `[...]` / `(...)` span at end of title.
  const bracketMatch = trimmed.match(
    /^(.{2,}?)\s*(?:\[([^[\]]+)\]|\(([^()]+)\))\s*$/,
  );
  if (bracketMatch) {
    const inner = (bracketMatch[2] || bracketMatch[3] || '').trim();
    // Safe regex boundary: restricts bracketed edition peel to explicit `Edition(s)` / `Exclusive` wrapper nouns.
    if (/\b(?:Editions?|Exclusive)\b$/i.test(inner)) {
      addCand({ base: bracketMatch[1], suffix: inner, kind: 'bracket' });
    }
  }

  // 2. Physical `+` suffix ("Pokemon Scarlet + The Hidden Treasure of Area Zero", "Sonic Mania + Team Sonic Racing")
  // Always emitted so entity-aware callers distinguish Base+DLC from dual-game combos.
  // Safe regex boundary: splits explicit trailing ` + <expansion/game>` clause without modifying inner base words.
  const plusMatch = trimmed.match(/^(.{4,}?)\s+(\+\s+.+)$/);
  if (
    plusMatch &&
    parseComboCartConstituentTitles(plusMatch[1].trim()).length < 2
  ) {
    addCand({ base: plusMatch[1], suffix: plusMatch[2], kind: 'plus' });
  }

  // 3. Stacked hardware platform wrapper following an inner edition or title
  // Safe regex boundary: splits stacked hardware edition wrapper (`Nintendo Switch 2 Edition`, `Xbox One Edition`).
  const stackedPlatformMatch = trimmed.match(
    /^(.{3,}?)(?:\s*[:\-–—|]\s*|\s+)((?:Nintendo\s+)?Switch(?:\s*2)?\s+Editions?|Switch\s*2\s+Editions?|Xbox\s+One\s+Editions?)$/i,
  );
  if (stackedPlatformMatch) {
    addCand({
      base: stackedPlatformMatch[1],
      suffix: stackedPlatformMatch[2],
      // Safe regex boundary: checks whether stacked hardware edition wrapper was separated by `:`, `-`, or `|`.
      kind: trimmed.slice(stackedPlatformMatch[1].length).match(/[:\-–—|]/)
        ? 'delimited'
        : 'space',
    });
  }

  // 4. Rightmost separator-delimited (`:`, ` - `, ` | `) edition/reissue headwords
  // Safe regex boundary: locates all `:` / spaced `-` / spaced `|` subtitle delimiters for right-to-left scan.
  const sepRe = /(?:\s*:\s*|\s+[-–—|]\s+)/g;
  const sepIndices: Array<{ index: number; len: number }> = [];
  let sm: RegExpExecArray | null;
  while ((sm = sepRe.exec(trimmed)) !== null) {
    sepIndices.push({ index: sm.index, len: sm[0].length });
  }
  for (let i = sepIndices.length - 1; i >= 0; i--) {
    const { index, len } = sepIndices[i];
    const basePart = trimmed.slice(0, index).trim();
    // Safe regex boundary: strips outer quote characters on candidate delimited suffix slice.
    const suffixPart = trimmed
      .slice(index + len)
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .trim();
    if (basePart.length < 2 || !suffixPart) continue;
    if (
      // Safe regex boundary: rejects sequential installment markers (`Game 2`, `Part 1`, `Episode 3`, `Vol. 2`) from being treated as editions.
      !/^(?:Game\s+\d+|Part\s+\d+|Episode\s+\d+|Vol(?:ume|\.)?\s+\d+)/i.test(
        suffixPart,
      ) &&
      GRAMMATICAL_DELIMITED_EDITION_SUFFIX_RE.test(suffixPart) &&
      !GENERIC_SPACE_EDITION_BASE_TAIL_GUARD_RE.test(basePart)
    ) {
      addCand({ base: basePart, suffix: suffixPart, kind: 'delimited' });
    }
  }

  // 5. Temporal/ordinal or platform un-delimited phrases ("Year 1 Edition", "Day One Edition")
  const tempMatch = trimmed.match(TEMPORAL_OR_PLATFORM_SPACE_EDITION_RE);
  if (
    tempMatch &&
    !GENERIC_SPACE_EDITION_BASE_TAIL_GUARD_RE.test(tempMatch[1].trim())
  ) {
    addCand({
      base: tempMatch[1],
      suffix: tempMatch[2],
      kind: 'space',
    });
  }

  // 6. Un-delimited right-to-left `N`-word + `Edition(s)` / `Remastered` / `GOTY` boundary peels (N = 1..4)
  // Safe regex boundary: splits un-delimited trailing edition/remaster/GOTY headword for 1..4-word suffix peel generation.
  const spaceTokensMatch = trimmed.match(
    /^(.+?)\s+(Editions?|Remastered|GOTY|Game\s+of\s+the\s+Year)$/i,
  );
  if (spaceTokensMatch) {
    const headword = spaceTokensMatch[2];
    const prefixStr = spaceTokensMatch[1].trim();
    // Safe regex boundary: distinguishes literal `Edition(s)` headword from `Remastered` / `GOTY`.
    if (/^Editions?$/i.test(headword)) {
      // Safe regex boundary: splits spaces to peel 1..4 modifier words right-to-left before `Edition`.
      const words = prefixStr.split(/\s+/).filter(Boolean);
      let lastDelimIdx = prefixStr.lastIndexOf(':');
      // Safe regex boundary: finds rightmost spaced dash delimiter so space-peeling does not cross subtitle boundaries.
      const dashMatchRe = /\s[-–—]\s/g;
      let dm: RegExpExecArray | null;
      while ((dm = dashMatchRe.exec(prefixStr)) !== null) {
        if (dm.index > lastDelimIdx) lastDelimIdx = dm.index;
      }
      const maxPeelWords = Math.min(4, words.length - 1);
      for (let k = 1; k <= maxPeelWords; k++) {
        const base = words.slice(0, words.length - k).join(' ');
        // Safe regex boundary: trims trailing separator characters when measuring base length against subtitle boundary.
        const strippedBaseLen = base.replace(/[\s:|\-–—]+$/, '').length;
        if (lastDelimIdx >= 0 && strippedBaseLen <= lastDelimIdx) {
          break;
        }
        const suffix = `${words.slice(words.length - k).join(' ')} ${headword}`;
        if (
          base.length >= 2 &&
          !GENERIC_SPACE_EDITION_BASE_TAIL_GUARD_RE.test(base)
        ) {
          addCand({ base, suffix, kind: 'space' });
        }
      }
    } else if (
      prefixStr.length >= 2 &&
      !GENERIC_SPACE_EDITION_BASE_TAIL_GUARD_RE.test(prefixStr)
    ) {
      addCand({ base: prefixStr, suffix: headword, kind: 'space' });
    }
  }

  // 7. Stacked recursive peels: if top delimited/space candidate base itself splits cleanly, emit full chain
  const firstCand = candidates[0];
  if (firstCand && firstCand.kind !== 'plus') {
    for (const inner of generateEditionSplitCandidates(firstCand.base)) {
      if (inner.kind === 'delimited' || inner.kind === 'bracket') {
        addCand({
          base: inner.base,
          suffix: `${inner.suffix} - ${firstCand.suffix}`,
          kind: inner.kind,
        });
      }
    }
  }

  return candidates;
}

/**
 * Resolves the grammatical edition split for `title` using an entity lookup predicate
 * (`hasEntity`). Never splits a title when the full title itself exists as a standalone
 * catalog/IGDB entity, and never treats a 2-game `+` combo (where the right side is a
 * standalone game) as a Base+DLC edition.
 */
export function resolveEditionSplitWithCatalog(
  title: string,
  hasEntity: (candidateTitle: string) => boolean,
): EditionSplitCandidate | null {
  // Safe regex boundary: collapses whitespace runs after typography normalization.
  const trimmed = normalizeTypography(title || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed) return null;
  if (hasEntity(trimmed)) return null;

  for (const cand of generateEditionSplitCandidates(trimmed)) {
    if (cand.kind === 'plus') {
      // Safe regex boundary: strips leading `+ ` operator when testing right-hand side against catalog entities.
      const rightSide = cand.suffix.replace(/^\+\s*/, '').trim();
      if (rightSide && hasEntity(rightSide)) {
        return null;
      }
    }
    if (hasEntity(cand.base)) {
      return cand;
    }
  }
  return null;
}

export function stripEditionSuffix(
  title: string,
  options: {
    hasEntity?: (candidateTitle: string) => boolean;
    allowGenericSingleWord?: boolean;
  } = {},
): string {
  // Safe regex boundary: strips trailing parenthetical `(... Edition)` packaging wrapper.
  const norm = normalizeTypography(title || '').replace(
    /\s*\([^()]*\bEditions?\)\s*$/i,
    '',
  );
  if (!norm) return '';

  // Safe regex boundary: strips trailing Telltale episodic branding banner (`- A Telltale Games Series`).
  let out = norm
    .replace(
      /\s*(?:[,:\-–—]\s*)?\b(?:a|the)\s+telltale(?:\s+games)?\s+series\b/gi,
      '',
    )
    .trim();

  if (options.hasEntity) {
    for (let pass = 0; pass < 3; pass++) {
      const resolved = resolveEditionSplitWithCatalog(out, options.hasEntity);
      if (!resolved || resolved.base === out) break;
      out = resolved.base;
    }
    return out;
  }

  for (let pass = 0; pass < 3; pass++) {
    const candidates = generateEditionSplitCandidates(out).filter((c) => {
      if (c.kind === 'plus') return false;
      if (c.kind === 'space') {
        if (TEMPORAL_OR_PLATFORM_SPACE_EDITION_RE.test(out)) return true;
        // Safe regex boundary: refuses un-delimited space peel across subtitle separator (`:`, ` - `) when peeling generic `Edition`.
        if (/(?::|\s[-–—]\s)/.test(c.base) && /\bEditions?\s*$/i.test(out)) {
          return false;
        }
        if (
          options.allowGenericSingleWord &&
          // Safe regex boundary: allows 1-word `<Mod> Edition|Remastered|GOTY` peel when caller permits un-delimited single-word peels.
          /^\S+\s+Editions?$/i.test(c.suffix)
        ) {
          return true;
        }
        return false;
      }
      return true;
    });
    if (candidates.length === 0) break;
    const best = candidates[0];
    if (!best.base || best.base === out) break;
    out = best.base;
  }

  return out;
}

/**
 * NECESSARY EVIL — UPSTREAM COMMUNITY SHEET TYPO REPAIR:
 * Corrective regexes for verified typos in third-party Google Sheets / storefront titles
 * before querying IGDB. Regularly re-evaluate against upstream data exports and prune
 * entries once the source sheets fix these spellings.
 */
// Safe regex boundary: finite table of verified upstream feed/sheet misspellings normalized strictly for IGDB query fallback.
const SHEET_TYPO_FIXES: Array<[RegExp, string]> = [
  [/\bdot\s+hack\b/gi, '.hack'],
  [/\btelllate\b/gi, 'telltale'],
  [/\bantbos\b/gi, 'anthos'],
  [/\bgamemaster'?s\s+legacy\b/gi, "gamesmaster's legacy"],
  [/\bstrangers\s+wrath\b/gi, "stranger's wrath"],
  [/\bdirectors\s+cut\b/gi, "director's cut"],
  [/\bsmartrer\b/gi, 'smarter'],
  [/\bseriex\b/gi, 'series'],
  [/\bedtion\b/gi, 'edition'],
  [/\bachemist\b/gi, 'alchemist'],
  [/\bamasterasu\b/gi, 'amaterasu'],
  [/\bbridandine\b/gi, 'brigandine'],
  [/\bclive\s+baker'?s\b/gi, "clive barker's"],
  [/\blife\s+of\s+p\s*:/gi, 'lies of p:'],
  [/\borien\s+express\b/gi, 'orient express'],
  [/\baxle\s+city\b/gi, 'axel city'],
  [/\bakeaka\s+neogeo\b/gi, 'aca neogeo'],
  [/\btales\s+of\s+iron\b/gi, 'tails of iron'],
  [/\badventure\s+of\s+krypto\b/gi, 'adventures of krypto'],
  [
    /\blike\s+a\s+dragon\s+the\s+man\s+who\s+erased\s+his\s+name\b/gi,
    'like a dragon gaiden: the man who erased his name',
  ],
];

// Safe regex boundary: finite cataloged retro publisher budget-reissue DAT series prefixes (`Famicom Mini:`, `Simple 2000 Series:`).
const DAT_PUBLISHER_PREFIX_RULES: readonly RegExp[] = [
  /^(?:famicom\s+mini(?:\s+series)?\s*\d*\s*[:-]\s*)/i,
  /^(?:classic\s+nes\s+series\s*[:-]\s*)/i,
  /^(?:simple\s+(?:1500|2000|2500|ds)\s+series(?:\s+vol\.?\s*\d+)?(?:\s+the\s+[^:-]+)?\s*[:-]\s*)/i,
  /^(?:superlite\s+(?:1500|2000)(?:\s+series)?\s*[:-]\s*)/i,
  /^(?:road\s*&\s*track\s+presents\s*[:-]\s*)/i,
  /^(?:hudson\s+selection\s+vol\.?\s*\d+\s*[:-]\s*)/i,
  /^(?:(?:konami|playstation)\s+the\s+best|psone\s+books|ea\s+best\s+selections|major\s+wave\s+series|value\s+1500)\s*[:-]\s*/i,
];

/**
 * Cleans store/feed framing, budget-reissue prefixes, and verified sheet typos
 * prior to IGDB querying and matching without altering base game semantics.
 */
export function cleanTitleForIgdbLookup(rawTitle: string): string {
  let out = normalizeSpacedMultiplicationCross(
    normalizeTypography(rawTitle || ''),
  );
  if (!out) return '';

  out = stripBoutiqueCatalogPrefix(out, { stripPreOrderPrefix: true });
  out = stripLgnPlatformPipeTrailer(out);
  out = stripRetailPreorderAndPlatformTrailer(out);

  for (const prefixRule of DAT_PUBLISHER_PREFIX_RULES) {
    out = out.replace(prefixRule, '');
  }

  for (const [rx, repl] of SHEET_TYPO_FIXES) {
    out = out.replace(rx, repl);
  }

  return (
    out
      .replace(TRAILING_POCKET_SERIES_RE, '')
      // Safe regex boundary: collapses redundant `<Collection|Trilogy|Anthology> Triple/Double Pack` suffix and whitespace.
      .replace(
        /\b(collection|trilogy|anthology)\s+(?:triple|double|twin)\s+pack\s*$/i,
        '$1',
      )
      // Safe regex boundary: collapses whitespace runs after lookup cleaning.
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * Repeatedly strips stacked physical editions, remaster/remake wrappers, cuts,
 * and platform-edition suffixes (e.g. "...: Definitive Edition - Nintendo Switch 2 Edition")
 * down to the canonical IGDB base game title.
 *
 * By default (`allowBareSpecial = false`), bare trailing `"Special"` without `"Edition"`
 * or `" - Special"` is NOT stripped so retro sequels like "Real Bout Fatal Fury Special"
 * never collapse onto base "Real Bout Fatal Fury". Pass `allowBareSpecial: true` on
 * modern consoles / Tier 2 candidate wrappers (e.g. "Rune Factory 3 Special").
 */
export function stripIgdbEditionWrapper(
  title: string,
  options: {
    allowBareSpecial?: boolean;
    allowDelimitedGeneric?: boolean;
    allowGenericSingleWord?: boolean;
  } = {},
): string {
  let current = cleanTitleForIgdbLookup(title);
  if (!current) return '';

  for (let pass = 0; pass < 4; pass++) {
    const before = current;
    current = stripEditionSuffix(current, {
      allowGenericSingleWord: options.allowGenericSingleWord,
    });
    const splitEd = splitTitleEditionSuffix(current, {
      allowGenericSingleWord: options.allowGenericSingleWord,
    });
    if (
      splitEd &&
      splitEd.base.length >= 2 &&
      !splitEd.suffix.startsWith('+')
    ) {
      current = splitEd.base;
    }
    if (options.allowDelimitedGeneric) {
      // Safe regex boundary: matches delimiter-separated generic `Edition` suffix when caller allows unverified delimited edition stripping.
      const structuralDelimitedEdition = current.match(
        /^(.{3,}?)\s*(?::|\s+[-–—]\s+)\s*((?:[^\s:\-–—]+\s+){0,3}[^\s:\-–—]+\s+Editions?)$/i,
      );
      if (
        structuralDelimitedEdition &&
        !GENERIC_SPACE_EDITION_BASE_TAIL_GUARD_RE.test(
          structuralDelimitedEdition[1].trim(),
        ) &&
        !NON_ENGLISH_EDITION_RE.test(structuralDelimitedEdition[2]) &&
        !PLATFORM_EDITION_ONLY_RE.test(structuralDelimitedEdition[2])
      ) {
        current = structuralDelimitedEdition[1].trim();
      }
    }
    // Safe regex boundary: strips stacked trailing packaging wrappers (`Final Cut`, `Remastered`, `GOTY`, `Complete`, `Special`, `HD`) during IGDB lookup fallback.
    current = current
      .replace(/\s*\([^()]*\bEditions?\)\s*$/i, '')
      .replace(
        /\s*(?:[:\-–—|]\s*)?(?:The\s+)?(?:Final\s+Cut|Director'?s?\s+Cut|Extended\s+Cut|HD\s+Remaster(?:ed)?|Remastered|Remake|Game\s+of\s+the\s+Year|GOTY)$/i,
        '',
      )
      .replace(
        /\s*(?:(?:[:\-–—]\s*|\s+)SE\b)?\s*(?:[:\-–—]\s*|\s+)Complete$/i,
        '',
      )
      .replace(
        options.allowBareSpecial
          ? /\s*(?:[:\-–—]\s*|\s+)Special$/i
          : /\s*(?:[:\-–—]\s+)Special$/i,
        '',
      )
      .replace(/\s+HD$/i, '')
      .replace(/\s*[:\-–—|]\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (current === before || current.length < 2) break;
  }

  return current;
}

const ROMAN_SEQUEL_MAP: Record<string, string> = {
  ii: '2',
  iii: '3',
  iv: '4',
  vi: '6',
  vii: '7',
  viii: '8',
  ix: '9',
  xi: '11',
  xii: '12',
  xiii: '13',
  xiv: '14',
  xv: '15',
  xvi: '16',
  xvii: '17',
  xviii: '18',
  xix: '19',
  xx: '20',
};

export function normalizeSafeSequelNumerals(text: string): string {
  // Never rewrite leading "I" ("I Am Setsuna", "I, Robot") — only normalize "I" -> "1"
  // when preceded by an explicit sequential noun, before a Roman list separator + II..X,
  // or at the end after a title word.
  // Safe regex boundary: converts structural ordinal Roman/word numeral `I`/`One` after sequential keyword, before `II..X` separator, or trailing word to `1`.
  let out = text
    .replace(
      /\b(episode|part|vol|volume|chapter|act|no)\.?\s+(?:i|one)\b/gi,
      '$1 1',
    )
    .replace(
      /\b(i)\s*(?=(?:[,·•.&+\-/]|\band\b)\s*(?:ii|iii|iv|v|vi|vii|viii|ix|x)\b)/gi,
      '1 ',
    )
    .replace(/\b([a-z]{3,})\s+i\s*$/gi, '$1 1');

  // Safe regex boundary: maps closed Roman numeral tokens `II..XX` (excluding `I`, `V`, `X`) to Arabic integers.
  out = out.replace(
    /\b(ii|iii|iv|vi|vii|viii|ix|xi|xii|xiii|xiv|xv|xvi|xvii|xviii|xix|xx)\b/gi,
    (m) => ROMAN_SEQUEL_MAP[m.toLowerCase()] || m,
  );
  return out;
}

/**
 * Returns true if two titles have compatible ordered sequel numbers (e.g. "Final Fantasy VII"
 * and "Final Fantasy 7", or base "Persona 5" and "Persona 5 Royal"), and false when either
 * contains conflicting or extra sequel numbers ("Persona 4" vs "Persona 5", "Hades" vs "Hades II").
 */
export function areCanonicalTitlesSequelCompatible(
  titleA: string,
  titleB: string,
): boolean {
  const normA = normalizeTitleForMatching(titleA, false);
  const normB = normalizeTitleForMatching(titleB, false);
  if (normA && normA === normB) {
    const baseA = normalizeTitleForMatching(titleA, true);
    const baseB = normalizeTitleForMatching(titleB, true);
    if (baseA !== baseB) {
      return true;
    }
  }
  const sigA = extractTitleSequelSignature(titleA);
  const sigB = extractTitleSequelSignature(titleB);
  if (sigA.length !== sigB.length) return false;
  return sigA.every((tok, idx) => tok === sigB[idx]);
}

/**
 * Builds ordered, deduplicated normalized keys for non-DAT canonical matching & linking:
 * exact normalized title, Roman/Arabic + Volume/Vol. normalized variant, and
 * edition-stripped base variants (Switch 2 Edition, Complete, Ultra Deluxe, etc.).
 */
export function buildCanonicalLinkerMatchKeys(title: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const addKey = (candidate: string | null | undefined) => {
    const trimmed = (candidate || '').trim();
    if (!trimmed) return;
    const direct = normalizeTitleForMatching(trimmed);
    if (direct && !seen.has(direct)) {
      seen.add(direct);
      keys.push(direct);
    }
    const numeralVol = normalizeTitleForMatching(
      // Safe regex boundary: abbreviates full word `"volume"` -> `"vol"` for canonical linker lookup normalization.
      normalizeSafeSequelNumerals(trimmed.replace(/\bvolume\b/gi, 'vol')),
    );
    if (numeralVol && !seen.has(numeralVol)) {
      seen.add(numeralVol);
      keys.push(numeralVol);
    }
  };

  addKey(title);
  const raw = title || '';
  // Safe regex boundary: finite conservative retail packaging wrapper patterns stripped when generating canonical linker match keys.
  const conservativeStrips: RegExp[] = [
    /[,:\-–—]?\s*\b(?:a|the)\s+telltale(?:\s+games)?\s+series\b/gi,
    /(?::|\s+[-–—]\s+)\s*the\s+interactive\s+tv\s+show$/i,
    /\s*(?:[:\-–—]\s*|\s+)(?:hd\s+)?remaster(?:ed)?$/i,
    /\s*\([^()]*\bcover\s+art\s*\)\s*$/i,
    /\s*(?:\((?:game|disc|cartridge|cart)\s+only\)|(?:[:\-–—]\s*|\s+)(?:game|disc|cartridge|cart)\s+only)\s*$/i,
    /\s*\([^()]{2,40}?\s+editions?\)\s*$/i,
    /\s*\[[^[\]]+\s+editions?\]\s*$/i,
    /\s*(?:[:\-–—]\s*|\s+)trilogy\s+pack\s*$/i,
    /\s+(?:game\s+)?bundle\s*$/i,
    /^(?:2\s+games\s+in\s+one!?|2\s+in\s+1\s+game\s+pack|2\s+game\s+bundle)\s*[-:]\s*/i,
    /\s+\b(?:premium|collector'?s?|treasure)\s+box\s*$/i,
    // Safe regex boundary: peels trailing Redump optical `- Bonus Content Disc` packaging role suffix without collapsing standalone `- Bonus Disc` entries onto base games.
    /\s+-\s+bonus\s+content\s+(?:disc|dvd|cd)\s*$/i,
    // Safe regex boundary: peels trailing retail catalog console suffix (`- 360`, `- PS4`, `- XSX`, `- XB1`) missed by upstream storefront cleaning.
    /\s+-\s+(?:360|x360|ps[1-5]|psp|psv|xb1|xsx|nds|3ds|wii\s*u?|switch(?:\s*2)?)\s*$/i,
    // Safe regex boundary: peels closed list of standard physical retail packaging edition modifiers without collapsing creative game titles like `Yoshi's Crafted Edition`.
    /\s+\b(?:standard|deluxe|special|collector'?s?|complete|definitive|ultimate|gold|limited|unveiled|legacy|encore|signature|tarnished|master|launch|day\s+(?:1|one)|anniversary|premium|silver|platinum|goty|game\s+of\s+the\s+year)\s+editions?\s*$/i,
    // Safe regex boundary: peels bare trailing `Deluxe` storefront abbreviation (e.g. `Borderlands 3 Deluxe`) for entity-guarded variant linking.
    /\s+deluxe\s*$/i,
  ];
  const emitWithLocalizedFranchiseAliases = (candidate: string): void => {
    addKey(candidate);
    if (!candidate) return;
    // Safe regex boundary: emits unambiguous global franchise localization alias (`Biohazard` -> `Resident Evil`).
    if (/\bbiohazard\b/i.test(candidate)) {
      addKey(candidate.replace(/\bbiohazard\b/gi, 'Resident Evil'));
    } else if (/\brockman\b/i.test(candidate)) {
      // Safe regex boundary: emits unambiguous global franchise localization alias (`Rockman` -> `Mega Man`).
      addKey(candidate.replace(/\brockman\b/gi, 'Mega Man'));
    } else if (/\bpocket\s+monsters\b/i.test(candidate)) {
      // Safe regex boundary: emits unambiguous global franchise localization alias (`Pocket Monsters` -> `Pokemon`).
      addKey(candidate.replace(/\bpocket\s+monsters\b/gi, 'Pokemon'));
    }
  };
  for (const rx of conservativeStrips) {
    const stripped = normalizeInvertedArticle(raw).replace(rx, '').trim();
    if (stripped && stripped !== raw && stripped.length >= 2) {
      emitWithLocalizedFranchiseAliases(stripped);
    }
  }
  const normalizedRaw = normalizeInvertedArticle(stripMerchAddonSuffix(raw));
  if (normalizedRaw && normalizedRaw !== raw) {
    emitWithLocalizedFranchiseAliases(normalizedRaw);
  }
  // Safe regex boundary: cascades stacked retail edition + bonus-content-disc / platform trailers on already-cleaned title.
  const cascadedRaw = normalizedRaw
    .replace(/\s+-\s+bonus\s+content\s+(?:disc|dvd|cd)\s*$/i, '')
    .replace(
      /\s+-\s+(?:360|x360|ps[1-5]|psp|psv|xb1|xsx|nds|3ds|wii\s*u?|switch(?:\s*2)?)\s*$/i,
      '',
    )
    .replace(
      /\s+\b(?:standard|deluxe|special|collector'?s?|complete|definitive|ultimate|gold|limited|unveiled|legacy|encore|signature|tarnished|master|launch|day\s+(?:1|one)|anniversary|premium|silver|platinum|goty|game\s+of\s+the\s+year)\s+editions?\s*$/i,
      '',
    )
    .replace(/\s+deluxe\s*$/i, '')
    .trim();
  if (cascadedRaw && cascadedRaw !== normalizedRaw && cascadedRaw.length >= 2) {
    emitWithLocalizedFranchiseAliases(cascadedRaw);
  }
  for (const cand of generateEditionSplitCandidates(normalizedRaw)) {
    if (cand.kind === 'delimited' || cand.kind === 'bracket') {
      emitWithLocalizedFranchiseAliases(cand.base);
    } else if (
      cand.kind === 'plus' ||
      TEMPORAL_OR_PLATFORM_SPACE_EDITION_RE.test(normalizedRaw)
    ) {
      emitWithLocalizedFranchiseAliases(cand.base);
    }
  }
  emitWithLocalizedFranchiseAliases(stripEditionSuffix(normalizedRaw));
  emitWithLocalizedFranchiseAliases(stripIgdbEditionWrapper(normalizedRaw));
  emitWithLocalizedFranchiseAliases(raw);
  for (const structuralCand of buildStructuralTitleCandidates(raw)) {
    emitWithLocalizedFranchiseAliases(structuralCand);
  }

  return keys;
}

/**
 * Extracts ordered sequel numerals from a game title after filtering out platform
 * numbers (e.g. Switch 2, PS5, N64, 3DS, Xbox 360) and anniversary counts so
 * mismatched sequels ("Persona 4" vs "Persona 5") are strictly rejected.
 */
export function extractTitleSequelSignature(title: string): string[] {
  // Safe regex boundary: strips trademark/copyright glyphs prior to NFKC so superscripts normalize to digits cleanly.
  const preNormalized = (title || '').replace(/[™®©℠]/g, '').normalize('NFKC');
  let s = cleanTitleForIgdbLookup(preNormalized).toLowerCase();
  if (!s) return [];

  // Strip parentheticals/brackets and platform designations that carry numbers,
  // plus launch-day edition labels and folds for comma numbers, year spans, and dimension tags.
  // Safe regex boundary: strips platform numeric tokens (`PS5`, `Switch 2`, `N64`), budget series labels (`Simple 1500`, `1500DS`), anniversary/Day-1/D1 labels, and numeric formatting compounds before sequel extraction.
  s = s
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(
      /\b(?:nintendo\s+switch\s*2|switch\s*2|nsw2|play(?:station|sation)\s*[1-5]|ps[1-5]|psvr2?|3ds|n64|3do|64dd|xbox\s*360|simple\s+(?:1500|2000|2500)|superlite\s+(?:1500|2000)|1500\s*ds)\b/gi,
      ' ',
    )
    .replace(/\b\d+(?:st|nd|rd|th)\s+anniversary\b/gi, ' ')
    .replace(/\b\d+\s+games?\s+in\s+(?:\d+|one)\b/gi, ' ')
    .replace(/\b\d+(?:-in-|\s+in\s+)\d+\b/gi, ' ')
    .replace(/\b(?:d\s*1|day\s+(?:1|one)|h2)\s+editions?\b/gi, ' ')
    .replace(/(?:\s*[:\-–—]\s*|\s+)day\s+(?:1|one)\s*$/i, ' ')
    .replace(/\b(\d+)[,.](\d{3})\b/g, '$1$2')
    .replace(/\b(19|20)-(\d{2})\b/g, '$1$2')
    .replace(/\b([23])-d\b/g, '$1d')
    .replace(
      /\b1(?:\s*,\s*|\s*\+\s*|\s*-\s*)2(?:\s*,\s*|\s*\+\s*|\s*-\s*)3\b/g,
      '123',
    )
    .replace(/\b(ii)\s+(dx|x)\b/gi, '$1$2');

  // Fold ordinal compounds ("2ndRemix" -> "2 remix") and standalone ordinals ("2nd" -> "2")
  // BEFORE splitting letter-digit / non-'d' digit-letter boundaries ("MotoGP4", "11eyes", "Mega39").
  // Safe regex boundary: separates ordinal suffixes from attached words and normalizes ASCII alphanumeric sequel boundaries while preserving `3d`/`2d`.
  s = s
    .replace(/\b(\d+)(st|nd|rd|th)([a-z]+)\b/gi, '$1$2 $3')
    .replace(/\b(\d+)(?:st|nd|rd|th)\b/gi, '$1')
    .replace(/([a-z])(\d)/gi, '$1 $2')
    .replace(/(\d)([a-ce-z])/gi, '$1 $2');

  s = normalizeSafeSequelNumerals(s);
  // Safe regex boundary: extracts remaining standalone Arabic sequel numerals.
  const tokens = s.match(/\b\d+\b/g) || [];
  return tokens.map((t) => String(parseInt(t, 10)));
}

/**
 * Enhanced title normalization specifically for IGDB candidate comparison.
 * Preserves DAT backward compatibility by leaving `normalizeTitleForMatching`
 * untouched while resolving safe Roman/Arabic numerals, mid-title platform tags,
 * apostrophe-s normalization, and preserving version/publisher qualifiers
 * ("Capcom Version" vs "SNK Version") so distinct editions never collide.
 */
export function normalizeForIgdbMatch(title: string): string {
  const tNorm = cleanTitleForIgdbLookup(title);
  let t = tNorm;
  if (!t) return '';

  // Strip mid-title platform token directly before a subtitle delimiter ("Harvest Moon DS - ...")
  // Safe regex boundary: strips platform codes immediately preceding a subtitle colon/dash delimiter.
  t = t
    .replace(
      /\b(?:ds|3ds|gba|gbc|n64|nes|snes|ps1|ps2|ps3|ps4|ps5|wii(?:\s+u)?|switch(?:\s+2)?|xbox)\s*(?=[:\-–—])/gi,
      ' ',
    )
    .toLowerCase();

  // Safe regex boundary: orthographic/transliteration normalization (`'s`, `&`, `$`, `chapter`, `oo`/`uu`/`cch`, spaced series names).
  t = normalizeSpacedMultiplicationCross(t)
    .replace(/[\u2018\u2019\u201B\u2032`]/g, "'")
    .replace(/'s\b/gi, 's')
    .replace(/&/g, 'and')
    .replace(/\$/g, 's')
    .replace(/\bchapter\b/gi, 'ch')
    .replace(/oo/g, 'o')
    .replace(/uu/g, 'u')
    .replace(/cch/g, 'tch')
    .replace(/mega\s+man/g, 'megaman')
    .replace(/pac\s+man/g, 'pacman')
    .replace(/super\s+mario/g, 'supermario');

  t = normalizeSafeSequelNumerals(t);
  // Safe regex boundary: strips diacritics, non-alphanumerics, trailing console abbreviations, and English stop words.
  t = t
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(ds|gba|gbc|n64|nes|snes|ps3|ps2|ps1|wii|xbox|3ds)\b$/gi, '')
    .replace(/\b(the|a|an|and|in|of|for|with|on|at|to|by|or|from)\b/gi, '');

  // Safe regex boundary: joins normalized whitespace-delimited tokens into comparison slug.
  return t
    .split(/\s+/)
    .filter((w) => w.length > 0)
    .join('');
}

export interface IgdbMatchVariant {
  title: string;
  isTildeHalf: boolean;
}

/**
 * Generates ordered, deduplicated title query/comparison variants for IGDB resolution:
 * cleaned full title, split dual-region ` ~ ` halves, edition-stripped base title,
 * and `A - B` <-> `B: A` subtitle-swapped variants.
 */
export function buildIgdbMatchVariants(
  rawTitle: string,
  options: { allowBareSpecial?: boolean; splitSlashAliases?: boolean } = {},
): string[] {
  return buildDetailedIgdbMatchVariants(rawTitle, options).map((v) => v.title);
}

/**
 * Variant generator preserving metadata on whether each candidate originated from
 * a ` ~ ` dual-region split so 1-word generic regional halves cannot match vague aliases.
 */
export function buildDetailedIgdbMatchVariants(
  rawTitle: string,
  options: { allowBareSpecial?: boolean; splitSlashAliases?: boolean } = {},
): IgdbMatchVariant[] {
  const variants: IgdbMatchVariant[] = [];
  const seen = new Set<string>();
  const add = (val: string, isTildeHalf: boolean) => {
    // Safe regex boundary: collapses whitespace runs when registering normalized IGDB search candidate variants.
    const trimmed = val.replace(/\s+/g, ' ').trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      variants.push({ title: trimmed, isTildeHalf });
    }
  };

  const cleaned = cleanTitleForIgdbLookup(rawTitle);
  if (!cleaned) return variants;

  // Safe regex boundary: splits dual-region ROM titles on standardized Redump/No-Intro `" ~ "` separator.
  const halves = cleaned
    .split(/\s+~\s+/)
    .map((h) => h.trim())
    .filter(Boolean);
  const hasTilde = halves.length > 1;

  add(cleaned, false);
  for (const sc of buildStructuralTitleCandidates(rawTitle, {
    allowBareSpecial: options.allowBareSpecial,
  })) {
    const scClean = cleanTitleForIgdbLookup(sc) || sc;
    add(scClean, false);
  }
  for (const half of halves) {
    add(half, hasTilde);
    // Redundant acronym + expansion: "PES 2016 - Pro Evolution Soccer" -> "Pro Evolution Soccer 2016"
    // Safe regex boundary: canonicalizes Konami's documented bilingual `"PES"` <-> `"Pro Evolution Soccer"` annual naming variants.
    if (/\bpes\s+\d{2,4}\s*[-–—:]\s*pro\s+evolution\s+soccer\b/i.test(half)) {
      add(
        // Safe regex boundary: normalizes combined `"PES YYYY - Pro Evolution Soccer"` form to `"Pro Evolution Soccer YYYY"`.
        half.replace(
          /\bpes\s+(\d{2,4})\s*[-–—:]\s*pro\s+evolution\s+soccer\b/gi,
          'Pro Evolution Soccer $1',
        ),
        hasTilde,
      );
    } else if (
      // Safe regex boundary: checks `"PES YYYY"` sports title abbreviation before expansion.
      /\bpes\s*\d{2,4}\b/i.test(half)
    ) {
      add(
        // Safe regex boundary: expands `"PES YYYY"` abbreviation to `"Pro Evolution Soccer YYYY"` for IGDB matching.
        half.replace(/\bpes\s*(\d{2,4})\b/gi, 'Pro Evolution Soccer $1'),
        hasTilde,
      );
    } else if (
      // Safe regex boundary: checks `"Pro Evolution Soccer YYYY"` before short `"PES YYYY"` alias emission.
      /\bpro\s+evolution\s+soccer\s+\d{2,4}\b/i.test(half)
    ) {
      add(
        // Safe regex boundary: abbreviates `"Pro Evolution Soccer YYYY"` to `"PES YYYY"` for IGDB matching.
        half.replace(/\bpro\s+evolution\s+soccer\s+(\d{2,4})\b/gi, 'PES $1'),
        hasTilde,
      );
    }
    // Annualized 2-digit <-> 4-digit release years ("F1 Manager 22" <-> "F1 Manager 2022", "EA Sports FC 24" <-> "EA Sports FC 2024")
    // Safe regex boundary: matches trailing two-digit annual year tokens (18-35) as candidate lookup aliases; strict IGDB equality still validates matches.
    const shortSportYear = half.match(
      /^(.{2,}?)\s+(\d{2})(?=\s*(?:$|[-–—:]))/i,
    );
    if (
      shortSportYear &&
      // Safe regex boundary: excludes episodic/installment nouns (`Chapter`, `Part`, `Episode`, `Vol.`) from 2-digit year expansion.
      !/\b(?:chapter|part|episode|vol(?:ume)?|ch\.?|pt\.?)$/i.test(
        shortSportYear[1],
      )
    ) {
      const yy = parseInt(shortSportYear[2], 10);
      if (yy >= 18 && yy <= 35) {
        add(
          half.replace(
            shortSportYear[0],
            `${shortSportYear[1]} 20${shortSportYear[2]}`,
          ),
          hasTilde,
        );
      }
    }
    // Safe regex boundary: swaps `"<Series> <N> - The Official Videogame"` to `"<Series>: The Official Videogame <N>"`.
    const officialMatch = half.match(
      /^(.+?)\s+(\d+)\s*[-–—:]\s*(The\s+Official\s+Video\s*game)\s*$/i,
    );
    if (officialMatch) {
      add(
        `${officialMatch[1]}: ${officialMatch[3]} ${officialMatch[2]}`,
        hasTilde,
      );
    }
    // Safe regex boundary: splits bilingual/compilation titles on spaced `" / "` when explicitly opted in by caller.
    if (options.splitSlashAliases && /\s+\/\s+/.test(half)) {
      // Safe regex boundary: splits `half` on spaced `" / "` delimiters validated above.
      for (const slashHalf of half.split(/\s+\/\s+/)) {
        const s = slashHalf.trim();
        if (s.length >= 3) add(s, true);
      }
    }
    const singleSplit = splitTitleEditionSuffix(half, {
      allowGenericSingleWord: true,
      allowDelimitedSpacePeel: true,
    });
    if (singleSplit && !singleSplit.suffix.startsWith('+')) {
      add(singleSplit.base, hasTilde);
    }
    const singleStrip = stripEditionSuffix(half);
    if (singleStrip && singleStrip.length >= 2) {
      add(singleStrip, hasTilde);
    }
    const base = stripIgdbEditionWrapper(half, options);
    if (base && base.length >= 2) {
      add(base, hasTilde);
      const baseSingleSplit = splitTitleEditionSuffix(base, {
        allowGenericSingleWord: true,
        allowDelimitedSpacePeel: true,
      });
      if (baseSingleSplit && !baseSingleSplit.suffix.startsWith('+')) {
        add(baseSingleSplit.base, hasTilde);
      }
    }

    // Generate A - B <-> B: A swap for single-separator subtitled releases
    // Safe regex boundary: swaps simple single-separator `"Main - Subtitle"` <-> `"Subtitle: Main"` for alternate IGDB title lookup.
    const sepMatch = half.match(/^([^:–—-]+?)\s*(?::|\s+[-–—]\s+)\s*(.+)$/);
    if (
      sepMatch &&
      !sepMatch[2].includes(' - ') &&
      !sepMatch[2].includes(': ')
    ) {
      const a = sepMatch[1].trim();
      const b = sepMatch[2].trim();
      if (a.length >= 3 && b.length >= 3) {
        add(`${b}: ${a}`, hasTilde);
      }
    }
  }

  return variants;
}

// Safe regex boundary: matches bracketed packaging `Edition(s)` wrappers strictly inside `[...]` delimiters.
const RETAIL_BRACKET_EDITION_RE =
  /\s*\[([A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}\s+Editions?)\]\s*$/i;

// Safe regex boundary: matches parenthetical packaging `Edition(s)` wrappers strictly inside `(...)` delimiters.
const RETAIL_PAREN_EDITION_RE =
  /\s*\(([A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}\s+Editions?)\)\s*$/i;

function splitTitleEditionSuffix(
  title: string,
  options: {
    allowGenericSingleWord?: boolean;
    allowDelimitedSpacePeel?: boolean;
    hasEntity?: (candidateTitle: string) => boolean;
  } = {},
): { base: string; suffix: string } | null {
  const trimmed = normalizeTypography(title || '');
  if (!trimmed) return null;

  if (options.hasEntity) {
    const resolved = resolveEditionSplitWithCatalog(trimmed, options.hasEntity);
    return resolved ? { base: resolved.base, suffix: resolved.suffix } : null;
  }

  for (const cand of generateEditionSplitCandidates(trimmed)) {
    if (cand.kind === 'plus') continue;
    if (cand.kind === 'space') {
      if (TEMPORAL_OR_PLATFORM_SPACE_EDITION_RE.test(trimmed)) {
        return { base: cand.base, suffix: cand.suffix };
      }
      if (
        !options.allowDelimitedSpacePeel &&
        // Safe regex boundary: guards against un-delimited space peel across subtitle punctuation when peeling generic `Edition`.
        /(?::|\s[-–—]\s)/.test(cand.base) &&
        // Safe regex boundary: confirms trimmed string ends with generic `"Edition(s)"` word.
        /\bEditions?\s*$/i.test(trimmed)
      ) {
        continue;
      }
      if (
        options.allowGenericSingleWord &&
        // Safe regex boundary: restricts un-delimited single-word peel to `<Word> Edition|Remastered|GOTY`.
        /^\S+\s+(?:Editions?|Remastered|GOTY)$/i.test(cand.suffix)
      ) {
        return { base: cand.base, suffix: cand.suffix };
      }
      continue;
    }
    return { base: cand.base, suffix: cand.suffix };
  }

  return null;
}

/**
 * Extracts a trailing physical edition or platform-edition suffix from a game title
 * while ignoring localized non-English edition tags.
 */
export function extractEditionSuffix(title: string): string | null {
  return splitTitleEditionSuffix(title)?.suffix ?? null;
}

/**
 * Separates retail/packaging edition wrappers (e.g. `Year One Edition`, `Day One Edition`,
 * `Premium Edition`, `Collector's Edition`, `iam8bit Exclusive Edition`, `(Retail Edition)`)
 * from a canonical title so verification feeds attach editions via `game_releases.variants`
 * onto the base game rather than creating unlinked duplicate `games` rows.
 *
 * Preserves non-English titles (`Pokemon - Goldene Edition`), standalone platform editions
 * (`Nintendo Switch 2 Edition`), remasters/cuts (`Remastered`, `Director's Cut`), and `+` DLC.
 */
export function extractPhysicalEditionForVariant(
  rawTitle: string,
  options: { hasEntity?: (candidateTitle: string) => boolean } = {},
): {
  baseTitle: string;
  edition: string | null;
} {
  // Safe regex boundary: collapses whitespace runs prior to extracting physical edition wrappers.
  let workingRaw = normalizeTypography(
    (rawTitle || '').replace(/\s+/g, ' ').trim(),
  );
  if (!workingRaw) return { baseTitle: '', edition: null };

  // Preserve explicit bracketed/parenthetical packaging tags like `[RETRO EDITION]` or `(Retail Edition)`
  // even when followed by promo/series brackets (`[PREMIUM EDITION GAMES SERIES 10]`) before structural cleanup.
  let bracketEdition: string | null = null;
  let parenEdition: string | null = null;
  // Safe regex boundary: extracts bracketed `[... Edition(s)]` wrapper even before subsequent series brackets.
  const rawBracketMatch = workingRaw.match(
    /\s*\[([A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}\s+Editions?)\](?=\s*(?:\[|$))/i,
  );
  if (rawBracketMatch && rawBracketMatch.index !== undefined) {
    const candidateBase = workingRaw.slice(0, rawBracketMatch.index).trim();
    if (
      candidateBase.length >= 3 &&
      !NON_ENGLISH_EDITION_RE.test(rawBracketMatch[1])
    ) {
      // Safe regex boundary: title-cases ASCII initial characters of extracted bracketed edition string.
      bracketEdition = rawBracketMatch[1]
        .trim()
        .toLowerCase()
        .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
      workingRaw = (
        candidateBase +
        workingRaw.slice(rawBracketMatch.index + rawBracketMatch[0].length)
      ).trim();
    }
  }
  // Safe regex boundary: extracts parenthetical `(... Edition(s))` wrapper prior to trailing bracket metadata.
  const rawParenMatch = workingRaw.match(
    /\s*\(([A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}\s+Editions?)\)(?=\s*(?:\(|\[|$))/i,
  );
  if (rawParenMatch && rawParenMatch.index !== undefined) {
    const candidateBase = workingRaw.slice(0, rawParenMatch.index).trim();
    if (
      candidateBase.length >= 3 &&
      !NON_ENGLISH_EDITION_RE.test(rawParenMatch[1])
    ) {
      parenEdition = rawParenMatch[1].trim();
      workingRaw = (
        candidateBase +
        workingRaw.slice(rawParenMatch.index + rawParenMatch[0].length)
      ).trim();
    }
  }

  const preCleaned = stripRetailPreorderAndPlatformTrailer(workingRaw);
  if (!preCleaned) return { baseTitle: '', edition: null };

  let working = preCleaned;
  const bracketEdMatch = working.match(RETAIL_BRACKET_EDITION_RE);
  if (bracketEdMatch && bracketEdMatch.index !== undefined) {
    const candidateBase = working.slice(0, bracketEdMatch.index).trim();
    if (
      candidateBase.length >= 3 &&
      !NON_ENGLISH_EDITION_RE.test(bracketEdMatch[1])
    ) {
      working = candidateBase;
      if (!bracketEdition) {
        // Safe regex boundary: title-cases ASCII initial characters of extracted trailing bracket edition label.
        bracketEdition = bracketEdMatch[1]
          .trim()
          .toLowerCase()
          .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
      }
    }
  }
  const parenMatch = working.match(RETAIL_PAREN_EDITION_RE);
  if (parenMatch && parenMatch.index !== undefined) {
    const candidateBase = working.slice(0, parenMatch.index).trim();
    if (
      candidateBase.length >= 3 &&
      !NON_ENGLISH_EDITION_RE.test(parenMatch[1])
    ) {
      working = candidateBase;
      if (!parenEdition) {
        parenEdition = parenMatch[1].trim();
      }
    }
  }

  // Handle stacked Switch 2 wrapper after an inner packaging edition:
  // e.g. "Sonic Racing: CrossWorlds - Year One Edition Nintendo Switch 2 Edition"
  // Always normalize to Option A ("<Base> - Nintendo Switch 2 Edition")
  // Safe regex boundary: peels stacked trailing `Nintendo Switch 2 Edition` wrapper after an inner edition suffix.
  const stackedSw2Match = working.match(
    /^(.{3,}?)(?:\s*[:|\-–—]\s*|\s+)((?:Nintendo\s+)?Switch\s*2\s+Editions?)$/i,
  );
  if (stackedSw2Match) {
    const inner = stackedSw2Match[1].trim();
    const innerSplit = splitTitleEditionSuffix(inner, {
      allowGenericSingleWord: true,
      hasEntity: options.hasEntity,
    });
    if (
      innerSplit &&
      !innerSplit.suffix.startsWith('+') &&
      !PLATFORM_EDITION_ONLY_RE.test(innerSplit.suffix) &&
      !isStandaloneContentReissueSuffix(innerSplit.suffix) &&
      !NON_ENGLISH_EDITION_RE.test(innerSplit.suffix)
    ) {
      return {
        baseTitle: formatSwitch2EditionTitle(innerSplit.base),
        edition: innerSplit.suffix,
      };
    }
  }

  const split = splitTitleEditionSuffix(working, {
    allowGenericSingleWord: true,
    hasEntity: options.hasEntity,
  });
  if (
    split &&
    !split.suffix.startsWith('+') &&
    !PLATFORM_EDITION_ONLY_RE.test(split.suffix) &&
    !isStandaloneContentReissueSuffix(split.suffix) &&
    !NON_ENGLISH_EDITION_RE.test(split.suffix)
  ) {
    return {
      baseTitle: split.base,
      edition: bracketEdition
        ? `${split.suffix}, ${bracketEdition}`
        : split.suffix,
    };
  }

  const fallbackEdition = bracketEdition || parenEdition;
  if (fallbackEdition) {
    return {
      baseTitle: working,
      edition: fallbackEdition,
    };
  }

  return { baseTitle: preCleaned, edition: null };
}

function isStandaloneContentReissueSuffix(suffix: string): boolean {
  // Safe regex boundary: closed set of distinct content/remaster editions preserved as separate catalog titles rather than flattened to variant labels.
  return /^(?:Director'?s?\s+Cut|Extended\s+Cut|Remastered|HD\s+Remaster(?:ed)?|Remake|Final\s+Cut)$/i.test(
    suffix.trim(),
  );
}

/**
 * Splits a string on ` & ` or ` and ` separators while keeping double-quoted
 * substrings intact (e.g. `Shin chan: "Me and the Professor" & "Shiro of Coal Town"`).
 */
function splitOutsideQuotes(input: string, separatorRe: RegExp): string[] {
  const tokens: string[] = [];
  let inQuotes = false;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"' || ch === '“' || ch === '”') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      const rest = input.slice(i);
      const m = rest.match(separatorRe);
      if (m && m.index === 0) {
        tokens.push(input.slice(start, i));
        i += m[0].length - 1;
        start = i + 1;
      }
    }
  }
  tokens.push(input.slice(start));
  return tokens;
}

function cleanComboPart(part: string): string {
  // Safe regex boundary: strips outer curly/straight quotation marks around constituent combo titles.
  return part
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .trim();
}

/**
 * Extracts constituent single-game titles from genuine physical multi-game
 * cartridges/discs using grammatical structure and optional entity verification.
 *
 * When `options.hasStandaloneGame` is provided, ambiguous `A + B`, shared-prefix
 * `A/B`, and natural `A & B` splits are verified against actual catalog/IGDB entities
 * instead of relying on hardcoded game or DLC keyword blacklists.
 */
export function parseComboCartConstituentTitles(
  title: string,
  options: { hasStandaloneGame?: (candidateTitle: string) => boolean } = {},
): string[] {
  const framed = stripStructuralStoreFraming(normalizeTypography(title || ''), {
    stripAllBrackets: true,
  });
  const edStripped = splitTitleEditionSuffix(framed);
  // Safe regex boundary: collapses whitespace runs after stripping packaging edition suffix.
  const raw = (
    edStripped && !edStripped.suffix.startsWith('+') ? edStripped.base : framed
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return [];

  // Do not split generic Trilogy/Collection/Anthology umbrella titles lacking explicit constituent names or numbered series
  if (
    // Safe regex boundary: guards generic `Trilogy`/`Quadrilogy`/`Anthology` umbrellas lacking `+`/`/` delimiters or `1, 2 & 3` series syntax.
    /\b(?:trilogy|quadrilogy|anthology)\b/i.test(raw) &&
    !/[+/]/.test(raw) &&
    !/\b1\s*,\s*2\s*(?:,?\s*(?:&|\band\b)|\+|\/)\s*3\b/i.test(raw)
  ) {
    return [];
  }

  // Safe regex boundary: structural leading multi-game wrapper prefix check (`2 Games in 1`, `Double Pack`, `<Franchise> Bundle:`).
  const hadExplicitComboPrefix =
    /^(?:\d+\s*(?:games?\s+in\s+(?:1|one)|in\s+(?:1|one)(?:\s+(?:game|super)\s+pack)?|game\s+(?:bundle|pack))!?|double\s+pack|triple\s+pack|dual\s+pack|twin\s+pack|.+?\s+bundle)(?:\s*[-:]\s*|\s+)/i.test(
      raw,
    );
  // Safe regex boundary: structural trailing multi-game packaging suffix check (`Double Pack`, `Bundle`).
  const hadExplicitComboSuffix =
    /\s+(?:dual|double|triple|twin)\s+pack(?:\s+edition)?\s*$/i.test(raw) ||
    /\s+(?:game\s+)?bundle\s*$/i.test(raw);
  const hasExplicitComboWrapper =
    hadExplicitComboPrefix || hadExplicitComboSuffix;

  const body = raw
    // Safe regex boundary: strips explicit leading multi-game pack prefixes.
    .replace(
      /^(?:\d+\s*(?:games?\s+in\s+(?:1|one)|in\s+(?:1|one)(?:\s+(?:game|super)\s+pack)?|game\s+(?:bundle|pack))!?|double\s+pack|triple\s+pack|twin\s+pack|dual\s+pack)(?:\s*[-:]\s*|\s+)/i,
      '',
    )
    // Safe regex boundary: strips anchored `<Host> Bundle:` prefix wrapper.
    .replace(/^(?:the\s+)?[^:-]{3,35}\s+bundle\s*[-:]\s*/i, '')
    // Safe regex boundary: strips trailing dual/double/triple/twin pack suffix.
    .replace(/\s+(?:dual|double|triple|twin)\s+pack(?:\s+edition)?\s*$/i, '')
    // Safe regex boundary: strips trailing `Game Bundle` / `Bundle` packaging suffix.
    .replace(/\s+(?:game\s+)?bundle\s*$/i, '')
    .trim();

  // Shorthand numbered trilogies: "Trine 1, 2, & 3", "Spyro 1, 2 & 3 Collection"
  // Safe regex boundary: grammatical `<Base> 1, 2 & 3` numbered trilogy shorthand splitter.
  const numTriple = body.match(
    /^(.{3,}?)\s+1\s*,\s*2\s*(?:,?\s*(?:&|\band\b)|\+|\/)\s*3(?:\s+(?:Complete\s+)?(?:Collection|Pack|Trilogy|Edition))?$/i,
  );
  if (numTriple) {
    // Safe regex boundary: strips dangling separator punctuation from trilogy base title.
    const base = numTriple[1].replace(/[-:]\s*$/, '').trim();
    // Safe regex boundary: rejects `"Volume 1, 2 & 3"` compilation volumes from shorthand numeric trilogy expansion.
    if (base.length >= 3 && !/\bvolume$/i.test(base)) {
      return [base, `${base} 2`, `${base} 3`];
    }
  }

  // Shorthand numbered pairs: "Yakuza Kiwami 1+2", "Giana Sisters 1&2", "Athena 1+2 Helion Collection"
  // Safe regex boundary: grammatical `<Base> 1+2` / `<Base> 1 & 2` numbered pair shorthand splitter.
  const numPair = body.match(
    /^(.{3,}?)\s+1\s*(?:\+|\/|&|\band\b)\s*2(?:\s+(?:Complete\s+Edition|Collector'?s?\s+Edition|Standard\s+Edition|Definitive\s+Edition|(?!Volume\b)[A-Za-z0-9]+\s+(?:Collection|Pack)))?$/i,
  );
  if (numPair) {
    // Safe regex boundary: strips dangling separator punctuation from numbered pair base title.
    const base = numPair[1].replace(/[-:]\s*$/, '').trim();
    // Safe regex boundary: rejects `"Volume 1+2"` compilation volumes from shorthand numeric pair expansion.
    if (base.length >= 3 && !/\bvolume$/i.test(base)) {
      return [base, `${base} 2`];
    }
  }

  const normalizeSplitParts = (parts: string[]): string[] => {
    const cleaned = parts.map(cleanComboPart).filter((p) => p.length >= 2);
    if (cleaned.length < 2) return [];
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const part of cleaned) {
      const k = normalizeTitleForMatching(part);
      if (k && !seen.has(k)) {
        seen.add(k);
        deduped.push(part);
      }
    }
    return deduped.length >= 2 ? deduped : [];
  };

  // 1. Explicit " + " delimiter ("Sonic Mania + Team Sonic Racing")
  // Safe regex boundary: splits explicit spaced `" + "` combo separator when splitting multi-game carts.
  if (/\s+\+\s+/.test(body)) {
    // Safe regex boundary: splits `body` on spaced `" + "` validated above.
    const parts = body.split(/\s+\+\s+/);
    if (parts.length >= 2) {
      // Handle leading number continuation like "Atari Recharged Collection 3 + 4"
      // Safe regex boundary: matches numeric continuation right-hand side (`"Title 3 + 4"`).
      if (parts.length === 2 && /^\d+$/.test(parts[1].trim())) {
        // Safe regex boundary: extracts `<Stem> <N>` left-hand side prefix for numeric continuation combo (`3 + 4`).
        const prefixNum = parts[0].trim().match(/^(.+?)\s+(\d+)$/);
        if (prefixNum) {
          return normalizeSplitParts([
            parts[0],
            `${prefixNum[1].trim()} ${parts[1].trim()}`,
          ]);
        }
      }
      const rightSide = parts[parts.length - 1].trim();
      // Safe regex boundary: excludes explicit expansion/DLC suffixes (`Pass`, `Expansion`, `DLC`) from multi-game combo splits.
      const rightIsExplicitExpansionSyntax = /\b(?:pass|expansion|dlc)\b/i.test(
        rightSide,
      );
      if (options.hasStandaloneGame) {
        const resolved = normalizeSplitParts(parts);
        if (
          resolved.length >= 2 &&
          !rightIsExplicitExpansionSyntax &&
          options.hasStandaloneGame(rightSide)
        ) {
          return resolved;
        }
        return [];
      }
      if (!rightIsExplicitExpansionSyntax) {
        return normalizeSplitParts(parts);
      }
    }
  }

  // 2. Explicit slash delimiter with grammatical / entity-verified shared franchise prefix
  // e.g. "Star Wars Jedi Outcast/Jedi Academy" -> ["Star Wars Jedi Outcast", "Star Wars Jedi Academy"]
  if (
    // Safe regex boundary: skips numeric ratios (1/2, Vol 1/2) and adjacent Roman numeral pairs (X/X-2, I/II) rather than game lists.
    /\s*\/\s*/.test(body) &&
    !/\b(?:\d+\/\d+|vol\.?\s*\d+\/\d+|[ivx]{1,4}\/[ivx]{1,4}(?:-\d+)?)\b/i.test(
      body,
    )
  ) {
    // Safe regex boundary: splits validated slash-delimited multi-game title segments.
    const slashParts = body.split(/\s*\/\s*/).map((s) => s.trim());
    if (
      slashParts.length >= 2 &&
      slashParts.length <= 4 &&
      slashParts.every((s) => s.length >= 4)
    ) {
      if (slashParts.length === 2 && !slashParts[1].includes(':')) {
        // Safe regex boundary: extracts shared `Franchise: SubA` colon prefix so `Franchise: SubB` expands cleanly.
        const sharedColon = slashParts[0].match(/^([^:]{3,}):\s+(.+)$/);
        if (sharedColon) {
          return normalizeSplitParts([
            slashParts[0],
            `${sharedColon[1].trim()}: ${slashParts[1]}`,
          ]);
        }
        // Safe regex boundary: tokenizes slash-split phrases on whitespace to test shared word prefixes against `hasStandaloneGame`.
        const firstWords = slashParts[0].split(/\s+/);
        // Safe regex boundary: tokenizes second slash segment on whitespace.
        const secondWords = slashParts[1].split(/\s+/);
        if (options.hasStandaloneGame && firstWords.length >= 2) {
          for (let k = firstWords.length - 1; k >= 1; k--) {
            const candSecond = `${firstWords.slice(0, k).join(' ')} ${slashParts[1]}`;
            if (options.hasStandaloneGame(candSecond)) {
              return normalizeSplitParts([slashParts[0], candSecond]);
            }
          }
        } else if (
          firstWords.length >= 4 &&
          secondWords.length === 2 &&
          firstWords[0].toLowerCase() !== secondWords[0].toLowerCase()
        ) {
          const prefixLen = firstWords.length - secondWords.length;
          if (prefixLen >= 1 && prefixLen <= 3) {
            const prefix = firstWords.slice(0, prefixLen).join(' ');
            return normalizeSplitParts([
              slashParts[0],
              `${prefix} ${slashParts[1]}`,
            ]);
          }
        }
      }
      if (
        !options.hasStandaloneGame ||
        hasExplicitComboWrapper ||
        slashParts.every((p) => options.hasStandaloneGame!(p))
      ) {
        return normalizeSplitParts(slashParts);
      }
      return [];
    }
  }

  // 3. Colon-prefixed shared franchise with "and" / "&" (requiring >= 2 words on each side and entity verification when provided)
  const colonIdx = body.indexOf(':');
  if (colonIdx > 2 && colonIdx < body.length - 6) {
    const prefix = body.slice(0, colonIdx).trim();
    const rest = body.slice(colonIdx + 1).trim();
    // Safe regex boundary: splits unquoted `&` / `and` separators inside colon-prefixed combo subtitles.
    const ampParts = splitOutsideQuotes(rest, /^\s+(?:&|and)\s+/i);
    if (
      ampParts.length === 2 &&
      !ampParts[1].includes(':') &&
      // Safe regex boundary: counts whitespace-delimited words (>= 2) per combo side.
      cleanComboPart(ampParts[0]).split(/\s+/).length >= 2 &&
      // Safe regex boundary: counts whitespace-delimited words (>= 2) per second combo side.
      cleanComboPart(ampParts[1]).split(/\s+/).length >= 2
    ) {
      const expanded = normalizeSplitParts([
        `${prefix}: ${cleanComboPart(ampParts[0])}`,
        `${prefix}: ${cleanComboPart(ampParts[1])}`,
      ]);
      if (
        expanded.length === 2 &&
        (!options.hasStandaloneGame ||
          expanded.every((p) => options.hasStandaloneGame!(p)))
      ) {
        return expanded;
      }
    }
  }

  // 4. Explicit Multi-Pack/Bundle wrapper with " & " or " and "
  // Safe regex boundary: checks closed multi-pack wrapper syntax (`N games in 1`, `Double Pack`, etc.) excluding generic `<Host> Bundle:`.
  const hadExplicitMultiPackWrapper =
    /^(?:\d+\s*(?:games?\s+in\s+(?:1|one)|in\s+(?:1|one)(?:\s+(?:game|super)\s+pack)?|game\s+(?:bundle|pack))!?|(?:double|triple|dual|twin)\s+pack)(?:\s*[-:]\s*|\s+)/i.test(
      raw,
    ) || /\s+(?:dual|double|triple|twin)\s+pack(?:\s+edition)?\s*$/i.test(raw);
  if (hasExplicitComboWrapper) {
    // Safe regex boundary: splits " & " or " and " combo delimiters outside quotation marks.
    const ampParts = splitOutsideQuotes(body, /^\s+(?:&|and)\s+/i);
    if (
      ampParts.length === 2 &&
      cleanComboPart(ampParts[0]).length >= 3 &&
      cleanComboPart(ampParts[1]).length >= 3
    ) {
      const cleaned = normalizeSplitParts(ampParts);
      if (
        cleaned.length === 2 &&
        (hadExplicitMultiPackWrapper ||
          !options.hasStandaloneGame ||
          cleaned.every((p) => options.hasStandaloneGame!(p)))
      ) {
        return cleaned;
      }
    }
  }

  // 5. Standalone dual-game `&` compilation ("Forza Motorsport & Xbox Live Arcade")
  // Safe regex boundary: splits explicit `" & "` dual-game titles when neither colon subtitle nor single-title ampersand phrase conflicts.
  if (/\s+&\s+/.test(body) && !/:\s*.*\s+&\s+/.test(body)) {
    // Safe regex boundary: splits unquoted `" & "` delimiter for dual-game candidates verified against `hasStandaloneGame`.
    const parts = splitOutsideQuotes(body, /^\s+&\s+/);
    if (
      parts.length === 2 &&
      // Safe regex boundary: counts whitespace-delimited words (>= 2) per first `&` side.
      cleanComboPart(parts[0]).split(/\s+/).length >= 2 &&
      // Safe regex boundary: counts whitespace-delimited words (>= 2) per second `&` side.
      cleanComboPart(parts[1]).split(/\s+/).length >= 2
    ) {
      const cleaned = normalizeSplitParts(parts);
      if (
        cleaned.length === 2 &&
        (!options.hasStandaloneGame ||
          cleaned.every((p) => options.hasStandaloneGame!(p)))
      ) {
        return cleaned;
      }
    }
  }

  return [];
}

export interface Switch2EditionParts {
  baseTitle: string;
  expansion: string | null;
}

// Safe regex boundary: closed grammar matching official Switch 2 Edition moniker variants (including truncated `Switch 2 Edition`, pipe/en-dash separators, and `+` suffixes) plus optional trailing expansion/bundle clause.
const SWITCH_2_EDITION_TITLE_RE =
  /^(.{2,}?)(?:\s*(?:[:|]|[-–—]+)\s*|\s+)(?:-\s*)?(?:Nintendo\s+)?Switch\s*2\s+Editions?\+?(?:\s*[-–—]+(?=$))?(?:\s*(?:(\+\s+.+?)|(:\s+[^:]+?)|(-\s+.+?)))?\s*$/i;

/**
 * Parses a title carrying a "Nintendo Switch 2 Edition" (or "Switch 2 Edition") moniker
 * into its base title and optional trailing expansion/bundle suffix (e.g. `+ Jamboree TV`,
 * `: Friendship Bundle`, `- Guidebook Pack`). Normalizes expansion-before-moniker ordering
 * (`... + "Infinite Castle" Character Pass Nintendo Switch 2 Edition`).
 */
export function parseSwitch2EditionTitle(
  title: string | null | undefined,
): Switch2EditionParts | null {
  // Safe regex boundary: collapses whitespace runs after Unicode normalization before Switch 2 Edition parsing.
  const clean = normalizeTypography(title || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;

  const match = clean.match(SWITCH_2_EDITION_TITLE_RE);
  if (!match) return null;

  // Safe regex boundary: strips dangling divider punctuation between base title and Switch 2 Edition moniker.
  let baseTitle = match[1].replace(/[\s:|\-–—]+$/, '').trim();
  if (baseTitle.length < 2) return null;

  let expansion: string | null = null;
  if (match[2]) {
    expansion = match[2].trim();
  } else if (match[3]) {
    // Safe regex boundary: normalizes colon spacing on trailing expansion/bundle clause.
    expansion = `: ${match[3].replace(/^:\s*/, '').trim()}`;
  } else if (match[4]) {
    // Safe regex boundary: normalizes hyphen spacing on trailing bundle clause.
    expansion = `- ${match[4].replace(/^-\s*/, '').trim()}`;
  }

  // Handle cases like `"Demon Slayer ... 2 + \"Infinite Castle\" Character Pass Nintendo Switch 2 Edition"`
  if (!expansion) {
    // Safe regex boundary: relocates explicit ` + <Pass|Expansion|DLC>` suffix placed ahead of the Switch 2 Edition moniker.
    const prePlus = baseTitle.match(
      /^(.{3,}?)\s+(\+\s+.+\b(?:pass|expansion|dlc)\b.*)$/i,
    );
    if (prePlus) {
      baseTitle = prePlus[1].trim();
      expansion = prePlus[2].trim();
    }
  }

  return { baseTitle, expansion };
}

/**
 * Formats a Nintendo Switch 2 Edition game title using Option A (official Nintendo Switch 2 branding):
 * `<Base Title> - Nintendo Switch 2 Edition[ + <Expansion>]`.
 */
export function formatSwitch2EditionTitle(
  baseTitle: string,
  expansion?: string | null,
): string {
  // Safe regex boundary: trims dangling divider punctuation from base title before attaching official Switch 2 Edition suffix.
  const base = normalizeTypography(baseTitle || '')
    .replace(/[\s:|\-–—]+$/, '')
    .trim();
  if (!base) return '';
  const core = `${base} - Nintendo Switch 2 Edition`;
  const exp = (expansion || '').trim();
  if (!exp) return core;
  if (exp.startsWith(':')) return `${core}${exp}`;
  if (exp.startsWith('+') || exp.startsWith('-')) return `${core} ${exp}`;
  return `${core} + ${exp}`;
}

/**
 * Normalizes any Nintendo Switch 2 Edition title variant (missing separator, `: `, `–`, `|`,
 * short `Switch 2 Edition`, `Edition+`, etc.) to Option A canonical branding.
 * Also fixes pipe-delimited edition titles (`| Legacy Edition`) and stuttered subtitle editions.
 */
export function normalizeSwitch2EditionTitle(title: string): string {
  const clean = normalizeTypography(title || '').trim();
  if (!clean) return '';
  const sw2 = parseSwitch2EditionTitle(clean);
  if (sw2) {
    return formatSwitch2EditionTitle(sw2.baseTitle, sw2.expansion);
  }
  return dedupeStutteredTitleEdition(clean);
}

/**
 * Removes redundant trailing word overlap between `base` and `suffix`
 * (e.g. base=`Wo Long: Fallen Dynasty`, suffix=`Fallen Dynasty Complete Edition` -> `Complete Edition`).
 * Returns `''` if stripping the overlap leaves empty or orphan bare `Edition(s)`.
 */
export function dedupeOverlappingEditionSuffix(
  base: string,
  suffix: string,
): string {
  const sClean = (suffix || '').trim();
  if (!sClean || sClean.startsWith('+')) return sClean;
  // Safe regex boundary: tokenizes alphanumeric lowercase words to detect exact suffix-to-prefix subtitle duplication.
  const normTok = (w: string) => w.toLowerCase().replace(/[^a-z0-9]/g, '');
  // Safe regex boundary: splits base title on whitespace for token overlap check.
  const baseWords = base.trim().split(/\s+/).map(normTok).filter(Boolean);
  // Safe regex boundary: splits edition suffix on whitespace for token overlap check.
  const suffixRawWords = sClean.split(/\s+/).filter(Boolean);
  const suffixWords = suffixRawWords.map(normTok).filter(Boolean);
  if (baseWords.length === 0 || suffixWords.length === 0) return sClean;

  const maxOverlap = Math.min(baseWords.length, suffixWords.length);
  for (let k = maxOverlap; k >= 1; k--) {
    let matches = true;
    for (let i = 0; i < k; i++) {
      if (baseWords[baseWords.length - k + i] !== suffixWords[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const rem = suffixRawWords.slice(k).join(' ').trim();
      // Safe regex boundary: detects orphan bare `"Edition(s)"` left after stripping overlapping subtitle tokens.
      if (!rem || /^Editions?$/i.test(rem)) {
        return '';
      }
      return rem;
    }
  }
  return sClean;
}

/**
 * Repairs stuttered subtitle editions (e.g. `Wo Long: Fallen Dynasty - Fallen Dynasty Complete Edition` ->
 * `Wo Long: Fallen Dynasty - Complete Edition`, `Dead Cells: Return to Castlevania - Return to Castlevania Edition`
 * -> `Dead Cells: Return to Castlevania Edition`) and normalizes pipe edition separators (`| Legacy Edition`).
 */
export function dedupeStutteredTitleEdition(title: string): string {
  // Safe regex boundary: collapses whitespace runs after typography normalization.
  const clean = normalizeTypography(title || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';

  const sw2 = parseSwitch2EditionTitle(clean);
  if (sw2) {
    return formatSwitch2EditionTitle(sw2.baseTitle, sw2.expansion);
  }

  // Normalize pipe edition delimiter: "EA Sports FIFA 22 | Legacy Edition" -> "EA Sports FIFA 22: Legacy Edition"
  // Safe regex boundary: matches pipe-separated trailing clause for edition-only delimiter cleanup.
  const pipeMatch = clean.match(/^(.{3,}?)\s*\|\s*(.+)$/);
  if (
    pipeMatch &&
    GRAMMATICAL_DELIMITED_EDITION_SUFFIX_RE.test(pipeMatch[2].trim())
  ) {
    const lhs = pipeMatch[1].trim();
    const rhs = pipeMatch[2].trim();
    // Safe regex boundary: joins normalized pipe edition with ` - ` when base has `:` or `!`/`?`, else `: `.
    return lhs.includes(':') || /[!?]$/.test(lhs)
      ? `${lhs} - ${rhs}`
      : `${lhs}: ${rhs}`;
  }

  // Dedupe stuttered `<Head>: <Sub> - <Sub> <Edition>`
  // Safe regex boundary: splits titles containing a spaced hyphen to detect repeated colon-subtitle tokens.
  const dashSplit = clean.match(/^(.{3,}?:.{2,}?)\s+-\s+(.+)$/);
  if (dashSplit) {
    const lhs = dashSplit[1].trim();
    const rhs = dashSplit[2].trim();
    // Safe regex boundary: confirms right-hand clause ends with a standard edition/reissue headword before de-stuttering.
    if (
      GRAMMATICAL_DELIMITED_EDITION_SUFFIX_RE.test(rhs) ||
      /\bEditions?$/i.test(rhs)
    ) {
      const deduped = dedupeOverlappingEditionSuffix(lhs, rhs);
      if (deduped !== rhs) {
        if (!deduped) {
          // rhs repeated the subtitle followed only by bare "Edition" (e.g. "Dead Cells: Return to Castlevania - Return to Castlevania Edition")
          // Safe regex boundary: avoids appending duplicate "Edition" if base already ends in "Edition".
          return /\bEditions?$/i.test(lhs) ? lhs : `${lhs} Edition`;
        }
        return `${lhs} - ${deduped}`;
      }
    }
  }

  return clean;
}

/**
 * Extracts a clean series/IP title stem from a display title for fallback canonical_series
 * assignment when IGDB `collections`/`franchises` metadata is absent. Strips Switch 2 Edition
 * monikers, platform trailers, editions/remasters, DLC `+` suffixes, trailing pipes, and
 * single-franchise multi-game bundle wrappers while preserving multi-IP compilations and
 * standalone titles like `Tony Hawk's Pro Skater 3 + 4`.
 */
export function extractSeriesTitleStem(title: string): string {
  // Safe regex boundary: strips trailing orphan pipe delimiter and collapses whitespace.
  let cur = normalizeTypography(title || '')
    .replace(/\s*\|\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cur) return '';

  for (let pass = 0; pass < 4; pass++) {
    const before = cur;

    cur = dedupeStutteredTitleEdition(cur);

    const sw2 = parseSwitch2EditionTitle(cur);
    if (sw2) {
      cur = sw2.baseTitle;
    }

    // Safe regex boundary: strips trailing delimited/spaced hardware platform qualifiers (`for Nintendo Switch`, `Nintendo Switch Version`, `- PS Vita`, `- Xbox Seriex`) from fallback series stem.
    cur = cur
      .replace(RETAIL_DELIMITED_PLATFORM_TRAILER_RE, '')
      .replace(RETAIL_BRACKET_PLATFORM_TRAILER_RE, '')
      .replace(RETAIL_PAREN_PLATFORM_TRAILER_RE, '')
      .replace(RETAIL_BARE_PLATFORM_TRAILER_RE, '$1')
      .replace(
        /(?:\s*[:|\-–—]\s*|\s+)(?:(?:Nintendo\s+)?Switch(?:\s*2)?\s+(?:Editions?|Version)|Nintendo\s+Switch|Xbox\s+One\s+Edition|Xbox\s+360\s+Edition|Xbox\s+Serie[sx](?:\s+[XS])?)\s*$/i,
        '',
      )
      .replace(/\s+Ver\.?\s*$/i, '')
      .trim();

    // Strip `+ <Expansion/DLC>` (unless explicit multi-game combo)
    // Safe regex boundary: strips trailing ` + <expansion/DLC>` suffix when not part of an explicit Pack/Bundle title.
    const plusMatch = cur.match(/^(.{3,}?)\s+\+\s+(.+)$/);
    if (
      plusMatch &&
      // Safe regex boundary: preserves explicit `Bundle`/`Double Pack` titles for single-IP multi-game collapse below.
      !/\b(?:dual|double|triple|twin)\s+pack\b|\bbundle\b/i.test(cur) &&
      !/^\d+$/.test(plusMatch[2].trim())
    ) {
      cur = plusMatch[1].trim();
    }

    const edSplit = splitTitleEditionSuffix(cur, {
      allowGenericSingleWord: true,
      allowDelimitedSpacePeel: true,
    });
    if (edSplit && !edSplit.suffix.startsWith('+')) {
      cur = edSplit.base;
    }

    // Safe regex boundary: strips remaining closed reissue/edition wrappers (`Complete`, `HD Remaster`, `RePOP`, `Legacy Edition`) for series grouping.
    cur = cur
      .replace(
        /(?:\s*[:|\-–—]\s*|\s+)(?:(?:HD\s+)?Remaster(?:ed)?|RePOP|(?:Director'?s?|Extended|Final)\s+Cut|(?:Complete|Definitive|Deluxe|Special|Legacy|Collector'?s?|Extended|Enhanced|Anniversary|GOTY|Game\s+of\s+the\s+Year)\s+Editions?|Complete)\s*$/i,
        '',
      )
      .replace(/\s*\|\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim();

    // Collapse single-IP bundle/multi-pack wrappers ("Octopath Traveler + Octopath Traveler II Bundle",
    // "Watch Dogs 1+2 Double Pack", "Subnautica + Subnautica Below Zero Double Pack", "Borderlands Triple Pack").
    // Safe regex boundary: detects explicit Pack/Bundle wrapper tokens before checking constituent single-IP equivalence.
    if (
      /\b(?:(?:dual|double|triple|twin)\s+pack|trilogy\s+bundle|bundle)\s*$/i.test(
        cur,
      )
    ) {
      const constituents = parseComboCartConstituentTitles(cur);
      if (constituents.length >= 2) {
        const stripTailNum = (s: string) =>
          s
            // Safe regex boundary: strips trailing Roman numeral (`I..XVI`) or Arabic sequel digit from constituent bundle titles.
            .replace(
              /\s+(?:XVI|XV|XIV|XIII|XII|XI|X|IX|VIII|VII|VI|V|IV|III|II|I|\d+)\s*$/i,
              '',
            )
            .trim();
        const stems = constituents.map(stripTailNum).filter(Boolean);
        if (stems.length >= 2) {
          const firstNorm = normalizeTitleForMatching(stems[0]);
          const allSame = stems.every(
            (st) => normalizeTitleForMatching(st) === firstNorm,
          );
          // Safe regex boundary: counts whitespace-delimited words in first constituent stem.
          const firstWordsCount = stems[0].split(/\s+/).filter(Boolean).length;
          const firstIsSharedPrefix =
            firstNorm.length >= 5 &&
            (firstWordsCount >= 2 || stems[0].length >= 6) &&
            stems.every((st) =>
              normalizeTitleForMatching(st).startsWith(firstNorm),
            );
          if (allSame || firstIsSharedPrefix) {
            cur = stems[0];
          }
        }
      } else {
        // Single-title pack/bundle like "Turok Trilogy Bundle", "Borderlands Triple Pack", "A Plague Tale Bundle"
        // Safe regex boundary: peels explicit `<IP> Trilogy Bundle` / `<IP> Double/Triple Pack` / `<IP> Bundle` packaging tail.
        const singleBundle = cur.match(
          /^(.{3,}?)(?:\s*[-:]\s*|\s+)(?:Trilogy\s+(?:Bundle|Pack)|(?:Twin|Dual|Double|Triple)\s+Pack(?:\s+Edition)?|(?:Game\s+)?Bundle)\s*$/i,
        );
        if (singleBundle) {
          cur = singleBundle[1].trim();
        }
      }
    }

    if (cur === before || cur.length < 2) break;
  }

  return cur;
}

/**
 * Resolves a consistent parent `games.title` from a source/DAT title and an optional IGDB
 * canonical `name`, adopting IGDB's clean base typography while preserving distinct physical
 * editions, platform editions (e.g. Nintendo Switch 2 Edition), and DLC add-ons.
 */
export function resolveCanonicalDisplayTitle(
  sourceTitle: string,
  igdbName?: string | null,
): string {
  const srcClean = dedupeStutteredTitleEdition((sourceTitle || '').trim());
  const igdbClean = dedupeStutteredTitleEdition((igdbName || '').trim());
  if (!igdbClean) return srcClean;
  if (!srcClean) return igdbClean;

  // Enforce Option A ("<Base Title> - Nintendo Switch 2 Edition[ + <Expansion>]")
  // whenever either side carries the Switch 2 Edition moniker.
  const srcSw2 = parseSwitch2EditionTitle(srcClean);
  const igdbSw2 = parseSwitch2EditionTitle(igdbClean);
  if (srcSw2 || igdbSw2) {
    const resolvedBase = igdbSw2
      ? igdbSw2.baseTitle
      : resolveCanonicalDisplayTitle(srcSw2!.baseTitle, igdbClean);
    const expansion = srcSw2?.expansion || igdbSw2?.expansion || null;
    return formatSwitch2EditionTitle(resolvedBase, expansion);
  }

  const igdbNorm = normalizeTitleForMatching(igdbClean);
  if (normalizeTitleForMatching(srcClean) === igdbNorm) {
    return igdbClean;
  }

  const joinBaseAndSuffix = (base: string, rawSuffix: string): string => {
    const suffix = dedupeOverlappingEditionSuffix(base, rawSuffix);
    if (!suffix) return base;
    if (suffix.startsWith('+')) {
      return `${base} ${suffix}`;
    }
    // Safe regex boundary: joins edition suffix with ` - ` instead of `: ` when base already contains `:` or ends in `!`/`?`.
    if (base.includes(':') || /[!?]$/.test(base)) {
      return `${base} - ${suffix}`;
    }
    return `${base}: ${suffix}`;
  };

  // Prefer an exact entity-verified grammatical split against igdbClean first
  const entitySplit = resolveEditionSplitWithCatalog(
    srcClean,
    (cand) => normalizeTitleForMatching(cand) === igdbNorm,
  );
  if (entitySplit) {
    return joinBaseAndSuffix(igdbClean, entitySplit.suffix);
  }

  const srcEd = splitTitleEditionSuffix(srcClean, {
    allowGenericSingleWord: true,
  });
  if (!srcEd) {
    // Preserve colon-delimited expansion subtitles when IGDB only matched the bare base title
    // (e.g. "Shovel Knight: Treasure Trove" vs "Shovel Knight") while stripping DAT dash taglines
    // ("Driver - You Are the Wheelman" -> "Driver").
    const colonIdx = srcClean.indexOf(':');
    if (
      colonIdx > 1 &&
      normalizeTitleForMatching(srcClean.slice(0, colonIdx)) === igdbNorm
    ) {
      return `${igdbClean}: ${srcClean.slice(colonIdx + 1).trim()}`;
    }
    return igdbClean;
  }

  const igdbEd = splitTitleEditionSuffix(igdbClean, {
    allowGenericSingleWord: true,
  });
  if (
    igdbEd &&
    normalizeTitleForMatching(srcEd.suffix) ===
      normalizeTitleForMatching(igdbEd.suffix)
  ) {
    return igdbClean;
  }

  const igdbBase = igdbEd ? igdbEd.base : igdbClean;
  if (igdbBase.toLowerCase().includes(srcEd.suffix.toLowerCase())) {
    return igdbClean;
  }

  return joinBaseAndSuffix(igdbBase, srcEd.suffix);
}
