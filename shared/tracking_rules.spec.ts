import { describe, expect, it } from 'vitest';
import {
  isTrackingReleaseSourceVerified,
  selectTrackingRuleTargetsForGame,
} from './tracking_rules.js';

describe('shared/tracking_rules (D3 source verification gate)', () => {
  const seriesRule = [
    {
      user_id: 1,
      rule_type: 'series' as const,
      match_value: 'SaGa',
      target_status: 2,
      region_scope: 'home',
      home_region: 'USA',
      auto_seek_release_scope: 'one_per_game',
    },
  ];

  it('blocks auto-wishlisting unverified releases without canonical_release_id or romName', () => {
    expect(
      isTrackingReleaseSourceVerified({
        id: '38-2',
        region: 'USA',
        canonicalReleaseId: null,
        romName: null,
      }),
    ).toBe(false);

    const targets = selectTrackingRuleTargetsForGame(
      {
        stableId: 38,
        platformId: 26,
        canonicalSeries: 'SaGa',
        seriesTrackable: true,
        title: 'Romancing SaGa 3',
        releases: [
          {
            id: '38-2',
            region: 'USA',
            canonicalReleaseId: null,
            romName: null,
          },
        ],
      },
      seriesRule,
      'Nintendo Switch',
    );
    expect(targets).toEqual([]);
  });

  it('auto-wishlists matching home-region releases verified by canonical_release_id or romName', () => {
    const targets = selectTrackingRuleTargetsForGame(
      {
        stableId: 62096,
        platformId: 26,
        canonicalSeries: 'SaGa',
        seriesTrackable: true,
        title: 'Romancing SaGa 3: Destinies United',
        releases: [
          {
            id: '62096-1',
            region: 'USA',
            canonicalReleaseId: 1208102,
            verifiedSource: 'retail_catalog',
          },
          {
            id: '62096-2',
            region: 'Japan',
            canonicalReleaseId: null,
          },
        ],
      },
      seriesRule,
      'Nintendo Switch',
    );
    expect(targets).toHaveLength(1);
    expect(targets[0].releaseId).toBe('62096-1');
    expect(targets[0].targetStatus).toBe(2);
  });
});
