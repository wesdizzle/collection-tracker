/**
 * SHARED CANONICAL DAT TARGETS (Redump via redump.info & No-Intro XML via Spludlow)
 *
 * Centralizes platform-to-DAT mappings so both local CLI scripts and Cloudflare
 * Worker crons fetch from the exact same upstream URLs and target definitions.
 */

export interface RedumpPlatformTarget {
  platformId: number;
  name: string;
  slug: string;
  redumpInfoSlug: string;
  canonicalFileName?: string;
  pattern: RegExp;
  isModernWip?: boolean;
}

export interface NoIntroPlatformTarget {
  platformId: number;
  name: string;
  spludlowName: string;
  canonicalFileName: string;
  pattern: RegExp;
  manualOnly?: boolean;
}

export const REDUMP_INFO_SLUG_MAP: Record<string, string> = {
  '3do': '3DO',
  ajcd: 'AJCD',
  ngcd: 'NGCD',
  gc: 'GC',
  wii: 'WII',
  cdi: 'CDI',
  psx: 'PSX',
  ps2: 'PS2',
  psp: 'PSP',
  ps3: 'PS3',
  mcd: 'MCD',
  ss: 'SS',
  dc: 'DC',
  pce: 'PCE',
  xbox: 'XBOX',
  xbox360: 'XBOX360',
  wiiu: 'WIIU',
  ps4: 'PS4',
  ps5: 'PS5',
  xbone: 'XBOXONE',
  xsx: 'XBOXSX',
  cd32: 'CD32',
  pcfx: 'PC-FX',
  cdtv: 'CDTV',
  playdia: 'QIS',
  pippin: 'PIPPIN',
  nuon: 'NUON',
};

export function getRedumpInfoDatUrl(slug: string): string {
  const mapped = REDUMP_INFO_SLUG_MAP[slug.toLowerCase()] || slug.toUpperCase();
  return `https://redump.info/datfile/${encodeURIComponent(mapped)}`;
}

/**
 * Optical disc platforms sourced from Redump (standard public systems).
 * Ordered so the largest XML payloads (`psx`, `ss`, `ps2`) are spaced at least
 * 3 slots apart in the 3-target-per-run Worker rotation (`128 MB` isolate limit).
 */
