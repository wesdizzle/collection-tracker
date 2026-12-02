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
  extractPhysicalEditionForVariant,
  normalizeTitleForMatching,
  normalizeTypography,
  stripMerchAddonSuffix,
  stripStructuralStoreFraming,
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

// Regex fallback is required when unstructured feeds (VGP, Game Over) omit structured
// hardware taxonomy; split into compact topic patterns under 700 chars each.
// Safe regex boundary: matches hardware SKU tokens (`- HW`, CRKD, Hyperkin, Nitro Deck, NVMe, CFI models, console units, video switch) with closed brand/model bounds.
const RETAIL_CONSOLE_HARDWARE_FALLBACK_RE =
  /(?:^|\s)[-–—]\s*hw(?:\s*[-–—]|\s|$)|\bsystem\s*(?:[-–—]\s*)?hw\b|\b(?:8bitdo|retron|dobe|retrotap|armor3|crkd|hyperkin|nitro\s+deck|scalable\s+video\s+switch|nvme|solid\s+state\s+drive|model\s+cfi-\d+[a-z0-9]*|(?:playstation\s*(?:\d+|vita(?:\s+\d+)?)|ps[1-5]|xbox(?:\s+(?:one|series\s*[xs]|360))?|xb1|xsx|nintendo\s+(?:switch(?:\s*2)?|wii\s*u?|3ds)|gamecube)\s+consoles?|playstation\s*(?:eye|hd\s+camera)|kinect\s+sensor|console\s+(?:bundle|system|hardware|unit|skin|stand|case|bag|cover|only)|(?:console|system|replacement|official|retro)\s+hardware|hardware\s+(?:bundle|kit|pack|unit|console|accessory|accessories|controller)|(?:retro|mini|classic|plug\s*(?:&|and)\s*play|handheld)\s+console)\b/i;

// Safe regex boundary: matches standalone controllers, fight sticks, cameras, chargers, headsets, DualSense, and cheat devices with closed traffic-controller negative lookbehind.
const RETAIL_CONTROLLER_PERIPHERAL_FALLBACK_RE =
  /\b(?:gamepad|(?<!air\s+traffic\s+|traffic\s+)controller|controller\s*\(\s*3rd\s*\)|joy-?con|dual\s*sense(?:\s+edge)?|stick\s+module|pro\s+controller|wireless\s+controller|steering\s+wheel|arcade\s+(?:fight\s+)?stick|flight\s+stick|guitar\s+controller|headsets?|drums?\s+only|chatpad|media\s+remote|charging\s+(?:station|dock|grip)|charge\s+dock|connector\s+and\s+stand|folding\s+stand|hori\b.*\bcamera|\bpiranha\s+plant\s+camera|\busb[- ]?c\s+camera|arcade\s+peripheral|monitor\s+test|controller\s+tester|test\s+equipment|action\s+replay)\b/i;

// Safe regex boundary: matches cables, adapters, cases, storage drives, battery packs, replacement shells, slipcases, and transcoders when store feeds omit category metadata.
const RETAIL_STORAGE_CABLE_CASE_FALLBACK_RE =
  /\b(?:carrying\s+case|travel\s+(?:case|kit|bag)|storage\s+bag|storage\s+case\s+outer\s+box|protective\s+case|replacement\s+case|screen\s+protector|thumb\s+grip|memory\s+card|microsd|express\s+card|storage\s+expansion\s+card|external\s+hard\s+drive|hard\s+drive\s+hdd|\bgame\s+drive\b|(?:rechargeable\s+)?battery\s+pack|(?:hdmi|scart|hdtv|av|component|composite|power|extension|usb(?:-c)?)\s+cable|(?:cartridge|controller|hdmi|ac|av|power|lan|ethernet|bluetooth|wireless)\s+adapter|ac\s+adapter|power\s+supply|console\s+skin|controller\s+skin|faceplate|commemorative\s+slipcase|slipcover|restoration\s+kit|transcoder)\b/i;

// Safe regex boundary: matches standalone soundtracks, vinyl records, books, and strategy guides on unstructured feeds while preserving real game subtitles.
const RETAIL_PRINT_AND_AUDIO_FALLBACK_RE =
  /(?:\((?:hardcover|softcover|paperback|book)\)|\b(?:strategy\s+guide|official\s+guide|artbook|art\s+book|art\s+print|comic\s+book|(?<!comic\s+)coloring\s+book|sticker\s+(?:book|set)|seal\s+set|music\s+collection\s+box\s+set|vinyl|2xlp|3xlp|180g(?:\s+audiophile)?|lp\s+vinyl|audio\s+cd|audio\s+cassette|cassette\s+(?:tape|soundtrack|ost)|slipmat|turntable|soundtrack|original\s+score|ost|original\s+soundtrack)\b)/i;

