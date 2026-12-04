/**
 * RETAIL DEALS & STOCK CLIENT (VIDEOGAMESPLUS, PNP GAMES)
 *
 * Integrates with:
 * 1. VideoGamesPlus / videogamesplus.ca Shopify JSON & Predictive Search API (CA - CAD converted to USD)
 * 2. PNP Games / pnpgamesonline.com WooCommerce Store API v1 (CA - CAD converted to USD)
 *
 * Covers both physical video games (deals + pre-orders) and toys-to-life / amiibo figures.
 * Designed to stay well within Cloudflare Workers Free Tier limits (~20 subrequests per run).
 */

import { buildStructuralTitleCandidates } from './title_matching.js';
import {
  cleanStorefrontTitle,
  classifyStorefrontProduct,
  decodeHtmlEntities,
  GAME_WITH_TOY_BUNDLE_REGEX,
  isPositiveGameProductType,
  isStandaloneToyListingFromInput,
  isStorefrontNonGameOrMultiBoxBundle as classifyIsNonGameOrBundle,
  normalizeStoreManufacturer,
} from './storefront_classifier.js';
export {
  classifyStorefrontProduct,
  decodeHtmlEntities,
  isPositiveGameProductType,
};

export type RetailStoreName =
  'VGP' | 'PNP Games' | 'Game Over Videogames' | 'J&L Game';

export interface RetailDealItem {
  store: RetailStoreName;
  sku: string;
  name: string;
  upc?: string;
  regularPrice: number; // USD dollars (e.g. 29.99)
  salePrice: number; // USD dollars (e.g. 9.99)
  onSale: boolean;
  percentSavings: number;
  url: string;
  platform?: string;
  productType?: string;
  tags?: string[];
  categories?: string[];
  attributes?: Record<string, string>;
  condition?: 'new' | 'used';
  region?: string;
  manufacturer?: string | null;
  onlineAvailability: boolean;
  categoryHint?: 'game' | 'toy';
  isPreOrder?: boolean;
  releaseDate?: string | null;
}

export const DEFAULT_CAD_TO_USD_RATE = 0.73;

/**
 * Maps retailer platform strings to Collection Tracker platform IDs.
 */
export const RETAIL_TO_TRACKER_PLATFORM: Record<string, number> = {
  '3DO': 1,
  '3DO Interactive Multiplayer': 1,
  'Atari 2600': 2,
  'Atari 5200': 3,
  'Atari 7800': 4,
  'Atari Lynx': 5,
  Lynx: 5,
  'Atari Jaguar': 6,
  Jaguar: 6,
  ColecoVision: 7,
  Intellivision: 8,
  'Neo Geo AES': 9,
  'Neo Geo': 9,
  'Neo Geo CD': 10,
  'Neo Geo Pocket Color': 11,
  'Neo Geo Pocket': 11,
  NGPC: 11,
  NGP: 11,
  'Neo Geo X': 12,
  'Nintendo Entertainment System': 13,
  NES: 13,
  Famicom: 13,
  'Game Boy': 14,
  GB: 14,
  'Super Nintendo Entertainment System': 15,
  'Super Nintendo': 15,
  SNES: 15,
  'Super Famicom': 15,
  SFC: 15,
  'Virtual Boy': 16,
  'Nintendo 64': 17,
  N64: 17,
  'Game Boy Color': 18,
  GBC: 18,
  'Game Boy Advance': 19,
  GBA: 19,
  'Nintendo GameCube': 20,
  GameCube: 20,
  'Nintendo DS': 21,
  DS: 21,
  NDS: 21,
  Wii: 22,
  'Nintendo Wii': 22,
  'Nintendo 3DS': 23,
  '3DS': 23,
  'Wii U': 24,
  'Nintendo Wii U': 24,
  'New Nintendo 3DS': 25,
  'New 3DS': 25,
  N3DS: 25,
  'Nintendo Switch': 26,
  Switch: 26,
  NSW: 26,
  'Nintendo Switch 2': 27,
  'Switch 2': 27,
  NSW2: 27,
  NS2: 27,
  'Philips CD-i': 28,
  'CD-i': 28,
  PlayStation: 29,
  PS1: 29,
  PSX: 29,
  'PlayStation 2': 30,
  PS2: 30,
  'PlayStation Portable': 31,
  PSP: 31,
  'PlayStation 3': 32,
  PS3: 32,
  'PlayStation Vita': 33,
  'PS Vita': 33,
  PSV: 33,
  VITA: 33,
  'PlayStation 4': 34,
  PS4: 34,
  'SONY PLAYSTATION 4': 34,
  'PlayStation 5': 35,
  PS5: 35,
  'SONY PLAYSTATION 5': 35,
  'PlayStation VR': 34,
  PSVR: 34,
  'PlayStation VR2': 35,
  PSVR2: 35,
  'Sega Master System': 36,
  'Master System': 36,
  SMS: 36,
  'Sega Genesis': 37,
  Genesis: 37,
  'Mega Drive': 37,
  'Sega Mega Drive': 37,
  'Sega Game Gear': 38,
  'Game Gear': 38,
  'Sega CD': 39,
  'Mega-CD': 39,
  'Mega CD': 39,
  'Sega Pico': 40,
  'Sega 32X': 41,
  '32X': 41,
  'Sega Saturn': 42,
  Saturn: 42,
  Dreamcast: 43,
  'Sega Dreamcast': 43,
  'Game.com': 44,
  'TurboGrafx-16': 45,
  'TurboGrafx 16': 45,
  'PC Engine': 45,
  SuperGrafx: 45,
  TG16: 45,
  'TurboGrafx CD': 46,
  'TurboGrafx-CD': 46,
  'PC Engine CD': 46,
  Xbox: 47,
  'Original Xbox': 47,
  'Xbox 360': 48,
  X360: 48,
  'Xbox One': 49,
  XB1: 49,
  'XBOX ONE': 49,
  'Xbox One / Xbox Series X': 49,
  'Xbox Series X / Xbox One': 49,
  'Xbox Series X': 50,
  'Xbox Series S': 50,
  'Xbox Series X|S': 50,
  'XBOX SERIES X': 50,
  XSX: 50,
  'Famicom Disk System': 54,
  FDS: 54,
  'Nintendo 64DD': 55,
  '64DD': 55,
  WonderSwan: 56,
  WS: 56,
  'WonderSwan Color': 57,
  WSC: 57,
  SwanCrystal: 57,
  'Pokémon mini': 58,
  'Pokemon Mini': 58,
  Evercade: 59,
  'Blaze Evercade': 59,
  'Amiga CD32': 60,
  CD32: 60,
  'Magnavox Odyssey 2': 61,
  'Odyssey 2': 61,
  Videopac: 61,
  Vectrex: 62,
  'SG-1000': 63,
  'PC-FX': 64,
  'Fairchild Channel F': 65,
  'Channel F': 65,
  'Bally Astrocade': 66,
  Astrocade: 66,
  'Emerson Arcadia 2001': 67,
  'Arcadia 2001': 67,
  'Watara Supervision': 68,
  Supervision: 68,
  'Commodore CDTV': 69,
  CDTV: 69,
  'Bandai Playdia': 70,
  Playdia: 70,
  'Super Cassette Vision': 71,
  'Epoch Super Cassette Vision': 71,
  'Apple Bandai Pippin': 72,
  'Apple Pippin': 72,
  Pippin: 72,
  'Mega Duck': 73,
  'Cougar Boy': 73,
  Gizmondo: 74,
  'VM Labs Nuon': 75,
  NUON: 75,
  'Casio Loopy': 76,
};

const CASE_INSENSITIVE_PLATFORM_MAP = new Map<string, number>(
  Object.entries(RETAIL_TO_TRACKER_PLATFORM).map(([k, v]) => [
    k.toLowerCase().trim(),
    v,
  ]),
);

// Safe regex boundary: detects explicit hardware-compatibility callouts printed on unstructured
// retail product titles/platform strings before catalog entity matching.
const NEW_3DS_EXCLUSIVE_RE =
  /\b(?:ONLY\s+WORKS\s+ON\s+NEW\s+(?:NINTENDO\s+)?3DS(?:\s*(?:&|AND)\s*2DS(?:\s+SYSTEMS)?)?|New\s+(?:Nintendo\s+)?3DS(?:\s+XL|\s+LL)?|N3DS)\b/i;

// Safe regex boundary: detects explicit Game Boy Color hardware exclusivity markers in storefront titles.
const GBC_EXCLUSIVE_RE =
  /\b(?:Only\s+for\s+Game\s+Boy\s+Color|Game\s+Boy\s+Color)\b|(?:\(|\[|[-–—]\s*|\s)GBC(?:\)|\]|\s|$)/i;

/**
 * Resolves a Collection Tracker platform ID from an explicit platform string or trailing title suffix.
 */
