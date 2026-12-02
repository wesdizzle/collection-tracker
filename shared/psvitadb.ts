/**
 * MASTER VITA PHYSICAL RELEASE LIST (PSVITADB) SHARED PARSER
 *
 * Pure CSV parser for the community-maintained Master Vita Physical Release List
 * Google Sheet (`platform_id = 33`, `source = 'psvitadb'`), safe for both
 * Cloudflare Workers and Node CLI scripts. Requires a valid Sony Vita physical
 * card serial (`PCS[ABEFGH]` or `V[CL][AEJKSU][MS]` + 5 digits) in at least one
 * regional availability column.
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

export const PSVITADB_CSV_URL =
  'https://docs.google.com/spreadsheets/d/10jyD1_ysg2Q97YQe1vl9iTpf6IfvoQbZJ5ddP18R-_w/export?format=csv';

// Safe regex boundary: matches Sony PlayStation Vita physical card serial prefixes (`PCS[ABEFGH]` / `V[CL][AEJKSU][MS]`) followed by 5 digits.
const PSVITA_CARD_SERIAL_RE =
  /\b(PCS[ABEFGH]|V[CL][AEJKSU][MS])[- ]?(\d{5})\b/gi;

// Safe regex boundary: matches explicit "unreleased" / "cancelled" boolean flags in the PSVitaDB Unreleased column.
const UNRELEASED_FLAG_RE = /^(?:yes|y|true|1|unreleased|cancel(?:l?ed)?)$/i;

const REGION_COLUMNS: Array<{ header: string; region: string }> = [
  { header: 'na availability', region: 'USA' },
  { header: 'eu availability', region: 'Europe' },
  { header: 'asia availability', region: 'Asia' },
  { header: 'ja availability', region: 'Japan' },
];

function extractVitaSerials(cellValue: string | undefined): string[] {
  const raw = (cellValue || '').trim();
  if (!raw) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  PSVITA_CARD_SERIAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PSVITA_CARD_SERIAL_RE.exec(raw)) !== null) {
    const formatted = `${match[1].toUpperCase()}-${match[2]}`;
    if (!seen.has(formatted)) {
      seen.add(formatted);
      found.push(formatted);
    }
  }
  return found;
}

/**
 * Parses PSVitaDB CSV exports into deduplicated PlayStation Vita CanonicalRelease records.
 */
export function parsePsVitaDbCsv(csv: string): CanonicalRelease[] {
  if (!csv || !csv.trim()) return [];
  const rows = parseCsvRows(csv);
  if (rows.length < 2) return [];

  let headerIdx = -1;
  let titleCol = -1;
  let unreleasedCol = -1;
  const regionColIndices: Array<{ idx: number; region: string }> = [];

  for (let i = 0; i < Math.min(rows.length, 6); i++) {
    const lower = rows[i].map((c) => c.trim().toLowerCase());
    const tCol = lower.findIndex((c) => c === 'title' || c === 'game');
    if (tCol >= 0) {
      headerIdx = i;
      titleCol = tCol;
      unreleasedCol = lower.findIndex((c) => c.startsWith('unreleased'));
      for (const rc of REGION_COLUMNS) {
        const idx = lower.findIndex((c) => c === rc.header);
        if (idx >= 0) {
          regionColIndices.push({ idx, region: rc.region });
        }
      }
      break;
    }
  }

  if (headerIdx < 0 || titleCol < 0 || regionColIndices.length === 0) {
    return [];
  }

  const results: CanonicalRelease[] = [];
  const seenKeys = new Set<string>();

  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    if (unreleasedCol >= 0) {
      const unreleasedRaw = (row[unreleasedCol] || '').trim();
      if (unreleasedRaw && UNRELEASED_FLAG_RE.test(unreleasedRaw)) {
        continue;
      }
    }

    // Safe regex boundary: collapses whitespace runs in PSVitaDB game title cells.
    const rawTitle = (row[titleCol] || '').replace(/\s+/g, ' ').trim();
    // Safe regex boundary: skips placeholder header/footer rows (`?`, `TBA`, `Total`, `Count`, `Last updated`).
    if (
      !rawTitle ||
      rawTitle === '?' ||
      /^(?:tba|total|count|legend|last\s+updated)$/i.test(rawTitle)
    ) {
      continue;
    }

    const normTitle = normalizeTitleForMatching(rawTitle);
    if (!normTitle) continue;
    if (isCanonicalNoiseTitle(rawTitle, 33)) continue;

    const extracted = extractPhysicalEditionForVariant(rawTitle);
    const variants = extracted.edition || null;

    for (const rc of regionColIndices) {
      const serials = extractVitaSerials(row[rc.idx]);
      for (const serialCode of serials) {
        const dedupKey = `33::${normTitle}::${rc.region}::${serialCode}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);

        results.push({
          platform_id: 33,
          raw_title: rawTitle,
          normalized_title: normTitle,
          region: rc.region,
          variants,
          rom_name: null,
          rom_crc: null,
          serial_code: serialCode,
          publisher: null,
          source: 'psvitadb',
        });
      }
    }
  }

  return results;
}
