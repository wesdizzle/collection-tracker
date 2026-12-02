/**
 * Unit Tests for Multi-Source Canonical Synchronization Utility
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import {
  parseSyncSourceFilterArg,
  syncCanonicalSources,
} from './sync_canonical_sources.js';

describe('syncCanonicalSources (Multi-Source Adapter Integration)', () => {
  let tmpDir: string;
  let sourcesDir: string;
  let dbPath: string;
  let sqlOutputPath: string;
  let db: Database.Database;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-sources-spec-'));
    sourcesDir = path.join(tmpDir, 'sources');
    dbPath = path.join(tmpDir, 'test.db');
    sqlOutputPath = path.join(tmpDir, 'seed.sql');
    fs.mkdirSync(sourcesDir, { recursive: true });

    db = new Database(dbPath);
    const schemaSql = fs.readFileSync(
      path.resolve(process.cwd(), 'migrations', 'schema.sql'),
      'utf8',
    );
    db.exec(schemaSql);
  });

  afterEach(() => {
    db.close();
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('syncs non-DAT adapters selectively, skips unfetched sources without deleting, links game_releases, and stays idempotent', async () => {
    expect(parseSyncSourceFilterArg('ps5db,nscollectors')).toEqual([
      'ps5db',
      'nscollectors',
    ]);
    expect(() => parseSyncSourceFilterArg('unknown_src')).toThrow(
      /Unknown sync source/,
    );

    // Seed PS5DB + r/NSCollectors CSV files into isolated sourcesDir
    fs.writeFileSync(
      path.join(sourcesDir, 'ps5db.csv'),
      [
        'Title,Developer,Game Publisher,Physical Publisher,Limited,ESRB SKU,PEGI Rating',
        'Astro Bot,Team Asobi,Sony,Sony Interactive Entertainment,-,PPSA-21564,PEGI 7',
      ].join('\n'),
      'utf8',
    );

    const nsDir = path.join(sourcesDir, 'nscollectors');
    fs.mkdirSync(nsDir, { recursive: true });
    fs.writeFileSync(
      path.join(nsDir, 'sw1_master.csv'),
      'Title,Publisher,Region,Release Date\nMetroid Dread,Nintendo,NA,Oct 8 2021\n',
      'utf8',
    );

    // Pre-existing serialstation row should NOT be deleted when serialstation artifact is missing
    db.exec(`
      INSERT INTO canonical_releases (platform_id, raw_title, normalized_title, region, serial_code, source)
      VALUES (34, 'Bloodborne', 'bloodborne', 'USA', 'CUSA00900', 'serialstation');
      INSERT INTO games (stable_id, id, title, platform_id)
      VALUES (1001, '1001', 'Astro Bot', 35);
      INSERT INTO game_releases (id, game_id, region)
      VALUES ('1001-1', 1001, 'USA');
    `);

    // 1. Dry-run leaves DB untouched while reporting planned inserts and links
    const drySummary = await syncCanonicalSources({
      db,
      sources: ['ps5db', 'nscollectors', 'serialstation'],
      sourcesDir,
      dryRun: true,
      skipReconcile: true,
      sqlOutputPath,
    });
    expect(drySummary.insertedCount).toBe(2);
    expect(drySummary.deletedCount).toBe(0);
    expect(drySummary.linkedNonDatReleases).toBe(1);
    const countAfterDry = (
      db.prepare('SELECT COUNT(*) as c FROM canonical_releases').get() as {
        c: number;
      }
    ).c;
    expect(countAfterDry).toBe(1);

    // 2. Real sync applies inserts, preserves existing serialstation row, and links Astro Bot release
    const summary = await syncCanonicalSources({
      db,
      sources: ['ps5db', 'nscollectors', 'serialstation'],
      sourcesDir,
      dryRun: false,
      skipReconcile: true,
      sqlOutputPath,
    });
    expect(summary.insertedCount).toBe(2);
    expect(summary.updatedCount).toBe(0);
    expect(summary.deletedCount).toBe(0);
    expect(summary.linkedNonDatReleases).toBe(1);

    const linkedRel = db
      .prepare(
        "SELECT canonical_release_id FROM game_releases WHERE id = '1001-1'",
      )
      .get() as { canonical_release_id: number | null };
    expect(linkedRel.canonical_release_id).toBeGreaterThan(0);

    // 3. Re-running is completely idempotent (0 writes)
    const rerun = await syncCanonicalSources({
      db,
      sources: ['ps5db', 'nscollectors', 'serialstation'],
      sourcesDir,
      dryRun: false,
      skipReconcile: true,
      sqlOutputPath,
    });
    expect(rerun.insertedCount).toBe(0);
    expect(rerun.updatedCount).toBe(0);
    expect(rerun.deletedCount).toBe(0);
    expect(rerun.linkedNonDatReleases).toBe(0);
  });

  it('filters ignored Redump <category> releases while keeping curated PSVR Demo Discs directly on PS4 (34)', async () => {
    const datsDir = path.join(tmpDir, 'dats');
    fs.mkdirSync(datsDir, { recursive: true });
    fs.writeFileSync(
      path.join(datsDir, 'Sony - PlayStation 4.dat'),
      `<?xml version="1.0"?>
<datafile>
  <header>
    <name>Sony - PlayStation 4</name>
  </header>
  <game name="Bloodborne (USA)">
    <category>Games</category>
    <rom name="Bloodborne (USA).iso" size="1000" crc="aa112233"/>
  </game>
  <game name="Some Promotional Demo (USA)">
    <category>Demos</category>
    <rom name="Some Promotional Demo (USA).iso" size="1000" crc="bb112233"/>
  </game>
  <game name="PlayStation VR Demo Disc (USA)">
    <category>Demos</category>
    <rom name="PlayStation VR Demo Disc (USA).iso" size="1000" crc="6742a37b"/>
  </game>
  <game name="PlayStation VR Demo Disc 2.0 (USA)">
    <category>Demos</category>
    <rom name="PlayStation VR Demo Disc 2.0 (USA).iso" size="1000" crc="6c5cb267"/>
  </game>
</datafile>`,
      'utf8',
    );

    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );

    try {
      await syncCanonicalSources({
        db,
        sources: ['dats'],
        sourcesDir,
        dryRun: false,
        skipReconcile: true,
        sqlOutputPath,
      });

      const rows = db
        .prepare(
          'SELECT platform_id, raw_title FROM canonical_releases ORDER BY platform_id ASC, raw_title ASC',
        )
        .all() as Array<{ platform_id: number; raw_title: string }>;

      expect(rows).toEqual([
        { platform_id: 34, raw_title: 'Bloodborne' },
        { platform_id: 34, raw_title: 'PlayStation VR Demo Disc' },
        { platform_id: 34, raw_title: 'PlayStation VR Demo Disc 2.0' },
      ]);
    } finally {
      cwdSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('merges cross-source metadata onto higher-authority rows without duplication, upgrades lower-priority rows in place, re-cleans LRG titles preserving links, and enforces sequel guardrails', async () => {
    // 1. Seed existing DB state:
    //    - Higher-priority DAT row missing barcode (34)
    //    - Lower-priority ps5db row linked to a game_release (35) that should upgrade to serialstation in place
    //    - Legacy polluted boutique retail_catalog row linked to a game_release (26) that should re-clean in place
    //    - Unlinked Persona 4 game (33) that must NOT link to Persona 5, plus Final Fantasy VII (34) linking to Final Fantasy 7
    db.exec(`
      INSERT INTO canonical_releases (id, platform_id, raw_title, normalized_title, region, variants, rom_name, rom_crc, serial_code, publisher, source)
      VALUES
        (10, 34, 'Celeste', 'celeste', 'USA', NULL, 'Celeste (USA).iso', 'deadbeef', NULL, NULL, 'dat'),
        (20, 35, 'Returnal', 'returnal', 'USA', NULL, NULL, NULL, NULL, 'Sony Interactive Entertainment', 'ps5db'),
        (30, 26, 'Limited Run #198: Axiom Verge', 'limitedrun198axiomverge', 'USA', NULL, NULL, NULL, NULL, 'Limited Run Games', 'retail_catalog');

      INSERT INTO games (stable_id, id, title, platform_id)
      VALUES
        (2001, '2001', 'Returnal', 35),
        (2002, '2002', 'Axiom Verge', 26),
        (2003, '2003', 'Persona 4', 33),
        (2004, '2004', 'Final Fantasy VII', 34);

      INSERT INTO game_releases (id, game_id, region, canonical_release_id)
      VALUES
        ('2001-1', 2001, 'USA', 20),
        ('2002-1', 2002, 'USA', 30),
        ('2003-1', 2003, 'USA', NULL),
        ('2004-1', 2004, 'USA', NULL);
    `);

    fs.writeFileSync(
      path.join(sourcesDir, 'serialstation_releases.json'),
      JSON.stringify({
        items: [
          {
            name: 'Returnal',
            regions: ['America'],
            title_id: 'PPSA01284',
            edition: 'Original',
            release_type: 'PHYSICAL',
            barcode: '711719545200',
          },
          {
            name: 'Persona 5',
            regions: ['America'],
            title_id: 'PCSE99999',
            edition: 'Original',
            release_type: 'PHYSICAL',
          },
          {
            name: 'Final Fantasy 7',
            regions: ['America'],
            title_id: 'CUSA01875',
            edition: 'Original',
            release_type: 'PHYSICAL',
          },
        ],
      }),
      'utf8',
    );

    fs.writeFileSync(
      path.join(sourcesDir, 'retail_backcatalog.json'),
      JSON.stringify({
        fetchedAt: '2026-11-24T00:00:00Z',
        boutique: [
          {
            store: 'Limited Run Games',
            id: 'lrg-198',
            rawTitle: 'Limited Run #198: Axiom Verge',
            cleanTitle: 'Limited Run #198: Axiom Verge',
            platformId: 26,
            productUrl: 'https://limitedrungames.com/axiom',
            region: 'USA',
            isAvailable: false,
            isPreOrder: false,
          },
        ],
        lgn: [],
        retail: [
          {
            store: 'VGP',
            sku: 'VGP-CEL',
            upc: '810105671111',
            name: 'Celeste - PlayStation 4',
            regularPrice: 34.99,
            salePrice: 34.99,
            onSale: false,
            percentSavings: 0,
            url: 'https://videogamesplus.ca/celeste',
            platform: 'PS4',
            onlineAvailability: true,
          },
        ],
      }),
      'utf8',
    );

    const summary = await syncCanonicalSources({
      db,
      sources: ['serialstation', 'retail'],
      sourcesDir,
      dryRun: false,
      skipReconcile: true,
      sqlOutputPath,
    });

    expect(summary.linkedNonDatReleases).toBe(1);

    // DAT row absorbed missing barcode from retail_catalog without overwriting publisher with retail shop name ('VGP')
    const celesteRows = db
      .prepare(
        "SELECT id, source, barcode, publisher FROM canonical_releases WHERE platform_id = 34 AND normalized_title = 'celeste'",
      )
      .all() as Array<{
      id: number;
      source: string;
      barcode: string | null;
      publisher: string | null;
    }>;
    expect(celesteRows).toHaveLength(1);
    expect(celesteRows[0]).toMatchObject({
      id: 10,
      source: 'dat',
      barcode: '810105671111',
      publisher: null,
    });

    // Returnal (id 20) upgraded from ps5db -> serialstation in place, keeping publisher & game_releases link
    const returnalRow = db
      .prepare(
        'SELECT id, source, serial_code, barcode, publisher FROM canonical_releases WHERE id = 20',
      )
      .get() as {
      id: number;
      source: string;
      serial_code: string | null;
      barcode: string | null;
      publisher: string | null;
    };
    expect(returnalRow).toMatchObject({
      id: 20,
      source: 'serialstation',
      serial_code: 'PPSA01284',
      barcode: '711719545200',
      publisher: 'Sony Interactive Entertainment',
    });
    const returnalLink = db
      .prepare(
        "SELECT canonical_release_id FROM game_releases WHERE id = '2001-1'",
      )
      .get() as { canonical_release_id: number | null };
    expect(returnalLink.canonical_release_id).toBe(20);

    // Polluted boutique title cleaned in place while keeping existing link
    const axiomRow = db
      .prepare(
        'SELECT id, raw_title, normalized_title FROM canonical_releases WHERE id = 30',
      )
      .get() as { id: number; raw_title: string; normalized_title: string };
    expect(axiomRow).toMatchObject({
      id: 30,
      raw_title: 'Axiom Verge',
      normalized_title: 'axiomverge',
    });
    const axiomLink = db
      .prepare(
        "SELECT canonical_release_id FROM game_releases WHERE id = '2002-1'",
      )
      .get() as { canonical_release_id: number | null };
    expect(axiomLink.canonical_release_id).toBe(30);

    // Sequel guardrail blocked Persona 4 -> Persona 5 while Roman/Arabic linked Final Fantasy VII
    const p4Link = db
      .prepare(
        "SELECT canonical_release_id FROM game_releases WHERE id = '2003-1'",
      )
      .get() as { canonical_release_id: number | null };
    expect(p4Link.canonical_release_id).toBeNull();
    const ff7Link = db
      .prepare(
        "SELECT canonical_release_id FROM game_releases WHERE id = '2004-1'",
      )
      .get() as { canonical_release_id: number | null };
    expect(ff7Link.canonical_release_id).toBeGreaterThan(0);

    // Both dirty flags emitted into sync SQL
    const sqlText = fs.readFileSync(sqlOutputPath, 'utf8');
    expect(sqlText).toContain("'canonical_releases_dirty'");
    expect(sqlText).toContain("'catalog_chunks_dirty'");
  });

  it('prevents narrow-region World subsumption and never repoints to deleted absorbed canonical rows', async () => {
    fs.writeFileSync(
      path.join(sourcesDir, 'ps5db.csv'),
      [
        'Title,Developer,Game Publisher,Physical Publisher,Limited,ESRB SKU,PEGI Rating',
        'Among Us,Innersloth,Innersloth,Maximum Games,-,-,-',
        'Returnal,Housemarque,Sony,Sony Interactive Entertainment,-,PPSA-01284,-',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(sourcesDir, 'retail_backcatalog.json'),
      JSON.stringify({
        fetchedAt: '2026-11-24T00:00:00Z',
        boutique: [],
        lgn: [],
        retail: [
          {
            store: 'VGP',
            sku: 'VGP-RET',
            upc: '711719545299',
            name: 'Returnal - PlayStation 5',
            regularPrice: 69.99,
            salePrice: 69.99,
            onSale: false,
            percentSavings: 0,
            url: 'https://videogamesplus.ca/returnal-ps5',
            platform: 'PS5',
            onlineAvailability: true,
          },
        ],
      }),
      'utf8',
    );

    db.exec(`
      -- Case (a): Narrow Japan Tier 1 DAT must NOT absorb World Tier 3 PS5DB
      INSERT INTO canonical_releases (id, platform_id, raw_title, normalized_title, region, rom_name, rom_crc, source)
      VALUES
        (501, 35, 'Among Us', 'amongus', 'Japan', 'Among Us (Japan).iso', 'aaaa1111', 'dat'),
        (502, 35, 'Among Us', 'amongus', 'World', NULL, NULL, 'ps5db'),
      -- Case (b): Tier 1 USA DAT absorbs Tier 3 USA PS5DB; later Tier 4 USA retail_catalog must repoint to DAT (503), not deleted PS5DB (504)
        (503, 35, 'Returnal', 'returnal', 'USA', 'Returnal (USA).iso', 'bbbb2222', 'dat'),
        (504, 35, 'Returnal', 'returnal', 'USA', NULL, NULL, 'ps5db'),
        (505, 35, 'Returnal - PlayStation 5', 'returnalplaystation5', 'USA', NULL, NULL, 'retail_catalog');

      INSERT INTO games (stable_id, id, title, platform_id)
      VALUES
        (3001, '3001', 'Among Us', 35),
        (3002, '3002', 'Returnal', 35);
      INSERT INTO game_releases (id, game_id, region, canonical_release_id)
      VALUES
        ('3001-1', 3001, 'USA', 502),
        ('3002-1', 3002, 'USA', 505);
    `);

    const summary = await syncCanonicalSources({
      db,
      sources: ['ps5db', 'retail'],
      sourcesDir,
      dryRun: false,
      skipReconcile: true,
      sqlOutputPath,
    });
    expect(summary.deletedCount).toBeGreaterThanOrEqual(2);

    // (a) World PS5DB row (502) survived because Japan DAT (501) does not cover World
    const amongUsWorld = db
      .prepare(
        'SELECT id, source, region FROM canonical_releases WHERE id = 502',
      )
      .get() as { id: number; source: string; region: string } | undefined;
    expect(amongUsWorld).toMatchObject({
      id: 502,
      source: 'ps5db',
      region: 'World',
    });
    const amongUsRel = db
      .prepare(
        "SELECT canonical_release_id FROM game_releases WHERE id = '3001-1'",
      )
      .get() as { canonical_release_id: number | null };
    expect(amongUsRel.canonical_release_id).toBe(502);

    // (b) Replay generated SQL on a clean pre-sync clone to verify SQL statements repoint 3002-1 to 503 (never deleted 504 -> NULL)
    const preDb = new Database(':memory:');
    preDb.exec(
      fs.readFileSync(
        path.resolve(process.cwd(), 'migrations', 'schema.sql'),
        'utf8',
      ),
    );
    preDb.exec(`
      INSERT INTO canonical_releases (id, platform_id, raw_title, normalized_title, region, rom_name, rom_crc, source)
      VALUES
        (501, 35, 'Among Us', 'amongus', 'Japan', 'Among Us (Japan).iso', 'aaaa1111', 'dat'),
        (502, 35, 'Among Us', 'amongus', 'World', NULL, NULL, 'ps5db'),
        (503, 35, 'Returnal', 'returnal', 'USA', 'Returnal (USA).iso', 'bbbb2222', 'dat'),
        (504, 35, 'Returnal', 'returnal', 'USA', NULL, NULL, 'ps5db'),
        (505, 35, 'Returnal - PlayStation 5', 'returnalplaystation5', 'USA', NULL, NULL, 'retail_catalog');
      INSERT INTO games (stable_id, id, title, platform_id)
      VALUES (3001, '3001', 'Among Us', 35), (3002, '3002', 'Returnal', 35);
      INSERT INTO game_releases (id, game_id, region, canonical_release_id)
      VALUES ('3001-1', 3001, 'USA', 502), ('3002-1', 3002, 'USA', 505);
    `);
    preDb.exec(fs.readFileSync(sqlOutputPath, 'utf8'));

    const replayedAmong = preDb
      .prepare(
        "SELECT canonical_release_id, verified_source FROM game_releases WHERE id = '3001-1'",
      )
      .get() as {
      canonical_release_id: number | null;
      verified_source: string | null;
    };
    expect(replayedAmong).toEqual({
      canonical_release_id: 502,
      verified_source: 'ps5db',
    });

    const replayedReturnal = preDb
      .prepare(
        "SELECT canonical_release_id, verified_source FROM game_releases WHERE id = '3002-1'",
      )
      .get() as {
      canonical_release_id: number | null;
      verified_source: string | null;
    };
    expect(replayedReturnal).toEqual({
      canonical_release_id: 503,
      verified_source: 'dat',
    });
    preDb.close();
  });

  it('preserves existing linked accumulating canonical rows (retail_catalog/lgn/nscollectors_upcoming) when absent from a partial offline fetch', async () => {
    fs.writeFileSync(
      path.join(sourcesDir, 'retail_backcatalog.json'),
      JSON.stringify({
        fetchedAt: '2026-11-25T00:00:00Z',
        boutique: [],
        lgn: [],
        retail: [
          {
            store: 'VGP',
            sku: 'VGP-NEW',
            name: 'Brand New Switch Game - Nintendo Switch',
            regularPrice: 39.99,
            salePrice: 39.99,
            onSale: false,
            percentSavings: 0,
            url: 'https://videogamesplus.ca/new-switch',
            platform: 'Switch',
            onlineAvailability: true,
          },
        ],
      }),
      'utf8',
    );

    db.exec(`
      INSERT INTO canonical_releases (id, platform_id, raw_title, normalized_title, region, source)
      VALUES
        (601, 26, 'Previously Synced Retail Game', 'previouslysyncedretailgame', 'USA', 'retail_catalog');
      INSERT INTO games (stable_id, id, title, platform_id)
      VALUES
        (4001, '4001', 'Previously Synced Retail Game', 26);
      INSERT INTO game_releases (id, game_id, region, canonical_release_id, verified_source)
      VALUES
        ('4001-1', 4001, 'USA', 601, 'retail_catalog');
    `);

    const summary = await syncCanonicalSources({
      db,
      sources: ['retail'],
      sourcesDir,
      dryRun: false,
      skipReconcile: true,
      sqlOutputPath,
    });

    expect(summary.deletedCount).toBe(0);
    expect(
      db.prepare('SELECT id FROM canonical_releases WHERE id = 601').get(),
    ).toBeDefined();
    expect(
      db
        .prepare(
          "SELECT canonical_release_id, verified_source FROM game_releases WHERE id = '4001-1'",
        )
        .get(),
    ).toEqual({ canonical_release_id: 601, verified_source: 'retail_catalog' });
    expect(fs.readFileSync(sqlOutputPath, 'utf8')).not.toContain(
      'UPDATE game_releases SET canonical_release_id = NULL',
    );
  });

  it('prevents standalone non-bundle games from sharing one canonical_release_id or claiming edition titles owned by another game', async () => {
    const nsDir = path.join(sourcesDir, 'nscollectors');
    fs.mkdirSync(nsDir, { recursive: true });
    fs.writeFileSync(
      path.join(nsDir, 'sw1_master.csv'),
      [
        'Title,Publisher,Region,Release Date',
        'Slime Rancher,Monomi Park,NA,Nov 30 2021',
        'Overcooked: Gourmet Edition,Team17,NA,Feb 13 2018',
      ].join('\n'),
      'utf8',
    );

    db.exec(`
      INSERT INTO games (stable_id, id, title, platform_id, igdb_id)
      VALUES
        (5001, '5001', 'Slime Rancher', 26, 70003),
        (5002, '5002', 'Slime Rancher: Deluxe Edition', 26, 70004),
        (5003, '5003', 'Overcooked!', 26, 70001),
        (5004, '5004', 'Overcooked: Gourmet Edition', 26, 70002);
      INSERT INTO game_releases (id, game_id, region)
      VALUES
        ('5001-1', 5001, 'USA'),
        ('5002-1', 5002, 'USA'),
        ('5003-1', 5003, 'USA'),
        ('5004-1', 5004, 'USA');
    `);

    await syncCanonicalSources({
      db,
      sources: ['nscollectors'],
      sourcesDir,
      dryRun: false,
      skipReconcile: true,
      sqlOutputPath,
    });

    const getCanId = (id: string) =>
      (
        db
          .prepare(
            'SELECT canonical_release_id FROM game_releases WHERE id = ?',
          )
          .get(id) as { canonical_release_id: number | null }
      ).canonical_release_id;

    expect(getCanId('5001-1')).not.toBeNull();
    expect(getCanId('5002-1')).toBeNull();
    expect(getCanId('5003-1')).toBeNull();
    expect(getCanId('5004-1')).not.toBeNull();
  });

  it('keeps unvarianted retail edition titles like Borderlands 3 Deluxe separate from unvarianted DAT base releases', async () => {
    db.exec(`
      INSERT INTO canonical_releases (id, platform_id, raw_title, normalized_title, region, variants, serial_code, publisher, source)
      VALUES (725806, 34, 'Borderlands 3', 'borderlands3', 'USA, Japan', NULL, 'CUSA-07823', '2K', 'dat');
      INSERT INTO games (stable_id, id, title, platform_id) VALUES (2770, '2770', 'Borderlands 3', 34);
      INSERT INTO game_releases (id, game_id, region, variants)
      VALUES
        ('2770-1', 2770, 'USA, Japan', NULL),
        ('63973-1', 2770, 'USA', 'Deluxe Edition');
    `);
    fs.writeFileSync(
      path.join(sourcesDir, 'retail_backcatalog.json'),
      JSON.stringify({
        fetchedAt: '2026-12-01T00:00:00Z',
        boutique: [],
        lgn: [],
        retail: [
          {
            store: 'PNP Games',
            sku: 'BL-3-DELUXE-P4-N',
            name: 'Borderlands 3 Deluxe - PlayStation 4 PS4',
            regularPrice: 43.79,
            salePrice: 43.79,
            onSale: false,
            percentSavings: 0,
            url: 'https://example.invalid/bl3-deluxe',
            platform: 'PlayStation 4',
            onlineAvailability: true,
            categoryHint: 'game',
          },
        ],
      }),
      'utf8',
    );

    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
    try {
      await syncCanonicalSources({
        db,
        sources: ['retail'],
        sourcesDir,
        dryRun: false,
        skipReconcile: true,
        sqlOutputPath,
      });
    } finally {
      cwdSpy.mockRestore();
    }

    const retailDeluxe = db
      .prepare(
        `SELECT id, raw_title, publisher FROM canonical_releases WHERE source = 'retail_catalog' AND lower(raw_title) LIKE '%deluxe%'`,
      )
      .get() as
      | { id: number; raw_title: string; publisher: string | null }
      | undefined;
    expect(retailDeluxe).toBeDefined();
    expect(retailDeluxe?.raw_title).toBe('Borderlands 3 Deluxe');
    expect(retailDeluxe?.publisher).toBeNull();
  });

  it('propagates canonical notes independently from publisher across DAT/Switch sync and preserves cleaned PNP Manufacturer', async () => {
    fs.writeFileSync(
      path.join(sourcesDir, 'retail_backcatalog.json'),
      JSON.stringify({
        fetchedAt: '2026-12-01T00:00:00Z',
        boutique: [],
        lgn: [],
        retail: [
          {
            store: 'PNP Games',
            sku: 'PNP-YUMIA-P5',
            upc: '040198003483',
            name: 'Atelier Yumia - Standard or Launch Edition - PlayStation 5',
            regularPrice: 69.99,
            salePrice: 69.99,
            onSale: false,
            percentSavings: 0,
            url: 'https://pnpgamesonline.com/product/atelier-yumia-ps5',
            platform: 'PlayStation 5',
            categories: ['PS5 - NEW - GAMES'],
            attributes: {
              'Product Type': 'Game',
              Condition: 'New',
              Manufacturer: 'Koei Tecmo (EU Import)',
            },
            manufacturer: 'Koei Tecmo',
            onlineAvailability: true,
          },
        ],
      }),
      'utf8',
    );

    db.exec(`
      INSERT INTO canonical_releases (id, platform_id, raw_title, normalized_title, region, variants, serial_code, publisher, notes, source)
      VALUES (901, 26, '1-2-Switch', '12switch', 'USA', 'Rev 001 (v1.1.0)', 'LA-H-AACCA-USA', NULL, 'Complete on cart', 'nintendo_revised');
      INSERT INTO games (stable_id, id, title, platform_id) VALUES (9010, '9010', '1-2-Switch', 26);
      INSERT INTO game_releases (id, game_id, region, canonical_release_id) VALUES ('9010-1', 9010, 'USA', 901);
    `);

    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
    try {
      await syncCanonicalSources({
        db,
        sources: ['retail'],
        sourcesDir,
        dryRun: false,
        skipReconcile: true,
        sqlOutputPath,
      });
    } finally {
      cwdSpy.mockRestore();
    }

    const pnpCanon = db
      .prepare(
        `SELECT raw_title, variants, region, publisher, notes FROM canonical_releases WHERE source = 'retail_catalog'`,
      )
      .get() as {
      raw_title: string;
      variants: string | null;
      region: string | null;
      publisher: string | null;
      notes: string | null;
    };
    expect(pnpCanon).toEqual({
      raw_title: 'Atelier Yumia',
      variants: null,
      region: 'Europe',
      publisher: 'Koei Tecmo',
      notes: null,
    });

    const syncedSwitchRelease = db
      .prepare(
        `SELECT verified_source, serial_code, publisher, notes FROM game_releases WHERE id = '9010-1'`,
      )
      .get();
    expect(syncedSwitchRelease).toEqual({
      verified_source: 'nintendo_revised',
      serial_code: 'LA-H-AACCA-USA',
      publisher: null,
      notes: 'Complete on cart',
    });
  });
});