// Safe regex boundary: matches upstream Redump archive filenames in `dats/`.
export const REDUMP_TARGETS: RedumpPlatformTarget[] = [
  {
    platformId: 1,
    name: 'Panasonic 3DO',
    slug: '3do',
    redumpInfoSlug: '3DO',
    pattern: /3DO Interactive Multiplayer/i,
  },
  {
    platformId: 29,
    name: 'Sony PlayStation',
    slug: 'psx',
    redumpInfoSlug: 'PSX',
    pattern: /Sony - PlayStation -/i,
  },
  {
    platformId: 6,
    name: 'Atari Jaguar CD',
    slug: 'ajcd',
    redumpInfoSlug: 'AJCD',
    pattern: /Jaguar CD/i,
  },
  {
    platformId: 10,
    name: 'SNK Neo Geo CD',
    slug: 'ngcd',
    redumpInfoSlug: 'NGCD',
    pattern: /Neo Geo CD/i,
  },
  {
    platformId: 28,
    name: 'Philips CD-i',
    slug: 'cdi',
    redumpInfoSlug: 'CDI',
    pattern: /Philips - CD-i/i,
  },
  {
    platformId: 20,
    name: 'Nintendo GameCube',
    slug: 'gc',
    redumpInfoSlug: 'GC',
    pattern: /Nintendo - GameCube/i,
  },
  {
    platformId: 42,
    name: 'Sega Saturn',
    slug: 'ss',
    redumpInfoSlug: 'SS',
    pattern: /Sega - Saturn/i,
  },
  {
    platformId: 39,
    name: 'Sega CD',
    slug: 'mcd',
    redumpInfoSlug: 'MCD',
    pattern: /Mega CD & Sega CD/i,
  },
  {
    platformId: 47,
    name: 'Microsoft Xbox',
    slug: 'xbox',
    redumpInfoSlug: 'XBOX',
    pattern: /Microsoft - Xbox -/i,
  },
  {
    platformId: 22,
    name: 'Nintendo Wii',
    slug: 'wii',
    redumpInfoSlug: 'WII',
    pattern: /Nintendo - Wii -/i,
  },
  {
    platformId: 30,
    name: 'Sony PlayStation 2',
    slug: 'ps2',
    redumpInfoSlug: 'PS2',
    pattern: /Sony - PlayStation 2 -/i,
  },
  {
    platformId: 31,
    name: 'Sony PlayStation Portable',
    slug: 'psp',
    redumpInfoSlug: 'PSP',
    pattern: /Sony - PlayStation Portable/i,
  },
  {
    platformId: 43,
    name: 'Sega Dreamcast',
    slug: 'dc',
    redumpInfoSlug: 'DC',
    pattern: /Sega - Dreamcast/i,
  },
  {
    platformId: 48,
    name: 'Microsoft Xbox 360',
    slug: 'xbox360',
    redumpInfoSlug: 'XBOX360',
    pattern: /Microsoft - Xbox 360 -/i,
  },
  {
    platformId: 32,
    name: 'Sony PlayStation 3',
    slug: 'ps3',
    redumpInfoSlug: 'PS3',
    pattern: /Sony - PlayStation 3/i,
  },
  {
    platformId: 46,
    name: 'TurboGrafx CD / PC Engine CD',
    slug: 'pce',
    redumpInfoSlug: 'PCE',
    pattern: /PC Engine CD & TurboGrafx CD/i,
  },
  {
    platformId: 60,
    name: 'Amiga CD32',
    slug: 'cd32',
    redumpInfoSlug: 'CD32',
    pattern: /Amiga CD32/i,
  },
  {
    platformId: 64,
    name: 'PC-FX',
    slug: 'pcfx',
    redumpInfoSlug: 'PC-FX',
    pattern: /PC-FX/i,
  },
  {
    platformId: 69,
    name: 'Commodore CDTV',
    slug: 'cdtv',
    redumpInfoSlug: 'CDTV',
    pattern: /(?:Commodore|Amiga)\s*-?\s*CDTV/i,
  },
  {
    platformId: 70,
    name: 'Bandai Playdia',
    slug: 'playdia',
    redumpInfoSlug: 'QIS',
    pattern: /Playdia/i,
  },
  {
    platformId: 72,
    name: 'Apple Bandai Pippin',
    slug: 'pippin',
    redumpInfoSlug: 'PIPPIN',
    pattern: /Pippin/i,
  },
  {
    platformId: 75,
    name: 'VM Labs Nuon',
    slug: 'nuon',
    redumpInfoSlug: 'NUON',
    pattern: /NUON/i,
  },
];

/**
 * Modern / active Redump optical disc platforms served directly by redump.info.
 */
// Safe regex boundary: matches upstream Redump WIP archive filenames in `dats/`.
export const REDUMP_WIP_TARGETS: Array<
  RedumpPlatformTarget & { canonicalFileName: string }
> = [
  {
    platformId: 24,
    name: 'Nintendo Wii U',
    slug: 'wiiu',
    redumpInfoSlug: 'WIIU',
    canonicalFileName: 'Nintendo - Wii U.dat',
    pattern: /^Nintendo\s*-\s*Wii U/i,
    isModernWip: true,
  },
  {
    platformId: 34,
    name: 'Sony PlayStation 4',
    slug: 'ps4',
    redumpInfoSlug: 'PS4',
    canonicalFileName: 'Sony - PlayStation 4.dat',
    pattern: /^Sony\s*-\s*PlayStation 4/i,
    isModernWip: true,
  },
  {
    platformId: 35,
    name: 'Sony PlayStation 5',
    slug: 'ps5',
    redumpInfoSlug: 'PS5',
    canonicalFileName: 'Sony - PlayStation 5.dat',
    pattern: /^Sony\s*-\s*PlayStation 5/i,
    isModernWip: true,
  },
  {
    platformId: 49,
    name: 'Microsoft Xbox One',
    slug: 'xbone',
    redumpInfoSlug: 'XBOXONE',
    canonicalFileName: 'Microsoft - Xbox One.dat',
    pattern: /^Microsoft\s*-\s*Xbox One/i,
    isModernWip: true,
  },
  {
    platformId: 50,
    name: 'Microsoft Xbox Series X',
    slug: 'xsx',
    redumpInfoSlug: 'XBOXSX',
    canonicalFileName: 'Microsoft - Xbox Series X.dat',
    pattern: /^Microsoft\s*-\s*Xbox Series X/i,
    isModernWip: true,
  },
];

