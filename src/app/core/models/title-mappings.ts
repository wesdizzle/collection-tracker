/**
 * Canonical title, multi-disc, companion disc, and box-set grouping mappings
 * used by the collection list pipeline.
 */

export {
  COMPILATION_DISC_SUBTITLES,
  isCompilationDiscSubtitle,
} from '../../../../shared/source_format';
export {
  BOX_SET_ROM_GROUPING_MAP,
  normalizeForLabelMatch,
} from '../../../../shared/special_labels';
export {
  hasDiscIndicator,
  stripDiscIndicator,
  getRomGroupingKey,
} from '../../../../shared/queries';

export interface CompanionDiscPair {
  platformId: number;
  supersetStableId?: number;
  originalStableId?: number;
  supersetNormalizedTitle: string;
  originalNormalizedTitle: string;
  supersetRomMarker?: string;
  originalExcludeMarker?: string;
  excludedRegions?: string[];
}

/**
 * Pairs where a 2-disc GOTY/expanded release reuses the original 1-disc release
 * verbatim as Disc 1. Used so the GOTY release card requires BOTH Disc 1 (base game)
 * and Disc 2 (add-on/DLC) to have verified media before reporting has_media = 1,
 * without altering ownership_status.
 */
export const COMPANION_DISC1_PAIRS: ReadonlyArray<CompanionDiscPair> = [
  {
    platformId: 48,
    supersetStableId: 3798,
    originalStableId: 3796,
    supersetNormalizedTitle: 'theelderscrollsivobliviongameoftheyearedition',
    originalNormalizedTitle: 'theelderscrollsivoblivion',
    originalExcludeMarker: 'collector',
    excludedRegions: ['japan', 'asia'],
  },
  {
    platformId: 48,
    supersetStableId: 3800,
    originalStableId: 3799,
    supersetNormalizedTitle: 'theelderscrollsvskyrimlegendaryedition',
    originalNormalizedTitle: 'theelderscrollsvskyrim',
    originalExcludeMarker: 'kinect sensor',
  },
  {
    platformId: 48,
    supersetStableId: 3808,
    originalStableId: 3808,
    supersetNormalizedTitle: 'fallout3gameoftheyearedition',
    originalNormalizedTitle: 'fallout3',
    supersetRomMarker: 'game of the year edition',
    originalExcludeMarker: 'add-on',
  },
  {
    platformId: 48,
    supersetStableId: 3785,
    originalStableId: 3784,
    supersetNormalizedTitle: 'dishonoredgameoftheyearedition',
    originalNormalizedTitle: 'dishonored',
  },
  {
    platformId: 48,
    supersetStableId: 3791,
    originalStableId: 3790,
    supersetNormalizedTitle: 'dragonageoriginsultimateedition',
    originalNormalizedTitle: 'dragonageorigins',
    originalExcludeMarker: 'tsuika contents',
    excludedRegions: ['japan'],
  },
  {
    platformId: 48,
    supersetStableId: 3732,
    originalStableId: 3731,
    supersetNormalizedTitle: 'borderlandsgameoftheyearedition',
    originalNormalizedTitle: 'borderlands',
    originalExcludeMarker: 'add-on',
    excludedRegions: ['japan'],
  },
  {
    platformId: 48,
    supersetStableId: 3734,
    originalStableId: 3733,
    supersetNormalizedTitle: 'borderlands2gameoftheyearedition',
    originalNormalizedTitle: 'borderlands2',
    originalExcludeMarker: 'add-on',
  },
  {
    platformId: 32,
    supersetStableId: 2373,
    originalStableId: 2372,
    supersetNormalizedTitle: 'borderlands2gameoftheyearedition',
    originalNormalizedTitle: 'borderlands2',
    originalExcludeMarker: 'add-on',
  },
  {
    platformId: 32,
    supersetStableId: 2463,
    originalStableId: 2462,
    supersetNormalizedTitle: 'killzonetrilogy',
    originalNormalizedTitle: 'killzone3',
  },
  {
    platformId: 48,
    originalStableId: 3809,
    supersetNormalizedTitle: 'falloutnewvegasultimateedition',
    originalNormalizedTitle: 'falloutnewvegas',
  },
  {
    platformId: 48,
    originalStableId: 3951,
    supersetNormalizedTitle: 'saintsrowthethirdthefullpackage',
    originalNormalizedTitle: 'saintsrowthethird',
  },
  {
    platformId: 48,
    originalStableId: 3866,
    supersetNormalizedTitle: 'mafiaii',
    originalNormalizedTitle: 'mafiaii',
    supersetRomMarker: 'add-on content disc',
    originalExcludeMarker: 'add-on content disc',
  },
  {
    platformId: 34,
    supersetNormalizedTitle: 'outlasttrinity',
    originalNormalizedTitle: 'outlastoutlastwhistleblower',
  },
  {
    platformId: 48,
    originalStableId: 3748,
    supersetNormalizedTitle: 'callofdutymodernwarfare2',
    originalNormalizedTitle: 'callofdutymodernwarfare2',
    supersetRomMarker: 'stimulus package',
    originalExcludeMarker: 'stimulus package',
  },
  {
    platformId: 20,
    supersetStableId: 692,
    originalStableId: 692,
    supersetNormalizedTitle: 'mariokartdoubledash',
    originalNormalizedTitle: 'mariokartdoubledash',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 20,
    supersetStableId: 718,
    originalStableId: 718,
    supersetNormalizedTitle: 'metroidprime2echoes',
    originalNormalizedTitle: 'metroidprime2echoes',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 20,
    supersetStableId: 748,
    originalStableId: 748,
    supersetNormalizedTitle: 'residentevil4',
    originalNormalizedTitle: 'residentevil4',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 29,
    supersetStableId: 1983,
    originalStableId: 1983,
    supersetNormalizedTitle: 'persona2eternalpunishment',
    originalNormalizedTitle: 'persona2eternalpunishment',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 29,
    supersetStableId: 1938,
    originalStableId: 1938,
    supersetNormalizedTitle: 'granturismo2',
    originalNormalizedTitle: 'granturismo2',
    supersetRomMarker: 'un cd bonus',
    originalExcludeMarker: 'un cd bonus',
  },
  {
    platformId: 30,
    supersetStableId: 2088,
    originalStableId: 2088,
    supersetNormalizedTitle: 'killzone',
    originalNormalizedTitle: 'killzone',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 47,
    supersetStableId: 3622,
    originalStableId: 3622,
    supersetNormalizedTitle: 'fable',
    originalNormalizedTitle: 'fable',
    supersetRomMarker: 'limited edition bonus dvd',
    originalExcludeMarker: 'bonus dvd',
  },
  {
    platformId: 47,
    supersetStableId: 3705,
    originalStableId: 3705,
    supersetNormalizedTitle: 'tomclancyssplintercell',
    originalNormalizedTitle: 'tomclancyssplintercell',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 48,
    supersetStableId: 3712,
    originalStableId: 3712,
    supersetNormalizedTitle: 'alanwake',
    originalNormalizedTitle: 'alanwake',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 48,
    supersetStableId: 3728,
    originalStableId: 3728,
    supersetNormalizedTitle:
      'bioshockinfinitethecompleteeditionbonuscontentdisc',
    originalNormalizedTitle: 'bioshockinfinite',
    supersetRomMarker: 'bonus content disc',
    originalExcludeMarker: 'bonus content disc',
  },
  {
    platformId: 48,
    supersetStableId: 3772,
    originalStableId: 3772,
    supersetNormalizedTitle: 'deadrising2',
    originalNormalizedTitle: 'deadrising2',
    supersetRomMarker: 'zombrex edition bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 48,
    supersetStableId: 3804,
    originalStableId: 3804,
    supersetNormalizedTitle: 'fableii',
    originalNormalizedTitle: 'fableii',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 48,
    supersetStableId: 3819,
    originalStableId: 3819,
    supersetNormalizedTitle: 'gearsofwar',
    originalNormalizedTitle: 'gearsofwar',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 48,
    supersetStableId: 3820,
    originalStableId: 3820,
    supersetNormalizedTitle: 'gearsofwar2',
    originalNormalizedTitle: 'gearsofwar2',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 48,
    supersetStableId: 3888,
    originalStableId: 3888,
    supersetNormalizedTitle: 'masseffect',
    originalNormalizedTitle: 'masseffect',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 48,
    supersetStableId: 3913,
    originalStableId: 3913,
    supersetNormalizedTitle: 'perfectdarkzero',
    originalNormalizedTitle: 'perfectdarkzero',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 48,
    supersetStableId: 3925,
    originalStableId: 3925,
    supersetNormalizedTitle: 'quake4',
    originalNormalizedTitle: 'quake4',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
  {
    platformId: 48,
    supersetStableId: 3981,
    originalStableId: 3981,
    supersetNormalizedTitle: 'vivapinata',
    originalNormalizedTitle: 'vivapinata',
    supersetRomMarker: 'bonus disc',
    originalExcludeMarker: 'bonus disc',
  },
];