// Safe regex boundary: matches standalone apparel, plushies (excluding Plushie Bundle/Edition games), figurines, pins, posters, and goggles-only merch.
const RETAIL_APPAREL_AND_COLLECTIBLE_FALLBACK_RE =
  /\b(?:(?:collectible|mini|stuffed)?\s*plush(?:ie|ies)?(?!\s+(?:bundle|edition|pack|collection)\b)|nendoroid\s+(?:doll|figure|petit|plus|pin)|(?:action|collectible|scale|vinyl|amiibo|pop!)\s+figure|figure\s+only|night\s+vision\s+goggles\s+only|figurine|statue|acrylic\s+stand|standee|keychain|lanyard|t-?shirt|graphic\s+tee|tee\s+shirt|hoodie|apparel|(?:bomber|varsity|denim|fleece|hooded|zip)\s+jacket|tote\s+bag|(?:coffee|ceramic|travel)\s+mug|collectible\s+medallion|desk\s+mat|wall\s+scroll|poster|pin\s+set|(?:enamel|lapel)\s+pin)\b/i;

// Safe regex boundary: matches TCG cards, prepaid gift cards, download-code-only boxes, empty cases/steelbooks, and demo carts on unstructured feeds.
const RETAIL_CARDS_AND_PARTS_FALLBACK_RE =
  /(?:(?:\(|[-–—]\s*|\b(?:contains|with)\s+)\bno\s+game\b|\b(?:blind\s+box|booster\s+box|booster\s+pack|card\s+(?:pack|sleeve)|(?:trading|collectible)\s+card\s+games|trading\s+cards(?:\s+(?:pack|box|set|binder|sleeves?|collection|game))?|trading\s+card\s+(?:pack|packs|box|boxes|set|sets|binder|binders|sleeves?|booster|single|singles|lot|lots)|tcg|gift\s+card|eshop\s+card|digital\s+code\s+only|playstation\s+store|xbox\s+live(?!\s+arcade\b)|manual\s+only|case\s+only|box\s+only|disc\s+only|(?:empty\s+steelbook|steel\s*book\s+only)|insert\s+only|cover\s+art\s+only|(?:box\s*(?:&|and)\s*contents|contents\s+only|art\s+contents)|no\s+game\s+(?:included|cart(?:ridge)?|disc|card|inside)|game\s+not\s+included|demonstration\s+cartridge)\b)/i;

// Safe regex boundary: pre-structured hardware/cheat/SSD/headset/drive safety invariant catching misclassified items even when store metadata labels them `"Game"` or `"-PS5:USED"`.
const PRE_STRUCTURED_HARDWARE_INVARIANT_RE =
  /^\s*(?:ps[1-5]|xbox|xsx|xb1|switch)?\s*controller\s*[-–—]|\b(?:action\s+replay|nvme|solid\s+state\s+drive|external\s+hard\s+drive|hard\s+drive\s+hdd|\bgame\s+drive\b|crkd|hyperkin|nitro\s+deck|connector\s+and\s+stand|model\s+cfi-\d+[a-z0-9]*|arcade\s+fight\s+stick|(?:wireless\s+)?guitar\s+controller(?!\s+bundle\b)|controller\s*\(\s*3rd\s*\)|dual\s*sense(?:\s+edge)?|stick\s+module|headsets?|drums?\s+only|(?:rechargeable\s+)?battery\s+pack|scalable\s+video\s+switch|storage\s+case\s+outer\s+box|night\s+vision\s+goggles\s+only|commemorative\s+slipcase|restoration\s+kit|transcoder|(?:playstation\s*(?:\d+|vita(?:\s+\d+)?)|ps[1-5]|xbox(?:\s+(?:one|series\s*[xs]|360))?|xb1|xsx|nintendo\s+(?:switch(?:\s*2)?|wii\s*u?|3ds)|gamecube)\s+consoles?)\b/i;

// Safe regex boundary: unplayable code/server-shut-down/DLC-only disc boxes flagged in Game Over / storefront titles even when categorized under `-PS4:USED` / `-XB1:USED`.
const PRE_STRUCTURED_UNPLAYABLE_INVARIANT_RE =
  /\b(?:no\s+longer\s+playable|collectible\s+purposes\s+only|activation\s+code\s+required\s*[-–—]\s*not\s+included|\bgame\s+is\s+dlc\b)\b/i;

// Safe regex boundary: structured product-type taxonomy terms (guides, board games, figures) that safely indicate non-games in `productType` / `Product Type` without false-matching storefront genre tags.
const STRUCTURED_NON_GAME_PRODUCT_TYPE_ONLY_RE =
  /\b(?:guides?|board\s*games?|figures?)\b/i;

function isHardwareOrAccessoryTitleFallback(text: string): boolean {
  return (
    RETAIL_CONSOLE_HARDWARE_FALLBACK_RE.test(text) ||
    RETAIL_CONTROLLER_PERIPHERAL_FALLBACK_RE.test(text) ||
    RETAIL_STORAGE_CABLE_CASE_FALLBACK_RE.test(text) ||
    RETAIL_PRINT_AND_AUDIO_FALLBACK_RE.test(text) ||
    RETAIL_APPAREL_AND_COLLECTIBLE_FALLBACK_RE.test(text) ||
    RETAIL_CARDS_AND_PARTS_FALLBACK_RE.test(text)
  );
}

// Safe regex boundary: matches multi-box mega packs and explicit non-edition retail bundle labels.
const STOREFRONT_MULTI_BOX_BUNDLE_RE =
  /(?:\b(?:series\s+\d+(?:\s+\S+){0,6}|pre-?order)\s+mega\s+pack\b|\b(?:mega|collector(?:'s)?|ce|ultra\s+collector(?:'s)?|ultimate|complete)\s+bundle\b(?!\s+edition)|\b(?:collection|volume\s+\d+\s*(?:[-–—]|&|and)\s*(?:volume\s+)?\d+)\b.*\bbundle\b(?!\s+edition))/i;

// Safe regex boundary: matches incomplete/loose physical media listings (`disc only`, `steelbook only`, bare `no game` tag, etc.) across titles, categories, and tags.
const INCOMPLETE_LOOSE_RE =
  /^\s*no\s+game\s*$|\b(?:disc\s+only|cart(?:ridge)?\s+only|card\s+only|case\s+only|manual\s+only|box\s+only|insert\s+only|cover\s+art\s+only|empty\s+steelbook|steel\s*book\s+only|game\s+not\s+included|loose\s+(?:disc|cart(?:ridge)?|card|copy|game))\b|(?:\(|[-–—]\s*)\bloose\s*(?:[)\]]|$)|(?:(?:\(|[-–—]\s*|\b(?:contains|with)\s+)\bno\s+game\b|\bno\s+game\s+(?:included|cart(?:ridge)?|disc|card|inside)\b)/i;

// Safe regex boundary: matches explicit non-game hardware/merchandise/PC `product_type` taxonomy strings from Shopify/WooCommerce (preserving PC Engine and leaving ambiguous tag words to STRUCTURED_NON_GAME_PRODUCT_TYPE_ONLY_RE).
const HARDWARE_PRODUCT_TYPE_RE =
  /\b(?:hardware|consoles?|video\s+switch|storage\s+case|(?<!air\s+traffic\s+|traffic\s+)controllers?|gamepads?|headsets?|cables?|adapters?|cameras?|bags?|cases?|accessor(?:y|ies)|supplies|repair\s+parts|batteries|books?|comics?|publications?|apparel|merch(?:andise)?|soundtracks?|vinyl|2xlp|3xlp|lp\s+vinyl|cassettes?|turntable|slipmats?|art\s*prints?|posters?|lapel\s+pins?|t-?shirts?|shirts?|hoodies?|plush(?:ies?)?|action\s*(?:&\s*toy\s*)?figures?|figurines?|statues?|card\s+games?|trading\s+cards?|tcg|test\s+equipment|equipment|travel\s+bag|keychains?|desk\s+mats?|standees?|toys?|pc\s*games?|\bpc\b(?!\s*engine\b))\b/i;

// Safe regex boundary: validates positive tracked-console/game `product_type` or tag tokens from storefront catalogs (excludes standalone PC keys and `Video/HDMI/KVM Switch`).
const POSITIVE_GAME_PRODUCT_TYPE_RE =
  /\b(?:nintendo\s+switch(?:\s*2)?|(?<!video\s+|hdmi\s+|av\s+|kvm\s+|network\s+|ethernet\s+)switch(?:\s*2)?|nsw2?|playstation\s*[1-5]?|ps[1-5]|psp|psv|ps\s*vita|psvr2?|xbox(?:\s*(?:one|series\s*[xs]|360))?|xb1|xsx|x360|wii(?:\s*u)?|3ds|nds|\bds\b|gba|gbc|gb|snes|super\s+nintendo|nes|n64|gamecube|gcn|genesis|mega\s*drive|dreamcast|saturn|atari|turbografx|pc\s*engine(?:\s*cd)?|master\s+system|game\s*gear|sega\s*cd|32x|lynx|jaguar|3do|evercade|neo\s*geo|(?:video\s*)?games?|software|physical\s+(?:edition|release|media|games?|cart(?:ridge)?|disc)|(?:standard|limited|collector'?s?|deluxe|special|retro|classic|steelbook|import|ultimate)\s+editions?|box\s+sets?|bundles?|pre-?orders?|classic\s+(?:sony|microsoft|nintendo)\s+games)\b/i;

/**
 * Checks whether a structured `productType` / `Product Type` field names a non-game category,
 * keeping ambiguous genre words (`guides`, `board games`, `figures`) scoped away from tag checks.
 */
export function hasStructuredHardwareProductType(text: string): boolean {
  return (
    HARDWARE_PRODUCT_TYPE_RE.test(text) ||
    STRUCTURED_NON_GAME_PRODUCT_TYPE_ONLY_RE.test(text)
  );
}

// Safe regex boundary: matches explicit storefront taxonomy tokens specifically indicating a game (excluding negative `"no game"` tags).
const EXPLICIT_GAME_TAXONOMY_RE =
  /(?<!\bno\s+)\b(?:(?:video\s*)?games?|game|software|all\s+new\s+software|classic\s+(?:sony|microsoft|nintendo)\s+games)\b/i;

// Safe regex boundary: matches Game Over Videogames Shopify `product_type` prefixes (`-XB1:HW`, `-XB1:ACC`, `-XB1:USED`, `-XB1:NEW`).
const GAME_OVER_PRODUCT_TYPE_RE =
  /^-[A-Z0-9]+\s*:\s*(HW|HARDWARE|ACC|ACCESSOR(?:Y|IES)|SUPPL(?:Y|IES)|USED|NEW|GAMES?|CIB)\b/i;

// Safe regex boundary: matches WooCommerce/PNP store-supplies or repair-parts categories.
const SUPPLIES_CATEGORY_RE =
  /\b(?:store\s+supplies|repair\s+parts|batteries\/repair\s+parts)\b/i;

// Safe regex boundary: matches WooCommerce/PNP explicit accessory/hardware/guide/figure categories when not paired with game categories.
const ACCESSORY_CATEGORY_RE =
  /\b(?:accessor(?:y|ies)|hardware|consoles?|controllers?|cables?|adapters?|books\s+and\s+guides|new\s+guides|board\s+games|toys\s+and\s+collectibles|figures?)\b/i;

// Safe regex boundary: detects explicit PC Steam Key / download-code tags in Shopify product tags (without matching bare `STEAM` game titles like Code Name STEAM).
const EXPLICIT_PC_OR_DIGITAL_TAG_RE =
  /^(?:pc\s+game|steam\s+key|pc\s*[-–—]\s*steam\s+key)$/i;

// Safe regex boundary: detects unambiguous retail non-game hardware/controller/headset/drive/figure Shopify tags even when stores also tag `'Video Games'` or `'3DS Games'`.
const RETAIL_HARD_NON_GAME_TAG_RE =
  /^(?:consoles?|controllers?|gamepads?(?:\s*&\s*standard\s+controllers)?|(?:gaming\s+|wireless\s+|wired\s+)?headsets?|external\s+hard\s+drives?|game\s+drives?|battery\s+packs?|video\s+switch|video\s+game\s+accessory|accessories|preorder\s+figures?|figures?|cases?\s*&\s+storage|accessory\s+kits?|guitars?)$/i;

// Safe regex boundary: matches closed toy-line product markers (`amiibo`, Skylanders figure subtypes, Starlink packs).
const STANDALONE_TOY_PRODUCT_REGEX =
  /\b(amiibo|skylanders?\s+(?:trap|creation\s+crystal|sensei|superchargers?\s+vehicle|giants?\s+figure|swap\s+force\s+figure)|starlink\s*:?\s*(?:battle\s+for\s+atlas\s*)?(?:weapon|starship|ship|pilot)\s+pack)\b/i;

// Safe regex boundary: detects retail game+toy retail bundle packaging (`Starter Pack`, `Game + amiibo`, etc.).
export const GAME_WITH_TOY_BUNDLE_REGEX =
  /\b(starter\s+pack|game\s*(?:&|and|\+)\s*amiibo|bundle|collector'?s\s+edition|limited\s+edition)\b/i;

// Regex required because database-only feeds (SerialStation, PS5DB, LGN) and raw VGP listings lack structured edition/noise fields.
// Safe regex boundary: pre-linking non-DAT feed filter discarding raw demo, kiosk, budget-reprint, and code-in-a-box strings before IGDB/catalog resolution.
const NOISE_EDITION_RE =
  /^(?:(?:playstation\s+)?essentials|platinum|the\s+best|budget|demo|trial|beta|alpha)$|\b(?:playstation\s+hits|greatest\s+hits|playstation\s+essentials|platinum\s+hits|best\s+hits|bighit(?:\s+series)?|nintendo\s+selects|player'?s?\s+choice|value\s+selection|welcome\s+price|kiosk(?:\s+(?:demo|disc))?|demo\s*(?:disc|version|edition)|trial\s*(?:disc|version|edition)|beta\s*(?:test|version|build)|alpha\s*(?:test|version|build)|promo(?:tional)?(?:\s+(?:copy|disc))?|press\s*(?:kit|disc)|review\s*(?:copy|disc)|not\s+for\s+resale|nfr|prototype|code[\s-]+in[\s-]+(?:a[\s-]+)?box|ciab)\b/i;

// Safe regex boundary: closed non-retail/reprint tag inside brackets `[...]` / `(...)` where feeds inline edition flags into titles instead of structured tags.
const BRACKET_NOISE_TAG_RE =
  /[([][^)\]]*\b(?:beta|proto|prototype|demo|kiosk|sample|taikenban|trial(?:\s+(?:version|edition|disc))?|promo(?:tional)?|nfr|not\s+for\s+resale|press\s*(?:kit|disc)|review\s*(?:copy|disc)|playstation\s+hits|greatest\s+hits|playstation\s+essentials|essentials|platinum(?:\s+hits)?|the\s+best|best\s+hits|bighit(?:\s+series)?|nintendo\s+selects|player'?s?\s+choice|value\s+selection|welcome\s+price)\b[^)\]]*[)\]]/i;

// Safe regex boundary: trailing delimited budget-reprint label suffixes when unstructured feeds embed print-line notes after the title.
const TRAILING_BUDGET_REPRINT_RE =
  /(?:\s*[:\-–—]\s*|\s+)(?:playstation\s+hits|greatest\s+hits|playstation\s+essentials|platinum\s+hits|best\s+hits|the\s+best|bighit\s+series|nintendo\s+selects|player'?s?\s+choice|value\s+selection|welcome\s+price)$/i;

const PLAYSTATION_PLATFORMS = new Set([29, 30, 31, 32, 33, 34, 35]);

// Safe regex boundary: PlayStation reprint/demo suffixes anchored behind delimiters so real anthology titles (`...: Classics`) never match.
const TRAILING_PS_REPRINT_RE =
  /\s*[:\-–—]\s*(?:platinum|(?:playstation\s+)?essentials|demo(?:\s+disc)?|trial(?:\s+disc)?|not\s+for\s+resale|nfr|promo(?:tional)?|press\s*kit|review\s*copy)$/i;

// Regex fallback required because Game Over / PNP / VGP sometimes label code-only boxes or Steam keys under generic Game taxonomies.
// Safe regex boundary: matches explicit non-game voucher/PC-key/merch/demo phrases even when stores apply a generic game category.
const EXPLICIT_NON_GAME_TITLE_RE =
  /\b(?:playable\s+demo|demo\s+disc|trial\s+(?:edition|version|disc)|kiosk\s+(?:demo|disc)|not\s+for\s+resale|digital\s+(?:download\s+)?code|gift\s+card|eshop\s+card|voucher\s+only|download\s+only|code[\s-]+in[\s-]+(?:a[\s-]+)?box|season\s+pass\s+only|soundtrack\s+(?:cd|vinyl|lp|only)|art\s*book\s+only|strategy\s+guide|steam\s+key|game\s+is\s+(?:dlc|(?:a\s+)?download\s+code(?:\s+only)?))\b/i;

// Safe regex boundary: detects budget-reprint labels in structured Shopify/WooCommerce tags and categories.
const STRUCTURED_BUDGET_REPRINT_RE =
  /\b(?:playstation\s+hits|greatest\s+hits|playstation\s+essentials|platinum\s+hits|nintendo\s+selects|player'?s?\s+choice|value\s+selection)\b/i;

// Safe regex boundary: extracts structured region import markers (`European Import`, `PEGI`) from Shopify tags and PNP Manufacturer strings.
const STRUCTURED_EUROPE_REGION_RE =
  /\b(?:european\s+import|eu\s+import|uk\s+import|pal\s+import|pegi)\b/i;
// Safe regex boundary: extracts structured Japan region import markers (including compound `JP or AS Import` Manufacturer labels).
const STRUCTURED_JAPAN_REGION_RE =
  /\b(?:japanese\s+import|japan\s+import|jp\s+import|jpim|(?:jp|japan(?:ese)?)\s+or\s+as(?:ian?)?\s+import)\b/i;
// Safe regex boundary: extracts structured Asia-English region import markers (`AS Import`, `Asian English`, `MSE`) from store metadata.
const STRUCTURED_ASIA_REGION_RE =
  /\b(?:asian?\s+import|as\s+import|asian?\s+english(?:\s+import)?|mse)\b/i;
// Safe regex boundary: matches closed exact `"USA"` / `"ESRB"` store tag tokens.
const STRUCTURED_USA_REGION_RE = /^(?:usa|us|esrb)$/i;

// Title region regexes run only as fallback when structured store tags/manufacturer omit region metadata (e.g. Game Over / VGP titles).
// Safe regex boundary: extracts closed Europe/PAL import region markers embedded inside raw product titles.
const FALLBACK_EUROPE_TITLE_RE =
  /\b(PAL(?:\s+IMPORT)?|PEGI|UK(?:\s+IMPORT)?|EUR(?:OPE)?(?:\s+IMPORT)?|EU\s+IMPORT)\b|\(\s*EU\s*\)/i;
// Safe regex boundary: extracts closed Japan import region markers embedded inside raw product titles (including Game Over typo `IMPOROT`).
const FALLBACK_JAPAN_TITLE_RE =
  /\b(JPN(?:\s+IMPORO?T)?|JPIM|JAPAN(?:\s+IMPORO?T)?|JAPANESE\s+IMPORO?T|JP\s+IMPORO?T)\b|\(\s*JP\s*\)/i;
// Safe regex boundary: extracts closed Asia-English import region markers embedded inside raw product titles.
const FALLBACK_ASIA_TITLE_RE =
  /\b(ASIA(?:N)?(?:\s+ENGLISH)?(?:\s+IMPORT)?|MSE)\b|\(\s*Asia\s*\)/i;

// Safe regex boundary: strips ambiguous multi-edition choice wrappers (`Standard or Deluxe Edition`, `(Standard or Launch)`, `Standard and Yara Edition`).
const AMBIGUOUS_CHOICE_PAREN_RE =
  /\s*[([](?:\s*Standard\s+(?:or|&|and)\s+[A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}(?:\s+Edition)?\s*)[)\]]/gi;
// Safe regex boundary: strips trailing delimited multi-edition choice clauses (`- Standard or Deluxe Edition`, `- Standard and Yara Edition`).
const AMBIGUOUS_CHOICE_TRAILING_RE =
  /\s*(?:[,:\-–—]\s*)?\bStandard\s+(?:or|&|and)\s+[A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,3}\s+Edition\b(?=\s*(?:[-–—,[(+]|$))/gi;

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
  // Safe regex boundary: strips parenthesized/unparenthesized regional import or indirect qualifiers from PNP Manufacturer labels while collapsing whitespace.
  cleaned = cleaned
    .replace(
      /\s*\(\s*(?:indirect|(?:(?:eu|european?|uk|pal|jp|jpn|japan(?:ese)?|as|asia(?:n)?|us|usa)(?:\s+(?:or|\/|&)\s+(?:eu|european?|uk|pal|jp|jpn|japan(?:ese)?|as|asia(?:n)?|us|usa))*\s+)?import)\s*\)\s*$/i,
      '',
    )
    .replace(
      /\s+(?:(?:eu|european?|uk|pal|jp|jpn|japan(?:ese)?|as|asia(?:n)?|us|usa)(?:\s+(?:or|\/|&)\s+(?:eu|european?|uk|pal|jp|jpn|japan(?:ese)?|as|asia(?:n)?|us|usa))*\s+)?import\s*$/i,
      '',
    )
    .replace(/\s+/g, ' ')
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
  // Safe regex boundary: distinguishes hardware consoles, video switches, and storage drives from accessories/merch in structured taxonomy strings.
  if (
    /\b(?:consoles?|systems?|hardware|nvme|solid\s+state\s+drive|external\s+hard\s+drive|hard\s+drive\s+hdd|game\s+drive|video\s+switch)\b/i.test(
      text,
    )
  ) {
    return 'hardware';
  }
  // Safe regex boundary: distinguishes merch/print/audio/guides/board-games/apparel from controller/cable accessories.
  if (
    /\b(?:books?|comics?|guides?|board\s*games?|apparel|shirts?|t-?shirts?|hoodies?|vinyl|2xlp|3xlp|soundtracks?|art\s*prints?|posters?|pins?|plush(?:ies?)?|figures?|figurines?|statues?|trading\s+cards?|card\s+games?|tcg|storage\s+case|slipcase|slipcover|merch(?:andise)?)\b/i.test(
      text,
    )
  ) {
    return 'merch';
  }
  return 'accessory';
}

// Safe regex boundary: closed unambiguous title-level import/region parentheticals (`(European Import)`, `(EU)`, `(JP)`, `[PAL Import]`) strong enough to override J&L's boilerplate `USA` storefront tag.
const EXPLICIT_TITLE_IMPORT_EUROPE_RE =
  /\b(?:european\s+import|eu\s+import|uk\s+import|pal\s+import)\b|\(\s*(?:eu|pal|europe|uk)\s*\)|\[[^\]]*\b(?:pal|eu|europe)\b[^\]]*\]/i;
// Safe regex boundary: closed unambiguous title-level Japan import markers (including Game Over typo `IMPOROT`) strong enough to override boilerplate `USA` tags.
const EXPLICIT_TITLE_IMPORT_JAPAN_RE =
  /\b(?:japanese\s+imporo?t|japan\s+imporo?t|jp\s+imporo?t|jpim)\b|\(\s*(?:jp|jpn|japan)\s*\)|\[[^\]]*\b(?:jpn?|japan)\b[^\]]*\]/i;
// Safe regex boundary: closed unambiguous title-level Asia-English import and Play-Asia Play Exclusives markers strong enough to override boilerplate `USA` tags.
const EXPLICIT_TITLE_IMPORT_ASIA_RE =
  /\b(?:asian?\s+import|asian?\s+english(?:\s+import)?|mse)\b|\(\s*asia\s*\)|\[[^\]]*(?:\basia(?:n)?\b|\bplay\s+exclusives?\b)[^\]]*\]/i;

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
  }

  // Explicit parenthesized/import markers in titles override boilerplate store `USA` tags.
  if (EXPLICIT_TITLE_IMPORT_EUROPE_RE.test(rawTitle)) {
    return { region: 'Europe', regionBasis: 'regex_fallback' };
  }
  if (EXPLICIT_TITLE_IMPORT_JAPAN_RE.test(rawTitle)) {
    return { region: 'Japan', regionBasis: 'regex_fallback' };
  }
  if (EXPLICIT_TITLE_IMPORT_ASIA_RE.test(rawTitle)) {
    return { region: 'Asia', regionBasis: 'regex_fallback' };
  }

  if (tagsList.some((t) => STRUCTURED_USA_REGION_RE.test(t))) {
    return { region: 'USA', regionBasis: 'structured' };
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

  // 2. Multi-box / incomplete / hardware / PC-key safety invariants (apply regardless of structured game labels)
  if (STOREFRONT_MULTI_BOX_BUNDLE_RE.test(rawTitle)) {
    return build(
      'multi_box_bundle',
      false,
      'regex_fallback',
      'multi_box_bundle_title',
    );
  }
  if (
    INCOMPLETE_LOOSE_RE.test(rawTitle) ||
    tagsList.some((t) => INCOMPLETE_LOOSE_RE.test(t))
  ) {
    return build(
      'incomplete_loose',
      false,
      tagsList.some((t) => INCOMPLETE_LOOSE_RE.test(t))
        ? 'structured'
        : 'regex_fallback',
      'incomplete_loose_title',
    );
  }
  if (EXPLICIT_NON_GAME_TITLE_RE.test(rawTitle)) {
    return build('merch', false, 'regex_fallback', 'explicit_non_game_title');
  }
  if (PRE_STRUCTURED_UNPLAYABLE_INVARIANT_RE.test(rawTitle)) {
    return build(
      'incomplete_loose',
      false,
      'regex_fallback',
      'unplayable_listing_invariant',
    );
  }
  const returnGameOrInvariant = (
    decisionBasis: ClassificationDecisionBasis,
    reason: string,
  ): StorefrontClassificationResult => {
    if (PRE_STRUCTURED_HARDWARE_INVARIANT_RE.test(rawTitle)) {
      return build(
        classifyHardwareKind(rawTitle),
        false,
        'regex_fallback',
        'pre_structured_hardware_invariant',
      );
    }
    return build('game', true, decisionBasis, reason);
  };

  if (tagsList.some((t) => EXPLICIT_PC_OR_DIGITAL_TAG_RE.test(t))) {
    return build('merch', false, 'structured', 'shopify_pc_game_tag');
  }
  const normalizedStore = (input.store || '').trim().toLowerCase();
  const isBoutiqueStore = STOREFRONT_BOUTIQUE_PUBLISHERS.has(normalizedStore);
  if (
    !isBoutiqueStore &&
    tagsList.some((t) => RETAIL_HARD_NON_GAME_TAG_RE.test(t))
  ) {
    return build(
      classifyHardwareKind(cleanTags),
      false,
      'structured',
      'shopify_hard_non_game_tag',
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
      return returnGameOrInvariant('structured', 'woo_attr_product_type_game');
    }
    if (hasStructuredHardwareProductType(pnpProdType)) {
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
      return returnGameOrInvariant('structured', 'woo_category_games');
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
      return returnGameOrInvariant('structured', 'shopify_gameover_game');
    }
  }

  // 5. General Shopify `product_type` + `tags` (LRG, J&L Game, VGP, boutique feeds)
  if (cleanType) {
    if (hasStructuredHardwareProductType(cleanType)) {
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
      return returnGameOrInvariant('structured', 'shopify_explicit_game_type');
    }
  }

  // Structured non-game tag check when `product_type` is empty or generic console name (e.g. VGP "PS4")
  if (tagsList.length > 0) {
    const hasExplicitNonGameTag = tagsList.some(
      (t) =>
        HARDWARE_PRODUCT_TYPE_RE.test(t) &&
        // Safe regex boundary: excludes edition/format tags (`Collector's Edition`) and boutique `Accessories` tags (e.g. iam8bit manifold releases).
        !/\bedition\b/i.test(t) &&
        !(isBoutiqueStore && /^accessor(?:y|ies)$/i.test(t)),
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

  // Safe regex boundary: strips Game Over clerk inventory/disclaimer suffixes (`- Complete in Box with ...`, `- Includes ...`) + merch add-ons before fallback word check.
  const titleWithoutMerchAddons = stripMerchAddonSuffix(
    rawTitle
      .replace(
        /\s*[-–—]\s*(?:complete(?:\s+in\s+(?:[\w'-]+\s+){0,3}(?:box|case))?\s+with\b|includes\s+(?:both\b|big\s+box|steel\s*book|limited\s+edition\s+gwent|game\b|\d+\s+figures?|season\s+one)).*$/i,
        '',
      )
      .trim(),
  );
  const fallbackProbe = `${titleWithoutMerchAddons} ${cleanType}`.trim();
  if (isHardwareOrAccessoryTitleFallback(fallbackProbe)) {
    return build(
      classifyHardwareKind(fallbackProbe),
      false,
      'regex_fallback',
      'hardware_or_accessory_title_regex',
    );
  }

  return returnGameOrInvariant('regex_fallback', 'title_regex_fallback_game');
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
  if (hasStructuredHardwareProductType(cleanType)) return false;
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
    EXPLICIT_NON_GAME_TITLE_RE.test(title) ||
    PRE_STRUCTURED_UNPLAYABLE_INVARIANT_RE.test(title)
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

/**
 * Cleans a raw retail or boutique product title in one pass without repeating
 * nested boutique/LGN/store-framing peels.
 */
export function cleanStorefrontTitle(rawTitle: string): {
  cleanTitle: string;
  hadAmbiguousChoice: boolean;
} {
  if (!rawTitle) return { cleanTitle: '', hadAmbiguousChoice: false };
  const decoded = normalizeTypography(decodeHtmlEntities(rawTitle)).trim();
  if (!decoded) return { cleanTitle: '', hadAmbiguousChoice: false };
  const framed = stripStructuralStoreFraming(decoded, {
    stripAllBrackets: false,
  });
  const choiceRes = stripAmbiguousChoiceEdition(framed);
  const cleanTitle = choiceRes.hadAmbiguousChoice
    ? stripStructuralStoreFraming(choiceRes.title, { stripAllBrackets: false })
    : choiceRes.title;
  return {
    cleanTitle,
    hadAmbiguousChoice: choiceRes.hadAmbiguousChoice,
  };
}

export interface StorefrontCanonicalCandidateInput extends Omit<
  StorefrontProductInput,
  'title'
> {
  platformId: number | null | undefined;
  rawTitle: string;
  displayTitle?: string | null;
  source: 'retail_catalog' | 'lgn';
  barcode?: string | null;
  defaultRegion?: string;
}

export interface StorefrontCanonicalCandidate {
  platform_id: number;
  raw_title: string;
  normalized_title: string;
  baseNormalizedTitle: string;
  region: string;
  variants: string | null;
  explicitEdition: boolean;
  barcode: string | null;
  publisher: string | null;
  source: 'retail_catalog' | 'lgn';
  classification: StorefrontClassificationResult;
}

// Safe regex boundary: closed placeholder edition names (`Standard`, `Regular Edition`, `Physical Edition`) ignored when normalizing `variants`.
const PLACEHOLDER_EDITION_VARIANT_RE =
  /^(?:(?:standard|regular|physical)(?:\s+edition)?)$/i;

/**
 * Unified canonical-release builder for retail back-catalog snapshots, LGN feeds,
 * boutique storefronts, and live Worker storefront crons. Enforces classification,
 * noise gating, edition/choice normalization, region fallback, and publisher rules.
 */
export function buildStorefrontCanonicalCandidate(
  input: StorefrontCanonicalCandidateInput,
): StorefrontCanonicalCandidate | null {
  const platformId = input.platformId;
  if (!platformId || !Number.isFinite(platformId) || platformId <= 0) {
    return null;
  }

  const rawTitle = (input.rawTitle || '').trim();
  if (!rawTitle) return null;

  const { hadAmbiguousChoice: rawChoice, cleanTitle: cleanedFromDisplay } =
    cleanStorefrontTitle(input.displayTitle || rawTitle);
  const hadAmbiguousChoice =
    rawChoice || stripAmbiguousChoiceEdition(rawTitle).hadAmbiguousChoice;

  if (!cleanedFromDisplay) return null;

  const extracted = extractPhysicalEditionForVariant(cleanedFromDisplay);
  const explicitFallbackEdition = input.edition?.trim() || null;
  const normalizedFallbackEdition =
    explicitFallbackEdition &&
    !PLACEHOLDER_EDITION_VARIANT_RE.test(explicitFallbackEdition)
      ? explicitFallbackEdition
      : null;
  const variants =
    input.source === 'lgn'
      ? null
      : hadAmbiguousChoice
        ? null
        : extracted.edition || normalizedFallbackEdition || null;

  const classified = classifyStorefrontProduct({
    store: input.store,
    title: rawTitle,
    platformId,
    platform: input.platform,
    productType: input.productType,
    tags: input.tags,
    categories: input.categories,
    attributes: input.attributes,
    condition: input.condition,
    edition: variants,
    manufacturer: input.manufacturer,
    categoryHint: input.categoryHint,
    regionHint: input.regionHint,
  });

  if (!classified.isPhysicalGame || classified.isBudgetReprint) {
    return null;
  }

  if (isCanonicalNoiseTitle(cleanedFromDisplay, platformId, variants)) {
    return null;
  }

  const normTitle = normalizeTitleForMatching(cleanedFromDisplay);
  if (!normTitle) return null;

  const baseNorm =
    normalizeTitleForMatching(extracted.baseTitle || cleanedFromDisplay) ||
    normTitle;

  const region =
    (classified.region || '').trim() ||
    (input.defaultRegion || (input.source === 'lgn' ? 'Asia' : 'USA')).trim();

  return {
    platform_id: platformId,
    raw_title: cleanedFromDisplay,
    normalized_title: normTitle,
    baseNormalizedTitle: baseNorm,
    region,
    variants,
    explicitEdition: Boolean(variants),
    barcode: input.barcode?.trim() || null,
    publisher: input.source === 'lgn' ? null : classified.publisher,
    source: input.source,
    classification: classified,
  };
}
