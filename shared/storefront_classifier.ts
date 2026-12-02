/**
 * UNIFIED STOREFRONT CLASSIFIER, NOISE GATE & PUBLISHER RESOLVER
 *
 * Classifies retail and boutique storefront product listings (`VGP`, `PNP Games`,
 * `Game Over Videogames`, `J&L Game`, Shopify/WooCommerce boutique stores, and
 * database-only feeds) using structured store taxonomy/tags/attributes first and
 * bounded regex fallbacks only when structured metadata is absent or generic.
 */

import {
  isCuratedPsvrDemoDiscTitle,
  isIgnoredFormatRelease,
} from './source_format.js';
import {
  normalizeTypography,
  stripMerchAddonSuffix,
} from './title_matching.js';

export type StorefrontProductKind =
  | 'game'
  | 'hardware'
  | 'accessory'
  | 'merch'
  | 'toy'
  | 'supplies'
  | 'incomplete_loose'
  | 'multi_box_bundle'
  | 'budget_reprint';

export type ClassificationDecisionBasis = 'structured' | 'regex_fallback';

export interface StorefrontProductInput {
  store?: string | null;
  title: string;
  platformId?: number | null;
  platform?: string | null;
  productType?: string | null;
  tags?: string[] | string | null;
  categories?: string[] | null;
  attributes?: Record<string, string> | null;
  condition?: string | null;
  edition?: string | null;
  manufacturer?: string | null;
  categoryHint?: 'game' | 'toy' | null;
  regionHint?: string | null;
}

export interface StorefrontClassificationResult {
  kind: StorefrontProductKind;
  isPhysicalGame: boolean;
  isBudgetReprint: boolean;
  decisionBasis: ClassificationDecisionBasis;
  region: string | null;
  regionBasis: 'structured' | 'regex_fallback' | 'default';
  budgetBasis: 'structured' | 'regex_fallback' | 'none';
  condition: 'new' | 'used' | null;
  manufacturer: string | null;
  publisher: string | null;
  reason: string;
}

/**
 * Boutique physical publishers whose brand name is genuinely the release publisher.
 */
export const STOREFRONT_BOUTIQUE_PUBLISHERS: ReadonlySet<string> = new Set([
  'limited run games',
  'super rare games',
  'iam8bit',
  'fangamer',
  'strictly limited games',
  'nis america',
  'aksys games',
  'clear river games',
  'serenity forge',
  'premium edition games',
  'silver lining direct',
  'first press games',
  'nicalis',
]);

/**
 * Retail storefronts and news/curated resellers that are NOT game publishers.
 */
export const STOREFRONT_RETAIL_SHOPS: ReadonlySet<string> = new Set([
  'vgp',
  'videogamesplus',
  'pnp games',
  'game over videogames',
  'j&l game',
  'castlemania',
  'castlemania games',
  'limited game news',
  'play-asia',
]);

const PLACEHOLDER_MANUFACTURER_TOKENS = new Set([
  '',
  'not specified',
  'unspecified',
  'n/a',
  'na',
  'none',
  'unknown',
  'tba',
  'tbd',
  'various',
  'other',
  'generic',
]);

/**
 * Decodes HTML entities commonly returned by WooCommerce / Shopify feeds.
 */
