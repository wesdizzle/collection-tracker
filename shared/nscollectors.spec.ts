import { describe, it, expect } from 'vitest';
import {
  NSCOLLECTORS_TABS,
  getNsCollectorsCsvUrl,
  normalizeNsCollectorsDate,
  parseNsCollectorsCsv,
} from './nscollectors.js';

describe('r/NSCollectors Physical Release Parser', () => {
  it('exposes the 4 physical SW1 & SW2 spreadsheet tabs and CSV URLs', () => {
    expect(NSCOLLECTORS_TABS).toHaveLength(4);
    const sw2 = NSCOLLECTORS_TABS.find((t) => t.id === 'sw2_details')!;
    expect(getNsCollectorsCsvUrl(sw2.spreadsheetId, sw2.gid)).toContain(
      'gid=764784245',
    );
  });

  it('normalizes release dates while skipping placeholders', () => {
    expect(normalizeNsCollectorsDate('2026-06-05')).toBe('2026-06-05');
    expect(normalizeNsCollectorsDate('5/22/2026')).toBe('2026-05-22');
    expect(normalizeNsCollectorsDate('October 17, 2026')).toBe('2026-10-17');
    expect(normalizeNsCollectorsDate('12/31/2026')).toBeNull();
    expect(normalizeNsCollectorsDate('TBA')).toBeNull();
    expect(normalizeNsCollectorsDate('Q3 2026')).toBeNull();
  });

  it('parses banner-offset headers, Switch 2 Game-Key Cards, and upcoming releases', () => {
    const sw1Master = NSCOLLECTORS_TABS.find((t) => t.id === 'sw1_master')!;
    const sw2Details = NSCOLLECTORS_TABS.find((t) => t.id === 'sw2_details')!;
    const sw2Upcoming = NSCOLLECTORS_TABS.find((t) => t.id === 'sw2_upcoming')!;

    const parsed = parseNsCollectorsCsv([
      {
        tab: sw1Master,
        csv: [
          'Title,Region,Release Date,Publisher',
          'Hollow Knight,USA / EUR,05/31/2019,Fangamer',
          'Metroid Dread,NA,2021-10-08,Nintendo',
          'Sonic Racing: CrossWorlds - Year One Edition,NA,2025-09-25,Sega',
        ].join('\n'),
      },
      {
        tab: sw2Details,
        csv: [
          'Game,Region,Cart Type,Release Date,Publisher',
          'Mario Kart World,USA,64GB Cartridge,June 5 2025,Nintendo',
          'Bravely Default Flying Fairy HD,USA,Game-Key Card,2025-06-05,Square Enix',
          'Sonic Racing: CrossWorlds - Year One Edition Nintendo Switch 2 Edition,USA,Game-Key Card,2025-12-04,Sega',
        ].join('\n'),
      },
      {
        tab: sw2Upcoming,
        csv: [
          'Game Title,Region,Release Date,Publisher',
          'Metroid Prime 4: Beyond,USA,2026-11-12,Nintendo',
        ].join('\n'),
      },
    ]);

    const hk = parsed.filter((e) => e.release.raw_title === 'Hollow Knight');
    expect(hk.map((e) => e.release.region).sort()).toEqual(['Europe', 'USA']);
    expect(hk[0].releaseDate).toBe('2019-05-31');

    const gkc = parsed.find((e) =>
      e.release.raw_title.includes('Bravely Default'),
    )!;
    expect(gkc.release.platform_id).toBe(27);
    expect(gkc.release.variants).toBe('Game-Key Card');

    const upcoming = parsed.find(
      (e) => e.release.source === 'nscollectors_upcoming',
    )!;
    expect(upcoming.release.platform_id).toBe(27);
    expect(upcoming.releaseDate).toBe('2026-11-12');

    const sonicSw1 = parsed.find(
      (e) =>
        e.release.platform_id === 26 &&
        e.release.raw_title === 'Sonic Racing: CrossWorlds - Year One Edition',
    )!;
    expect(sonicSw1).toBeDefined();
    expect(sonicSw1.release.normalized_title).toBe(
      'sonicracingcrossworldsyearone',
    );
    expect(sonicSw1.release.variants).toBe('Year One Edition');

    const sonicSw2 = parsed.find(
      (e) =>
        e.release.platform_id === 27 &&
        e.release.raw_title ===
          'Sonic Racing: CrossWorlds - Year One Edition Nintendo Switch 2 Edition',
    )!;
    expect(sonicSw2).toBeDefined();
    expect(sonicSw2.release.normalized_title).toBe(
      'sonicracingcrossworldsyearoneswitch2',
    );
    expect(sonicSw2.release.variants).toBe('Year One Edition, Game-Key Card');
  });

  it('filters Switch 2 rows strictly to Game Card and Game-Key Card while capturing Cart ID', () => {
    const sw2Details = NSCOLLECTORS_TABS.find((t) => t.id === 'sw2_details')!;
    const sw2Upcoming = NSCOLLECTORS_TABS.find((t) => t.id === 'sw2_upcoming')!;
    const parsed = parseNsCollectorsCsv([
      {
        tab: sw2Details,
        csv: [
          'Master Title,Game Title,Region,Release Date,Card Type,Cart ID,Publisher,Editions,NS1 Compatible,LP #,Verified By',
          'Mario Kart World,Mario Kart World,USA,2025-06-05,Game Card,LB-AAAAA-USA,Nintendo,,No,,Admin',
          'Yakuza 0,Yakuza 0 Director Cut,USA,2025-06-05,Game-Key Card,LP-BBBBB-USA,Sega,,No,,Admin',
          'Digital Box,Code Box Game,USA,2025-06-05,Code in a Box,,EA,,No,,Admin',
        ].join('\n'),
      },
      {
        tab: sw2Upcoming,
        csv: [
          'Game Title,Region,Release Date,Card Type,Cart ID,Publisher',
          'Romancing SaGa 3,USA,2027-02-04,Game-Key Card,LP-CCCCC-USA,Square Enix',
          'Unknown TBC Game,USA,TBA,TBC,,Unknown',
        ].join('\n'),
      },
    ]);

    expect(parsed.map((e) => e.release.raw_title)).toEqual([
      'Mario Kart World',
      'Yakuza 0 Director Cut',
      'Romancing SaGa 3',
    ]);
    expect(parsed[0].release.serial_code).toBe('LB-AAAAA-USA');
    expect(parsed[0].release.variants).toBeNull();
    expect(parsed[1].release.serial_code).toBe('LP-BBBBB-USA');
    expect(parsed[1].release.variants).toBe('Game-Key Card');
    expect(parsed[2].release.variants).toBe('Game-Key Card');
  });

  it('captures Master Title, NS1 Compatible flags, and normalizes inverted articles on raw_title', () => {
    const sw2Details = NSCOLLECTORS_TABS.find((t) => t.id === 'sw2_details')!;
    const sw2Upcoming = NSCOLLECTORS_TABS.find((t) => t.id === 'sw2_upcoming')!;
    const parsed = parseNsCollectorsCsv([
      {
        tab: sw2Details,
        csv: [
          'Master Title,Game Title,Region,Release Date,Card Type,Cart ID,Publisher,Editions,NS1 Compatible,LP #,Verified By',
          'Xenoblade Chronicles 2 Nintendo Switch 2 Edition,Xenoblade 2 Nintendo Switch 2 Edition,JPN,2026-08-20,Game Card,LN-ADENG-JPN-0,Nintendo,Standard,Yes,,Admin',
          '"Elder Scrolls IV: Oblivion Remaster, The","Elder Scrolls IV: Oblivion Remaster - Deluxe Edition, The",USA,2026-08-11,Game Card,LB-AA8PB-USA-0,Bethesda,Standard,No,,Admin',
        ].join('\n'),
      },
      {
        tab: sw2Upcoming,
        csv: [
          'Game Title,Region,Release Date,Card Type,Cart ID,Publisher,Editions,NS1 Compatible',
          '"Adventures of Elliot: The Millennium Tales, The",USA,2026-06-18,Game-Key Card,,Square Enix,Standard,No',
        ].join('\n'),
      },
    ]);

    const xeno = parsed.find((e) => e.release.region === 'Japan')!;
    expect(xeno.masterTitle).toBe(
      'Xenoblade Chronicles 2 Nintendo Switch 2 Edition',
    );
    expect(xeno.ns1Compatible).toBe(true);

    const oblivion = parsed.find(
      (e) => e.release.serial_code === 'LB-AA8PB-USA-0',
    )!;
    expect(oblivion.masterTitle).toBe(
      'The Elder Scrolls IV: Oblivion Remaster',
    );
    expect(oblivion.release.raw_title).toBe(
      'The Elder Scrolls IV: Oblivion Remaster - Deluxe Edition',
    );
    expect(oblivion.ns1Compatible).toBe(false);

    const elliot = parsed.find(
      (e) => e.release.source === 'nscollectors_upcoming',
    )!;
    expect(elliot.release.raw_title).toBe(
      'The Adventures of Elliot: The Millennium Tales',
    );
  });
});
