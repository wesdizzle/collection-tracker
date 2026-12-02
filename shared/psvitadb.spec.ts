import { describe, expect, it } from 'vitest';
import { NO_INTRO_TARGETS, getNoIntroSlug } from './dat_targets.js';
import { GAME_EXTENSIONS } from './ownership_verifier.js';
import {
  cleanBoutiqueTitle,
  parseShopifyBoutiqueItem,
} from './physical_feeds.js';
import { parsePsVitaDbCsv } from './psvitadb.js';
import { resolveRetailPlatformId } from './retail.js';
import { isIgnoredFormatRelease } from './source_format.js';

describe('PSVitaDB & Vita/Switch 2/Retail Stage 1 parsers', () => {
  it('parses PSVitaDB CSV rows with valid Sony Vita serials and rejects unreleased/unserialized rows (B3)', () => {
    const csv = [
      'Title,Title alt.,NA availability,EU availability,Asia availability,JA availability,Comment,Unreleased ?',
      '"Atari Flashback Classics","","PCSE-01333","","","","",',
      '"Axiom Verge: Multiverse Edition","","PCSE-00651","PCSB-00779","","","",',
      '"Persona 4: The Golden","Persona 4 Golden","","","","VLJM-30062","",',
      '"Cancelled Vita Game","","PCSE-99999","","","","","Yes"',
      '"Digital Only Entry","","PSN only","","","","",',
    ].join('\n');

    const parsed = parsePsVitaDbCsv(csv);
    expect(
      parsed.map((r) => `${r.raw_title}::${r.region}::${r.serial_code}`),
    ).toEqual([
      'Atari Flashback Classics::USA::PCSE-01333',
      'Axiom Verge: Multiverse Edition::USA::PCSE-00651',
      'Axiom Verge: Multiverse Edition::Europe::PCSB-00779',
      'Persona 4: The Golden::Japan::VLJM-30062',
    ]);
    expect(parsed.every((r) => r.source === 'psvitadb')).toBe(true);
    expect(parsed[1].variants).toBe('Multiverse Edition');
  });

  it('splits PSVgameSD and BlackFinPSV cleanly and maps NS2 + Vita storefront feeds (B1, B2, B5)', () => {
    const vitaTargets = NO_INTRO_TARGETS.filter((t) => t.platformId === 33);
    expect(vitaTargets).toHaveLength(2);
    expect(vitaTargets.map(getNoIntroSlug).sort()).toEqual([
      'nointro-playstation-vita-blackfinpsv',
      'nointro-playstation-vita-psvgamesd',
    ]);
    expect(
      vitaTargets[0].pattern.test('Sony - PlayStation Vita (BlackFinPSV).dat'),
    ).not.toBe(
      vitaTargets[1].pattern.test('Sony - PlayStation Vita (BlackFinPSV).dat'),
    );

    expect(resolveRetailPlatformId('NS2', 'Romancing Saga 3 - Switch 2')).toBe(
      27,
    );

    expect(
      cleanBoutiqueTitle('Limited Run #10: Oddworld: Stranger Wrath (Vita)'),
    ).toMatchObject({
      cleanTitle: 'Oddworld: Stranger Wrath',
      platformId: 33,
      isGame: true,
    });
    const bareVitaTitle = cleanBoutiqueTitle('La Dolce Vita (Switch)');
    expect(bareVitaTitle.platformId).toBe(26);
    expect(bareVitaTitle.cleanTitle).toBe('La Dolce Vita');

    const shopifyVitaTag = parseShopifyBoutiqueItem(
      {
        store: 'Limited Run Games',
        url: 'https://limitedrungames.com/collections/all/products.json',
        baseUrl: 'https://limitedrungames.com',
        type: 'shopify',
      },
      {
        id: 777,
        title: 'Limited Run #99: Spelunky',
        handle: 'spelunky-vita',
        tags: ['Physical', 'Vita'],
        variants: [
          { title: 'Default Title', price: '29.99', available: false },
        ],
      },
    );
    expect(shopifyVitaTag).toHaveLength(1);
    expect(shopifyVitaTag[0].platformId).toBe(33);
  });

  it('includes DAT ROM extensions (D5), optical-only cheat disc filtering (D6), and conditional IGDB Redump categories (D9)', () => {
    for (const ext of ['.32x', '.dsi', '.lyx', '.ndd', '.rom', '.sgx', '.st']) {
      expect(GAME_EXTENSIONS.has(ext)).toBe(true);
    }

    expect(
      isIgnoredFormatRelease('Codebreaker (USA)', 'Codebreaker (USA).a26', 2),
    ).toBe(false);
    expect(
      isIgnoredFormatRelease(
        'Codebreaker v9 (USA)',
        'Codebreaker v9 (USA).iso',
        30,
      ),
    ).toBe(true);

    expect(
      isIgnoredFormatRelease(
        'Mario Paint (Japan, USA)',
        'Mario Paint (Japan, USA).sfc',
        15,
        'Applications',
      ),
    ).toBe(true);
    expect(
      isIgnoredFormatRelease(
        'Mario Paint (Japan, USA)',
        'Mario Paint (Japan, USA).sfc',
        15,
        'Applications',
        { allowConditionalCategories: true },
      ),
    ).toBe(false);
    expect(
      isIgnoredFormatRelease(
        'Mario Paint (Beta)',
        'Mario Paint (Beta).sfc',
        15,
        'Applications',
        { allowConditionalCategories: true },
      ),
    ).toBe(true);
    expect(
      isIgnoredFormatRelease(
        'Official Magazine Demo (USA)',
        'Demo.iso',
        30,
        'Demos',
        {
          allowConditionalCategories: true,
        },
      ),
    ).toBe(true);
  });
});
