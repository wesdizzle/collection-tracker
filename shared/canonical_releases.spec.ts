/**
 * CANONICAL RELEASES & PHYSICAL VERIFICATION TESTS
 */

import { describe, it, expect } from 'vitest';
import {
  CANONICAL_SOURCE_PRIORITY,
  detectPhysicalReleaseStatus,
  deduplicateDatReleases,
  cleanTitleWithoutParentheticals,
  extractSerialCode,
  getCanonicalSourcePriority,
  getCanonicalSourceTier,
  isCanonicalNoiseTitle,
  isDigitalFluffTitle,
  hasEraDiscrepancy,
  findCanonicalBundle,
  normalizeRegionTokens,
  normalizeSerialTokens,
  normalizeSwitchCartProductCode,
  resolveStorefrontCanonicalSignature,
  regionsOverlap,
  serialCodesOverlap,
  isRedundantNullCrcReleaseForExisting,
  isCoarseExistenceRelease,
  isCoarseReleaseSubsumedByExisting,
  isExistingReleaseCoveringCandidate,
  findUpgradeableCoarseRelease,
  isIdenticalPhysicalMediaSignature,
  hasSamePhysicalRomCrc,
  mergeCanonicalRegions,
  composeMergedReleaseVariant,
  CanonicalLinkingExclusivityGuard,
  CanonicalRelease,
} from './canonical_releases.js';
import {
  extractDiscLabel,
  extractDiscOrdinal,
  extractLanguageTuple,
  extractRegions,
  extractVariants,
  IGNORED_REDUMP_CATEGORIES,
  isIgnoredFormatRelease,
  isPackInCompanionDiscLabel,
  stripRomExtension,
} from './source_format.js';
import { normalizeTitleForMatching } from './title_matching.js';
import { isRetailHostEmulatorExtractTag } from './special_labels.js';
import {
  getRomGroupingKey,
  enrichGameDetailWithCompanionsAndVouchers,
  CompanionDiscCandidateRow,
} from './queries.js';

