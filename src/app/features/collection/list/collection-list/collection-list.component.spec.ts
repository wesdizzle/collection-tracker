import '../../../../../test-setup';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  provideHttpClientTesting,
  HttpTestingController,
} from '@angular/common/http/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of, Observable, throwError } from 'rxjs';
import { CollectionListComponent } from './collection-list.component';
import { CollectionService } from '../../../../core/services/collection.service';
import {
  ListState,
  Game,
  Toy,
  JournalEntry,
  FilterState,
  OwnershipStatus,
} from '../../../../core/models/collection.models';
import { getRomGroupingKey } from '../../../../core/models/title-mappings';

/**
 * UNIT TEST: CollectionListComponent
 *
 * Verifies that the data grid correctly renders lists of
 * games or toys fetched from the API layer.
 * Uses modern Angular 21+ provider-based mocking for HTTP and Routing.
 */
describe('CollectionListComponent', () => {
  let component: CollectionListComponent;
  let fixture: ComponentFixture<CollectionListComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CollectionListComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { url: [{ path: 'games' }], queryParams: {} },
            queryParams: of({}),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(CollectionListComponent);
    component = fixture.componentInstance;

    // Reset service state between tests to avoid pollution from sessionStorage
    TestBed.inject(CollectionService).resetListState();
  });

  it('should create', () => {
    const httpMock = TestBed.inject(HttpTestingController);
    fixture.detectChanges();

    httpMock.expectOne('/api/games').flush([]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    expect(component).toBeTruthy();
  });

  it('should restore state and invoke window.scrollTo on init', async () => {
    const service = TestBed.inject(CollectionService);
    const httpMock = TestBed.inject(HttpTestingController);
    const scrollToSpy = vi
      .spyOn(window, 'scrollTo')
      .mockImplementation(() => {});

    const mockState: ListState = {
      tab: 'games',
      filters: { ownership: 0 },
      displayLimit: 500,
      scrollX: 0,
      scrollY: 1500,
    };

    // Inject mock state into service
    service.updateListState(mockState);

    // Trigger ngOnInit
    const initPromise = component.ngOnInit();

    // Handle the HTTP requests triggered by refreshAll
    const reqGames = httpMock.expectOne('/api/games');
    reqGames.flush([]);
    const reqToys = httpMock.expectOne('/api/toys');
    reqToys.flush([]);
    const reqPlatforms = httpMock.expectOne('/api/platforms');
    reqPlatforms.flush([]);

    await initPromise;

    expect(component.filters().ownership).toBe(0);
    expect(component.displayLimit()).toBe(500);

    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          expect(scrollToSpy).toHaveBeenCalledWith(
            expect.objectContaining({ top: 1500, left: 0 }),
          );
          scrollToSpy.mockRestore();
          resolve();
        });
      });
    });
  });

  it('should filter games independently by name, series, and tag with case/accent insensitivity and exact mode', async () => {
    const httpMock = TestBed.inject(HttpTestingController);

    // Trigger ngOnInit to start data load
    const initPromise = component.ngOnInit();

    // Provide mock data with accents and tags
    httpMock.expectOne('/api/games').flush([
      {
        id: '1',
        title: 'Pokémon Yellow',
        canonical_series: 'Pokémon',
        variants: 'Rev 1, Superseded',
        ownership_status: 1,
        platform: 'Switch',
      },
      {
        id: '2',
        title: 'Super Mario Odyssey',
        canonical_series: 'Mario',
        variants: 'Nintendo Selects',
        ownership_status: 1,
        platform: 'Switch',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // Test case insensitive series match
    component.filters.set({ ownership: 'all', series: 'pokemon' });
    expect(component.filteredGames().length).toBe(1);
    expect(component.filteredGames()[0].canonical_series).toBe('Pokémon');

    // Test substring series match
    component.filters.set({ ownership: 'all', series: 'poke' });
    expect(component.filteredGames().length).toBe(1);

    // Test title match (substring) via name filter
    component.filters.set({ ownership: 'all', name: 'yellow' });
    expect(component.filteredGames().length).toBe(1);
    expect(component.filteredGames()[0].title).toBe('Pokémon Yellow');

    // Test exact name match
    component.filters.set({
      ownership: 'all',
      name: 'yellow',
      nameExact: true,
    });
    expect(component.filteredGames().length).toBe(0);
    component.filters.set({
      ownership: 'all',
      name: 'pokemon yellow',
      nameExact: true,
    });
    expect(component.filteredGames().length).toBe(1);

    // Test title match (case/accent insensitive)
    component.filters.set({ ownership: 'all', name: 'ODYSSEY' });
    expect(component.filteredGames().length).toBe(1);
    expect(component.filteredGames()[0].title).toBe('Super Mario Odyssey');

    // Test tag match (substring & exact)
    component.filters.set({ ownership: 'all', tag: 'selects' });
    expect(component.filteredGames().length).toBe(1);
    expect(component.filteredGames()[0].id).toBe('2');

    component.filters.set({
      ownership: 'all',
      tag: 'selects',
      tagExact: true,
    });
    expect(component.filteredGames().length).toBe(0);

    component.filters.set({
      ownership: 'all',
      tag: 'nintendo selects',
      tagExact: true,
    });
    expect(component.filteredGames().length).toBe(1);
    expect(component.filteredGames()[0].id).toBe('2');

    // Test non-match
    component.filters.set({ ownership: 'all', name: 'Zelda' });
    expect(component.filteredGames().length).toBe(0);
  });

  it('should correctly calculate group totals even when displayLimit is small', async () => {
    const httpMock = TestBed.inject(HttpTestingController);

    const initPromise = component.ngOnInit();

    // Provide 5 games for Switch, but we will set displayLimit to 2
    httpMock.expectOne('/api/games').flush([
      { id: '1', title: 'G1', platform: 'Switch', ownership_status: 1 },
      { id: '2', title: 'G2', platform: 'Switch', ownership_status: 1 },
      { id: '3', title: 'G3', platform: 'Switch', ownership_status: 1 },
      { id: '4', title: 'G4', platform: 'Switch', ownership_status: 1 },
      { id: '5', title: 'G5', platform: 'Switch', ownership_status: 1 },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    component.displayLimit.set(2);
    fixture.detectChanges();

    const groups = component.groupedGames();
    expect(groups.length).toBe(1);
    expect(groups[0].platformName).toBe('Switch');
    expect(groups[0].games.length).toBe(2); // Only 2 displayed
    expect(groups[0].totalCount).toBe(5); // But total count should be 5
  });

  it('should include sub-platform games when filtering by parent platform', async () => {
    const httpMock = TestBed.inject(HttpTestingController);

    const initPromise = component.ngOnInit();

    // NES (id 13), Famicom (id 53, parent 13)
    httpMock.expectOne('/api/games').flush([
      {
        id: 'nes-game',
        title: 'NES Game',
        platform_id: 13,
        ownership_status: 1,
        platform: 'NES',
      },
      {
        id: 'famicom-game',
        title: 'Famicom Game',
        platform_id: 53,
        parent_platform_id: 13,
        ownership_status: 1,
        platform: 'Famicom',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // Filter by NES
    component.filters.set({ ownership: 'all', platform_id: 13 });
    expect(component.filteredGames().length).toBe(2);
  });

  it('should hide bundle children from top-level list', async () => {
    const httpMock = TestBed.inject(HttpTestingController);

    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'mother-famicom',
        title: 'Mother',
        platform: 'Famicom',
        platform_id: 53,
        ownership_status: 1,
      },
      {
        id: 'bayo2-wiiu',
        stable_id: 100,
        title: 'Bayonetta 2',
        platform: 'Wii U',
        platform_id: 24,
        ownership_status: 1,
      },
      {
        id: 'bayo1-included',
        stable_id: 101,
        title: 'Bayonetta',
        platform: 'Wii U',
        platform_id: 24,
        bundle_parent_id: 100,
        bundle_disc_number: 2,
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    component.filters.set({ ownership: 'all' });
    const games = component.filteredGames();
    expect(games.map((g) => g.id)).toEqual(['bayo2-wiiu', 'mother-famicom']);
  });

  it('should support exact normalized matching for series', async () => {
    const httpMock = TestBed.inject(HttpTestingController);

    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: '1',
        title: 'N+',
        canonical_series: 'N',
        ownership_status: 1,
        platform: 'PSP',
      },
      {
        id: '2',
        title: 'N++',
        canonical_series: 'N',
        ownership_status: 1,
        platform: 'Switch',
      },
      {
        id: '3',
        title: 'Batman Arkham Knight',
        canonical_series: 'Batman',
        ownership_status: 1,
        platform: 'PS4',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // Without exact match, searching series "n" should find everything with "n" in series
    component.filters.set({
      ownership: 'all',
      series: 'n',
      seriesExact: false,
    });
    // "N" has "n", "Batman" has "n"
    expect(component.filteredGames().length).toBe(3);

    // With exact match, searching "n" should only find games in series "N"
    component.filters.set({
      ownership: 'all',
      series: 'n',
      seriesExact: true,
    });
    expect(component.filteredGames().length).toBe(2);
    expect(
      component.filteredGames().every((g) => g.canonical_series === 'N'),
    ).toBe(true);

    // Should still be case and accent insensitive
    component.filters.set({
      ownership: 'all',
      series: 'N',
      seriesExact: true,
    });
    expect(component.filteredGames().length).toBe(2);
  });

  it('should filter toys by line, type, series, and name', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([]);
    httpMock.expectOne('/api/toys').flush([
      {
        id: 'f1',
        name: 'Mario',
        line: 'amiibo',
        type: 'Figure',
        series_name: 'Super Mario',
        ownership_status: 1,
      },
      {
        id: 'f2',
        name: 'Link',
        line: 'amiibo',
        type: 'Figure',
        series_name: 'Zelda',
        ownership_status: 1,
      },
      {
        id: 'f3',
        name: 'Isabelle',
        line: 'amiibo',
        type: 'Card',
        series_name: 'Animal Crossing',
        ownership_status: 0,
      },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // Filter by ownership (unowned)
    component.filters.set({
      ownership: 0,
      line: '',
      type: '',
      name: '',
      series: '',
    });
    expect(component.filteredToys().length).toBe(1);
    expect(component.filteredToys()[0].name).toBe('Isabelle');

    // Filter by line
    component.filters.set({
      ownership: 'all',
      line: 'amiibo',
      type: '',
      name: '',
      series: '',
    });
    expect(component.filteredToys().length).toBe(3);

    // Filter by type
    component.filters.set({
      ownership: 'all',
      line: '',
      type: 'Figure',
      name: '',
      series: '',
    });
    expect(component.filteredToys().length).toBe(2);

    // Filter by series (normalized)
    component.filters.set({
      ownership: 'all',
      line: '',
      type: '',
      series: 'super mario',
    });
    expect(component.filteredToys().length).toBe(1);
    expect(component.filteredToys()[0].series_name).toBe('Super Mario');

    // Filter by toy name (normalized)
    component.filters.set({
      ownership: 'all',
      line: '',
      type: '',
      name: 'isabelle',
    });
    expect(component.filteredToys().length).toBe(1);
    expect(component.filteredToys()[0].name).toBe('Isabelle');
  });

  it('should group toys correctly with total counts', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([]);
    httpMock.expectOne('/api/toys').flush([
      { id: '1', name: 'A1', line: 'Line A', ownership_status: 1 },
      { id: '2', name: 'A2', line: 'Line A', ownership_status: 1 },
      { id: '3', name: 'B1', line: 'Line B', ownership_status: 1 },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    const groups = component.groupedToys();
    expect(groups.length).toBe(2);
    expect(groups.find((g) => g.lineName === 'Line A')?.totalCount).toBe(2);
    expect(groups.find((g) => g.lineName === 'Line B')?.totalCount).toBe(1);
  });

  it('should sort games strictly by platform launch, brand, series, release date, and sort index', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'g1',
        title: 'The Legend of Zelda',
        canonical_series: 'The Legend of Zelda',
        release_date: '2020-01-01',
        sort_index: 1,
        platform: 'P1',
        platform_launch_date: '2000-01-01',
        brand: 'Nintendo',
        ownership_status: 1,
      },
      {
        id: 'g2',
        title: 'Metroid',
        canonical_series: 'Metroid',
        release_date: '2020-01-01',
        sort_index: 1,
        platform: 'P1',
        platform_launch_date: '2000-01-01',
        brand: 'Nintendo',
        ownership_status: 1,
      },
      {
        id: 'g3',
        title: 'Pokémon',
        canonical_series: 'Pokémon',
        release_date: '2020-01-01',
        sort_index: 1,
        platform: 'P1',
        platform_launch_date: '2000-01-01',
        brand: 'Nintendo',
        ownership_status: 1,
      },
      {
        id: 'g4',
        title: 'Game D',
        canonical_series: 'Series A',
        release_date: '2020-01-01',
        sort_index: 1,
        platform: 'P2',
        platform_launch_date: '1995-01-01',
        brand: 'Sega',
        ownership_status: 1,
      },
      {
        id: 'g5',
        title: 'Game E',
        canonical_series: 'Series A',
        release_date: '2020-01-01',
        sort_index: 1,
        platform: 'P1',
        platform_launch_date: '2000-01-01',
        brand: 'Apple',
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    const games = component.filteredGames();
    // 1. Platform Launch Date: g4 (1995) comes first
    expect(games[0].id).toBe('g4');
    // 2. Brand: g5 (Apple) comes before g1/g2/g3 (Nintendo) because both launched in 2000
    expect(games[1].id).toBe('g5');
    // 3. Series (Normalized):
    // "The Legend of Zelda" -> "legend of zelda"
    // "Metroid" -> "metroid"
    // "Pokémon" -> "pokemon"
    // "Series A" -> "series a"
    // Order: legend of zelda (g1), metroid (g2), pokemon (g3), series a (from g5)
    expect(games[2].id).toBe('g1'); // L
    expect(games[3].id).toBe('g2'); // M
    expect(games[4].id).toBe('g3'); // P
  });

  it('should sort toys strictly by line, series, release date, and sort index', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    component.currentTab.set('toys');
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([]);
    httpMock.expectOne('/api/toys').flush([
      {
        id: 't1',
        name: 'Toy 1',
        line: 'The Line B',
        series_name: 'Series A',
        release_date: '2020-01-01',
        sort_index: 1,
        ownership_status: 1,
      },
      {
        id: 't2',
        name: 'Toy 2',
        line: 'A Line A',
        series_name: 'The Series B',
        release_date: '2020-01-01',
        sort_index: 1,
        ownership_status: 1,
      },
      {
        id: 't3',
        name: 'Toy 3',
        line: 'Line A',
        series_name: 'An Series A',
        release_date: '2021-01-01',
        sort_index: 1,
        ownership_status: 1,
      },
      {
        id: 't4',
        name: 'Toy 4',
        line: 'Line A',
        series_name: 'Series A',
        release_date: '2020-01-01',
        sort_index: 2,
        ownership_status: 1,
      },
      {
        id: 't5',
        name: 'Toy 5',
        line: 'Line A',
        series_name: 'Series A',
        release_date: '2020-01-01',
        sort_index: 1,
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    const toys = component.filteredToys();
    // 1. Line (Normalized):
    // "A Line A" -> "line a"
    // "Line A" -> "line a"
    // "The Line B" -> "line b"
    // Line A group: t2, t3, t4, t5. Line B group: t1
    expect(toys[4].id).toBe('t1');

    // 2. Series (Normalized) within Line A:
    // "The Series B" (t2) -> "series b"
    // "An Series A" (t3) -> "series a"
    // "Series A" (t4/t5) -> "series a"
    // Series A group: t3, t4, t5. Series B group: t2
    expect(toys[3].id).toBe('t2');

    // 3. Sort Index within Series A: t3/t5 (1) vs t4 (2)
    expect(toys[2].id).toBe('t4');

    // 4. Release Date within Sort Index 1: t5 (2020) vs t3 (2021)
    expect(toys[0].id).toBe('t5');
    expect(toys[1].id).toBe('t3');
  });

  it('should sort amiibo toys strictly by type, then release date, then sort index', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    component.currentTab.set('toys');
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([]);
    httpMock.expectOne('/api/toys').flush([
      {
        id: 'a1',
        name: 'Isabelle Card',
        line: 'amiibo',
        type: 'Card',
        series_name: 'Animal Crossing',
        release_date: '2015-10-22',
        sort_index: 1,
        ownership_status: 1,
      },
      {
        id: 'a2',
        name: 'Isabelle Figure',
        line: 'amiibo',
        type: 'Figure',
        series_name: 'Animal Crossing',
        release_date: '2015-11-21',
        sort_index: 2,
        ownership_status: 1,
      },
      {
        id: 'a3',
        name: 'Mabel Figure',
        line: 'amiibo',
        type: 'Figure',
        series_name: 'Animal Crossing',
        release_date: '2015-11-21',
        sort_index: 1,
        ownership_status: 1,
      },
      {
        id: 'a4',
        name: 'Villager Figure',
        line: 'amiibo',
        type: 'Figure',
        series_name: 'Animal Crossing',
        release_date: '2014-11-21',
        sort_index: 5,
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    const toys = component.filteredToys();
    expect(toys.length).toBe(4);
    // Expected order:
    // 1. Type (Figure first, then Card) -> a4, a3, a2 are Figures, a1 is Card (so a1 is last)
    // 2. Release Date among figures: a4 (2014) is earlier than a2/a3 (2015)
    // 3. Sort Index among identical release dates: a3 (sort_index 1) vs a2 (sort_index 2)
    // Final order: a4, a3, a2, a1
    expect(toys[0].id).toBe('a4');
    expect(toys[1].id).toBe('a3');
    expect(toys[2].id).toBe('a2');
    expect(toys[3].id).toBe('a1');
  });

  it('should calculate uniqueSeries based on the active tab', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'g1',
        title: 'Game 1',
        canonical_series: 'Zelda',
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([
      { id: 'f1', name: 'Toy 1', series_name: 'Mario', ownership_status: 1 },
      { id: 'f2', name: 'Toy 2', series_name: 'Metroid', ownership_status: 1 },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // Default tab is 'games'
    let series = component.uniqueSeries();
    expect(series).toContain('Zelda');
    expect(series).not.toContain('Mario');
    expect(series.length).toBe(1);

    // Switch to 'toys'
    component.currentTab.set('toys');
    series = component.uniqueSeries();
    expect(series).not.toContain('Zelda');
    expect(series).toContain('Mario');
    expect(series).toContain('Metroid');
    expect(series.length).toBe(2);
  });

  it('should sort dropdown options using normalized logic', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([]);
    httpMock.expectOne('/api/toys').flush([
      { id: 't1', line: 'amiibo', ownership_status: 1 },
      { id: 't2', line: 'LEGO', ownership_status: 1 },
      { id: 't3', line: 'The Black Series', ownership_status: 1 },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    const lines = component.uniqueLines();
    // Normalized for sort:
    // "amiibo" -> "amiibo" (A)
    // "LEGO" -> "lego" (L)
    // "The Black Series" -> "black series" (B)
    // Correct Order: amiibo (A), The Black Series (B), LEGO (L)
    expect(lines[0]).toBe('amiibo');
    expect(lines[1]).toBe('The Black Series');
    expect(lines[2]).toBe('LEGO');
  });

  it('should sort toys by series_index when present', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([]);
    httpMock.expectOne('/api/toys').flush([
      {
        id: 't1',
        name: 'Spyro',
        line: 'Skylanders',
        series_name: "Spyro's Adventure",
        series_index: 1,
        ownership_status: 1,
      },
      {
        id: 't2',
        name: 'Tree Rex',
        line: 'Skylanders',
        series_name: 'Giants',
        series_index: 2,
        ownership_status: 1,
      },
      {
        id: 't3',
        name: 'Bash',
        line: 'Skylanders',
        series_name: "Spyro's Adventure",
        series_index: 1,
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    component.currentTab.set('toys');

    const toys = component.filteredToys();
    expect(toys[0].id).toBe('t3'); // Bash
    expect(toys[1].id).toBe('t1'); // Spyro
    expect(toys[2].id).toBe('t2'); // Tree Rex

    const series = component.uniqueSeries();
    expect(series[0]).toBe("Spyro's Adventure");
    expect(series[1]).toBe('Giants');
  });

  it('should display physical release verified badge on game card when rom_name is present', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'game-with-rom',
        title: 'Game With ROM',
        platform: 'NES',
        ownership_status: 1,
        rom_name: 'Game With ROM (USA).nes',
        rom_crc: '12345678',
        is_source_verified: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    const compiled = fixture.nativeElement;
    const physicalReleaseBadge = compiled.querySelector(
      '.physical-release-badge',
    );
    expect(physicalReleaseBadge).toBeTruthy();
    expect(physicalReleaseBadge.getAttribute('title')).toContain(
      'Verified Source Match',
    );
    const icon = physicalReleaseBadge.querySelector('app-icon');
    expect(icon?.getAttribute('name')).toBe('verified-badge');
  });

  describe('Multi-disc grouping and getRomGroupingKey', () => {
    it('should correctly build grouping keys for multi-disc vs single-disc files', () => {
      const fn = getRomGroupingKey;
      expect(fn('Castlevania - Symphony of the Night (Disc 1).cue')).toBe(
        'multi:castlevania - symphony of the night',
      );
      expect(fn('Castlevania - Symphony of the Night (Disc 2).cue')).toBe(
        'multi:castlevania - symphony of the night',
      );
      expect(fn('Metal Gear Solid - Disc A.bin')).toBe(
        'multi:metal gear solid',
      );
      expect(fn('Command & Conquer (Disc 1 of 2).iso')).toBe(
        'multi:command & conquer',
      );
      expect(fn("Dragon's Lair - Disc A")).toBe("multi:dragon's lair");
      expect(fn('Game Side A.iso')).toBe('single:game side a');
      expect(fn('Rayman (USA) (Playable Game Preview).cue')).toBe(
        'single:rayman (usa) (playable game preview)',
      );
      expect(fn('Rayman (USA).cue')).toBe('single:rayman (usa)');
      expect(
        fn(
          'Metal Gear Solid (Japan, Asia) (Disc 1) (Ichi) (Premium Package).cue',
        ),
      ).toBe('multi:metal gear solid (japan, asia) (premium package)');
      expect(
        fn(
          'Metal Gear Solid (Japan, Asia) (Disc 2) (Ni) (Premium Package).cue',
        ),
      ).toBe('multi:metal gear solid (japan, asia) (premium package)');
      expect(
        fn(
          'Red Dead Redemption - Game of the Year Edition (USA, Europe) (En,Fr,De,Es,It) (Disc 1) (Red Dead Redemption Single Player).iso',
        ),
      ).toBe(
        'multi:red dead redemption - game of the year edition (usa, europe) (en,fr,de,es,it)',
      );
      expect(
        fn(
          'Red Dead Redemption - Game of the Year Edition (USA, Europe) (En,Fr,De,Es,It) (Disc 2) (Undead Nightmare and Multiplayer).iso',
        ),
      ).toBe(
        'multi:red dead redemption - game of the year edition (usa, europe) (en,fr,de,es,it)',
      );
      expect(
        fn(
          "Elder Scrolls IV, The - Oblivion - Edizione Gioco dell'Anno (Italy) (Disco 2).iso",
        ),
      ).toBe(
        "multi:elder scrolls iv, the - oblivion - edizione gioco dell'anno (italy)",
      );
      expect(fn(null)).toBe('');
    });

    it('should group multi-disc releases only if their stripped ROM names match', async () => {
      const httpMock = TestBed.inject(HttpTestingController);
      const initPromise = component.ngOnInit();

      httpMock.expectOne('/api/games').flush([
        {
          id: 'cv-1',
          game_id: 101,
          title: 'Castlevania: Symphony of the Night',
          platform: 'PlayStation',
          ownership_status: 1,
          rom_name: 'Castlevania - Symphony of the Night (Disc 1).cue',
          region: 'USA',
          variants: '',
        },
        {
          id: 'cv-2',
          game_id: 101,
          title: 'Castlevania: Symphony of the Night',
          platform: 'PlayStation',
          ownership_status: 1,
          rom_name: 'Castlevania - Symphony of the Night (Disc 2).cue',
          region: 'USA',
          variants: '',
        },
        {
          id: 'cv-jp-1',
          game_id: 101,
          title: 'Akumajou Dracula X: Gekka no Nocturne',
          platform: 'PlayStation',
          ownership_status: 1,
          rom_name:
            'Akumajou Dracula X - Gekka no Nocturne (Japan) (Disc 1).cue',
          region: 'Japan',
          variants: '',
        },
      ]);
      httpMock.expectOne('/api/toys').flush([]);
      httpMock.expectOne('/api/platforms').flush([]);

      await initPromise;
      fixture.detectChanges();

      const games = component.filteredGames();
      // Should have 2 grouped games:
      // Group 1: Castlevania: Symphony of the Night (USA, grouping cv-1 and cv-2)
      // Group 2: Akumajou Dracula X: Gekka no Nocturne (Japan, cv-jp-1)
      expect(games.length).toBe(2);

      const usaGroup = games.find((g) => g.region === 'USA');
      expect(usaGroup).toBeTruthy();
      expect(usaGroup?.mediaItems.map((m) => m.id)).toContain('cv-1');
      expect(usaGroup?.mediaItems.map((m) => m.id)).toContain('cv-2');
      expect(usaGroup?.mediaItems.length).toBe(2);

      const jpGroup = games.find((g) => g.region === 'Japan');
      expect(jpGroup).toBeTruthy();
      expect(jpGroup?.mediaItems.map((m) => m.id)).toContain('cv-jp-1');
      expect(jpGroup?.mediaItems.length).toBe(1);
    });
  });

  it('should sort alternate/demo releases after the main release when sharing the same release date', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'g-demo',
        title: 'Metal Gear Solid',
        canonical_series: 'Metal Gear Solid',
        platform: 'PlayStation',
        release_date: '1998-09-03',
        ownership_status: 1,
        variants: 'Demo',
        is_companion_base_disc: true,
        companion_game_id: 'g-main',
        platform_launch_date: '1995-01-01',
        brand: 'Sony',
      },
      {
        id: 'g-main',
        title: 'Metal Gear Solid',
        canonical_series: 'Metal Gear Solid',
        platform: 'PlayStation',
        release_date: '1998-09-03',
        ownership_status: 1,
        variants: null,
        platform_launch_date: '1995-01-01',
        brand: 'Sony',
      },
      {
        id: 'g-rev',
        title: 'Metal Gear Solid',
        canonical_series: 'Metal Gear Solid',
        platform: 'PlayStation',
        release_date: '1998-09-03',
        ownership_status: 1,
        variants: 'Rev 1',
        platform_launch_date: '1995-01-01',
        brand: 'Sony',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    const games = component.filteredGames();
    expect(games.length).toBe(3);
    // Correct sorting order by variant priority:
    // 1. g-main (variants is null, priority 0)
    // 2. g-rev (variants is "Rev 1", priority 1)
    // 3. g-demo (variants is "Demo", priority 2)
    expect(games[0].id).toBe('g-main');
    expect(games[1].id).toBe('g-rev');
    expect(games[2].id).toBe('g-demo');
  });

  it('should normalize stale value_desc sortBy from saved state back to default', async () => {
    const service = TestBed.inject(CollectionService);
    service.updateListState({
      tab: 'games',
      filters: {
        ownership: 1,
        sortBy: 'value_desc' as unknown as FilterState['sortBy'],
      },
      displayLimit: 100,
    });

    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'g-1',
        title: 'Game 1',
        platform: 'NES',
        ownership_status: 1,
        platform_launch_date: '1985-01-01',
        brand: 'Nintendo',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    expect(component.filters().sortBy).toBe('default');
  });

  it('should toggle has_case and has_manual via collectionService when admin', async () => {
    const service = TestBed.inject(CollectionService);
    service.setAdminForTesting(true);
    const updateCaseSpy = vi
      .spyOn(service, 'updateHasCase')
      .mockReturnValue(of({ success: true }));
    const updateManualSpy = vi
      .spyOn(service, 'updateHasManual')
      .mockReturnValue(of({ success: true }));

    const mockGame = {
      stable_id: 1,
      id: 'g-test',
      title: 'Test Game',
      has_case: 0,
      has_manual: 0,
      ownership_status: 1,
    } as unknown as Game;

    const mockEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as MouseEvent;

    component.onToggleCase(mockEvent, mockGame);
    expect(mockEvent.preventDefault).toHaveBeenCalled();
    expect(updateCaseSpy).toHaveBeenCalledWith('g-test', 1);

    component.onToggleManual(mockEvent, mockGame);
    expect(mockEvent.stopPropagation).toHaveBeenCalled();
    expect(updateManualSpy).toHaveBeenCalledWith('g-test', 1);
  });

  it('should not toggle case or manual and prompt admin login when not admin', () => {
    const service = TestBed.inject(CollectionService);
    service.setAdminForTesting(false);
    const promptSpy = vi
      .spyOn(service, 'promptAdminLogin')
      .mockImplementation(() => {});
    const updateCaseSpy = vi.spyOn(service, 'updateHasCase');
    const updateManualSpy = vi.spyOn(service, 'updateHasManual');

    const mockGame = {
      id: 'g-test',
      has_case: 0,
      has_manual: 0,
    } as unknown as Game;

    const mockEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as MouseEvent;

    component.onToggleCase(mockEvent, mockGame);
    expect(promptSpy).toHaveBeenCalled();
    expect(mockGame.has_case).toBe(0);
    expect(updateCaseSpy).not.toHaveBeenCalled();

    component.onToggleManual(mockEvent, mockGame);
    expect(promptSpy).toHaveBeenCalledTimes(2);
    expect(mockGame.has_manual).toBe(0);
    expect(updateManualSpy).not.toHaveBeenCalled();
  });

  it('should roll back case and manual on server failure', () => {
    const service = TestBed.inject(CollectionService);
    service.setAdminForTesting(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(service, 'updateHasCase').mockReturnValue(
      new Observable((subscriber) =>
        subscriber.error(new Error('Network error')),
      ),
    );
    vi.spyOn(service, 'updateHasManual').mockReturnValue(
      new Observable((subscriber) =>
        subscriber.error(new Error('Network error')),
      ),
    );

    const mockGame = {
      id: 'g-test',
      has_case: 0,
      has_manual: 1,
    } as unknown as Game;

    const mockEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as MouseEvent;

    component.onToggleCase(mockEvent, mockGame);
    expect(mockGame.has_case).toBe(0); // Rolled back

    component.onToggleManual(mockEvent, mockGame);
    expect(mockGame.has_manual).toBe(1); // Rolled back

    errorSpy.mockRestore();
  });

  it('should render item count in platform header without market valuation', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'g-1',
        title: 'Mario Sunshine',
        platform: 'Nintendo GameCube',
        platform_id: 20,
        ownership_status: 1,
        has_case: 1,
        has_manual: 1,
        platform_launch_date: '2001-09-14',
      },
      {
        stable_id: 2,
        id: 'g-2',
        title: 'Luigi Mansion',
        platform: 'Nintendo GameCube',
        platform_id: 20,
        ownership_status: 1,
        has_case: 0,
        has_manual: 0,
        platform_launch_date: '2001-09-14',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    const platformBadge =
      fixture.nativeElement.querySelector('.platform-badge');
    expect(platformBadge).toBeTruthy();
    expect(platformBadge.textContent.replace(/\s+/g, ' ').trim()).toBe(
      '2 / 2 (100%)',
    );
  });

  it('should filter games by seeking_or_unowned and deals_only', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'g-owned',
        title: 'Owned Game',
        platform: 'PS4',
        platform_id: 48,
        ownership_status: 1, // Owned
        retail_on_sale: 1,
        retail_price: 1999,
        platform_launch_date: '2013-11-15',
      },
      {
        stable_id: 2,
        id: 'g-seeking',
        title: 'Seeking Game',
        platform: 'PS4',
        platform_id: 48,
        ownership_status: 2, // Seeking
        retail_on_sale: 1,
        retail_price: 999,
        platform_launch_date: '2013-11-15',
      },
      {
        stable_id: 3,
        id: 'g-unowned',
        title: 'Unowned Game',
        platform: 'PS4',
        platform_id: 48,
        ownership_status: 0, // Unowned
        retail_on_sale: 0,
        retail_price: 5999,
        platform_launch_date: '2013-11-15',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // Test seeking_or_unowned
    component.filters.set({
      ownership: 'seeking_or_unowned',
    });
    fixture.detectChanges();

    const seekingOrUnowned = component.filteredGames();
    expect(seekingOrUnowned.map((g) => g.id)).toEqual([
      'g-seeking',
      'g-unowned',
    ]);

    // Test deals_only on top of seeking_or_unowned
    component.filters.set({
      ownership: 'seeking_or_unowned',
      deals_only: true,
    });
    fixture.detectChanges();

    const dealsOnly = component.filteredGames();
    expect(dealsOnly.map((g) => g.id)).toEqual(['g-seeking']);
  });

  it('should sort games by retail_asc and discount_desc', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'g-expensive',
        title: 'Expensive Deal',
        platform: 'Xbox One',
        platform_id: 49,
        ownership_status: 0,
        retail_price: 2999,
        retail_discount_pct: 20,
        retail_on_sale: 1,
        platform_launch_date: '2013-11-22',
      },
      {
        stable_id: 2,
        id: 'g-cheap',
        title: 'Cheap Clearance',
        platform: 'Xbox One',
        platform_id: 49,
        ownership_status: 0,
        retail_price: 799,
        retail_discount_pct: 70,
        retail_on_sale: 1,
        platform_launch_date: '2013-11-22',
      },
      {
        stable_id: 3,
        id: 'g-deep-discount',
        title: 'Deep Discount',
        platform: 'Xbox One',
        platform_id: 49,
        ownership_status: 0,
        retail_price: 999,
        retail_discount_pct: 85,
        retail_on_sale: 1,
        platform_launch_date: '2013-11-22',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // Test sort by lowest retail price
    component.filters.set({
      ownership: 'all',
      sortBy: 'retail_asc',
    });
    fixture.detectChanges();

    const byRetailPrice = component.filteredGames();
    expect(byRetailPrice.map((g) => g.id)).toEqual([
      'g-cheap',
      'g-deep-discount',
      'g-expensive',
    ]);

    // Test sort by deepest discount
    component.filters.set({
      ownership: 'all',
      sortBy: 'discount_desc',
    });
    fixture.detectChanges();

    const byDiscount = component.filteredGames();
    expect(byDiscount.map((g) => g.id)).toEqual([
      'g-deep-discount',
      'g-cheap',
      'g-expensive',
    ]);
  });

  it('should bypass platform grouping and sort across platforms for all price sort modes', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'nes-expensive',
        title: 'Zelda',
        canonical_series: 'Zelda',
        platform: 'NES',
        platform_id: 18,
        ownership_status: 1,
        retail_price: 2999,
        retail_discount_pct: 20,
        platform_launch_date: '1985-10-18',
        brand: 'Nintendo',
      },
      {
        stable_id: 2,
        id: 'switch-cheap',
        title: 'Arms',
        canonical_series: 'Arms',
        platform: 'Nintendo Switch',
        platform_id: 130,
        ownership_status: 1,
        retail_price: 999,
        retail_discount_pct: 75,
        platform_launch_date: '2017-03-03',
        brand: 'Nintendo',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // 1. retail_asc: should return a single unified group across platforms
    component.filters.set({ ownership: 'all', sortBy: 'retail_asc' });
    fixture.detectChanges();
    expect(component.groupedGames().length).toBe(1);
    expect(component.groupedGames()[0].platformName).toContain(
      'All Platforms (Ranked by Lowest Retail Price)',
    );
    expect(component.groupedGames()[0].games.map((g) => g.id)).toEqual([
      'switch-cheap',
      'nes-expensive',
    ]);

    // 2. discount_desc: should return a single unified group across platforms
    component.filters.set({ ownership: 'all', sortBy: 'discount_desc' });
    fixture.detectChanges();
    expect(component.groupedGames().length).toBe(1);
    expect(component.groupedGames()[0].platformName).toContain(
      'All Platforms (Ranked by Biggest Sale %)',
    );
    expect(component.groupedGames()[0].games.map((g) => g.id)).toEqual([
      'switch-cheap',
      'nes-expensive',
    ]);
  });

  it('should require companion Disc 1 to be backed up before marking a 2-disc GOTY release as backed up, without changing ownership', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 3796,
        id: 'oblivion-base-usa',
        game_id: 3796,
        title: 'The Elder Scrolls IV: Oblivion',
        platform: 'Xbox 360',
        platform_id: 48,
        region: 'USA',
        variants: 'Superseded',
        rom_name: 'Elder Scrolls IV, The - Oblivion (USA).iso',
        ownership_status: 1,
        has_media: 1,
      },
      {
        stable_id: 3798,
        id: 'oblivion-goty-usa',
        game_id: 3798,
        title: 'The Elder Scrolls IV: Oblivion Game of the Year Edition',
        platform: 'Xbox 360',
        platform_id: 48,
        region: 'USA',
        variants: null,
        rom_name:
          'Elder Scrolls IV, The - Oblivion - Game of the Year Edition (USA) (Disc 2).iso',
        ownership_status: 0,
        has_media: 0,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    component.filters.set({ ownership: 'all' });
    const games = component.filteredGames();
    const goty = games.find((g) => g.id === 'oblivion-goty-usa');
    expect(goty).toBeTruthy();
    // Case 1: Original Disc 1 has media, GOTY Disc 2 does NOT -> mediaItems stays 1-to-1 aligned
    expect(goty?.ownership_status).toBe(0);
    expect(goty?.mediaItems).toEqual([
      {
        id: 'oblivion-base-usa',
        label: 'Disc 1 (Base Release)',
        hasMedia: 1,
        romName: 'Elder Scrolls IV, The - Oblivion (USA).iso',
        romCrc: null,
        isCompanionBase: true,
      },
      {
        id: 'oblivion-goty-usa',
        label: 'Disc 2',
        hasMedia: 0,
        romName:
          'Elder Scrolls IV, The - Oblivion - Game of the Year Edition (USA) (Disc 2).iso',
        romCrc: null,
      },
    ]);
    expect(goty?.has_media).toBe(0);
  });

  it('should extract canonical optional budget labels and render ± badges on cards', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'wind-waker-gc',
        title: 'The Legend of Zelda: The Wind Waker',
        platform: 'Nintendo GameCube',
        platform_id: 20,
        region: 'USA, Canada',
        variants: null,
        also_released_as:
          "Player's Choice, Limited Edition, Player's Choice (Best Seller)",
        ownership_status: 1,
      },
      {
        id: 'oblivion-goty-rev1',
        title: 'The Elder Scrolls IV: Oblivion - Game of the Year Edition',
        platform: 'Xbox 360',
        platform_id: 48,
        region: 'USA',
        variants: 'Rev 1, Platinum Hits',
        also_released_as: null,
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    const ww = component.filteredGames().find((g) => g.id === 'wind-waker-gc')!;
    expect(component.getOptionalBudgetLabels(ww)).toEqual(["Player's Choice"]);

    // Tag filter should match optional budget labels in also_released_as
    component.filters.set({ ownership: 'all', tag: "player's choice" });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'wind-waker-gc',
    ]);

    const optionalBadges = fixture.nativeElement.querySelectorAll(
      '.badge-budget-optional',
    );
    expect(optionalBadges.length).toBe(1);
    expect(optionalBadges[0].textContent.trim()).toBe("± Player's Choice");
  });

  it('should filter releases by budget label status (standard_only, standard_and_budget, budget_only)', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 101,
        id: 'game-standard-only',
        title: 'Niche Game (Standard Only)',
        platform: 'Nintendo GameCube',
        platform_id: 10,
        region: 'USA',
        variants: null,
        also_released_as: null,
        ownership_status: 1,
      },
      {
        stable_id: 102,
        id: 'game-both-std',
        title: 'Hit Game (Standard Release)',
        platform: 'Nintendo GameCube',
        platform_id: 10,
        region: 'USA',
        variants: null,
        also_released_as: "Player's Choice",
        ownership_status: 1,
      },
      {
        stable_id: 102,
        id: 'game-both-budget',
        title: 'Hit Game (Player Choice Release)',
        platform: 'Nintendo GameCube',
        platform_id: 10,
        region: 'USA',
        variants: "Player's Choice",
        also_released_as: null,
        ownership_status: 1,
      },
      {
        stable_id: 103,
        id: 'game-budget-only',
        title: 'Classic NES Series: Metroid',
        platform: 'Game Boy Advance',
        platform_id: 4,
        region: 'USA',
        variants: 'Classic NES Series',
        also_released_as: null,
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    // 1. All (no budget filter)
    component.filters.set({ ownership: 'all', budget_label: 'all' });
    expect(component.filteredGames().length).toBe(4);

    // 2. Standard label only (includes standard-only and non-budget thematic lines like Classic NES Series)
    component.filters.set({ ownership: 'all', budget_label: 'standard_only' });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-budget-only',
      'game-standard-only',
    ]);

    // 3. Standard and budget labels (strictly releases with identical disc sold with both labels, having ± tag)
    component.filters.set({
      ownership: 'all',
      budget_label: 'standard_and_budget',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-both-std',
    ]);

    // 4. Budget label only (strictly budget-exclusive pressings)
    component.filters.set({ ownership: 'all', budget_label: 'budget_only' });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-both-budget',
    ]);
  });

  it('should toggle single release media ownership and open multi-disc checklist modal', async () => {
    const collectionService = TestBed.inject(CollectionService);
    collectionService.setAdminForTesting(true);
    const updateSpy = vi
      .spyOn(collectionService, 'updateMediaOwned')
      .mockReturnValue(of({ success: true }));

    const singleGame = {
      id: 'chrono-snes',
      title: 'Chrono Trigger',
      mediaItems: [{ id: 'chrono-snes', label: 'Cart', hasMedia: 0 }],
      has_media: 0,
    } as unknown as Game;

    const mockEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as MouseEvent;

    component.onToggleSingleMediaOwned(mockEvent, singleGame);
    expect(updateSpy).toHaveBeenCalledWith('chrono-snes', 1);
    expect(singleGame.mediaItems?.[0]?.hasMedia).toBe(1);
    expect(singleGame.has_media).toBe(1);

    const multiDiscGame = {
      id: 'mgs-ps1',
      title: 'Metal Gear Solid',
      mediaItems: [
        { id: 'mgs-disc1', label: 'Disc 1', hasMedia: 1 },
        { id: 'mgs-disc2', label: 'Disc 2', hasMedia: 0 },
      ],
      has_media: 0,
    } as unknown as Game;
    expect(component.getOwnedDiscCount(multiDiscGame)).toBe(1);

    component.onOpenDiscChecklist(mockEvent, multiDiscGame);
    expect(component.discModalGameId()).toBe('mgs-ps1');

    component.onDiscModalToggleDisc({ releaseId: 'mgs-disc2', nextValue: 1 });
    expect(updateSpy).toHaveBeenCalledWith('mgs-disc2', 1);
  });

  it('should not toggle media ownership and prompt login when not authenticated', () => {
    const collectionService = TestBed.inject(CollectionService);
    collectionService.setAdminForTesting(false);
    const promptSpy = vi
      .spyOn(collectionService, 'promptAdminLogin')
      .mockImplementation(() => {});
    const updateSpy = vi.spyOn(collectionService, 'updateMediaOwned');

    const singleGame = {
      id: 'chrono-snes',
      title: 'Chrono Trigger',
      mediaItems: [{ id: 'chrono-snes', label: 'Cart', hasMedia: 0 }],
      has_media: 0,
    } as unknown as Game;

    const mockEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as MouseEvent;

    component.onToggleSingleMediaOwned(mockEvent, singleGame);
    expect(promptSpy).toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(singleGame.mediaItems?.[0]?.hasMedia).toBe(0);
    expect(singleGame.has_media).toBe(0);

    component.onOpenDiscChecklist(mockEvent, singleGame);
    expect(component.discModalGameId()).toBeNull();
  });

  it('should roll back media ownership on server error', () => {
    const collectionService = TestBed.inject(CollectionService);
    collectionService.setAdminForTesting(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(collectionService, 'updateMediaOwned').mockReturnValue(
      throwError(() => new Error('Server error')),
    );

    const singleGame = {
      id: 'chrono-snes',
      title: 'Chrono Trigger',
      mediaItems: [{ id: 'chrono-snes', label: 'Cart', hasMedia: 0 }],
      has_media: 0,
    } as unknown as Game;

    const mockEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as MouseEvent;

    component.onToggleSingleMediaOwned(mockEvent, singleGame);

    expect(singleGame.mediaItems?.[0]?.hasMedia).toBe(0);
    expect(singleGame.has_media).toBe(0);

    errorSpy.mockRestore();
  });

  it('should prompt admin login and not open dialog on onToggleStatus or onEditSortIndex when not admin', () => {
    const collectionService = TestBed.inject(CollectionService);
    collectionService.setAdminForTesting(false);
    const promptSpy = vi
      .spyOn(collectionService, 'promptAdminLogin')
      .mockImplementation(() => {});
    const optionsSpy = vi.spyOn(collectionService, 'showOptions');
    const inputSpy = vi.spyOn(collectionService, 'showInput');

    const mockGame = {
      id: 'g1',
      title: 'Game 1',
      ownership_status: 1,
      sort_index: 0,
    } as unknown as Game;

    const mockEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as MouseEvent;

    component.onToggleStatus(mockEvent, mockGame, 'game');
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(optionsSpy).not.toHaveBeenCalled();

    component.onEditSortIndex(mockEvent, mockGame, 'game');
    expect(promptSpy).toHaveBeenCalledTimes(2);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it('should render compact table rows and columns when viewMode is compact', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const mockGames: Game[] = [
      {
        id: 'g1',
        stable_id: 1,
        title: 'Super Mario Bros.',
        platform: 'NES',
        platform_id: 1,
        region: 'USA',
        release_date: '1985-09-13',
        ownership_status: 1,
        has_case: 1,
        has_manual: 1,
        retail_price: 2999,
        retail_store: 'VGP',
        image_url: 'https://example.com/mario.jpg',
      } as unknown as Game,
    ];

    const initPromise = component.ngOnInit();
    httpMock.expectOne('/api/games').flush(mockGames);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([
      {
        id: 1,
        name: 'NES',
        display_name: 'Nintendo Entertainment System',
        brand: 'Nintendo',
      },
    ]);
    await initPromise;

    component.viewMode.set('compact');
    fixture.detectChanges();

    const tableContainer = fixture.nativeElement.querySelector(
      '.compact-table-container',
    );
    expect(tableContainer).toBeTruthy();

    const header = tableContainer.querySelector('.compact-table-header');
    expect(header).toBeTruthy();
    expect(header.textContent).toContain('Status');
    expect(header.textContent).toContain('Title');
    expect(header.textContent).toContain('Price');

    const row = tableContainer.querySelector('.compact-table-row');
    expect(row).toBeTruthy();
    expect(row.querySelector('.row-title-text').textContent).toContain(
      'Super Mario Bros.',
    );
    expect(row.querySelector('.col-year').textContent).toContain('1985');
    expect(row.querySelector('.col-region').textContent).toContain('USA');
    expect(row.querySelector('.col-completeness').textContent).toContain(
      'Case',
    );
    expect(row.querySelector('.col-price').textContent).toContain('$29.99');

    // Switch back to grid
    component.viewMode.set('grid');
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelector('.compact-table-container'),
    ).toBeFalsy();
    expect(fixture.nativeElement.querySelector('.grid')).toBeTruthy();
  });

  it('should handle onViewModeChange and persist preference to localStorage', () => {
    component.onViewModeChange('compact');
    expect(component.viewMode()).toBe('compact');
    expect(localStorage.getItem('app_preferred_view_mode')).toBe('compact');
  });

  it('should sort games by release date and bypass platform grouping', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'g1',
        title: 'Mid Game',
        release_date: '2010-05-15',
        platform: 'PS3',
        platform_id: 1,
        ownership_status: 1,
      },
      {
        id: 'g2',
        title: 'Old Game',
        release_date: '1995-10-20',
        platform: 'SNES',
        platform_id: 2,
        ownership_status: 1,
      },
      {
        id: 'g3',
        title: 'New Game',
        release_date: '2023-11-01',
        platform: 'PS5',
        platform_id: 3,
        ownership_status: 1,
      },
      {
        id: 'g4',
        title: 'Undated Game',
        release_date: null,
        platform: 'PC',
        platform_id: 4,
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // Test release_desc (newest first, undated at end)
    component.filters.set({
      ownership: 'all',
      sortBy: 'release_desc',
    });

    const descGames = component.filteredGames();
    expect(descGames.map((g) => g.id)).toEqual(['g3', 'g1', 'g2', 'g4']);

    // Check groupedGames bypasses platform headers into a unified list
    const groupsDesc = component.groupedGames();
    expect(groupsDesc.length).toBe(1);
    expect(groupsDesc[0].platformName).toContain(
      'Ranked by Release Date (Newest First)',
    );
    expect(groupsDesc[0].games.map((g) => g.id)).toEqual([
      'g3',
      'g1',
      'g2',
      'g4',
    ]);

    // Test release_asc (oldest first, undated at end)
    component.filters.set({
      ownership: 'all',
      sortBy: 'release_asc',
    });

    const ascGames = component.filteredGames();
    expect(ascGames.map((g) => g.id)).toEqual(['g2', 'g1', 'g3', 'g4']);

    const groupsAsc = component.groupedGames();
    expect(groupsAsc.length).toBe(1);
    expect(groupsAsc[0].platformName).toContain(
      'Ranked by Release Date (Oldest First)',
    );
    expect(groupsAsc[0].games.map((g) => g.id)).toEqual([
      'g2',
      'g1',
      'g3',
      'g4',
    ]);
  });

  it('should fall back legacy home_region_and_owned query parameters to all', () => {
    const router = TestBed.inject(Router);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);

    (
      component as unknown as {
        applyQueryParams: (qp: Record<string, unknown>) => void;
      }
    ).applyQueryParams({
      ownership: 'home_region_and_owned',
    });

    expect(component.filters().ownership).toBe('all');

    (
      component as unknown as {
        applyQueryParams: (qp: Record<string, unknown>) => void;
      }
    ).applyQueryParams({
      quick_status: 'home_region_and_owned',
    });

    expect(component.filters().ownership).toBe('all');
  });

  it('should apply inbound query parameters and clear them from URL via replaceUrl: true', () => {
    const router = TestBed.inject(Router);
    const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    (
      component as unknown as {
        applyQueryParams: (qp: Record<string, unknown>) => void;
      }
    ).applyQueryParams({
      has_media: '0',
      ownership: '1',
    });

    expect(component.filters().has_media).toBe(0);
    expect(component.filters().ownership).toBe(1);
    expect(navigateSpy).toHaveBeenCalledWith([], {
      relativeTo: expect.anything(),
      queryParams: {},
      replaceUrl: true,
    });
  });

  it('should support cross-language search, ampersand normalization, and metadata_json alternative titles', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'mario-to-wario-sfc',
        title: 'Mario to Wario',
        base_title: 'Mario & Wario',
        platform: 'Super Nintendo Entertainment System / Super Famicom',
        platform_id: 15,
        ownership_status: 1,
        series: 'Mario',
        canonical_series: 'Mario',
        franchises: 'Mario Bros., Wario, Mario',
        rom_name: 'Mario to Wario (Japan) (En).sfc',
        metadata_json: JSON.stringify({
          alternative_names: [
            { name: 'Mario & Wario' },
            { name: 'Mario and Wario' },
          ],
          game_localizations: [{ name: 'マリオとワリオ', region: 3 }],
        }),
      },
      {
        id: 'rockman-x-sfc',
        title: 'Rockman X',
        base_title: 'Mega Man X',
        platform: 'Super Nintendo Entertainment System / Super Famicom',
        platform_id: 15,
        ownership_status: 1,
        series: 'Mega Man',
        canonical_series: 'Mega Man',
        metadata_json: JSON.stringify({
          alternative_names: [{ name: 'Mega Man X' }],
          game_localizations: [{ name: 'ロックマンX', region: 3 }],
        }),
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    // 1. Search English title "Mario & Wario" when localized title is "Mario to Wario"
    component.filters.set({ ownership: 'all', name: 'Mario & Wario' });
    fixture.detectChanges();
    let filtered = component.filteredGames();
    expect(filtered.length).toBe(1);
    expect(filtered[0].id).toBe('mario-to-wario-sfc');

    // 2. Search with "and" instead of "&": "Mario and Wario"
    component.filters.set({ ownership: 'all', name: 'Mario and Wario' });
    fixture.detectChanges();
    filtered = component.filteredGames();
    expect(filtered.length).toBe(1);
    expect(filtered[0].id).toBe('mario-to-wario-sfc');

    // 3. Search Japanese localized text "マリオとワリオ"
    component.filters.set({ ownership: 'all', name: 'マリオとワリオ' });
    fixture.detectChanges();
    filtered = component.filteredGames();
    expect(filtered.length).toBe(1);
    expect(filtered[0].id).toBe('mario-to-wario-sfc');

    // 4. Cross-language series filter: Filter by series "Rockman" matches "Mega Man" game
    component.filters.set({ ownership: 'all', series: 'Rockman' });
    fixture.detectChanges();
    filtered = component.filteredGames();
    expect(filtered.length).toBe(1);
    expect(filtered[0].id).toBe('rockman-x-sfc');

    // 5. Franchise series match: Filter by "Wario" matches Mario to Wario
    component.filters.set({ ownership: 'all', series: 'Wario' });
    fixture.detectChanges();
    filtered = component.filteredGames();
    expect(filtered.length).toBe(1);
    expect(filtered[0].id).toBe('mario-to-wario-sfc');
  });

  it('should not render physical-release-badge in compact table row view', async () => {
    component.currentTab.set('games');
    component.viewMode.set('compact');
    component.filters.set({ ownership: 'all' });
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'verified-game',
        title: 'Verified Cartridge',
        platform: 'Nintendo Entertainment System / Famicom',
        platform_id: 13,
        ownership_status: 1,
        is_source_verified: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;
    fixture.detectChanges();

    const badge = fixture.nativeElement.querySelector(
      '.col-title .physical-release-badge',
    );
    expect(badge).toBeNull();
  });

  it('should sort hardware platforms by launch date and sort undated consoles after dated ones', async () => {
    component.currentTab.set('games');
    component.filters.set({ ownership: 'all' });
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        id: 'switch-game',
        title: 'Switch Release',
        platform: 'Nintendo Switch',
        display_name: 'Nintendo Switch',
        platform_id: 26,
        platform_launch_date: '2017-03-03',
        brand: 'Nintendo',
        ownership_status: 1,
      },
      {
        id: 'undated-hw-game',
        title: 'Undated Console Release',
        platform: 'Future Console',
        display_name: 'Future Console',
        platform_id: 99,
        platform_launch_date: null,
        brand: 'Sony',
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([
      {
        id: 26,
        name: 'Nintendo Switch',
        display_name: 'Nintendo Switch',
        brand: 'Nintendo',
      },
    ]);

    await initPromise;
    fixture.detectChanges();

    const pGroups = component.platformGroups();
    expect(pGroups.map((g) => g.brand)).toEqual(['Nintendo']);
    expect(pGroups[0].platforms.map((p) => p.id)).toEqual([26]);

    const grouped = component.groupedGames();
    expect(grouped.map((g) => g.platformName)).toEqual([
      'Nintendo Switch',
      'Future Console',
    ]);
  });

  it('should omit media badges and ignore has_media filtering on publicly shared collection page or when trackIndividualMedia is off', async () => {
    component.collectionService.setPublicView(true, {
      username: 'alice',
      displayName: 'Alice',
      bio: null,
      homeRegion: 'USA',
    });
    component.currentTab.set('games');
    component.filters.set({ ownership: 'all', has_media: 1 });
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/u/alice/games').flush([
      {
        id: 'media-owned-game',
        title: 'Media Owned Game',
        platform: 'Nintendo Switch',
        display_name: 'Nintendo Switch',
        platform_id: 26,
        ownership_status: 1,
        has_media: 1,
      },
      {
        id: 'missing-media-game',
        title: 'Missing Media Game',
        platform: 'Nintendo Switch',
        display_name: 'Nintendo Switch',
        platform_id: 26,
        ownership_status: 1,
        has_media: 0,
      },
    ]);
    httpMock.expectOne('/api/u/alice/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([
      {
        id: 26,
        name: 'Nintendo Switch',
        display_name: 'Nintendo Switch',
        brand: 'Nintendo',
      },
    ]);

    await initPromise;
    fixture.detectChanges();

    // Both games should be included because has_media filter is ignored in public view
    expect(component.filteredGames().length).toBe(2);

    // Grid view omits media badges and Disc / Cart filter dropdown
    expect(fixture.nativeElement.querySelectorAll('.backup-badge').length).toBe(
      0,
    );
    expect(fixture.nativeElement.querySelector('#filter-has-media')).toBeNull();

    // Compact table view also omits media chips
    component.viewMode.set('compact');
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelectorAll('.compact-disc-chip').length,
    ).toBe(0);
  });

  it('should filter games and toys by retail_available and deals_only, and rank groupedToys by retail_asc / discount_desc', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'game-out-of-print',
        title: 'Retro Out of Print Game',
        platform: 'NES',
        platform_id: 1,
        ownership_status: 0,
        retail_price: null,
        retail_on_sale: 0,
      },
      {
        stable_id: 2,
        id: 'game-in-stock-regular',
        title: 'Fangamer Regular Price Game',
        platform: 'Nintendo Switch',
        platform_id: 26,
        ownership_status: 0,
        retail_price: 3400,
        retail_on_sale: 0,
        retail_store: 'Fangamer',
        retail_url: 'https://www.fangamer.com/products/game',
      },
      {
        stable_id: 3,
        id: 'game-on-sale',
        title: 'VGP Sale Game',
        platform: 'Nintendo Switch',
        platform_id: 26,
        ownership_status: 0,
        retail_price: 1999,
        retail_regular_price: 3999,
        retail_discount_pct: 50,
        retail_on_sale: 1,
        retail_store: 'VGP',
      },
    ]);
    httpMock.expectOne('/api/toys').flush([
      {
        stable_id: 10,
        id: 'toy-retro',
        name: 'Spyro Series 1',
        line: 'Skylanders',
        type: 'Figure',
        series_name: "Spyro's Adventure",
        series_line: 'Skylanders',
        release_date: '2011-10-16',
        ownership_status: 0,
        image_url: '',
        retail_price: null,
        retail_on_sale: 0,
      },
      {
        stable_id: 11,
        id: 'toy-regular-retail',
        name: 'Samus',
        line: 'amiibo',
        type: 'Figure',
        series_name: 'Metroid',
        series_line: 'amiibo',
        release_date: '2021-10-08',
        ownership_status: 0,
        image_url: '',
        retail_price: 2199,
        retail_on_sale: 0,
        retail_store: 'PNP Games',
      },
      {
        stable_id: 12,
        id: 'toy-on-sale',
        name: 'Kirby',
        line: 'amiibo',
        type: 'Figure',
        series_name: 'Kirby',
        series_line: 'amiibo',
        release_date: '2016-06-10',
        ownership_status: 0,
        image_url: '',
        retail_price: 1299,
        retail_regular_price: 2199,
        retail_discount_pct: 41,
        retail_on_sale: 1,
        retail_store: 'VGP',
      },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);

    await initPromise;

    // 1. Games: retail_available includes both regular-price in-stock and on-sale items
    component.filters.set({ ownership: 'all', retail_available: true });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-in-stock-regular',
      'game-on-sale',
    ]);

    // 2. Toys: retail_available includes both regular-price in-stock and on-sale toys
    expect(component.filteredToys().map((t) => t.id)).toEqual([
      'toy-on-sale',
      'toy-regular-retail',
    ]);

    // 3. Toys: deals_only includes only on-sale toys
    component.filters.set({ ownership: 'all', deals_only: true });
    expect(component.filteredToys().map((t) => t.id)).toEqual(['toy-on-sale']);

    // 4. Toys: sortBy retail_asc flattens groupedToys and ranks by lowest price
    component.filters.set({
      ownership: 'all',
      retail_available: true,
      sortBy: 'retail_asc',
    });
    expect(component.groupedToys().length).toBe(1);
    expect(component.groupedToys()[0].lineName).toContain(
      'All Lines (Ranked by Lowest Retail Price)',
    );
    expect(
      component.groupedToys()[0].seriesGroups[0].toys.map((t) => t.id),
    ).toEqual(['toy-on-sale', 'toy-regular-retail']);
  });

  it('shows and hides catalog sync progress banner when background chunked catalog sync runs', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const service = TestBed.inject(CollectionService);

    fixture.detectChanges();
    httpMock.expectOne('/api/games').flush(
      [
        {
          id: 'active-1',
          stable_id: 1,
          title: 'Active Game',
          platform: 'Switch',
          platform_id: 1,
          ownership_status: 1,
        },
      ],
      { headers: { 'X-Catalog-Partial': '1' } },
    );
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);

    await new Promise((resolve) => setTimeout(resolve, 0));
    httpMock.expectOne('/api/catalog/games?manifest=1').flush({
      version: 'v-banner-1',
      timestamp: '2026-11-17T00:05:00Z',
      totalRows: 3,
      chunkSize: 2,
      chunkCount: 1,
      maxStableId: 3,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    httpMock.expectOne('/api/user/collection-overlay?since_stable_id=3').flush({
      version: 'v-banner-1',
      timestamp: '2026-11-17T00:05:00Z',
      maxStableId: 3,
      ugr: [],
      ug: [],
      deltaGames: [],
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const banner = fixture.nativeElement.querySelector(
      '[data-testid="catalog-sync-banner"]',
    ) as HTMLElement | null;
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Syncing full catalog');
    expect(banner?.textContent).toContain('1 / 3');

    httpMock.expectOne('/api/catalog/games?chunk=0&v=v-banner-1').flush([
      {
        id: 'chunk-row-2',
        stable_id: 2,
        title: 'Chunk Two',
        platform: 'Switch',
        platform_id: 1,
        ownership_status: 0,
      },
      {
        id: 'chunk-row-3',
        stable_id: 3,
        title: 'Chunk Three',
        platform: 'Switch',
        platform_id: 1,
        ownership_status: 0,
      },
    ]);

    await service.ensureFullCatalogLoaded();
    fixture.detectChanges();

    const hiddenBanner = fixture.nativeElement.querySelector(
      '[data-testid="catalog-sync-banner"]',
    ) as HTMLElement | null;
    expect(hiddenBanner).toBeNull();
  });

  it('handles Constructor series without TypeError and updates filter pills and views immediately after full catalog load', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush(
      [
        {
          id: 'owned-mario',
          game_id: 'owned-mario',
          stable_id: 1,
          title: 'Super Mario Odyssey',
          canonical_series: 'Mario',
          platform: 'Nintendo Switch',
          platform_id: 1,
          ownership_status: 1,
        },
        {
          id: 'seeking-zelda',
          game_id: 'seeking-zelda',
          stable_id: 2,
          title: 'The Legend of Zelda',
          canonical_series: 'Zelda',
          platform: 'Nintendo Switch',
          platform_id: 1,
          ownership_status: 2,
        },
      ],
      { headers: { 'X-Catalog-Partial': '1' } },
    );
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);
    await initPromise;

    await new Promise((resolve) => setTimeout(resolve, 0));
    httpMock.expectOne('/api/catalog/games?manifest=1').flush({
      version: 'v-constructor-1',
      timestamp: '2026-11-17T00:05:00Z',
      totalRows: 3,
      chunkSize: 3500,
      chunkCount: 1,
      maxStableId: 20666,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    httpMock
      .expectOne('/api/user/collection-overlay?since_stable_id=20666')
      .flush({
        version: 'v-constructor-1',
        timestamp: '2026-11-17T00:05:00Z',
        maxStableId: 20666,
        ugr: [
          {
            release_id: 'owned-mario',
            ownership_status: 1,
            has_media: 0,
            has_case: 0,
            has_manual: 0,
          },
          {
            release_id: 'seeking-zelda',
            ownership_status: 2,
            has_media: 0,
            has_case: 0,
            has_manual: 0,
          },
        ],
        ug: [],
        deltaGames: [],
      });

    await new Promise((resolve) => setTimeout(resolve, 0));
    httpMock.expectOne('/api/catalog/games?chunk=0&v=v-constructor-1').flush([
      {
        id: 'owned-mario',
        game_id: 'owned-mario',
        stable_id: 1,
        title: 'Super Mario Odyssey',
        canonical_series: 'Mario',
        platform: 'Nintendo Switch',
        platform_id: 1,
        ownership_status: 0,
      },
      {
        id: 'seeking-zelda',
        game_id: 'seeking-zelda',
        stable_id: 2,
        title: 'The Legend of Zelda',
        canonical_series: 'Zelda',
        platform: 'Nintendo Switch',
        platform_id: 1,
        ownership_status: 0,
      },
      {
        id: 'constructor-playstation-4',
        game_id: 'constructor-playstation-4',
        stable_id: 20666,
        title: 'Constructor',
        canonical_series: 'Constructor',
        rom_name: 'Constructor (USA).bin',
        platform: 'PlayStation 4',
        platform_id: 34,
        ownership_status: 0,
      },
    ]);

    const service = TestBed.inject(CollectionService);
    await service.ensureFullCatalogLoaded();
    fixture.detectChanges();

    const clickPill = (labelText: string) => {
      const buttons = Array.from(
        fixture.nativeElement.querySelectorAll('.status-pill-btn'),
      ) as HTMLButtonElement[];
      const btn = buttons.find((b) => b.textContent?.trim() === labelText);
      expect(btn).toBeTruthy();
      btn!.click();
      fixture.detectChanges();
    };

    expect(component.filteredGames().map((g) => g.id)).toEqual(['owned-mario']);

    clickPill('All');
    expect(component.filteredGames().length).toBe(3);

    clickPill('Seeking');
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'seeking-zelda',
    ]);

    clickPill('All');
    component.onFiltersChange({ ...component.filters(), name: 'constructor' });
    fixture.detectChanges();
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'constructor-playstation-4',
    ]);

    component.onFiltersChange({ ...component.filters(), name: '' });
    fixture.detectChanges();
    clickPill('Owned');
    expect(component.filteredGames().map((g) => g.id)).toEqual(['owned-mario']);
  });

  it('filters and sorts games and toys by private provenance metadata and computes unique provenance facets', async () => {
    const cs = TestBed.inject(CollectionService);
    const httpMock = TestBed.inject(HttpTestingController);

    cs.setAdminForTesting(true);
    const gamesPayload: Game[] = [
      {
        stable_id: 1,
        id: 'game-ebay-2022',
        game_id: 'game-ebay-2022',
        title: 'Game eBay 2022',
        platform: 'Switch',
        platform_id: 1,
        region: 'USA',
        series: 'Mario',
        canonical_series: 'Mario',
        ownership_status: 1,
        play_status: 1,
        has_media: 1,
        has_case: 1,
        has_manual: 1,
        release_date: '2020-01-01',
      },
      {
        stable_id: 2,
        id: 'game-gift-2020',
        game_id: 'game-gift-2020',
        title: 'Game Gift 2020',
        platform: 'SNES',
        platform_id: 2,
        region: 'USA',
        series: 'Zelda',
        canonical_series: 'Zelda',
        ownership_status: 1,
        play_status: 1,
        has_media: 1,
        has_case: 1,
        has_manual: 1,
        release_date: '1995-01-01',
      },
      {
        stable_id: 3,
        id: 'game-missing-date',
        game_id: 'game-missing-date',
        title: 'Game Undated Local',
        platform: 'SNES',
        platform_id: 2,
        region: 'USA',
        series: 'Zelda',
        canonical_series: 'Zelda',
        ownership_status: 1,
        play_status: 1,
        has_media: 1,
        has_case: 1,
        has_manual: 1,
        release_date: '1994-01-01',
      },
      {
        stable_id: 4,
        id: 'game-no-journal',
        game_id: 'game-no-journal',
        title: 'Game Unrecorded',
        platform: 'SNES',
        platform_id: 2,
        region: 'USA',
        series: 'Metroid',
        canonical_series: 'Metroid',
        ownership_status: 1,
        play_status: 1,
        has_media: 1,
        has_case: 1,
        has_manual: 1,
        release_date: '1994-03-19',
      },
    ];

    const toysPayload: Toy[] = [
      {
        stable_id: 101,
        id: 'toy-target-2021',
        name: 'Toy Target 2021',
        line: 'Amiibo',
        type: 'Figure',
        series_name: 'Mario',
        series_line: 'Mario',
        release_date: '2021-01-01',
        ownership_status: 1,
        region: 'USA',
        image_url: '',
      },
      {
        stable_id: 102,
        id: 'toy-gift-2019',
        name: 'Toy Gift 2019',
        line: 'Amiibo',
        type: 'Figure',
        series_name: 'Zelda',
        series_line: 'Zelda',
        release_date: '2019-01-01',
        ownership_status: 1,
        region: 'USA',
        image_url: '',
      },
      {
        stable_id: 103,
        id: 'toy-no-journal',
        name: 'Toy Unrecorded',
        line: 'Amiibo',
        type: 'Figure',
        series_name: 'Metroid',
        series_line: 'Metroid',
        release_date: '2021-08-01',
        ownership_status: 1,
        region: 'USA',
        image_url: '',
      },
    ];

    const journalEntries: JournalEntry[] = [
      {
        id: 1,
        release_id: 'game-ebay-2022',
        toy_id: null,
        purchase_date: '2022-06-15',
        is_approximate_date: 0,
        price_paid: 45,
        merchant: 'eBay Seller',
        gifted_by: null,
        receipt_url: 'https://example.com/receipt-1',
        notes: null,
      },
      {
        id: 2,
        release_id: 'game-gift-2020',
        toy_id: null,
        purchase_date: '2020-12-25',
        is_approximate_date: 0,
        price_paid: 0,
        merchant: null,
        gifted_by: 'Alex',
        receipt_url: null,
        notes: 'Holiday gift',
      },
      {
        id: 3,
        release_id: 'game-missing-date',
        toy_id: null,
        purchase_date: null,
        is_approximate_date: 0,
        price_paid: 120,
        merchant: 'eBay',
        gifted_by: null,
        receipt_url: null,
        notes: null,
      },
      {
        id: 4,
        release_id: null,
        toy_id: 'toy-target-2021',
        purchase_date: '2021-03-10',
        is_approximate_date: 0,
        price_paid: 15.99,
        merchant: 'Target',
        gifted_by: null,
        receipt_url: 'https://example.com/toy-receipt',
        notes: null,
      },
      {
        id: 5,
        release_id: null,
        toy_id: 'toy-gift-2019',
        purchase_date: '2019-07-04',
        is_approximate_date: 0,
        price_paid: 0,
        merchant: null,
        gifted_by: 'Sam',
        receipt_url: null,
        notes: null,
      },
    ];

    const initPromise = component.ngOnInit();
    httpMock.expectOne('/api/games').flush(gamesPayload);
    httpMock.expectOne('/api/toys').flush(toysPayload);
    httpMock.expectOne('/api/platforms').flush([
      { id: 1, name: 'Switch', brand: 'Nintendo' },
      { id: 2, name: 'SNES', brand: 'Nintendo' },
    ]);
    await initPromise;
    httpMock.expectOne('/api/journal/entries').flush({
      authorized: true,
      entries: journalEntries,
    });
    fixture.detectChanges();

    expect(component.showProvenanceFilters()).toBe(true);
    expect(component.uniqueAcquiredYears()).toEqual([2022, 2020]);
    expect(component.uniqueProvenanceSources()).toEqual([
      'eBay',
      'eBay Seller',
      'Gift (Alex)',
    ]);

    // Status filters on games
    component.onFiltersChange({
      ...component.filters(),
      ownership: 1,
      provenance_status: 'recorded',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-ebay-2022',
      'game-missing-date',
      'game-gift-2020',
    ]);

    component.onFiltersChange({
      ...component.filters(),
      provenance_status: 'missing',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-no-journal',
    ]);

    component.onFiltersChange({
      ...component.filters(),
      provenance_status: 'missing_date',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-no-journal',
      'game-missing-date',
    ]);

    component.onFiltersChange({
      ...component.filters(),
      provenance_status: 'gifted',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-gift-2020',
    ]);

    component.onFiltersChange({
      ...component.filters(),
      provenance_status: 'has_receipt',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-ebay-2022',
    ]);

    // Source fuzzy vs exact
    component.onFiltersChange({
      ...component.filters(),
      provenance_status: 'all',
      provenance_source: 'eBay',
      provenanceSourceExact: false,
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-ebay-2022',
      'game-missing-date',
    ]);

    component.onFiltersChange({
      ...component.filters(),
      provenanceSourceExact: true,
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-missing-date',
    ]);

    // Acquired year & undated
    component.onFiltersChange({
      ...component.filters(),
      provenance_source: '',
      provenanceSourceExact: false,
      acquired_year: 2022,
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-ebay-2022',
    ]);

    component.onFiltersChange({
      ...component.filters(),
      acquired_year: 'undated',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-no-journal',
      'game-missing-date',
    ]);

    // Price paid min/max & acquired_from/to
    component.onFiltersChange({
      ...component.filters(),
      acquired_year: 'all',
      acquired_from: '2020-01-01',
      acquired_to: '2022-12-31',
      price_paid_min: 10,
      price_paid_max: 100,
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-ebay-2022',
    ]);

    // Provenance sorting on games produces flat sort group
    component.onFiltersChange({
      ...component.filters(),
      acquired_from: '',
      acquired_to: '',
      price_paid_min: null,
      price_paid_max: null,
      sortBy: 'price_paid_desc',
    });
    const sortedGameGroups = component.groupedGames();
    expect(sortedGameGroups.length).toBe(1);
    expect(sortedGameGroups[0].platformName).toContain(
      'Sorted by Price Paid (High to Low)',
    );
    expect(sortedGameGroups[0].games.map((g) => g.id)).toEqual([
      'game-missing-date',
      'game-ebay-2022',
      'game-gift-2020',
      'game-no-journal',
    ]);

    component.onFiltersChange({
      ...component.filters(),
      sortBy: 'acquired_asc',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-gift-2020',
      'game-ebay-2022',
      'game-no-journal',
      'game-missing-date',
    ]);

    // Switch to Toys tab and test provenance facets, filtering, and sorting
    component.currentTab.set('toys');
    component.onFiltersChange({
      ...component.filters(),
      ownership: 1,
      sortBy: 'acquired_desc',
    });
    fixture.detectChanges();

    expect(component.uniqueAcquiredYears()).toEqual([2021, 2019]);
    expect(component.uniqueProvenanceSources()).toEqual([
      'Gift (Sam)',
      'Target',
    ]);
    const sortedToyGroups = component.groupedToys();
    expect(sortedToyGroups.length).toBe(1);
    expect(sortedToyGroups[0].lineName).toContain(
      'Sorted by Acquisition Date (Newest First)',
    );
    expect(sortedToyGroups[0].seriesGroups[0].toys.map((t) => t.id)).toEqual([
      'toy-target-2021',
      'toy-gift-2019',
      'toy-no-journal',
    ]);

    component.onFiltersChange({
      ...component.filters(),
      sortBy: 'price_paid_desc',
      provenance_status: 'gifted',
    });
    expect(component.filteredToys().map((t) => t.id)).toEqual([
      'toy-gift-2019',
    ]);
  });

  it('applies provenance deep-link query params when signed in and enforces strict isolation in public/unauth view', async () => {
    const cs = TestBed.inject(CollectionService);
    const router = TestBed.inject(Router);
    const httpMock = TestBed.inject(HttpTestingController);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);

    cs.setAdminForTesting(true);
    const initPromise = component.ngOnInit();
    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'game-1',
        game_id: 'game-1',
        title: 'Game 1',
        platform: 'Switch',
        platform_id: 1,
        region: 'USA',
        ownership_status: 1,
        play_status: 1,
        has_media: 1,
        has_case: 1,
        has_manual: 1,
      },
      {
        stable_id: 2,
        id: 'game-2',
        game_id: 'game-2',
        title: 'Game 2',
        platform: 'Switch',
        platform_id: 1,
        region: 'USA',
        ownership_status: 1,
        play_status: 1,
        has_media: 1,
        has_case: 1,
        has_manual: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);
    await initPromise;
    httpMock.expectOne('/api/journal/entries').flush({
      authorized: true,
      entries: [
        {
          id: 1,
          release_id: 'game-1',
          toy_id: null,
          purchase_date: '2023-04-01',
          is_approximate_date: 0,
          price_paid: 50,
          merchant: 'eBay',
          gifted_by: null,
          receipt_url: null,
          notes: null,
        },
      ],
    });

    const applyQp = (qp: Record<string, unknown>) =>
      (
        component as unknown as {
          applyQueryParams: (qp: Record<string, unknown>) => void;
        }
      ).applyQueryParams(qp);

    applyQp({
      ownership: '1',
      provenance_status: 'all',
      provenance_source: 'eBay',
      provenance_exact: '1',
      acquired_from: '2023-01-01',
      acquired_to: '2023-12-31',
      price_paid_min: '25',
      price_paid_max: '75',
      sort_by: 'price_paid_desc',
    });

    expect(component.filters().provenance_source).toBe('eBay');
    expect(component.filters().provenanceSourceExact).toBe(true);
    expect(component.filters().acquired_from).toBe('2023-01-01');
    expect(component.filters().acquired_to).toBe('2023-12-31');
    expect(component.filters().price_paid_min).toBe(25);
    expect(component.filters().price_paid_max).toBe(75);
    expect(component.filters().sortBy).toBe('price_paid_desc');
    expect(component.compactTableFilters().sortBy).toBe('price_paid_desc');
    expect(component.filteredGames().map((g) => g.id)).toEqual(['game-1']);

    // Switch to public view -> provenance features & sorting are strictly suppressed
    cs.setPublicView(true, null);
    fixture.detectChanges();

    expect(component.showProvenanceFilters()).toBe(false);
    expect(component.effectiveSortBy()).toBe('default');
    expect(component.compactTableFilters().sortBy).toBe('default');
    expect(component.uniqueProvenanceSources()).toEqual([]);
    expect(component.uniqueAcquiredYears()).toEqual([]);
    // Both owned games appear because provenance filters are bypassed in public view
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'game-1',
      'game-2',
    ]);

    // Provenance query params passed while in public view are ignored
    applyQp({
      provenance_status: 'missing',
      provenance_source: 'Secret',
      sort_by: 'acquired_desc',
    });
    expect(component.filters().provenance_status).toBe('all');
    expect(component.filters().provenance_source).toBe('eBay');
    expect(component.filters().sortBy).toBe('price_paid_desc');
    expect(component.effectiveSortBy()).toBe('default');
    expect(component.compactTableFilters().sortBy).toBe('default');
  });

  it('filters games by packaging condition and release decade and applies reset=1 together with drill-down query presets', async () => {
    const cs = TestBed.inject(CollectionService);
    const router = TestBed.inject(Router);
    const httpMock = TestBed.inject(HttpTestingController);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);

    cs.setAdminForTesting(true);
    const initPromise = component.ngOnInit();
    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'cib-80s',
        game_id: 'cib-80s',
        title: 'Super Mario Bros.',
        series: 'Mario',
        canonical_series: 'Mario',
        platform: 'NES',
        platform_id: 1,
        region: 'USA',
        release_date: '1985-09-13',
        ownership_status: 1,
        play_status: 1,
        has_media: 1,
        has_case: 1,
        has_manual: 1,
      },
      {
        stable_id: 2,
        id: 'boxed-90s',
        game_id: 'boxed-90s',
        title: 'Chrono Trigger',
        series: 'Chrono',
        canonical_series: 'Chrono',
        platform: 'SNES',
        platform_id: 2,
        region: 'USA',
        release_date: '1995-03-11',
        ownership_status: 1,
        play_status: 1,
        has_media: 1,
        has_case: 1,
        has_manual: 0,
      },
      {
        stable_id: 3,
        id: 'loose-00s',
        game_id: 'loose-00s',
        title: 'Halo 2',
        series: 'Halo',
        canonical_series: 'Halo',
        platform: 'Xbox',
        platform_id: 3,
        region: 'USA',
        release_date: '2004-11-09',
        ownership_status: 1,
        play_status: 0,
        has_media: 0,
        has_case: 0,
        has_manual: 0,
      },
      {
        stable_id: 4,
        id: 'manual-only-20s',
        game_id: 'manual-only-20s',
        title: 'Switch Indie',
        series: 'Mario',
        canonical_series: 'Mario',
        platform: 'Switch',
        platform_id: 4,
        region: 'USA',
        release_date: '2022-05-01',
        ownership_status: 1,
        play_status: 0,
        has_media: 1,
        has_case: 0,
        has_manual: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([
      {
        stable_id: 10,
        id: 'toy-mario',
        name: 'Mario',
        line: 'Amiibo',
        type: 'Figure',
        series_name: 'Super Mario',
        series_line: 'Super Mario',
        release_date: '2015-03-20',
        ownership_status: 1,
        image_url: '',
      },
      {
        stable_id: 11,
        id: 'toy-spyro',
        name: 'Spyro',
        line: 'Skylanders',
        type: 'Figure',
        series_name: 'Spyro Adventure',
        series_line: 'Spyro Adventure',
        release_date: '2011-10-16',
        ownership_status: 1,
        image_url: '',
      },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);
    await initPromise;
    httpMock.expectOne('/api/journal/entries').flush({
      authorized: true,
      entries: [],
    });

    // Condition filtering
    component.onFiltersChange({ ...component.filters(), condition: 'cib' });
    expect(component.filteredGames().map((g) => g.id)).toEqual(['cib-80s']);

    component.onFiltersChange({
      ...component.filters(),
      condition: 'boxed_only',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual(['boxed-90s']);

    component.onFiltersChange({ ...component.filters(), condition: 'loose' });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'loose-00s',
      'manual-only-20s',
    ]);

    component.onFiltersChange({
      ...component.filters(),
      condition: 'manual_only',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'manual-only-20s',
    ]);

    // Release decade filtering
    component.onFiltersChange({
      ...component.filters(),
      condition: 'all',
      release_decade: '90s',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual(['boxed-90s']);

    component.onFiltersChange({
      ...component.filters(),
      release_decade: '70s_80s',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual(['cib-80s']);

    component.onFiltersChange({
      ...component.filters(),
      release_decade: '20s',
    });
    expect(component.filteredGames().map((g) => g.id)).toEqual([
      'manual-only-20s',
    ]);

    // Apply stale filters first, then trigger reset=1 + drill-down presets
    component.onFiltersChange({
      ...component.filters(),
      platform_id: 2,
      has_media: 1,
      release_decade: '90s',
      series: 'Chrono',
      seriesExact: true,
    });

    const applyQp = (qp: Record<string, unknown>) =>
      (
        component as unknown as {
          applyQueryParams: (qp: Record<string, unknown>) => void;
        }
      ).applyQueryParams(qp);

    applyQp({
      reset: '1',
      ownership: '1',
      condition: 'cib',
      series: 'Mario',
      series_exact: '1',
    });

    expect(component.filters().platform_id).toBeUndefined();
    expect(component.filters().has_media).toBe('all');
    expect(component.filters().release_decade).toBe('all');
    expect(component.filters().condition).toBe('cib');
    expect(component.filters().series).toBe('Mario');
    expect(component.filters().seriesExact).toBe(true);
    expect(component.filteredGames().map((g) => g.id)).toEqual(['cib-80s']);

    // Toy line drill-down with reset=1
    component.currentTab.set('toys');
    applyQp({
      reset: '1',
      ownership: '1',
      line: 'Skylanders',
    });
    expect(component.filters().condition).toBe('all');
    expect(component.filters().series).toBe('');
    expect(component.filters().line).toBe('Skylanders');
    expect(component.filteredToys().map((t) => t.id)).toEqual(['toy-spyro']);
  });

  it('shows collapsible Now Playing & Up Next shelf on Games Owned view and advances play status reactively', async () => {
    const cs = TestBed.inject(CollectionService);
    const httpMock = TestBed.inject(HttpTestingController);
    localStorage.removeItem('collection_active_play_shelf_collapsed');

    cs.setAdminForTesting(true);
    const initPromise = component.ngOnInit();
    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'playing-game',
        game_id: 'playing-game',
        title: 'Metroid Prime',
        platform: 'GameCube',
        platform_id: 1,
        region: 'USA',
        ownership_status: 1,
        play_status: 2,
        has_media: 1,
      },
      {
        stable_id: 2,
        id: 'queued-game',
        game_id: 'queued-game',
        title: 'Paper Mario',
        platform: 'GameCube',
        platform_id: 1,
        region: 'USA',
        ownership_status: 1,
        play_status: 3,
        has_media: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);
    await initPromise;
    httpMock.expectOne('/api/journal/entries').flush({
      authorized: true,
      entries: [],
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="active-play-shelf"]')).toBeTruthy();
    expect(component.activePlayingGames().map((g) => g.id)).toEqual([
      'playing-game',
    ]);
    expect(component.activeQueuedGames().map((g) => g.id)).toEqual([
      'queued-game',
    ]);

    // Advance playing -> played
    const markPlayedBtn = el.querySelector(
      '[data-testid="advance-played-btn"]',
    ) as HTMLButtonElement;
    markPlayedBtn.click();
    const toggleReq = httpMock.expectOne('/api/collection/toggle');
    expect(toggleReq.request.body).toEqual({
      id: 'playing-game',
      type: 'game',
      status: 1,
      field: 'play_status',
    });
    toggleReq.flush({ success: true });
    fixture.detectChanges();

    expect(component.activePlayingGames()).toEqual([]);

    // Clicking Filter Queue filters the grid to Queued games and hides shelf (since play_status !== 'all')
    const filterQueueBtn = el.querySelector(
      '[data-testid="shelf-filter-queued-btn"]',
    ) as HTMLButtonElement;
    filterQueueBtn.click();
    fixture.detectChanges();

    expect(component.filters().play_status).toBe(3);
    expect(component.showActivePlayShelf()).toBe(false);
    expect(el.querySelector('[data-testid="active-play-shelf"]')).toBeNull();
  });

  it('renders platform completion, CIB, and Media Owned micro-pills on Owned Games and guards trackIndividualMedia & public view', async () => {
    const cs = TestBed.inject(CollectionService);
    const httpMock = TestBed.inject(HttpTestingController);

    cs.setCurrentUserForTesting({
      id: 1,
      email: 'admin@example.com',
      username: 'alice',
      role: 'admin',
      isPublic: false,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      trackIndividualMedia: true,
    });
    const initPromise = component.ngOnInit();
    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'gc-1',
        game_id: 'gc-1',
        title: 'Metroid Prime',
        platform: 'GameCube',
        platform_id: 1,
        region: 'USA',
        ownership_status: 1,
        play_status: 1,
        has_case: 1,
        has_manual: 1,
        has_media: 1,
      },
      {
        stable_id: 2,
        id: 'gc-2',
        game_id: 'gc-2',
        title: 'Wind Waker',
        platform: 'GameCube',
        platform_id: 1,
        region: 'USA',
        ownership_status: 1,
        play_status: 0,
        has_case: 1,
        has_manual: 0,
        has_media: 0,
      },
      {
        stable_id: 3,
        id: 'gc-3',
        game_id: 'gc-3',
        title: 'Luigi Mansion',
        platform: 'GameCube',
        platform_id: 1,
        region: 'USA',
        ownership_status: 0,
        play_status: 0,
      },
      {
        stable_id: 4,
        id: 'gc-4',
        game_id: 'gc-4',
        title: 'Metroid Prime 2',
        platform: 'GameCube',
        platform_id: 1,
        region: 'USA',
        ownership_status: 1,
        play_status: 0,
        has_case: 0,
        has_manual: 0,
        has_media: 0,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([
      {
        id: 1,
        name: 'GameCube',
        display_name: 'GameCube',
        brand: 'Nintendo',
        launch_date: '2001-09-14',
        image_url: '',
      },
    ]);
    await initPromise;
    httpMock.expectOne('/api/journal/entries').flush({
      authorized: true,
      entries: [],
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(
      el
        .querySelector('.platform-badge')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('3 / 4 (75%)');
    expect(
      el
        .querySelector('[data-testid="platform-cib-pill"]')
        ?.textContent?.trim(),
    ).toBe('1 CIB');
    expect(
      el
        .querySelector('[data-testid="platform-media-pill"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('1/3 Media Owned');

    // Partial catalog hides X / Y (%) and falls back to N Items
    vi.spyOn(cs, 'catalogIsPartial').mockReturnValue(true);
    component.onFiltersChange({ ...component.filters(), regions: ['USA'] });
    fixture.detectChanges();
    expect(
      el
        .querySelector('.platform-badge')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('3 Items');

    // Disabling trackIndividualMedia hides Media Owned micro-pill
    cs.setCurrentUserForTesting({
      id: 1,
      email: 'admin@example.com',
      username: 'alice',
      role: 'admin',
      isPublic: false,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      trackIndividualMedia: false,
    });
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="platform-media-pill"]')).toBeNull();

    // Public view also hides Media Owned micro-pill even if trackIndividualMedia is true
    cs.setCurrentUserForTesting({
      id: 1,
      email: 'admin@example.com',
      username: 'alice',
      role: 'admin',
      isPublic: false,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      trackIndividualMedia: true,
    });
    cs.setPublicView(true, {
      username: 'alice',
      displayName: 'Alice',
      bio: null,
      homeRegion: 'USA',
    });
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="platform-media-pill"]')).toBeNull();
  });

  it('renders toy line and series completion badges when unowned catalog entries exist', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();
    httpMock.expectOne('/api/games').flush([]);
    httpMock.expectOne('/api/toys').flush([
      {
        stable_id: 101,
        id: 'toy-1',
        name: 'Mario',
        line: 'Amiibo',
        type: 'Figure',
        series_name: 'Smash Bros',
        series_line: 'Amiibo',
        ownership_status: 1,
      },
      {
        stable_id: 102,
        id: 'toy-2',
        name: 'Link',
        line: 'Amiibo',
        type: 'Figure',
        series_name: 'Smash Bros',
        series_line: 'Amiibo',
        ownership_status: 1,
      },
      {
        stable_id: 103,
        id: 'toy-3',
        name: 'Samus',
        line: 'Amiibo',
        type: 'Figure',
        series_name: 'Smash Bros',
        series_line: 'Amiibo',
        ownership_status: 0,
      },
      {
        stable_id: 104,
        id: 'toy-4',
        name: 'Guardian',
        line: 'Amiibo',
        type: 'Figure',
        series_name: 'Zelda',
        series_line: 'Amiibo',
        ownership_status: 1,
      },
      {
        stable_id: 105,
        id: 'toy-5',
        name: 'Fox McCloud',
        line: 'Starlink',
        type: 'Figure',
        series_name: 'Star Fox',
        series_line: 'Starlink',
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/platforms').flush([]);
    await initPromise;
    component.currentTab.set('toys');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const lineBadges = Array.from(el.querySelectorAll('.platform-badge')).map(
      (n) => n.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(lineBadges).toEqual(['3 / 4 (75%)', '1 / 1 (100%)']);
    const seriesBadges = Array.from(el.querySelectorAll('.series-badge')).map(
      (n) => n.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(seriesBadges).toContain('2 / 3 (67%)');
    expect(seriesBadges).toContain('1 / 1 (100%)');

    // Non-Owned filter keeps N Items format rather than N / N (100%)
    component.onFiltersChange({ ...component.filters(), ownership: 'all' });
    fixture.detectChanges();
    const allLineBadges = Array.from(
      el.querySelectorAll('.platform-badge'),
    ).map((n) => n.textContent?.replace(/\s+/g, ' ').trim());
    expect(allLineBadges).toEqual(['4 Items', '1 Items']);
  });

  it('renders filtered spend/value summary strip in personal view and hides it in public view', async () => {
    const cs = TestBed.inject(CollectionService);
    const httpMock = TestBed.inject(HttpTestingController);

    cs.setAdminForTesting(true);
    const initPromise = component.ngOnInit();
    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'alpha-game',
        game_id: 'alpha-game',
        title: 'Alpha Quest',
        platform: 'Switch',
        platform_id: 1,
        region: 'USA',
        ownership_status: 1,
        play_status: 1,
        has_case: 1,
        has_manual: 1,
        has_media: 1,
      },
      {
        stable_id: 2,
        id: 'beta-game',
        game_id: 'beta-game',
        title: 'Beta Racer',
        platform: 'Switch',
        platform_id: 1,
        region: 'USA',
        ownership_status: 1,
        play_status: 0,
        has_case: 0,
        has_manual: 0,
        has_media: 0,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);
    await initPromise;
    httpMock.expectOne('/api/journal/entries').flush({
      authorized: true,
      entries: [
        {
          id: 1,
          release_id: 'alpha-game',
          toy_id: null,
          purchase_date: '2024-01-01',
          is_approximate_date: 0,
          price_paid: 50,
          merchant: 'Local Store',
          gifted_by: null,
          receipt_url: null,
          notes: null,
        },
        {
          id: 2,
          release_id: 'beta-game',
          toy_id: null,
          purchase_date: '2024-02-01',
          is_approximate_date: 0,
          price_paid: 20,
          merchant: 'eBay',
          gifted_by: null,
          receipt_url: null,
          notes: null,
        },
      ],
    });

    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 3600_000).toISOString();
    const syncPromise = cs.syncCachedMarketPrices(false);
    httpMock.expectOne('/api/prices/cached').flush({
      configured: true,
      prices: {
        'game:alpha-game': {
          item_type: 'game',
          item_id: 'alpha-game',
          loose_cents: 6000,
          cib_cents: 8000,
          new_cents: null,
          loose_sample_size: 3,
          cib_sample_size: 4,
          new_sample_size: 0,
          confidence: 'high',
          source: 'ebay_browse',
          fetched_at: nowIso,
          expires_at: expIso,
          query_used: 'Alpha Quest Switch',
          sample_listings: { loose: [], cib: [], new: [] },
        },
        'game:beta-game': {
          item_type: 'game',
          item_id: 'beta-game',
          loose_cents: 1500,
          cib_cents: 2500,
          new_cents: null,
          loose_sample_size: 3,
          cib_sample_size: 2,
          new_sample_size: 0,
          confidence: 'medium',
          source: 'ebay_browse',
          fetched_at: nowIso,
          expires_at: expIso,
          query_used: 'Beta Racer Switch',
          sample_listings: { loose: [], cib: [], new: [] },
        },
      },
    });
    await syncPromise;
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const strip = el.querySelector(
      '[data-testid="filtered-financial-summary"]',
    );
    expect(strip).toBeTruthy();
    expect(strip?.textContent).toContain('2 shown');
    expect(strip?.textContent).toContain('$70.00');
    expect(strip?.textContent).toContain('$95.00');
    expect(strip?.textContent).toContain('+$25.00');

    // Narrow filter updates financial strip to filtered subset
    component.onFiltersChange({ ...component.filters(), name: 'Alpha' });
    fixture.detectChanges();
    const updatedStrip = el.querySelector(
      '[data-testid="filtered-financial-summary"]',
    );
    expect(updatedStrip?.textContent).toContain('1 shown');
    expect(updatedStrip?.textContent).toContain('$50.00');
    expect(updatedStrip?.textContent).toContain('$80.00');
    expect(updatedStrip?.textContent).toContain('+$30.00');

    // Public view never renders filtered financial strip
    cs.setPublicView(true, {
      username: 'alice',
      displayName: 'Alice',
      bio: null,
      homeRegion: 'USA',
    });
    fixture.detectChanges();
    expect(
      el.querySelector('[data-testid="filtered-financial-summary"]'),
    ).toBeNull();
  });

  it('parses ?ids= notification deeplinks into a flat title-sorted view with platform badges and dismissible filter', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const initPromise = component.ngOnInit();

    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 30,
        id: 'zeta-snes',
        game_id: 'zeta-snes',
        title: 'Zeta Quest',
        canonical_series: 'Alpha Series',
        platform: 'Super Nintendo Entertainment System',
        display_name: 'SNES',
        platform_id: 15,
        platform_launch_date: '1990-11-21',
        brand: 'Nintendo',
        region: 'USA',
        ownership_status: 2,
      },
      {
        stable_id: 10,
        id: 'beta-ps2',
        game_id: 'beta-ps2',
        title: 'Beta Chronicles',
        canonical_series: 'Zebra Series',
        platform: 'PlayStation 2',
        display_name: 'PS2',
        platform_id: 30,
        platform_launch_date: '2000-03-04',
        brand: 'Sony',
        region: 'USA',
        ownership_status: 0,
      },
      {
        stable_id: 20,
        id: 'alpha-switch',
        game_id: 'alpha-switch',
        title: 'Alpha Odyssey',
        canonical_series: 'Mid Series',
        platform: 'Nintendo Switch',
        display_name: 'Switch',
        platform_id: 26,
        platform_launch_date: '2017-03-03',
        brand: 'Nintendo',
        region: 'USA',
        ownership_status: 1,
      },
      {
        stable_id: 99,
        id: 'unmatched-game',
        game_id: 'unmatched-game',
        title: 'Excluded Title',
        platform: 'Nintendo Switch',
        display_name: 'Switch',
        platform_id: 26,
        platform_launch_date: '2017-03-03',
        brand: 'Nintendo',
        ownership_status: 1,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([]);
    await initPromise;

    (
      component as unknown as {
        applyQueryParams: (qp: Record<string, unknown>) => void;
      }
    ).applyQueryParams({
      reset: '1',
      ownership: 'all',
      ids: '30,10,20',
    });
    fixture.detectChanges();

    // Flat ungrouped alphabetical by title (Alpha -> Beta -> Zeta, NOT grouped by console or series)
    expect(component.groupedGames().length).toBe(1);
    expect(component.groupedGames()[0].platformName).toBe('Notification Items');
    expect(component.groupedGames()[0].isFlatSort).toBe(true);
    expect(component.filteredGames().map((g) => g.title)).toEqual([
      'Alpha Odyssey',
      'Beta Chronicles',
      'Zeta Quest',
    ]);

    const el = fixture.nativeElement as HTMLElement;
    const clearChip = el.querySelector(
      '#filter-clear-ids',
    ) as HTMLButtonElement | null;
    expect(clearChip).not.toBeNull();
    expect(clearChip?.textContent).toContain('Notification Items (3)');

    // GameCard receives [showPlatform]="true" in grid view and CompactTable renders col-platform in compact view
    component.viewMode.set('grid');
    fixture.detectChanges();
    const cardText = el.querySelector('.grid')?.textContent || '';
    expect(cardText).toContain('Switch');
    expect(cardText).toContain('PS2');
    expect(cardText).toContain('SNES');

    component.viewMode.set('compact');
    fixture.detectChanges();
    const compactCols = Array.from(
      el.querySelectorAll('app-compact-table .col-platform'),
    ).map((n) => n.textContent?.trim());
    expect(compactCols).toContain('Platform');
    expect(compactCols).toContain('Switch');
    expect(compactCols).toContain('PS2');
    expect(compactCols).toContain('SNES');

    // Dismissing chip clears ids filter and restores console grouping
    clearChip!.click();
    fixture.detectChanges();
    expect(component.filters().ids).toEqual([]);
    expect(component.groupedGames().length).toBe(3);
  });

  it('hides Seeking/Unowned games on user-ignored platforms while preserving Owned, Ordered, PrioritySeeking, ?ids, and explicit ?platform_id', async () => {
    const cs = TestBed.inject(CollectionService);
    const httpMock = TestBed.inject(HttpTestingController);
    cs.setCurrentUserForTesting({
      id: 1,
      username: 'alice',
      role: 'admin',
      isPublic: false,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      ignoredPlatformIds: [35],
    });

    const initPromise = component.ngOnInit();
    httpMock.expectOne('/api/games').flush([
      {
        stable_id: 1,
        id: 'switch-seeking',
        game_id: 'switch-seeking',
        title: 'Switch Seeking',
        platform: 'Nintendo Switch',
        display_name: 'Switch',
        platform_id: 26,
        brand: 'Nintendo',
        ownership_status: OwnershipStatus.Seeking,
      },
      {
        stable_id: 2,
        id: 'ps5-seeking',
        game_id: 'ps5-seeking',
        title: 'PS5 Seeking',
        platform: 'PlayStation 5',
        display_name: 'PS5',
        platform_id: 35,
        brand: 'Sony',
        ownership_status: OwnershipStatus.Seeking,
      },
      {
        stable_id: 3,
        id: 'ps5-owned',
        game_id: 'ps5-owned',
        title: 'PS5 Owned',
        platform: 'PlayStation 5',
        display_name: 'PS5',
        platform_id: 35,
        brand: 'Sony',
        ownership_status: OwnershipStatus.Owned,
      },
      {
        stable_id: 4,
        id: 'ps5-ordered',
        game_id: 'ps5-ordered',
        title: 'PS5 Ordered',
        platform: 'PlayStation 5',
        display_name: 'PS5',
        platform_id: 35,
        brand: 'Sony',
        ownership_status: OwnershipStatus.Ordered,
      },
      {
        stable_id: 5,
        id: 'ps5-priority',
        game_id: 'ps5-priority',
        title: 'PS5 Priority',
        platform: 'PlayStation 5',
        display_name: 'PS5',
        platform_id: 35,
        brand: 'Sony',
        ownership_status: OwnershipStatus.PrioritySeeking,
      },
    ]);
    httpMock.expectOne('/api/toys').flush([]);
    httpMock.expectOne('/api/platforms').flush([
      {
        id: 26,
        name: 'Nintendo Switch',
        display_name: 'Switch',
        brand: 'Nintendo',
      },
      {
        id: 35,
        name: 'PlayStation 5',
        display_name: 'PS5',
        brand: 'Sony',
      },
      {
        id: 55,
        name: 'Evercade',
        display_name: 'Evercade',
        brand: 'Other',
      },
    ]);
    await initPromise;

    // 1. Default view hides Seeking (2) on ignored platform 35 while preserving Owned (1), Ordered (3), PrioritySeeking (4)
    component.filters.set({ ownership: 'all' });
    fixture.detectChanges();
    expect(
      component
        .filteredGames()
        .map((g) => g.title)
        .sort(),
    ).toEqual(['PS5 Ordered', 'PS5 Owned', 'PS5 Priority', 'Switch Seeking']);

    // 2. Explicit ?platform_id=35 shows all titles on ignored platform 35
    component.filters.set({ ownership: 'all', platform_id: 35 });
    fixture.detectChanges();
    expect(component.filteredGames().map((g) => g.title)).toContain(
      'PS5 Seeking',
    );

    // 3. Explicit ?ids= deeplink shows Seeking items even on ignored platform 35
    component.filters.set({ ownership: 'all', ids: ['2'] });
    fixture.detectChanges();
    expect(component.filteredGames().map((g) => g.title)).toEqual([
      'PS5 Seeking',
    ]);

    // 4. Platform dropdown hides empty ignored platforms unless owned/ordered/priority
    cs.setCurrentUserForTesting({
      id: 1,
      username: 'alice',
      role: 'admin',
      isPublic: false,
      homeRegion: 'USA',
      displayName: 'Alice',
      bio: null,
      ignoredPlatformIds: [55],
    });
    component.filters.set({ ownership: 'all' });
    fixture.detectChanges();
    const dropdownPlatformIds = component
      .platformGroups()
      .flatMap((grp) => grp.platforms.map((p) => p.id));
    expect(dropdownPlatformIds).toContain(26);
    expect(dropdownPlatformIds).toContain(35);
    expect(dropdownPlatformIds).not.toContain(55);
  });
});