/**
 * Cartridge and ROM platforms sourced exclusively from Spludlow's Datomatic XML mirror.
 */
// Safe regex boundary: matches canonical local No-Intro DAT filenames in `dats/No-Intro/`.
export const NO_INTRO_TARGETS: NoIntroPlatformTarget[] = [
  {
    platformId: 2,
    name: 'Atari 2600',
    spludlowName: 'Atari - Atari 2600',
    canonicalFileName: 'Atari - Atari 2600.dat',
    pattern: /^Atari\s*-\s*(Atari\s*)?2600/i,
  },
  {
    platformId: 3,
    name: 'Atari 5200',
    spludlowName: 'Atari - Atari 5200',
    canonicalFileName: 'Atari - Atari 5200.dat',
    pattern: /^Atari\s*-\s*(Atari\s*)?5200/i,
  },
  {
    platformId: 4,
    name: 'Atari 7800',
    spludlowName: 'Atari - Atari 7800 (BIN)',
    canonicalFileName: 'Atari - Atari 7800 (BIN).dat',
    pattern: /^Atari\s*-\s*(Atari\s*)?7800/i,
  },
  {
    platformId: 5,
    name: 'Atari Lynx',
    spludlowName: 'Atari - Atari Lynx (LYX)',
    canonicalFileName: 'Atari - Atari Lynx (LYX).dat',
    pattern: /^Atari\s*-\s*(Atari\s*)?Lynx/i,
  },
  {
    platformId: 6,
    name: 'Atari Jaguar',
    spludlowName: 'Atari - Atari Jaguar (ROM)',
    canonicalFileName: 'Atari - Atari Jaguar (ROM).dat',
    pattern: /^Atari\s*-\s*(Atari\s*)?Jaguar(?!\s*CD)/i,
  },
  {
    platformId: 7,
    name: 'ColecoVision',
    spludlowName: 'Coleco - ColecoVision',
    canonicalFileName: 'Coleco - ColecoVision.dat',
    pattern: /^Coleco\s*-\s*ColecoVision/i,
  },
  {
    platformId: 8,
    name: 'Intellivision',
    spludlowName: 'Mattel - Intellivision',
    canonicalFileName: 'Mattel - Intellivision.dat',
    pattern: /^Mattel\s*-\s*Intellivision/i,
  },
  {
    platformId: 11,
    name: 'Neo Geo Pocket',
    spludlowName: 'SNK - NeoGeo Pocket',
    canonicalFileName: 'SNK - Neo Geo Pocket.dat',
    pattern: /^SNK\s*-\s*Neo\s*Geo Pocket(?!\s*Color)/i,
  },
  {
    platformId: 11,
    name: 'Neo Geo Pocket Color',
    spludlowName: 'SNK - NeoGeo Pocket Color',
    canonicalFileName: 'SNK - Neo Geo Pocket Color.dat',
    pattern: /^SNK\s*-\s*Neo\s*Geo Pocket Color/i,
  },
  {
    platformId: 13,
    name: 'Nintendo Entertainment System',
    spludlowName: 'Nintendo - Nintendo Entertainment System (Headered)',
    canonicalFileName: 'Nintendo - Nintendo Entertainment System.dat',
    pattern: /^Nintendo\s*-\s*Nintendo Entertainment System/i,
  },
  {
    platformId: 54,
    name: 'Famicom Disk System',
    spludlowName: 'Nintendo - Family Computer Disk System (FDS)',
    canonicalFileName: 'Nintendo - Family Computer Disk System.dat',
    pattern: /^Nintendo\s*-\s*Family Computer Disk System/i,
  },
  {
    platformId: 15,
    name: 'Super Nintendo Entertainment System',
    spludlowName: 'Nintendo - Super Nintendo Entertainment System',
    canonicalFileName: 'Nintendo - Super Nintendo Entertainment System.dat',
    pattern: /^Nintendo\s*-\s*Super Nintendo Entertainment System/i,
  },
  {
    platformId: 15,
    name: 'Nintendo Sufami Turbo',
    spludlowName: 'Nintendo - Sufami Turbo',
    canonicalFileName: 'Nintendo - Sufami Turbo.dat',
    pattern: /^Nintendo\s*-\s*Sufami Turbo/i,
  },
  {
    platformId: 17,
    name: 'Nintendo 64',
    spludlowName: 'Nintendo - Nintendo 64 (BigEndian)',
    canonicalFileName: 'Nintendo - Nintendo 64.dat',
    pattern: /^Nintendo\s*-\s*Nintendo 64(?!\s*DD)/i,
  },
  {
    platformId: 55,
    name: 'Nintendo 64DD',
    spludlowName: 'Nintendo - Nintendo 64DD',
    canonicalFileName: 'Nintendo - Nintendo 64DD.dat',
    pattern: /^Nintendo\s*-\s*Nintendo 64DD/i,
  },
  {
    platformId: 14,
    name: 'Game Boy',
    spludlowName: 'Nintendo - Game Boy',
    canonicalFileName: 'Nintendo - Game Boy.dat',
    pattern: /^Nintendo\s*-\s*Game Boy(?!\s*(Advance|Color))/i,
  },
  {
    platformId: 18,
    name: 'Game Boy Color',
    spludlowName: 'Nintendo - Game Boy Color',
    canonicalFileName: 'Nintendo - Game Boy Color.dat',
    pattern: /^Nintendo\s*-\s*Game Boy Color/i,
  },
  {
    platformId: 19,
    name: 'Game Boy Advance',
    spludlowName: 'Nintendo - Game Boy Advance',
    canonicalFileName: 'Nintendo - Game Boy Advance.dat',
    pattern: /^Nintendo\s*-\s*Game Boy Advance/i,
  },
  {
    platformId: 21,
    name: 'Nintendo DS',
    spludlowName: 'Nintendo - Nintendo DS (Decrypted)',
    canonicalFileName: 'Nintendo - Nintendo DS.dat',
    pattern: /^Nintendo\s*-\s*Nintendo DS(?!\w)/i,
  },
  {
    platformId: 21,
    name: 'Nintendo DSi',
    spludlowName: 'Nintendo - Nintendo DSi (Decrypted)',
    canonicalFileName: 'Nintendo - Nintendo DSi.dat',
    pattern: /^Nintendo\s*-\s*Nintendo DSi\b/i,
  },
  {
    platformId: 23,
    name: 'Nintendo 3DS',
    spludlowName: 'Nintendo - Nintendo 3DS (Decrypted)',
    canonicalFileName: 'Nintendo - Nintendo 3DS.dat',
    pattern: /^Nintendo\s*-\s*Nintendo 3DS/i,
  },
  {
    platformId: 25,
    name: 'New Nintendo 3DS',
    spludlowName: 'Nintendo - New Nintendo 3DS (Decrypted)',
    canonicalFileName: 'Nintendo - New Nintendo 3DS.dat',
    pattern: /^Nintendo\s*-\s*New Nintendo 3DS/i,
  },
  {
    platformId: 16,
    name: 'Virtual Boy',
    spludlowName: 'Nintendo - Virtual Boy',
    canonicalFileName: 'Nintendo - Virtual Boy.dat',
    pattern: /^Nintendo\s*-\s*Virtual Boy/i,
  },
  {
    platformId: 56,
    name: 'WonderSwan',
    spludlowName: 'Bandai - WonderSwan',
    canonicalFileName: 'Bandai - WonderSwan.dat',
    pattern: /^Bandai\s*-\s*WonderSwan(?!\s*Color)/i,
  },
  {
    platformId: 57,
    name: 'WonderSwan Color',
    spludlowName: 'Bandai - WonderSwan Color',
    canonicalFileName: 'Bandai - WonderSwan Color.dat',
    pattern: /^Bandai\s*-\s*WonderSwan Color/i,
  },
  {
    platformId: 58,
    name: 'Pokémon mini',
    spludlowName: 'Nintendo - Pokemon Mini',
    canonicalFileName: 'Nintendo - Pokemon Mini.dat',
    pattern: /^Nintendo\s*-\s*Pok[eé]mon\s*Mini/i,
  },
  {
    platformId: 59,
    name: 'Evercade',
    spludlowName: 'Blaze Entertainment - Evercade',
    canonicalFileName: 'Blaze Entertainment - Evercade.dat',
    pattern: /^(?:Blaze\s*(?:Entertainment)?\s*-\s*)?Evercade/i,
  },
  {
    platformId: 61,
    name: 'Magnavox Odyssey 2',
    spludlowName: 'Magnavox - Odyssey 2',
    canonicalFileName: 'Magnavox - Odyssey 2.dat',
    pattern: /^Magnavox\s*-\s*Odyssey\s*2/i,
  },
  {
    platformId: 61,
    name: 'Philips Videopac+',
    spludlowName: 'Philips - Videopac+',
    canonicalFileName: 'Philips - Videopac+.dat',
    pattern: /^Philips\s*-\s*Videopac\+?/i,
  },
  {
    platformId: 62,
    name: 'Vectrex',
    spludlowName: 'GCE - Vectrex',
    canonicalFileName: 'GCE - Vectrex.dat',
    pattern: /^(?:GCE\s*-\s*)?Vectrex/i,
  },
  {
    platformId: 63,
    name: 'SG-1000',
    spludlowName: 'Sega - SG-1000 - SC-3000',
    canonicalFileName: 'Sega - SG-1000 - SC-3000.dat',
    pattern: /^Sega\s*-\s*SG-1000/i,
  },
  {
    platformId: 65,
    name: 'Fairchild Channel F',
    spludlowName: 'Fairchild - Channel F',
    canonicalFileName: 'Fairchild - Channel F.dat',
    pattern: /^(?:Fairchild\s*-\s*)?Channel F/i,
  },
  {
    platformId: 66,
    name: 'Bally Astrocade',
    spludlowName: 'Bally - Astrocade',
    canonicalFileName: 'Bally - Astrocade.dat',
    pattern: /^(?:Bally\s*-\s*)?Astrocade(?!\s*\(Tapes\))/i,
  },
  {
    platformId: 67,
    name: 'Emerson Arcadia 2001',
    spludlowName: 'Emerson - Arcadia 2001',
    canonicalFileName: 'Emerson - Arcadia 2001.dat',
    pattern: /^(?:Emerson\s*-\s*)?Arcadia 2001/i,
  },
  {
    platformId: 68,
    name: 'Watara Supervision',
    spludlowName: 'Watara - Supervision',
    canonicalFileName: 'Watara - Supervision.dat',
    pattern: /^(?:Watara\s*-\s*)?Supervision/i,
  },
  {
    platformId: 71,
    name: 'Super Cassette Vision',
    spludlowName: 'Epoch - Super Cassette Vision',
    canonicalFileName: 'Epoch - Super Cassette Vision.dat',
    pattern: /^(?:Epoch\s*-\s*)?Super Cassette Vision/i,
  },
  {
    platformId: 73,
    name: 'Mega Duck',
    spludlowName: 'Welback - Mega Duck',
    canonicalFileName: 'Welback - Mega Duck.dat',
    pattern: /^(?:Welback\s*-\s*)?Mega Duck/i,
  },
  {
    platformId: 74,
    name: 'Gizmondo',
    spludlowName: 'Tiger - Gizmondo',
    canonicalFileName: 'Tiger - Gizmondo.dat',
    pattern: /^(?:Tiger\s*-\s*)?Gizmondo/i,
  },
  {
    platformId: 76,
    name: 'Casio Loopy',
    spludlowName: 'Casio - Loopy (BigEndian)',
    canonicalFileName: 'Casio - Loopy (BigEndian).dat',
    pattern: /^(?:Casio\s*-\s*)?Loopy/i,
  },
  {
    platformId: 33,
    name: 'PlayStation Vita (PSVgameSD)',
    spludlowName: 'Unofficial - Sony - PlayStation Vita (PSVgameSD)',
    canonicalFileName: 'Sony - PlayStation Vita (PSVgameSD).dat',
    pattern:
      /^(?:Unofficial\s*-\s*)?Sony\s*-\s*PlayStation Vita\s*\(PSVgameSD\)/i,
  },
  {
    platformId: 33,
    name: 'PlayStation Vita (BlackFinPSV)',
    spludlowName: 'Unofficial - Sony - PlayStation Vita (BlackFinPSV)',
    canonicalFileName: 'Sony - PlayStation Vita (BlackFinPSV).dat',
    pattern:
      /^(?:Unofficial\s*-\s*)?Sony\s*-\s*PlayStation Vita\s*\(BlackFinPSV\)/i,
  },
  {
    platformId: 36,
    name: 'Sega Master System',
    spludlowName: 'Sega - Master System - Mark III',
    canonicalFileName: 'Sega - Master System - Mark III.dat',
    pattern: /^Sega\s*-\s*Master System/i,
  },
  {
    platformId: 37,
    name: 'Sega Genesis / Mega Drive',
    spludlowName: 'Sega - Mega Drive - Genesis',
    canonicalFileName: 'Sega - Mega Drive - Genesis.dat',
    pattern: /^Sega\s*-\s*Mega Drive\s*-\s*Genesis/i,
  },
  {
    platformId: 38,
    name: 'Sega Game Gear',
    spludlowName: 'Sega - Game Gear',
    canonicalFileName: 'Sega - Game Gear.dat',
    pattern: /^Sega\s*-\s*Game Gear/i,
  },
  {
    platformId: 40,
    name: 'Sega Pico',
    spludlowName: 'Sega - PICO',
    canonicalFileName: 'Sega - PICO.dat',
    pattern: /^Sega\s*-\s*PICO/i,
  },
  {
    platformId: 41,
    name: 'Sega 32X',
    spludlowName: 'Sega - 32X',
    canonicalFileName: 'Sega - 32X.dat',
    pattern: /^Sega\s*-\s*32X/i,
  },
  {
    platformId: 45,
    name: 'TurboGrafx-16 / PC Engine',
    spludlowName: 'NEC - PC Engine - TurboGrafx-16',
    canonicalFileName: 'NEC - PC Engine - TurboGrafx 16.dat',
    pattern: /^NEC\s*-\s*PC Engine\s*-\s*TurboGrafx[\s-]*16/i,
  },
  {
    platformId: 45,
    name: 'NEC PC Engine SuperGrafx',
    spludlowName: 'NEC - PC Engine SuperGrafx',
    canonicalFileName: 'NEC - PC Engine SuperGrafx.dat',
    pattern: /^NEC\s*-\s*PC Engine SuperGrafx/i,
  },
  {
    platformId: 44,
    name: 'Tiger Game.com',
    spludlowName: 'Tiger - Game.com',
    canonicalFileName: 'Tiger - Game.com.dat',
    pattern: /^Tiger\s*-\s*Game\.com/i,
  },
];

