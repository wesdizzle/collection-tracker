import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  auditSqlCost,
  auditSqlDataInvariants,
  diffSqliteSchema,
  extractTargetTable,
  isSecondaryIndexOrigin,
  runCollectionStaticSchemaCostGuard,
  runWithD1CostGuard,
  SCHEMA_SQL_PATH,
  splitSqlStatements,
} from './d1_cost_guard.js';

describe('d1_cost_guard', () => {
  const tempFiles: string[] = [];

  function createTempPath(prefix: string, ext: string): string {
    const filePath = path.join(
      os.tmpdir(),
      `${prefix}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`,
    );
    tempFiles.push(filePath);
    return filePath;
  }

  afterEach(() => {
    for (const file of tempFiles.splice(0)) {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    }
  });

  it('classifies SQLite PRAGMA index_list origins accurately across rowid and WITHOUT ROWID tables', () => {
    expect(isSecondaryIndexOrigin('c')).toBe(true);
    expect(isSecondaryIndexOrigin('u')).toBe(true);
    expect(isSecondaryIndexOrigin('pk', false)).toBe(true);
    expect(isSecondaryIndexOrigin('pk', true)).toBe(false);
  });

  it('counts explicit CREATE INDEX (c), inline UNIQUE (u), and rowid PK (pk) while excluding WITHOUT ROWID PK (pk)', () => {
    const baselinePath = createTempPath('baseline', '.db');
    const sqlPath = createTempPath('migration', '.sql');

    const db = new Database(baselinePath);
    db.exec(`
      CREATE TABLE toys (
        id TEXT UNIQUE,
        name TEXT NOT NULL,
        line TEXT NOT NULL
      );
      CREATE INDEX idx_toys_line ON toys (line);

      CREATE TABLE journal_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        UNIQUE (user_id, item_type, item_id)
      );

      CREATE TABLE user_toys (
        user_id INTEGER NOT NULL,
        toy_id TEXT NOT NULL,
        PRIMARY KEY (user_id, toy_id)
      ) WITHOUT ROWID;
      CREATE INDEX idx_ut_toy ON user_toys (toy_id);
    `);
    db.close();

    fs.writeFileSync(
      sqlPath,
      `
      INSERT INTO toys (id, name, line) VALUES ('t1', 'Mario', 'Amiibo');
      INSERT INTO journal_entries (user_id, item_type, item_id) VALUES (1, 'toy', 't1');
      INSERT INTO user_toys (user_id, toy_id) VALUES (1, 't1');
    `,
      'utf8',
    );

    const report = auditSqlCost(sqlPath, 100, baselinePath);

    // toys has 1 inline UNIQUE ('u') + 1 explicit CREATE INDEX ('c') => K = 2, multiplier = 3
    expect(report.tableBreakdown['toys']).toEqual({
      rowsChanged: 1,
      secondaryIndexes: 2,
      multiplier: 3,
      billableWrites: 3,
    });

    // journal_entries has 1 inline UNIQUE ('u') => K = 1, multiplier = 2
    expect(report.tableBreakdown['journal_entries']).toEqual({
      rowsChanged: 1,
      secondaryIndexes: 1,
      multiplier: 2,
      billableWrites: 2,
    });

    // user_toys is WITHOUT ROWID: PK ('pk') is base table storage (1 write) + 1 secondary index ('c') => K = 1, multiplier = 2
    expect(report.tableBreakdown['user_toys']).toEqual({
      rowsChanged: 1,
      secondaryIndexes: 1,
      multiplier: 2,
      billableWrites: 2,
    });

    expect(report.totalBillableWrites).toBe(7);
    expect(report.isWithinBudget).toBe(true);
  });

  it('preserves existing rowid PK and inline UNIQUE index counts when CREATE INDEX is executed in a migration', () => {
    const baselinePath = createTempPath('baseline_idx', '.db');
    const sqlPath = createTempPath('migration_idx', '.sql');

    const db = new Database(baselinePath);
    db.exec(`
      CREATE TABLE platforms (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL
      );
      INSERT INTO platforms (id, name) VALUES ('nes', 'Nintendo Entertainment System');
      INSERT INTO platforms (id, name) VALUES ('snes', 'Super Nintendo');
    `);
    db.close();

    fs.writeFileSync(
      sqlPath,
      `
      CREATE INDEX idx_platforms_name_2 ON platforms (name);
      INSERT INTO platforms (id, name) VALUES ('n64', 'Nintendo 64');
    `,
      'utf8',
    );

    const report = auditSqlCost(sqlPath, 100, baselinePath);
    // platforms is a standard rowid table with id TEXT PRIMARY KEY ('pk' = 1) + name UNIQUE ('u' = 1) => K starts at 2.
    // Creating idx_platforms_name_2 ('c') populates 2 existing rows (2 writes) and increases K from 2 to 3 (multiplier = 4).
    // Inserting 'n64' then incurs 1 * 4 = 4 writes. Total = 2 + 4 = 6 writes.
    expect(report.tableBreakdown['platforms'].secondaryIndexes).toBe(3);
    expect(report.tableBreakdown['platforms'].multiplier).toBe(4);
    expect(report.tableBreakdown['platforms'].billableWrites).toBe(6);
  });

  it('splits SQL statements and extracts target tables accurately', () => {
    const stmts = splitSqlStatements(
      `-- comment with ; semicolon\nINSERT INTO games (id, title) VALUES ('g1', 'A;B'); UPDATE toys SET name = 'X' WHERE id = 't1';`,
    );
    expect(stmts).toHaveLength(2);
    expect(extractTargetTable(stmts[0])).toBe('games');
    expect(extractTargetTable(stmts[1])).toBe('toys');
  });

  it('passes static schema index bounds and EXPLAIN QUERY PLAN checks against migrations/schema.sql', () => {
    const result = runCollectionStaticSchemaCostGuard();
    expect(result.errors).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it('catches query plan regressions in upcoming IGDB and passive release_date backfill queries when key indexes are missing', () => {
    const schemaWithoutReleaseDateIdx = createTempPath(
      'schema_missing_idx',
      '.sql',
    );
    const schemaSql = fs.readFileSync(SCHEMA_SQL_PATH, 'utf8');
    fs.writeFileSync(
      schemaWithoutReleaseDateIdx,
      schemaSql.replace(
        /CREATE INDEX IF NOT EXISTS idx_game_releases_release_date[^;]*;/i,
        '',
      ),
      'utf8',
    );

    const result = runCollectionStaticSchemaCostGuard(
      schemaWithoutReleaseDateIdx,
    );
    expect(result.passed).toBe(false);
    expect(
      result.errors.some((e) => e.includes('idx_game_releases_release_date')),
    ).toBe(true);
  });

  it('detects missing oidc_sub column and new indexes via diffSqliteSchema', () => {
    const baselinePath = createTempPath('legacy_baseline', '.db');
    const db = new Database(baselinePath);
    db.exec(fs.readFileSync(SCHEMA_SQL_PATH, 'utf8'));
    db.exec('DROP INDEX IF EXISTS idx_users_oidc_sub;');
    db.close();

    const diff = diffSqliteSchema(baselinePath, SCHEMA_SQL_PATH);
    expect(diff.inSync).toBe(false);
    expect(diff.additiveSql.some((s) => s.includes('idx_users_oidc_sub'))).toBe(
      true,
    );
  });

  it('enforces ownership precedence, part state, and journal link invariants via auditSqlDataInvariants', () => {
    const baselinePath = createTempPath('inv_baseline', '.db');
    const sqlPath = createTempPath('inv_sql', '.sql');

    const db = new Database(baselinePath);
    db.exec(`
      CREATE TABLE games (stable_id INTEGER PRIMARY KEY, id TEXT, title TEXT, platform_id INTEGER);
      CREATE TABLE toys (stable_id INTEGER PRIMARY KEY, id TEXT, name TEXT);
      CREATE TABLE game_releases (id TEXT PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(stable_id) ON DELETE CASCADE);
      CREATE TABLE user_game_releases (
        user_id INTEGER NOT NULL,
        release_id TEXT NOT NULL REFERENCES game_releases(id) ON DELETE CASCADE,
        ownership_status INTEGER NOT NULL DEFAULT 0,
        has_media INTEGER NOT NULL DEFAULT 0,
        has_case INTEGER NOT NULL DEFAULT 0,
        has_manual INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, release_id)
      ) WITHOUT ROWID;
      CREATE TABLE journal_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL
      );

      INSERT INTO games (stable_id, id, title, platform_id) VALUES (10, '10', 'Owned Game', 26);
      INSERT INTO games (stable_id, id, title, platform_id) VALUES (11, '11', 'Ghost Stub', 26);
      INSERT INTO game_releases (id, game_id) VALUES ('10-1', 10), ('10-2', 10);
      INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media, has_case, has_manual)
        VALUES (1, '10-1', 1, 1, 1, 1);
      INSERT INTO journal_entries (id, user_id, item_type, item_id) VALUES (100, 1, 'game', '10');
    `);
    db.close();

    // 1. Static check blocks MAX(ownership_status)
    fs.writeFileSync(
      sqlPath,
      `INSERT INTO user_game_releases (user_id, release_id, ownership_status) VALUES (1, '10-1', 2)
       ON CONFLICT(user_id, release_id) DO UPDATE SET ownership_status = MAX(user_game_releases.ownership_status, excluded.ownership_status);`,
      'utf8',
    );
    const maxCheck = auditSqlDataInvariants(sqlPath, baselinePath);
    expect(maxCheck.passed).toBe(false);
    expect(maxCheck.errors[0]).toContain('MAX(...ownership_status...)');

    // 2. Blocks Owned -> Seeking downgrade
    fs.writeFileSync(
      sqlPath,
      `UPDATE user_game_releases SET ownership_status = 2 WHERE user_id = 1 AND release_id = '10-1';`,
      'utf8',
    );
    const lossCheck = auditSqlDataInvariants(sqlPath, baselinePath);
    expect(lossCheck.passed).toBe(false);
    expect(
      lossCheck.errors.some((e) => e.includes('Ownership regression detected')),
    ).toBe(true);
    expect(
      auditSqlDataInvariants(sqlPath, baselinePath, {
        allowOwnershipLoss: true,
      }).errors.some((e) => e.includes('Ownership regression detected')),
    ).toBe(false);

    // 3. Blocks Seeking/Unowned row with has_case = 1 or has_manual = 1
    fs.writeFileSync(
      sqlPath,
      `INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_case, has_manual) VALUES (1, '10-2', 2, 1, 0);`,
      'utf8',
    );
    const partsCheck = auditSqlDataInvariants(sqlPath, baselinePath);
    expect(partsCheck.passed).toBe(false);
    expect(partsCheck.errors[0]).toContain('has_case/has_manual = 1');

    // 4. Blocks deleting a game still referenced by journal_entries
    fs.writeFileSync(
      sqlPath,
      `DELETE FROM game_releases WHERE game_id = 10; DELETE FROM games WHERE stable_id = 10;`,
      'utf8',
    );
    const journalCheck = auditSqlDataInvariants(sqlPath, baselinePath, {
      allowOwnershipLoss: true,
    });
    expect(journalCheck.passed).toBe(false);
    expect(
      journalCheck.errors.some((e) => e.includes('Orphaned 1 journal_entries')),
    ).toBe(true);

    // 5. Allows clean ownership transfer & orphan stub delete
    fs.writeFileSync(
      sqlPath,
      `DELETE FROM games WHERE stable_id = 11;`,
      'utf8',
    );
    const cleanCheck = auditSqlDataInvariants(sqlPath, baselinePath);
    expect(cleanCheck.passed).toBe(true);
    expect(cleanCheck.errors).toEqual([]);

    // 6. Guards Seeking (2), has_media = 1, and journal deletions unless explicitly allowlisted
    const baseline2 = new Database(baselinePath);
    baseline2.exec(`
      INSERT INTO games (stable_id, id, title, platform_id) VALUES (12, '12', 'Wishlist Game', 49);
      INSERT INTO game_releases (id, game_id) VALUES ('12-1', 12);
      INSERT INTO user_game_releases (user_id, release_id, ownership_status, has_media)
        VALUES (1, '12-1', 2, 1);
    `);
    baseline2.close();

    fs.writeFileSync(
      sqlPath,
      `DELETE FROM user_game_releases WHERE release_id = '12-1'; DELETE FROM game_releases WHERE id = '12-1';`,
      'utf8',
    );
    const blockedWishlistLoss = auditSqlDataInvariants(sqlPath, baselinePath);
    expect(blockedWishlistLoss.passed).toBe(false);
    expect(
      blockedWishlistLoss.errors.some((e) =>
        e.includes('Wishlist/Ordered/PrioritySeeking regression'),
      ),
    ).toBe(true);
    expect(
      blockedWishlistLoss.errors.some((e) =>
        e.includes('Media part (has_media = 1) regression'),
      ),
    ).toBe(true);

    const allowedWishlistLoss = auditSqlDataInvariants(sqlPath, baselinePath, {
      allowReleaseStateRemoval: ['12-1'],
    });
    expect(allowedWishlistLoss.passed).toBe(true);

    // 7. Blocks direct journal deletion
    fs.writeFileSync(
      sqlPath,
      `DELETE FROM journal_entries WHERE id = 100;`,
      'utf8',
    );
    const blockedJournalDelete = auditSqlDataInvariants(sqlPath, baselinePath);
    expect(blockedJournalDelete.passed).toBe(false);
    expect(
      blockedJournalDelete.errors.some((e) =>
        e.includes('Deleted 1 journal_entries'),
      ),
    ).toBe(true);

    // 8. Validates Option 2A seed script executes cleanly and passes cost & invariant guards
    const option2aDbPath = createTempPath('option2a_schema', '.db');
    const option2aDb = new Database(option2aDbPath);
    option2aDb.exec(fs.readFileSync(SCHEMA_SQL_PATH, 'utf8'));
    option2aDb.close();
    const option2aSeedPath = path.resolve(
      process.cwd(),
      'migrations',
      'seed_undumped_physical_releases.sql',
    );
    const option2aReport = auditSqlCost(option2aSeedPath, 50, option2aDbPath);
    expect(option2aReport.isWithinBudget).toBe(true);
    const option2aInv = auditSqlDataInvariants(
      option2aSeedPath,
      option2aDbPath,
    );
    expect(option2aInv.passed).toBe(true);

    // 9. Validates release/toy scoped journal_entries orphan & deletion guards
    const relJournalBase = createTempPath('rel_journal_base', '.db');
    const relDb = new Database(relJournalBase);
    relDb.exec(fs.readFileSync(SCHEMA_SQL_PATH, 'utf8'));
    relDb.exec(`
      INSERT INTO users (id, username) VALUES (1, 'alice');
      INSERT INTO games (stable_id, id, title, platform_id) VALUES (50, '50', 'Test Game', 26);
      INSERT INTO game_releases (id, game_id, region) VALUES ('50-1', 50, 'USA');
      INSERT INTO journal_entries (id, user_id, release_id, toy_id, merchant) VALUES (200, 1, '50-1', NULL, 'eBay');
    `);
    relDb.close();

    fs.writeFileSync(
      sqlPath,
      `DELETE FROM journal_entries WHERE id = 200;`,
      'utf8',
    );
    const blockedRelDel = auditSqlDataInvariants(sqlPath, relJournalBase);
    expect(blockedRelDel.passed).toBe(false);
    expect(
      blockedRelDel.errors.some((e) => e.includes('Deleted 1 journal_entries')),
    ).toBe(true);

    const allowedRelDel = auditSqlDataInvariants(sqlPath, relJournalBase, {
      allowReleaseStateRemoval: ['50-1'],
    });
    expect(allowedRelDel.passed).toBe(true);
  });

  it('executes remote-mode SQL in byte-bounded batches, syncs baselineDb per batch, and cleans up temp batch files without touching data/', () => {
    const baselinePath = createTempPath('batch_baseline', '.db');
    const sqlPath = createTempPath('batch_migration', '.sql');
    const logPath = createTempPath('batch_migrations_log', '.json');

    const db = new Database(baselinePath);
    db.exec(`
      CREATE TABLE sync_state (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      ) WITHOUT ROWID;
    `);
    db.close();

    // Generate enough INSERT statements (~6KB) so batchBytes=4096 splits into >= 2 batches
    const stmts: string[] = [];
    for (let i = 0; i < 60; i++) {
      stmts.push(
        `INSERT INTO sync_state (key, value) VALUES ('k_${String(i).padStart(3, '0')}', '${'x'.repeat(80)}');`,
      );
    }
    fs.writeFileSync(sqlPath, stmts.join('\n'), 'utf8');

    const observedBatches: Array<{
      path: string;
      idx: number;
      total: number;
      sizeBytes: number;
    }> = [];
    const report = runWithD1CostGuard({
      sqlFilePath: sqlPath,
      baselineDbPath: baselinePath,
      migrationsLogPath: logPath,
      maxWrites: 500,
      confirm: true,
      batchBytes: 4096,
      execBatchFn: (batchSqlPath, idx, total) => {
        expect(fs.existsSync(batchSqlPath)).toBe(true);
        observedBatches.push({
          path: batchSqlPath,
          idx,
          total,
          sizeBytes: fs.statSync(batchSqlPath).size,
        });
      },
    });

    expect(report.totalRowsChanged).toBe(60);
    expect(observedBatches.length).toBeGreaterThanOrEqual(2);
    for (const b of observedBatches) {
      expect(b.sizeBytes).toBeLessThanOrEqual(4096);
      expect(fs.existsSync(b.path)).toBe(false);
    }

    const updatedDb = new Database(baselinePath, { readonly: true });
    const countRow = updatedDb
      .prepare('SELECT COUNT(*) AS cnt FROM sync_state')
      .get() as { cnt: number };
    updatedDb.close();
    expect(countRow.cnt).toBe(60);

    const logData = JSON.parse(fs.readFileSync(logPath, 'utf8')) as Array<{
      batches?: number;
      rowsChanged?: number;
    }>;
    expect(logData).toHaveLength(1);
    expect(logData[0].rowsChanged).toBe(60);
    expect(logData[0].batches).toBe(observedBatches.length);
  });
});
