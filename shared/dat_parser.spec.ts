import { describe, it, expect } from 'vitest';
import { extractDatHeaderName, parseDatContent } from './dat_parser.js';
import { isPlatformMatch } from './source_format.js';

describe('shared/dat_parser (streaming DAT parser)', () => {
  it('parses XML DAT releases, attributes, entities, and preserves leading-zero CRCs', () => {
    const xml = `<?xml version="1.0"?>
<datafile>
  <header>
    <name>Sony - PlayStation 4</name>
    <url>https://redump.org/</url>
  </header>
  <game name="Doom &amp; Quake &amp; Wolfenstein (USA)">
    <category>Games</category>
    <publisher>Bethesda</publisher>
    <serial>CUSA-12345</serial>
    <rom name="Doom &amp; Quake &amp; Wolfenstein (USA).iso" size="1048576" crc="07436316" md5="abcd" sha1="ef01" serial="CUSA-12345"/>
  </game>
  <game name="Device (USA)" isdevice="yes">
    <rom name="dev.iso" size="100" crc="11112222"/>
  </game>
</datafile>`;

    const parsed = parseDatContent(xml, 'ps4.dat');
    expect(parsed.platformName).toBe('Sony - PlayStation 4');
    expect(parsed.releases).toHaveLength(1);
    expect(parsed.releases[0].name).toBe('Doom & Quake & Wolfenstein (USA)');
    expect(parsed.releases[0].category).toBe('Games');
    expect(parsed.releases[0].publisher).toBe('Bethesda');
    expect(parsed.releases[0].serial).toBe('CUSA-12345');
    expect(parsed.releases[0].roms[0].crc).toBe('07436316');
    expect(parsed.releases[0].roms[0].serial).toBe('CUSA-12345');
  });

  it('sorts Datomatic No-Intro archive XMLs preferring English-inclusive releases first', () => {
    const xml = `<?xml version="1.0"?>
<datafile>
  <header>
    <name>Nintendo - Game Boy Advance</name>
    <url>https://datomatic.no-intro.org/</url>
  </header>
  <game name="Zelda (Japan)" archive="10">
    <rom name="Zelda (Japan).gba" size="1000" crc="aaaaaaaa"/>
  </game>
  <game name="Advance Wars (Fr)" archive="11">
    <rom name="Advance Wars (Fr).gba" size="1000" crc="bbbbbbbb"/>
  </game>
  <game name="Metroid Fusion (USA)" archive="12">
    <rom name="Metroid Fusion (USA).gba" size="1000" crc="cccccccc"/>
  </game>
</datafile>`;

    const parsed = parseDatContent(xml);
    expect(parsed.releases.map((r) => r.name)).toEqual([
      'Metroid Fusion (USA)',
      'Zelda (Japan)',
      'Advance Wars (Fr)',
    ]);
  });

  it('handles large streaming XML payloads linearly without stack or DOM failures', () => {
    const chunks: string[] = [
      '<?xml version="1.0"?><datafile><header><name>Sony - PlayStation</name></header>',
    ];
    for (let i = 0; i < 12000; i++) {
      chunks.push(
        `<game name="Game ${i} (USA)"><rom name="Game ${i} (USA).bin" size="1024" crc="0000${i.toString(16).padStart(4, '0')}"/></game>`,
      );
    }
    chunks.push('</datafile>');
    const parsed = parseDatContent(chunks.join('\n'));
    expect(parsed.releases).toHaveLength(12000);
    expect(parsed.releases[11999].name).toBe('Game 11999 (USA)');
  });

  it('extracts DAT header names cleanly from XML and CLRMamePro headers', () => {
    expect(
      extractDatHeaderName(
        '<datafile><header><name>Atari - Atari Jaguar (ROM)</name></header>',
      ),
    ).toBe('Atari - Atari Jaguar (ROM)');
    expect(
      extractDatHeaderName(
        'clrmamepro (\n\tname "Sega - Mega Drive - Genesis"\n)',
      ),
    ).toBe('Sega - Mega Drive - Genesis');
  });

  it('filters SC-3000 tapes, SF-7000 disks, .sc/.sf ROMs, and (Program)/BASIC carts out of Sega - SG-1000 - SC-3000', () => {
    const xml = `<?xml version="1.0"?>
<datafile>
  <header>
    <name>Sega - SG-1000 - SC-3000</name>
  </header>
  <game name="Girl's Garden (Japan)">
    <rom name="Girl's Garden (Japan).sg" size="32768" crc="11111111"/>
  </game>
  <game name="BASIC Level III (Japan) (SC-3000) (Program)">
    <rom name="BASIC Level III (Japan) (SC-3000) (Program).sc" size="32768" crc="22222222"/>
  </game>
  <game name="Disk BASIC (Japan) (SF-7000) (Program)">
    <rom name="Disk BASIC (Japan) (SF-7000) (Program).sf" size="65536" crc="33333333"/>
  </game>
  <game name="LinkWord (Japan) (Proto) (SC3000) (Program)">
    <rom name="LinkWord (Japan) (Proto) (SC3000) (Program).sg" size="16384" crc="44444444"/>
  </game>
  <game name="Terebi Oekaki (Japan) (Program)">
    <rom name="Terebi Oekaki (Japan) (Program).sg" size="32768" crc="55555555"/>
  </game>
  <game name="Unknown Tape Utility (Japan)">
    <rom name="Unknown Tape Utility (Japan).sc" size="16384" crc="66666666"/>
  </game>
</datafile>`;

    const parsed = parseDatContent(xml);
    expect(parsed.releases.map((r) => r.name)).toEqual([
      "Girl's Garden (Japan)",
    ]);
  });

  it('matches live No-Intro and Redump DAT headers for all 21 expanded platforms via isPlatformMatch', () => {
    const cases: Array<{
      header: string;
      platform: { id: number; name: string; display_name?: string };
    }> = [
      {
        header: 'Bandai - WonderSwan',
        platform: { id: 56, name: 'WonderSwan' },
      },
      {
        header: 'Bandai - WonderSwan Color',
        platform: { id: 57, name: 'WonderSwan Color' },
      },
      {
        header: 'Nintendo - Pokemon Mini',
        platform: { id: 58, name: 'Pokémon mini' },
      },
      {
        header: 'Blaze Entertainment - Evercade',
        platform: { id: 59, name: 'Evercade' },
      },
      {
        header: 'Commodore - Amiga CD32',
        platform: { id: 60, name: 'Amiga CD32' },
      },
      {
        header: 'Magnavox - Odyssey 2',
        platform: {
          id: 61,
          name: 'Magnavox Odyssey 2',
          display_name: 'Magnavox Odyssey² / Videopac',
        },
      },
      {
        header: 'Philips - Videopac+',
        platform: {
          id: 61,
          name: 'Magnavox Odyssey 2',
          display_name: 'Magnavox Odyssey² / Videopac',
        },
      },
      { header: 'GCE - Vectrex', platform: { id: 62, name: 'Vectrex' } },
      {
        header: 'Sega - SG-1000 - SC-3000',
        platform: { id: 63, name: 'SG-1000' },
      },
      {
        header: 'NEC - PC-FX &amp; PC-FXGA',
        platform: { id: 64, name: 'PC-FX' },
      },
      {
        header: 'Fairchild - Channel F',
        platform: { id: 65, name: 'Fairchild Channel F' },
      },
      {
        header: 'Bally - Astrocade',
        platform: { id: 66, name: 'Bally Astrocade' },
      },
      {
        header: 'Emerson - Arcadia 2001',
        platform: {
          id: 67,
          name: 'Emerson Arcadia 2001',
          display_name: 'Arcadia 2001',
        },
      },
      {
        header: 'Watara - Supervision',
        platform: { id: 68, name: 'Watara Supervision' },
      },
      {
        header: 'Commodore - Amiga CDTV',
        platform: { id: 69, name: 'Commodore CDTV' },
      },
      {
        header: 'Bandai - Playdia Quick Interactive System',
        platform: { id: 70, name: 'Bandai Playdia' },
      },
      {
        header: 'Epoch - Super Cassette Vision',
        platform: { id: 71, name: 'Super Cassette Vision' },
      },
      {
        header: 'Bandai - Pippin',
        platform: { id: 72, name: 'Apple Bandai Pippin' },
      },
      {
        header: 'Welback - Mega Duck',
        platform: {
          id: 73,
          name: 'Mega Duck',
          display_name: 'Mega Duck / Cougar Boy',
        },
      },
      { header: 'Tiger - Gizmondo', platform: { id: 74, name: 'Gizmondo' } },
      {
        header: 'VM Labs - NUON',
        platform: { id: 75, name: 'VM Labs Nuon', display_name: 'NUON' },
      },
      {
        header: 'Casio - Loopy (BigEndian)',
        platform: { id: 76, name: 'Casio Loopy' },
      },
    ];
    for (const c of cases) {
      expect(
        isPlatformMatch(c.header, {
          id: c.platform.id,
          name: c.platform.name,
          display_name: c.platform.display_name ?? c.platform.name,
        }),
      ).toBe(true);
    }
  });
});
