import '../../../../../test-setup';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import {
  ActivatedRoute,
  convertToParamMap,
  provideRouter,
  Router,
  ParamMap,
} from '@angular/router';
import { of, BehaviorSubject, NEVER, throwError } from 'rxjs';
import { CollectionRouteReuseStrategy } from '../../../../core/routing/collection-route-reuse-strategy';
import { ItemDetailComponent } from './item-detail.component';
import { CollectionService } from '../../../../core/services/collection.service';
import {
  Game,
  GameRelease,
  Toy,
  PlayStatus,
} from '../../../../core/models/collection.models';

/**
 * UNIT TEST: ItemDetailComponent
 *
 * Verifies that the detail view correctly loads and displays item information.
 * Uses modern Angular 21+ provider-based mocking for HTTP and Routing.
 */
describe('ItemDetailComponent', () => {
  let component: ItemDetailComponent;
  let fixture: ComponentFixture<ItemDetailComponent>;
  let collectionService: CollectionService;
  let router: Router;
  let paramMapSubject: BehaviorSubject<ParamMap>;
  let queryParamMapSubject: BehaviorSubject<ParamMap>;

  const mockGame: Game = {
    stable_id: 1,
    id: 'super-mario-world-snes',
    title: 'Super Mario World',
    series: 'Mario',
    canonical_series: 'Mario',
    platform: 'SNES',
    platform_id: 19,
    release_date: '1990-11-21',
    image_url: 'mario.jpg',
    genres: 'Platformer',
    summary: 'A classic game.',
    ownership_status: 1,
    play_status: PlayStatus.Played,
    has_media: 1,
  };

  const mockToy: Toy = {
    stable_id: 1,
    id: 'amiibo-1',
    name: 'Mario',
    line: 'amiibo',
    type: 'Figure',
    series_name: 'Super Mario',
    series_line: 'Super Mario',
    release_date: '2014-11-21',
    image_url: 'mario-amiibo.jpg',
    ownership_status: 1,
    verified: 1,
  };

  beforeEach(async () => {
    paramMapSubject = new BehaviorSubject(
      convertToParamMap({ id: '1', type: 'game' }),
    );
    queryParamMapSubject = new BehaviorSubject(convertToParamMap({}));

    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    await TestBed.configureTestingModule({
      imports: [ItemDetailComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([{ path: '**', component: class {} }]),
        {
          provide: ActivatedRoute,
          useValue: {
            paramMap: paramMapSubject.asObservable(),
            queryParamMap: queryParamMapSubject.asObservable(),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ItemDetailComponent);
    component = fixture.componentInstance;
    collectionService = TestBed.inject(CollectionService);
    collectionService.setAdminForTesting(true);
    collectionService.setPublicView(false, null);
    router = TestBed.inject(Router);

    vi.spyOn(collectionService, 'getGameById').mockReturnValue(of(mockGame));
    vi.spyOn(collectionService, 'getToyById').mockReturnValue(of(mockToy));

    fixture.detectChanges();
  });

  it('should load and display game details', async () => {
    paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.game()).toEqual(mockGame);
    expect(component.formattedDate()).toContain('Wednesday, November 21, 1990');

    const compiled = fixture.nativeElement;
    expect(compiled.querySelector('.item-title').textContent).toContain(
      'Super Mario World',
    );
  });

  it('should load and display toy details', async () => {
    paramMapSubject.next(convertToParamMap({ id: 'amiibo-1', type: 'toy' }));
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.toy()).toEqual(mockToy);
    expect(component.type()).toBe('toy');

    const compiled = fixture.nativeElement;
    expect(compiled.querySelector('.item-title').textContent).toContain(
      'Mario',
    );
    expect(compiled.querySelector('.item-series').textContent).toContain(
      'Super Mario',
    );
  });

  it('should navigate to collection with exact series filter and reset scroll', () => {
    const reuseStrategy = new CollectionRouteReuseStrategy();
    const clearRouteSpy = vi.spyOn(reuseStrategy, 'clearRoute');
    (
      component as unknown as {
        routeReuseStrategy: CollectionRouteReuseStrategy;
      }
    ).routeReuseStrategy = reuseStrategy;

    const navigateSpy = vi.spyOn(router, 'navigate');
    const updateStateSpy = vi.spyOn(collectionService, 'updateListState');

    component.filterBySeries('Mario');

    expect(clearRouteSpy).toHaveBeenCalledWith('games');
    expect(updateStateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: expect.objectContaining({
          seriesOrName: 'Mario',
          seriesExact: true,
        }),
        scrollX: 0,
        scrollY: 0,
      }),
    );
    expect(navigateSpy).toHaveBeenCalledWith(['/collection', 'games']);
  });

  it('should reset window scroll to (0, 0) on initialization and param change', () => {
    const scrollToSpy = vi
      .spyOn(window, 'scrollTo')
      .mockImplementation(() => {});

    paramMapSubject.next(convertToParamMap({ id: '2', type: 'game' }));
    fixture.detectChanges();

    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 0,
      left: 0,
      behavior: 'instant',
    });
  });

  it('should delegate to navigationHistory.back on onBack', () => {
    const backSpy = vi
      .spyOn(component.navigationHistory, 'back')
      .mockImplementation(() => {});
    const preventDefault = vi.fn();
    const mockEvent = { preventDefault } as unknown as Event;

    component.onBack(mockEvent);

    expect(preventDefault).toHaveBeenCalled();
    expect(backSpy).toHaveBeenCalledWith(['/collection', 'games']);
  });

  it('should handle missing release dates gracefully', async () => {
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({ ...mockGame, release_date: '' }),
    );

    // Force reload
    paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.formattedDate()).toBeNull();
  });

  it('should display physical release verified badge and metadata when releases are present', async () => {
    collectionService.setCurrentUserForTesting({
      id: 1,
      username: 'alice',
      role: 'admin',
      isPublic: true,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      trackIndividualMedia: true,
    });
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        region: 'USA',
        rom_name: 'Super Mario World (USA).sfc',
        rom_crc: 'B19DF4F3',
        is_source_verified: 1,
        releases: [
          {
            id: 'super-mario-world-snes-usa',
            game_id: 1,
            region: 'USA',
            rom_name: 'Super Mario World (USA).sfc',
            rom_crc: 'B19DF4F3',
            has_media: 1,
            ownership_status: 1,
            is_source_verified: 1,
          },
        ],
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement;
    // Check for Physical Release Verified pill
    const romPill = compiled.querySelector('.stat-pill.physical-release');
    expect(romPill).toBeTruthy();
    expect(romPill.textContent).toContain('Verified Source Match');

    // Check for physical discs / releases section and Single Cartridge fallback label
    const discsSection = compiled.querySelector('.discs-section');
    expect(discsSection).toBeTruthy();
    expect(discsSection.textContent).toContain('Physical Cartridge Release');
    expect(discsSection.textContent).toContain('Single Cartridge');

    // Filenames and raw CRC32 must NOT be rendered in the UI
    expect(discsSection.textContent).not.toContain(
      'Super Mario World (USA).sfc',
    );
    expect(discsSection.textContent).not.toContain('B19DF4F3');
  });

  it('does not render game or release deletion buttons even for admins', async () => {
    collectionService.setCurrentUserForTesting({
      id: 1,
      username: 'alice',
      role: 'admin',
      isPublic: true,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      trackIndividualMedia: true,
    });
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        region: 'USA',
        releases: [
          {
            id: 'super-mario-world-snes-usa',
            game_id: 1,
            region: 'USA',
            rom_name: 'Super Mario World (USA).sfc',
            has_media: 1,
            ownership_status: 1,
            is_source_verified: 1,
          },
        ],
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.disc-actions')).toBeTruthy();
    expect(
      compiled.querySelector('[data-testid="delete-game-btn"]'),
    ).toBeNull();
    expect(
      compiled.querySelector('button[title="Remove this release"]'),
    ).toBeNull();
    expect(compiled.querySelector('[data-testid="delete-modal"]')).toBeNull();
  });

  it('hides physical media section for a single unlabeled release when trackIndividualMedia is false even for admins, while preserving shared banners', async () => {
    collectionService.setCurrentUserForTesting({
      id: 1,
      username: 'alice',
      role: 'admin',
      isPublic: true,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      trackIndividualMedia: false,
    });
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        region: 'USA',
        platform: 'Atari 2600',
        platform_id: 2,
        rom_name: 'Asteroids (USA).a26',
        releases: [
          {
            id: 'asteroids-atari-2600-70a59647',
            game_id: 4,
            region: 'USA',
            rom_name: 'Asteroids (USA).a26',
            has_media: 1,
            ownership_status: 1,
            is_source_verified: 1,
          },
        ],
        shared_media_releases: [
          {
            id: 'atari-anthology-ps2',
            game_id: 99,
            title: 'Atari Anthology',
            region: 'USA',
            has_media: 0,
            ownership_status: 0,
          },
        ],
        voucher_notes: ['Includes digital manual voucher'],
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '4', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.discs-section')).toBeNull();
    expect(
      compiled.querySelector('.shared-backup-banner')?.textContent,
    ).toContain('Atari Anthology');
    expect(
      compiled.querySelector('.voucher-notice-banner')?.textContent,
    ).toContain('Includes digital manual voucher');
  });

  it('shows Single Disc fallback label for an unlabeled single optical release when trackIndividualMedia is true', async () => {
    collectionService.setCurrentUserForTesting({
      id: 1,
      username: 'alice',
      role: 'admin',
      isPublic: true,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      trackIndividualMedia: true,
    });
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        title: 'Metal Gear Solid',
        platform: 'PlayStation',
        platform_id: 29,
        region: 'USA',
        releases: [
          {
            id: 'mgs-ps1-usa',
            game_id: 10,
            region: 'USA',
            rom_name: 'Metal Gear Solid (USA).bin',
            has_media: 1,
            ownership_status: 1,
            is_source_verified: 1,
          },
        ],
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '10', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    const discsSection = compiled.querySelector('.discs-section');
    expect(discsSection).toBeTruthy();
    expect(discsSection?.textContent).toContain('Physical Disc Release');
    expect(discsSection?.textContent).toContain('Single Disc');
    expect(discsSection?.textContent).not.toContain('Single Cartridge');
  });

  it('omits Single Cartridge fallback when explicit release metadata is present and uses numbered labels for unlabeled multi-item sets', async () => {
    collectionService.setCurrentUserForTesting({
      id: 1,
      username: 'alice',
      role: 'admin',
      isPublic: true,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      trackIndividualMedia: false,
    });
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        title: 'Final Fantasy VII',
        platform: 'PlayStation',
        platform_id: 29,
        region: 'USA',
        releases: [
          {
            id: 'ff7-usa-1',
            game_id: 20,
            region: 'USA',
            rom_name: 'FF7-1.bin',
            has_media: 1,
            ownership_status: 1,
            is_source_verified: 1,
          },
          {
            id: 'ff7-usa-2',
            game_id: 20,
            region: 'USA',
            rom_name: 'FF7-2.bin',
            has_media: 0,
            ownership_status: 1,
            is_source_verified: 1,
          },
        ],
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '20', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    const discsSection = compiled.querySelector('.discs-section');
    expect(discsSection).toBeTruthy();
    expect(discsSection?.textContent).toContain('Disc 1');
    expect(discsSection?.textContent).toContain('Disc 2');
    expect(discsSection?.textContent).not.toContain('Single Disc');
  });

  it('should render the IGDB verified pill as an anchor tag with correct URL', async () => {
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        igdb_id: 12345,
        igdb_url:
          'https://www.igdb.com/games/the-legend-of-zelda-ocarina-of-time',
        title: 'The Legend of Zelda: Ocarina of Time',
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement;
    const igdbLink = compiled.querySelector('a.stat-pill.igdb');
    expect(igdbLink).toBeTruthy();
    expect(igdbLink.getAttribute('href')).toBe(
      'https://www.igdb.com/games/the-legend-of-zelda-ocarina-of-time',
    );
    expect(igdbLink.getAttribute('target')).toBe('_blank');
  });

  it('should display Nintendo Revised attribution pill only when verified by nintendo_revised', async () => {
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        platform_id: 26,
        platform: 'Nintendo Switch',
        title: 'Super Mario Odyssey',
        source: 'nintendo_revised',
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement;
    const sheetLink = compiled.querySelector('a.stat-pill.physical');
    expect(sheetLink).toBeTruthy();
    expect(sheetLink.getAttribute('href')).toContain(
      'docs.google.com/spreadsheets/d/1CEABCBrPv1tWf89hSZqUunK0JW-sQo8XpxuvZhdtHQs',
    );
    expect(sheetLink.textContent).toContain('Nintendo Revised Sheet');

    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        platform_id: 26,
        platform: 'Nintendo Switch',
        title: 'Unrevised Switch Release',
        source: 'nscollectors',
        releases: [
          {
            id: 'rel-unrevised',
            game_id: 1,
            region: 'USA',
            source: 'nscollectors',
            has_media: 0,
            ownership_status: 2,
          },
        ],
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '2', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).not.toContain(
      'Nintendo Revised Sheet',
    );
  });

  it('should display Switch revision variant, serial code, and sheet comments without raw filename or CRC32', async () => {
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        platform_id: 26,
        platform: 'Nintendo Switch',
        title: '1-2-Switch',
        releases: [
          {
            id: 'rel-switch-1',
            game_id: 1,
            region: 'USA',
            variants: 'Rev 001 (v1.1.0)',
            serial_code: 'LA-H-AACCA-USA',
            comments: 'Complete on cart',
            rom_name: '1-2-Switch [0100000000010000][v65536].xci',
            rom_crc: null,
            has_media: 1,
            ownership_status: 1,
          },
        ],
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement;
    const discsSection = compiled.querySelector('.discs-section');
    expect(discsSection).toBeTruthy();
    expect(discsSection.textContent).toContain('Rev 001 (v1.1.0)');
    expect(discsSection.textContent).toContain('LA-H-AACCA-USA');
    expect(discsSection.textContent).toContain('Complete on cart');
    expect(discsSection.textContent).not.toContain(
      '1-2-Switch [0100000000010000][v65536].xci',
    );
    expect(discsSection.textContent).not.toContain('CRC32');
    expect(discsSection.textContent).not.toContain('Single Cartridge');
  });

  it('should display included bundled games and bonus discs', async () => {
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        title: 'Bayonetta 2',
        platform: 'Wii U',
        bundled_games: [
          {
            stable_id: 201,
            id: 'bayonetta-wiiu-disc2',
            title: 'Bayonetta',
            platform_id: 24,
            platform_name: 'Wii U',
            bundle_disc_number: 2,
            rom_name: 'Bayonetta (USA) (Disc 2).wux',
            has_media: 1,
          },
        ],
      }),
    );
    paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement;
    const bundlesSection = compiled.querySelector('.bundles-section');
    expect(bundlesSection).toBeTruthy();
    expect(bundlesSection.textContent).toContain(
      'Included Games & Bonus Discs (In-Box)',
    );
    expect(bundlesSection.textContent).toContain('Bayonetta');
    expect(bundlesSection.textContent).toContain('Disc 2');
    expect(bundlesSection.textContent).not.toContain('Disc Owned');

    collectionService.setCurrentUserForTesting({
      id: 2,
      email: 'user@example.com',
      username: 'user',
      role: 'user',
      isPublic: false,
      homeRegion: 'USA',
      displayName: null,
      bio: null,
      trackIndividualMedia: true,
    });
    fixture.detectChanges();
    expect(bundlesSection.textContent).toContain('Disc Owned');
  });

  it('should render external source link for Amiibo, Skylanders, and Starlink toys', async () => {
    // 1. Amiibo with amiibo_id
    const amiiboToy: Toy = {
      ...mockToy,
      amiibo_id: '00030000000c0002',
    };
    vi.spyOn(collectionService, 'getToyById').mockReturnValue(of(amiiboToy));
    paramMapSubject.next(convertToParamMap({ id: 'amiibo-1', type: 'toy' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement;
    const amiiboLink = compiled.querySelector('.stat-pill.physical');
    expect(amiiboLink).toBeTruthy();
    expect(amiiboLink.textContent).toContain('AmiiboAPI');
    expect(amiiboLink.getAttribute('href')).toContain('00030000000c0002');

    // 2. Skylanders with scl_url
    const skylandersToy: Toy = {
      ...mockToy,
      line: 'Skylanders',
      scl_url: 'https://skylanderscharacterlist.com/spyro/',
    };
    vi.spyOn(collectionService, 'getToyById').mockReturnValue(
      of(skylandersToy),
    );
    paramMapSubject.next(convertToParamMap({ id: 'spyro', type: 'toy' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const sclLink = compiled.querySelector('.stat-pill.physical');
    expect(sclLink).toBeTruthy();
    expect(sclLink.textContent).toContain('SCL Character Page');
    expect(sclLink.getAttribute('href')).toBe(
      'https://skylanderscharacterlist.com/spyro/',
    );

    // 3. Starlink toy
    const starlinkToy: Toy = {
      ...mockToy,
      name: 'Fox McCloud',
      line: 'Starlink',
    };
    vi.spyOn(collectionService, 'getToyById').mockReturnValue(of(starlinkToy));
    paramMapSubject.next(convertToParamMap({ id: 'fox', type: 'toy' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const starlinkLink = compiled.querySelector('.stat-pill.physical');
    expect(starlinkLink).toBeTruthy();
    expect(starlinkLink.textContent).toContain('Starlink Wiki');
    expect(starlinkLink.getAttribute('href')).toContain('Fox_McCloud');
  });

  it('should display error state when item fails to load', async () => {
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      throwError(() => new Error('Failed to fetch metadata')),
    );
    paramMapSubject.next(convertToParamMap({ id: '999', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    const errorState = compiled.querySelector('.error-state');
    expect(errorState).toBeTruthy();
    expect(compiled.querySelector('.error-message')?.textContent).toContain(
      'Unable to retrieve item metadata. Please try again later.',
    );
    expect(compiled.querySelector('.retry-btn')).toBeTruthy();
  });

  it('should display retail pricing, deal banner, and outbound research links', async () => {
    const dealGame: Game = {
      ...mockGame,
      title: 'Hollow Knight',
      platform: 'Nintendo Switch',
      display_name: 'Nintendo Switch',
      retail_price: 1499,
      retail_regular_price: 3499,
      retail_discount_pct: 57,
      retail_on_sale: 1,
      retail_store: 'VGP',
      retail_url: 'https://videogamesplus.ca/products/hollow-knight-switch',
    };
    vi.spyOn(collectionService, 'getGameById').mockReturnValue(of(dealGame));
    paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    const marketSection = compiled.querySelector('.market-section');
    expect(marketSection).toBeTruthy();

    // Check deal banner
    const dealBanner = compiled.querySelector('.deal-banner');
    expect(dealBanner).toBeTruthy();
    expect(dealBanner?.textContent).toContain('57% OFF');
    expect(dealBanner?.textContent).toContain('$14.99');
    expect(dealBanner?.textContent).toContain('Reg: $34.99');

    // Check direct Best Buy buy button
    const buyBtn = compiled.querySelector('.btn-retail-buy');
    expect(buyBtn).toBeTruthy();
    expect(buyBtn?.getAttribute('href')).toBe(dealGame.retail_url);

    // Check outbound research links
    const ebayLink = compiled.querySelector('a.jump-link-pill.ebay');
    expect(ebayLink).toBeTruthy();
    expect(ebayLink?.getAttribute('href')).toContain('ebay.com');
    expect(ebayLink?.getAttribute('href')).toContain('_sacat=139973');

    const dekuLink = compiled.querySelector('a.jump-link-pill.deku');
    expect(dekuLink).toBeTruthy();
    expect(dekuLink?.getAttribute('href')).toBe(
      'https://www.dekudeals.com/search?q=Hollow%20Knight',
    );
  });

  it('renders Acquisition Journal directly when authenticated and omits it when unauthenticated', async () => {
    collectionService.setAdminForTesting(true);

    vi.spyOn(collectionService, 'getGameById').mockReturnValue(
      of({
        ...mockGame,
        id: 'wii-sports-nintendo-wii',
        title: 'Wii Sports',
      }),
    );

    const getJournalSpy = vi.spyOn(collectionService, 'getJournalEntry');
    const seededMap = new Map([
      [
        'release:wii-sports-nintendo-wii',
        [
          {
            id: 42,
            release_id: 'wii-sports-nintendo-wii',
            toy_id: null,
            purchase_date: '2009-06',
            is_approximate_date: 1,
            price_paid: 0,
            merchant: 'Best Buy',
            gifted_by: null,
            receipt_url:
              'https://mail.google.com/mail/u/0/#all/16867f8a6f04196d',
            notes:
              'Free pack-in with Nintendo Wii console, purchased around June 2009 as part of a Best Buy promotion bundling it with an HP Pavilion dv6-1245dx laptop',
          },
        ],
      ],
    ]);
    (
      collectionService as unknown as {
        _journalEntriesMap: { set: (val: typeof seededMap) => void };
      }
    )._journalEntriesMap.set(seededMap);

    paramMapSubject.next(
      convertToParamMap({ id: 'wii-sports-nintendo-wii', type: 'game' }),
    );
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(getJournalSpy).not.toHaveBeenCalled();

    const compiled = fixture.nativeElement as HTMLElement;

    // Authenticated: Journal rendered directly without masking or eye toggle
    const revealedGrid = compiled.querySelector(
      '[data-testid="journal-revealed-state"]',
    );
    expect(revealedGrid).toBeTruthy();
    expect(
      compiled.querySelector('[data-testid="journal-masked-state"]'),
    ).toBeNull();
    expect(
      compiled.querySelector('[data-testid="btn-toggle-journal-eye"]'),
    ).toBeNull();

    expect(
      compiled.querySelector('[data-testid="journal-date-display"]')
        ?.textContent,
    ).toContain('Around June 2009');
    expect(
      compiled.querySelector('[data-testid="journal-price-display"]')
        ?.textContent,
    ).toContain('$0.00');
    expect(
      compiled.querySelector('[data-testid="journal-merchant-display"]')
        ?.textContent,
    ).toContain('Best Buy');

    const receiptLink = compiled.querySelector(
      '[data-testid="journal-receipt-link"]',
    ) as HTMLAnchorElement;
    expect(receiptLink).toBeTruthy();
    expect(receiptLink.getAttribute('href')).toBe(
      'https://mail.google.com/mail/u/0/#all/16867f8a6f04196d',
    );

    const notesCallout = compiled.querySelector(
      '[data-testid="journal-notes-display"]',
    );
    expect(notesCallout?.textContent).toContain('HP Pavilion dv6-1245dx');

    // Multiple copies render stacked cards with Edit buttons
    const multiCopyMap = new Map([
      [
        'release:wii-sports-nintendo-wii',
        [
          seededMap.get('release:wii-sports-nintendo-wii')![0],
          {
            id: 43,
            release_id: 'wii-sports-nintendo-wii',
            toy_id: null,
            purchase_date: '2024-01-15',
            is_approximate_date: 0,
            price_paid: 25,
            merchant: 'Local Game Shop',
            gifted_by: null,
            receipt_url: null,
            notes: 'CIB spare copy',
          },
        ],
      ],
    ]);
    (
      collectionService as unknown as {
        _journalEntriesMap: { set: (val: typeof multiCopyMap) => void };
      }
    )._journalEntriesMap.set(multiCopyMap);
    fixture.detectChanges();
    expect(
      compiled.querySelectorAll('[data-testid="journal-revealed-state"]')
        .length,
    ).toBe(2);
    expect(compiled.textContent).toContain('Copy #1');
    expect(compiled.textContent).toContain('Copy #2');

    // Unauthenticated: Journal section is completely omitted
    collectionService.setAdminForTesting(false);
    fixture.detectChanges();
    expect(
      compiled.querySelector('[data-testid="journal-section"]'),
    ).toBeNull();
  });

  describe('Marketplace Links & Release Status Integration', () => {
    it('should generate targeted eBay search URLs for toys', () => {
      const skylanderToy: Toy = {
        ...mockToy,
        name: 'Camo',
        line: 'Skylanders',
      };
      expect(component.getSmartEbayToyUrl(skylanderToy, 'all')).toBe(
        'https://www.ebay.com/sch/i.html?_nkw=Camo%20Skylanders',
      );
      expect(component.getSmartEbayToyUrl(skylanderToy, 'loose')).toBe(
        'https://www.ebay.com/sch/i.html?_nkw=Camo%20Skylanders%20loose',
      );
      expect(component.getSmartEbayToyUrl(skylanderToy, 'new')).toBe(
        'https://www.ebay.com/sch/i.html?_nkw=Camo%20Skylanders%20nib%20sealed',
      );
    });

    it('should render toy research and marketplace links without valuation cards', async () => {
      const skylanderToy: Toy = {
        ...mockToy,
        name: 'Camo',
        line: 'Skylanders',
        series_name: "Spyro's Adventure",
      };

      vi.spyOn(collectionService, 'getToyById').mockReturnValue(
        of(skylanderToy),
      );
      paramMapSubject.next(convertToParamMap({ id: 'toy-camo', type: 'toy' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const marketSection = compiled.querySelector('.market-section');
      expect(marketSection).toBeTruthy();
      expect(marketSection?.textContent).toContain(
        'Retail Deals & Store Links',
      );

      const ebayLinks = compiled.querySelectorAll('a[href*="ebay.com"]');
      expect(ebayLinks.length).toBeGreaterThan(0);
      expect(
        compiled.querySelectorAll('a[href*="videogamesplus.ca"]').length,
      ).toBe(1);
      expect(
        compiled.querySelectorAll('a[href*="pnpgamesonline.com"]').length,
      ).toBe(1);
    });

    it('should render deal banner when toy is on sale at retail', async () => {
      const saleToy: Toy = {
        ...mockToy,
        name: 'Samus',
        line: 'amiibo',
        series_name: 'Metroid',
        retail_on_sale: 1,
        retail_price: 1499,
        retail_regular_price: 2199,
        retail_discount_pct: 32,
        retail_store: 'VGP',
        retail_url: 'https://videogamesplus.ca/products/samus-amiibo',
      };

      vi.spyOn(collectionService, 'getToyById').mockReturnValue(of(saleToy));
      paramMapSubject.next(
        convertToParamMap({ id: 'samus-amiibo-metroid', type: 'toy' }),
      );
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const dealBanner = compiled.querySelector('.deal-banner');
      expect(dealBanner).toBeTruthy();
      expect(dealBanner?.textContent).toContain('32% OFF');
      expect(dealBanner?.textContent).toContain('$14.99');
      expect(dealBanner?.textContent).toContain('VGP');
    });

    it('should not mark past released unowned games as upcoming pre-release', async () => {
      const pastUnownedGame: Game = {
        ...mockGame,
        ownership_status: 0,
        release_date: '1990-11-21',
        releases: [
          {
            id: 'super-mario-world-snes-1',
            game_id: 1,
            region: 'USA',
            ownership_status: 0,
            has_media: 0,
            release_date: '1990-11-21',
          },
        ],
      };

      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of(pastUnownedGame),
      );
      paramMapSubject.next(
        convertToParamMap({ id: 'super-mario-world-snes', type: 'game' }),
      );
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const upcomingPill = compiled.querySelector('.stat-pill.upcoming');
      expect(upcomingPill).toBeNull();
      expect(component.isUpcomingRelease(pastUnownedGame)).toBe(false);
    });

    it('should correctly mark future unowned games as upcoming pre-release', () => {
      const futureGame: Game = {
        ...mockGame,
        ownership_status: 0,
        release_date: '2099-01-01',
        releases: [],
      };
      expect(component.isUpcomingRelease(futureGame)).toBe(true);
    });

    it('should never show watch for physical button on verified physical or signature matched games even when unowned', async () => {
      const asteroidsUnowned: Game = {
        ...mockGame,
        id: 'asteroids-atari-2600',
        title: 'Asteroids',
        platform: 'Atari 2600',
        platform_id: 10,
        ownership_status: 0,
        rom_name: 'Asteroids (Japan, USA).a26',
        releases: [
          {
            id: 'asteroids-atari-2600-rel-1',
            game_id: 10,
            region: 'USA',
            rom_name: 'Asteroids (Japan, USA).a26',
            ownership_status: 0,
            has_media: 0,
          },
        ],
      };

      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of(asteroidsUnowned),
      );
      paramMapSubject.next(
        convertToParamMap({ id: 'asteroids-atari-2600', type: 'game' }),
      );
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      expect(compiled.textContent).not.toContain('+ Watch for Physical');
      expect(component.hasPhysicalRelease(asteroidsUnowned)).toBe(true);
    });

    it('should render other releases without exposing raw rom filenames and display alternate titles', async () => {
      const apeEscapeGame: Game = {
        ...mockGame,
        id: 'ape-escape-playstation-8e306ae4',
        title: 'Ape Escape',
        platform: 'PlayStation',
        releases: [
          {
            id: 'ape-escape-playstation-8e306ae4',
            game_id: 1896,
            region: 'USA',
            rom_name: 'Ape Escape (USA).cue',
            has_media: 1,
            ownership_status: 1,
          },
        ],
        other_releases: [
          {
            id: 'ape-escape-playstation-cd211697',
            game_id: 1896,
            title: 'Saru! Get You!',
            region: 'Japan',
            rom_name: 'Saru! Get You! (Japan) (Rev 1).cue',
            release_date: '1999-06-24',
            has_media: 0,
            ownership_status: 0,
          },
          {
            id: 'ape-escape-playstation-adbe9210',
            game_id: 1896,
            title: 'Ape Escape - La Invasión de los Monos',
            region: 'Spain',
            rom_name: 'Ape Escape - La Invasion de los Monos (Spain).cue',
            release_date: '1999-07-02',
            has_media: 0,
            ownership_status: 0,
          },
        ],
      };

      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of(apeEscapeGame),
      );
      paramMapSubject.next(
        convertToParamMap({
          id: 'ape-escape-playstation-8e306ae4',
          type: 'game',
        }),
      );
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const otherSection = compiled.querySelector('.other-releases-section');
      expect(otherSection).toBeTruthy();
      expect(otherSection?.textContent).toContain('Saru! Get You!');
      expect(otherSection?.textContent).toContain(
        'Ape Escape - La Invasión de los Monos',
      );
      expect(otherSection?.textContent).not.toContain(
        'Saru! Get You! (Japan) (Rev 1).cue',
      );
      expect(otherSection?.textContent).not.toContain(
        'Ape Escape - La Invasion de los Monos (Spain).cue',
      );
    });
  });

  describe('Public & Signed-Out Depersonalized Detail View', () => {
    it('omits play status, ownership status, individual media details, and provenance when signed out', async () => {
      collectionService.setAdminForTesting(false);

      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of({
          ...mockGame,
          title: 'Super Mario World',
          platform: 'SNES',
          ownership_status: 1,
          play_status: PlayStatus.Played,
          has_media: 1,
          bundled_games: [
            {
              stable_id: 201,
              id: 'smw-bonus-disc',
              title: 'Super Mario All-Stars',
              platform_id: 19,
              platform_name: 'SNES',
              bundle_disc_number: 2,
              has_media: 1,
            },
          ],
          releases: [
            {
              id: 'smw-snes-usa',
              game_id: 1,
              region: 'USA',
              rom_name: 'Super Mario World (USA).sfc',
              has_media: 1,
              ownership_status: 1,
              is_source_verified: 1,
            },
          ],
          shared_media_releases: [
            {
              id: 'smas-smw-snes',
              game_id: 2,
              title: 'Super Mario All-Stars + Super Mario World',
              region: 'USA',
              has_media: 1,
              ownership_status: 1,
            },
          ],
          other_releases: [
            {
              id: 'smw-snes-jpn',
              game_id: 1,
              title: 'Super Mario World (Japan)',
              region: 'Japan',
              release_date: '1990-11-21',
              has_media: 0,
              ownership_status: 1,
            },
          ],
        }),
      );

      paramMapSubject.next(convertToParamMap({ id: '1', type: 'game' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;

      // Public catalog metadata still renders, while single-release discs-section is omitted when signed out
      expect(compiled.querySelector('.item-title')?.textContent).toContain(
        'Super Mario World',
      );
      expect(compiled.querySelector('.bundles-section')?.textContent).toContain(
        'Super Mario All-Stars',
      );
      expect(compiled.querySelector('.discs-section')).toBeNull();
      expect(compiled.textContent).not.toContain(
        'Not yet matched in community release catalog',
      );
      expect(compiled.querySelector('.other-releases-section')).toBeTruthy();

      // Play status and ownership status pills are omitted
      expect(compiled.querySelector('.play-status-pill')).toBeNull();
      expect(compiled.querySelector('.ownership-pill')).toBeNull();

      // Media ownership details (Disc/Cart Owned / Missing buttons) are omitted
      expect(compiled.querySelector('.disc-actions')).toBeNull();
      expect(compiled.textContent).not.toContain('Cart Owned');
      expect(compiled.textContent).not.toContain('Disc Owned');

      // Acquisition Journal & Provenance is omitted
      expect(
        compiled.querySelector('[data-testid="journal-section"]'),
      ).toBeNull();

      // Owned badges on other regional releases are omitted
      expect(
        compiled.querySelector('.other-releases-section')?.textContent,
      ).not.toContain('Owned');
    });

    it('renders physical disc release section with disc labels (without media actions) for multi-disc sets when signed out or trackIndividualMedia is false', async () => {
      collectionService.setAdminForTesting(false);
      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of({
          ...mockGame,
          title: 'Final Fantasy VII',
          platform: 'PlayStation',
          platform_id: 7,
          releases: [
            {
              id: 'ff7-disc-1',
              game_id: 7,
              title: 'Final Fantasy VII',
              region: 'USA',
              disc_label: 'Disc 1',
              rom_name: 'Final Fantasy VII (USA) (Disc 1).bin',
              has_media: 1,
              ownership_status: 1,
              is_source_verified: 1,
            },
            {
              id: 'ff7-disc-2',
              game_id: 7,
              title: 'Final Fantasy VII',
              region: 'USA',
              disc_label: 'Disc 2',
              rom_name: 'Final Fantasy VII (USA) (Disc 2).bin',
              has_media: 0,
              ownership_status: 1,
              is_source_verified: 1,
            },
          ],
          shared_media_releases: [
            {
              id: 'ff7-gh',
              game_id: 8,
              title: 'Final Fantasy VII (Greatest Hits)',
              region: 'USA',
              has_media: 1,
              ownership_status: 1,
            },
          ],
        }),
      );

      paramMapSubject.next(convertToParamMap({ id: '7', type: 'game' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const discsSection = compiled.querySelector('.discs-section');
      expect(discsSection).toBeTruthy();
      expect(discsSection?.textContent).toContain('Disc 1');
      expect(discsSection?.textContent).toContain('Disc 2');
      expect(compiled.querySelector('.disc-actions')).toBeNull();
      expect(discsSection?.textContent).not.toContain('Disc Owned');
      expect(
        compiled.querySelector('.shared-backup-banner')?.textContent,
      ).not.toContain('Owned');

      // Enabling trackIndividualMedia for a signed-in non-admin reveals Disc Owned / Missing toggles
      collectionService.setCurrentUserForTesting({
        id: 2,
        username: 'bob',
        role: 'user',
        isPublic: false,
        homeRegion: 'USA',
        displayName: 'Bob',
        bio: null,
        trackIndividualMedia: true,
      });
      fixture.detectChanges();
      expect(discsSection?.textContent).toContain('Disc Owned');
      expect(discsSection?.textContent).toContain('Missing');
    });

    it('omits toy ownership status pill when signed out', async () => {
      collectionService.setAdminForTesting(false);
      paramMapSubject.next(convertToParamMap({ id: 'amiibo-1', type: 'toy' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      expect(compiled.querySelector('.item-title')?.textContent).toContain(
        'Mario',
      );
      expect(compiled.querySelector('.ownership-pill')).toBeNull();
    });

    it('navigates back and filters by series within /u/:username when in public view', () => {
      collectionService.setPublicView(true, {
        username: 'alice',
        displayName: 'Alice',
        bio: null,
        homeRegion: 'USA',
      });
      fixture.detectChanges();

      const backSpy = vi
        .spyOn(component.navigationHistory, 'back')
        .mockImplementation(() => {});
      const navigateSpy = vi.spyOn(router, 'navigate');

      component.onBack();
      expect(backSpy).toHaveBeenCalledWith(['/u', 'alice', 'games']);

      component.filterBySeries('Mario');
      expect(navigateSpy).toHaveBeenCalledWith(['/u', 'alice', 'games']);
    });

    it('synchronously seeds cached item and sets matching view-transition-name before detail HTTP resolves', () => {
      (
        collectionService as unknown as {
          _games: { set: (val: Game[]) => void };
        }
      )._games.set([mockGame]);

      vi.spyOn(collectionService, 'getGameById').mockReturnValue(NEVER);

      paramMapSubject.next(
        convertToParamMap({ id: 'super-mario-world-snes', type: 'game' }),
      );
      fixture.detectChanges();

      expect(component.game()?.title).toBe('Super Mario World');
      expect(component.mediaViewTransitionName()).toBe(
        'catalog-media-game-super-mario-world-snes',
      );
      expect(collectionService.activeTransitionItem()).toEqual({
        type: 'game',
        id: 'super-mario-world-snes',
      });

      const compiled = fixture.nativeElement as HTMLElement;
      const container = compiled.querySelector('.container');
      expect(container?.classList.contains('animate-expressive')).toBe(false);
      const coverImg = compiled.querySelector(
        '.art-frame img',
      ) as HTMLImageElement | null;
      expect(coverImg).not.toBeNull();
      expect(coverImg?.style.getPropertyValue('view-transition-name')).toBe(
        'catalog-media-game-super-mario-world-snes',
      );
    });

    it('forwards ?release= query parameter to getGameById and renders numeric other_releases links', async () => {
      const getGameSpy = vi
        .spyOn(collectionService, 'getGameById')
        .mockReturnValue(
          of({
            ...mockGame,
            stable_id: 387,
            id: '387-2',
            game_id: '387',
            region: 'Japan',
            other_releases: [
              {
                id: '387-1',
                game_id: 387,
                title: 'Wave Race 64',
                region: 'USA',
                has_media: 1,
                ownership_status: 1,
              },
            ],
          }),
        );

      paramMapSubject.next(convertToParamMap({ id: '387', type: 'game' }));
      queryParamMapSubject.next(convertToParamMap({ release: '387-2' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(getGameSpy).toHaveBeenCalledWith('387', '387-2');
      const otherLink = fixture.nativeElement.querySelector(
        '.other-release-row a.meta-link',
      ) as HTMLAnchorElement | null;
      expect(otherLink?.getAttribute('href')).toBe('/game/387?release=387-1');
    });

    it('renders clickable source-aware external verification links and manual badge without link', async () => {
      vi.spyOn(collectionService, 'canTrackIndividualMedia').mockReturnValue(
        true,
      );
      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of({
          ...mockGame,
          stable_id: 901,
          id: 'ps4-bb',
          platform_id: 34,
          platform: 'PlayStation 4',
          title: 'Bloodborne',
          releases: [
            {
              id: 'ps4-bb-1',
              game_id: 901,
              region: 'USA',
              serial_code: 'CUSA-00900',
              source: 'dat',
              has_media: 1,
              ownership_status: 1,
              is_source_verified: 1,
            },
          ],
        }),
      );

      paramMapSubject.next(convertToParamMap({ id: '901', type: 'game' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const primaryLink = compiled.querySelector(
        '[data-testid="primary-verification-link"]',
      ) as HTMLAnchorElement | null;
      expect(primaryLink?.getAttribute('href')).toBe(
        'https://redump.org/discs/quicksearch/CUSA-00900',
      );
      expect(primaryLink?.getAttribute('target')).toBe('_blank');
      expect(primaryLink?.getAttribute('rel')).toBe('noopener noreferrer');

      const relLink = compiled.querySelector(
        '[data-testid="release-verification-link"]',
      ) as HTMLAnchorElement | null;
      expect(relLink?.textContent).toContain('Redump');
      expect(relLink?.getAttribute('href')).toBe(
        'https://redump.org/discs/quicksearch/CUSA-00900',
      );

      // Game with a verified release renders canonical verification metadata even without external URLs
      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of({
          ...mockGame,
          stable_id: 902,
          id: 'manual-game',
          platform_id: 49,
          platform: 'Xbox One',
          title: 'Manual Disc',
          releases: [
            {
              id: 'manual-rel',
              game_id: 902,
              region: 'USA',
              has_media: 1,
              ownership_status: 1,
              is_source_verified: 1,
            },
          ],
        }),
      );
      paramMapSubject.next(convertToParamMap({ id: '902', type: 'game' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(
        compiled.querySelector('[data-testid="primary-verification-badge"]'),
      ).toBeNull();
      expect(
        compiled.querySelector('[data-testid="primary-verification-link"]'),
      ).toBeNull();
    });

    it('renders Compatible Toys section on game detail with search filtering, badges, and detail link', async () => {
      vi.spyOn(collectionService, 'canShowPersonalState').mockReturnValue(true);
      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of({
          ...mockGame,
          stable_id: 700,
          id: 'switch-smash',
          platform_id: 26,
          platform: 'Nintendo Switch',
          title: 'Super Smash Bros. Ultimate',
          compatible_toys: [
            {
              stable_id: 1,
              id: '0000000000000002',
              name: 'Mario',
              line: 'amiibo',
              series_name: 'Super Smash Bros.',
              type: 'Figure',
              image_url: 'mario-amiibo.png',
              ownership_status: 1,
              can_read: 1,
              can_write: 1,
              description: 'Train Figure Player',
            },
            ...Array.from({ length: 12 }, (_, idx) => ({
              stable_id: idx + 10,
              id: `amiibo-extra-${idx}`,
              name: `Fighter ${idx + 1}`,
              line: 'amiibo',
              series_name: 'Super Smash Bros.',
              type: 'Figure',
              image_url: null,
              ownership_status: 0,
              can_read: 1,
              can_write: 0,
              description: 'Unlock spirit',
            })),
          ],
        }),
      );

      paramMapSubject.next(convertToParamMap({ id: '700', type: 'game' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const section = compiled.querySelector(
        '[data-testid="compatible-toys-section"]',
      );
      expect(section).toBeTruthy();
      expect(
        compiled.querySelectorAll('[data-testid="compatible-toy-card"]').length,
      ).toBe(12);

      const firstCard = compiled.querySelector(
        '[data-testid="compatible-toy-card"]',
      ) as HTMLAnchorElement;
      expect(firstCard.getAttribute('href')).toBe('/toy/0000000000000002');
      expect(firstCard.textContent).toContain('Read & Write');
      expect(firstCard.textContent).toContain('Owned');
      expect(firstCard.textContent).toContain('Train Figure Player');

      component.compatSearch.set('Fighter 12');
      fixture.detectChanges();
      const filteredCards = compiled.querySelectorAll(
        '[data-testid="compatible-toy-card"]',
      );
      expect(filteredCards.length).toBe(1);
      expect(filteredCards[0].textContent).toContain('Fighter 12');
      expect(filteredCards[0].textContent).toContain('Read');
    });

    it('renders Compatible Games section on toy detail with platform label and game route', async () => {
      vi.spyOn(collectionService, 'canShowPersonalState').mockReturnValue(true);
      vi.spyOn(collectionService, 'getToyById').mockReturnValue(
        of({
          ...mockToy,
          stable_id: 595,
          id: 'skylanders-hammer-slam-bowser',
          name: 'Hammer Slam Bowser',
          line: 'Skylanders',
          compatible_games: [
            {
              stable_id: 9102,
              id: 'wiiu-superchargers',
              title: 'Skylanders SuperChargers',
              platform_id: 24,
              platform_name: 'Wii U',
              image_url: null,
              ownership_status: 1,
              can_read: 1,
              can_write: 1,
              description: 'Playable character in Skylanders mode',
            },
          ],
        }),
      );

      paramMapSubject.next(
        convertToParamMap({
          id: 'skylanders-hammer-slam-bowser',
          type: 'toy',
        }),
      );
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const section = compiled.querySelector(
        '[data-testid="compatible-games-section"]',
      );
      expect(section).toBeTruthy();
      const card = compiled.querySelector(
        '[data-testid="compatible-game-card"]',
      ) as HTMLAnchorElement;
      expect(card.getAttribute('href')).toBe('/game/9102');
      expect(card.textContent).toContain('Skylanders SuperChargers');
      expect(card.textContent).toContain('Wii U');
      expect(card.textContent).toContain('Read & Write');
      expect(card.textContent).toContain('Owned');
      expect(card.textContent).toContain(
        'Playable character in Skylanders mode',
      );
    });

    it('renders combo-cart split cover, IGDB Linked (N Games) pill, and Included Games on This Cart section', async () => {
      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of({
          ...mockGame,
          stable_id: 9500,
          id: 'sonic-mania-plus-tsr-switch',
          title: 'Sonic Mania + Team Sonic Racing',
          platform: 'Nintendo Switch',
          platform_id: 26,
          igdb_id: null,
          igdb_url: null,
          image_url: null,
          constituent_games: [
            {
              stable_id: 101,
              title: 'Sonic Mania',
              igdb_id: 94873,
              igdb_url: 'https://www.igdb.com/games/sonic-mania',
              image_url: 'https://images.igdb.com/mania.jpg',
              release_date: '2017-08-15',
            },
            {
              stable_id: 102,
              title: 'Team Sonic Racing',
              igdb_id: 103018,
              igdb_url: 'https://www.igdb.com/games/team-sonic-racing',
              image_url: 'https://images.igdb.com/tsr.jpg',
              release_date: '2019-05-21',
            },
          ],
        }),
      );

      paramMapSubject.next(convertToParamMap({ id: '9500', type: 'game' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const pill = compiled.querySelector('[data-testid="combo-igdb-pill"]');
      expect(pill).toBeTruthy();
      expect(pill?.textContent).toContain('IGDB Linked (2 Games)');

      const splitCover = compiled.querySelector(
        '[data-testid="detail-combo-split-cover"]',
      );
      expect(splitCover).toBeTruthy();
      expect(splitCover?.querySelectorAll('img').length).toBe(2);

      const section = compiled.querySelector(
        '[data-testid="constituent-games-section"]',
      );
      expect(section).toBeTruthy();
      expect(section?.textContent).toContain('Included Games on This Cart');
      expect(section?.textContent).toContain('Sonic Mania');
      expect(section?.textContent).toContain('Team Sonic Racing');
      const catalogLink = section?.querySelector(
        'a[href="/game/101"]',
      ) as HTMLAnchorElement | null;
      expect(catalogLink).toBeTruthy();
      const igdbLink = section?.querySelector(
        'a[href="https://www.igdb.com/games/team-sonic-racing"]',
      ) as HTMLAnchorElement | null;
      expect(igdbLink).toBeTruthy();
      expect(igdbLink?.textContent).toContain('IGDB ↗');
    });

    it('renders Publisher separately from Switch revision notes (comments) on release metadata lines', async () => {
      vi.spyOn(collectionService, 'getGameById').mockReturnValue(
        of({
          ...mockGame,
          stable_id: 9600,
          id: 'the-messenger-switch',
          title: 'The Messenger',
          platform: 'Nintendo Switch',
          platform_id: 26,
          releases: [
            {
              id: '9600-1',
              game_id: 9600,
              region: 'USA',
              variants: 'Rev 002 (v2.0.3)',
              serial_code: 'LA-H-AQ7PE-USA',
              publisher: 'Special Reserve Games',
              comments: 'Complete on cart',
              has_media: 1,
              ownership_status: 1,
              is_source_verified: 1,
            },
            {
              id: '9600-2',
              game_id: 9600,
              region: 'USA',
              variants: 'Rev 000',
              serial_code: 'LA-H-AQ7PA-USA',
              publisher: null,
              comments: 'Download updates to version 2.0.3',
              has_media: 0,
              ownership_status: 2,
              is_source_verified: 1,
            },
          ],
        }),
      );

      paramMapSubject.next(convertToParamMap({ id: '9600', type: 'game' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const text = compiled.textContent || '';
      expect(text).toContain('Publisher: Special Reserve Games');
      expect(text).toContain('Complete on cart');
      expect(text).toContain('Download updates to version 2.0.3');
    });

    it('renders thumbnails, fallback Standard label, full ownership badges on other_releases & shared_media_releases, and clears satisfied siblings immediately on toggle', async () => {
      vi.spyOn(collectionService, 'canShowPersonalState').mockReturnValue(true);
      const siblingRelease: GameRelease = {
        id: '3105-7',
        game_id: 3105,
        title: 'Resident Evil Village',
        region: 'USA',
        variants: 'Gold Edition',
        image_url: 'https://images.igdb.com/cover/co5qwq.jpg',
        comments:
          "Single-use digital voucher for Winters' Expansion & Trauma Pack",
        has_media: 0,
        ownership_status: 2,
      };
      const baseGame: Game = {
        ...mockGame,
        id: '3105-1',
        stable_id: 3105,
        game_id: '3105',
        title: 'Resident Evil Village',
        image_url: 'https://images.igdb.com/cover/coab9q.jpg',
        ownership_status: 2,
        other_releases: [siblingRelease],
        shared_media_releases: [
          {
            id: '59598-1',
            game_id: 59598,
            stable_id: 59598,
            title: 'Resident Evil Village: Gold Edition (Complete)',
            region: 'USA',
            image_url: 'https://images.igdb.com/cover/co5qwq.jpg',
            ownership_status: 3,
            has_media: 0,
          },
        ],
      };
      vi.spyOn(collectionService, 'getGameById').mockReturnValue(of(baseGame));

      paramMapSubject.next(convertToParamMap({ id: '3105', type: 'game' }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const otherThumb = compiled.querySelector(
        '.other-release-row img.constituent-thumb',
      ) as HTMLImageElement | null;
      expect(otherThumb?.getAttribute('src')).toBe(
        'https://images.igdb.com/cover/co5qwq.jpg',
      );
      const sharedThumb = compiled.querySelector(
        '.shared-backup-banner img.shared-link-thumb',
      ) as HTMLImageElement | null;
      expect(sharedThumb?.getAttribute('src')).toBe(
        'https://images.igdb.com/cover/co5qwq.jpg',
      );
      const text = compiled.textContent || '';
      expect(text).toContain('Gold Edition');
      expect(text).toContain('Code in Box');
      expect(text).toContain('Seeking');
      expect(text).toContain('Ordered');

      vi.spyOn(collectionService, 'showOptions').mockImplementation(
        (_t, _m, _opts, onSelect) => onSelect(1),
      );
      vi.spyOn(collectionService, 'toggleOwnership').mockReturnValue(
        of({ success: true, clearedSeekingReleaseIds: ['3105-7'] }),
      );

      component.onEditOwnership(baseGame, 'game');
      fixture.detectChanges();
      expect(component.game()?.other_releases?.[0].ownership_status).toBe(0);
      expect(compiled.textContent || '').toContain('Unowned');
    });
  });
});
