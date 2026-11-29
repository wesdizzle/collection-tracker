/**
 * WORKER-SAFE MAME NEO GEO AES SOFTWARE LIST PARSER
 *
 * Pure parser for MAME's public CC0 `hash/neogeo.xml` software list, extracting
 * official licensed home-console Neo Geo AES cartridges (`platform_id = 9`, `source = 'mame'`).
 * Safe for execution in both Cloudflare Worker cron isolates and Node scripts.
 */

import { type CanonicalRelease } from './canonical_releases.js';
import { normalizeTitleForMatching } from './title_matching.js';

export const MAME_NEOGEO_XML_URL =
  'https://raw.githubusercontent.com/mamedev/mame/master/hash/neogeo.xml';

// Safe regex boundary: matches MAME's standardized software-list dump classification tags
// in `<description>` (e.g. `(Proto)`, `(Hack)`, `(Bootleg)`, `(Homebrew)`), not storefront copy.
const EXCLUDED_SOFTWARE_REGEX =
  /\b(bootleg|prototype|proto|hack|homebrew|demo|unlicensed|sample|kiosk|test)\b/i;

function decodeXmlEntities(text: string): string {
  // Safe regex boundary: decodes standard XML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&#39;`) from MAME hash XML.
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'");
}

function detectNeoGeoRegion(desc: string): string {
  // Safe regex boundary: extracts standardized parenthetical region qualifiers from MAME `<description>`.
  if (/\((?:[^)]*\b)?japan\b/i.test(desc)) return 'Japan';
  if (/\((?:[^)]*\b)?(?:us|usa)\b/i.test(desc)) return 'USA';
  if (/\((?:[^)]*\b)?europe\b/i.test(desc)) return 'Europe';
  return 'USA, Japan';
}

function cleanMameNeoGeoTitle(desc: string): string {
  // Safe regex boundary: strips MAME structured parenthetical metadata blocks (`NGM`/`NGH`/`Ver.`/`Set`).
  return desc
    .replace(/\s*\([^)]*(?:NGM|NGH|MVS|AES)[^)]*\)\s*/gi, ' ')
    .replace(/\s*\((?:Ver\.?[^)]*|Set\s*\d+|Alt)\)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses MAME `hash/neogeo.xml` content and extracts verified official Neo Geo AES
 * home cartridge releases (skipping clones, bootlegs, prototypes, and MVS-only software).
 */
export function parseMameNeoGeoXml(xml: string): CanonicalRelease[] {
  if (!xml || !xml.trim()) return [];
  const results: CanonicalRelease[] = [];
  const seenKeys = new Set<string>();

  // Safe regex boundary: scans flat MAME `<software>...</software>` XML entries sequentially.
  const softwareRegex = /<software\s+([^>]*)>([\s\S]*?)<\/software>/gi;
  let match: RegExpExecArray | null;
  while ((match = softwareRegex.exec(xml)) !== null) {
    const attrs = match[1] || '';
    const body = match[2] || '';

    // Safe regex boundary: rejects MAME clone entries (`cloneof=`) and unsupported software (`supported="no"`).
    if (/\bcloneof\s*=/i.test(attrs) || /\bsupported\s*=\s*"no"/i.test(attrs)) {
      continue;
    }

    // Safe regex boundary: extracts `<description>` element inside MAME `<software>` XML node.
    const descMatch = body.match(/<description>([\s\S]*?)<\/description>/i);
    if (!descMatch) continue;
    const rawDesc = decodeXmlEntities(descMatch[1]).trim();
    if (!rawDesc || EXCLUDED_SOFTWARE_REGEX.test(rawDesc)) {
      continue;
    }

    // Safe regex boundary: extracts MAME `<sharedfeat name="release">` attribute value.
    const releaseFeatMatch = body.match(
      /<sharedfeat\s+name="release"\s+value="([^"]*)"/i,
    );
    // Safe regex boundary: extracts MAME `<info name="serial">` NGH hardware serial attribute.
    const serialInfoMatch = body.match(
      /<info\s+name="serial"\s+value="([^"]*)"/i,
    );
    const releaseFeat = releaseFeatMatch?.[1] || '';
    const serialVal = serialInfoMatch?.[1]
      ? decodeXmlEntities(serialInfoMatch[1]).trim()
      : '';

    // Safe regex boundary: verifies Neo Geo AES home console hardware via `AES` flag or `NGH-` serial prefix.
    const hasAesRelease =
      /\bAES\b/i.test(releaseFeat) ||
      /\bNGH-/i.test(serialVal) ||
      /\(AES\)/i.test(serialVal) ||
      /\bNGH-/i.test(rawDesc);
    if (!hasAesRelease) {
      continue;
    }

    // Safe regex boundary: parses fixed SNK Neo Geo hardware serial format `NGH-###[A]` from MAME info/description.
    const nghMatch =
      serialVal.match(/\b(NGH-\d+[A-Z]?)\b/i) ||
      rawDesc.match(/\b(NGH-\d+[A-Z]?)\b/i);
    const serialCode = nghMatch ? nghMatch[1].toUpperCase() : serialVal || null;

    const rawTitle = cleanMameNeoGeoTitle(rawDesc);
    const normTitle = normalizeTitleForMatching(rawTitle);
    if (!rawTitle || !normTitle) continue;

    const region = detectNeoGeoRegion(rawDesc);
    const dedupKey = `${normTitle}::${region}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    // Safe regex boundary: extracts `<publisher>` XML element inside MAME `<software>` node.
    const pubMatch = body.match(/<publisher>([\s\S]*?)<\/publisher>/i);
    const publisher = pubMatch
      ? decodeXmlEntities(pubMatch[1]).trim() || null
      : null;

    results.push({
      platform_id: 9,
      raw_title: rawTitle,
      normalized_title: normTitle,
      region,
      variants: null,
      rom_name: null,
      rom_crc: null,
      serial_code: serialCode,
      barcode: null,
      publisher,
      source: 'mame',
    });
  }

  return results;
}