/**
 * Generates a unique, sync-state-safe slug for a No-Intro platform target
 * that cannot collide with Redump slugs (e.g. `pce` vs `nointro-turbografx-16-pc-engine`)
 * or sibling sub-platform targets sharing a tracker `platformId` (`Neo Geo Pocket` vs `Color`).
 */
export function getNoIntroSlug(
  target: Pick<NoIntroPlatformTarget, 'name'>,
): string {
  // Safe regex boundary: converts ASCII platform names into URL/key-safe hyphenated slugs.
  return (
    'nointro-' +
    target.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
  );
}

/**
 * Returns the Spludlow Datomatic XML mirror URL for a No-Intro target.
 * Unofficial community DATs (such as PSVgameSD) live under `/no-intro/unofficial/`.
 */
export function getNoIntroSpludlowUrl(target: NoIntroPlatformTarget): string {
  // Safe regex boundary: checks Spludlow subset prefix and strips optional `.xml`/`.dat` filename extension.
  const isUnofficial = /^Unofficial\s*-\s*/i.test(target.spludlowName);
  const rawBaseName = target.spludlowName.replace(/\.(?:xml|dat)$/i, '');
  const bucket = isUnofficial ? 'unofficial' : 'no-intro';
  return `https://data.spludlow.co.uk/no-intro/${bucket}/${encodeURIComponent(rawBaseName)}.xml`;
}