export function decodeHtmlEntities(text: string): string {
  if (!text) return '';
  // Safe regex boundary: decodes fixed HTML character/numeric entities returned in Shopify/WooCommerce retail feeds.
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

// Safe regex boundary: pre-entity retailer product filter classifying unstructured Shopify/retail
// product titles, `product_type`, and `tags` to reject hardware, accessories, merch, and multi-box
// storefront mega-bundles before any catalog or IGDB entity lookup occurs.
const RETAIL_HARDWARE_AND_ACCESSORY_RE =
  /(?:(?:^|\s)[-–—]\s*hw(?:\s*[-–—]|\s|$)|\bsystem\s*(?:[-–—]\s*)?hw\b|(?:\(|[-–—]\s*|\b(?:contains|with)\s+)\bno\s+game\b|\b(?:8bitdo|retron|dobe|retrotap|armor3|gamepad|(?<!air\s+traffic\s+|traffic\s+)controller|joy-con|joycon|headset|charging\s+(?:station|dock|grip)|charge\s+dock|carrying\s+case|travel\s+(?:case|kit|bag)|storage\s+bag|folding\s+stand|protective\s+case|replacement\s+case|screen\s+protector|thumb\s+grip|memory\s+card|microsd|express\s+card|storage\s+expansion\s+card|(?:hdmi|scart|hdtv|av|component|composite|power|extension|usb(?:-c)?)\s+cable|(?:cartridge|controller|hdmi|ac|av|power|lan|ethernet|bluetooth|wireless)\s+adapter|ac\s+adapter|power\s+supply|strategy\s+guide|official\s+guide|artbook|art\s+book|art\s+print|comic\s+book|(?<!comic\s+)coloring\s+book|sticker\s+(?:book|set)|seal\s+set|music\s+collection\s+box\s+set|vinyl|2xlp|3xlp|180g(?:\s+audiophile)?|lp\s+vinyl|audio\s+cd|audio\s+cassette|cassette\s+(?:tape|soundtrack|ost)|slipmat|turntable|soundtrack|original\s+score|ost|original\s+soundtrack|(?:collectible|mini|stuffed)?\s*plush(?:ie|ies)?(?!\s+(?:bundle|edition|pack|collection)\b)|nendoroid\s+(?:doll|figure|petit|plus|pin)|(?:action|collectible|scale|vinyl|amiibo|pop!)\s+figure|figure\s+only|figurine|statue|acrylic\s+stand|standee|keychain|lanyard|t-?shirt|graphic\s+tee|tee\s+shirt|hoodie|apparel|(?:bomber|varsity|denim|fleece|hooded|zip)\s+jacket|tote\s+bag|(?:coffee|ceramic|travel)\s+mug|collectible\s+medallion|desk\s+mat|wall\s+scroll|poster|pin\s+set|(?:enamel|lapel)\s+pin|slipcover|blind\s+box|booster\s+box|booster\s+pack|card\s+(?:pack|sleeve)|(?:trading|collectible)\s+card\s+games|trading\s+cards(?:\s+(?:pack|box|set|binder|sleeves?|collection|game))?|trading\s+card\s+(?:pack|packs|box|boxes|set|sets|binder|binders|sleeves?|booster|single|singles|lot|lots)|tcg|gift\s+card|eshop\s+card|digital\s+code\s+only|playstation\s+store|xbox\s+live(?!\s+arcade\b)|console\s+bundle|(?:console|system|replacement|official|retro)\s+hardware|hardware\s+(?:bundle|kit|pack|unit|console|accessory|accessories|controller)|console\s+(?:bundle|system|hardware|unit|skin|stand|case|bag|cover|only)|(?:retro|mini|classic|plug\s*(?:&|and)\s*play|handheld)\s+console|dualSense|pro\s+controller|wireless\s+controller|media\s+remote|chatpad|kinect\s+sensor|hori\b.*\bcamera|\bpiranha\s+plant\s+camera\b|\busb[- ]?c\s+camera\b|playstation\s+(?:eye|hd\s+camera)|steering\s+wheel|arcade\s+stick|flight\s+stick|guitar\s+controller|console\s+skin|controller\s+skin|faceplate|manual\s+only|case\s+only|box\s+only|disc\s+only|empty\s+steelbook|insert\s+only|cover\s+art\s+only|(?:box\s*(?:&|and)\s*contents|contents\s+only|art\s+contents)|no\s+game\s+(?:included|cart(?:ridge)?|disc|card|inside)|game\s+not\s+included|arcade\s+peripheral|monitor\s+test|controller\s+tester|test\s+equipment|demonstration\s+cartridge)\b|\((?:hardcover|softcover|paperback|book)\))/i;

// Safe regex boundary: matches multi-box mega packs and explicit non-edition retail bundle labels.
const STOREFRONT_MULTI_BOX_BUNDLE_RE =
  /(?:\b(?:series\s+\d+(?:\s+\S+){0,6}|pre-?order)\s+mega\s+pack\b|\b(?:mega|collector(?:'s)?|ce|ultra\s+collector(?:'s)?|ultimate|complete)\s+bundle\b(?!\s+edition)|\b(?:collection|volume\s+\d+\s*(?:[-–—]|&|and)\s*(?:volume\s+)?\d+)\b.*\bbundle\b(?!\s+edition))/i;

// Safe regex boundary: matches incomplete/loose physical media listings (disc/cart/case/manual/box only) across titles and categories.
const INCOMPLETE_LOOSE_RE =
  /\b(?:disc\s+only|cart(?:ridge)?\s+only|card\s+only|case\s+only|manual\s+only|box\s+only|insert\s+only|cover\s+art\s+only|empty\s+steelbook|game\s+not\s+included|loose\s+(?:disc|cart(?:ridge)?|card|copy|game))\b|(?:\(|[-–—]\s*)\bloose\s*(?:[)\]]|$)|(?:(?:\(|[-–—]\s*|\b(?:contains|with)\s+)\bno\s+game\b|\bno\s+game\s+(?:included|cart(?:ridge)?|disc|card|inside)\b)/i;

// Safe regex boundary: matches explicit non-game hardware/merchandise `product_type` taxonomy strings from Shopify/WooCommerce.
const HARDWARE_PRODUCT_TYPE_RE =
  /\b(?:hardware|consoles?|(?<!air\s+traffic\s+|traffic\s+)controllers?|gamepads?|headsets?|cables?|adapters?|cameras?|bags?|cases?|accessories|supplies|repair\s+parts|batteries|books?|comics?|publications?|apparel|merch(?:andise)?|soundtracks?|vinyl|2xlp|3xlp|lp\s+vinyl|cassettes?|turntable|slipmats?|art\s*prints?|posters?|lapel\s+pins?|t-?shirts?|shirts?|hoodies?|plush(?:ies?)?|action\s*(?:&\s*toy\s*)?figures?|figurines?|statues?|card\s+games?|trading\s+cards?|tcg|test\s+equipment|equipment|travel\s+bag|keychains?|desk\s+mats?|standees?|toys?)\b/i;

// Safe regex boundary: validates positive platform/game `product_type` or tag tokens from storefront catalogs.
const POSITIVE_GAME_PRODUCT_TYPE_RE =
  /\b(?:(?:nintendo\s+)?switch(?:\s*2)?|nsw2?|playstation\s*[1-5]?|ps[1-5]|psp|psv|ps\s*vita|psvr2?|xbox(?:\s*(?:one|series\s*[xs]|360))?|xb1|xsx|x360|wii(?:\s*u)?|3ds|nds|\bds\b|gba|gbc|gb|snes|super\s+nintendo|nes|n64|gamecube|gcn|genesis|mega\s*drive|dreamcast|saturn|atari|turbografx|pc\s*engine|master\s+system|game\s*gear|sega\s*cd|32x|lynx|jaguar|3do|evercade|neo\s*geo|pc|(?:video\s*)?games?|software|physical\s+(?:edition|release|media|games?|cart(?:ridge)?|disc)|(?:standard|limited|collector'?s?|deluxe|special|retro|classic|steelbook|import|ultimate)\s+editions?|box\s+sets?|bundles?|pre-?orders?|classic\s+(?:sony|microsoft|nintendo)\s+games)\b/i;

// Safe regex boundary: matches explicit storefront taxonomy tokens specifically indicating a game (not generic console labels).
const EXPLICIT_GAME_TAXONOMY_RE =
  /\b(?:(?:video\s*)?games?|game|software|all\s+new\s+software|classic\s+(?:sony|microsoft|nintendo)\s+games)\b/i;

// Safe regex boundary: matches Game Over Videogames Shopify `product_type` prefixes (`-XB1:HW`, `-XB1:ACC`, `-XB1:USED`, `-XB1:NEW`).
const GAME_OVER_PRODUCT_TYPE_RE =
  /^-[A-Z0-9]+\s*:\s*(HW|HARDWARE|ACC|ACCESSOR(?:Y|IES)|SUPPL(?:Y|IES)|USED|NEW|GAMES?|CIB)\b/i;

// Safe regex boundary: matches WooCommerce/PNP store-supplies or repair-parts categories.
const SUPPLIES_CATEGORY_RE =
  /\b(?:store\s+supplies|repair\s+parts|batteries\/repair\s+parts)\b/i;

// Safe regex boundary: matches WooCommerce/PNP explicit accessory/hardware categories when not paired with game categories.
const ACCESSORY_CATEGORY_RE =
  /\b(?:accessories|hardware|consoles?|controllers?|cables?|adapters?)\b/i;

// Safe regex boundary: matches closed toy-line product markers (`amiibo`, Skylanders figure subtypes, Starlink packs).
const STANDALONE_TOY_PRODUCT_REGEX =
  /\b(amiibo|skylanders?\s+(?:trap|creation\s+crystal|sensei|superchargers?\s+vehicle|giants?\s+figure|swap\s+force\s+figure)|starlink\s*:?\s*(?:battle\s+for\s+atlas\s*)?(?:weapon|starship|ship|pilot)\s+pack)\b/i;

// Safe regex boundary: detects retail game+toy retail bundle packaging (`Starter Pack`, `Game + amiibo`, etc.).
const GAME_WITH_TOY_BUNDLE_REGEX =
  /\b(starter\s+pack|game\s*(?:&|and|\+)\s*amiibo|bundle|collector'?s\s+edition|limited\s+edition)\b/i;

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
  /\b(?:playable\s+demo|demo\s+disc|trial\s+(?:edition|version|disc)|kiosk\s+(?:demo|disc)|not\s+for\s+resale|digital\s+(?:download\s+)?code|gift\s+card|eshop\s+card|voucher\s+only|download\s+only|code[\s-]+in[\s-]+(?:a[\s-]+)?box|season\s+pass\s+only|soundtrack\s+(?:cd|vinyl|lp|only)|art\s*book\s+only|strategy\s+guide)\b/i;

// Safe regex boundary: detects budget-reprint labels in structured Shopify/WooCommerce tags and categories.
const STRUCTURED_BUDGET_REPRINT_RE =
  /\b(?:playstation\s+hits|greatest\s+hits|playstation\s+essentials|platinum\s+hits|nintendo\s+selects|player'?s?\s+choice|value\s+selection)\b/i;

// Safe regex boundary: detects structured region import tags (`Japanese Import`, `European Import`, `USA`) or PNP manufacturer notes.
const STRUCTURED_EUROPE_REGION_RE =
  /\b(?:european\s+import|eu\s+import|uk\s+import|pal\s+import|pegi)\b/i;
// Safe regex boundary: detects structured Japan region import tags in store metadata.
const STRUCTURED_JAPAN_REGION_RE =
  /\b(?:japanese\s+import|japan\s+import|jp\s+import|jpim)\b/i;
// Safe regex boundary: detects structured Asia-English region import tags in store metadata.
const STRUCTURED_ASIA_REGION_RE =
  /\b(?:asian?\s+import|asian?\s+english(?:\s+import)?|mse)\b/i;
// Safe regex boundary: matches exact `"USA"` or `"ESRB"` structured store tag token.
const STRUCTURED_USA_REGION_RE = /^(?:usa|us|esrb)$/i;

// Safe regex boundary: extracts closed retail import region tags from raw product titles as fallback.
const FALLBACK_EUROPE_TITLE_RE =
  /\b(PAL(?:\s+IMPORT)?|PEGI|UK(?:\s+IMPORT)?|EUR(?:OPE)?(?:\s+IMPORT)?|EU\s+IMPORT)\b|\(\s*EU\s*\)/i;
// Safe regex boundary: extracts closed Japan import markers from raw product titles as fallback.
const FALLBACK_JAPAN_TITLE_RE =
  /\b(JPN(?:\s+IMPORT)?|JPIM|JAPAN(?:\s+IMPORT)?|JP\s+IMPORT)\b|\(\s*JP\s*\)/i;
// Safe regex boundary: extracts closed Asian-English import markers from raw product titles as fallback.
const FALLBACK_ASIA_TITLE_RE =
  /\b(ASIA(?:N)?(?:\s+ENGLISH)?(?:\s+IMPORT)?|MSE)\b|\(\s*Asia\s*\)/i;

// Safe regex boundary: strips ambiguous multi-edition choice wrappers (`Standard or Deluxe Edition`, `(Standard or Launch)`, `Standard and Yara Edition`).
const AMBIGUOUS_CHOICE_PAREN_RE =
  /\s*[([](?:\s*Standard\s+(?:or|&|and)\s+[A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}(?:\s+Edition)?\s*)[)\]]/gi;
// Safe regex boundary: strips trailing delimited multi-edition choice clauses (`- Standard or Deluxe Edition`, `- Standard and Yara Edition`).
const AMBIGUOUS_CHOICE_TRAILING_RE =
  /\s*(?:[,:\-–—]\s*)?\bStandard\s+(?:or|&|and)\s+[A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}\s+Edition\b(?=\s*(?:[-–—,[]|$))/gi;

/**
 * Normalizes a store manufacturer label by decoding entities and removing regional
 * import annotations like `Sega (EU Import)` while dropping placeholders/shop names.
 */
export function normalizeStoreManufacturer(
  rawManufacturer?: string | null,
): string | null {
  if (!rawManufacturer) return null;
  let cleaned = normalizeTypography(decodeHtmlEntities(rawManufacturer)).trim();
  if (!cleaned) return null;
  // Safe regex boundary: strips trailing regional import parenthetical from PNP Manufacturer attribute (`Sega (EU Import)` -> `Sega`).
  cleaned = cleaned
    .replace(
      /\s*\(\s*(?:(?:eu|european?|uk|pal|jp|jpn|japanese|asia(?:n)?|us|usa)\s+)?import\s*\)\s*$/i,
      '',
    )
    .trim();
  const lower = cleaned.toLowerCase();
  if (
    PLACEHOLDER_MANUFACTURER_TOKENS.has(lower) ||
    STOREFRONT_RETAIL_SHOPS.has(lower)
  ) {
    return null;
  }
  return cleaned;
}

/**
 * Resolves the database `publisher` for a storefront listing:
 * - Returns a normalized manufacturer name when provided by the store (e.g. PNP `Manufacturer` attribute).
 * - Returns the store name ONLY when it is a genuine boutique physical publisher (LRG, SRG, iam8bit, etc.).
 * - Never writes retail shop/news aggregator names (`VGP`, `PNP Games`, `Game Over Videogames`, `J&L Game`, `CastleMania`, `Limited Game News`).
 */
export function resolveStorefrontPublisher(params: {
  store?: string | null;
  manufacturer?: string | null;
}): string | null {
  const cleanMfg = normalizeStoreManufacturer(params.manufacturer);
  if (cleanMfg) return cleanMfg;

  const store = (params.store || '').trim();
  if (!store) return null;
  if (STOREFRONT_BOUTIQUE_PUBLISHERS.has(store.toLowerCase())) {
    return store;
  }
  return null;
}

/**
 * Strips ambiguous multi-edition choice phrases like `(Standard or Deluxe)` or
 * `- Standard and Yara Edition` so multi-SKU listings normalize cleanly to the base game.
 */
export function stripAmbiguousChoiceEdition(rawTitle: string): {
  title: string;
  hadAmbiguousChoice: boolean;
} {
  if (!rawTitle) return { title: '', hadAmbiguousChoice: false };
  let out = rawTitle;
  let hadAmbiguousChoice = false;
  const nextParen = out.replace(AMBIGUOUS_CHOICE_PAREN_RE, () => {
    hadAmbiguousChoice = true;
    return ' ';
  });
  out = nextParen;
  const nextTrail = out.replace(AMBIGUOUS_CHOICE_TRAILING_RE, () => {
    hadAmbiguousChoice = true;
    return ' ';
  });
  out = nextTrail;
  if (!hadAmbiguousChoice) {
    return { title: rawTitle, hadAmbiguousChoice: false };
  }
  // Safe regex boundary: collapses whitespace and trailing empty separator punctuation after stripping ambiguous choice suffix.
  out = out
    .replace(/\s+/g, ' ')
    .replace(/\s*[-–—:,]\s*$/, '')
    .trim();
  return { title: out, hadAmbiguousChoice: true };
}

function normalizeTagsList(tags?: string[] | string | null): string[] {
  if (!tags) return [];
  const raw = Array.isArray(tags) ? tags : tags.split(',');
  return raw
    .map((t) => decodeHtmlEntities(String(t || '')).trim())
    .filter(Boolean);
}

function classifyHardwareKind(text: string): StorefrontProductKind {
  // Safe regex boundary: distinguishes hardware consoles from accessories/merch in structured taxonomy strings.
  if (/\b(?:consoles?|systems?|hardware)\b/i.test(text)) return 'hardware';
  // Safe regex boundary: distinguishes merch/print/audio/apparel from controller/cable accessories.
  if (
    /\b(?:books?|comics?|apparel|shirts?|t-?shirts?|hoodies?|vinyl|2xlp|3xlp|soundtracks?|art\s*prints?|posters?|pins?|plush(?:ies?)?|figures?|figurines?|statues?|trading\s+cards?|card\s+games?|tcg|merch(?:andise)?)\b/i.test(
      text,
    )
  ) {
    return 'merch';
  }
  return 'accessory';
}

function resolveRegionFromStructuredAndTitle(
  rawTitle: string,
  tagsList: string[],
  rawManufacturer: string | null,
  regionHint?: string | null,
): {
  region: string | null;
  regionBasis: 'structured' | 'regex_fallback' | 'default';
} {
  const structuredBag = [...tagsList, rawManufacturer || ''].join(' ').trim();
  if (structuredBag) {
    if (STRUCTURED_EUROPE_REGION_RE.test(structuredBag)) {
      return { region: 'Europe', regionBasis: 'structured' };
    }
    if (STRUCTURED_JAPAN_REGION_RE.test(structuredBag)) {
      return { region: 'Japan', regionBasis: 'structured' };
    }
    if (STRUCTURED_ASIA_REGION_RE.test(structuredBag)) {
      return { region: 'Asia', regionBasis: 'structured' };
    }
    if (tagsList.some((t) => STRUCTURED_USA_REGION_RE.test(t))) {
      return { region: 'USA', regionBasis: 'structured' };
    }
  }

  if (FALLBACK_EUROPE_TITLE_RE.test(rawTitle)) {
    return { region: 'Europe', regionBasis: 'regex_fallback' };
  }
  if (FALLBACK_JAPAN_TITLE_RE.test(rawTitle)) {
    return { region: 'Japan', regionBasis: 'regex_fallback' };
  }
  if (FALLBACK_ASIA_TITLE_RE.test(rawTitle)) {
    return { region: 'Asia', regionBasis: 'regex_fallback' };
  }

  if (regionHint && regionHint.trim()) {
    return { region: regionHint.trim(), regionBasis: 'default' };
  }
  return { region: null, regionBasis: 'default' };
}

/**
 * Classifies a storefront product listing using structured store metadata first
 * (`attributes`, `categories`, `productType`, `tags`) and bounded regex fallbacks only
 * when structured metadata is absent or ambiguous.
 */
export function classifyStorefrontProduct(
  input: StorefrontProductInput,
): StorefrontClassificationResult {
  const rawTitle = decodeHtmlEntities(input.title || '').trim();
  const cleanType = decodeHtmlEntities(input.productType || '').trim();
  const tagsList = normalizeTagsList(input.tags);
  const cleanTags = tagsList.join(' ').trim();
  const categories = (input.categories || [])
    .map((c) => decodeHtmlEntities(String(c || '')).trim())
    .filter(Boolean);
  const categoriesJoined = categories.join(' | ');
  const attrs = input.attributes || {};
  const pnpProdType = decodeHtmlEntities(
    attrs['Product Type'] || attrs['product_type'] || '',
  ).trim();
  const rawCondition = decodeHtmlEntities(
    input.condition || attrs['Condition'] || attrs['condition'] || '',
  ).trim();
  const attrManufacturer =
    attrs['Manufacturer'] ?? attrs['manufacturer'] ?? null;
  const rawManufacturer = input.manufacturer ?? attrManufacturer;
  const regionManufacturerBag = [rawManufacturer || '', attrManufacturer || '']
    .filter(Boolean)
    .join(' ');
  const manufacturer = normalizeStoreManufacturer(rawManufacturer);
  const publisher = resolveStorefrontPublisher({
    store: input.store,
    manufacturer,
  });

  const { region, regionBasis } = resolveRegionFromStructuredAndTitle(
    rawTitle,
    tagsList,
    regionManufacturerBag || null,
    input.regionHint,
  );

  // Condition resolution (structured)
  let condition: 'new' | 'used' | null = null;
  // Safe regex boundary: checks closed structured condition strings (`Used`, `Pre-Owned`, `New`).
  if (/\b(?:used|pre-?owned)\b/i.test(rawCondition)) {
    condition = 'used';
  } else if (/\bnew\b/i.test(rawCondition)) {
    condition = 'new';
  } else {
    const goMatch = cleanType.match(GAME_OVER_PRODUCT_TYPE_RE);
    if (goMatch) {
      if (goMatch[1].toUpperCase() === 'USED') condition = 'used';
      if (goMatch[1].toUpperCase() === 'NEW') condition = 'new';
    } else if (
      tagsList.some((t) => {
        const lower = t.toLowerCase();
        return (
          lower === 'used' || lower === 'pre-owned' || lower === 'preowned'
        );
      })
    ) {
      condition = 'used';
    } else if (tagsList.some((t) => t.toLowerCase() === 'new')) {
      condition = 'new';
      // Safe regex boundary: matches closed `"USED"` / `"NEW"` word tokens inside WooCommerce/PNP category paths (e.g. `PS4 - USED - GAMES`).
    } else if (categories.some((c) => /\bUSED\b/i.test(c))) {
      condition = 'used';
      // Safe regex boundary: matches closed `"NEW"` word token inside WooCommerce/PNP category paths (e.g. `PS4 - NEW - GAMES`).
    } else if (categories.some((c) => /\bNEW\b/i.test(c))) {
      condition = 'new';
    }
  }

  // Budget reprint check (structured tags/categories first, regex fallback second)
  const structuredReprintBag = `${cleanTags} ${categoriesJoined}`.trim();
  // Safe regex boundary: strips trailing console tag `(PS4)` / `(Switch)` before matching trailing budget reprint labels.
  const rawTitleNoTrailingPlat = rawTitle
    .replace(/\s*\([^)]*\)\s*$/g, '')
    .trim();
  let isBudgetReprint = false;
  let budgetBasis: 'structured' | 'regex_fallback' | 'none' = 'none';
  if (
    structuredReprintBag &&
    STRUCTURED_BUDGET_REPRINT_RE.test(structuredReprintBag)
  ) {
    isBudgetReprint = true;
    budgetBasis = 'structured';
  } else if (
    (input.edition && NOISE_EDITION_RE.test(input.edition)) ||
    BRACKET_NOISE_TAG_RE.test(rawTitle) ||
    TRAILING_BUDGET_REPRINT_RE.test(rawTitleNoTrailingPlat || rawTitle) ||
    (input.platformId != null &&
      PLAYSTATION_PLATFORMS.has(input.platformId) &&
      TRAILING_PS_REPRINT_RE.test(rawTitleNoTrailingPlat || rawTitle))
  ) {
    isBudgetReprint = true;
    budgetBasis = 'regex_fallback';
  }

  const build = (
    kind: StorefrontProductKind,
    isPhysicalGame: boolean,
    decisionBasis: ClassificationDecisionBasis,
    reason: string,
  ): StorefrontClassificationResult => ({
    kind,
    isPhysicalGame,
    isBudgetReprint,
    decisionBasis,
    region,
    regionBasis,
    budgetBasis,
    condition,
    manufacturer,
    publisher,
    reason,
  });

  // 1. Toys-to-life structured / fallback check
  const hasGameToyBundle = GAME_WITH_TOY_BUNDLE_REGEX.test(rawTitle);
  if (input.categoryHint === 'toy' && !hasGameToyBundle) {
    return build('toy', false, 'structured', 'category_hint_toy');
  }
  // Safe regex boundary: matches explicit `amiibo` structured platform/productType field.
  if (
    ((input.platform && /\bamiibo\b/i.test(input.platform)) ||
      (/\bamiibo\b/i.test(cleanType) && !hasGameToyBundle)) &&
    !hasGameToyBundle
  ) {
    return build('toy', false, 'structured', 'structured_amiibo_platform');
  }

  // 2. Multi-box / incomplete title safety invariants (apply regardless of structured game labels)
  if (STOREFRONT_MULTI_BOX_BUNDLE_RE.test(rawTitle)) {
    return build(
      'multi_box_bundle',
      false,
      'regex_fallback',
      'multi_box_bundle_title',
    );
  }
  if (INCOMPLETE_LOOSE_RE.test(rawTitle)) {
    return build(
      'incomplete_loose',
      false,
      'regex_fallback',
      'incomplete_loose_title',
    );
  }

  // 3. WooCommerce / PNP structured categories & Product Type attribute
  if (categories.length > 0) {
    if (categories.some((c) => SUPPLIES_CATEGORY_RE.test(c))) {
      return build(
        'supplies',
        false,
        'structured',
        'woo_category_store_supplies',
      );
    }
    if (categories.some((c) => INCOMPLETE_LOOSE_RE.test(c))) {
      return build(
        'incomplete_loose',
        false,
        'structured',
        'woo_category_disc_or_case_only',
      );
    }
  }

  if (pnpProdType) {
    if (pnpProdType.toLowerCase() === 'game') {
      if (EXPLICIT_NON_GAME_TITLE_RE.test(rawTitle)) {
        return build(
          'merch',
          false,
          'regex_fallback',
          'explicit_non_game_title',
        );
      }
      return build('game', true, 'structured', 'woo_attr_product_type_game');
    }
    if (HARDWARE_PRODUCT_TYPE_RE.test(pnpProdType)) {
      return build(
        classifyHardwareKind(pnpProdType),
        false,
        'structured',
        'woo_attr_non_game_product_type',
      );
    }
  }

  if (categories.length > 0) {
    const hasGameCat = categories.some((c) =>
      EXPLICIT_GAME_TAXONOMY_RE.test(c),
    );
    const hasAccCat = categories.some((c) => ACCESSORY_CATEGORY_RE.test(c));
    if (hasAccCat && !hasGameCat) {
      return build(
        classifyHardwareKind(categoriesJoined),
        false,
        'structured',
        'woo_category_accessory_or_hardware',
      );
    }
    if (hasGameCat && !hasAccCat) {
      if (EXPLICIT_NON_GAME_TITLE_RE.test(rawTitle)) {
        return build(
          'merch',
          false,
          'regex_fallback',
          'explicit_non_game_title',
        );
      }
      return build('game', true, 'structured', 'woo_category_games');
    }
  }

  // 4. Game Over Videogames Shopify `product_type` taxonomy (-XB1:USED, -XB1:HW, -XB1:ACC)
  if (cleanType) {
    const goMatch = cleanType.match(GAME_OVER_PRODUCT_TYPE_RE);
    if (goMatch) {
      const token = goMatch[1].toUpperCase();
      if (token.startsWith('HW') || token === 'HARDWARE') {
        return build('hardware', false, 'structured', 'shopify_gameover_hw');
      }
      if (token.startsWith('ACC')) {
        return build('accessory', false, 'structured', 'shopify_gameover_acc');
      }
      if (token.startsWith('SUPPL')) {
        return build(
          'supplies',
          false,
          'structured',
          'shopify_gameover_supplies',
        );
      }
      if (EXPLICIT_NON_GAME_TITLE_RE.test(rawTitle)) {
        return build(
          'merch',
          false,
          'regex_fallback',
          'explicit_non_game_title',
        );
      }
      return build('game', true, 'structured', 'shopify_gameover_game');
    }
  }

  // 5. General Shopify `product_type` + `tags` (LRG, J&L Game, VGP, boutique feeds)
  if (cleanType) {
    if (HARDWARE_PRODUCT_TYPE_RE.test(cleanType)) {
      return build(
        classifyHardwareKind(cleanType),
        false,
        'structured',
        'shopify_non_game_product_type',
      );
    }
    if (!isPositiveGameProductType(cleanType, cleanTags)) {
      return build(
        classifyHardwareKind(cleanType),
        false,
        'structured',
        'shopify_unrecognized_product_type',
      );
    }
    if (EXPLICIT_GAME_TAXONOMY_RE.test(cleanType)) {
      if (EXPLICIT_NON_GAME_TITLE_RE.test(rawTitle)) {
        return build(
          'merch',
          false,
          'regex_fallback',
          'explicit_non_game_title',
        );
      }
      return build('game', true, 'structured', 'shopify_explicit_game_type');
    }
  }

  // Structured non-game tag check when `product_type` is empty or generic console name (e.g. VGP "PS4")
  if (tagsList.length > 0) {
    const hasExplicitNonGameTag = tagsList.some(
      (t) =>
        HARDWARE_PRODUCT_TYPE_RE.test(t) &&
        // Safe regex boundary: excludes edition/format tags like `"Collector's Edition"` that aren't standalone merch.
        !/\bedition\b/i.test(t),
    );
    const hasExplicitGameTag = tagsList.some((t) =>
      EXPLICIT_GAME_TAXONOMY_RE.test(t),
    );
    if (hasExplicitNonGameTag && !hasExplicitGameTag) {
      return build(
        classifyHardwareKind(cleanTags),
        false,
        'structured',
        'shopify_non_game_tag',
      );
    }
  }

  // 6. Regex fallback for unstructured feeds or generic console product_types
  if (STANDALONE_TOY_PRODUCT_REGEX.test(rawTitle) && !hasGameToyBundle) {
    return build('toy', false, 'regex_fallback', 'standalone_toy_regex');
  }
  if (EXPLICIT_NON_GAME_TITLE_RE.test(rawTitle)) {
    return build('merch', false, 'regex_fallback', 'explicit_non_game_title');
  }

  // Safe regex boundary: strips `- Complete in Box with Game...` wrapper + merch add-ons so game+merch bundles pass.
  const titleWithoutMerchAddons = stripMerchAddonSuffix(
    rawTitle
      .replace(/\s*[-–—]\s*Complete\s+in\s+Box\s+with\s+Game\b.*$/i, '')
      .trim(),
  );
  if (
    RETAIL_HARDWARE_AND_ACCESSORY_RE.test(
      `${titleWithoutMerchAddons} ${cleanType}`.trim(),
    )
  ) {
    return build(
      classifyHardwareKind(`${titleWithoutMerchAddons} ${cleanType}`),
      false,
      'regex_fallback',
      'hardware_or_accessory_title_regex',
    );
  }

  return build('game', true, 'regex_fallback', 'title_regex_fallback_game');
}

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
 * hardware/merchandise, loose disc/case-only stock, or a storefront multi-box bundle
 * rather than a single physical game release.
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
  const res = classifyStorefrontProduct({
    title,
    productType,
    tags: tagsText,
    store: structured?.store,
    categories: structured?.categories,
    attributes: structured?.attributes,
    categoryHint: structured?.categoryHint,
    platform: structured?.platform,
  });
  return !res.isPhysicalGame;
}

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

/**
 * Shared helper for `isStandaloneToyListing` accepting optional structured hints.
 */
export function isStandaloneToyListingFromInput(
  input: StorefrontProductInput,
): boolean {
  const res = classifyStorefrontProduct(input);
  return res.kind === 'toy';
}
