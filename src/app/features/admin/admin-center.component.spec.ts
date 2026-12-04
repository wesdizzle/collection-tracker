import '../../../test-setup';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AdminCenterComponent } from './admin-center.component';
import { CollectionService } from '../../core/services/collection.service';
import { CatalogSeedStatus } from '../../core/models/collection.models';

describe('AdminCenterComponent', () => {
  let component: AdminCenterComponent;
  let fixture: ComponentFixture<AdminCenterComponent>;

  const baseStatus: CatalogSeedStatus = {
    canonicalTailer: {
      cursor: 500,
      canonicalMinId: 100,
      canonicalMaxId: 900,
      pendingCanonicalRows: 400,
      dailyWriteBudget: 60000,
      writesUsedToday: 12000,
      gamesIngestedToday: 42,
      releasesIngestedToday: 84,
      lastUpdatedAt: '2026-11-18T11:30:00Z',
      maxGameStableId: 1000,
    },
    igdbRolling: {
      cursorOffset: 400,
      refreshedTotal: 300,
      updatedTotal: 45,
      selfHealedRulesTotal: 9,
      lastRunAt: '2026-11-18T10:30:00Z',
    },
    seriesDiscovery: {
      cursor: 2,
      totalSeriesRules: 12,
      seriesScannedTotal: 20,
      discoveredGamesTotal: 6,
      lastRunAt: '2026-11-18T11:00:00Z',
    },
    upstreamSources: {
      boutiquePreOrdersUpdatedAt: '2026-11-18T01:00:00Z',
      retailPreOrdersUpdatedAt: '2026-11-18T02:00:00Z',
      retailDealsUpdatedAt: '2026-11-18T03:00:00Z',
      switchRevisionsUpdatedAt: '2026-11-18T04:00:00Z',
      nsCollectorsUpdatedAt: '2026-11-18T05:00:00Z',
      amiiboCatalogUpdatedAt: '2026-11-18T06:00:00Z',
      catalogChunksUpdatedAt: '2026-11-18T00:05:00Z',
    },
    workerPlanTier: 'paid',
    catalogDelivery: {
      mode: 'd1-edge-cache',
      version: '2026-11-18:1000:1:v2',
      totalRows: 1000,
      chunkCount: 1,
      maxStableId: 1000,
      updatedAt: '2026-11-18T00:05:00Z',
    },
    workerDatSync: {
      lastRunAt: '2026-11-18T01:00:00Z',
      lastTargetsChecked: 5,
      lastChangedCount: 1,
      retroCursor: 2,
    },
    catalogCoverage: {
      computedAt: '2026-11-26T10:00:00Z',
      totalGames: 51790,
      totalReleases: 74000,
      verifiedReleases: 68000,
      verifiedPct: 91.9,
      trackedTotalReleases: 5330,
      trackedVerifiedReleases: 5300,
      trackedVerifiedPct: 99.4,
      igdb: {
        tracked: {
          totalGames: 5330,
          exemptCuratedCount: 0,
          eligibleGames: 5330,
          igdbLinkedCount: 5320,
          comboLinkedCount: 12,
          igdbLinkedPct: 99.8,
          missingIgdbCount: 10,
          missingArtCount: 10,
          missingDateCount: 12,
        },
        modernWestern: {
          totalGames: 10000,
          exemptCuratedCount: 3,
          eligibleGames: 9997,
          igdbLinkedCount: 9850,
          comboLinkedCount: 120,
          igdbLinkedPct: 98.5,
          missingIgdbCount: 147,
          missingArtCount: 147,
          missingDateCount: 200,
        },
        modern: {
          totalGames: 11800,
          exemptCuratedCount: 3,
          eligibleGames: 11797,
          igdbLinkedCount: 10900,
          comboLinkedCount: 125,
          igdbLinkedPct: 92.4,
          missingIgdbCount: 897,
          missingArtCount: 897,
          missingDateCount: 950,
        },
        usaEnglishWestern: {
          totalGames: 27000,
          exemptCuratedCount: 3,
          eligibleGames: 26997,
          igdbLinkedCount: 26200,
          comboLinkedCount: 200,
          igdbLinkedPct: 97.0,
          missingIgdbCount: 797,
          missingArtCount: 797,
          missingDateCount: 900,
        },
        western: {
          totalGames: 33700,
          exemptCuratedCount: 3,
          eligibleGames: 33697,
          igdbLinkedCount: 31000,
          comboLinkedCount: 210,
          igdbLinkedPct: 92.0,
          missingIgdbCount: 2697,
          missingArtCount: 2697,
          missingDateCount: 3000,
        },
        overall: {
          totalGames: 51790,
          exemptCuratedCount: 3,
          eligibleGames: 51787,
          igdbLinkedCount: 42000,
          comboLinkedCount: 250,
          igdbLinkedPct: 81.1,
          missingIgdbCount: 9787,
          missingArtCount: 9787,
          missingDateCount: 11000,
        },
      },
    },
  };

  let mockCollectionService: {
    isAdmin: ReturnType<typeof vi.fn>;
    promptAdminLogin: ReturnType<typeof vi.fn>;
    getCatalogSeedStatus: ReturnType<typeof vi.fn>;
    updateCatalogSeedControl: ReturnType<typeof vi.fn>;
    setWorkerPlanTier: ReturnType<typeof vi.fn>;
    getMarketPricingRateLimits: ReturnType<typeof vi.fn>;
    clearMarketPriceCache: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    mockCollectionService = {
      isAdmin: vi.fn(() => true),
      promptAdminLogin: vi.fn(),
      getCatalogSeedStatus: vi.fn(() => of(baseStatus)),
      updateCatalogSeedControl: vi.fn(() => of(baseStatus)),
      setWorkerPlanTier: vi.fn((tier: 'paid' | 'free') =>
        of({
          success: true,
          tier,
          updatedAt: '2026-11-18T12:00:00Z',
        }),
      ),
      getMarketPricingRateLimits: vi.fn(() =>
        of({
          configured: true,
          ebayRateLimit: {
            limit: 5000,
            remaining: 4820,
            count: 180,
            reset: '2026-11-19T00:00:00Z',
            timeWindowSeconds: 86400,
          },
          cachedCount: 12,
          shardCount: 8,
          ttlHours: 6,
        }),
      ),
      clearMarketPriceCache: vi.fn().mockResolvedValue(true),
    };

    await TestBed.configureTestingModule({
      imports: [AdminCenterComponent],
      providers: [
        provideRouter([]),
        { provide: CollectionService, useValue: mockCollectionService },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(AdminCenterComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await component.loadPipelineDiagnostics();
    fixture.detectChanges();
  });

  it('loads 4 always-living maintenance cards, budget, rolling progress, and 7 upstream source timestamps on init', () => {
    expect(mockCollectionService.getCatalogSeedStatus).toHaveBeenCalled();
    expect(component.dailyBudgetPct()).toBe(20);
    expect(component.rollingProgressPct()).toBe(40);

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Admin Center');
    expect(el.textContent).toContain('Rolling IGDB Refresh');
    expect(el.textContent).toContain('Watched-Series Discovery');
    expect(el.textContent).toContain('Live Upstream Sources & Pre-Orders');
    expect(el.textContent).toContain('Catalog Ingestion Queue & Edge Cache');
    expect(el.textContent).toContain('Worker Plan Tier & Quota Guard');
    expect(el.textContent).toContain('Paid Tier ($5/mo)');
    expect(el.textContent).toContain('SKIPPED (free_tier_mode)');
    expect(el.textContent).toContain('400 Queued');
    expect(el.textContent).toContain('Staging Queue Remaining');
    expect(el.textContent).toContain('2026-11-18T05:00:00Z');
    expect(el.textContent).not.toContain('Pause Seeding');
    expect(el.textContent).not.toContain('IGDB Backfill');
    const verifyLink = el.querySelector(
      '[data-testid="admin-verify-ownership-link"]',
    ) as HTMLAnchorElement | null;
    expect(verifyLink).toBeTruthy();
    expect(verifyLink?.getAttribute('href')).toBe('/admin/verify-ownership');
  });

  it('triggers tailer batch, rolling refresh, watched series discovery, r/NSCollectors, and retail pre-orders actions', async () => {
    await component.triggerSeedBatchNow();
    expect(mockCollectionService.updateCatalogSeedControl).toHaveBeenCalledWith(
      {
        runBatchNow: true,
      },
    );

    await component.triggerRollingRefreshNow();
    expect(mockCollectionService.updateCatalogSeedControl).toHaveBeenCalledWith(
      {
        runRollingRefreshNow: true,
      },
    );

    await component.triggerSeriesDiscoveryNow();
    expect(mockCollectionService.updateCatalogSeedControl).toHaveBeenCalledWith(
      {
        runSeriesDiscoveryNow: true,
      },
    );

    await component.triggerNsCollectorsNow();
    expect(mockCollectionService.updateCatalogSeedControl).toHaveBeenCalledWith(
      {
        runNsCollectorsNow: true,
      },
    );

    await component.triggerRetailPreOrdersNow();
    expect(mockCollectionService.updateCatalogSeedControl).toHaveBeenCalledWith(
      {
        runRetailPreOrdersNow: true,
      },
    );

    await component.triggerWorkerDatsNow();
    expect(mockCollectionService.updateCatalogSeedControl).toHaveBeenCalledWith(
      {
        runWorkerDatsNow: true,
      },
    );

    const toggleBtn = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="plan-tier-toggle-btn"]',
    ) as HTMLButtonElement;
    expect(toggleBtn.textContent).toContain('Switch to Free Tier');
    toggleBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(mockCollectionService.setWorkerPlanTier).toHaveBeenCalledWith(
      'free',
    );
    expect(component.pipelineStatus()?.workerPlanTier).toBe('free');
    expect(toggleBtn.textContent).toContain('Switch to Paid Tier');
  });

  it('surfaces error banner when diagnostics request fails', async () => {
    mockCollectionService.getCatalogSeedStatus.mockReturnValueOnce(
      throwError(() => ({ error: { error: 'Forbidden' } })),
    );
    await component.loadPipelineDiagnostics();
    fixture.detectChanges();

    expect(component.pipelineError()).toBe('Forbidden');
  });

  it('renders Live eBay Valuation Cache & Quota card and wires Purge 6h Cache Now', async () => {
    const el = fixture.nativeElement as HTMLElement;
    const card = el.querySelector(
      '[data-testid="market-pricing-admin-card"]',
    ) as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('Configured');
    expect(card.textContent).toContain('4820 / 5000 remaining');
    expect(card.textContent).toContain('12 items across 8 R2 shards');

    const purgeBtn = card.querySelector(
      '[data-testid="purge-market-cache-btn"]',
    ) as HTMLButtonElement;
    purgeBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(mockCollectionService.clearMarketPriceCache).toHaveBeenCalled();
    expect(component.toastMessage()).toContain('Purged all 6-hour eBay');

    mockCollectionService.getMarketPricingRateLimits.mockReturnValueOnce(
      of({
        configured: false,
        ebayRateLimit: null,
        cachedCount: 0,
        shardCount: 8,
        ttlHours: 6,
      }),
    );
    await component.loadPipelineDiagnostics();
    fixture.detectChanges();

    expect(card.textContent).toContain('Awaiting eBay API Keys');
  });

  it('renders Catalog Coverage & IGDB Completeness card with 6 IGDB buckets and wires Recompute Coverage', async () => {
    const el = fixture.nativeElement as HTMLElement;
    const covCard = el.querySelector(
      '[data-testid="catalog-coverage-card"]',
    ) as HTMLElement;
    expect(covCard).toBeTruthy();
    expect(covCard.textContent).toContain('Physical Verification (Tracked)');
    expect(covCard.textContent).toContain('99.4%');
    expect(covCard.textContent).toContain('Physical Verification (Overall)');
    expect(covCard.textContent).toContain('91.9%');
    expect(covCard.textContent).toContain('IGDB — Tracked');
    expect(covCard.textContent).toContain('IGDB — Modern (Western)');
    expect(covCard.textContent).toContain('IGDB — USA / English-Western');
    expect(covCard.textContent).toContain('IGDB — Modern (All)');
    expect(covCard.textContent).toContain('IGDB — Western (All)');
    expect(covCard.textContent).toContain('IGDB — Overall Catalog');
    expect(covCard.textContent).toContain('120 combo');

    const recomputeBtn = covCard.querySelector(
      '[data-testid="pipeline-recompute-coverage-btn"]',
    ) as HTMLButtonElement;
    recomputeBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(mockCollectionService.updateCatalogSeedControl).toHaveBeenCalledWith(
      {
        recomputeCoverageNow: true,
      },
    );
  });

  it('renders indented bulleted lists inside pipeline tier subpanels', () => {
    const el = fixture.nativeElement as HTMLElement;
    const subpanelLists = Array.from(
      el.querySelectorAll('.pipeline-subpanel ul'),
    ) as HTMLUListElement[];
    expect(subpanelLists.length).toBe(2);
    for (const ul of subpanelLists) {
      expect(ul.classList.contains('pl-md')).toBe(true);
      expect(ul.querySelectorAll('li').length).toBeGreaterThanOrEqual(4);
    }
  });
});
