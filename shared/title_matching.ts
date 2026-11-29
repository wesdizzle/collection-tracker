/**
 * @file title_matching.ts
 * @description Refined title normalization and matching utility library.
 * It maps and compares game titles from user collection databases against No-Intro/Redump DAT files.
 * It avoids alphabetical word scrambling, supports fractional title-slashes,
 * resolves subtitles, and handles parenthetical bonus disc collisions.
 */

/**
 * Normalizes Unicode curly quotes/apostrophes, dashes, and trademark symbols
 * cleanly at ingress while preserving display multiplication symbols (`Hunter×Hunter`).
 */
export function normalizeTypography(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/[\u2018\u2019\u201B\u2032`]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[™®]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Converts spaced Unicode multiplication crosses (`Raiden IV × MIKADO Remix`)
 * to ASCII ` x ` for IGDB querying without disturbing compact titles like `Hunter×Hunter`.
 */
export function normalizeSpacedMultiplicationCross(raw: string): string {
  if (!raw) return '';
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
  t = t.replace(/'s\b/g, '');

  t = t.replace(/&/g, 'and');

  // Normalize visual character substitutions like $ -> s (e.g. Game$! -> Games!)
  t = t.replace(/\$/g, 's');

  // Handle transliterations and macrons
  t = t.replace(/oo/g, 'o').replace(/uu/g, 'u');
  t = t.replace(/cch/g, 'tch');

  // Normalize common spelling discrepancies
  t = t.replace(/mega\s+man/g, 'megaman');
  t = t.replace(/pac\s+man/g, 'pacman');
  t = t.replace(/super\s+mario/g, 'supermario');

  // Remove publisher prefixes/suffixes (preserving differentiating franchise nouns such as "lego" and "the hedgehog")
  t = t.replace(
    /\b(disney|sega|nintendo|sony|microsoft|capcom|konami|namco|square enix|square|enix|atari|ubisoft|ea|marvel|sid meiers?|tom clancys?|nickelodeon|lara croft)s?\b/gi,
    '',
  );

  // Normalize common special disc descriptors to "bonus disc"
  t = t.replace(/\b(tokusei|kakuchou|special)\s+disc\b/gi, 'bonus disc');

  // Normalize diacritics
  t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // Strip non-alphanumeric characters but keep spaces for word splitting
  t = t.replace(/[^a-z0-9\s]/g, ' ');

  // Filter out trailing platform suffixes from database titles (e.g. "Plants vs. Zombies DS" -> "Plants vs. Zombies")
  t = t.replace(
    /\b(ds|gba|gbc|n64|nes|snes|ps3|ps2|ps1|wii|xbox|3ds)\b$/gi,
    '',
  );

  // Filter out common articles and prepositions
  t = t.replace(
    /\b(the|a|an|and|in|of|for|with|on|at|to|by|or|from|version|edition)\b/gi,
    '',
  );

  // Split into words, filter empty ones, and join preserving natural order
  const words = t.split(/\s+/).filter((w) => w.length > 0);
  const cleanTitle = words.join('');

  // Documented historical DAT/IGDB title redirects (cross-regional titles, slash/trilogy naming,
  // and un-subtitled DAT names) that never collapse distinct editions or combo releases.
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
      'finalfantasyivipixelremastercollection',
    glover: 'gloverqubyteclassics',
    groundedfullyyoked: 'groundedfullyyolked',
    octodaddadliestcatch: 'octodaddeadliestcatch',
    oddworldmunchoddysee: 'oddworldmunchoddysseyhd',
    oddworldnewntasty: 'oddworldabeoddyseenewntasty',
    pacmance2: 'pacmanchampionship2',
    slycollection: 'slycoopercollection',
  };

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

  const gameAlts = gameTitle
    .split(/(?<!\d)[~/](?!\d)/)
    .map((s) => s.trim())
    .filter(Boolean);

  // If the game title contains alternative delimiters, also include the full unsplit title
  // as a candidate. This is crucial for matching compilation releases (e.g., "Marble Madness / Klax").
  if (gameTitle.includes('/') || gameTitle.includes('~')) {
    gameAlts.push(gameTitle);
  }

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
      // Normalize hyphenated dimensions like "3-D" or "2-D" to "3d" / "2d" so they are not parsed as standalone numbers
      const lower = str.toLowerCase().replace(/\b(\d+)-d\b/g, '$1d');
      const wordNumbers = [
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
      ];
      for (const word of wordNumbers) {
        if (new RegExp(`\\b${word}\\b`).test(lower)) {
          tokens.add(word);
        }
      }
      const romanNumerals = [
        'ii',
        'iii',
        'iv',
        'v',
        'vi',
        'vii',
        'viii',
        'ix',
        'x',
      ];
      for (const rom of romanNumerals) {
        if (new RegExp(`\\b${rom}\\b`).test(lower)) {
          tokens.add(rom);
        }
      }
      const digits = lower.match(/\b\d+\b/g);
      if (digits) {
        for (const d of digits) {
          tokens.add(d);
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
      gNorm.replace(/ou/g, 'o') === rNorm.replace(/ou/g, 'o'))
  ) {
    return true;
  }

  // Do not allow parenthetical bonus discs to fuzzy-match a different base title via dash/colon splitting
  if (
    !isZeldaMQ &&
    /\bbonus\s+(?:disc|dvd|cd)\b/i.test(rawLower) &&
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
  const rSegments = rAlt
    .split(/(?:\s+-\s+|:)/)
    .map((s) => s.trim())
    .filter(Boolean);
  const rSegmentNorms = rSegments.map((s) => normalizeTitleForMatching(s));

  const gSegments = gTitle
    .split(/(?:\s+-\s+|:)/)
    .map((s) => s.trim())
    .filter(Boolean);
  const gSegmentNorms = gSegments.map((s) => normalizeTitleForMatching(s));

  const GENERIC_DESCRIPTOR_NORMS = new Set(['pack', 'bundle', 'game']);

  const isAcronymOf = (acronym: string, fullTitle: string): boolean => {
    const cleanAcro = acronym.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    if (cleanAcro.length < 2 || cleanAcro.length > 6) return false;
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
): boolean {
  if (titlesMatch(gameTitle, releaseTitle, rawReleaseName, platformId)) {
    return true;
  }

  if (!alternativeNames || alternativeNames.length === 0) {
    return false;
  }

  const effectiveRegion =
    `${releaseRegion || ''} ${rawReleaseName || ''}`.toLowerCase();
  const isJapanRelease = /\b(japan|jp|jpn|asia|world)\b/i.test(effectiveRegion);
  const isEuropeRelease =
    /\b(europe|eu|eur|uk|australia|germany|france|spain|italy|netherlands|sweden|scandinavia|world)\b/i.test(
      effectiveRegion,
    );
  const isRussiaRelease = /\b(russia|russian|ru|cis)\b/i.test(effectiveRegion);
  const isChinaRelease =
    /\b(china|chinese|taiwan|hong kong|asia|world)\b/i.test(effectiveRegion);
  const isKoreaRelease = /\b(korea|korean|kor|asia|world)\b/i.test(
    effectiveRegion,
  );

  const gLower = gameTitle.toLowerCase().trim();
  const NON_LATIN_SCRIPT_REGEX =
    /[\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Thai}]/u;
  const releaseHasNonLatin =
    NON_LATIN_SCRIPT_REGEX.test(releaseTitle) ||
    (rawReleaseName ? NON_LATIN_SCRIPT_REGEX.test(rawReleaseName) : false);

  for (const alt of alternativeNames) {
    if (!alt?.name) continue;
    const altName = alt.name.trim();

    // Require at least 4 Latin alphanumeric characters to avoid matching CJK-only strings or short acronyms (e.g. "RE2", "DQ3")
    const alphaNum = altName.replace(/[^a-zA-Z0-9]/g, '');
    if (alphaNum.length < 4) continue;

    const commentLower = (alt.comment || '').toLowerCase();
    if (
      commentLower.includes('acronym') ||
      commentLower.includes('abbreviation') ||
      commentLower.includes('working title')
    ) {
      continue;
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
    const isEuropeanComment =
      commentLower.includes('europe') ||
      commentLower.includes('pal') ||
      commentLower.includes('uk') ||
      commentLower.includes('australian') ||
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
      return true;
    }
  }

  return false;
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
    out = out.replace(/^\[?\s*pre-?order\s*\]?\s*[:-]?\s*/i, '');
  }
  return out
    .replace(/^BACKERS\s*[-:]\s*DE#\d+\s*[-:]?\s*/i, '')
    .replace(BOUTIQUE_CATALOG_PREFIX_RE, '')
    .trim();
}

const LGN_PIPE_PLATFORM_TOKEN =
  '(?:(?:Nintendo\\s+)?Switch(?:\\s+2)?|NSW2?|PlayStation\\s*[1-5]|PS[1-5]|PlayStation\\s*Vita|PS\\s*Vita|PSVR2?|Xbox\\s+Series\\s+[XS](?:[|/]S)?|Xbox\\s+One|3DS)';

/**
 * Strips trailing pipe-delimited platform lists emitted in news headlines
 * (e.g. "Game | PlayStation 5, , Xbox Series X|S") without stripping legitimate
 * multi-game bundle separators like "Game A | Game B".
 */
export function stripLgnPlatformPipeTrailer(title: string): string {
  if (!title) return '';
  return title
    .replace(
      new RegExp(
        `\\s*\\|(?:\\s*,|\\s*\\/|\\s*&|\\s+and\\b|\\s+)*(?:${LGN_PIPE_PLATFORM_TOKEN})(?:\\s*,|\\s*\\/|\\s*&|\\s+and\\b|\\s+|${LGN_PIPE_PLATFORM_TOKEN})*$`,
        'i',
      ),
      '',
    )
    .replace(/\s*\|\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const RETAIL_TRAILING_PLATFORM_PATTERN =
  '(?:(?:\\((?:PS[1-5]|PSV|PSVR2?|XB1|XSX|NSW2?)\\)\\s*)?(?:Sony\\s+PlayStation\\s*VR2?|PlayStation\\s*VR2|PSVR2|PlayStation\\s*VR|PSVR|Play(?:Station|sation)\\s*[12345]|PS[12345]|PlayStation\\s*Vita|PS\\s*Vita|Vita|PlayStation\\s*Portable|PSP|New\\s+(?:Nintendo\\s+)?3DS(?:\\s*(?:&|and|/|,)\\s*(?:New\\s+)?2DS)?(?:\\s+Systems)?|Nintendo\\s*Switch\\s*2?|Switch\\s*2?|NSW2?|Nintendo\\s*3DS|3DS|Nintendo\\s*DS|NDS|DS|Wii\\s*U|Nintendo\\s*Wii|Wii|Game\\s*Boy\\s*Color|GBC|Game\\s*Boy\\s*Advance|GBA|Xbox\\s*Series\\s*[XS](?:\\|[XS])?|XSX|Xbox\\s*One|XB1|Xbox\\s*360|Sega\\s*Dreamcast|Dreamcast))';

const RETAIL_MERCH_ADDON_SUFFIX_RE =
  /\s*(?:\+\s*(?:store\s+exclusive|exclusive\s+key\s+art|vinyl|soundtrack|ost|art\s*book|enamel\s+pin|pin\s+set|slipcover|poster|plush(?:ie)?)\b.*|\(\s*with\s+exclusive\b[^)]*\)|\s+(?:(?:collector['’]?s?\s+edition\s+)?plushie|special\s+book|book|yunomi\s+cup\s+(?:ce|le)|nendoroid\s+(?:doll|figure|petit|plus|pin)\s*(?:ce|le)?)\s+bundle\b.*)$/i;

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
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Moves a trailing inverted English article (", The", ", A", ", An") to the front
 * so downstream edition extraction and IGDB lookup see natural word order.
 */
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
const METADATA_BRACKET_INNER_RE =
  /\b(?:free\s*shipping|pre-?order|pre-?owned|used|new|sealed|cib|loose|disc\s+only|import|jpim|multi-?lan(?:g|guage|ugage)?|multi-?region|english|no\s+english|plays\s+in\s+english|bilingual|usa|us|can|esrb?|pegi|pal|eur(?:ope)?|jpn|japan|asia(?:n)?|mse|uae|eu\/na|eu\/us|asim|standard(?:\s+edition)?|retail(?:\s+version|\s+edition)?|extra(?:\s+elite)?\s+edition|limited(?:\s+edition)?|collector'?s?\s+edition|special\s+edition|deluxe\s+edition|retro\s+edition|steelbook|exclusive|backorder|eta\b|only\s+ships|only\s+works|compatible\s+with|requires|cart\s+revision|cart\s+type|game-key\s+card|physical\s+cart|version|unboxing|limited\s+run|lrg|srg|slg|lgn|limited\s+game\s+news|vgny|strictly\s+limited|super\s+rare|red\s+art|special\s+reserve|premium\s+edition|iam8bit|fangamer|play-asia|ps[1-5]|psv|psvr2?|xb1|xsx|nsw2?|switch(?:\s*2)?(?:\s+physical)?|3ds|nds|wii\s*u?|xbox|vita)\b/i;

const TRAILING_STORE_TAG_RE =
  /\s*(?:[,:\-–—]\s*(?:pal(?:\s+import)?|eur(?:ope)?(?:\s+import)?|uk(?:\s+import)?|jpn?(?:\s+import)?|asia(?:n)?(?:\s+(?:english|import))?|dlc\s+may\s+not\s+be\s+included|brand\s+new|new|used|pre-?owned|cib|loose|complete|sealed|disc\s+only|regular\s+edition|(?:event\s+)?exclusive|retail|various\s+platforms|eu\/na|eu\/us)|\s+(?:pal(?:\s+import)?|eur(?:ope)?(?:\s+import)?|uk(?:\s+import)?|jpn?(?:\s+import)?|asia(?:n)?(?:\s+(?:english|import))?|dlc\s+may\s+not\s+be\s+included|brand\s+new|pre-?owned|eu\/na|eu\/us))\s*$/i;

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

  cur = cur.replace(
    /^(?:XSX\s+XB1|XB1\s+XSX|XB1|XSX|PS4|PS5|PSV)\s*(?:[-–—:]\s*|\s+)/i,
    '',
  );

  for (let pass = 0; pass < 6; pass++) {
    const before = cur;

    cur = stripBoutiqueCatalogPrefix(stripLgnPlatformPipeTrailer(cur), {
      stripPreOrderPrefix: true,
    });
    const bannerMatch = cur.match(LEADING_STORE_BANNER_PREFIX_RE);
    if (bannerMatch && bannerMatch[1].trim().length >= 2) {
      cur = bannerMatch[1].trim();
    }

    // Drop broken unclosed trailing `[` fragments (e.g. "Popslinger - Extra Elite Edition [")
    cur = cur.replace(/\s+\[[^\]]*$/, '').trim();

    if (options.stripAllBrackets) {
      cur = cur.replace(/\s*(?:\([^)]*\)|\[[^\]]*\])\s*/g, ' ').trim();
    } else {
      cur = cur
        .replace(/\s*\(([^)]*)\)\s*/g, (full, inner: string) => {
          const cleanInner = inner.trim();
          if (!cleanInner) return ' ';
          if (
            options.keepPreOrderParens &&
            /^(?:game\s+only|bonus|bonus\s+disc)$/i.test(cleanInner)
          ) {
            return full;
          }
          if (
            METADATA_BRACKET_INNER_RE.test(cleanInner) ||
            /^\s*Version\s*$/i.test(cleanInner)
          ) {
            return ' ';
          }
          return full;
        })
        .replace(/\s*\[([^\]]*)\]\s*/g, (full, inner: string) => {
          const cleanInner = inner.trim();
          if (!cleanInner) return ' ';
          if (
            METADATA_BRACKET_INNER_RE.test(cleanInner) ||
            /^(?:sw\d+|version)$/i.test(cleanInner)
          ) {
            return ' ';
          }
          return full;
        });
    }

    cur = cur
      .replace(/\b([Ee])dtions?\b/g, '$1dition')
      .replace(/^BACKERS\s*-\s*DE#\d+\s*:\s*/i, '')
      .replace(/\s*-\s*XBOX\s+SMART\s*-\s*SERIES\s+X\s*&\s*XB1\b.*$/i, '')
      .replace(
        /\s*(?:[-–—]\s*)?\bPRE-?ORDER(?:\s*[-–—]\s*ESTIMATED\s+SHIP\s+DATE\b.*)?$/i,
        '',
      )
      .replace(/\s*[-–—]?\s*ESTIMATED\s+SHIP\s+DATE\b.*$/i, '')
      .replace(
        /\s*[-–—]\s*Pocket\s+(?:Fighting|Casino|Sports|Puzzle)\s+Series\s*$/i,
        '',
      )
      .replace(
        /\s*[-–—]\s*(?:VGP|PNP|Best\s+Buy|GameStop|Target|Walmart|Amazon|Play-?Asia)\s+Exclusive(?:\s+Edition)?\s*$/i,
        '',
      )
      .replace(/\s*[-–—]\s*Game(?:\s+Only)?\s*$/i, '')
      .replace(
        new RegExp(
          `(?:\\s*[-–—]\\s*|\\s+for\\s+(?:the\\s+)?)${RETAIL_TRAILING_PLATFORM_PATTERN}(?:\\s*(?:,|\\/|\\||&|\\band\\b)\\s*${RETAIL_TRAILING_PLATFORM_PATTERN})*\\s*$`,
          'i',
        ),
        '',
      )
      .replace(
        new RegExp(`\\s*\\[${RETAIL_TRAILING_PLATFORM_PATTERN}\\]\\s*$`, 'i'),
        '',
      )
      .replace(
        new RegExp(`\\s*\\(${RETAIL_TRAILING_PLATFORM_PATTERN}\\)\\s*$`, 'i'),
        '',
      )
      .replace(
        new RegExp(`^(.{3,}?)\\s+${RETAIL_TRAILING_PLATFORM_PATTERN}$`, 'i'),
        '$1',
      )
      .replace(TRAILING_STORE_TAG_RE, '')
      .replace(/,\s*brand\s+new\s*$/i, '')
      .replace(/\s*Standard\s+Edition\s*$/i, '');

    cur = stripMerchAddonSuffix(cur);

    // Collapse exact duplicated store titles like "Just Shapes & Beats - Just Shapes & Beats"
    const dupHalf = cur.match(/^(.{4,}?)\s*-\s*(.{4,}?)$/);
    if (
      dupHalf &&
      dupHalf[1].trim().toLowerCase() === dupHalf[2].trim().toLowerCase()
    ) {
      cur = dupHalf[1].trim();
    }

    cur = cur.replace(/\s+/g, ' ').trim();
    if (cur === before) break;
  }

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
const NON_ENGLISH_EDITION_RE =
  /\b(?:goldene|silberne|kristall|rote|blaue|gelbe|smaragd|rubin|saphir|feuerrote|blattgr(?:u|ü)ne|speciale|edici[oó]n|edizione|ausgabe|auflage)\b/i;

const GENERIC_SPACE_EDITION_BASE_TAIL_GUARD_RE =
  /(?:[&+/\\:,;\-–—]|\b(?:\d+(?:st|nd|rd|th)|the|a|an|of|for|in|on|at|to|by|with|from|and|or))$/i;

const PLATFORM_EDITION_ONLY_RE =
  /^(?:Nintendo\s+Switch(?:\s*2)?|Switch\s*2|Xbox\s*One)\s+Editions?$/i;

const TEMPORAL_OR_PLATFORM_SPACE_EDITION_RE =
  /^(.{2,}?)\s+((?:Year|Day|Season)\s+(?:\d+|Zero|One|Two|Three|Four|Five)\s+Editions?|(?:\d+(?:st|nd|rd|th)|First|Second|Third|Fifth|Tenth|Twentieth|Twenty-Fifth|Thirtieth|Silver|Golden)\s+Anniversary\s+Editions?|(?:Nintendo\s+)?Switch(?:\s*2)?\s+Editions?|Xbox\s+One\s+Editions?)$/i;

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
  const trimmed = normalizeTypography(title || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed || trimmed.length < 4) return [];

  const candidates: EditionSplitCandidate[] = [];
  const seen = new Set<string>();
  const addCand = (cand: EditionSplitCandidate) => {
    const base = cand.base
      .replace(/[\s:|\-–—]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const suffix = cand.suffix
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (base.length < 2 || !suffix) return;
    if (NON_ENGLISH_EDITION_RE.test(suffix)) return;
    const key = `${cand.kind}::${base.toLowerCase()}::${suffix.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push({ base, suffix, kind: cand.kind });
    }
  };

  // 1. Trailing parenthetical/bracketed packaging edition wrappers ("Sea of Stars (Retail Edition)", "[RETRO EDITION]")
  const bracketMatch = trimmed.match(
    /^(.{2,}?)\s*(?:\[([^[\]]+)\]|\(([^()]+)\))\s*$/,
  );
  if (bracketMatch) {
    const inner = (bracketMatch[2] || bracketMatch[3] || '').trim();
    if (/\b(?:Editions?|Exclusive)\b$/i.test(inner)) {
      addCand({ base: bracketMatch[1], suffix: inner, kind: 'bracket' });
    }
  }

  // 2. Physical `+` suffix ("Pokemon Scarlet + The Hidden Treasure of Area Zero", "Sonic Mania + Team Sonic Racing")
  // Always emitted so entity-aware callers distinguish Base+DLC from dual-game combos.
  const plusMatch = trimmed.match(/^(.{4,}?)\s+(\+\s+.+)$/);
  if (
    plusMatch &&
    parseComboCartConstituentTitles(plusMatch[1].trim()).length < 2
  ) {
    addCand({ base: plusMatch[1], suffix: plusMatch[2], kind: 'plus' });
  }

  // 3. Stacked hardware platform wrapper following an inner edition or title
  const stackedPlatformMatch = trimmed.match(
    /^(.{3,}?)(?:\s*[:\-–—|]\s*|\s+)((?:Nintendo\s+)?Switch(?:\s*2)?\s+Editions?|Switch\s*2\s+Editions?|Xbox\s+One\s+Editions?)$/i,
  );
  if (stackedPlatformMatch) {
    addCand({
      base: stackedPlatformMatch[1],
      suffix: stackedPlatformMatch[2],
      kind: trimmed.slice(stackedPlatformMatch[1].length).match(/[:\-–—|]/)
        ? 'delimited'
        : 'space',
    });
  }

  // 4. Rightmost separator-delimited (`:`, ` - `, ` | `) edition/reissue headwords
  const sepRe = /(?:\s*:\s*|\s+[-–—|]\s+)/g;
  const sepIndices: Array<{ index: number; len: number }> = [];
  let sm: RegExpExecArray | null;
  while ((sm = sepRe.exec(trimmed)) !== null) {
    sepIndices.push({ index: sm.index, len: sm[0].length });
  }
  for (let i = sepIndices.length - 1; i >= 0; i--) {
    const { index, len } = sepIndices[i];
    const basePart = trimmed.slice(0, index).trim();
    const suffixPart = trimmed
      .slice(index + len)
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .trim();
    if (basePart.length < 2 || !suffixPart) continue;
    if (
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
  const spaceTokensMatch = trimmed.match(
    /^(.+?)\s+(Editions?|Remastered|GOTY|Game\s+of\s+the\s+Year)$/i,
  );
  if (spaceTokensMatch) {
    const headword = spaceTokensMatch[2];
    const prefixStr = spaceTokensMatch[1].trim();
    if (/^Editions?$/i.test(headword)) {
      const words = prefixStr.split(/\s+/).filter(Boolean);
      let lastDelimIdx = prefixStr.lastIndexOf(':');
      const dashMatchRe = /\s[-–—]\s/g;
      let dm: RegExpExecArray | null;
      while ((dm = dashMatchRe.exec(prefixStr)) !== null) {
        if (dm.index > lastDelimIdx) lastDelimIdx = dm.index;
      }
      const maxPeelWords = Math.min(4, words.length - 1);
      for (let k = 1; k <= maxPeelWords; k++) {
        const base = words.slice(0, words.length - k).join(' ');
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
  const trimmed = normalizeTypography(title || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed) return null;
  if (hasEntity(trimmed)) return null;

  for (const cand of generateEditionSplitCandidates(trimmed)) {
    if (cand.kind === 'plus') {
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
  const norm = normalizeTypography(title || '').replace(
    /\s*\([^()]*\bEditions?\)\s*$/i,
    '',
  );
  if (!norm) return '';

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
        if (/(?::|\s[-–—]\s)/.test(c.base) && /\bEditions?\s*$/i.test(out)) {
          return false;
        }
        if (
          options.allowGenericSingleWord &&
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

  return out
    .replace(
      /\s*[-–—]\s*Pocket\s+(?:Fighting|Casino|Sports|Puzzle)\s+Series\s*$/i,
      '',
    )
    .replace(
      /\b(collection|trilogy|anthology)\s+(?:triple|double|twin)\s+pack\s*$/i,
      '$1',
    )
    .replace(/\s+/g, ' ')
    .trim();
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
  // when preceded by an explicit sequential noun or at the end after a title word.
  let out = text
    .replace(/\b(episode|part|vol\.?|volume|chapter|act|no\.?)\s+i\b/gi, '$1 1')
    .replace(/\b([a-z]{3,})\s+i\s*$/gi, '$1 1');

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
      normalizeSafeSequelNumerals(trimmed.replace(/\bvolume\b/gi, 'vol')),
    );
    if (numeralVol && !seen.has(numeralVol)) {
      seen.add(numeralVol);
      keys.push(numeralVol);
    }
  };

  addKey(title);
  const raw = title || '';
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
  ];
  for (const rx of conservativeStrips) {
    const stripped = normalizeInvertedArticle(raw).replace(rx, '').trim();
    if (stripped && stripped !== raw && stripped.length >= 2) {
      addKey(stripped);
    }
  }
  const normalizedRaw = normalizeInvertedArticle(stripMerchAddonSuffix(raw));
  if (normalizedRaw && normalizedRaw !== raw) {
    addKey(normalizedRaw);
  }
  for (const cand of generateEditionSplitCandidates(normalizedRaw)) {
    if (cand.kind === 'delimited' || cand.kind === 'bracket') {
      addKey(cand.base);
    } else if (
      cand.kind === 'plus' ||
      TEMPORAL_OR_PLATFORM_SPACE_EDITION_RE.test(normalizedRaw)
    ) {
      addKey(cand.base);
    }
  }
  addKey(stripEditionSuffix(normalizedRaw));
  addKey(stripIgdbEditionWrapper(normalizedRaw));
  for (const structuralCand of buildStructuralTitleCandidates(raw)) {
    addKey(structuralCand);
  }

  return keys;
}

/**
 * Extracts ordered sequel numerals from a game title after filtering out platform
 * numbers (e.g. Switch 2, PS5, N64, 3DS, Xbox 360) and anniversary counts so
 * mismatched sequels ("Persona 4" vs "Persona 5") are strictly rejected.
 */
export function extractTitleSequelSignature(title: string): string[] {
  let s = cleanTitleForIgdbLookup(title).toLowerCase();
  if (!s) return [];

  // Strip parentheticals/brackets and platform designations that carry numbers
  s = s
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(
      /\b(?:nintendo\s+switch\s*2|switch\s*2|nsw2|play(?:station|sation)\s*[1-5]|ps[1-5]|psvr2?|3ds|n64|3do|64dd|xbox\s*360|simple\s+(?:1500|2000|2500)|superlite\s+(?:1500|2000))\b/gi,
      ' ',
    )
    .replace(/\b\d+(?:st|nd|rd|th)\s+anniversary\b/gi, ' ');

  s = normalizeSafeSequelNumerals(s);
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
  t = t
    .replace(
      /\b(?:ds|3ds|gba|gbc|n64|nes|snes|ps1|ps2|ps3|ps4|ps5|wii(?:\s+u)?|switch(?:\s+2)?|xbox)\s*(?=[:\-–—])/gi,
      ' ',
    )
    .toLowerCase();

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
  t = t
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(ds|gba|gbc|n64|nes|snes|ps3|ps2|ps1|wii|xbox|3ds)\b$/gi, '')
    .replace(/\b(the|a|an|and|in|of|for|with|on|at|to|by|or|from)\b/gi, '');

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
    if (/\bpes\s+\d{2,4}\s*[-–—:]\s*pro\s+evolution\s+soccer\b/i.test(half)) {
      add(
        half.replace(
          /\bpes\s+(\d{2,4})\s*[-–—:]\s*pro\s+evolution\s+soccer\b/gi,
          'Pro Evolution Soccer $1',
        ),
        hasTilde,
      );
    } else if (/\bpes\s*\d{2,4}\b/i.test(half)) {
      add(
        half.replace(/\bpes\s*(\d{2,4})\b/gi, 'Pro Evolution Soccer $1'),
        hasTilde,
      );
    } else if (/\bpro\s+evolution\s+soccer\s+\d{2,4}\b/i.test(half)) {
      add(
        half.replace(/\bpro\s+evolution\s+soccer\s+(\d{2,4})\b/gi, 'PES $1'),
        hasTilde,
      );
    }
    // Annualized 2-digit <-> 4-digit sports years ("F1 Manager 22" <-> "F1 Manager 2022")
    const shortSportYear = half.match(
      /\b(F1(?:\s+Manager)?|NBA\s+2K|WWE\s+2K|MLB\s+The\s+Show|FIFA|Madden\s+NFL|NHL|MotoGP|WRC|Tour\s+de\s+France)\s+(\d{2})\b/i,
    );
    if (shortSportYear) {
      const yy = parseInt(shortSportYear[2], 10);
      if (yy >= 10 && yy <= 35) {
        add(
          half.replace(
            shortSportYear[0],
            `${shortSportYear[1]} 20${shortSportYear[2]}`,
          ),
          hasTilde,
        );
      }
    }
    const officialMatch = half.match(
      /^(.+?)\s+(\d+)\s*[-–—:]\s*(The\s+Official\s+Video\s*game)\s*$/i,
    );
    if (officialMatch) {
      add(
        `${officialMatch[1]}: ${officialMatch[3]} ${officialMatch[2]}`,
        hasTilde,
      );
    }
    if (options.splitSlashAliases && /\s+\/\s+/.test(half)) {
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

// Safe regex boundary: matches bracketed/parenthetical packaging `Edition(s)` wrappers
// strictly when enclosed in delimiter syntax (`[... Edition]`, `(... Edition)`).
const RETAIL_BRACKET_EDITION_RE =
  /\s*\[([A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}\s+Editions?)\]\s*$/i;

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
        /(?::|\s[-–—]\s)/.test(cand.base) &&
        /\bEditions?\s*$/i.test(trimmed)
      ) {
        continue;
      }
      if (
        options.allowGenericSingleWord &&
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
  let workingRaw = normalizeTypography(
    (rawTitle || '').replace(/\s+/g, ' ').trim(),
  );
  if (!workingRaw) return { baseTitle: '', edition: null };

  // Preserve explicit bracketed/parenthetical packaging tags like `[RETRO EDITION]` or `(Retail Edition)`
  // even when followed by promo/series brackets (`[PREMIUM EDITION GAMES SERIES 10]`) before structural cleanup.
  let bracketEdition: string | null = null;
  let parenEdition: string | null = null;
  const rawBracketMatch = workingRaw.match(
    /\s*\[([A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}\s+Editions?)\](?=\s*(?:\[|$))/i,
  );
  if (rawBracketMatch && rawBracketMatch.index !== undefined) {
    const candidateBase = workingRaw.slice(0, rawBracketMatch.index).trim();
    if (
      candidateBase.length >= 3 &&
      !NON_ENGLISH_EDITION_RE.test(rawBracketMatch[1])
    ) {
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
  const stackedSw2Match = working.match(
    /^(.{3,}?)\s+((?:Nintendo\s+)?Switch\s*2\s+Editions?)$/i,
  );
  if (stackedSw2Match) {
    const inner = stackedSw2Match[1].trim();
    const sw2Suffix = stackedSw2Match[2].trim();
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
        baseTitle: `${innerSplit.base} - ${sw2Suffix}`,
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
  const raw = (
    edStripped && !edStripped.suffix.startsWith('+') ? edStripped.base : framed
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return [];

  // Do not split generic Trilogy/Collection/Anthology umbrella titles lacking explicit constituent names or numbered series
  if (
    /\b(?:trilogy|quadrilogy|anthology)\b/i.test(raw) &&
    !/[+/]/.test(raw) &&
    !/\b1\s*,\s*2\s*(?:,?\s*(?:&|\band\b)|\+|\/)\s*3\b/i.test(raw)
  ) {
    return [];
  }

  const hadExplicitComboPrefix =
    /^(?:\d+\s*(?:games?\s+in\s+(?:1|one)|in\s+(?:1|one)(?:\s+(?:game|super)\s+pack)?|game\s+(?:bundle|pack))!?|double\s+pack|triple\s+pack|dual\s+pack|twin\s+pack|.+?\s+bundle)(?:\s*[-:]\s*|\s+)/i.test(
      raw,
    );
  const hadExplicitComboSuffix =
    /\s+(?:dual|double|triple|twin)\s+pack(?:\s+edition)?\s*$/i.test(raw) ||
    /\s+(?:game\s+)?bundle\s*$/i.test(raw);
  const hasExplicitComboWrapper =
    hadExplicitComboPrefix || hadExplicitComboSuffix;

  const body = raw
    .replace(
      /^(?:\d+\s*(?:games?\s+in\s+(?:1|one)|in\s+(?:1|one)(?:\s+(?:game|super)\s+pack)?|game\s+(?:bundle|pack))!?|double\s+pack|triple\s+pack|twin\s+pack|dual\s+pack)(?:\s*[-:]\s*|\s+)/i,
      '',
    )
    .replace(/^the\s+sims\s+4\s+bundle\s*[-:]\s*/i, '')
    .replace(/\s+(?:dual|double|triple|twin)\s+pack(?:\s+edition)?\s*$/i, '')
    .replace(/\s+(?:game\s+)?bundle\s*$/i, '')
    .trim();

  // Shorthand numbered trilogies: "Trine 1, 2, & 3", "Spyro 1, 2 & 3 Collection"
  const numTriple = body.match(
    /^(.{3,}?)\s+1\s*,\s*2\s*(?:,?\s*(?:&|\band\b)|\+|\/)\s*3(?:\s+(?:Complete\s+)?(?:Collection|Pack|Trilogy|Edition))?$/i,
  );
  if (numTriple) {
    const base = numTriple[1].replace(/[-:]\s*$/, '').trim();
    if (base.length >= 3 && !/\bvolume$/i.test(base)) {
      return [base, `${base} 2`, `${base} 3`];
    }
  }

  // Shorthand numbered pairs: "Yakuza Kiwami 1+2", "Giana Sisters 1&2", "Athena 1+2 Helion Collection"
  const numPair = body.match(
    /^(.{3,}?)\s+1\s*(?:\+|\/|&|\band\b)\s*2(?:\s+(?:Complete\s+Edition|Collector'?s?\s+Edition|Standard\s+Edition|Definitive\s+Edition|(?!Volume\b)[A-Za-z0-9]+\s+(?:Collection|Pack)))?$/i,
  );
  if (numPair) {
    const base = numPair[1].replace(/[-:]\s*$/, '').trim();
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
  if (/\s+\+\s+/.test(body)) {
    const parts = body.split(/\s+\+\s+/);
    if (parts.length >= 2) {
      // Handle leading number continuation like "Atari Recharged Collection 3 + 4"
      if (parts.length === 2 && /^\d+$/.test(parts[1].trim())) {
        const prefixNum = parts[0].trim().match(/^(.+?)\s+(\d+)$/);
        if (prefixNum) {
          return normalizeSplitParts([
            parts[0],
            `${prefixNum[1].trim()} ${parts[1].trim()}`,
          ]);
        }
      }
      const rightSide = parts[parts.length - 1].trim();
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
    /\s*\/\s*/.test(body) &&
    !/\b(?:1\/2|2\/2|vol\s*\d+\/\d+|x\/x-?2)\b/i.test(body)
  ) {
    const slashParts = body.split(/\s*\/\s*/).map((s) => s.trim());
    if (
      slashParts.length >= 2 &&
      slashParts.length <= 4 &&
      slashParts.every((s) => s.length >= 4)
    ) {
      if (slashParts.length === 2 && !slashParts[1].includes(':')) {
        const sharedColon = slashParts[0].match(/^([^:]{3,}):\s+(.+)$/);
        if (sharedColon) {
          return normalizeSplitParts([
            slashParts[0],
            `${sharedColon[1].trim()}: ${slashParts[1]}`,
          ]);
        }
        const firstWords = slashParts[0].split(/\s+/);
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
      return normalizeSplitParts(slashParts);
    }
  }

  // 3. Colon-prefixed shared franchise with "and" / "&" (requiring >= 2 words on each side and entity verification when provided)
  const colonIdx = body.indexOf(':');
  if (colonIdx > 2 && colonIdx < body.length - 6) {
    const prefix = body.slice(0, colonIdx).trim();
    const rest = body.slice(colonIdx + 1).trim();
    const ampParts = splitOutsideQuotes(rest, /^\s+(?:&|and)\s+/i);
    if (
      ampParts.length === 2 &&
      !ampParts[1].includes(':') &&
      cleanComboPart(ampParts[0]).split(/\s+/).length >= 2 &&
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

  // 4. Explicit Bundle/Pack wrapper with " & " or " and "
  if (hasExplicitComboWrapper) {
    const ampParts = splitOutsideQuotes(body, /^\s+(?:&|and)\s+/i);
    if (
      ampParts.length === 2 &&
      cleanComboPart(ampParts[0]).length >= 3 &&
      cleanComboPart(ampParts[1]).length >= 3
    ) {
      const cleaned = normalizeSplitParts(ampParts);
      if (
        cleaned.length === 2 &&
        (hadExplicitComboSuffix ||
          hadExplicitComboPrefix ||
          !options.hasStandaloneGame ||
          cleaned.every((p) => options.hasStandaloneGame!(p)))
      ) {
        return cleaned;
      }
    }
  }

  // 5. Standalone dual-game `&` compilation ("Forza Motorsport & Xbox Live Arcade")
  if (/\s+&\s+/.test(body) && !/:\s*.*\s+&\s+/.test(body)) {
    const parts = splitOutsideQuotes(body, /^\s+&\s+/);
    if (
      parts.length === 2 &&
      cleanComboPart(parts[0]).split(/\s+/).length >= 2 &&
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

/**
 * Resolves a consistent parent `games.title` from a source/DAT title and an optional IGDB
 * canonical `name`, adopting IGDB's clean base typography while preserving distinct physical
 * editions, platform editions (e.g. Nintendo Switch 2 Edition), and DLC add-ons.
 */
export function resolveCanonicalDisplayTitle(
  sourceTitle: string,
  igdbName?: string | null,
): string {
  const srcClean = (sourceTitle || '').trim();
  const igdbClean = (igdbName || '').trim();
  if (!igdbClean) return srcClean;
  if (!srcClean) return igdbClean;

  const igdbNorm = normalizeTitleForMatching(igdbClean);
  if (normalizeTitleForMatching(srcClean) === igdbNorm) {
    return igdbClean;
  }

  // Prefer an exact entity-verified grammatical split against igdbClean first
  const entitySplit = resolveEditionSplitWithCatalog(
    srcClean,
    (cand) => normalizeTitleForMatching(cand) === igdbNorm,
  );
  if (entitySplit) {
    if (entitySplit.suffix.startsWith('+')) {
      return `${igdbClean} ${entitySplit.suffix}`;
    }
    if (igdbClean.includes(':') || /[!?]$/.test(igdbClean)) {
      return `${igdbClean} - ${entitySplit.suffix}`;
    }
    return `${igdbClean}: ${entitySplit.suffix}`;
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

  if (srcEd.suffix.startsWith('+')) {
    return `${igdbBase} ${srcEd.suffix}`;
  }
  if (igdbBase.includes(':') || /[!?]$/.test(igdbBase)) {
    return `${igdbBase} - ${srcEd.suffix}`;
  }
  return `${igdbBase}: ${srcEd.suffix}`;
}