// Safe regex boundary: ordered table of closed trailing hardware platform labels used by retail feeds.
const TRAILING_TITLE_PLATFORM_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  platformId: number;
}> = [
  {
    pattern: /\b(Nintendo\s*Switch\s*2|Switch\s*2|NSW2)\b\s*$/i,
    platformId: 27,
  },
  { pattern: /\b(Nintendo\s*Switch|Switch|NSW)\b\s*$/i, platformId: 26 },
  { pattern: /\b(PlayStation\s*VR2|PS\s*VR2|PSVR2)\b\s*$/i, platformId: 35 },
  { pattern: /\b(PlayStation\s*VR|PS\s*VR|PSVR)\b\s*$/i, platformId: 34 },
  { pattern: /\b(PlayStation\s*5|PS5)\b\s*$/i, platformId: 35 },
  { pattern: /\b(PlayStation\s*4|PS4)\b\s*$/i, platformId: 34 },
  { pattern: /\b(PlayStation\s*3|PS3)\b\s*$/i, platformId: 32 },
  { pattern: /\b(PlayStation\s*2|PS2)\b\s*$/i, platformId: 30 },
  { pattern: /\b(PlayStation\s*Vita|PS\s*Vita|Vita)\b\s*$/i, platformId: 33 },
  { pattern: /\b(PlayStation\s*Portable|PSP)\b\s*$/i, platformId: 31 },
  // Dual Xbox One / Series X titles always resolve to forward-compatible Xbox One (49)
  {
    pattern:
      /\b(Xbox\s*One|XB1)\b(?:\s*[/|,&]\s*\b(?:Xbox\s*Series\s*[XS](?:[|/]S)?|XSX)\b)?\s*$/i,
    platformId: 49,
  },
  {
    pattern:
      /\b(?:Xbox\s*Series\s*[XS](?:[|/]S)?|XSX)\s*[/|,&]\s*\b(Xbox\s*One|XB1)\b\s*$/i,
    platformId: 49,
  },
  {
    pattern: /\b(Xbox\s*Series\s*[XS](\|[XS])?|XSX)\b\s*$/i,
    platformId: 50,
  },
  { pattern: /\b(Xbox\s*360|X360)\b\s*$/i, platformId: 48 },
  { pattern: /\b(Nintendo\s*3DS|3DS)\b\s*$/i, platformId: 23 },
  { pattern: /\b(Nintendo\s*DS|NDS|DS)\b\s*$/i, platformId: 21 },
  { pattern: /\b(Wii\s*U)\b\s*$/i, platformId: 24 },
  { pattern: /\b(Nintendo\s*Wii|Wii)\b\s*$/i, platformId: 22 },
  { pattern: /\b(Game\s*Boy|GB)\b\s*$/i, platformId: 14 },
  { pattern: /\bEvercade\b\s*$/i, platformId: 59 },
  { pattern: /\bWonderSwan\s*Color\b\s*$/i, platformId: 57 },
  { pattern: /\bWonderSwan\b\s*$/i, platformId: 56 },
];

export function resolveRetailPlatformId(
  platformStr?: string | null,
  rawTitle?: string | null,
): number | undefined {
  const decodedRaw = rawTitle ? decodeHtmlEntities(rawTitle).trim() : '';

  // Dual Xbox One + Series X releases always normalize forward-compatibly to Xbox One (49)
  // before structured platform hints like `XSX` or `Xbox Series X`.
  if (
    decodedRaw &&
    // Safe regex boundary: matches closed dual-Xbox One/Series X listing combinations before single-platform resolution.
    (/^(?:XSX\s+XB1|XB1\s+XSX)\b/i.test(decodedRaw) ||
      (/\b(?:Xbox\s*One|XB1)\b/i.test(decodedRaw) &&
        /\b(?:Xbox\s*Series\s*[XS]|XSX)\b/i.test(decodedRaw)))
  ) {
    return 49;
  }

  // Prefer structured store platform metadata before fallback title prefix/suffix heuristics.
  if (platformStr) {
    const platNorm = platformStr.toLowerCase().trim();
    const direct =
      RETAIL_TO_TRACKER_PLATFORM[platformStr] ??
      CASE_INSENSITIVE_PLATFORM_MAP.get(platNorm);
    if (direct !== undefined) {
      // Sub-platform hardware exclusivity in product title/tags upgrades generic 3DS->25 and GB->18
      if (
        direct === 23 &&
        (NEW_3DS_EXCLUSIVE_RE.test(decodedRaw) ||
          NEW_3DS_EXCLUSIVE_RE.test(platformStr))
      ) {
        return 25;
      }
      if (
        direct === 14 &&
        (GBC_EXCLUSIVE_RE.test(decodedRaw) ||
          GBC_EXCLUSIVE_RE.test(platformStr))
      ) {
        return 18;
      }
      if (direct === 47 && decodedRaw) {
        // Safe regex boundary: distinguishes Xbox One vs Series X when Shopify/WooCommerce passes generic Xbox label.
        if (/\b(?:xbox\s*one|xb1)\b/i.test(decodedRaw)) {
          return 49;
        }
        // Safe regex boundary: matches closed Xbox Series X/S tokens when generic Xbox platform tag needs disambiguation.
        if (/\b(?:xbox\s*series\s*[xs](?:[|/][xs])?|xsx)\b/i.test(decodedRaw)) {
          return 50;
        }
      }
      return direct;
    }
    // Safe regex boundary: dual Xbox One / Series X strings always classify as forward-compatible Xbox One (49)
    if (/\b(xbox\s*one|xb1)\b/i.test(platformStr)) {
      return 49;
    }
    // Safe regex boundary: matches closed Xbox Series X/S tokens in unstructured platform text.
    if (/\b(xbox\s*series\s*[xs](\|[xs])?|xsx)\b/i.test(platformStr)) {
      return 50;
    }
  }

  if (decodedRaw) {
    // Fallback leading title console codes (Game Over Videogames / unstructured feeds)
    // Safe regex boundary: matches closed leading console codes prefixed by retailers before product titles.
    if (/^(?:XB1|Xbox\s+One)\b/i.test(decodedRaw)) {
      return 49;
    }
    // Safe regex boundary: matches closed leading Xbox Series X/S retailer prefix.
    if (/^(?:XSX|Xbox\s+Series\s+[XS](?:[|/]S)?)\b/i.test(decodedRaw)) {
      return 50;
    }
    // Safe regex boundary: matches closed leading PlayStation Vita retailer prefix.
    if (/^(?:PSV|PS\s*VITA)\b/i.test(decodedRaw)) {
      return 33;
    }
    // Safe regex boundary: matches closed leading PS4 retailer prefix.
    if (/^PS4\b/i.test(decodedRaw)) {
      return 34;
    }
    // Safe regex boundary: matches closed leading PS5 retailer prefix.
    if (/^PS5\b/i.test(decodedRaw)) {
      return 35;
    }
    if (NEW_3DS_EXCLUSIVE_RE.test(decodedRaw)) {
      return 25;
    }
    if (GBC_EXCLUSIVE_RE.test(decodedRaw)) {
      return 18;
    }

    // Safe regex boundary: trims closed bracketed/parenthetical punctuation tails before trailing platform suffix check.
    const decoded = decodedRaw.replace(/[\])\s]+$/, '');
    for (const entry of TRAILING_TITLE_PLATFORM_PATTERNS) {
      if (entry.pattern.test(decoded)) {
        return entry.platformId;
      }
    }
  }

  return undefined;
}

/**
 * Cleans a retailer product title by decoding HTML entities and removing trailing
 * platform suffixes, shipping tags, and edition noise using structural framing rules.
 * e.g., "Marvel's Spider-Man: Miles Morales - PlayStation 4" -> "Marvel's Spider-Man: Miles Morales"
 */
export function cleanRetailTitle(rawTitle: string): string {
  return cleanStorefrontTitle(rawTitle).cleanTitle;
}

/**
 * Normalizes title for loose comparison.
 */