describe('Canonical Releases & Physical Verification Engine', () => {
  describe('cleanTitleWithoutParentheticals & extractSerialCode', () => {
    it('should clean parentheticals and reorganize ", The" and ", A" prefixes', () => {
      expect(
        cleanTitleWithoutParentheticals(
          'Legend of Zelda, The - Ocarina of Time (USA) (Rev 1)',
        ),
      ).toBe('The Legend of Zelda - Ocarina of Time');
      expect(cleanTitleWithoutParentheticals('Super Mario World (USA)')).toBe(
        'Super Mario World',
      );
      expect(cleanTitleWithoutParentheticals('Boy and His Blob, A (USA)')).toBe(
        'A Boy and His Blob',
      );
    });

    it('should extract console serial codes from titles and rom names', () => {
      expect(extractSerialCode('Final Fantasy VII (USA) (SLUS-00892)')).toBe(
        'SLUS-00892',
      );
      expect(extractSerialCode('Zelda (HAC-P-AAAAA)')).toBe('HAC-P-AAAAA');
      expect(extractSerialCode('Spider-Man (CUSA-02299)')).toBe('CUSA-02299');
      expect(extractSerialCode('Standard Title Without Serial')).toBeNull();
    });
  });

  describe('Tier 1: Canonical DAT Matching', () => {
    it('should confirm physical release with 100% confidence when matched in canonical dataset', () => {
      const mockReleases: CanonicalRelease[] = [
        {
          platform_id: 15, // SNES
          raw_title: 'Super Mario World',
          normalized_title: 'supermarioworld',
          region: 'USA, Europe',
          variants: 'Rev 1',
          rom_name: 'Super Mario World (USA).sfc',
          rom_crc: 'B19ED489',
          source: 'dat',
        },
      ];

      const result = detectPhysicalReleaseStatus({
        platformId: 15,
        gameTitle: 'Super Mario World',
        canonicalReleases: mockReleases,
      });

      expect(result.physical_status).toBe('verified_physical');
      expect(result.verification_tier).toBe(1);
      expect(result.is_physical).toBe(true);
      expect(result.matched_releases).toHaveLength(1);
      expect(result.physical_regions).toContain('USA');
      expect(result.physical_regions).toContain('Europe');
    });

    it('should omit unverified non-optical Vita .zip dumps and classify unmatched complete-platform games as digital_only', () => {
      const deduplicated = deduplicateDatReleases(33, [
        {
          name: 'Digital Only Indie Game (USA)',
          serial: 'PCSE-99999',
          roms: [{ name: 'Digital Only Indie Game (USA).zip' }],
        },
      ]);
      expect(deduplicated).toHaveLength(0);

      const incompleteResult = detectPhysicalReleaseStatus({
        platformId: 33,
        gameTitle: 'Digital Only Indie Game',
        canonicalReleases: deduplicated,
      });

      expect(incompleteResult.physical_status).toBe('unverified');
      expect(incompleteResult.verification_tier).toBe(0);
      expect(incompleteResult.is_physical).toBe(false);

      const completeResult = detectPhysicalReleaseStatus({
        platformId: 31, // PSP is source-complete in COMPLETE_SOURCE_PLATFORM_IDS
        gameTitle: 'Digital Only PSP Game',
        canonicalReleases: [],
      });

      expect(completeResult.physical_status).toBe('digital_only');
      expect(completeResult.verification_tier).toBe(3);
      expect(completeResult.is_physical).toBe(false);
    });
  });

  describe('Tier 2: External Metadata & Physical Publisher Allowlist', () => {
    it('should confirm likely physical for physical-only publishers', () => {
      const result = detectPhysicalReleaseStatus({
        platformId: 26, // Switch
        gameTitle: 'Celeste',
        publisher: 'Limited Run Games',
      });

      expect(result.physical_status).toBe('likely_physical');
      expect(result.verification_tier).toBe(2);
      expect(result.is_physical).toBe(true);
      expect(result.reasons[0]).toContain('Limited Run Games');
    });

    it('should confirm likely physical when physical packaging or format is present', () => {
      const result = detectPhysicalReleaseStatus({
        platformId: 34, // PS4
        gameTitle: 'Horizon Zero Dawn',
        igdbGameFormat: 'physical',
      });

      expect(result.physical_status).toBe('likely_physical');
      expect(result.verification_tier).toBe(2);
      expect(result.is_physical).toBe(true);
    });

    it('should confirm likely physical when retail barcode is provided', () => {
      const result = detectPhysicalReleaseStatus({
        platformId: 26, // Switch
        gameTitle: 'Custom Physical Game',
        barcode: '045496590420',
      });

      expect(result.physical_status).toBe('likely_physical');
      expect(result.verification_tier).toBe(2);
      expect(result.is_physical).toBe(true);
    });
  });

  describe('Tier 3: Platform Lifespan & Digital Fluff Elimination', () => {
    it('should flag retro games re-released on modern consoles as digital only', () => {
      const result = detectPhysicalReleaseStatus({
        platformId: 22, // Wii (Launch 2006)
        gameTitle: 'Super Mario Bros. 3',
        firstReleaseDate: '1988-10-23', // NES era (18 years before Wii)
        platformLaunchDate: '2006-11-19',
        canonicalReleases: [], // No physical Wii disc compilation match
      });

      expect(result.physical_status).toBe('digital_only');
      expect(result.verification_tier).toBe(3);
      expect(result.is_physical).toBe(false);
      expect(result.reasons[0]).toContain(
        'Original release date (1988) precedes platform launch (2006)',
      );
    });

    it('should flag titles with digital keywords or DLC categories while preserving physical bundles (category 3)', () => {
      expect(isDigitalFluffTitle('Super Mario World (Virtual Console)')).toBe(
        true,
      );
      expect(
        isDigitalFluffTitle('Streets of Rage (Nintendo Switch Online)'),
      ).toBe(true);
      expect(isDigitalFluffTitle('Cyberpunk 2077: Phantom Liberty', 1)).toBe(
        true,
      ); // DLC
      expect(isDigitalFluffTitle('The Witcher 3: Blood and Wine', 2)).toBe(
        true,
      ); // Expansion
      expect(isDigitalFluffTitle('Community Mod Pack', 5)).toBe(true); // Mod
      expect(isDigitalFluffTitle('Life is Strange: Episode 2', 6)).toBe(true); // Episode
      expect(isDigitalFluffTitle('Hitman: Season 1', 7)).toBe(true); // Season
      expect(isDigitalFluffTitle('Costume Pack', 13)).toBe(true); // Pack/Addon
      expect(isDigitalFluffTitle('Super Mario 3D All-Stars', 3)).toBe(false); // Bundle (allowed!)
      expect(isDigitalFluffTitle('Chrono Trigger', 0)).toBe(false);
    });

    it('should match Japanese regional releases via alternativeNames on FDS (54) and 64DD (55)', () => {
      const fdsAnd64ddCanonical: CanonicalRelease[] = [
        {
          platform_id: 54,
          raw_title: 'Super Mario Bros. 2',
          normalized_title: 'supermariobros2',
          region: 'Japan',
          variants: null,
          rom_name: 'Super Mario Bros. 2 (Japan).fds',
          rom_crc: 'F04CD4CD',
          source: 'dat',
        },
        {
          platform_id: 55,
          raw_title: 'Doubutsu no Mori',
          normalized_title: 'dobutsunomori',
          region: 'Japan',
          variants: null,
          rom_name: 'Doubutsu no Mori (Japan).ndd',
          rom_crc: '34FA2991',
          source: 'dat',
        },
      ];

      const lostLevelsRes = detectPhysicalReleaseStatus({
        platformId: 54,
        gameTitle: 'Super Mario Bros.: The Lost Levels',
        alternativeNames: [
          { name: 'Super Mario Bros. 2', comment: 'Japanese title' },
        ],
        canonicalReleases: fdsAnd64ddCanonical,
      });
      expect(lostLevelsRes.physical_status).toBe('verified_physical');
      expect(lostLevelsRes.physical_regions).toEqual(['Japan']);

      const animalCrossingRes = detectPhysicalReleaseStatus({
        platformId: 55,
        gameTitle: 'Animal Crossing',
        alternativeNames: [
          { name: 'Dōbutsu no Mori', comment: 'Japanese title' },
        ],
        canonicalReleases: fdsAnd64ddCanonical,
      });
      expect(animalCrossingRes.physical_status).toBe('verified_physical');
      expect(animalCrossingRes.physical_regions).toEqual(['Japan']);
    });

    it('should detect upcoming games with future release dates preserving physical signals', () => {
      const futureTimestamp = Math.floor(Date.now() / 1000) + 86400 * 180; // 180 days in future

      // Upcoming game with physical publisher signal -> likely_physical
      const upcomingPhysical = detectPhysicalReleaseStatus({
        platformId: 26, // Switch
        gameTitle: 'Shantae Advance: Risky Revolution',
        firstReleaseDate: futureTimestamp,
        publisher: 'Limited Run Games',
      });
      expect(upcomingPhysical.physical_status).toBe('likely_physical');
      expect(upcomingPhysical.is_physical).toBe(true);
      expect(upcomingPhysical.verification_tier).toBe(2);

      // Upcoming game with no physical signals yet -> unverified
      const upcomingDigital = detectPhysicalReleaseStatus({
        platformId: 35, // PS5
        gameTitle: 'Indie Dream Project',
        firstReleaseDate: '2028-06-15',
        publisher: 'Unknown Solo Dev',
      });
      expect(upcomingDigital.physical_status).toBe('unverified');
      expect(upcomingDigital.is_physical).toBe(false);
      expect(upcomingDigital.verification_tier).toBe(0);
    });

    it('should verify child platforms like Famicom using parent platform canonical releases', () => {
      const nesCanonical = [
        {
          id: 889900,
          platform_id: 13, // NES
          raw_title: 'Super Mario Bros.',
          normalized_title: 'mario',
          region: 'USA',
          variants: null,
          rom_name: 'Super Mario Bros. (USA).nes',
          rom_crc: '0F563151',
          source: 'dat' as const,
        },
      ];

      const famicomRes = detectPhysicalReleaseStatus({
        platformId: 53, // Famicom
        parentPlatformId: 13, // NES
        gameTitle: 'Super Mario Bros.',
        canonicalReleases: nesCanonical,
      });

      expect(famicomRes.physical_status).toBe('verified_physical');
      expect(famicomRes.verification_tier).toBe(1);
      expect(famicomRes.is_physical).toBe(true);
      expect(famicomRes.physical_regions).toEqual(['USA']);
    });

    it('should correctly identify era discrepancies', () => {
      expect(hasEraDiscrepancy(1990, 2006)).toBe(true); // SNES game on Wii
      expect(hasEraDiscrepancy(2017, 2017)).toBe(false); // Switch launch game
      expect(hasEraDiscrepancy(2005, 2006)).toBe(false); // Cross-gen game
    });
  });

  describe('deduplicateDatReleases', () => {
    it('should preserve distinct discs of multi-disc sets and remove non-physical dumps', () => {
      const rawReleases = [
        {
          name: 'Final Fantasy VII (USA) (Disc 1)',
          roms: [
            { name: 'Final Fantasy VII (USA) (Disc 1).bin', crc: '11111111' },
          ],
        },
        {
          name: 'Final Fantasy VII (USA) (Disc 2)',
          roms: [
            { name: 'Final Fantasy VII (USA) (Disc 2).bin', crc: '22222222' },
          ],
        },
        {
          name: 'Bad Dump Title (USA)',
          roms: [{ name: 'baddump.tik', crc: '00000000' }], // Ignored format
        },
      ];

      const deduplicated = deduplicateDatReleases(29, rawReleases); // PS1
      expect(deduplicated).toHaveLength(2);
      expect(deduplicated[0].raw_title).toBe('Final Fantasy VII');
      expect(deduplicated[0].normalized_title).toBe('finalfantasyvii');
      expect(deduplicated[0].region).toBe('USA');
      expect(deduplicated[0].rom_name).toBe(
        'Final Fantasy VII (USA) (Disc 1).bin',
      );
      expect(deduplicated[1].rom_name).toBe(
        'Final Fantasy VII (USA) (Disc 2).bin',
      );
    });

    it('should support .psv cartridge dumps with authentic CRCs and .zip archives for Vita (Platform 33)', () => {
      const rawReleases = [
        {
          name: 'Persona 4 Golden (USA)',
          serial: 'PCSE-00120',
          roms: [
            {
              name: 'Persona 4 Golden (USA).psv',
              crc: 'ABC12345',
              serial: 'PCSE-00120',
            },
          ],
        },
        {
          name: 'Uncharted - Golden Abyss (USA)',
          serial: 'PCSA-00017',
          roms: [
            {
              name: 'Uncharted - Golden Abyss (USA).psv',
              crc: 'DEADBEEF',
              serial: 'PCSA-00017',
            },
          ],
        },
        {
          name: 'Pure Digital PSN Indie (USA)',
          serial: 'PCSE-99999',
          roms: [
            {
              name: 'Pure Digital PSN Indie (USA).zip',
            },
          ],
        },
      ];

      const deduplicated = deduplicateDatReleases(33, rawReleases);
      expect(deduplicated).toHaveLength(2);
      expect(deduplicated[0].raw_title).toBe('Persona 4 Golden');
      expect(deduplicated[0].rom_name).toBe('Persona 4 Golden (USA).psv');
      expect(deduplicated[0].rom_crc).toBe('ABC12345');
      expect(deduplicated[0].serial_code).toBe('PCSE-00120');

      expect(deduplicated[1].raw_title).toBe('Uncharted - Golden Abyss');
      expect(deduplicated[1].rom_name).toBe(
        'Uncharted - Golden Abyss (USA).psv',
      );
      expect(deduplicated[1].rom_crc).toBe('DEADBEEF');
    });

    it('treats PS4/PS5 Redump optical .iso disc dumps as verified physical while excluding non-optical packages', () => {
      const ps4Releases = [
        {
          name: 'Kena - Bridge of Spirits (Europe) (CUSA-27651)',
          serial: 'CUSA-27651',
          roms: [
            {
              name: 'Kena - Bridge of Spirits (Europe).iso',
              crc: '12345678',
              serial: 'CUSA-27651',
            },
          ],
        },
        {
          name: 'Digital Package Unlisted (USA) (CUSA-99998)',
          serial: 'CUSA-99998',
          roms: [
            {
              name: 'Digital Package Unlisted (USA).zip',
              crc: '99999999',
              serial: 'CUSA-99998',
            },
          ],
        },
      ];

      const ps4Out = deduplicateDatReleases(34, ps4Releases);
      expect(ps4Out).toHaveLength(1);
      expect(ps4Out[0].raw_title).toBe('Kena - Bridge of Spirits');

      const ps5Out = deduplicateDatReleases(35, [
        {
          name: 'The Last of Us Part II Remastered (Europe) (PPSA-15544)',
          serial: 'PPSA-15544',
          roms: [
            {
              name: 'The Last of Us Part II Remastered (Europe).iso',
              crc: 'AABBCCDD',
              serial: 'PPSA-15544',
            },
          ],
        },
      ]);
      expect(ps5Out).toHaveLength(1);
    });

    it('isolates region-specific physical Switch releases per targetRegion when another region is Code-in-a-Box only', () => {
      const cartUsa: CanonicalRelease = {
        platform_id: 26,
        raw_title: 'Shinobi: Art of Vengeance',
        normalized_title: 'shinobiartvengeance',
        region: 'USA',
        variants: null,
        rom_name: null,
        rom_crc: null,
        source: 'nscollectors',
      };

      const euRes = detectPhysicalReleaseStatus({
        platformId: 26,
        gameTitle: 'Shinobi: Art of Vengeance',
        targetRegion: 'Europe',
        canonicalReleases: [cartUsa],
      });
      expect(euRes.physical_status).toBe('digital_only');
      expect(euRes.is_physical).toBe(false);

      const usRes = detectPhysicalReleaseStatus({
        platformId: 26,
        gameTitle: 'Shinobi: Art of Vengeance',
        targetRegion: 'USA',
        canonicalReleases: [cartUsa],
      });
      expect(usRes.physical_status).toBe('verified_physical');
      expect(usRes.is_physical).toBe(true);
      expect(usRes.physical_regions).toEqual(['USA']);
    });
  });

  describe('Multi-Game Bundles & Physical Verification', () => {
    it('should reject games without physical cartridge or disc releases as digital_only', () => {
      const result = detectPhysicalReleaseStatus({
        platformId: 13, // NES
        gameTitle: 'EarthBound Beginnings',
        canonicalReleases: [], // No physical NES cartridge in US
      });

      expect(result.is_physical).toBe(false);
      expect(result.physical_status).toBe('digital_only');
    });

    it('should classify unreleased physical games like Star Fox 2 as digital_only without DAT records', () => {
      const starFoxResult = detectPhysicalReleaseStatus({
        platformId: 15, // SNES
        gameTitle: 'Star Fox 2',
        canonicalReleases: [],
      });
      expect(starFoxResult.is_physical).toBe(false);
      expect(starFoxResult.physical_status).toBe('digital_only');

      const trialsResult = detectPhysicalReleaseStatus({
        platformId: 15, // SNES
        gameTitle: 'Trials of Mana',
        canonicalReleases: [],
      });
      expect(trialsResult.is_physical).toBe(false);
      expect(trialsResult.physical_status).toBe('digital_only');
    });

    it('should retain verified_physical for Mother on Famicom when physical DAT matches', () => {
      const mockFamicomDat: CanonicalRelease[] = [
        {
          platform_id: 53, // Famicom
          raw_title: 'Mother',
          normalized_title: 'mother',
          region: 'Japan',
          variants: null,
          rom_name: 'Mother (Japan).nes',
          rom_crc: '2A111717',
          source: 'dat',
        },
      ];

      const result = detectPhysicalReleaseStatus({
        platformId: 53, // Famicom
        gameTitle: 'Mother',
        canonicalReleases: mockFamicomDat,
      });

      expect(result.physical_status).toBe('verified_physical');
      expect(result.is_physical).toBe(true);
      expect(result.verification_tier).toBe(1);
    });

    it('should correctly find canonical bundle definitions for Bayonetta 2 and Rodea the Sky Soldier', () => {
      const bayoBundle = findCanonicalBundle('Bayonetta 2', 24);
      expect(bayoBundle).not.toBeNull();
      expect(bayoBundle?.includedGames).toHaveLength(2);
      expect(bayoBundle?.includedGames[1].title).toBe('Bayonetta');
      expect(bayoBundle?.includedGames[1].platformId).toBe(24);

      const rodeaBundle = findCanonicalBundle('Rodea the Sky Soldier', 24);
      expect(rodeaBundle).not.toBeNull();
      expect(rodeaBundle?.includedGames).toHaveLength(2);
      expect(rodeaBundle?.includedGames[1].title).toBe('Rodea the Sky Soldier');
      expect(rodeaBundle?.includedGames[1].platformId).toBe(22); // Wii
    });
  });

  describe('Special Label Exclusives, Superseded Releases, and Multi-Disc Normalization', () => {
    it('should tag budget-label-exclusive releases with their specific label and line', () => {
      // Pikmin 2 (USA, Wii) was exclusively released as a Nintendo Selects title in NA
      expect(extractVariants('Pikmin 2 (USA) (En,Fr,Es).rvz', 22)).toBe(
        'Nintendo Selects',
      );
      // New Play Control! ports are not budget labels
      expect(
        extractVariants('Pikmin 2 (Europe) (En,Fr,De,Es,It).rvz', 22),
      ).toBeNull();
      expect(
        extractVariants('Mario Power Tennis (USA) (En,Fr,Es).rvz', 22),
      ).toBeNull();

      // Jet Moto 2 (USA, PS1): Rev 0 was standard black label, Rev 1 (Championship Edition) was Greatest Hits exclusive
      expect(extractVariants('Jet Moto 2 (USA).bin', 29)).toBeNull();
      expect(extractVariants('Jet Moto 2 (USA) (Rev 1).bin', 29)).toBe(
        'Rev 1, Greatest Hits',
      );

      // Silent Hill 2 (USA, PS2): Greatest Hits (v2.01) exclusive expanded Director's Cut
      expect(
        extractVariants(
          'Silent Hill 2 (USA) (En,Ja,Fr,De,Es,It) (v2.01).iso',
          30,
        ),
      ).toBe('v2.01, Greatest Hits');

      // Classic NES Series is a game series title prefix, not a budget label
      expect(
        extractVariants(
          'Classic NES Series - Super Mario Bros. (USA, Europe).gba',
          21,
        ),
      ).toBeNull();
    });

    it('should preserve retail pack-in demo discs while ignoring unreleased prototypes and standalone demos', () => {
      // Mega Man Legends 2 Demo bundled inside The Misadventures of Tron Bonne retail jewel case
      expect(
        isIgnoredFormatRelease(
          'Mega Man Legends 2',
          'Mega Man Legends 2 (USA) (Demo).cue',
          29,
        ),
      ).toBe(false);

      // Unreleased development beta / prototype dumps are ignored
      expect(
        isIgnoredFormatRelease(
          'The Misadventures of Tron Bonne',
          'Misadventures of Tron Bonne, The (USA) (Beta) (1999-11-05).bin',
          29,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease('SimCopter', 'SimCopter (USA) (Proto).z64', 17),
      ).toBe(true);
    });

    it('should tag original 1-disc releases reused as Disc 1 in later 2-disc GOTY releases as Superseded', () => {
      // The Elder Scrolls IV: Oblivion (Xbox 360, platform 48)
      expect(
        extractVariants('Elder Scrolls IV, The - Oblivion (USA).iso', 48),
      ).toBe('Superseded');

      // GOTY Disc 2 should NOT be tagged Superseded
      expect(
        extractVariants(
          'Elder Scrolls IV, The - Oblivion - Game of the Year Edition (USA) (Disc 2).iso',
          48,
        ),
      ).toBeNull();

      // Skyrim (USA, Xbox 360) -> Superseded by Skyrim Legendary Edition
      expect(
        extractVariants('Elder Scrolls V, The - Skyrim (USA).iso', 48),
      ).toBe('Superseded');
    });

    it('should strip localized disc markers, disc-role parentheticals, per-disc subtitles, and leaked languages/regions from variants', () => {
      // Italian Oblivion GOTY Disco 2
      expect(
        extractVariants(
          "Elder Scrolls IV, The - Oblivion - Edizione Gioco dell'Anno (Italy) (Disco 2).iso",
          48,
        ),
      ).toBeNull();

      // Red Dead Redemption GOTY per-disc subtitles
      const rdr1 =
        'Red Dead Redemption - Game of the Year Edition (USA, Europe) (En,Fr,De,Es,It) (Disc 1) (Red Dead Redemption Single Player).iso';
      const rdr2 =
        'Red Dead Redemption - Game of the Year Edition (USA, Europe) (En,Fr,De,Es,It) (Disc 2) (Undead Nightmare and Multiplayer).iso';
      expect(extractVariants(rdr1, 48)).toBeNull();
      expect(extractVariants(rdr2, 48)).toBeNull();
      expect(getRomGroupingKey(rdr1)).toBe(getRomGroupingKey(rdr2));
      expect(extractDiscLabel(rdr1)).toBe(
        'Disc 1 — Red Dead Redemption Single Player',
      );
      expect(extractDiscLabel(rdr2)).toBe(
        'Disc 2 — Undead Nightmare and Multiplayer',
      );

      // Leaked language codes and multi-word regions
      expect(
        extractVariants(
          'Killzone 2 (Europe) (En,Fr,De,Es,It,Nl,Pt,Pl,Ru,Cs,Hu,Hr,El,Sv,No,Da,Fi).iso',
          32,
        ),
      ).toBeNull();
      expect(
        extractRegions(
          'FIFA 08 (United Kingdom, Ireland) (En,Fr,De,Es,It).iso',
        ),
      ).toBe('UK, Ireland');
      expect(
        extractVariants(
          'FIFA 08 (United Kingdom, Ireland) (En,Fr,De,Es,It).iso',
          48,
        ),
      ).toBeNull();

      // Build dates and timestamps on Beta/Proto/Demo ROMs should not become variant tags
      expect(extractVariants('Glover (USA) (1998-07-16) (Beta).z64', 17)).toBe(
        'Beta',
      );
      expect(
        extractVariants(
          'Turok 3 - Shadow of Oblivion (Europe) (Beta) (2000-07-16T211412).z64',
          17,
        ),
      ).toBe('Beta');
    });

    it('should enrich game details for Case 1 (GOTY prepends companion Disc 1) and Case 2 (Original links forward to GOTY) without changing ownership', () => {
      const platformReleases: CompanionDiscCandidateRow[] = [
        {
          id: 'the-elder-scrolls-iv-oblivion-48-usa',
          game_id: 3796,
          game_title: 'The Elder Scrolls IV: Oblivion',
          platform_id: 48,
          region: 'USA',
          variants: 'Superseded',
          rom_name: 'Elder Scrolls IV, The - Oblivion (USA).iso',
          rom_crc: '34DFCC77',
          has_media: 1,
          ownership_status: 1,
          release_date: '2006-03-20',
        },
        {
          id: 'the-elder-scrolls-iv-oblivion-game-of-the-year-edition-48-usa',
          game_id: 3798,
          game_title:
            'The Elder Scrolls IV: Oblivion - Game of the Year Edition',
          platform_id: 48,
          region: 'USA',
          variants: null,
          rom_name:
            'Elder Scrolls IV, The - Oblivion - Game of the Year Edition (USA) (Disc 2).iso',
          rom_crc: '779C2B27',
          has_media: 0,
          ownership_status: 0,
          release_date: '2007-09-11',
        },
      ];

      // Case 1: Viewing unowned GOTY release when original release is backed up
      const gotyDetail: {
        id: string;
        stable_id: number;
        title: string;
        platform_id: number;
        region: string;
        variants: string | null;
        rom_name: string;
        ownership_status: number;
        releases: Array<Record<string, unknown>>;
      } = {
        id: 'the-elder-scrolls-iv-oblivion-game-of-the-year-edition-48-usa',
        stable_id: 3798,
        title: 'The Elder Scrolls IV: Oblivion - Game of the Year Edition',
        platform_id: 48,
        region: 'USA',
        variants: null,
        rom_name:
          'Elder Scrolls IV, The - Oblivion - Game of the Year Edition (USA) (Disc 2).iso',
        ownership_status: 0,
        releases: [
          {
            id: 'the-elder-scrolls-iv-oblivion-game-of-the-year-edition-48-usa',
            game_id: 3798,
            region: 'USA',
            variants: null,
            rom_name:
              'Elder Scrolls IV, The - Oblivion - Game of the Year Edition (USA) (Disc 2).iso',
            rom_crc: '779C2B27',
            has_media: 0,
            ownership_status: 0,
          },
        ],
      };

      enrichGameDetailWithCompanionsAndVouchers(gotyDetail, platformReleases);

      // GOTY ownership is untouched (0), but companion Disc 1 is prepended as Backed Up (1) with link back to Original
      expect(gotyDetail.ownership_status).toBe(0);
      expect(gotyDetail.releases).toHaveLength(2);
      expect(gotyDetail.releases[0]['is_companion_base_disc']).toBe(true);
      expect(gotyDetail.releases[0]['has_media']).toBe(1);
      expect(gotyDetail.releases[0]['companion_game_id']).toBe(
        'the-elder-scrolls-iv-oblivion-48-usa',
      );
      expect(gotyDetail.releases[1]['disc_label']).toBe('Disc 2');

      // Case 2: Viewing unowned Original release whose Disc 1 is verified via GOTY
      const originalDetail: {
        id: string;
        stable_id: number;
        title: string;
        platform_id: number;
        region: string;
        variants: string;
        rom_name: string;
        ownership_status: number;
        has_media: number;
        releases: Array<Record<string, unknown>>;
        shared_media_releases?: Array<{
          id: string;
          title: string;
          region: string | null;
          variants: string | null;
          rom_name: string;
          ownership_status: number;
          has_media: number;
        }>;
      } = {
        id: 'the-elder-scrolls-iv-oblivion-48-usa',
        stable_id: 3796,
        title: 'The Elder Scrolls IV: Oblivion',
        platform_id: 48,
        region: 'USA',
        variants: 'Superseded',
        rom_name: 'Elder Scrolls IV, The - Oblivion (USA).iso',
        ownership_status: 0,
        has_media: 1,
        releases: [
          {
            id: 'the-elder-scrolls-iv-oblivion-48-usa',
            game_id: 3796,
            region: 'USA',
            variants: 'Superseded',
            rom_name: 'Elder Scrolls IV, The - Oblivion (USA).iso',
            rom_crc: '34DFCC77',
            has_media: 1,
            ownership_status: 0,
          },
        ],
      };

      enrichGameDetailWithCompanionsAndVouchers(
        originalDetail,
        platformReleases,
      );

      // Original remains unowned (0), media owned (1), and includes forward link to GOTY release
      expect(originalDetail.ownership_status).toBe(0);
      expect(originalDetail.has_media).toBe(1);
      expect(originalDetail.shared_media_releases).toBeDefined();
      expect(originalDetail.shared_media_releases).toHaveLength(1);
      expect(originalDetail.shared_media_releases![0].id).toBe(
        'the-elder-scrolls-iv-oblivion-game-of-the-year-edition-48-usa',
      );
    });

    it('should enrich physical releases with bundled digital voucher notes without modifying ownership or media status', () => {
      const ffxDetail: {
        id: string;
        title: string;
        platform_id: number;
        region: string;
        releases: Array<Record<string, unknown>>;
        voucher_notes?: string[];
        ownership_status: number;
        has_media: number;
      } = {
        id: 'final-fantasy-x-x-2-hd-remaster-vita',
        title: 'Final Fantasy X/X-2 HD Remaster',
        platform_id: 33, // Vita
        region: 'USA',
        ownership_status: 1,
        has_media: 1,
        releases: [
          {
            id: 'ffx-physical-cart',
            rom_name: 'Final Fantasy X HD Remaster (USA).zip',
            has_media: 1,
          },
        ],
      };

      enrichGameDetailWithCompanionsAndVouchers(ffxDetail, []);

      expect(ffxDetail.voucher_notes).toBeDefined();
      expect(ffxDetail.voucher_notes).toHaveLength(1);
      expect(ffxDetail.voucher_notes![0]).toContain(
        'Final Fantasy X-2 HD Remaster',
      );
      expect(ffxDetail.ownership_status).toBe(1);
      expect(ffxDetail.has_media).toBe(1);

      // Simulated localized display title ("Mega Man Legacy Collection") with base_title preserved
      const megaManDetail = {
        id: '1663-1',
        title: 'Mega Man Legacy Collection',
        base_title: 'Mega Man Legacy Collection 1 + 2',
        platform_id: 26, // Switch
        region: 'USA',
        releases: [
          {
            id: '1663-1',
            source: 'nintendo_revised',
            comments: 'Download updates to version 1.0.1',
          },
        ],
        voucher_notes: undefined as string[] | undefined,
      };

      enrichGameDetailWithCompanionsAndVouchers(megaManDetail, []);
      expect(megaManDetail.voucher_notes).toBeDefined();
      expect(megaManDetail.voucher_notes![0]).toContain(
        'Mega Man Legacy Collection 2',
      );

      // Japanese Switch release of Mega Man Legacy Collection doesn't wrongly inherit USA voucher fallback
      const megaManJp = {
        id: '1663-3',
        title: 'Mega Man Legacy Collection 1 + 2',
        platform_id: 26,
        region: 'Japan',
        releases: [
          { id: '1663-3', source: 'nscollectors', comments: 'Capcom' },
        ],
        voucher_notes: undefined as string[] | undefined,
      };
      enrichGameDetailWithCompanionsAndVouchers(megaManJp, []);
      expect(megaManJp.voucher_notes).toBeUndefined();

      // Database-first promotion from Nintendo Revised D1 comments (e.g. Mega Man X: Legacy Collection 1+2)
      const mmxUsa = {
        id: '1665-1',
        title: 'Mega Man X: Legacy Collection 1+2',
        platform_id: 26,
        region: 'USA',
        releases: [
          {
            id: '1665-1',
            source: 'nintendo_revised',
            comments:
              'Mega Man X Legacy Collection 1 is Complete on cart, Mega Man X Legacy Collection 2 is a download code and has a 6.6 GB download',
          },
        ],
        voucher_notes: undefined as string[] | undefined,
      };
      enrichGameDetailWithCompanionsAndVouchers(mmxUsa, []);
      expect(mmxUsa.voucher_notes).toHaveLength(1);
      expect(mmxUsa.voucher_notes![0]).toContain('download code');

      // Non-voucher "Complete on cart" comments on Asia imports stay clean
      const ffxAsia = {
        id: '1567-5',
        title: 'Final Fantasy X/X-2 HD Remaster',
        platform_id: 26,
        region: 'Asia',
        releases: [
          {
            id: '1567-5',
            source: 'nintendo_revised',
            comments: 'Complete on cart **Both FFX and FFX-2 are on cart**',
          },
        ],
        voucher_notes: undefined as string[] | undefined,
      };
      enrichGameDetailWithCompanionsAndVouchers(ffxAsia, []);
      expect(ffxAsia.voucher_notes).toBeUndefined();
    });
  });

  describe('Modern Optical Disc Physical Verification (PS4 & PS5)', () => {
    it('should elevate PS4/PS5 retail games only when verified in canonical_releases and classify serial-only hints as Tier 2 likely_physical', () => {
      const canonicalPs4: CanonicalRelease[] = [
        {
          platform_id: 34,
          raw_title: "Marvel's Spider-Man",
          normalized_title: 'marvelsspiderman',
          region: 'USA',
          variants: null,
          rom_name: "Marvel's Spider-Man (USA).iso",
          rom_crc: '12345678',
          serial_code: 'CUSA-02299',
          source: 'dat',
        },
      ];
      const verifiedRes = detectPhysicalReleaseStatus({
        platformId: 34, // PS4
        gameTitle: "Marvel's Spider-Man",
        serialCode: 'CUSA-02299',
        canonicalReleases: canonicalPs4,
      });
      expect(verifiedRes.physical_status).toBe('verified_physical');
      expect(verifiedRes.verification_tier).toBe(1);
      expect(verifiedRes.is_physical).toBe(true);

      const serialOnlyRes = detectPhysicalReleaseStatus({
        platformId: 35, // PS5
        gameTitle: "Marvel's Spider-Man: Miles Morales",
        serialCode: 'PPSA-01411',
        canonicalReleases: [],
      });
      expect(serialOnlyRes.physical_status).toBe('likely_physical');
      expect(serialOnlyRes.verification_tier).toBe(2);
      expect(serialOnlyRes.is_physical).toBe(true);
      expect(
        serialOnlyRes.reasons.some((r) =>
          r.includes('Physical platform serial code detected'),
        ),
      ).toBe(true);
    });

    it('should not allow non-Latin subtitle alternative names to falsely match 2013 reboot disc on PS3', () => {
      // PS3 (32) has a verified physical release of the 2013 reboot "Tomb Raider"
      const ps3RebootRelease = [
        {
          id: 717402,
          platform_id: 32,
          raw_title: 'Tomb Raider',
          normalized_title: 'tombraider',
          region: 'USA',
          variants: null,
          rom_name: 'Tomb Raider (USA).iso',
          rom_crc: null,
          serial_code: null,
          barcode: null,
          publisher: 'Square Enix',
          source: 'dat' as const,
        },
      ];

      // Tomb Raider IV: The Last Revelation has Russian alt name with Cyrillic subtitle
      const resIV = detectPhysicalReleaseStatus({
        platformId: 32, // PS3
        gameTitle: 'Tomb Raider: The Last Revelation',
        alternativeNames: [
          {
            comment: 'Russian title',
            name: 'Tomb Raider: Последнее откровение',
          },
        ],
        firstReleaseDate: 943401600, // 1999
        platformLaunchDate: '2006-11-17',
        publisher: 'Eidos Interactive',
        canonicalReleases: ps3RebootRelease,
      });
      expect(resIV.physical_status).toBe('digital_only');
      expect(resIV.is_physical).toBe(false);

      // Tomb Raider: Chronicles has Russian alt name
      const resChronicles = detectPhysicalReleaseStatus({
        platformId: 32, // PS3
        gameTitle: 'Tomb Raider: Chronicles',
        alternativeNames: [
          { comment: 'Russian title', name: 'Tomb Raider: Хроники' },
        ],
        firstReleaseDate: 974419200, // 2000
        platformLaunchDate: '2006-11-17',
        publisher: 'Eidos Interactive',
        canonicalReleases: ps3RebootRelease,
      });
      expect(resChronicles.physical_status).toBe('digital_only');
      expect(resChronicles.is_physical).toBe(false);

      // Tomb Raider: Legend has Russian alt name
      const resLegend = detectPhysicalReleaseStatus({
        platformId: 32, // PS3
        gameTitle: 'Tomb Raider: Legend',
        alternativeNames: [
          { comment: 'Russian title', name: 'Tomb Raider - Легенда' },
        ],
        firstReleaseDate: 1144368000, // 2006
        platformLaunchDate: '2006-11-17',
        publisher: 'Eidos Interactive',
        canonicalReleases: ps3RebootRelease,
      });
      expect(resLegend.physical_status).toBe('digital_only');
      expect(resLegend.is_physical).toBe(false);

      // Actual 2013 reboot game MUST match
      const resReboot = detectPhysicalReleaseStatus({
        platformId: 32, // PS3
        gameTitle: 'Tomb Raider',
        firstReleaseDate: 1362441600, // 2013
        platformLaunchDate: '2006-11-17',
        publisher: 'Square Enix',
        canonicalReleases: ps3RebootRelease,
      });
      expect(resReboot.physical_status).toBe('verified_physical');
      expect(resReboot.is_physical).toBe(true);
    });
  });

  describe('Scoped Compilation Disc Subtitles, Multi-Disc Deduplication & Bonus Disc Enrichment', () => {
    it('should scope compilation disc subtitles (Batman: Return to Arkham, BioShock: The Collection) without affecting standalone releases', () => {
      const arkham1 =
        'Batman - Return to Arkham (USA) (En,Fr,Es) (Arkham Asylum).iso';
      const arkham2 =
        'Batman - Return to Arkham (USA) (En,Fr,Es) (Arkham City).iso';
      expect(extractVariants(arkham1, 34)).toBeNull();
      expect(extractVariants(arkham2, 34)).toBeNull();
      expect(getRomGroupingKey(arkham1)).toBe(getRomGroupingKey(arkham2));
      expect(extractDiscLabel(arkham1)).toBe('Arkham Asylum');
      expect(extractDiscLabel(arkham2)).toBe('Arkham City');

      // Standalone releases or unrelated parentheticals are never treated as compilation disc roles
      expect(
        extractVariants('Some Other Game (USA) (Arkham Asylum).iso', 34),
      ).toBe('Arkham Asylum');
      expect(
        extractVariants('Some Other Game (USA) (Heavy Rain).iso', 34),
      ).toBe('Heavy Rain');
    });

    it('should preserve all discs of multi-disc games in deduplicateDatReleases()', () => {
      const raw = [
        {
          name: 'Final Fantasy VII Remake (USA) (Data Disc)',
          roms: [
            {
              name: 'Final Fantasy VII Remake (USA) (Data Disc).iso',
              crc: '11111111',
            },
          ],
        },
        {
          name: 'Final Fantasy VII Remake (USA) (Play Disc)',
          roms: [
            {
              name: 'Final Fantasy VII Remake (USA) (Play Disc).iso',
              crc: '22222222',
            },
          ],
        },
      ];
      const deduped = deduplicateDatReleases(34, raw);
      expect(deduped).toHaveLength(2);
      expect(deduped.map((d) => d.rom_name)).toEqual([
        'Final Fantasy VII Remake (USA) (Data Disc).iso',
        'Final Fantasy VII Remake (USA) (Play Disc).iso',
      ]);
    });

    it('should attach retail pack-in discs to their host game in detectPhysicalReleaseStatus() while blocking standalone demo matching', () => {
      const canonical = [
        {
          platform_id: 30,
          raw_title: 'Zone of the Enders',
          normalized_title: 'zoneenders',
          region: 'USA',
          variants: null,
          rom_name: 'Zone of the Enders (USA).iso',
          rom_crc: 'AAAAAAAA',
          source: 'dat' as const,
        },
        {
          platform_id: 30,
          raw_title: 'Metal Gear Solid 2 - Sons of Liberty - Trial Edition',
          normalized_title: 'metalgearsolid2sonslibertytrial',
          region: 'USA',
          variants: 'Demo',
          rom_name:
            'Metal Gear Solid 2 - Sons of Liberty - Trial Edition (USA) (Demo).cue',
          rom_crc: 'BBBBBBBB',
          source: 'dat' as const,
        },
      ];

      const zoeRes = detectPhysicalReleaseStatus({
        platformId: 30,
        gameTitle: 'Zone of the Enders',
        canonicalReleases: canonical,
      });
      expect(zoeRes.matched_releases).toHaveLength(2);

      const mgs2Res = detectPhysicalReleaseStatus({
        platformId: 30,
        gameTitle: 'Metal Gear Solid 2: Sons of Liberty',
        canonicalReleases: canonical,
      });
      expect(mgs2Res.matched_releases).toHaveLength(0);
    });

    it('should enrich 2-disc Bonus Editions (isBonusEdition: true) with companion Base Game disc(s) without marking standard release as Superseded', () => {
      // Standard 1-disc Alan Wake must NOT be tagged 'Superseded'
      expect(
        extractVariants(
          'Alan Wake (World) (En,Ja,Fr,De,Es,It,Zh,Ko,Pl,Ru).iso',
          48,
        ),
      ).toBeNull();

      const platformReleases: CompanionDiscCandidateRow[] = [
        {
          id: 'alan-wake-std',
          game_id: 3712,
          game_title: 'Alan Wake',
          platform_id: 48,
          region: 'World',
          variants: null,
          rom_name: 'Alan Wake (World) (En,Ja,Fr,De,Es,It,Zh,Ko,Pl,Ru).iso',
          rom_crc: '12345678',
          has_media: 1,
          ownership_status: 1,
          release_date: '2010-05-18',
        },
        {
          id: 'alan-wake-bonus',
          game_id: 3712,
          game_title: 'Alan Wake',
          platform_id: 48,
          region: 'USA, Europe',
          variants: 'Bonus Disc',
          rom_name:
            'Alan Wake (USA, Europe) (En,Ja,Fr,De,Es,It,Zh,Ko,Pl,Ru) (Bonus Disc).iso',
          rom_crc: '87654321',
          has_media: 0,
          ownership_status: 0,
          release_date: '2010-05-18',
        },
      ];

      const bonusDetail: Parameters<
        typeof enrichGameDetailWithCompanionsAndVouchers
      >[0] = {
        id: 'alan-wake-bonus',
        stable_id: 3712,
        title: 'Alan Wake',
        platform_id: 48,
        region: 'USA, Europe',
        variants: 'Bonus Disc',
        rom_name:
          'Alan Wake (USA, Europe) (En,Ja,Fr,De,Es,It,Zh,Ko,Pl,Ru) (Bonus Disc).iso',
        releases: [
          {
            id: 'alan-wake-bonus',
            game_id: 3712,
            region: 'USA, Europe',
            variants: 'Bonus Disc',
            rom_name:
              'Alan Wake (USA, Europe) (En,Ja,Fr,De,Es,It,Zh,Ko,Pl,Ru) (Bonus Disc).iso',
            rom_crc: '87654321',
            has_media: 0,
            ownership_status: 0,
          },
        ],
      };

      enrichGameDetailWithCompanionsAndVouchers(bonusDetail, platformReleases);
      expect(bonusDetail.releases).toHaveLength(2);
      expect(bonusDetail.releases![0]['disc_label']).toBe('Disc 1 (Base Game)');
      expect(bonusDetail.releases![0]['is_companion_base_disc']).toBe(true);
      expect(bonusDetail.releases![1]['disc_label']).toBe(
        'Disc 2 (Bonus Disc)',
      );
    });

    it('should cross-link standalone-case bonus discs (Pokémon Colosseum Bonus Disc <-> Pokémon Colosseum)', () => {
      const gcReleases: CompanionDiscCandidateRow[] = [
        {
          id: 'pokemon-colosseum-usa',
          game_id: 734,
          game_title: 'Pokémon Colosseum',
          platform_id: 20,
          region: 'USA',
          variants: null,
          rom_name: 'Pokemon Colosseum (USA).iso',
          rom_crc: 'AAAA1111',
          has_media: 1,
          ownership_status: 1,
          release_date: '2004-03-22',
        },
        {
          id: 'pokemon-colosseum-bonus-usa',
          game_id: 735,
          game_title: 'Pokémon Colosseum Bonus Disc',
          platform_id: 20,
          region: 'USA',
          variants: null,
          rom_name: 'Pokemon Colosseum Bonus Disc (USA).iso',
          rom_crc: 'BBBB2222',
          has_media: 1,
          ownership_status: 1,
          release_date: '2004-02-09',
        },
      ];

      const colosseumDetail: Parameters<
        typeof enrichGameDetailWithCompanionsAndVouchers
      >[0] = {
        id: 'pokemon-colosseum-usa',
        stable_id: 734,
        title: 'Pokémon Colosseum',
        platform_id: 20,
        region: 'USA',
        releases: [
          {
            id: 'pokemon-colosseum-usa',
            rom_name: 'Pokemon Colosseum (USA).iso',
          },
        ],
      };

      enrichGameDetailWithCompanionsAndVouchers(colosseumDetail, gcReleases);
      expect(colosseumDetail.shared_media_releases).toBeDefined();
      expect(
        colosseumDetail.shared_media_releases!.some(
          (s) => s.id === 'pokemon-colosseum-bonus-usa',
        ),
      ).toBe(true);
    });
  });

  describe('Redump category filtering, PSVR routing, and conservative noise guards', () => {
    it('ignores non-game Redump categories while preserving Games, Add-Ons, Bonus Discs, Educational, and unclassified entries', () => {
      for (const cat of IGNORED_REDUMP_CATEGORIES) {
        expect(
          isIgnoredFormatRelease(
            'Sample Release (USA)',
            'Sample Release (USA).iso',
            29,
            cat,
          ),
        ).toBe(true);
      }

      for (const keepCat of [
        'Games',
        'Add-Ons',
        'Bonus Discs',
        'Educational',
      ]) {
        expect(
          isIgnoredFormatRelease(
            'Sample Release (USA)',
            'Sample Release (USA).iso',
            29,
            keepCat,
          ),
        ).toBe(false);
      }
      expect(
        isIgnoredFormatRelease(
          'Sample Release (USA)',
          'Sample Release (USA).iso',
          29,
          null,
        ),
      ).toBe(false);
    });

    it('allows curated boxed PSVR Demo Discs directly on PS4 (34)', () => {
      for (const title of [
        'PlayStation VR Demo Disc (USA)',
        'PlayStation VR Demo Disc 2.0 (USA)',
        'PlayStation VR Demo Disc 3 (USA)',
      ]) {
        expect(isIgnoredFormatRelease(title, `${title}.iso`, 34, 'Demos')).toBe(
          false,
        );
      }
    });

    it('ignores Genesis Lock-On combination ROMs, explicit CD-i Video tags, and non-parenthetical noise without dropping real games', () => {
      expect(
        isIgnoredFormatRelease(
          'Sonic & Knuckles + Sonic The Hedgehog 3 (World) (Lock-On Combination)',
          'Sonic & Knuckles + Sonic The Hedgehog 3.md',
          37,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Back to the Future (Europe) (Video)',
          'Back to the Future (Europe) (Video).cue',
          28,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Fossil Fighters - Gift Fossil - Air (USA)',
          'Fossil Fighters - Gift Fossil - Air (USA).nds',
          21,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Official U.S. PlayStation Magazine Demo Disc 01 (USA)',
          'OPM01.cue',
          29,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Action Replay Max (USA)',
          'Action Replay Max (USA).iso',
          30,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Atari PAM Diagnostics (USA)',
          'Atari PAM Diagnostics (USA).a52',
          3,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Lynx II Production Test Program (USA)',
          'Lynx II Production Test Program.lnx',
          5,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Game Boy Aging Cartridge (World)',
          'Game Boy Aging Cartridge (World).gb',
          14,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'A Hole New World PALCOM Style Packaging Version (USA)',
          'hole.nsp',
          26,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Raging Bless - Gouma Mokushiroku (Japan)',
          'raging.iso',
          30,
        ),
      ).toBe(false);

      // Legitimate games & curated pack-ins must remain preserved
      expect(
        isIgnoredFormatRelease(
          'Trials Fusion (USA)',
          'Trials Fusion (USA).iso',
          34,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Demolition Derby (USA)',
          'Demolition Derby (USA).bin',
          29,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Hotel Mario (USA)',
          'Hotel Mario (USA).cue',
          28,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Mega Man Legends 2 (USA) (Demo)',
          'Mega Man Legends 2 (USA) (Demo).cue',
          29,
          'Demos',
        ),
      ).toBe(false);
      // Structural compilation/cross-platform extract rejection preserves budget lines
      expect(
        isIgnoredFormatRelease(
          'Teenage Mutant Ninja Turtles',
          'Teenage Mutant Ninja Turtles (USA) (The Cowabunga Collection).nes',
          13,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Assault Suits Valken',
          'Assault Suits Valken (World) (En) (Switch).sfc',
          15,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Armored Core 4',
          'Armored Core 4 (Japan) (The Best Collection).iso',
          32,
        ),
      ).toBe(false);
    });

    it('drops ignored Redump <category> releases during deduplicateDatReleases', () => {
      const result = deduplicateDatReleases(34, [
        {
          name: 'Bloodborne (USA)',
          category: 'Games',
          roms: [{ name: 'Bloodborne (USA).iso', crc: 'aa112233' }],
        },
        {
          name: 'Some Kiosk Sampler (USA)',
          category: 'Demos',
          roms: [
            {
              name: 'Some Kiosk Sampler (USA).iso',
              crc: 'bb112233',
            },
          ],
        },
      ]);
      expect(result).toHaveLength(1);
      expect(result[0].raw_title).toBe('Bloodborne');
    });

    it('collapses same-CRC entries in deduplicateDatReleases and merges cross-region labels via hasSamePhysicalRomCrc/mergeCanonicalRegions', () => {
      expect(
        hasSamePhysicalRomCrc(
          { rom_crc: 'deadbeef', rom_name: 'Game (USA).iso' },
          { rom_crc: 'DEADBEEF', rom_name: 'Game (Europe).iso' },
        ),
      ).toBe(true);
      expect(
        hasSamePhysicalRomCrc(
          { rom_crc: 'deadbeef', rom_name: 'Game (USA) (Disc 1).iso' },
          { rom_crc: 'DEADBEEF', rom_name: 'Game (USA) (Disc 2).iso' },
        ),
      ).toBe(false);
      expect(mergeCanonicalRegions('USA', 'Europe')).toBe('USA, Europe');
      expect(mergeCanonicalRegions('USA, Europe', 'USA')).toBe('USA, Europe');
      expect(mergeCanonicalRegions('USA', 'World')).toBe('World');

      const deduped = deduplicateDatReleases(34, [
        {
          name: 'Regional Alias Alpha (USA)',
          publisher: 'PubA',
          roms: [
            {
              name: 'Regional Alias Alpha (USA).iso',
              crc: 'aaaa1234',
              serial: 'CUSA-00001',
            },
          ],
        },
        {
          name: 'Regional Alias Beta (Europe)',
          roms: [
            {
              name: 'Regional Alias Beta (Europe).iso',
              crc: 'AAAA1234',
            },
          ],
        },
      ]);
      expect(deduped).toHaveLength(1);
      expect(deduped[0].region).toBe('USA, Europe');
      expect(deduped[0].serial_code).toBe('CUSA-00001');
      expect(deduped[0].publisher).toBe('PubA');
    });
  });

  describe('normalizeRegionTokens & regionsOverlap', () => {
    it('normalizes regional aliases and matches overlapping multi-region strings without equating Japan with Asia', () => {
      expect(Array.from(normalizeRegionTokens('US / PAL / CERO'))).toEqual([
        'USA',
        'Europe',
        'Japan',
      ]);
      expect(regionsOverlap('Europe, Australia', 'Europe')).toBe(true);
      expect(regionsOverlap('USA, Europe', 'UK')).toBe(true);
      expect(regionsOverlap('North America', 'ESRB')).toBe(true);
      expect(regionsOverlap('World', 'Japan')).toBe(true);
      expect(regionsOverlap(null, 'USA')).toBe(true);
      expect(regionsOverlap('Japan', 'Asia')).toBe(false);
      expect(regionsOverlap('USA', 'Europe')).toBe(false);
    });
  });

  describe('normalizeSerialTokens, serialCodesOverlap, and isRedundantNullCrcReleaseForExisting', () => {
    it('collapses same-serial null-CRC duplicates while preserving distinct disc/cart revisions', () => {
      expect(normalizeSerialTokens('CUSA-01022, CUSA-01022/RUS')).toEqual([
        'CUSA01022',
        'CUSA01022RUS',
      ]);
      expect(serialCodesOverlap('CUSA05347', 'CUSA-05347')).toBe(true);

      // Same release: Darksiders: Warmastered Edition null-CRC duplicate with edition variant
      expect(
        isRedundantNullCrcReleaseForExisting(
          {
            region: 'USA',
            variants: null,
            rom_name:
              'Darksiders - Warmastered Edition (USA) (En,Ja,Fr,De,Es,It,Pt,Ko,Pl,Ru,Cs).iso',
            serial_code: 'CUSA-05347',
          },
          {
            region: 'USA',
            variants: 'Warmastered Edition',
            rom_crc: null,
            serial_code: 'CUSA-05347',
          },
          'Darksiders: Warmastered Edition',
        ),
      ).toBe(true);

      // Same release: Doom v01.00 null-CRC duplicate matching existing v01.00 ISO
      expect(
        isRedundantNullCrcReleaseForExisting(
          {
            region: 'USA',
            variants: null,
            rom_name:
              'Doom - The Classics Collection (USA) (En,Ja,Fr,De,Es,It) (v01.00).iso',
            serial_code: 'CUSA-28429',
          },
          {
            region: 'USA',
            variants: 'v01.00',
            rom_crc: null,
            serial_code: 'CUSA-28429',
          },
          'Doom: The Classics Collection',
        ),
      ).toBe(true);

      // Distinct release: Doom v02.00 with CRC does NOT collapse
      expect(
        isRedundantNullCrcReleaseForExisting(
          {
            region: 'USA',
            variants: null,
            rom_name:
              'Doom - The Classics Collection (USA) (En,Ja,Fr,De,Es,It) (v01.00).iso',
            serial_code: 'CUSA-28429',
          },
          {
            region: 'USA',
            variants: 'v02.00',
            rom_crc: 'f41c8bae',
            serial_code: 'CUSA-28429',
          },
          'Doom: The Classics Collection',
        ),
      ).toBe(false);

      // Distinct cartridge revision: Switch Rev 000 vs Rev 001 with same serial
      expect(
        isRedundantNullCrcReleaseForExisting(
          {
            region: 'Europe',
            variants: 'Rev 000 (v1.0.0)',
            rom_name: null,
            serial_code: 'LA-H-ACBAA-EUR',
          },
          {
            region: 'Europe',
            variants: 'Rev 001 (v1.1.0)',
            rom_crc: null,
            serial_code: 'LA-H-ACBAA-EUR',
          },
          'Animal Crossing: New Horizons',
        ),
      ).toBe(false);
    });
  });

  describe('Cross-tier subsumption, identical-media packaging collapse, and exclusivity guard', () => {
    it('subsumes and upgrades coarse existence releases across Switch, Redump, and PS5 Limited Print', () => {
      const switchRev = {
        id: '1451-1',
        region: 'USA',
        variants: 'Rev 000 (v1.0.0)',
        serial_code: 'LA-H-AZRMA-USA',
        verified_source: 'nintendo_revised',
      };
      const nscoll = {
        id: '1451-5',
        region: 'USA',
        variants: null,
        source: 'nscollectors',
      };
      const retail = {
        id: '1451-6',
        region: 'USA',
        variants: "Collector's Edition",
        source: 'retail_catalog',
      };

      expect(isCoarseExistenceRelease(nscoll)).toBe(true);
      expect(isCoarseExistenceRelease(retail)).toBe(true);
      expect(isCoarseExistenceRelease(switchRev)).toBe(false);
      expect(isCoarseReleaseSubsumedByExisting([switchRev], nscoll)).toBe(true);
      expect(isCoarseReleaseSubsumedByExisting([switchRev], retail)).toBe(true);
      expect(findUpgradeableCoarseRelease([nscoll], switchRev)?.id).toBe(
        '1451-5',
      );

      // PS5 Limited Print: single-print upgrades serialstation / subsumes retail_catalog;
      // two-print (ps5db + ps5db) remains separate.
      const ltdPrint = {
        id: '3265-1',
        region: 'USA',
        variants: 'Limited Print',
        verified_source: 'ps5db',
      };
      expect(
        findUpgradeableCoarseRelease([ltdPrint], {
          region: 'USA',
          variants: null,
          serial_code: 'PPSA07397',
          source: 'serialstation',
        })?.id,
      ).toBe('3265-1');
      expect(
        findUpgradeableCoarseRelease(
          [
            ltdPrint,
            {
              id: '60144-2',
              region: 'USA',
              variants: null,
              verified_source: 'ps5db',
            },
          ],
          {
            region: 'USA',
            variants: null,
            serial_code: 'PPSA07397',
            source: 'serialstation',
          },
        )?.id,
      ).toBe('60144-2');
    });

    it('detects identical Switch cart product codes + Rev and composes distinct edition variants', () => {
      expect(normalizeSwitchCartProductCode('LA-H-AXSEB-USA')).toBe('AXSEB');
      expect(
        isIdenticalPhysicalMediaSignature(
          {
            region: 'USA',
            variants: 'Rev 000 (v1.0.0)',
            serial_code: 'LA-H-AXSEB-USA',
          },
          {
            region: 'USA',
            variants: 'Rev 000 (v1.0.0)',
            serial_code: 'LA-H-AXSEB-USA',
          },
        ),
      ).toBe(true);
      expect(
        isIdenticalPhysicalMediaSignature(
          {
            region: 'USA',
            variants: 'Rev 000 (v1.0.0)',
            serial_code: 'LA-H-ANXTA-USA',
          },
          {
            region: 'USA',
            variants: 'Rev 000 (v1.8.0)',
            serial_code: 'LA-H-ANXTN-USA',
          },
        ),
      ).toBe(false);
      expect(
        composeMergedReleaseVariant(
          'Rev 000 (v1.8.0)',
          "Prisoner's Edition",
          'Dead Cells',
        ),
      ).toBe("Prisoner's Edition — Rev 000 (v1.8.0)");
    });

    it('blocks base Switch games from claiming + Expansion Pass carts owned by standalone entries while keeping structural compilations exempt without stealing distinct editions', () => {
      const guard = new CanonicalLinkingExclusivityGuard([
        { stable_id: 1655, platform_id: 26, title: 'Mario Kart 8 Deluxe' },
        {
          stable_id: 1656,
          platform_id: 26,
          title: 'Mario Kart 8 Deluxe + Booster Course Pass',
        },
        { stable_id: 2516, platform_id: 32, title: 'Mass Effect 2' },
        {
          stable_id: 2518,
          platform_id: 32,
          title: 'Mass Effect Trilogy',
          metadata_json: JSON.stringify({ game_type: 3 }),
        },
        {
          stable_id: 3001,
          platform_id: 26,
          title: 'Grand Theft Auto: The Trilogy',
          metadata_json: JSON.stringify({ game_type: 3 }),
        },
        {
          stable_id: 3002,
          platform_id: 26,
          title: 'Grand Theft Auto: The Trilogy - The Definitive Edition',
        },
        {
          stable_id: 3003,
          platform_id: 26,
          title: 'Super Game Essentials',
          metadata_json: JSON.stringify({ game_type: 0 }),
        },
      ]);
      const expansionCart = {
        id: 1187900,
        platform_id: 26,
        raw_title: 'Mario Kart 8 Deluxe + Booster Course Pass',
      };
      expect(
        guard.canClaim(
          { stable_id: 1655, platform_id: 26, title: 'Mario Kart 8 Deluxe' },
          expansionCart,
        ),
      ).toBe(false);
      expect(
        guard.canClaim(
          {
            stable_id: 1656,
            platform_id: 26,
            title: 'Mario Kart 8 Deluxe + Booster Course Pass',
          },
          expansionCart,
        ),
      ).toBe(true);

      const me2Disc = {
        id: 717339,
        platform_id: 32,
        raw_title: 'Mass Effect 2',
      };
      guard.recordExistingLink(
        { stable_id: 2516, platform_id: 32, title: 'Mass Effect 2' },
        me2Disc,
      );
      expect(
        guard.canClaim(
          {
            stable_id: 2518,
            platform_id: 32,
            title: 'Mass Effect Trilogy',
            metadata_json: JSON.stringify({ game_type: 3 }),
          },
          me2Disc,
        ),
      ).toBe(true);

      // Even a compilation container cannot steal a distinct edition release owned verbatim by another entry
      expect(
        guard.canClaim(
          {
            stable_id: 3001,
            platform_id: 26,
            title: 'Grand Theft Auto: The Trilogy',
            metadata_json: JSON.stringify({ game_type: 3 }),
          },
          {
            id: 1190001,
            platform_id: 26,
            raw_title: 'Grand Theft Auto: The Trilogy - The Definitive Edition',
          },
        ),
      ).toBe(false);

      // Non-bundle standalone titles (e.g. "Essentials") do not become shared-disc exempt without structural signals
      const essentialsDisc = {
        id: 1190002,
        platform_id: 26,
        raw_title: 'Super Game',
      };
      guard.recordExistingLink(
        { stable_id: 3004, platform_id: 26, title: 'Super Game' },
        essentialsDisc,
      );
      expect(
        guard.canClaim(
          {
            stable_id: 3003,
            platform_id: 26,
            title: 'Super Game Essentials',
            metadata_json: JSON.stringify({ game_type: 0 }),
          },
          essentialsDisc,
        ),
      ).toBe(false);
    });
  });

  describe('Source precedence hierarchy & shared canonical noise filter', () => {
    it('assigns ordered tiers across all verified sources with retail_catalog/lgn in Tier 4', () => {
      expect(CANONICAL_SOURCE_PRIORITY['dat']).toBeLessThan(
        CANONICAL_SOURCE_PRIORITY['serialstation'],
      );
      expect(getCanonicalSourcePriority('serialstation')).toBeLessThan(
        getCanonicalSourcePriority('ps5db'),
      );
      expect(getCanonicalSourcePriority('ps5db')).toBeLessThan(
        getCanonicalSourcePriority('retail_catalog'),
      );
      expect(getCanonicalSourcePriority('retail_catalog')).toBeLessThan(
        getCanonicalSourcePriority('lgn'),
      );

      expect(getCanonicalSourceTier('dat')).toBe(1);
      expect(getCanonicalSourceTier('nintendo_revised')).toBe(1);
      expect(getCanonicalSourceTier('serialstation')).toBe(2);
      expect(getCanonicalSourceTier('ps5db')).toBe(3);
      expect(getCanonicalSourceTier('nscollectors')).toBe(3);
      expect(getCanonicalSourceTier('retail_catalog')).toBe(4);
      expect(getCanonicalSourceTier('lgn')).toBe(4);
      expect(getCanonicalSourceTier('nscollectors_upcoming')).toBe(4);
    });

    it('filters PlayStation Hits/demo/NFR noise while preserving Pokémon Platinum, Prototype, and PSVR Demo Discs', () => {
      expect(isCanonicalNoiseTitle('God of War [PlayStation Hits]', 34)).toBe(
        true,
      );
      expect(
        isCanonicalNoiseTitle(
          'Uncharted 4: A Thiefs End',
          34,
          'PlayStation Hits',
        ),
      ).toBe(true);
      expect(isCanonicalNoiseTitle('LittleBigPlanet (Essentials)', 31)).toBe(
        true,
      );
      expect(isCanonicalNoiseTitle('Kiosk Playable Demo Disc (USA)', 34)).toBe(
        true,
      );
      expect(isCanonicalNoiseTitle('Minecraft - Not For Resale', 35)).toBe(
        true,
      );

      // Preserve legitimate commercial games & curated PSVR Demo Discs
      expect(isCanonicalNoiseTitle('Pokémon Platinum', 21)).toBe(false);
      expect(isCanonicalNoiseTitle('Prototype', 34)).toBe(false);
      expect(isCanonicalNoiseTitle('PlayStation VR Demo Disc 2.0', 34)).toBe(
        false,
      );
      expect(isCanonicalNoiseTitle('Bloodborne', 34, 'Original')).toBe(false);
    });

    it('rejects Polymega host extracts and scopes parenthetical Collection/Anthology rejection to optical Redump platforms', () => {
      expect(isRetailHostEmulatorExtractTag('Polymega')).toBe(true);
      expect(
        isIgnoredFormatRelease('SNES Classic (USA) (Polymega)', 'rom.bin', 15),
      ).toBe(true);

      // Optical Redump platforms preserve (Collection)/(Anthology) retail budget edition tags
      expect(
        isIgnoredFormatRelease(
          'Armored Core 4 (Japan) (The Best Collection)',
          'Armored Core 4 (Japan) (The Best Collection).iso',
          31,
        ),
      ).toBe(false);

      // Cartridge/handheld No-Intro platforms reject (Collection)/(Anthology) emulator-extract compilation tags
      expect(
        isIgnoredFormatRelease(
          'Atari Collection 1 (USA) (Collection)',
          'Atari Collection 1 (USA).gba',
          19,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Contra Anthology (USA) (Anthology)',
          'Contra Anthology (USA).nes',
          13,
        ),
      ).toBe(true);
    });

    it('preserves distinct-CRC multi-language EU SKUs, distinct multi-disc media, and anthology Classics titles', () => {
      expect(extractLanguageTuple('Fire Emblem (Europe) (En,Fr,De).gba')).toBe(
        'En,Fr,De',
      );
      expect(extractLanguageTuple('Sword of Mana (Europe) (Es,It).gba')).toBe(
        'Es,It',
      );
      expect(extractLanguageTuple('Super Mario World (USA).sfc')).toBeNull();

      const dedupedMultiLang = deduplicateDatReleases(19, [
        {
          name: 'Fire Emblem (Europe) (En,Fr,De)',
          roms: [
            {
              name: 'Fire Emblem (Europe) (En,Fr,De).gba',
              crc: '1111AAAA',
            },
          ],
        },
        {
          name: 'Fire Emblem (Europe) (Es,It)',
          roms: [
            {
              name: 'Fire Emblem (Europe) (Es,It).gba',
              crc: '2222BBBB',
            },
          ],
        },
      ]);
      expect(dedupedMultiLang).toHaveLength(2);
      expect(dedupedMultiLang.map((r) => r.variants)).toEqual([
        'En,Fr,De',
        'Es,It',
      ]);

      expect(
        isExistingReleaseCoveringCandidate(
          {
            region: 'USA',
            variants: 'Standard',
            rom_name: 'Final Fantasy VII (USA) (Disc 1).cue',
            rom_crc: 'AAAA1111',
            serial_code: 'SCUS-94163',
          },
          {
            region: 'USA',
            variants: 'Standard',
            rom_name: 'Final Fantasy VII (USA) (Disc 2).cue',
            rom_crc: 'BBBB2222',
            serial_code: 'SCUS-94163',
          },
          'Final Fantasy VII',
        ),
      ).toBe(false);

      expect(
        isExistingReleaseCoveringCandidate(
          {
            region: 'Europe',
            variants: 'Standard',
            rom_name: 'Sample Game (Europe) (En,Fr).iso',
            rom_crc: 'CCCC3333',
            serial_code: 'SLES-00001',
          },
          {
            region: 'Europe',
            variants: 'Standard',
            rom_name: 'Sample Game (Europe) (Es,It).iso',
            rom_crc: 'DDDD4444',
            serial_code: 'SLES-00002',
          },
          'Sample Game',
        ),
      ).toBe(false);

      expect(isCanonicalNoiseTitle('Legacy of Kain: Classics', 34)).toBe(false);
      expect(isCanonicalNoiseTitle('MotorStorm: Platinum', 32)).toBe(true);
      expect(isCanonicalNoiseTitle('MotorStorm', 32, 'Platinum')).toBe(true);
    });

    it('blocks unlinked duplicate stubs, version_parent editions, and unrelated dual-compilations while preserving curated/superset sub-collections', () => {
      const existingCanon = {
        id: 5001,
        platform_id: 34,
        raw_title: 'Mega Man Legacy Collection 2 (USA)',
        rom_name: 'Mega Man Legacy Collection 2 (USA).iso',
        variants: null,
      };
      const primaryComp = {
        stable_id: 901,
        platform_id: 34,
        title: 'Mega Man Legacy Collection 2',
        igdb_id: 21126,
        bundle_parent_id: null,
        metadata_json: '{"game_type":3}',
      };
      const supersetComp = {
        stable_id: 902,
        platform_id: 34,
        title: 'Mega Man Legacy Collection 1 + 2',
        igdb_id: 57036,
        bundle_parent_id: null,
        metadata_json: '{"game_type":3}',
      };
      const unlinkedDupStub = {
        stable_id: 903,
        platform_id: 34,
        title: 'Rockman Classics Collection 2',
        igdb_id: null,
        bundle_parent_id: null,
        metadata_json: null,
      };
      const unrelatedDualComp = {
        stable_id: 904,
        platform_id: 34,
        title: 'Capcom Arcade Collection',
        igdb_id: 99999,
        bundle_parent_id: null,
        metadata_json: '{"game_type":3}',
      };

      const guard = new CanonicalLinkingExclusivityGuard([
        primaryComp,
        supersetComp,
        unlinkedDupStub,
        unrelatedDualComp,
      ]);
      guard.recordExistingLink(primaryComp, existingCanon);

      // Unlinked null-IGDB stub cannot claim a canonical already held on the same platform
      expect(guard.canClaim(unlinkedDupStub, existingCanon)).toBe(false);
      // Explicit multi-collection superset ("1 + 2") can still share sub-collection disc ("2")
      expect(guard.canClaim(supersetComp, existingCanon)).toBe(true);
      // Unrelated distinct-IGDB compilation cannot share another compilation's canonical
      expect(guard.canClaim(unrelatedDualComp, existingCanon)).toBe(false);

      // version_parent edition (e.g., Digital Expanded Edition) cannot share parent compilation's canonical
      const atariCanon = {
        id: 5002,
        platform_id: 35,
        raw_title: 'Atari 50: The Anniversary Celebration Expanded Edition',
        rom_name: null,
        variants: 'Expanded Edition',
      };
      const atariComp = {
        stable_id: 905,
        platform_id: 35,
        title: 'Atari 50: The Anniversary Celebration',
        igdb_id: 262835,
        bundle_parent_id: null,
        metadata_json: '{"game_type":3}',
      };
      const atariExpanded = {
        stable_id: 906,
        platform_id: 35,
        title: 'Atari 50: The Anniversary Celebration - Expanded Edition',
        igdb_id: 300001,
        version_parent_igdb_id: 262835,
        bundle_parent_id: null,
        metadata_json: '{"game_type":8,"igdb_version_parent_id":262835}',
      };
      const editionGuard = new CanonicalLinkingExclusivityGuard([
        atariComp,
        atariExpanded,
      ]);
      editionGuard.recordExistingLink(atariComp, atariCanon);
      expect(editionGuard.canClaim(atariExpanded, atariCanon)).toBe(false);
    });

    it('extends Switch cart prefix to LP- (A6), removes Vita DAT publisher allowlist (B4), registers PSVitaDB/curated tiers (B6), retains IGDB-matched Applications DATs (D9), and enforces C4c sequel/alias guards', () => {
      // A6: Switch 2 Game-Key Card LP- prefix
      expect(normalizeSwitchCartProductCode('LP-AAACA-USA')).toBe('AAACA');
      expect(normalizeSwitchCartProductCode('LA-H-AQ7PA-USA')).toBe('AQ7PA');

      // B4: Vita DAT entries without allowlist publisher (PSVgameSD / BlackFinPSV) are retained
      const vitaDeduped = deduplicateDatReleases(33, [
        {
          name: 'Oddworld: Stranger Wrath (USA)',
          roms: [
            { name: 'Oddworld - Stranger Wrath (USA).psv', crc: 'abcd1234' },
          ],
          publisher: 'Just Add Water',
        },
      ]);
      expect(vitaDeduped).toHaveLength(1);
      expect(vitaDeduped[0].platform_id).toBe(33);

      // B6: Tiers & priorities for psvitadb (Tier 2) and curated_physical (Tier 3)
      expect(getCanonicalSourceTier('psvitadb')).toBe(2);
      expect(getCanonicalSourceTier('curated_physical')).toBe(3);
      expect(CANONICAL_SOURCE_PRIORITY['psvitadb']).toBeLessThan(
        CANONICAL_SOURCE_PRIORITY['ps5db'],
      );
      expect(getCanonicalSourcePriority('curated_physical')).toBeGreaterThan(
        getCanonicalSourcePriority('nscollectors'),
      );

      // D9: Applications DAT retained when IGDB-cataloged on platform, dropped when uncataloged
      const datInput = [
        {
          name: 'Mario Paint (Japan, USA)',
          roms: [{ name: 'Mario Paint (Japan, USA).sfc', crc: '11223344' }],
          category: 'Applications',
        },
        {
          name: 'Uncataloged Utility Tool (USA)',
          roms: [
            { name: 'Uncataloged Utility Tool (USA).sfc', crc: '55667788' },
          ],
          category: 'Applications',
        },
      ];
      expect(deduplicateDatReleases(15, datInput)).toHaveLength(0);
      const catalogedOnly = deduplicateDatReleases(15, datInput, {
        igdbCatalogNormalizedTitles: new Set(['mariopaint']),
      });
      expect(catalogedOnly).toHaveLength(1);
      expect(catalogedOnly[0].raw_title).toBe('Mario Paint');
      expect(catalogedOnly[0].rom_name).toBe('Mario Paint (Japan, USA).sfc');

      // C4c: canClaim blocks I & II <-> III, compilation sequel conflict (#25546), working title (#22695-9), and verbatim-owned alias (#153-3)
      const c4Guard = new CanonicalLinkingExclusivityGuard([
        { stable_id: 3130, platform_id: 34, title: 'Shenmue III' },
        {
          stable_id: 25546,
          platform_id: 26,
          title: 'Dragon Quest I & II HD-2D Remake',
          metadata_json: '{"game_type":3}',
        },
        {
          stable_id: 153,
          platform_id: 14,
          title: 'Castlevania: The Adventure',
          igdb_id: 280475,
        },
        {
          stable_id: 66410,
          platform_id: 14,
          title: 'Konami GB Collection Vol. 1',
          igdb_id: 66410,
          metadata_json: '{"game_type":3}',
        },
        {
          stable_id: 22695,
          platform_id: 43,
          title: 'Shenmue',
          igdb_id: 22695,
        },
      ]);

      expect(
        c4Guard.canClaim(
          { stable_id: 3130, platform_id: 34, title: 'Shenmue III' },
          { id: 8001, platform_id: 34, raw_title: 'Shenmue I & II' },
        ),
      ).toBe(false);

      expect(
        c4Guard.canClaim(
          {
            stable_id: 25546,
            platform_id: 26,
            title: 'Dragon Quest I & II HD-2D Remake',
            metadata_json: '{"game_type":3}',
          },
          {
            id: 8002,
            platform_id: 26,
            raw_title: 'Dragon Quest III HD-2D Remake',
          },
        ),
      ).toBe(false);

      expect(
        c4Guard.canClaim(
          {
            stable_id: 153,
            platform_id: 14,
            title: 'Castlevania: The Adventure',
            igdb_id: 280475,
            alternative_names: [
              {
                name: 'Konami GB Collection vol.1',
                comment: 'Alternative title',
              },
            ],
          },
          {
            id: 661342,
            platform_id: 14,
            raw_title: 'Konami GB Collection Vol.1 (Europe)',
            rom_name: 'Konami GB Collection Vol.1 (Europe).gb',
          },
        ),
      ).toBe(false);

      expect(
        c4Guard.canClaim(
          {
            stable_id: 22695,
            platform_id: 43,
            title: 'Shenmue',
            igdb_id: 22695,
            alternative_names: [
              { name: 'Project Berkley', comment: 'Working title' },
            ],
          },
          {
            id: 735660,
            platform_id: 43,
            raw_title: 'Project Berkley (Japan)',
            rom_name: 'Project Berkley (Japan).iso',
          },
        ),
      ).toBe(false);

      // Preserves Mega Man X: Legacy Collection (#57039-3) -> 1+2 and Balatro -> Special Edition
      expect(
        c4Guard.canClaim(
          {
            stable_id: 57039,
            platform_id: 26,
            title: 'Mega Man X: Legacy Collection',
            metadata_json: '{"game_type":3}',
          },
          {
            id: 8003,
            platform_id: 26,
            raw_title: 'Mega Man X Legacy Collection 1+2',
          },
        ),
      ).toBe(true);
      expect(
        c4Guard.canClaim(
          { stable_id: 9001, platform_id: 26, title: 'Balatro' },
          { id: 8004, platform_id: 26, raw_title: 'Balatro: Special Edition' },
        ),
      ).toBe(true);

      // C4d validateMatchSequelAndAlias: preserves Breakaway IV tilde match (#5-1),
      // bonus discs (#735-1, #3804-2, #3820-2), DAT subtitles (Doom II), and retail romanization aliases
      // (Persona 3 Dancing Moon Night) while blocking #64500-1 franchise collisions & sequel hijacks
      const c4dGuard = new CanonicalLinkingExclusivityGuard([
        {
          stable_id: 5,
          platform_id: 2,
          title: 'Breakout',
          alternative_names: [
            { name: 'Breakaway IV', comment: 'Alternative title' },
          ],
        },
        {
          stable_id: 735,
          platform_id: 20,
          title: 'Pokémon Colosseum Bonus Disc',
          alternative_names: null,
        },
        {
          stable_id: 3820,
          platform_id: 48,
          title: 'Gears of War 2',
          alternative_names: [{ name: 'Gears 2', comment: 'Other' }],
        },
        {
          stable_id: 13682,
          platform_id: 19,
          title: 'Doom II: Hell on Earth',
          alternative_names: [
            { name: 'DOOM II: Hell on Earth', comment: 'Stylized title' },
          ],
        },
        {
          stable_id: 56287,
          platform_id: 33,
          title: 'Persona 3: Dancing in Moonlight',
          alternative_names: [
            {
              name: 'Persona 3: Dancing Moon Night',
              comment: 'Japanese title - romanization',
            },
          ],
        },
        {
          stable_id: 57081,
          platform_id: 26,
          title:
            'Secrets of Magic: The Book of Spells & Secrets of Magic 2: Witches and Wizards - Double Pack',
          metadata_json: '{"game_type":3}',
        },
        {
          stable_id: 64500,
          platform_id: 26,
          title: 'Star Wars: Hunters',
          alternative_names: [],
        },
        {
          stable_id: 64501,
          platform_id: 26,
          title: 'STAR WARS: Dark Forces Remaster',
        },
      ]);

      expect(
        c4dGuard.validateMatchSequelAndAlias(
          {
            stable_id: 5,
            platform_id: 2,
            title: 'Breakout',
            alternative_names: [
              { name: 'Breakaway IV', comment: 'Alternative title' },
            ],
          },
          {
            id: 901,
            platform_id: 2,
            raw_title: 'Breakout ~ Breakaway IV',
            rom_name: 'Breakout ~ Breakaway IV (Japan, USA) (En).a26',
            source: 'dat',
          },
        ).valid,
      ).toBe(true);
      expect(
        c4dGuard.validateMatchSequelAndAlias(
          {
            stable_id: 735,
            platform_id: 20,
            title: 'Pokémon Colosseum Bonus Disc',
            alternative_names: null,
          },
          {
            id: 902,
            platform_id: 20,
            raw_title: 'Pokemon Colosseum',
            variants: 'Bonus Disc',
            rom_name: 'Pokemon Colosseum (USA) (Bonus Disc).iso',
            source: 'dat',
          },
        ).valid,
      ).toBe(true);
      expect(
        c4dGuard.validateMatchSequelAndAlias(
          {
            stable_id: 3820,
            platform_id: 48,
            title: 'Gears of War 2',
            alternative_names: [],
          },
          {
            id: 903,
            platform_id: 48,
            raw_title: 'Gears of War 2 - Limited Edition Bonus Disc',
            rom_name:
              'Gears of War 2 - Limited Edition Bonus Disc (USA, Europe).iso',
            source: 'dat',
          },
        ).valid,
      ).toBe(true);
      expect(
        c4dGuard.validateMatchSequelAndAlias(
          {
            stable_id: 13682,
            platform_id: 19,
            title: 'Doom II: Hell on Earth',
            alternative_names: [],
          },
          {
            id: 904,
            platform_id: 19,
            raw_title: 'Doom II',
            rom_name: 'Doom II (USA).gba',
            source: 'dat',
          },
        ).valid,
      ).toBe(true);
      expect(
        c4dGuard.validateMatchSequelAndAlias(
          {
            stable_id: 56287,
            platform_id: 33,
            title: 'Persona 3: Dancing in Moonlight',
            alternative_names: [
              {
                name: 'Persona 3: Dancing Moon Night',
                comment: 'Japanese title - romanization',
              },
            ],
          },
          {
            id: 905,
            platform_id: 33,
            raw_title: 'Persona 3: Dancing Moon Night',
            region: 'USA',
            source: 'retail_catalog',
          },
        ).valid,
      ).toBe(true);
      expect(
        c4dGuard.validateMatchSequelAndAlias(
          {
            stable_id: 57081,
            platform_id: 26,
            title:
              'Secrets of Magic: The Book of Spells & Secrets of Magic 2: Witches and Wizards - Double Pack',
            metadata_json: '{"game_type":3}',
          },
          {
            id: 906,
            platform_id: 26,
            raw_title: 'Secrets of Magic 1+2',
            source: 'nintendo_revised',
          },
        ).valid,
      ).toBe(true);
      expect(
        c4dGuard.validateMatchSequelAndAlias(
          {
            stable_id: 64500,
            platform_id: 26,
            title: 'Star Wars: Hunters',
            alternative_names: [],
          },
          {
            id: 907,
            platform_id: 26,
            raw_title: 'STAR WARS: Dark Forces Remaster VHS Edition',
            region: 'USA',
            source: 'retail_catalog',
          },
        ).valid,
      ).toBe(false);
    });
  });

  describe('resolveStorefrontCanonicalSignature', () => {
    it('preserves explicit non-Standard editions while keeping Standard and base storefront listings unvarianted', () => {
      const deluxe = resolveStorefrontCanonicalSignature({
        rawTitle: 'Edge of Memories - Deluxe Edition',
        variants: 'Deluxe Edition',
        source: 'retail_catalog',
      });
      expect(deluxe).not.toBeNull();
      expect(deluxe!.variants).toBe('Deluxe Edition');
      expect(deluxe!.explicitEdition).toBe(true);
      expect(deluxe!.normalizedTitle).toBe(
        normalizeTitleForMatching('Edge of Memories - Deluxe Edition'),
      );
      expect(deluxe!.normalizedTitle).toContain('deluxe');
      expect(deluxe!.normalizedTitle).not.toBe(deluxe!.baseNormalizedTitle);

      const standard = resolveStorefrontCanonicalSignature({
        rawTitle: 'Edge of Memories - Standard Edition',
        variants: 'Standard Edition',
        source: 'retail_catalog',
      });
      expect(standard).not.toBeNull();
      expect(standard!.variants).toBeNull();
      expect(standard!.explicitEdition).toBe(false);
      expect(standard!.normalizedTitle).toBe(standard!.baseNormalizedTitle);

      const base = resolveStorefrontCanonicalSignature({
        rawTitle: 'Celeste',
        variants: null,
        source: 'retail_catalog',
      });
      expect(base).not.toBeNull();
      expect(base!.variants).toBeNull();
      expect(base!.explicitEdition).toBe(false);
      expect(base!.normalizedTitle).toBe(normalizeTitleForMatching('Celeste'));
    });

    it('preserves native Switch/Vita collections while blocking retro cartridge compilation extracts and sharing disc/ROM helpers', () => {
      expect(
        isIgnoredFormatRelease(
          'Glover (QUByte Classics)',
          'Glover (QUByte Classics).nsp',
          26,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Japanese Rail Sim: Journey to Kyoto (Best Collection)',
          'Japanese Rail Sim (Best Collection).nsp',
          26,
        ),
      ).toBe(false);
      expect(
        isIgnoredFormatRelease(
          'Glover (QUByte Classics)',
          'Glover (QUByte Classics).z64',
          17,
        ),
      ).toBe(true);
      expect(
        isIgnoredFormatRelease(
          'Baseball',
          'Baseball (USA) (Activision Anthology - Remix Edition).a26',
          26,
        ),
      ).toBe(true);

      expect(stripRomExtension('Halo (USA).xiso.iso')).toBe('Halo (USA)');
      expect(stripRomExtension('Chrono Trigger (USA).sfc')).toBe(
        'Chrono Trigger (USA)',
      );
      expect(isPackInCompanionDiscLabel('Bonus Disc')).toBe(true);
      expect(isPackInCompanionDiscLabel('Limited Edition')).toBe(false);
      expect(extractDiscOrdinal({ disc_label: 'Disc 2' })).toBe(2);
      expect(
        extractDiscOrdinal({
          rom_name: 'Final Fantasy VII (USA) (Disc 3).chd',
        }),
      ).toBe(3);
      expect(extractDiscOrdinal({ rom_name: 'Tetris (USA).gb' })).toBe(99);
    });
  });
});
