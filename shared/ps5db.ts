/**
 * COMMUNITY PS5 PHYSICAL DATABASE (PS5DB) SHARED PARSER
 *
 * Pure CSV parser for the community-maintained PlayStation 5 physical release
 * Google Sheet (`platform_id = 35`, `source = 'ps5db'`), safe for both Cloudflare
 * Workers and Node CLI scripts.
 */

import {
  CanonicalRelease,
  isCanonicalNoiseTitle,
} from './canonical_releases.js';
import { parseCsvRows } from './switch_revisions.js';
import {
  extractPhysicalEditionForVariant,
  normalizeTitleForMatching,
} from './title_matching.js';

export const PS5DB_CSV_URL =
  'https://docs.google.com/spreadsheets/d/1LNoL9HTVyLutj9T_bWNM54qkyrPGV1tSkiTBJAus-cE/export?format=csv';

// Safe regex boundary: rejects explicit PS5DB placeholder strings (`-`, `n/a`, `tbd`, `?`).
const NON_VALUE_REGEX = /^(?:-|n\/a|none|no|false|unknown|tbd|\?)$/i;

function isPresentCell(value: string | undefined): boolean {
  const trimmed = (value || '').trim();
  return Boolean(trimmed) && !NON_VALUE_REGEX.test(trimmed);
}

/**
 * Parses PS5DB CSV content into deduplicated PlayStation 5 CanonicalRelease rows.
 */
export function parsePs5DbCsv(csv: string): CanonicalRelease[] {
  if (!csv || !csv.trim()) return [];
  const rows = parseCsvRows(csv);
  if (rows.length < 2) return [];

  let headerIdx = -1;
  let titleCol = -1;
  let gamePubCol = -1;
  let physPubCol = -1;
  let limitedCol = -1;
  let esrbCol = -1;
  let pegiCol = -1;

  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const lower = rows[i].map((c) => c.trim().toLowerCase());
    const tCol = lower.findIndex((c) => c === 'title' || c === 'game');
    if (tCol >= 0) {
      headerIdx = i;
      titleCol = tCol;
      physPubCol = lower.findIndex((c) => c === 'physical publisher');
      gamePubCol = lower.findIndex(
        (c) => c === 'game publisher' || c === 'publisher',
      );
      limitedCol = lower.findIndex(
        (c) => c === 'limited' || c === 'limited print',
      );
      esrbCol = lower.findIndex((c) => c.includes('esrb'));
      pegiCol = lower.findIndex((c) => c.includes('pegi'));
      break;
    }
  }

  if (headerIdx < 0 || titleCol < 0) return [];

  const results: CanonicalRelease[] = [];
  const seenKeys = new Set<string>();

  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    // Safe regex boundary: collapses whitespace and skips PS5DB spreadsheet summary/footer rows.
    const cleanedTitle = (row[titleCol] || '').replace(/\s+/g, ' ').trim();
    if (
      !cleanedTitle ||
      // Safe regex boundary: skips PS5DB spreadsheet footer rows ("Total", "Count", "Legend", "Last updated").
      /^(total|count|legend|last updated)/i.test(cleanedTitle)
    ) {
      continue;
    }

    const extracted = extractPhysicalEditionForVariant(cleanedTitle);
    const rawTitle = cleanedTitle;
    const normTitle = normalizeTitleForMatching(
      extracted.baseTitle || cleanedTitle,
    );
    if (!normTitle) continue;

    const limitedRaw = limitedCol >= 0 ? (row[limitedCol] || '').trim() : '';
    if (isCanonicalNoiseTitle(cleanedTitle, 35, limitedRaw)) continue;

    const esrbVal = esrbCol >= 0 ? (row[esrbCol] || '').trim() : '';
    const pegiVal = pegiCol >= 0 ? (row[pegiCol] || '').trim() : '';
    const hasEsrb = isPresentCell(esrbVal);
    const hasPegi = isPresentCell(pegiVal);
    const region =
      hasEsrb && hasPegi
        ? 'USA, Europe'
        : hasEsrb
          ? 'USA'
          : hasPegi
            ? 'Europe'
            : 'World';

    const variantParts: string[] = [];
    if (extracted.edition) {
      variantParts.push(extracted.edition);
    }
    // Safe regex boundary: treats explicit "Standard" PS5DB edition cells as base release instead of a special variant.
    if (isPresentCell(limitedRaw) && !/^standard$/i.test(limitedRaw)) {
      variantParts.push('Limited Print');
    }
    const variants = variantParts.length > 0 ? variantParts.join(', ') : null;

    const dedupKey = `${normTitle}::${region}::${variants || ''}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const physPub = physPubCol >= 0 ? (row[physPubCol] || '').trim() : '';
    const gamePub = gamePubCol >= 0 ? (row[gamePubCol] || '').trim() : '';
    const publisher = (isPresentCell(physPub) ? physPub : gamePub) || null;

    // Safe regex boundary: extracts structured Sony `PPSA-XXXXX` / `CUSA-XXXXX` SKU serials from PS5DB ESRB column.
    const skuMatch = esrbVal.match(/\b([A-Z]{4}[- ]?\d{5})\b/i);
    const serialCode = skuMatch
      ? // Safe regex boundary: strips whitespace separators from matched PS5 SKU serial.
        skuMatch[1].replace(/\s+/g, '').toUpperCase()
      : null;
    // Safe regex boundary: extracts 12-to-13-digit retail UPC/EAN barcode digits.
    const barcodeMatch = esrbVal.match(/\b(\d{12,13})\b/);
    const barcode = barcodeMatch ? barcodeMatch[1] : null;

    results.push({
      platform_id: 35,
      raw_title: rawTitle,
      normalized_title: normTitle,
      region,
      variants,
      rom_name: null,
      rom_crc: null,
      serial_code: serialCode,
      barcode,
      publisher,
      source: 'ps5db',
    });
  }

  return results;
}
