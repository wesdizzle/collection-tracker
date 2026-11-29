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

import {
  buildStructuralTitleCandidates,
  normalizeTypography,
  stripBoutiqueCatalogPrefix,
  stripLgnPlatformPipeTrailer,
  stripMerchAddonSuffix,
  stripStructuralStoreFraming,
} from './title_matching.js';

export type RetailStoreName =
  | 'VGP'
  | 'PNP Games'
  | 'Game Over Videogames'
  | 'J&L Game';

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
  'PlayStation 4': 34,
  PS4: 34,
  'SONY PLAYSTATION 4': 34,
  'PlayStation 5': 35,
  PS5: 35,
  'SONY PLAYSTATION 5': 35,
  'PlayStation 3': 32,
  PS3: 32,
  'PlayStation 2': 30,
  PS2: 30,
  PlayStation: 29,
  PS1: 29,
  PSX: 29,
  'PlayStation Vita': 33,
  'PS Vita': 33,
  PSV: 33,
  VITA: 33,
  'PlayStation Portable': 31,
  PSP: 31,
  'PlayStation VR': 34,
  PSVR: 34,
  'PlayStation VR2': 35,
  PSVR2: 35,
  'Nintendo Switch': 26,
  Switch: 26,
  NSW: 26,
  'Nintendo Switch 2': 27,
  'Switch 2': 27,
  NSW2: 27,
  'New Nintendo 3DS': 25,
  'New 3DS': 25,
  N3DS: 25,
  'Nintendo 3DS': 23,
  '3DS': 23,
  'Game Boy Color': 18,
  GBC: 18,
  'Game Boy': 14,
  GB: 14,
  'Nintendo DS': 21,
  DS: 21,
  NDS: 21,
  'Wii U': 24,
  'Nintendo Wii U': 24,
  Wii: 22,
  'Nintendo Wii': 22,
  'Nintendo GameCube': 20,
  GameCube: 20,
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
  'Xbox 360': 48,
  X360: 48,
  Xbox: 47,
  Dreamcast: 43,
  'Sega Dreamcast': 43,
};

const CASE_INSENSITIVE_PLATFORM_MAP = new Map<string, number>(
  Object.entries(RETAIL_TO_TRACKER_PLATFORM).map(([k, v]) => [
    k.toLowerCase().trim(),
    v,
  ]),
);

/**
 * Decodes HTML entities commonly returned by WooCommerce / Shopify titles.
 */