export function normalizeTitle(title: string): string {
  // Safe regex boundary: strips NFD combining diacritics, `&`, and punctuation for loose retail title slug equality.
  return decodeHtmlEntities(title)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

/**
 * Fetches live CAD to USD exchange rate from open.er-api.com (no API key required).
 * Gracefully falls back to DEFAULT_CAD_TO_USD_RATE (0.73) on failure.
 */
export async function fetchCadToUsdRate(
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  try {
    const res = await fetchFn('https://open.er-api.com/v6/latest/CAD', {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return DEFAULT_CAD_TO_USD_RATE;
    const data = (await res.json()) as { rates?: { USD?: number } };
    const rate = data?.rates?.USD;
    if (typeof rate === 'number' && rate > 0.4 && rate < 1.5) {
      return rate;
    }
  } catch {
    // Fallback to default CAD->USD conversion
  }
  return DEFAULT_CAD_TO_USD_RATE;
}

/**
 * Returns true if a storefront title, product_type, or tags represents non-game
 * hardware/merchandise or a storefront multi-box bundle rather than a single
 * retail release or single physical game cart/disc.
 */
export function isStorefrontNonGameOrMultiBoxBundle(
  title: string,
  productType?: string | null,
  tagsText?: string | null,
  structured?: {
    store?: string | null;
    categories?: string[] | null;
    attributes?: Record<string, string> | null;
    categoryHint?: 'game' | 'toy' | null;
    platform?: string | null;
  },
): boolean {
  return classifyIsNonGameOrBundle(title, productType, tagsText, structured);
}

/**
 * Returns true if a retailer product title/type is clearly hardware, apparel, TCG,
 * audio, book, accessory merchandise, or a storefront multi-box bundle rather than
 * a physical game release.
 */
export function isNonGameRetailTitle(
  title: string,
  productType?: string | null,
  tagsText?: string | null,
  structured?: {
    store?: string | null;
    categories?: string[] | null;
    attributes?: Record<string, string> | null;
    categoryHint?: 'game' | 'toy' | null;
    platform?: string | null;
  },
): boolean {
  return classifyIsNonGameOrBundle(title, productType, tagsText, structured);
}

const MONTH_NAME_MAP: Record<string, string> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
};

/**
 * Extracts a YYYY-MM-DD release/ship date from retailer titles or HTML descriptions
 * (e.g., "ESTIMATED SHIP DATE MAY 22 2026" or "Release Date: October 17, 2026").
 * Rejects common placeholder dates like Dec 31 or far-future TBAs.
 */
export function parseRetailReleaseDate(text?: string | null): string | null {
  if (!text) return null;
  // Safe regex boundary: strips HTML markup prior to structured `Release/Ship Date:` extraction.
  const plain = decodeHtmlEntities(text).replace(/<[^>]+>/g, ' ');

  // Safe regex boundary: extracts explicit ISO `Release/Ship/Street Date: YYYY-MM-DD` label from product copy.
  const isoMatch = plain.match(
    /(?:release|ship|street)\s*date\s*[:\-–—]?\s*(\d{4}-\d{2}-\d{2})/i,
  );
  if (isoMatch) {
    const [, dateStr] = isoMatch;
    if (!dateStr.endsWith('-12-31') && dateStr <= '2035-12-31') {
      return dateStr;
    }
  }

  // Safe regex boundary: extracts explicit English `Month DD, YYYY` release/ship date labeled in retail product copy.
  const namedMatch = plain.match(
    /(?:estimated\s+ship\s+date|release\s+date|ships(?:\s+on)?|releases(?:\s+on)?)\s*[:\-–—]?\s*(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})/i,
  );
  if (namedMatch) {
    const month = MONTH_NAME_MAP[namedMatch[1].toLowerCase()];
    const dayNum = parseInt(namedMatch[2], 10);
    const year = parseInt(namedMatch[3], 10);
    if (month && dayNum >= 1 && dayNum <= 31 && year >= 2020 && year <= 2035) {
      if (month === '12' && dayNum === 31) return null; // Dec 31 placeholder
      return `${year}-${month}-${String(dayNum).padStart(2, '0')}`;
    }
  }

  return null;
}

interface VgpShopifyVariant {
  id: number;
  price: string;
  compare_at_price: string | null;
  available: boolean;
  sku?: string;
  barcode?: string | null;
}

interface VgpShopifyProduct {
  id: number;
  title: string;
  handle: string;
  product_type?: string;
  body_html?: string;
  published_at?: string;
  tags?: string[];
  variants?: VgpShopifyVariant[];
}

interface VgpSearchSuggestProduct {
  id?: number;
  title?: string;
  handle?: string;
  url?: string;
  available?: boolean;
  price?: string;
  compare_at_price_max?: string;
  compare_at_price_min?: string;
  product_type?: string;
}

function parseVgpProductToRetailItem(
  prod: VgpShopifyProduct,
  cadToUsdRate: number,
  forceOnSaleFlag?: boolean,
  categoryHint?: 'game' | 'toy',
  options?: { allowUnavailable?: boolean; isPreOrder?: boolean },
): RetailDealItem | null {
  const allowUnavailable = options?.allowUnavailable ?? false;
  const candidateVariants = (prod.variants || []).filter(
    (v) => (allowUnavailable || v.available) && parseFloat(v.price) > 0,
  );
  if (candidateVariants.length === 0) return null;

  // Select lowest price matching variant
  candidateVariants.sort((a, b) => parseFloat(a.price) - parseFloat(b.price));
  const bestVar = candidateVariants[0];

  const priceCad = parseFloat(bestVar.price);
  const compareCad = bestVar.compare_at_price
    ? parseFloat(bestVar.compare_at_price)
    : priceCad;

  const salePriceUsd = Number((priceCad * cadToUsdRate).toFixed(2));
  const regularPriceUsd = Number(
    (Math.max(compareCad, priceCad) * cadToUsdRate).toFixed(2),
  );
  const isDiscounted = regularPriceUsd > salePriceUsd;
  const discountPct = isDiscounted
    ? Math.round(((regularPriceUsd - salePriceUsd) / regularPriceUsd) * 100)
    : 0;

  const tags = Array.isArray(prod.tags)
    ? prod.tags
        .map((t) => decodeHtmlEntities(String(t || '')).trim())
        .filter(Boolean)
    : [];
  const tagStr = tags.join(' ');
  const releaseDate =
    parseRetailReleaseDate(prod.body_html) ||
    parseRetailReleaseDate(prod.title);
  const isPreOrder =
    options?.isPreOrder ||
    // Safe regex boundary: matches Shopify storefront `pre-order`/`preorder` status token in title/tags.
    /\bpre[\s-]?order\b/i.test(`${prod.title} ${tagStr}`);
  const classified = classifyStorefrontProduct({
    store: 'VGP',
    title: prod.title,
    productType: prod.product_type,
    tags,
    categoryHint,
    platform: prod.product_type || undefined,
  });

  return {
    store: 'VGP',
    sku: bestVar.sku || String(prod.id),
    name: prod.title,
    upc: bestVar.barcode || undefined,
    regularPrice: regularPriceUsd,
    salePrice: salePriceUsd,
    onSale: forceOnSaleFlag ?? isDiscounted,
    percentSavings: discountPct,
    url: `https://videogamesplus.ca/products/${prod.handle}`,
    platform: prod.product_type || undefined,
    productType: prod.product_type || undefined,
    ...(tags.length > 0 ? { tags } : {}),
    ...(classified.condition ? { condition: classified.condition } : {}),
    ...(classified.region ? { region: classified.region } : {}),
    ...(classified.manufacturer
      ? { manufacturer: classified.manufacturer }
      : {}),
    onlineAvailability: bestVar.available,
    categoryHint,
    ...(isPreOrder ? { isPreOrder: true } : {}),
    ...(releaseDate ? { releaseDate } : {}),
  };
}

const RETAIL_USER_AGENT = 'CollectionTracker/2.0 (RetailCatalogSync)';

async function fetchRetailResponse(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs = 15000,
): Promise<Response> {
  const attempt = () =>
    fetchFn(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': RETAIL_USER_AGENT,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

  try {
    const res = await attempt();
    if (res.ok || (res.status !== 429 && res.status < 500)) {
      return res;
    }
    await new Promise((r) => setTimeout(r, 50));
    return await attempt();
  } catch (err) {
    await new Promise((r) => setTimeout(r, 50));
    try {
      return await attempt();
    } catch {
      throw err;
    }
  }
}

async function fetchVgpNewPreOrdersWithStatus(
  fetchFn: typeof fetch = fetch,
  maxPages = 2,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<{ items: RetailDealItem[]; complete: boolean }> {
  const items: RetailDealItem[] = [];
  const todayIso = new Date().toISOString().slice(0, 10);
  const collectionBases = [
    'https://videogamesplus.ca/collections/pre-orders/products.json',
    'https://videogamesplus.ca/collections/all/products.json',
  ];

  let lastErrorStatus = '';
  let complete = true;
  for (let cIdx = 0; cIdx < collectionBases.length; cIdx++) {
    const baseUrl = collectionBases[cIdx];
    const collected: RetailDealItem[] = [];
    let collectionFailedOnPage1 = false;

    for (let page = 1; page <= maxPages; page++) {
      const url = `${baseUrl}?limit=250&page=${page}`;
      let res: Response;
      try {
        res = await fetchRetailResponse(fetchFn, url);
      } catch (err) {
        lastErrorStatus = err instanceof Error ? err.message : String(err);
        if (page === 1) {
          collectionFailedOnPage1 = true;
          break;
        }
        console.warn(`[RetailPreOrderSync] VGP page ${page} warning:`, err);
        complete = false;
        break;
      }

      if (!res.ok) {
        lastErrorStatus = `${res.status}: ${res.statusText}`;
        if (page === 1) {
          collectionFailedOnPage1 = true;
          break;
        }
        console.warn(
          `[RetailPreOrderSync] VGP Pre-Order API page ${page} returned status ${lastErrorStatus}`,
        );
        complete = false;
        break;
      }

      let products: VgpShopifyProduct[];
      try {
        const data = (await res.json()) as { products?: VgpShopifyProduct[] };
        products = data.products || [];
      } catch (err) {
        lastErrorStatus = err instanceof Error ? err.message : String(err);
        if (page === 1) {
          collectionFailedOnPage1 = true;
          break;
        }
        console.warn(
          `[RetailPreOrderSync] VGP page ${page} JSON warning:`,
          err,
        );
        complete = false;
        break;
      }
      if (products.length === 0) break;

      for (const prod of products) {
        const tagStr = Array.isArray(prod.tags) ? prod.tags.join(' ') : '';
        const item = parseVgpProductToRetailItem(
          prod,
          cadToUsdRate,
          false,
          'game',
          {
            allowUnavailable: true,
          },
        );
        if (
          !item ||
          isNonGameRetailTitle(item.name, item.productType, tagStr, item)
        ) {
          continue;
        }
        if (
          item.isPreOrder ||
          (item.releaseDate && item.releaseDate >= todayIso)
        ) {
          collected.push({ ...item, isPreOrder: true });
        }
      }

      if (products.length < 250) break;
    }

    if (!collectionFailedOnPage1 && collected.length > 0) {
      items.push(...collected);
      break;
    }
    if (cIdx === collectionBases.length - 1 && collectionFailedOnPage1) {
      throw new Error(
        `VGP Pre-Order API request failed with status ${lastErrorStatus}`,
      );
    }
  }

  return { items, complete };
}

/**
 * Fetches newest game pre-orders & recent physical releases from VideoGamesPlus
 * via `/collections/pre-orders/products.json` with fallback to `/collections/all/products.json`.
 */
export async function fetchVgpNewPreOrders(
  fetchFn: typeof fetch = fetch,
  maxPages = 2,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<RetailDealItem[]> {
  const { items } = await fetchVgpNewPreOrdersWithStatus(
    fetchFn,
    maxPages,
    cadToUsdRate,
  );
  return items;
}

async function fetchVgpDealsWithStatus(
  fetchFn: typeof fetch = fetch,
  maxPages = 6,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<{ items: RetailDealItem[]; complete: boolean }> {
  const deals: RetailDealItem[] = [];
  let complete = true;

  for (let page = 1; page <= maxPages; page++) {
    const url = `https://videogamesplus.ca/collections/sales/products.json?limit=250&page=${page}`;
    let res: Response;
    try {
      res = await fetchRetailResponse(fetchFn, url);
    } catch (err) {
      if (page === 1) throw err;
      console.warn(`[RetailSync] VGP page ${page} fetch warning:`, err);
      complete = false;
      break;
    }

    if (!res.ok) {
      const msg = `VGP API request failed with status ${res.status}: ${res.statusText}`;
      if (page === 1) throw new Error(msg);
      console.warn(`[RetailSync] ${msg} (salvaging ${deals.length} items)`);
      complete = false;
      break;
    }

    let products: VgpShopifyProduct[];
    try {
      const data = (await res.json()) as { products?: VgpShopifyProduct[] };
      products = data.products || [];
    } catch (err) {
      if (page === 1) throw err;
      console.warn(`[RetailSync] VGP page ${page} JSON warning:`, err);
      complete = false;
      break;
    }
    if (products.length === 0) break;

    for (const prod of products) {
      const tagStr = Array.isArray(prod.tags) ? prod.tags.join(' ') : '';
      const item = parseVgpProductToRetailItem(prod, cadToUsdRate, true);
      if (
        item &&
        !isNonGameRetailTitle(item.name, item.productType, tagStr, item)
      ) {
        deals.push(item);
      }
    }

    if (products.length < 250) break;
  }

  return { items: deals, complete };
}

/**
 * Fetches active in-stock video game deals from VideoGamesPlus (videogamesplus.ca)
 * via their public Shopify JSON endpoint (/collections/sales/products.json).
 * Converts CAD prices to USD using cadToUsdRate.
 */
export async function fetchVgpDeals(
  fetchFn: typeof fetch = fetch,
  maxPages = 6,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<RetailDealItem[]> {
  const { items } = await fetchVgpDealsWithStatus(
    fetchFn,
    maxPages,
    cadToUsdRate,
  );
  return items;
}

async function fetchVgpAmiiboStockWithStatus(
  fetchFn: typeof fetch = fetch,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<{ items: RetailDealItem[]; complete: boolean }> {
  const byUrl = new Map<string, RetailDealItem>();
  let primaryOk = false;

  // 1. Primary amiibo-collection JSON feed
  try {
    const colUrl =
      'https://videogamesplus.ca/collections/amiibo-collection/products.json?limit=250&page=1';
    const res = await fetchRetailResponse(fetchFn, colUrl);
    if (res.ok) {
      primaryOk = true;
      const data = (await res.json()) as { products?: VgpShopifyProduct[] };
      for (const prod of data.products || []) {
        const tagStr = Array.isArray(prod.tags) ? prod.tags.join(' ') : '';
        if (
          // Safe regex boundary: closed set of supported toys-to-life ecosystem names (`amiibo`, `Skylanders`, `Starlink`).
          !/\b(amiibo|skylanders?|starlink)\b/i.test(
            `${prod.title} ${prod.handle} ${prod.product_type || ''} ${tagStr}`,
          )
        ) {
          continue;
        }
        const item = parseVgpProductToRetailItem(
          prod,
          cadToUsdRate,
          undefined,
          'toy',
        );
        if (item) {
          byUrl.set(item.url, item);
        }
      }
    }
  } catch {
    // Continue to predictive search fallback
  }

  // 2. Predictive search endpoint to capture wave-specific amiibo sub-collections
  let suggestOk = false;
  try {
    const suggestUrl =
      'https://videogamesplus.ca/search/suggest.json?q=amiibo&resources[type]=product&resources[limit]=250&resources[options][unavailable_products]=hide';
    const res = await fetchRetailResponse(fetchFn, suggestUrl);
    if (res.ok) {
      suggestOk = true;
      const data = (await res.json()) as {
        resources?: { results?: { products?: VgpSearchSuggestProduct[] } };
      };
      const products = data?.resources?.results?.products || [];
      for (const prod of products) {
        if (prod.available === false || !prod.title) continue;
        const priceCad = parseFloat(prod.price || '0');
        if (isNaN(priceCad) || priceCad <= 0) continue;

        const compareCad = parseFloat(
          prod.compare_at_price_max || prod.compare_at_price_min || '0',
        );
        const salePriceUsd = Number((priceCad * cadToUsdRate).toFixed(2));
        const regularPriceUsd = Number(
          (Math.max(compareCad, priceCad) * cadToUsdRate).toFixed(2),
        );
        const isDiscounted = regularPriceUsd > salePriceUsd;
        const discountPct = isDiscounted
          ? Math.round(
              ((regularPriceUsd - salePriceUsd) / regularPriceUsd) * 100,
            )
          : 0;

        const rawPath = prod.url
          ? prod.url.split('?')[0]
          : prod.handle
            ? `/products/${prod.handle}`
            : '';
        if (!rawPath) continue;
        const cleanUrl = rawPath.startsWith('http')
          ? rawPath
          : `https://videogamesplus.ca${rawPath}`;

        if (!byUrl.has(cleanUrl)) {
          byUrl.set(cleanUrl, {
            store: 'VGP',
            sku: String(prod.id || cleanUrl),
            name: prod.title,
            regularPrice: regularPriceUsd,
            salePrice: salePriceUsd,
            onSale: isDiscounted,
            percentSavings: discountPct,
            url: cleanUrl,
            platform: prod.product_type || undefined,
            onlineAvailability: true,
            categoryHint: 'toy',
          });
        }
      }
    }
  } catch {
    // Non-fatal if suggest endpoint fails
  }

  return {
    items: Array.from(byUrl.values()),
    complete: primaryOk && suggestOk,
  };
}

/**
 * Fetches in-stock amiibo & toys-to-life from VideoGamesPlus (videogamesplus.ca)
 * via their /collections/amiibo-collection/products.json endpoint and Shopify
 * predictive search (/search/suggest.json?q=amiibo).
 * Captures both on-sale and regular-price in-stock items in 2 subrequests.
 */
export async function fetchVgpAmiiboStock(
  fetchFn: typeof fetch = fetch,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<RetailDealItem[]> {
  const { items } = await fetchVgpAmiiboStockWithStatus(fetchFn, cadToUsdRate);
  return items;
}

interface PnpWooProduct {
  id: number;
  name: string;
  slug: string;
  permalink: string;
  sku?: string;
  on_sale: boolean;
  is_in_stock: boolean;
  short_description?: string;
  description?: string;
  prices?: {
    price: string;
    regular_price: string;
    sale_price: string;
    currency_code: string;
    currency_minor_unit?: number;
  };
  categories?: Array<{ name?: string; slug?: string }>;
  tags?: Array<{ name?: string }>;
  attributes?: Array<{
    name: string;
    taxonomy: string;
    terms?: Array<{ name: string; slug: string }>;
  }>;
}

function parsePnpProductToRetailItem(
  prod: PnpWooProduct,
  cadToUsdRate: number,
  forceOnSaleFlag?: boolean,
  categoryHint?: 'game' | 'toy',
  options?: { allowOutOfStock?: boolean; isPreOrder?: boolean },
): RetailDealItem | null {
  const allowOutOfStock = options?.allowOutOfStock ?? false;
  if ((!allowOutOfStock && !prod.is_in_stock) || !prod.prices) return null;

  const minorUnit = prod.prices.currency_minor_unit ?? 2;
  const divisor = Math.pow(10, minorUnit);
  const priceCad = parseFloat(prod.prices.price) / divisor;
  const regularCad =
    parseFloat(prod.prices.regular_price || prod.prices.price) / divisor;

  if (isNaN(priceCad) || priceCad <= 0) return null;

  const salePriceUsd = Number((priceCad * cadToUsdRate).toFixed(2));
  const regularPriceUsd = Number(
    (Math.max(regularCad, priceCad) * cadToUsdRate).toFixed(2),
  );
  const isDiscounted = regularPriceUsd > salePriceUsd;
  const discountPct = isDiscounted
    ? Math.round(((regularPriceUsd - salePriceUsd) / regularPriceUsd) * 100)
    : 0;

  const attributes: Record<string, string> = {};
  for (const attr of prod.attributes || []) {
    const key = decodeHtmlEntities(attr.name || '').trim();
    const val = (attr.terms || [])
      .map((t) => decodeHtmlEntities(t.name || '').trim())
      .filter(Boolean)
      .join(', ');
    if (key && val) {
      attributes[key] = val;
    }
  }
  const categories = (prod.categories || [])
    .map((c) => decodeHtmlEntities(c.name || '').trim())
    .filter(Boolean);
  const tags = (prod.tags || [])
    .map((t) => decodeHtmlEntities(t.name || '').trim())
    .filter(Boolean);

  // Extract platform attribute if available
  const platAttr = (prod.attributes || []).find(
    (a) => a.taxonomy === 'pa_platform' || a.name?.toLowerCase() === 'platform',
  );
  const platName = platAttr?.terms?.[0]?.name
    ? decodeHtmlEntities(platAttr.terms[0].name).trim()
    : undefined;

  const decodedName = decodeHtmlEntities(prod.name);
  const releaseDate =
    parseRetailReleaseDate(decodedName) ||
    parseRetailReleaseDate(prod.short_description) ||
    parseRetailReleaseDate(prod.description);
  const isPreOrder =
    // Safe regex boundary: matches WooCommerce/PNP storefront `pre-order`/`preorder` status token in decoded title.
    options?.isPreOrder || /\bpre[\s-]?order\b/i.test(decodedName);

  const pnpProductType = attributes['Product Type'] || undefined;
  const manufacturer = normalizeStoreManufacturer(attributes['Manufacturer']);
  const classified = classifyStorefrontProduct({
    store: 'PNP Games',
    title: decodedName,
    platform: platName,
    productType: pnpProductType,
    categories,
    tags,
    attributes,
    manufacturer,
    categoryHint,
  });

  return {
    store: 'PNP Games',
    sku: prod.sku || String(prod.id),
    name: decodedName,
    regularPrice: regularPriceUsd,
    salePrice: salePriceUsd,
    onSale: forceOnSaleFlag ?? Boolean(prod.on_sale || isDiscounted),
    percentSavings: discountPct,
    url: prod.permalink,
    platform: platName || undefined,
    ...(pnpProductType ? { productType: pnpProductType } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(categories.length > 0 ? { categories } : {}),
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    ...(classified.condition ? { condition: classified.condition } : {}),
    ...(classified.region ? { region: classified.region } : {}),
    ...(manufacturer ? { manufacturer } : {}),
    onlineAvailability: Boolean(prod.is_in_stock),
    categoryHint,
    ...(isPreOrder ? { isPreOrder: true } : {}),
    ...(releaseDate ? { releaseDate } : {}),
  };
}

async function fetchPnpPreOrdersWithStatus(
  fetchFn: typeof fetch = fetch,
  maxPages = 4,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<{ items: RetailDealItem[]; complete: boolean }> {
  const items: RetailDealItem[] = [];
  let totalPages = maxPages;
  let complete = true;

  for (let page = 1; page <= totalPages && page <= maxPages; page++) {
    const url = `https://pnpgamesonline.com/wp-json/wc/store/v1/products?category=13767&per_page=100&page=${page}`;
    let res: Response;
    try {
      res = await fetchRetailResponse(fetchFn, url);
    } catch (err) {
      if (page === 1) throw err;
      console.warn(`[RetailPreOrderSync] PNP page ${page} warning:`, err);
      complete = false;
      break;
    }

    if (!res.ok) {
      const msg = `PNP Games Pre-Order API request failed with status ${res.status}: ${res.statusText}`;
      if (page === 1) throw new Error(msg);
      console.warn(`[RetailPreOrderSync] ${msg}`);
      complete = false;
      break;
    }

    const headerTotalPages = res.headers?.get?.('x-wp-totalpages');
    if (headerTotalPages) {
      const parsedPages = parseInt(headerTotalPages, 10);
      if (!isNaN(parsedPages) && parsedPages > 0) {
        totalPages = Math.min(maxPages, parsedPages);
      }
    }

    let products: PnpWooProduct[];
    try {
      products = (await res.json()) as PnpWooProduct[];
    } catch (err) {
      if (page === 1) throw err;
      console.warn(`[RetailPreOrderSync] PNP page ${page} JSON warning:`, err);
      complete = false;
      break;
    }
    if (!Array.isArray(products) || products.length === 0) break;

    for (const prod of products) {
      const item = parsePnpProductToRetailItem(
        prod,
        cadToUsdRate,
        false,
        'game',
        { allowOutOfStock: true, isPreOrder: true },
      );
      if (
        !item ||
        isNonGameRetailTitle(
          item.name,
          item.productType,
          item.tags?.join(' '),
          item,
        )
      ) {
        continue;
      }
      items.push(item);
    }

    if (products.length < 100) break;
  }

  return { items, complete };
}

/**
 * Fetches active & announced game pre-orders from PNP Games (category 13767 PREORDER).
 * Extracts estimated release/ship dates from product descriptions when present.
 */
export async function fetchPnpPreOrders(
  fetchFn: typeof fetch = fetch,
  maxPages = 4,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<RetailDealItem[]> {
  const { items } = await fetchPnpPreOrdersWithStatus(
    fetchFn,
    maxPages,
    cadToUsdRate,
  );
  return items;
}

async function fetchPnpDealsWithStatus(
  fetchFn: typeof fetch = fetch,
  maxPages = 8,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<{ items: RetailDealItem[]; complete: boolean }> {
  const deals: RetailDealItem[] = [];
  let totalPages = maxPages;
  let complete = true;

  for (let page = 1; page <= totalPages && page <= maxPages; page++) {
    const url = `https://pnpgamesonline.com/wp-json/wc/store/v1/products?on_sale=true&stock_status=instock&category=38368&per_page=100&page=${page}`;
    let res: Response;
    try {
      res = await fetchRetailResponse(fetchFn, url);
    } catch (err) {
      if (page === 1) throw err;
      console.warn(`[RetailSync] PNP Games page ${page} warning:`, err);
      complete = false;
      break;
    }

    if (!res.ok) {
      const msg = `PNP Games API request failed with status ${res.status}: ${res.statusText}`;
      if (page === 1) throw new Error(msg);
      console.warn(`[RetailSync] ${msg} (salvaging ${deals.length} items)`);
      complete = false;
      break;
    }

    const headerTotalPages = res.headers?.get?.('x-wp-totalpages');
    if (headerTotalPages) {
      const parsedPages = parseInt(headerTotalPages, 10);
      if (!isNaN(parsedPages) && parsedPages > 0) {
        totalPages = Math.min(maxPages, parsedPages);
      }
    }

    let products: PnpWooProduct[];
    try {
      products = (await res.json()) as PnpWooProduct[];
    } catch (err) {
      if (page === 1) throw err;
      console.warn(`[RetailSync] PNP Games page ${page} JSON warning:`, err);
      complete = false;
      break;
    }
    if (!Array.isArray(products) || products.length === 0) break;

    for (const prod of products) {
      const item = parsePnpProductToRetailItem(prod, cadToUsdRate, true);
      if (
        item &&
        !isNonGameRetailTitle(
          item.name,
          item.productType,
          item.tags?.join(' '),
          item,
        )
      ) {
        deals.push(item);
      }
    }

    if (products.length < 100) break;
  }

  return { items: deals, complete };
}

/**
 * Fetches active in-stock new video game deals from PNP Games (pnpgamesonline.com)
 * via their public WooCommerce Store API v1.
 * Category 38368 = "ALL NEW SOFTWARE".
 * Converts CAD prices to USD using cadToUsdRate.
 */
export async function fetchPnpDeals(
  fetchFn: typeof fetch = fetch,
  maxPages = 8,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<RetailDealItem[]> {
  const { items } = await fetchPnpDealsWithStatus(
    fetchFn,
    maxPages,
    cadToUsdRate,
  );
  return items;
}

async function fetchPnpAmiiboStockWithStatus(
  fetchFn: typeof fetch = fetch,
  maxPages = 2,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<{ items: RetailDealItem[]; complete: boolean }> {
  const items: RetailDealItem[] = [];
  let totalPages = maxPages;
  let complete = true;

  for (let page = 1; page <= totalPages && page <= maxPages; page++) {
    const url = `https://pnpgamesonline.com/wp-json/wc/store/v1/products?stock_status=instock&category=6779&per_page=100&page=${page}`;
    let res: Response;
    try {
      res = await fetchRetailResponse(fetchFn, url);
    } catch (err) {
      if (page === 1) throw err;
      console.warn(`[RetailSync] PNP Games Amiibo page ${page} warning:`, err);
      complete = false;
      break;
    }

    if (!res.ok) {
      const msg = `PNP Games Amiibo API request failed with status ${res.status}: ${res.statusText}`;
      if (page === 1) throw new Error(msg);
      console.warn(`[RetailSync] ${msg}`);
      complete = false;
      break;
    }

    const headerTotalPages = res.headers?.get?.('x-wp-totalpages');
    if (headerTotalPages) {
      const parsedPages = parseInt(headerTotalPages, 10);
      if (!isNaN(parsedPages) && parsedPages > 0) {
        totalPages = Math.min(maxPages, parsedPages);
      }
    }

    let products: PnpWooProduct[];
    try {
      products = (await res.json()) as PnpWooProduct[];
    } catch (err) {
      if (page === 1) throw err;
      console.warn(
        `[RetailSync] PNP Games Amiibo page ${page} JSON warning:`,
        err,
      );
      complete = false;
      break;
    }
    if (!Array.isArray(products) || products.length === 0) break;

    for (const prod of products) {
      if (
        // Safe regex boundary: closed set of supported toys-to-life ecosystem names (`amiibo`, `Skylanders`, `Starlink`).
        !/\b(amiibo|skylanders?|starlink)\b/i.test(
          `${prod.name || ''} ${prod.slug || ''}`,
        )
      ) {
        continue;
      }
      const item = parsePnpProductToRetailItem(
        prod,
        cadToUsdRate,
        undefined,
        'toy',
      );
      if (item) {
        items.push(item);
      }
    }

    if (products.length < 100) break;
  }

  return { items, complete };
}

/**
 * Fetches active in-stock NEW amiibo from PNP Games (pnpgamesonline.com)
 * via their public WooCommerce Store API v1.
 * Category 6779 = "NEW - AMIIBO".
 * Captures both on-sale and regular-price in-stock items.
 */
export async function fetchPnpAmiiboStock(
  fetchFn: typeof fetch = fetch,
  maxPages = 2,
  cadToUsdRate = DEFAULT_CAD_TO_USD_RATE,
): Promise<RetailDealItem[]> {
  const { items } = await fetchPnpAmiiboStockWithStatus(
    fetchFn,
    maxPages,
    cadToUsdRate,
  );
  return items;
}

/**
 * Aggregates active deals & toy stock across VGP and PNP Games.
 * Designed to execute within Cloudflare Worker's 50-subrequest free limit.
 */
export async function fetchAllRetailDeals(
  options: {
    fetchFn?: typeof fetch;
    maxVgpPages?: number;
    maxPnpPages?: number;
    includeToys?: boolean;
  } = {},
): Promise<{
  deals: RetailDealItem[];
  sources: { vgp: number; pnp: number };
  sourceStatus: {
    vgpOk: boolean;
    pnpOk: boolean;
    vgpToysOk: boolean;
    pnpToysOk: boolean;
  };
  cadToUsdRate: number;
}> {
  const fetchFn = options.fetchFn || fetch;
  const includeToys = options.includeToys ?? true;
  const cadToUsdRate = await fetchCadToUsdRate(fetchFn);

  const [vgpRes, vgpAmiiboRes, pnpRes, pnpAmiiboRes] = await Promise.all([
    fetchVgpDealsWithStatus(
      fetchFn,
      options.maxVgpPages ?? 6,
      cadToUsdRate,
    ).catch((err) => {
      console.warn('[RetailSync] VGP fetch warning:', err);
      return { items: [] as RetailDealItem[], complete: false };
    }),
    includeToys
      ? fetchVgpAmiiboStockWithStatus(fetchFn, cadToUsdRate).catch((err) => {
          console.warn('[RetailSync] VGP Amiibo fetch warning:', err);
          return { items: [] as RetailDealItem[], complete: false };
        })
      : Promise.resolve({ items: [] as RetailDealItem[], complete: true }),
    fetchPnpDealsWithStatus(
      fetchFn,
      options.maxPnpPages ?? 8,
      cadToUsdRate,
    ).catch((err) => {
      console.warn('[RetailSync] PNP Games fetch warning:', err);
      return { items: [] as RetailDealItem[], complete: false };
    }),
    includeToys
      ? fetchPnpAmiiboStockWithStatus(fetchFn, 2, cadToUsdRate).catch((err) => {
          console.warn('[RetailSync] PNP Games Amiibo fetch warning:', err);
          return { items: [] as RetailDealItem[], complete: false };
        })
      : Promise.resolve({ items: [] as RetailDealItem[], complete: true }),
  ]);

  // Merge and deduplicate VGP and PNP items by URL so on-sale items from sales feeds
  // are not duplicated by the dedicated amiibo feeds
  const mergeByUrl = (
    primary: RetailDealItem[],
    secondary: RetailDealItem[],
  ): RetailDealItem[] => {
    const byKey = new Map<string, RetailDealItem>();
    for (const item of primary) {
      byKey.set(item.url || `${item.store}:${item.sku}`, item);
    }
    for (const item of secondary) {
      const key = item.url || `${item.store}:${item.sku}`;
      if (!byKey.has(key)) {
        byKey.set(key, item);
      }
    }
    return Array.from(byKey.values());
  };

  const mergedVgp = mergeByUrl(vgpRes.items, vgpAmiiboRes.items);
  const mergedPnp = mergeByUrl(pnpRes.items, pnpAmiiboRes.items);

  return {
    deals: [...mergedVgp, ...mergedPnp],
    sources: {
      vgp: mergedVgp.length,
      pnp: mergedPnp.length,
    },
    sourceStatus: {
      vgpOk: vgpRes.complete,
      pnpOk: pnpRes.complete,
      vgpToysOk: vgpRes.complete && vgpAmiiboRes.complete,
      pnpToysOk: pnpRes.complete && pnpAmiiboRes.complete,
    },
    cadToUsdRate,
  };
}

/**
 * Aggregates new game pre-orders across VGP and PNP Games within Worker subrequest budgets.
 */
export async function fetchAllRetailPreOrders(
  options: {
    fetchFn?: typeof fetch;
    maxVgpPages?: number;
    maxPnpPages?: number;
  } = {},
): Promise<{
  preOrders: RetailDealItem[];
  sources: { vgp: number; pnp: number };
  sourceStatus: { vgpOk: boolean; pnpOk: boolean };
  cadToUsdRate: number;
}> {
  const fetchFn = options.fetchFn || fetch;
  const cadToUsdRate = await fetchCadToUsdRate(fetchFn);

  const [vgpRes, pnpRes] = await Promise.all([
    fetchVgpNewPreOrdersWithStatus(
      fetchFn,
      options.maxVgpPages ?? 2,
      cadToUsdRate,
    ).catch((err) => {
      console.warn('[RetailPreOrderSync] VGP fetch warning:', err);
      return { items: [] as RetailDealItem[], complete: false };
    }),
    fetchPnpPreOrdersWithStatus(
      fetchFn,
      options.maxPnpPages ?? 4,
      cadToUsdRate,
    ).catch((err) => {
      console.warn('[RetailPreOrderSync] PNP Games fetch warning:', err);
      return { items: [] as RetailDealItem[], complete: false };
    }),
  ]);

  return {
    preOrders: [...vgpRes.items, ...pnpRes.items],
    sources: {
      vgp: vgpRes.items.length,
      pnp: pnpRes.items.length,
    },
    sourceStatus: {
      vgpOk: vgpRes.complete,
      pnpOk: pnpRes.complete,
    },
    cadToUsdRate,
  };
}

export interface RetailBackCatalogSliceTarget {
  store: 'VGP' | 'PNP Games';
  kind: 'shopify_collection' | 'woo_search';
  urlBase: string;
  platformId: number;
  label: string;
  maxPages: number;
}

export const RETAIL_BACKCATALOG_SLICES: RetailBackCatalogSliceTarget[] = [
  {
    store: 'VGP',
    kind: 'shopify_collection',
    urlBase: 'https://videogamesplus.ca/collections/all-xbox-one/products.json',
    platformId: 49,
    label: 'vgp-xbox-one',
    maxPages: 12,
  },
  {
    store: 'VGP',
    kind: 'shopify_collection',
    urlBase:
      'https://videogamesplus.ca/collections/all-xbox-series-x/products.json',
    platformId: 50,
    label: 'vgp-xbox-series-x',
    maxPages: 12,
  },
  {
    store: 'VGP',
    kind: 'shopify_collection',
    urlBase: 'https://videogamesplus.ca/collections/all-ps-vita/products.json',
    platformId: 33,
    label: 'vgp-ps-vita',
    maxPages: 10,
  },
  {
    store: 'VGP',
    kind: 'shopify_collection',
    urlBase: 'https://videogamesplus.ca/collections/all-ps4/products.json',
    platformId: 34,
    label: 'vgp-ps4',
    maxPages: 15,
  },
  {
    store: 'PNP Games',
    kind: 'woo_search',
    urlBase:
      'https://pnpgamesonline.com/wp-json/wc/store/v1/products?per_page=100&search=Xbox+One',
    platformId: 49,
    label: 'pnp-xbox-one',
    maxPages: 8,
  },
  {
    store: 'PNP Games',
    kind: 'woo_search',
    urlBase:
      'https://pnpgamesonline.com/wp-json/wc/store/v1/products?per_page=100&search=Xbox+Series+X',
    platformId: 50,
    label: 'pnp-xbox-series-x',
    maxPages: 8,
  },
  {
    store: 'PNP Games',
    kind: 'woo_search',
    urlBase:
      'https://pnpgamesonline.com/wp-json/wc/store/v1/products?per_page=100&search=PS+Vita',
    platformId: 33,
    label: 'pnp-ps-vita',
    maxPages: 6,
  },
  {
    store: 'PNP Games',
    kind: 'woo_search',
    urlBase:
      'https://pnpgamesonline.com/wp-json/wc/store/v1/products?per_page=100&search=PS4',
    platformId: 34,
    label: 'pnp-ps4',
    maxPages: 10,
  },
];

export interface RetailBackCatalogCursor {
  sliceIndex: number;
  page: number;
}

export function parseRetailBackCatalogSliceCursor(
  raw: string | null | undefined,
): RetailBackCatalogCursor {
  if (!raw) return { sliceIndex: 0, page: 1 };
  try {
    const parsed = JSON.parse(raw) as Partial<RetailBackCatalogCursor>;
    const idx = Number(parsed?.sliceIndex);
    const page = Number(parsed?.page);
    if (
      Number.isInteger(idx) &&
      idx >= 0 &&
      idx < RETAIL_BACKCATALOG_SLICES.length &&
      Number.isInteger(page) &&
      page >= 1
    ) {
      return { sliceIndex: idx, page };
    }
  } catch {
    // Ignore malformed cursor state
  }
  return { sliceIndex: 0, page: 1 };
}

/**
 * Fetches a single bounded rolling back-catalog page from VGP or PNP Games (1–2 HTTP
 * subrequests) so Worker crons continuously sync Xbox One, Xbox Series X, PS Vita, and PS4
 * catalog additions within strict CPU/subrequest budgets.
 */
export async function fetchRetailBackCatalogSlice(
  options: {
    fetchFn?: typeof fetch;
    cursor?: RetailBackCatalogCursor | null;
  } = {},
): Promise<{
  target: RetailBackCatalogSliceTarget;
  items: RetailDealItem[];
  nextCursor: RetailBackCatalogCursor;
  complete: boolean;
  error?: string;
}> {
  const fetchFn = options.fetchFn || fetch;
  const cursor = options.cursor ?? { sliceIndex: 0, page: 1 };
  const target =
    RETAIL_BACKCATALOG_SLICES[cursor.sliceIndex] ??
    RETAIL_BACKCATALOG_SLICES[0];
  const page = Math.max(1, cursor.page);
  const advanceToNextTarget = (): RetailBackCatalogCursor => ({
    sliceIndex: (cursor.sliceIndex + 1) % RETAIL_BACKCATALOG_SLICES.length,
    page: 1,
  });

  const url =
    target.kind === 'shopify_collection'
      ? `${target.urlBase}?limit=250&page=${page}`
      : `${target.urlBase}&page=${page}`;

  try {
    const res = await fetchRetailResponse(fetchFn, url);
    if (!res.ok) {
      return {
        target,
        items: [],
        nextCursor: cursor,
        complete: false,
        error: `HTTP ${res.status}`,
      };
    }

    const items: RetailDealItem[] = [];
    if (target.kind === 'shopify_collection') {
      const data = (await res.json()) as { products?: VgpShopifyProduct[] };
      const products = Array.isArray(data?.products) ? data.products : [];
      for (const prod of products) {
        if (!prod.title) continue;
        const tagStr = Array.isArray(prod.tags) ? prod.tags.join(' ') : '';
        const item = parseVgpProductToRetailItem(
          prod,
          DEFAULT_CAD_TO_USD_RATE,
          false,
          'game',
          { allowUnavailable: true },
        );
        if (
          !item ||
          isNonGameRetailTitle(item.name, item.productType, tagStr, item)
        ) {
          continue;
        }
        const resolvedPlat =
          resolveRetailPlatformId(item.platform, item.name) ??
          target.platformId;
        if (resolvedPlat === target.platformId || target.platformId === 49) {
          items.push({
            ...item,
            platform: item.platform || target.label,
          });
        }
      }
      const hasMore = products.length >= 250 && page < target.maxPages;
      return {
        target,
        items,
        nextCursor: hasMore
          ? { sliceIndex: cursor.sliceIndex, page: page + 1 }
          : advanceToNextTarget(),
        complete: true,
      };
    }

    const products = (await res.json()) as PnpWooProduct[];
    const list = Array.isArray(products) ? products : [];
    for (const prod of list) {
      if (!prod.name) continue;
      const item = parsePnpProductToRetailItem(
        prod,
        DEFAULT_CAD_TO_USD_RATE,
        false,
        'game',
        { allowOutOfStock: true },
      );
      if (
        !item ||
        isNonGameRetailTitle(
          item.name,
          item.productType,
          item.tags?.join(' '),
          item,
        )
      ) {
        continue;
      }
      const resolvedPlat = resolveRetailPlatformId(item.platform, item.name);
      if (resolvedPlat === target.platformId) {
        items.push(item);
      }
    }
    const headerTotalPages = parseInt(
      res.headers?.get?.('x-wp-totalpages') || '0',
      10,
    );
    const hasMore =
      list.length >= 100 &&
      page < target.maxPages &&
      (!Number.isFinite(headerTotalPages) ||
        headerTotalPages <= 0 ||
        page < headerTotalPages);
    return {
      target,
      items,
      nextCursor: hasMore
        ? { sliceIndex: cursor.sliceIndex, page: page + 1 }
        : advanceToNextTarget(),
      complete: true,
    };
  } catch (err) {
    return {
      target,
      items: [],
      nextCursor: cursor,
      complete: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface CandidateGame {
  stable_id: number;
  title: string;
  platform_id: number;
  barcode?: string | null;
}

export interface CandidateToy {
  id: string;
  name: string;
  line?: string | null;
  series?: string | null;
  type?: string | null;
  region?: string | null;
}

/**
 * Returns true if the product title or categoryHint indicates a standalone toy/amiibo figure
 * rather than a video game.
 */
export function isStandaloneToyListing(product: RetailDealItem): boolean {
  return isStandaloneToyListingFromInput({
    store: product.store,
    title: product.name,
    platform: product.platform,
    productType: product.productType,
    tags: product.tags,
    categories: product.categories,
    attributes: product.attributes,
    categoryHint: product.categoryHint,
  });
}

/**
 * Matches a retail product (VGP or PNP Games) to a candidate game from the database.
 * First tries exact barcode/UPC match, then falls back to normalized title + platform match.
 */
export function matchRetailGameProduct(
  product: RetailDealItem,
  candidates: CandidateGame[],
): number | null {
  // Single pass classifies standalone toys, non-game merch, and multi-box bundles via structured metadata first.
  const classified = classifyStorefrontProduct({
    store: product.store,
    title: product.name,
    platform: product.platform,
    productType: product.productType,
    tags: product.tags,
    categories: product.categories,
    attributes: product.attributes,
    condition: product.condition,
    manufacturer: product.manufacturer,
    categoryHint: product.categoryHint,
    regionHint: product.region,
  });
  if (!classified.isPhysicalGame) {
    return null;
  }

  // 1. UPC / Barcode match
  if (product.upc) {
    const cleanUpc = product.upc.trim();
    if (cleanUpc.length >= 8) {
      const barcodeMatch = candidates.find(
        (c) => c.barcode && c.barcode.trim() === cleanUpc,
      );
      if (barcodeMatch) {
        return barcodeMatch.stable_id;
      }
    }
  }

  // 2. Title + Platform match across structural title candidates
  const platformId = resolveRetailPlatformId(product.platform, product.name);

  const productKeys = new Set<string>();
  for (const candidateTitle of [
    cleanRetailTitle(product.name),
    ...buildStructuralTitleCandidates(product.name),
  ]) {
    const norm = normalizeTitle(candidateTitle);
    if (norm) productKeys.add(norm);
  }

  if (productKeys.size === 0) return null;

  for (const candidate of candidates) {
    // If platform is resolved, require platform match
    if (platformId !== undefined && candidate.platform_id !== platformId) {
      continue;
    }

    const normCandidateTitle = normalizeTitle(candidate.title);
    if (productKeys.has(normCandidateTitle)) {
      return candidate.stable_id;
    }
  }

  return null;
}

/**
 * Extracts normalized character/figure name, optional series hint, and whether the listing
 * is an amiibo card pack from a raw retailer toy title.
 */
export function parseRetailToyTitle(
  rawTitle: string,
  knownSeries?: Iterable<string | null | undefined>,
): {
  cleanName: string;
  seriesHint: string | null;
  isCard: boolean;
} {
  const decoded = decodeHtmlEntities(rawTitle || '').trim();
  // Safe regex boundary: matches closed Amiibo card pack / series card terminology.
  const isCard =
    /\b(amiibo\s+cards?|cards?\s+pack|booster\s+pack|series\s+\d+\s+cards?)\b/i.test(
      decoded,
    );

  let working = decoded;
  let seriesHint: string | null = null;

  // 1. Extract bracketed or parenthesized "[... Series]" / "(... Series)"
  // Safe regex boundary: parses structural `(... Series)` or `[... Series]` bracket delimiter.
  const bracketSeriesMatch = working.match(
    /[([]\s*([^\]()]+?)\s+Series\s*[\])]/i,
  );
  if (bracketSeriesMatch) {
    seriesHint = bracketSeriesMatch[1].trim();
    working = working.replace(bracketSeriesMatch[0], ' ');
  }

  // 2. Strip common retailer region/import/condition parentheticals and tags
  // Safe regex boundary: strips closed storefront condition/import/platform parenthetical tags from toy titles.
  working = working
    .replace(
      /\s*[([]\s*(?:JPIM|JPN\s*Import[^\]()]*|Japan\s*Import[^\]()]*|Import|Reprint|Restock|PRE-ORDER|Pre-Order|Free\s*Shipping|USA|CAN|EUR|UK|AUS|Multi-Language[^\]()]*|Nintendo\s*Switch(?:\s*2)?|Switch(?:\s*2)?|NSW2?|3DS|Wii\s*U)[\])]\s*/gi,
      ' ',
    )
    // Safe regex boundary: strips leading/inline "Nintendo Amiibo" brand framing.
    .replace(/\bNintendo\s+Amiibo\b\s*[-–—:]?\s*/gi, ' ')
    // Safe regex boundary: strips trailing retail platform labels from toy listings.
    .replace(
      /\s*[-–—]\s*(?:Nintendo\s*Switch\s*2?|Switch\s*2?|NSW2?|Wii\s*U|Nintendo\s*3DS|3DS)(?:\s*[/|]\s*(?:Nintendo\s*Switch\s*2?|Switch\s*2?|NSW2?))*\s*$/i,
      '',
    );

  // 3. Handle PNP / VGP hyphenated segments:
  //    e.g., "Metroid - Metroid Series - amiibo"
  //    or "Minerus Construct - The Legend of Zelda"
  //    or "Samus - Metroid Dread - amiibo"
  // Safe regex boundary: splits spaced ASCII/en/em hyphen segment delimiters.
  const segments = working
    .split(/\s+[-–—]\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const filteredSegments: string[] = [];
  for (const seg of segments) {
    // Safe regex boundary: skips standalone "Nintendo Amiibo (Figure)" delimiter segment.
    if (/^(?:nintendo\s+)?amiibo(?:\s+figure)?$/i.test(seg)) {
      continue;
    }
    // Safe regex boundary: extracts `<Name> Series` segment suffix.
    const segSeriesMatch = seg.match(/^(.+?)\s+Series$/i);
    if (segSeriesMatch) {
      if (!seriesHint) {
        seriesHint = segSeriesMatch[1].trim();
      }
      continue;
    }
    filteredSegments.push(seg);
  }

  if (filteredSegments.length >= 2 && !seriesHint && knownSeries) {
    // Dynamically match trailing hyphenated segment against known candidate toy series instead of a hardcoded franchise regex.
    const lastSeg = filteredSegments[filteredSegments.length - 1];
    for (const candidateSeries of knownSeries) {
      if (seriesMatchesHint(candidateSeries, lastSeg)) {
        seriesHint = lastSeg;
        filteredSegments.pop();
        break;
      }
    }
  }

  let cleanName = filteredSegments.join(' - ');
  // Safe regex boundary: strips residual toy branding/pack/figure tokens and trims outer delimiters.
  cleanName = cleanName
    .replace(/\b(?:nintendo\s+)?amiibo(?:\s+figure)?\b/gi, ' ')
    .replace(/\b\d+-pack\b/gi, ' ')
    .replace(/\bfigure\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-–—:\s]+|[-–—:\s]+$/g, '')
    .trim();

  return {
    cleanName,
    seriesHint,
    isCard,
  };
}

function seriesMatchesHint(
  candidateSeries: string | null | undefined,
  seriesHint: string | null,
): boolean {
  if (!candidateSeries || !seriesHint) return false;
  // Safe regex boundary: strips leading article ("The ") and abbreviates "Bros." for amiibo series hint equality.
  const normalizeSeries = (s: string) =>
    normalizeTitle(s.replace(/^the\s+/i, '').replace(/\bbros\.?\b/i, 'bros'));
  const normCand = normalizeSeries(candidateSeries);
  const normHint = normalizeSeries(seriesHint);
  if (!normCand || !normHint) return false;
  return (
    normCand === normHint ||
    normCand.includes(normHint) ||
    normHint.includes(normCand)
  );
}

// Safe regex boundary: rejects non-toy protective/storage accessories (`Carrying Case`, `Protector`, `Binder`, etc.).
const TOY_ACCESSORY_EXCLUSION_REGEX =
  /\b(carrying\s+case|storage\s+case|display\s+case|clear\s+box|protector|pouch|travel\s+bag|nfc\s+reader|binder|album|diorama\s+kit)\b/i;

/**
 * Matches a retail product listing to a candidate toy from the database.
 * Returns the matched toy's `id` (slug) or null if no confident match is found.
 */
export function matchRetailToyProduct(
  product: RetailDealItem,
  candidates: CandidateToy[],
): string | null {
  const rawName = decodeHtmlEntities(product.name || '');
  if (!rawName) return null;

  // Reject cases, protectors, pouches, and used/pre-owned items
  if (TOY_ACCESSORY_EXCLUSION_REGEX.test(rawName)) {
    return null;
  }
  // Safe regex boundary: closed set of secondhand condition tags on storefront listings.
  if (
    product.condition === 'used' ||
    /\b(used|pre-owned|preowned|loose)\b/i.test(rawName)
  ) {
    return null;
  }

  // Require toy indicator in title, platform, or categoryHint
  const hasToyHint =
    ('categoryHint' in product && product.categoryHint === 'toy') ||
    // Safe regex boundary: closed set of supported toys-to-life ecosystem names (`amiibo`, `Skylanders`, `Starlink`).
    /\b(amiibo|skylanders?|starlink)\b/i.test(rawName) ||
    // Safe regex boundary: explicit `amiibo` platform field check from retail feed metadata.
    Boolean(product.platform && /\bamiibo\b/i.test(product.platform));
  if (!hasToyHint) {
    return null;
  }

  // Reject game starter packs / bundles that belong in the games table
  if (GAME_WITH_TOY_BUNDLE_REGEX.test(rawName)) {
    return null;
  }

  const { cleanName, seriesHint, isCard } = parseRetailToyTitle(
    rawName,
    candidates.map((c) => c.series),
  );
  const normProduct = normalizeTitle(cleanName);
  if (!normProduct) return null;

  // Also build a combined norm with seriesHint in case the candidate toy's name includes the qualifier
  // (e.g. "Link - Tears of the Kingdom" or "Isabelle - Winter Outfit")
  const normProductWithSeries = seriesHint
    ? normalizeTitle(`${cleanName} ${seriesHint}`)
    : null;

  const exactMatches: CandidateToy[] = [];
  const qualifiedMatches: CandidateToy[] = [];

  for (const candidate of candidates) {
    const candIsCard =
      candidate.type?.toLowerCase() === 'card' ||
      // Safe regex boundary: distinguishes amiibo NFC card SKUs from figure SKUs during candidate pairing.
      /\bcard\b/i.test(candidate.name);
    if (isCard !== candIsCard) {
      continue;
    }

    const normCandidate = normalizeTitle(candidate.name);
    if (!normCandidate) continue;

    if (normCandidate === normProduct) {
      exactMatches.push(candidate);
    } else if (
      normProductWithSeries &&
      normCandidate === normProductWithSeries
    ) {
      qualifiedMatches.push(candidate);
    } else {
      // Handle parenthetical costume/variant in product name vs hyphenated candidate name
      // e.g. "Link (Twilight Princess)" -> cleanName "Link (Twilight Princess)" -> norm "linktwilightprincess"
      // which already equals normalizeTitle("Link - Twilight Princess")!
      // Also check when candidate has series suffix in parentheses or after hyphen
      const normCandPlusSeries = candidate.series
        ? normalizeTitle(`${candidate.name} ${candidate.series}`)
        : '';
      if (
        normProductWithSeries &&
        normCandPlusSeries &&
        normProductWithSeries === normCandPlusSeries
      ) {
        qualifiedMatches.push(candidate);
      }
    }
  }

  if (qualifiedMatches.length === 1) {
    return qualifiedMatches[0].id;
  }
  if (qualifiedMatches.length > 1 && seriesHint) {
    const bySeries = qualifiedMatches.find((c) =>
      seriesMatchesHint(c.series, seriesHint),
    );
    if (bySeries) return bySeries.id;
  }

  if (exactMatches.length === 1) {
    // If there is only 1 candidate with this name in the catalog, return it
    // (unless seriesHint explicitly conflicts with a different franchise, e.g. a brand-new wave not in DB)
    return exactMatches[0].id;
  }

  if (exactMatches.length > 1) {
    if (seriesHint) {
      const bySeries = exactMatches.find((c) =>
        seriesMatchesHint(c.series, seriesHint),
      );
      if (bySeries) return bySeries.id;
    }
    return exactMatches[0].id;
  }

  return null;
}
