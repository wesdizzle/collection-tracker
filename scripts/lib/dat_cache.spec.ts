/**
 * @file dat_cache.spec.ts
 * @description Unit tests for the platform-level DAT release caching layer.
 * Validates platform string matching, region/variant parsing, and JSON cache serialization.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import {
  isPlatformMatch,
  extractRegions,
  extractVariants,
  isIgnoredFormatRelease,
  findDatFilesForPlatform,
  getPlatformDatReleases,
} from './dat_cache.js';

describe('DAT Cache', () => {
  let mockDb: Database.Database;
  const tempDir = path.join(process.cwd(), 'scripts', 'temp');
  const datsDir = path.join(process.cwd(), 'dats');
  const testDatPath = path.join(
    datsDir,
    'Nintendo - Game Boy Advance - Datfile (Test).xml',
  );

  beforeEach(() => {
    // Set up in-memory database for testing platforms
    mockDb = new Database(':memory:');
    mockDb.exec(`
      CREATE TABLE platforms (
        id INTEGER PRIMARY KEY,
        name TEXT,
        display_name TEXT
      );
    `);

    // Ensure the directories exist
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }
    if (!fs.existsSync(datsDir)) {
      fs.mkdirSync(datsDir, { recursive: true });
    }
  });

  afterEach(() => {
    // Clean up created files
    if (fs.existsSync(testDatPath)) {
      fs.unlinkSync(testDatPath);
    }
    const cacheFile = path.join(tempDir, 'dat_cache_24.json');
    if (fs.existsSync(cacheFile)) {
      fs.unlinkSync(cacheFile);
    }
    mockDb.close();
  });

  describe('isPlatformMatch', () => {
    it('should match standard platform names exactly or by cleaned name', () => {
      const platform = {
        id: 24,
        name: 'Game Boy Advance',
        display_name: 'Game Boy Advance',
      };
      expect(isPlatformMatch('Nintendo - Game Boy Advance', platform)).toBe(
        true,
      );
      expect(isPlatformMatch('Game Boy Advance (Parent-Clone)', platform)).toBe(
        true,
      );
    });

    it('should handle custom mapping overrides correctly', () => {
      const gbaPlatform = {
        id: 24,
        name: 'Game Boy Advance',
        display_name: 'Game Boy Advance',
      };
      expect(isPlatformMatch('Nintendo - Game Boy Advance', gbaPlatform)).toBe(
        true,
      );

      const genesisPlatform = {
        id: 29,
        name: 'Sega Genesis',
        display_name: 'Sega Genesis',
      };
      expect(
        isPlatformMatch('Sega - Mega Drive - Genesis', genesisPlatform),
      ).toBe(true);
    });

    it('should return false for mismatched platforms', () => {
      const platform = {
        id: 24,
        name: 'Game Boy Advance',
        display_name: 'Game Boy Advance',
      };
      expect(isPlatformMatch('Nintendo - Game Boy Color', platform)).toBe(
        false,
      );
    });
  });

  describe('extractRegions', () => {
    it('should parse USA and Europe region codes correctly', () => {
      expect(
        extractRegions('Sonic Advance (USA, Europe) (En,Fr,De,Es,It)'),
      ).toBe('USA, Europe');
      expect(extractRegions('Pokemon Ruby (Japan)')).toBe('Japan');
    });

    it('should return null if no region matches are found', () => {
      expect(extractRegions('Custom Homebrew Game (Demo)')).toBeNull();
    });
  });

  describe('extractVariants', () => {
    it('should parse revision and beta variants correctly', () => {
      expect(extractVariants('Super Mario Advance (USA) (Rev 1)')).toBe(
        'Rev 1',
      );
      expect(extractVariants('Metroid Fusion (USA) (Beta)')).toBe('Beta');
    });

    it('should filter out languages and regions from variant extraction', () => {
      expect(extractVariants('Sonic Advance (USA) (En,Fr,De)')).toBeNull();
    });
  });

  describe('isIgnoredFormatRelease', () => {
    it('should ignore blacklisted extensions', () => {
      expect(isIgnoredFormatRelease('Game', 'game.pkg')).toBe(true);
      expect(isIgnoredFormatRelease('Game', 'game.unh')).toBe(true);
      expect(isIgnoredFormatRelease('Game', 'game.gba')).toBe(false);
    });

    it('should allow .psv and .zip archives and disallow .bin and .vpk on platform 33', () => {
      expect(isIgnoredFormatRelease('Game', 'game.bin', 33)).toBe(true);
      expect(isIgnoredFormatRelease('Game', 'game.psv', 33)).toBe(false);
      expect(isIgnoredFormatRelease('Game', 'game.vpk', 33)).toBe(true);
      expect(isIgnoredFormatRelease('Game', 'game.zip', 33)).toBe(false);
      expect(isIgnoredFormatRelease('Game', 'game.7z', 33)).toBe(false);
    });

    it('should ignore extracted compilation ROMs and digital-only releases', () => {
      // Super Mario Sunshine extracted from Switch compilation
      expect(
        isIgnoredFormatRelease(
          'Super Mario Sunshine (World)',
          'Super Mario Sunshine (World) (En,Ja,Fr,De,Es,It) (Super Mario 3D All-Stars).iso',
          20,
        ),
      ).toBe(true);

      // Animal Crossing NES minigame extracts
      expect(
        isIgnoredFormatRelease(
          'Baseball (USA, Europe)',
          'Baseball (USA, Europe) (Animal Crossing).nes',
          13,
        ),
      ).toBe(true);

      // GameCube compilation extracts on N64
      expect(
        isIgnoredFormatRelease(
          'Legend of Zelda, The - Ocarina of Time (USA)',
          'Legend of Zelda, The - Ocarina of Time (USA) (GameCube).z64',
          17,
        ),
      ).toBe(true);

      // Zelda Collection extract on NES
      expect(
        isIgnoredFormatRelease(
          'Zelda II - The Adventure of Link (USA)',
          'Zelda II - The Adventure of Link (USA) (Zelda Collection).nes',
          13,
        ),
      ).toBe(true);

      // Digital-only release tag
      expect(
        isIgnoredFormatRelease(
          "Wonder Boy III - The Dragon's Trap (World)",
          "Wonder Boy III - The Dragon's Trap (World) (Digital).sms",
          36,
        ),
      ).toBe(true);

      // Legacy compilation extracts
      expect(
        isIgnoredFormatRelease(
          'Combat (USA, Europe) (Atari Anthology)',
          'Combat (USA, Europe) (Atari Anthology).a26',
          2,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Mighty Final Fight (USA)',
          'Mighty Final Fight (USA) (Capcom Classics Mini Mix).nes',
          13,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Golden Axe (USA) (Rev B)',
          'Golden Axe (USA) (Rev B) (Sega Smash Pack).md',
          37,
        ),
      ).toBe(true);

      // Preserves authentic physical releases
      expect(
        isIgnoredFormatRelease('Asteroids (USA)', 'Asteroids (USA).a26', 2),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Super Mario Sunshine (USA, Canada)',
          'Super Mario Sunshine (USA, Canada).iso',
          20,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Super Mario 3D All-Stars (World)',
          'Super Mario 3D All-Stars (World) (Rev 1.0.0).xci',
          26,
        ),
      ).toBe(false);

      // Filters .bcn, cartridge host-emulator extracts, add-ons category, and factory/diagnostic ROMs
      expect(isIgnoredFormatRelease('Beacon File', 'game.bcn', 19)).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Yu-Gi-Oh! Duel Monsters (Japan) (Early Days Collection)',
          'Yu-Gi-Oh! Duel Monsters (Japan) (Early Days Collection).gb',
          17,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Contra (USA) (Steam)',
          'Contra (USA) (Steam).nes',
          13,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Phantasy Star (Japan) (Sega Ages)',
          'Phantasy Star (Japan) (Sega Ages).sms',
          11,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          "Castlevania (USA) (Konami Collector's Series)",
          "Castlevania (USA) (Konami Collector's Series).nes",
          13,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'SuFami Turbo (Japan)',
          'SuFami Turbo (Japan).st',
          15,
          'Add-Ons',
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'PP-AA01 - Pusher - Program (USA)',
          'PP-AA01 - Pusher - Program (USA).gba',
          19,
        ),
      ).toBe(true);

      // Preserves boutique reissues, authentic retail editions, and Educational cartridges
      expect(
        isIgnoredFormatRelease(
          'Shantae (USA) (Limited Run Games)',
          'Shantae (USA) (Limited Run Games).gbc',
          18,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Holy Diver (USA) (Retro-Bit)',
          'Holy Diver (USA) (Retro-Bit).nes',
          13,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Sonic the Hedgehog (Europe) (Sega Classic)',
          'Sonic the Hedgehog (Europe) (Sega Classic).md',
          14,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Super Mario 64 (Japan) (Shindou Edition)',
          'Super Mario 64 (Japan) (Shindou Edition).z64',
          16,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Fire Emblem (Japan) (Disk Writer)',
          'Fire Emblem (Japan) (Disk Writer).fds',
          13,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Mario Is Missing! (USA)',
          'Mario Is Missing! (USA).sfc',
          15,
          'Educational',
        ),
      ).toBe(false);
    });
  });

  describe('getPlatformDatReleases', () => {
    it('should load XML DAT and generate JSON cache on demand', () => {
      // 1. Seed the GBA platform in mock database
      mockDb
        .prepare(
          'INSERT INTO platforms (id, name, display_name) VALUES (?, ?, ?)',
        )
        .run(24, 'Game Boy Advance', 'Game Boy Advance');

      // 2. Create a mock GBA XML DAT file
      const xmlContent = `<?xml version="1.0"?>
<datafile>
    <header>
        <name>Nintendo - Game Boy Advance</name>
        <description>Nintendo - Game Boy Advance (Parent-Clone)</description>
    </header>
    <game name="Super Mario Advance (USA, Europe)">
        <description>Super Mario Advance (USA, Europe)</description>
        <rom name="Super Mario Advance (USA, Europe).gba" size="4194304" crc="1234abcd"/>
    </game>
</datafile>`;
      fs.writeFileSync(testDatPath, xmlContent, 'utf-8');

      // 3. Trigger cache retrieval/compilation
      const releases = getPlatformDatReleases(mockDb, 24);

      expect(releases).toHaveLength(1);
      expect(releases[0].name).toBe('Super Mario Advance (USA, Europe)');
      expect(releases[0].romName).toBe('Super Mario Advance (USA, Europe).gba');
      expect(releases[0].romCrc).toBe('1234abcd');
      expect(releases[0].region).toBe('USA, Europe');

      // 4. Verify that the JSON cache file was generated
      const cacheFile = path.join(tempDir, 'dat_cache_24.json');
      expect(fs.existsSync(cacheFile)).toBe(true);

      const cachedRaw = fs.readFileSync(cacheFile, 'utf8');
      const cachedData = JSON.parse(cachedRaw);
      expect(cachedData).toHaveLength(1);
      expect(cachedData[0].name).toBe('Super Mario Advance (USA, Europe)');
    });

    it('should combine both Redump Jaguar CD and No-Intro Atari Jaguar DAT files for platform 6', () => {
      mockDb
        .prepare(
          'INSERT INTO platforms (id, name, display_name) VALUES (?, ?, ?)',
        )
        .run(6, 'Atari Jaguar', 'Atari Jaguar');

      const noIntroDir = path.join(datsDir, 'No-Intro');
      fs.mkdirSync(noIntroDir, { recursive: true });
      const cdDat = path.join(datsDir, 'Atari - Jaguar CD - Test.dat');
      const cartDat = path.join(
        noIntroDir,
        'Atari - Atari Jaguar (ROM) - Test.dat',
      );
      const jagCache = path.join(tempDir, 'dat_cache_6.json');

      try {
        fs.writeFileSync(
          cdDat,
          `<datafile><header><name>Atari - Jaguar CD Interactive Multimedia System</name></header><game name="Blue Lightning (USA)"><rom name="Blue Lightning (USA).cue" size="100" crc="11112222"/></game></datafile>`,
          'utf8',
        );
        fs.writeFileSync(
          cartDat,
          `<datafile><header><name>Atari - Atari Jaguar (ROM)</name></header><game name="Doom (World)"><rom name="Doom (World).rom" size="200" crc="4ca68830"/></game></datafile>`,
          'utf8',
        );

        const matches = findDatFilesForPlatform(mockDb, 6);
        expect(matches.length).toBeGreaterThanOrEqual(2);
        const releases = getPlatformDatReleases(mockDb, 6);
        const romNames = releases.map((r) => r.romName);
        expect(romNames).toContain('Blue Lightning (USA).cue');
        expect(romNames).toContain('Doom (World).rom');
      } finally {
        if (fs.existsSync(cdDat)) fs.unlinkSync(cdDat);
        if (fs.existsSync(cartDat)) fs.unlinkSync(cartDat);
        if (fs.existsSync(jagCache)) fs.unlinkSync(jagCache);
      }
    });

    it('should combine sibling No-Intro DAT sets for multi-DAT cartridge platforms (SNES 15 + Sufami Turbo)', () => {
      mockDb
        .prepare(
          'INSERT INTO platforms (id, name, display_name) VALUES (?, ?, ?)',
        )
        .run(
          15,
          'Super Nintendo Entertainment System',
          'Super Nintendo Entertainment System / Super Famicom',
        );

      const noIntroDir = path.join(datsDir, 'No-Intro');
      fs.mkdirSync(noIntroDir, { recursive: true });
      const stDat = path.join(noIntroDir, 'Nintendo - Sufami Turbo - Test.dat');
      const snesDat = path.join(
        noIntroDir,
        'Nintendo - Super Nintendo Entertainment System - Test.dat',
      );
      const snesCache = path.join(tempDir, 'dat_cache_15.json');

      try {
        fs.writeFileSync(
          stDat,
          `<datafile><header><name>Nintendo - Sufami Turbo</name></header><game name="Bishoujo Senshi Sailor Moon Sailor Stars - Fuwafuwa Panic 2 (Japan)"><rom name="Bishoujo Senshi Sailor Moon Sailor Stars - Fuwafuwa Panic 2 (Japan).st" size="100" crc="aaaabbbb"/></game></datafile>`,
          'utf8',
        );
        fs.writeFileSync(
          snesDat,
          `<datafile><header><name>Nintendo - Super Nintendo Entertainment System</name></header><game name="Chrono Trigger (USA)"><rom name="Chrono Trigger (USA).sfc" size="200" crc="ccccdddd"/></game></datafile>`,
          'utf8',
        );

        const matches = findDatFilesForPlatform(mockDb, 15);
        expect(matches.length).toBeGreaterThanOrEqual(2);
        const releases = getPlatformDatReleases(mockDb, 15);
        const romNames = releases.map((r) => r.romName);
        expect(romNames).toContain('Chrono Trigger (USA).sfc');
        expect(romNames).toContain(
          'Bishoujo Senshi Sailor Moon Sailor Stars - Fuwafuwa Panic 2 (Japan).st',
        );
      } finally {
        if (fs.existsSync(stDat)) fs.unlinkSync(stDat);
        if (fs.existsSync(snesDat)) fs.unlinkSync(snesDat);
        if (fs.existsSync(snesCache)) fs.unlinkSync(snesCache);
      }
    });
  });
});