export function decodeHtmlEntities(text: string): string {
  if (!text) return '';
  return text
    .replace(/&#8211;|&#x2013;|&ndash;/gi, '-')
    .replace(/&#8212;|&#x2014;|&mdash;/gi, '-')
    .replace(/&#8217;|&#x2019;|&rsquo;/gi, "'")
    .replace(/&#8216;|&#x2018;|&lsquo;/gi, "'")
    .replace(/&#038;|&#38;|&amp;/gi, '&')
    .replace(/&quot;|&#34;|&#8220;|&#8221;/gi, '"')
    .replace(/&#039;|&#39;/gi, "'")
    .replace(/&#215;|&#x0*d7;|&times;/gi, '×')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

// Safe regex boundary: detects explicit hardware-compatibility callouts printed on unstructured
// retail product titles/platform strings before catalog entity matching.
const NEW_3DS_EXCLUSIVE_RE =
  /\b(?:ONLY\s+WORKS\s+ON\s+NEW\s+(?:NINTENDO\s+)?3DS(?:\s*(?:&|AND)\s*2DS(?:\s+SYSTEMS)?)?|New\s+(?:Nintendo\s+)?3DS(?:\s+XL|\s+LL)?|N3DS)\b/i;

const GBC_EXCLUSIVE_RE =
  /\b(?:Only\s+for\s+Game\s+Boy\s+Color|Game\s+Boy\s+Color)\b|(?:\(|\[|[-–—]\s*|\s)GBC(?:\)|\]|\s|$)/i;

/**
 * Resolves a Collection Tracker platform ID from an explicit platform string or trailing title suffix.
 */
export function resolveRetailPlatformId(
  platformStr?: string | null,
  rawTitle?: string | null,
): number | undefined {
  const decodedRaw = rawTitle ? decodeHtmlEntities(rawTitle).trim() : '';

  if (decodedRaw) {
    // Game Over / retailer leading prefixes (dual Xbox One + Series X always maps to Xbox One 49)
    if (
      /^(?:XSX\s+XB1|XB1\s+XSX|XB1|Xbox\s+One)\b/i.test(decodedRaw) ||
      (/\b(Xbox\s*One|XB1)\b/i.test(decodedRaw) &&
        /\b(Xbox\s*Series\s*[XS]|XSX)\b/i.test(decodedRaw))
    ) {
      return 49;
    }
    if (/^(?:XSX|Xbox\s+Series\s+[XS](?:[|/]S)?)\b/i.test(decodedRaw)) {
      return 50;
    }
    if (/^(?:PSV|PS\s*VITA)\b/i.test(decodedRaw)) {
      return 33;
    }
    if (/^PS4\b/i.test(decodedRaw)) {
      return 34;
    }
    if (/^PS5\b/i.test(decodedRaw)) {
      return 35;
    }
  }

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
        if (/\b(?:xbox\s*one|xb1)\b/i.test(decodedRaw)) {
          return 49;
        }
        if (/\b(?:xbox\s*series\s*[xs](?:[|/][xs])?|xsx)\b/i.test(decodedRaw)) {
          return 50;
        }
      }
      return direct;
    }
    // Dual Xbox One / Series X strings always classify as forward-compatible Xbox One (49)
    if (/\b(xbox\s*one|xb1)\b/i.test(platformStr)) {
      return 49;
    }
    if (/\b(xbox\s*series\s*[xs](\|[xs])?|xsx)\b/i.test(platformStr)) {
      return 50;
    }
  }

  if (decodedRaw) {
    if (NEW_3DS_EXCLUSIVE_RE.test(decodedRaw)) {
      return 25;
    }
    if (GBC_EXCLUSIVE_RE.test(decodedRaw)) {
      return 18;
    }

    const decoded = decodedRaw.replace(/[\])\s]+$/, '');
    // Check trailing platform suffixes in title
    if (/\b(Nintendo\s*Switch\s*2|Switch\s*2|NSW2)\b\s*$/i.test(decoded)) {
      return 27;
    }
    if (/\b(Nintendo\s*Switch|Switch|NSW)\b\s*$/i.test(decoded)) {
      return 26;
    }
    if (/\b(PlayStation\s*VR2|PS\s*VR2|PSVR2)\b\s*$/i.test(decoded)) {
      return 35;
    }
    if (/\b(PlayStation\s*VR|PS\s*VR|PSVR)\b\s*$/i.test(decoded)) {
      return 34;
    }
    if (/\b(PlayStation\s*5|PS5)\b\s*$/i.test(decoded)) {
      return 35;
    }
    if (/\b(PlayStation\s*4|PS4)\b\s*$/i.test(decoded)) {
      return 34;
    }
    if (/\b(PlayStation\s*3|PS3)\b\s*$/i.test(decoded)) {
      return 32;
    }
    if (/\b(PlayStation\s*2|PS2)\b\s*$/i.test(decoded)) {
      return 30;
    }
    if (/\b(PlayStation\s*Vita|PS\s*Vita|Vita)\b\s*$/i.test(decoded)) {
      return 33;
    }
    if (/\b(PlayStation\s*Portable|PSP)\b\s*$/i.test(decoded)) {
      return 31;
    }
    // Check Xbox One (including dual Xbox One / Xbox Series X) before standalone Xbox Series X
    if (
      /\b(Xbox\s*One|XB1)\b(?:\s*[/|,&]\s*\b(?:Xbox\s*Series\s*[XS](?:[|/]S)?|XSX)\b)?\s*$/i.test(
        decoded,
      ) ||
      /\b(?:Xbox\s*Series\s*[XS](?:[|/]S)?|XSX)\s*[/|,&]\s*\b(Xbox\s*One|XB1)\b\s*$/i.test(
        decoded,
      )
    ) {
      return 49;
    }
    if (/\b(Xbox\s*Series\s*[XS](\|[XS])?|XSX)\b\s*$/i.test(decoded)) {
      return 50;
    }
    if (/\b(Xbox\s*360|X360)\b\s*$/i.test(decoded)) {
      return 48;
    }
    if (/\b(Nintendo\s*3DS|3DS)\b\s*$/i.test(decoded)) {
      return 23;
    }
    if (/\b(Nintendo\s*DS|NDS|DS)\b\s*$/i.test(decoded)) {
      return 21;
    }
    if (/\b(Wii\s*U)\b\s*$/i.test(decoded)) {
      return 24;
    }
    if (/\b(Nintendo\s*Wii|Wii)\b\s*$/i.test(decoded)) {
      return 22;
    }
    if (/\b(Game\s*Boy|GB)\b\s*$/i.test(decoded)) {
      return 14;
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
  if (!rawTitle) return '';
  const decoded = normalizeTypography(decodeHtmlEntities(rawTitle)).trim();
  const framed = stripStructuralStoreFraming(
    stripBoutiqueCatalogPrefix(stripLgnPlatformPipeTrailer(decoded), {
      stripPreOrderPrefix: true,
    }),
    { stripAllBrackets: false },
  );
  return stripMerchAddonSuffix(framed);
}

/**
 * Normalizes title for loose comparison.
 */
export function normalizeTitle(title: string): string {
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

// Safe regex boundary: pre-entity retailer product filter classifying unstructured Shopify/retail
// product titles, `product_type`, and `tags` to reject hardware, accessories, merch, and multi-box
// storefront mega-bundles before any catalog or IGDB entity lookup occurs.
const RETAIL_HARDWARE_AND_ACCESSORY_RE =
  /(?:(?:^|\s)[-–—]\s*hw(?:\s*[-–—]|\s|$)|\bsystem\s*(?:[-–—]\s*)?hw\b|(?:\(|[-–—]\s*|\b(?:contains|with)\s+)\bno\s+game\b|\b(?:8bitdo|retron|dobe|retrotap|armor3|gamepad|(?<!air\s+traffic\s+|traffic\s+)controller|joy-con|joycon|headset|charging\s+(?:station|dock|grip)|charge\s+dock|carrying\s+case|travel\s+(?:case|kit|bag)|storage\s+bag|folding\s+stand|protective\s+case|replacement\s+case|screen\s+protector|thumb\s+grip|memory\s+card|microsd|express\s+card|storage\s+expansion\s+card|(?:hdmi|scart|hdtv|av|component|composite|power|extension|usb(?:-c)?)\s+cable|(?:cartridge|controller|hdmi|ac|av|power|lan|ethernet|bluetooth|wireless)\s+adapter|ac\s+adapter|power\s+supply|strategy\s+guide|official\s+guide|artbook|art\s+book|art\s+print|comic\s+book|(?<!comic\s+)coloring\s+book|sticker\s+(?:book|set)|seal\s+set|music\s+collection\s+box\s+set|vinyl|2xlp|3xlp|180g(?:\s+audiophile)?|lp\s+vinyl|audio\s+cd|audio\s+cassette|cassette\s+(?:tape|soundtrack|ost)|slipmat|turntable|soundtrack|original\s+score|ost|original\s+soundtrack|plush|plushie(?!\s+bundle\b)|nendoroid\s+(?:doll|figure|petit|plus|pin)|(?:action|collectible|scale|vinyl|amiibo|pop!)\s+figure|figure\s+only|figurine|statue|acrylic\s+stand|standee|keychain|lanyard|t-?shirt|graphic\s+tee|tee\s+shirt|hoodie|apparel|(?:bomber|varsity|denim|fleece|hooded|zip)\s+jacket|tote\s+bag|(?:coffee|ceramic|travel)\s+mug|collectible\s+medallion|desk\s+mat|wall\s+scroll|poster|pin\s+set|(?:enamel|lapel)\s+pin|slipcover|blind\s+box|booster\s+box|booster\s+pack|card\s+(?:pack|sleeve)|card\s+games|trading\s+cards(?:\s+(?:pack|box|set|binder|sleeves?|collection|game))?|trading\s+card\s+(?:pack|packs|box|boxes|set|sets|binder|binders|sleeves?|booster|single|singles|lot|lots)|tcg|gift\s+card|eshop\s+card|digital\s+code\s+only|playstation\s+store|xbox\s+live(?!\s+arcade\b)|console\s+bundle|(?:console|system|replacement|official|retro)\s+hardware|hardware\s+(?:bundle|kit|pack|unit|console|accessory|accessories|controller)|console\s+(?:bundle|system|hardware|unit|skin|stand|case|bag|cover|only)|(?:retro|mini|classic|plug\s*(?:&|and)\s*play|handheld)\s+console|dualSense|pro\s+controller|wireless\s+controller|media\s+remote|chatpad|kinect\s+sensor|hori\b.*\bcamera|\bpiranha\s+plant\s+camera\b|\busb[- ]?c\s+camera\b|playstation\s+(?:eye|hd\s+camera)|steering\s+wheel|arcade\s+stick|flight\s+stick|guitar\s+controller|console\s+skin|controller\s+skin|faceplate|manual\s+only|case\s+only|box\s+only|empty\s+steelbook|insert\s+only|cover\s+art\s+only|(?:box\s*(?:&|and)\s*contents|contents\s+only|art\s+contents)|no\s+game\s+(?:included|cart(?:ridge)?|disc|card|inside)|game\s+not\s+included|arcade\s+peripheral|monitor\s+test|controller\s+tester|test\s+equipment|demonstration\s+cartridge)\b|\((?:hardcover|softcover|paperback|book)\))/i;

const STOREFRONT_MULTI_BOX_BUNDLE_RE =
  /(?:\b(?:series\s+\d+(?:\s+\S+){0,6}|pre-?order)\s+mega\s+pack\b|\b(?:mega|collector(?:'s)?|ce|ultra\s+collector(?:'s)?|ultimate|complete)\s+bundle\b(?!\s+edition)|\b(?:collection|volume\s+\d+\s*(?:[-–—]|&|and)\s*(?:volume\s+)?\d+)\b.*\bbundle\b(?!\s+edition))/i;

const HARDWARE_PRODUCT_TYPE_RE =
  /\b(?:hardware|consoles?|(?<!air\s+traffic\s+|traffic\s+)controllers?|gamepads?|headsets?|cables?|adapters?|cameras?|bags?|cases?|accessories|books?|comics?|publications?|apparel|merch(?:andise)?|soundtracks?|vinyl|2xlp|3xlp|lp\s+vinyl|cassettes?|turntable|slipmats?|art\s*prints?|posters?|lapel\s+pins?|t-?shirts?|hoodies?|plush(?:ies?)?|action\s*(?:&\s*toy\s*)?figures?|figurines?|statues?|card\s+games?|trading\s+cards?|tcg|test\s+equipment|equipment|travel\s+bag|keychains?|desk\s+mats?|standees?|toys?)\b/i;

const POSITIVE_GAME_PRODUCT_TYPE_RE =
  /\b(?:(?:nintendo\s+)?switch(?:\s*2)?|nsw2?|playstation\s*[1-5]?|ps[1-5]|psp|psv|ps\s*vita|psvr2?|xbox(?:\s*(?:one|series\s*[xs]|360))?|xb1|xsx|x360|wii(?:\s*u)?|3ds|nds|\bds\b|gba|gbc|gb|snes|super\s+nintendo|nes|n64|gamecube|gcn|genesis|mega\s*drive|dreamcast|saturn|atari|turbografx|pc\s*engine|master\s+system|game\s*gear|sega\s*cd|32x|lynx|jaguar|3do|evercade|neo\s*geo|pc|(?:video\s*)?games?|software|physical\s+(?:edition|release|media|games?|cart(?:ridge)?|disc)|(?:standard|limited|collector'?s?|deluxe|special|retro|classic|steelbook|import|ultimate)\s+editions?|box\s+sets?|bundles?|pre-?orders?)\b/i;

/**
 * Positive storefront taxonomy validator for product_type + tags.
 * When a storefront omits product_type, returns true (defers to title + IGDB checks);
 * when product_type is populated, rejects obvious non-game hardware/merch types and
 * requires positive physical-game/platform taxonomy in either product_type or tags.
 */
export function isPositiveGameProductType(
  productType?: string | null,
  tagsText?: string | null,
): boolean {
  const cleanType = decodeHtmlEntities(productType || '').trim();
  const cleanTags = decodeHtmlEntities(tagsText || '').trim();
  if (!cleanType) return true;
  if (HARDWARE_PRODUCT_TYPE_RE.test(cleanType)) return false;
  if (POSITIVE_GAME_PRODUCT_TYPE_RE.test(cleanType)) return true;
  return Boolean(cleanTags && POSITIVE_GAME_PRODUCT_TYPE_RE.test(cleanTags));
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
): boolean {
  const cleanTitle = decodeHtmlEntities(title || '');
  const cleanType = decodeHtmlEntities(productType || '');
  if (!isPositiveGameProductType(cleanType, tagsText)) return true;
  if (HARDWARE_PRODUCT_TYPE_RE.test(cleanType)) return true;
  const titleForHardwareCheck = cleanTitle
    .replace(/\s*[-–—]\s*Complete\s+in\s+Box\s+with\s+Game\b.*$/i, '')
    .trim();
  if (
    RETAIL_HARDWARE_AND_ACCESSORY_RE.test(
      `${titleForHardwareCheck} ${cleanType}`,
    )
  ) {
    return true;
  }
  return STOREFRONT_MULTI_BOX_BUNDLE_RE.test(cleanTitle);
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
): boolean {
  return isStorefrontNonGameOrMultiBoxBundle(title, productType, tagsText);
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
  const plain = decodeHtmlEntities(text).replace(/<[^>]+>/g, ' ');

  const isoMatch = plain.match(
    /(?:release|ship|street)\s*date\s*[:\-–—]?\s*(\d{4}-\d{2}-\d{2})/i,
  );
  if (isoMatch) {
    const [, dateStr] = isoMatch;
    if (!dateStr.endsWith('-12-31') && dateStr <= '2035-12-31') {
      return dateStr;
    }
  }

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

  const tagStr = Array.isArray(prod.tags) ? prod.tags.join(' ') : '';
  const releaseDate =
    parseRetailReleaseDate(prod.body_html) ||
    parseRetailReleaseDate(prod.title);
  const isPreOrder =
    options?.isPreOrder ||
    /\bpre[\s-]?order\b/i.test(`${prod.title} ${tagStr}`);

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
        if (isNonGameRetailTitle(prod.title, prod.product_type)) continue;
        const item = parseVgpProductToRetailItem(
          prod,
          cadToUsdRate,
          false,
          'game',
          {
            allowUnavailable: true,
          },
        );
        if (!item || isStandaloneToyListing(item)) continue;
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
      if (isNonGameRetailTitle(prod.title, prod.product_type)) continue;
      const item = parseVgpProductToRetailItem(prod, cadToUsdRate, true);
      if (item) {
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

  // Extract platform attribute if available
  const platAttr = (prod.attributes || []).find(
    (a) => a.taxonomy === 'pa_platform' || a.name?.toLowerCase() === 'platform',
  );
  const platName = platAttr?.terms?.[0]?.name;

  const decodedName = decodeHtmlEntities(prod.name);
  const releaseDate =
    parseRetailReleaseDate(decodedName) ||
    parseRetailReleaseDate(prod.short_description) ||
    parseRetailReleaseDate(prod.description);
  const isPreOrder =
    options?.isPreOrder || /\bpre[\s-]?order\b/i.test(decodedName);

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
      if (isNonGameRetailTitle(prod.name)) continue;
      const item = parsePnpProductToRetailItem(
        prod,
        cadToUsdRate,
        false,
        'game',
        { allowOutOfStock: true, isPreOrder: true },
      );
      if (!item || isStandaloneToyListing(item)) continue;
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
      if (isNonGameRetailTitle(prod.name)) continue;
      const item = parsePnpProductToRetailItem(prod, cadToUsdRate, true);
      if (item) {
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

const STANDALONE_TOY_PRODUCT_REGEX =
  /\b(amiibo|skylanders?\s+(?:trap|creation\s+crystal|sensei|superchargers?\s+vehicle|giants?\s+figure|swap\s+force\s+figure)|starlink\s*:?\s*(?:battle\s+for\s+atlas\s*)?(?:weapon|starship|ship|pilot)\s+pack)\b/i;

const GAME_WITH_TOY_BUNDLE_REGEX =
  /\b(starter\s+pack|game\s*(?:&|and|\+)\s*amiibo|bundle|collector'?s\s+edition|limited\s+edition)\b/i;

const TOY_ACCESSORY_EXCLUSION_REGEX =
  /\b(carrying\s+case|storage\s+case|display\s+case|clear\s+box|protector|pouch|travel\s+bag|nfc\s+reader|binder|album|diorama\s+kit)\b/i;

/**
 * Returns true if the product title or categoryHint indicates a standalone toy/amiibo figure
 * rather than a video game.
 */
export function isStandaloneToyListing(product: RetailDealItem): boolean {
  if ('categoryHint' in product && product.categoryHint === 'toy') {
    return !GAME_WITH_TOY_BUNDLE_REGEX.test(product.name);
  }
  const decoded = decodeHtmlEntities(product.name || '');
  if (
    STANDALONE_TOY_PRODUCT_REGEX.test(decoded) &&
    !GAME_WITH_TOY_BUNDLE_REGEX.test(decoded)
  ) {
    return true;
  }
  if (product.platform && /\bamiibo\b/i.test(product.platform)) {
    return !GAME_WITH_TOY_BUNDLE_REGEX.test(decoded);
  }
  return false;
}

/**
 * Matches a retail product (VGP or PNP Games) to a candidate game from the database.
 * First tries exact barcode/UPC match, then falls back to normalized title + platform match.
 */
export function matchRetailGameProduct(
  product: RetailDealItem,
  candidates: CandidateGame[],
): number | null {
  // Guard against matching standalone amiibo/toys or non-game merch/multi-box bundles to games
  if (
    isStandaloneToyListing(product) ||
    (product.categoryHint !== 'toy' &&
      isStorefrontNonGameOrMultiBoxBundle(product.name, product.productType))
  ) {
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
export function parseRetailToyTitle(rawTitle: string): {
  cleanName: string;
  seriesHint: string | null;
  isCard: boolean;
} {
  const decoded = decodeHtmlEntities(rawTitle || '').trim();
  const isCard =
    /\b(amiibo\s+cards?|cards?\s+pack|booster\s+pack|series\s+\d+\s+cards?)\b/i.test(
      decoded,
    );

  let working = decoded;
  let seriesHint: string | null = null;

  // 1. Extract bracketed or parenthesized "[... Series]" / "(... Series)"
  const bracketSeriesMatch = working.match(
    /[([]\s*([^\]()]+?)\s+Series\s*[\])]/i,
  );
  if (bracketSeriesMatch) {
    seriesHint = bracketSeriesMatch[1].trim();
    working = working.replace(bracketSeriesMatch[0], ' ');
  }

  // 2. Strip common retailer region/import/condition parentheticals and tags
  working = working
    .replace(
      /\s*[([]\s*(?:JPIM|JPN\s*Import[^\]()]*|Japan\s*Import[^\]()]*|Import|Reprint|Restock|PRE-ORDER|Pre-Order|Free\s*Shipping|USA|CAN|EUR|UK|AUS|Multi-Language[^\]()]*|Nintendo\s*Switch(?:\s*2)?|Switch(?:\s*2)?|NSW2?|3DS|Wii\s*U)[\])]\s*/gi,
      ' ',
    )
    .replace(/\bNintendo\s+Amiibo\b\s*[-–—:]?\s*/gi, ' ')
    .replace(
      /\s*[-–—]\s*(?:Nintendo\s*Switch\s*2?|Switch\s*2?|NSW2?|Wii\s*U|Nintendo\s*3DS|3DS)(?:\s*[/|]\s*(?:Nintendo\s*Switch\s*2?|Switch\s*2?|NSW2?))*\s*$/i,
      '',
    );

  // 3. Handle PNP / VGP hyphenated segments:
  //    e.g., "Metroid - Metroid Series - amiibo"
  //    or "Minerus Construct - The Legend of Zelda"
  //    or "Samus - Metroid Dread - amiibo"
  const segments = working
    .split(/\s+[-–—]\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const filteredSegments: string[] = [];
  for (const seg of segments) {
    if (/^(?:nintendo\s+)?amiibo(?:\s+figure)?$/i.test(seg)) {
      continue;
    }
    const segSeriesMatch = seg.match(/^(.+?)\s+Series$/i);
    if (segSeriesMatch) {
      if (!seriesHint) {
        seriesHint = segSeriesMatch[1].trim();
      }
      continue;
    }
    filteredSegments.push(seg);
  }

  if (filteredSegments.length >= 2 && !seriesHint) {
    // Check if the last segment is a known game/franchise series name (e.g. "The Legend of Zelda", "Super Smash Bros.", "Street Fighter 6", "Kirby Air Riders")
    const lastSeg = filteredSegments[filteredSegments.length - 1];
    if (
      /\b(zelda|smash\s*bros|super\s*mario|metroid|splatoon|animal\s*crossing|fire\s*emblem|kirby|monster\s*hunter|street\s*fighter|xenoblade|pikmin|mega\s*man|shulk|donkey\s*kong|resident\s*evil|dragon\s*quest|persona|banjo|bayonetta|castlevania|final\s*fantasy|kingdom\s*hearts|arms|pok[eé]mon|chibi[- ]?robo|dark\s*souls|diablo|shovel\s*knight)\b/i.test(
        lastSeg,
      )
    ) {
      seriesHint = lastSeg;
      filteredSegments.pop();
    }
  }

  let cleanName = filteredSegments.join(' - ');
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
  const normCand = normalizeTitle(
    candidateSeries.replace(/^the\s+/i, '').replace(/\bbros\.?\b/i, 'bros'),
  );
  const normHint = normalizeTitle(
    seriesHint.replace(/^the\s+/i, '').replace(/\bbros\.?\b/i, 'bros'),
  );
  if (!normCand || !normHint) return false;
  return (
    normCand === normHint ||
    normCand.includes(normHint) ||
    normHint.includes(normCand)
  );
}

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
  if (/\b(used|pre-owned|preowned|loose)\b/i.test(rawName)) {
    return null;
  }

  // Require toy indicator in title, platform, or categoryHint
  const hasToyHint =
    ('categoryHint' in product && product.categoryHint === 'toy') ||
    /\b(amiibo|skylanders?|starlink)\b/i.test(rawName) ||
    Boolean(product.platform && /\bamiibo\b/i.test(product.platform));
  if (!hasToyHint) {
    return null;
  }

  // Reject game starter packs / bundles that belong in the games table
  if (GAME_WITH_TOY_BUNDLE_REGEX.test(rawName)) {
    return null;
  }

  const { cleanName, seriesHint, isCard } = parseRetailToyTitle(rawName);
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
