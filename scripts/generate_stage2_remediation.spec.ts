/**
 * Unit Tests for Stage 2 Offline Catalog Remediation & PK-Diff SQL Generator
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateStage2Remediation } from './generate_stage2_remediation.js';

describe('generateStage2Remediation', () => {
  let tmpDir: string;
  let baselinePath: string;
  let stagedPath: string;
  let sqlPath: string;
  let reportPath: string;
  let sourcesDir: string;
  let datsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage2-remediation-spec-'));
    baselinePath = path.join(tmpDir, 'baseline.db');
    stagedPath = path.join(tmpDir, 'staged.db');
    sqlPath = path.join(tmpDir, 'remediation.sql');
    reportPath = path.join(tmpDir, 'report.json');
    sourcesDir = path.join(tmpDir, 'sources');
    datsDir = path.join(tmpDir, 'dats');
    fs.mkdirSync(sourcesDir, { recursive: true });
    fs.mkdirSync(datsDir, { recursive: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes full Stage 2 pipeline, leaves baseline untouched, and replays PK-diff SQL with FK parity', async () => {
    const db = new Database(baselinePath);
    const schemaSql = fs.readFileSync(
      path.resolve(process.cwd(), 'migrations', 'schema.sql'),
      'utf8',
    );
    db.exec(schemaSql);

    // Seed user + tracking rule (Super Metroid -> Metroid series)
    db.exec(`
      INSERT INTO users (id, username, home_region, auto_seek_release_scope)
      VALUES (1, 'collector', 'USA', 'one_per_game');
      INSERT INTO user_tracking_rules (user_id, rule_type, match_value, target_status, region_scope, is_ignored)
      VALUES (1, 'series', 'Metroid', 2, 'home', 0);
    `);

    // Seed canonical releases:
    // - 1191405 & 1191406 for OD1 The Messenger
    // - 1208102 for Romancing SaGa 3 (#57049-3 wrong -> #62096-1 right)
    // - Duplicate non-DAT canonical rows for C3/A1 consolidation
    // - Hijackable canonical for C4d sequel mismatch test
    // - Date-ambiguous retail canonicals for C1 disambiguation test
    // - Verified Metroid release for D3 tracking rule test
    db.exec(`
      INSERT INTO canonical_releases (id, platform_id, raw_title, normalized_title, region, variants, serial_code, publisher, notes, source)
      VALUES
        (1191405, 26, 'The Messenger', 'messenger', 'USA', 'Rev 002 (v2.0.3)', 'LA-H-AQ7PE-USA', NULL, 'Complete on cart', 'nintendo_revised'),
        (1191406, 26, 'The Messenger', 'messenger', 'USA', 'Rev 000', 'LA-H-AQ7PA-USA', NULL, 'Download updates to version 2.0.3 (Special Reserve Games)', 'nintendo_revised'),
        (1208102, 26, 'Romancing Saga 3', 'romancingsaga3', 'USA', NULL, NULL, NULL, NULL, 'retail_catalog'),
        (5001, 26, 'Persona 5 Royal', 'persona5royal', 'USA', NULL, NULL, 'Atlus', NULL, 'nscollectors'),
        (5002, 26, 'The Old Duplicate', 'theoldduplicate', 'USA', NULL, NULL, NULL, NULL, 'retail_catalog'),
        (5003, 26, 'The Old Duplicate', 'oldduplicate', 'USA', NULL, 'LA-H-OLD-USA', NULL, NULL, 'nscollectors'),
        (5004, 26, 'Metroid Prime Remastered', 'metroidprimeremastered', 'USA', NULL, 'LA-H-A8WTA-USA', 'Nintendo', NULL, 'nintendo_revised'),
        (5005, 26, 'Chrono Reprint', 'chronoreprint', 'USA', '2025 Reprint', NULL, NULL, NULL, 'retail_catalog'),
        (5006, 26, 'Chrono Reprint', 'chronoreprint', 'USA', NULL, NULL, NULL, NULL, 'retail_catalog'),
        (5007, 34, 'Shenmue I & II', 'shenmueiii', 'USA', NULL, 'CUSA-12279', 'Sega', NULL, 'dat'),
        (5008, 34, 'Shenmue III', 'shenmueiii', 'USA', NULL, 'CUSA-12289', 'Deep Silver', NULL, 'dat'),
        (5009, 27, 'Dragon Quest XI S: Echoes of an Elusive Age - Definitive Edition', 'dragonquestxisechoeselusiveagedefinitive', 'USA', 'Definitive Edition, Game-Key Card', 'LP-AAA1A-USA-0', 'Square Enix', NULL, 'nscollectors');
    `);

    // Games & game_releases covering OD1, OD2, OD3, C4d, C3 consolidation, C1 dates, D3, untracked & orphan cleanup
    db.exec(`
      INSERT INTO games (stable_id, id, title, platform_id, canonical_series, metadata_json)
      VALUES
        (1667, '1667', 'The Messenger: Picnic Panic Bundle', 26, 'The Messenger', '{"collections_list":["The Messenger"]}'),
        (1668, '1668', 'The Messenger', 26, 'The Messenger', '{"collections_list":["The Messenger"]}'),
        (57049, '57049', 'Romancing SaGa 3', 26, 'SaGa', '{"collections_list":["SaGa"]}'),
        (62096, '62096', 'Romancing SaGa 3: Destinies United', 26, 'SaGa', '{"collections_list":["SaGa"]}'),
        (2001, '2001', 'Persona 4 Golden', 26, 'Persona', '{"collections_list":["Persona"]}'),
        (2002, '2002', 'The Old Duplicate', 26, NULL, NULL),
        (2003, '2003', 'Metroid Prime Remastered', 26, 'Metroid', '{"collections_list":["Metroid"]}'),
        (2004, '2004', 'Orphan Game Should Be Deleted', 26, NULL, NULL),
        (2005, '2005', 'Orphan With UserGame Keep', 26, NULL, NULL),
        (2006, '2006', 'Unverified Metroid Stub', 26, 'Metroid', '{"collections_list":["Metroid"]}'),
        (38, '38', 'Bubsy in Fractured Furry Tales', 6, 'Bubsy', NULL),
        (3132, '3132', 'Shovel Knight: Treasure Trove', 34, 'Shovel Knight', NULL),
        (10088, '10088', 'Mewgenics', 27, NULL, NULL),
        (4010, '4010', 'Atari Flashback Classics Vol. 3', 49, 'Atari Flashback', NULL),
        (4257, '4257', 'Slime Rancher: Deluxe Edition', 49, 'Slime Rancher', NULL),
        (2007, '2007', 'Chrono Reprint', 26, NULL, NULL),
        (3130, '3130', 'Shenmue III', 34, NULL, NULL),
        (59475, '59475', 'Dragon Quest XI S: Echoes of an Elusive Age - Definitive Edition', 27, NULL, NULL),
        (64500, '64500', 'Star Wars: Hunters', 26, NULL, NULL);

      INSERT INTO game_releases (id, game_id, region, variants, rom_name, release_date, canonical_release_id, verified_source)
      VALUES
        ('1667-1', 1667, 'USA', NULL, 'The Messenger (Europe) (Rev 2.0.3).xci', '2025-02-10', NULL, NULL),
        ('1668-1', 1668, 'USA', NULL, NULL, '2019-03-19', 1191405, 'nintendo_revised'),
        ('1668-2', 1668, 'USA', NULL, NULL, NULL, 1191406, 'nintendo_revised'),
        ('57049-3', 57049, 'USA', NULL, NULL, '2019-11-11', 1208102, 'retail_catalog'),
        ('62096-1', 62096, 'USA', NULL, NULL, NULL, NULL, NULL),
        ('2001-1', 2001, 'USA', NULL, NULL, NULL, 5001, 'nscollectors'),
        ('2002-1', 2002, 'USA', NULL, NULL, NULL, 5002, 'retail_catalog'),
        ('2003-1', 2003, 'USA', NULL, NULL, '2023-02-22', 5004, 'nintendo_revised'),
        ('2004-1', 2004, 'USA', NULL, NULL, NULL, NULL, NULL),
        ('2006-1', 2006, 'USA', NULL, NULL, NULL, NULL, NULL),
        ('38-2', 38, 'World', NULL, 'Bubsy in Fractured Furry Tales (World).j64', NULL, NULL, NULL),
        ('3132-1', 3132, 'USA', NULL, NULL, NULL, NULL, NULL),
        ('10088-1', 10088, 'USA', NULL, NULL, NULL, NULL, NULL),
        ('4010-1', 4010, 'USA', NULL, NULL, NULL, NULL, NULL),
        ('4257-1', 4257, 'USA', NULL, NULL, NULL, NULL, NULL),
        ('2007-1', 2007, 'USA', NULL, NULL, '2019-05-01', NULL, NULL),
        ('3130-1', 3130, 'USA', NULL, NULL, NULL, 5007, 'dat'),
        ('3130-6', 3130, 'USA', 'Standard', NULL, NULL, 5008, 'dat'),
        ('59475-5', 59475, 'USA', 'Game-Key Card', NULL, NULL, NULL, NULL),
        ('59475-10', 59475, 'USA', 'Definitive Edition, Game-Key Card', NULL, NULL, 5009, 'nscollectors'),
        ('64500-1', 64500, 'USA', NULL, NULL, NULL, NULL, NULL);

      INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media, has_case, has_manual)
      VALUES
        (1, '1667-1', 1, 0, 1, 1),
        (1, '1668-1', 1, 0, 1, 1),
        (1, '57049-3', 2, 0, 0, 0),
        (1, '62096-1', 2, 0, 0, 0),
        (1, '38-2', 2, 0, 0, 0),
        (1, '3132-1', 2, 0, 0, 0),
        (1, '10088-1', 2, 0, 0, 0),
        (1, '4010-1', 2, 0, 0, 0),
        (1, '4257-1', 1, 0, 1, 1),
        (1, '3130-1', 1, 0, 1, 1),
        (1, '3130-6', 2, 0, 0, 0),
        (1, '59475-5', 2, 0, 0, 0),
        (1, '59475-10', 2, 0, 0, 0),
        (1, '64500-1', 2, 0, 0, 0);

      INSERT INTO user_games (user_id, game_id, play_status, queued)
      VALUES (1, 2005, 1, 0);

      INSERT INTO journal_entries (id, user_id, release_id, toy_id, purchase_date, merchant)
      VALUES
        (1757, 1, '1668-1', NULL, '2025-02-10', 'Amazon'),
        (1758, 1, '1667-1', NULL, '2019-03-19', 'Special Reserve Games');
    `);
    db.close();

    // Fixture retail_backcatalog.json so C1 disambiguates Chrono Reprint (2019) away from 2025 Reprint
    fs.writeFileSync(
      path.join(sourcesDir, 'retail_backcatalog.json'),
      JSON.stringify({
        fetchedAt: '2026-12-01T00:00:00Z',
        boutique: [],
        lgn: [],
        retail: [
          {
            store: 'VGP',
            name: 'Chrono Reprint 2025 Reprint - Switch',
            platform: 'Switch',
            url: 'https://vgp.example/chrono-2025',
            releaseDate: '2025-06-15',
            price: 49.99,
            regularPrice: 49.99,
            discountPct: 0,
            onSale: false,
            imageUrl: null,
          },
          {
            store: 'PNP Games',
            name: 'Chrono Reprint - Switch',
            platform: 'Switch',
            url: 'https://pnp.example/chrono-2019',
            releaseDate: '2019-05-01',
            price: 39.99,
            regularPrice: 39.99,
            discountPct: 0,
            onSale: false,
            imageUrl: null,
          },
        ],
      }),
      'utf8',
    );

    const baselineBefore = fs.readFileSync(baselinePath);
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);

    let report: Awaited<ReturnType<typeof generateStage2Remediation>>;
    try {
      report = await generateStage2Remediation({
        baselinePath,
        stagedPath,
        sqlPath,
        reportPath,
        sourcesDir,
        datsDir,
      });
    } finally {
      cwdSpy.mockRestore();
    }

    // Baseline file remained strictly untouched
    expect(fs.readFileSync(baselinePath).equals(baselineBefore)).toBe(true);

    // Core verification assertions
    expect(report.od1Applied).toEqual({
      deletedRelease1668_2: true,
      updated1668_1: true,
      updated1667_1: true,
      swappedJournals: true,
    });
    expect(report.c3RecomputedCount).toBeGreaterThanOrEqual(1);
    expect(report.consolidatedDuplicateCanonicalsCount).toBeGreaterThanOrEqual(
      1,
    );
    expect(report.c4dUnlinked.some((u) => u.releaseId === '2001-1')).toBe(true);
    expect(report.od2DeletedIds).toEqual(['38-2']);
    expect(report.od3DeletedIds).toEqual(['57049-3', '3132-1', '10088-1']);
    expect(report.stepGhDeletedIds).toEqual(['64500-1']);
    expect(report.remainingTrackedUnverifiedCount).toBe(0);
    expect(report.replayVerified).toBe(true);
    expect(report.costGuardDryRun.passed).toBe(true);
    expect(report.costGuardDryRun.fullTableScans).toBe(0);

    const stagedDb = new Database(stagedPath, { readonly: true });
    try {
      // OD1 splits + journal swap + notes propagation verified
      expect(
        stagedDb
          .prepare(
            `SELECT canonical_release_id, rom_name, publisher, notes FROM game_releases WHERE id = '1667-1'`,
          )
          .get(),
      ).toEqual({
        canonical_release_id: 1191405,
        rom_name: null,
        publisher: null,
        notes: 'Complete on cart',
      });
      expect(
        stagedDb
          .prepare(
            `SELECT canonical_release_id, publisher, notes FROM game_releases WHERE id = '1668-1'`,
          )
          .get(),
      ).toEqual({
        canonical_release_id: 1191406,
        publisher: null,
        notes: 'Download updates to version 2.0.3 (Special Reserve Games)',
      });
      expect(
        stagedDb
          .prepare(`SELECT id FROM game_releases WHERE id = '1668-2'`)
          .get(),
      ).toBeUndefined();
      expect(
        stagedDb
          .prepare(
            `SELECT id, release_id, merchant FROM journal_entries ORDER BY id`,
          )
          .all(),
      ).toEqual([
        { id: 1757, release_id: '1667-1', merchant: 'Amazon' },
        { id: 1758, release_id: '1668-1', merchant: 'Special Reserve Games' },
      ]);

      // Romancing SaGa 3: Destinies United linked to 1208102
      expect(
        stagedDb
          .prepare(
            `SELECT canonical_release_id FROM game_releases WHERE id = '62096-1'`,
          )
          .get(),
      ).toEqual({ canonical_release_id: 1208102 });

      // C3/A1 duplicate canonical consolidated onto higher-priority nscollectors row 5003
      expect(
        stagedDb
          .prepare(`SELECT id FROM canonical_releases WHERE id = 5002`)
          .get(),
      ).toBeUndefined();
      expect(
        stagedDb
          .prepare(
            `SELECT canonical_release_id FROM game_releases WHERE id = '2002-1'`,
          )
          .get(),
      ).toEqual({ canonical_release_id: 5003 });

      // Option 2A verified 4010-1 and 4257-1
      expect(
        stagedDb
          .prepare(
            `SELECT verified_source FROM game_releases WHERE id = '4010-1'`,
          )
          .get(),
      ).toEqual({ verified_source: 'curated_physical' });
      expect(
        stagedDb
          .prepare(
            `SELECT verified_source FROM game_releases WHERE id = '4257-1'`,
          )
          .get(),
      ).toEqual({ verified_source: 'curated_physical' });

      // C4d unlinked Persona 4 Golden from Persona 5 Royal (and untracked cleanup deleted it)
      expect(
        stagedDb
          .prepare(`SELECT id FROM game_releases WHERE id = '2001-1'`)
          .get(),
      ).toBeUndefined();

      // D3 auto-wishlisted verified Metroid Prime Remastered (2003-1) but NOT unverified stub 2006-1
      expect(
        stagedDb
          .prepare(
            `SELECT ownership_status FROM user_game_releases WHERE user_id = 1 AND release_id = '2003-1'`,
          )
          .get(),
      ).toEqual({ ownership_status: 2 });
      expect(
        stagedDb
          .prepare(`SELECT id FROM game_releases WHERE id = '2006-1'`)
          .get(),
      ).toBeUndefined();

      // Orphan 0-release game 2004 removed; user_games-referenced 2005 retained
      expect(
        stagedDb
          .prepare(`SELECT stable_id FROM games WHERE stable_id = 2004`)
          .get(),
      ).toBeUndefined();
      expect(
        stagedDb
          .prepare(`SELECT stable_id FROM games WHERE stable_id = 2005`)
          .get(),
      ).toEqual({ stable_id: 2005 });

      // C1 picked 2019 Standard retail row over 2025 Reprint when game_release date is 2019-05-01
      expect(
        stagedDb
          .prepare(
            `SELECT canonical_release_id FROM game_releases WHERE id = '2007-1'`,
          )
          .get(),
      ).toEqual({ canonical_release_id: 5006 });

      // Same-game duplicate takeover (#3130-1 Owned took over 5008 from #3130-6, deleting #3130-6)
      expect(report.consolidatedDuplicateReleasesCount).toBe(2);
      expect(
        stagedDb
          .prepare(
            `SELECT canonical_release_id FROM game_releases WHERE id = '3130-1'`,
          )
          .get(),
      ).toEqual({ canonical_release_id: 5008 });
      expect(
        stagedDb
          .prepare(`SELECT id FROM game_releases WHERE id = '3130-6'`)
          .get(),
      ).toBeUndefined();
      expect(
        stagedDb
          .prepare(
            `SELECT ownership_status FROM user_game_releases WHERE user_id = 1 AND release_id = '3130-1'`,
          )
          .get(),
      ).toEqual({ ownership_status: 1 });

      // Switch 2 GKC stale unlinked duplicate (#59475-5) consolidated onto #59475-10
      expect(
        stagedDb
          .prepare(`SELECT id FROM game_releases WHERE id = '59475-5'`)
          .get(),
      ).toBeUndefined();
      expect(
        stagedDb
          .prepare(
            `SELECT canonical_release_id FROM game_releases WHERE id = '59475-10'`,
          )
          .get(),
      ).toEqual({ canonical_release_id: 5009 });

      // Approved Step G->H non-physical stub removed along with its orphan 0-release game
      expect(
        stagedDb
          .prepare(`SELECT id FROM game_releases WHERE id = '64500-1'`)
          .get(),
      ).toBeUndefined();
      expect(
        stagedDb
          .prepare(`SELECT stable_id FROM games WHERE stable_id = 64500`)
          .get(),
      ).toBeUndefined();
    } finally {
      stagedDb.close();
    }
  });
});
