/**
 * NEO GEO AES (MAME HASH) & NEO GEO X OFFLINE SOURCE ADAPTER
 *
 * Parses MAME's public CC0 `hash/neogeo.xml` software list for official home-console
 * AES cartridges (`platform_id = 9`, `source = 'mame'`) and supplies the curated list
 * of all 21 official SNK/Tommo Neo Geo X SD card releases (`platform_id = 12`,
 * `source = 'neogeo_x'`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { CanonicalRelease } from '../../../shared/canonical_releases.js';
import {
  MAME_NEOGEO_XML_URL,
  parseMameNeoGeoXml,
} from '../../../shared/neogeo_parser.js';
import { normalizeTitleForMatching } from '../../../shared/title_matching.js';

export { MAME_NEOGEO_XML_URL, parseMameNeoGeoXml };

/**
 * Official licensed Neo Geo X SD game card releases by Tommo / SNK Playmore (2012-2013):
 * pack-in Ninja Master's cartridge, Mega Pack Vol. 1 compilation SD, and Classic Game Volumes 1-5.
 */
export const CURATED_NEOGEO_X_RELEASES: ReadonlyArray<{
  rawTitle: string;
  region: string;
}> = [
  { rawTitle: "Ninja Master's: Haoh Ninpo Cho", region: 'USA, Europe, Japan' },
  { rawTitle: '3 Count Bout', region: 'USA, Europe, Japan' },
  { rawTitle: 'Alpha Mission II', region: 'USA, Europe, Japan' },
  { rawTitle: 'Art of Fighting', region: 'USA, Europe, Japan' },
  { rawTitle: 'Art of Fighting 3', region: 'USA, Europe, Japan' },
  { rawTitle: 'Baseball Stars 2', region: 'USA, Europe, Japan' },
  { rawTitle: 'Blazing Star', region: 'USA, Europe, Japan' },
  { rawTitle: 'Cyber-Lip', region: 'USA, Europe, Japan' },
  { rawTitle: 'Fatal Fury', region: 'USA, Europe, Japan' },
  { rawTitle: 'Fatal Fury Special', region: 'USA, Europe, Japan' },
  { rawTitle: 'Garou: Mark of the Wolves', region: 'USA, Europe, Japan' },
  { rawTitle: "The King of Fighters '96", region: 'USA, Europe, Japan' },
  { rawTitle: 'The Last Blade', region: 'USA, Europe, Japan' },
  { rawTitle: 'Metal Slug', region: 'USA, Europe, Japan' },
  { rawTitle: 'Metal Slug 2', region: 'USA, Europe, Japan' },
  { rawTitle: 'Samurai Shodown III', region: 'USA, Europe, Japan' },
  { rawTitle: 'Sengoku', region: 'USA, Europe, Japan' },
  { rawTitle: 'Shock Troopers', region: 'USA, Europe, Japan' },
  { rawTitle: 'Super Sidekicks', region: 'USA, Europe, Japan' },
  { rawTitle: 'Top Hunter: Roddy & Cathy', region: 'USA, Europe, Japan' },
  { rawTitle: 'World Heroes Jet', region: 'USA, Europe, Japan' },
];

export function getCuratedNeoGeoXReleases(): CanonicalRelease[] {
  return CURATED_NEOGEO_X_RELEASES.map((entry) => ({
    platform_id: 12,
    raw_title: entry.rawTitle,
    normalized_title: normalizeTitleForMatching(entry.rawTitle),
    region: entry.region,
    variants: null,
    rom_name: null,
    rom_crc: null,
    serial_code: null,
    barcode: null,
    publisher: 'Tommo / SNK Playmore',
    source: 'neogeo_x',
    is_verified_physical: 1,
  }));
}

/**
 * Fetches MAME `neogeo.xml` into `<sourcesDir>/neogeo.xml`.
 */
export async function fetchNeoGeoSources(
  sourcesDir: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ savedPath: string; bytes: number; aesCount: number }> {
  fs.mkdirSync(sourcesDir, { recursive: true });
  const res = await fetchFn(MAME_NEOGEO_XML_URL, {
    headers: { 'User-Agent': 'CollectionTracker/2.0 (NeoGeoSourceFetch)' },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    throw new Error(
      `Failed to fetch MAME neogeo.xml (${res.status} ${res.statusText})`,
    );
  }
  const xml = await res.text();
  if (!xml.includes('<softwarelist')) {
    throw new Error('Invalid MAME neogeo.xml response: missing <softwarelist>');
  }
  const savedPath = path.join(sourcesDir, 'neogeo.xml');
  fs.writeFileSync(savedPath, xml, 'utf8');
  const parsed = parseMameNeoGeoXml(xml);
  return {
    savedPath,
    bytes: Buffer.byteLength(xml, 'utf8'),
    aesCount: parsed.length,
  };
}

/**
 * Loads parsed MAME Neo Geo AES releases (when `<sourcesDir>/neogeo.xml` exists locally)
 * alongside curated Neo Geo X physical releases.
 */
export function loadNeoGeoReleases(sourcesDir: string): CanonicalRelease[] {
  const xmlPath = path.join(sourcesDir, 'neogeo.xml');
  const aesReleases = fs.existsSync(xmlPath)
    ? parseMameNeoGeoXml(fs.readFileSync(xmlPath, 'utf8'))
    : [];
  return [...aesReleases, ...getCuratedNeoGeoXReleases()];
}
