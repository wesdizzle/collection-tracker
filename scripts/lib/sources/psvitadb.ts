/**
 * MASTER VITA PHYSICAL RELEASE LIST (PSVITADB) SOURCE ADAPTER
 *
 * Fetches the community-maintained PlayStation Vita physical release spreadsheet
 * into `data/sources/psvitadb.csv` and re-exports shared parser helpers.
 */

import * as fs from 'fs';
import * as path from 'path';
import { CanonicalRelease } from '../../../shared/canonical_releases.js';
import {
  PSVITADB_CSV_URL,
  parsePsVitaDbCsv,
} from '../../../shared/psvitadb.js';

export { PSVITADB_CSV_URL, parsePsVitaDbCsv };

export async function fetchPsVitaDbSource(
  sourcesDir: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ savedPath: string; bytes: number; count: number }> {
  fs.mkdirSync(sourcesDir, { recursive: true });
  const res = await fetchFn(PSVITADB_CSV_URL, {
    headers: {
      'User-Agent': 'CollectionTracker/2.0 (PsVitaDbSourceFetch)',
      Accept: 'text/csv,text/plain,*/*',
    },
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) {
    throw new Error(
      `Failed to fetch PSVitaDB CSV (${res.status} ${res.statusText})`,
    );
  }
  const csv = await res.text();
  if (!csv.includes('Title') || !csv.includes('availability')) {
    throw new Error(
      'Invalid PSVitaDB CSV response: missing expected Title/availability headers',
    );
  }
  const savedPath = path.join(sourcesDir, 'psvitadb.csv');
  fs.writeFileSync(savedPath, csv, 'utf8');
  return {
    savedPath,
    bytes: Buffer.byteLength(csv, 'utf8'),
    count: parsePsVitaDbCsv(csv).length,
  };
}

export function loadPsVitaDbReleases(sourcesDir: string): CanonicalRelease[] {
  const filePath = path.join(sourcesDir, 'psvitadb.csv');
  if (!fs.existsSync(filePath)) return [];
  return parsePsVitaDbCsv(fs.readFileSync(filePath, 'utf8'));
}
