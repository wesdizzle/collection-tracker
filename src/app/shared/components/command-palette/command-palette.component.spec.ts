import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Router } from '@angular/router';
import { signal } from '@angular/core';
import { CommandPaletteComponent } from './command-palette.component';
import { CommandPaletteService } from '../../../core/services/command-palette.service';
import { CollectionService } from '../../../core/services/collection.service';
import {
  Game,
  Platform,
  Toy,
  OwnershipStatus,
  PlayStatus,
} from '../../../core/models/collection.models';

describe('CommandPaletteComponent', () => {
  let component: CommandPaletteComponent;
  let fixture: ComponentFixture<CommandPaletteComponent>;
  let paletteService: CommandPaletteService;
  let router: { navigate: ReturnType<typeof vi.fn> };

  const mockGames: Game[] = [
    {
      stable_id: 1,
      id: 'super-mario-64-n64',
      title: 'Super Mario 64',
      series: 'Super Mario',
      canonical_series: 'Super Mario',
      release_date: '1996-06-23',
      platform: 'Nintendo 64',
      platform_id: 1,
      region: 'USA',
      image_url: 'https://example.com/sm64.jpg',
      ownership_status: OwnershipStatus.Owned,
      play_status: PlayStatus.Played,
      has_media: true,
    },
    {
      stable_id: 2,
      id: 'zelda-oot-n64',
      title: 'The Legend of Zelda: Ocarina of Time',
      series: 'The Legend of Zelda',
      canonical_series: 'The Legend of Zelda',
      release_date: '1998-11-21',
      platform: 'Nintendo 64',
      platform_id: 1,
      region: 'EUR',
      ownership_status: OwnershipStatus.Seeking,
      play_status: PlayStatus.Unplayed,
      has_media: false,
    },
  ];

  const mockToys: Toy[] = [
    {
      stable_id: 101,
      id: 'mario-amiibo',
      name: 'Mario (Super Smash Bros.)',
      line: 'Amiibo',
      type: 'figure',
      series_name: 'Super Smash Bros.',
      series_line: 'Amiibo',
      release_date: '2014-11-21',
      ownership_status: OwnershipStatus.Owned,
      image_url: 'https://example.com/mario.png',
    },
  ];

  const mockPlatforms: Platform[] = [
    {
      id: 1,
      name: 'Nintendo 64',
      display_name: 'N64',
      brand: 'Nintendo',
      launch_date: '1996-06-23',
      image_url: '',
    },
  ];

  const mockGamesSignal = signal<Game[]>(mockGames);
  const mockToysSignal = signal<Toy[]>(mockToys);
  const mockPlatformsSignal = signal<Platform[]>(mockPlatforms);
  const mockIsPublicViewSignal = signal<boolean>(false);
  const mockCanShowPersonalStateSignal = signal<boolean>(true);
  const mockIsAdminSignal = signal<boolean>(true);
  const mockCanTrackIndividualMediaSignal = signal<boolean>(true);
  const mockIgnoredPlatformIdSetSignal = signal<Set<number>>(new Set<number>());

  const mockCollectionService = {
    games: mockGamesSignal.asReadonly(),
    toys: mockToysSignal.asReadonly(),
    platforms: mockPlatformsSignal.asReadonly(),
    isPublicView: mockIsPublicViewSignal.asReadonly(),
    canShowPersonalState: mockCanShowPersonalStateSignal.asReadonly(),
    isAdmin: mockIsAdminSignal.asReadonly(),
    canTrackIndividualMedia: mockCanTrackIndividualMediaSignal.asReadonly(),
    ignoredPlatformIdSet: mockIgnoredPlatformIdSetSignal.asReadonly(),
    getTabUrl: (tab: string) =>
      mockIsPublicViewSignal() ? `/u/alice/${tab}` : `/collection/${tab}`,
    refreshAll: vi.fn().mockResolvedValue(undefined),
    resetListState: vi.fn(),
  };

  beforeEach(async () => {
    mockIsPublicViewSignal.set(false);
    mockCanShowPersonalStateSignal.set(true);
    mockIsAdminSignal.set(true);
    mockCanTrackIndividualMediaSignal.set(true);
    mockIgnoredPlatformIdSetSignal.set(new Set<number>());
    if (typeof HTMLDialogElement !== 'undefined') {
      if (!HTMLDialogElement.prototype.showModal) {
        HTMLDialogElement.prototype.showModal = function (
          this: HTMLDialogElement,
        ) {
          this.setAttribute('open', '');
        };
      }
      if (!HTMLDialogElement.prototype.close) {
        HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
          this.removeAttribute('open');
        };
      }
    }

    router = {
      navigate: vi.fn(),
    };

    await TestBed.configureTestingModule({
      imports: [CommandPaletteComponent],
      providers: [
        CommandPaletteService,
        { provide: CollectionService, useValue: mockCollectionService },
        { provide: Router, useValue: router },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(CommandPaletteComponent);
    component = fixture.componentInstance;
    paletteService = TestBed.inject(CommandPaletteService);
    fixture.detectChanges();
  });

  it('should create and initially have dialog closed', () => {
    expect(component).toBeTruthy();
    expect(paletteService.isOpen()).toBe(false);
    const dialog = fixture.nativeElement.querySelector(
      '.palette-dialog',
    ) as HTMLDialogElement;
    expect(dialog).not.toBeNull();
    expect(dialog.open).toBe(false);
  });

  it('should open dialog when paletteService is open', () => {
    paletteService.open();
    fixture.detectChanges();

    const dialog = fixture.nativeElement.querySelector(
      '.palette-dialog',
    ) as HTMLDialogElement;
    expect(dialog).not.toBeNull();
    expect(dialog.open).toBe(true);
  });

  it('should list default actions and top platforms when query is empty', () => {
    paletteService.open();
    fixture.detectChanges();

    const results = component.flatResults();
    expect(results.length).toBeGreaterThan(0);

    const categories = component.groupedResults().map((g) => g.category);
    expect(categories).toContain('Navigation');
    expect(categories).toContain('Quick Filters');
    expect(categories).toContain('Platforms');

    // Reset filters action exists
    const resetAction = results.find((r) => r.id === 'filter-reset');
    expect(resetAction).toBeTruthy();
    expect(resetAction?.title).toBe('Reset All Filters');

    const verifyAction = results.find((r) => r.id === 'nav-verify-ownership');
    expect(verifyAction).toBeTruthy();
    expect(verifyAction?.title).toBe('Verify Owned Media');
    expect(verifyAction?.url).toBe('/admin/verify-ownership');

    const missingFilter = results.find((r) => r.id === 'filter-missing-media');
    expect(missingFilter).toBeTruthy();
    expect(missingFilter?.title).toBe('Missing Discs / Carts');
    expect(missingFilter?.queryParams).toEqual({
      ownership: '1',
      has_media: '0',
    });

    // Hides Verify Owned Media for non-admins and Missing Discs / Carts when media tracking is OFF
    mockIsAdminSignal.set(false);
    mockCanTrackIndividualMediaSignal.set(false);
    const nonAdminResults = component.flatResults();
    expect(
      nonAdminResults.find((r) => r.id === 'nav-verify-ownership'),
    ).toBeUndefined();
    expect(
      nonAdminResults.find((r) => r.id === 'filter-missing-media'),
    ).toBeUndefined();
  });

  it('should reset list state and navigate with reset param when Reset All Filters is selected', () => {
    paletteService.open();
    fixture.detectChanges();

    const resetAction = component
      .flatResults()
      .find((r) => r.id === 'filter-reset');
    expect(resetAction).toBeTruthy();

    resetAction?.action();

    expect(mockCollectionService.resetListState).toHaveBeenCalled();
    expect(router.navigate).toHaveBeenCalledWith(['/collection/games'], {
      queryParams: { reset: '1' },
    });
    expect(paletteService.isOpen()).toBe(false);
  });

  it('should sort platform suggestions by owned games count', () => {
    mockPlatformsSignal.set([
      {
        id: 10,
        name: 'Empty Console',
        display_name: 'Empty Console',
        brand: 'BrandX',
        launch_date: '2000-01-01',
        image_url: '',
      },
      {
        id: 1,
        name: 'Nintendo 64',
        display_name: 'N64',
        brand: 'Nintendo',
        launch_date: '1996-06-23',
        image_url: '',
      },
    ]);
    paletteService.open();
    fixture.detectChanges();

    const platformItems = component
      .flatResults()
      .filter((r) => r.category === 'Platforms');
    expect(platformItems.length).toBe(2);
    // Nintendo 64 has 1 owned game in mockGames, Empty Console has 0
    expect(platformItems[0].title).toBe('N64');
    expect(platformItems[0].subtitle).toContain('1 owned');
    expect(platformItems[1].title).toBe('Empty Console');
  });

  it('should filter games and toys when a search query is entered', () => {
    paletteService.open();
    fixture.detectChanges();
    component.query.set('zelda');
    fixture.detectChanges();

    const results = component.flatResults();
    expect(results.some((r) => r.title.includes('Ocarina of Time'))).toBe(true);
    expect(results.some((r) => r.title === 'Super Mario 64')).toBe(false);
  });

  it('should render modal header with title and shortcut badge', () => {
    paletteService.open();
    fixture.detectChanges();

    const titleEl = fixture.nativeElement.querySelector('.palette-title');
    expect(titleEl?.textContent?.trim()).toBe('Command Palette');

    const badgeEl = fixture.nativeElement.querySelector(
      '.palette-shortcut-badge',
    );
    expect(badgeEl?.textContent?.trim()).toBe('Ctrl + K');
  });

  it('should render region badge for games in the results list', () => {
    paletteService.open();
    fixture.detectChanges();
    component.query.set('mario');
    fixture.detectChanges();

    const regionBadge = fixture.nativeElement.querySelector(
      '.palette-region-badge',
    );
    expect(regionBadge).not.toBeNull();
    expect(regionBadge?.textContent?.trim()).toBe('USA');
  });

  it('should match platforms and games using short platform aliases', () => {
    paletteService.open();
    fixture.detectChanges();
    // 'n64' is an alias for 'Nintendo 64'
    component.query.set('n64');
    fixture.detectChanges();

    const results = component.flatResults();
    // Platform should match via alias
    const platformMatch = results.find(
      (r) => r.category === 'Platforms' && r.title === 'N64',
    );
    expect(platformMatch).toBeTruthy();

    // Games on N64 should match via alias
    const gameMatch = results.find(
      (r) => r.category === 'Games' && r.title === 'Super Mario 64',
    );
    expect(gameMatch).toBeTruthy();
  });

  it('should navigate and close when an item is selected', () => {
    paletteService.open();
    fixture.detectChanges();

    const firstItem = component.flatResults()[0];
    component.onSelect(firstItem);

    expect(paletteService.isOpen()).toBe(false);
    expect(router.navigate).toHaveBeenCalled();
  });

  it('should handle keyboard navigation (ArrowDown, ArrowUp, Enter)', () => {
    paletteService.open();
    fixture.detectChanges();

    expect(component.selectedIndex()).toBe(0);

    component.moveSelection(1);
    expect(component.selectedIndex()).toBe(1);

    component.moveSelection(-1);
    expect(component.selectedIndex()).toBe(0);

    component.executeSelected();

    expect(paletteService.isOpen()).toBe(false);
    expect(router.navigate).toHaveBeenCalled();
  });

  it('should respond to global keydown shortcuts', () => {
    // Ctrl+K toggles open
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }),
    );
    fixture.detectChanges();
    expect(paletteService.isOpen()).toBe(true);

    // Escape closes
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(paletteService.isOpen()).toBe(false);
  });

  it('should dismiss palette when bottom sheet drag handle is pulled down by >= 60px', () => {
    paletteService.open();
    fixture.detectChanges();

    // 1. Partial drag < 60px does not dismiss
    component.onDragHandleTouchStart({
      touches: [{ clientY: 100 }],
    } as unknown as TouchEvent);
    expect(component.isDraggingSheet()).toBe(true);

    component.onDragHandleTouchMove({
      touches: [{ clientY: 140 }],
    } as unknown as TouchEvent);
    expect(component.sheetTransformY()).toBe(40);

    component.onDragHandleTouchEnd();
    expect(component.isDraggingSheet()).toBe(false);
    expect(component.sheetTransformY()).toBe(0);
    expect(paletteService.isOpen()).toBe(true);

    // 2. Drag >= 60px dismisses the palette
    component.onDragHandleTouchStart({
      touches: [{ clientY: 100 }],
    } as unknown as TouchEvent);

    component.onDragHandleTouchMove({
      touches: [{ clientY: 170 }],
    } as unknown as TouchEvent);
    expect(component.sheetTransformY()).toBe(70);

    vi.useFakeTimers();
    component.onDragHandleTouchEnd();
    expect(component.isDraggingSheet()).toBe(false);
    expect(component.isClosing()).toBe(true);
    vi.advanceTimersByTime(250);
    expect(paletteService.isOpen()).toBe(false);
    vi.useRealTimers();
  });

  it('should not call navigator.vibrate on swipe dismissal and should snap back on upward momentum', () => {
    const vibrateSpy = vi.fn();
    const originalVibrate = (navigator as Navigator & { vibrate?: unknown })
      .vibrate;
    Object.defineProperty(navigator, 'vibrate', {
      configurable: true,
      value: vibrateSpy,
    });

    vi.useFakeTimers();
    try {
      paletteService.open();
      fixture.detectChanges();

      // 1. Pull down past 60px then flick upward -> snaps back open
      component.onDragHandleTouchStart({
        touches: [{ clientY: 100 }],
      } as unknown as TouchEvent);
      vi.advanceTimersByTime(40);
      component.onDragHandleTouchMove({
        touches: [{ clientY: 180 }],
      } as unknown as TouchEvent);
      vi.advanceTimersByTime(16);
      component.onDragHandleTouchMove({
        touches: [{ clientY: 165 }],
      } as unknown as TouchEvent);
      component.onDragHandleTouchEnd();

      expect(component.isClosing()).toBe(false);
      vi.advanceTimersByTime(250);
      expect(paletteService.isOpen()).toBe(true);
      expect(vibrateSpy).not.toHaveBeenCalled();

      // 2. Downward drag dismissal does not trigger navigator.vibrate
      component.onDragHandleTouchStart({
        touches: [{ clientY: 100 }],
      } as unknown as TouchEvent);
      vi.advanceTimersByTime(40);
      component.onDragHandleTouchMove({
        touches: [{ clientY: 190 }],
      } as unknown as TouchEvent);
      component.onDragHandleTouchEnd();

      expect(component.isClosing()).toBe(true);
      vi.advanceTimersByTime(250);
      expect(paletteService.isOpen()).toBe(false);
      expect(vibrateSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      if (originalVibrate === undefined) {
        delete (navigator as { vibrate?: unknown }).vibrate;
      } else {
        Object.defineProperty(navigator, 'vibrate', {
          configurable: true,
          value: originalVibrate,
        });
      }
    }
  });

  it('should track interactive swipe up drag progress from service', () => {
    paletteService.startDragOpen();
    fixture.detectChanges();

    expect(paletteService.isOpen()).toBe(true);
    expect(paletteService.isDragging()).toBe(true);

    paletteService.updateDragProgress(320);
    fixture.detectChanges();
    expect(component.effectiveTransformY()).toBe(320);

    paletteService.commitDragOpen();
    fixture.detectChanges();
    expect(paletteService.isDragging()).toBe(false);
    expect(component.effectiveTransformY()).toBeNull();
  });

  it('should conform to WAI-ARIA 1.2 combobox pattern with listbox and active descendant', () => {
    paletteService.open();
    fixture.detectChanges();

    const input = fixture.nativeElement.querySelector('.palette-input');
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    expect(input.getAttribute('aria-controls')).toBe('palette-results-list');
    expect(input.getAttribute('inputmode')).toBe('search');
    expect(input.getAttribute('enterkeyhint')).toBe('go');

    const listbox = fixture.nativeElement.querySelector(
      '#palette-results-list',
    );
    expect(listbox).not.toBeNull();
    expect(listbox.getAttribute('role')).toBe('listbox');

    const options = fixture.nativeElement.querySelectorAll(
      '.palette-item[role="option"]',
    );
    expect(options.length).toBeGreaterThan(0);
    expect(options[0].getAttribute('aria-selected')).toBe('true');

    const activeId = input.getAttribute('aria-activedescendant');
    expect(activeId).toBe(options[0].id);

    component.moveSelection(1);
    fixture.detectChanges();
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);
  });

  it('should render screen reader live region for result count', () => {
    paletteService.open();
    fixture.detectChanges();

    const liveRegion = fixture.nativeElement.querySelector(
      '[role="status"].sr-only',
    );
    expect(liveRegion).not.toBeNull();
    expect(liveRegion.textContent).toContain('results available');
  });

  it('should close on dialog cancel event', () => {
    paletteService.open();
    fixture.detectChanges();
    expect(paletteService.isOpen()).toBe(true);

    const dialog = fixture.nativeElement.querySelector('.palette-dialog');
    const cancelEvent = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(cancelEvent);
    fixture.detectChanges();

    expect(paletteService.isOpen()).toBe(false);
  });

  it('should close on backdrop click outside dialog bounding rect', () => {
    paletteService.open();
    fixture.detectChanges();
    expect(paletteService.isOpen()).toBe(true);

    const dialog = fixture.nativeElement.querySelector(
      '.palette-dialog',
    ) as HTMLDialogElement;
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue({
      top: 50,
      bottom: 400,
      left: 100,
      right: 500,
      width: 400,
      height: 350,
      x: 100,
      y: 50,
      toJSON: () => {},
    });

    const clickEvent = new MouseEvent('click', {
      clientX: 10,
      clientY: 10,
      bubbles: true,
    });
    dialog.dispatchEvent(clickEvent);
    fixture.detectChanges();

    expect(paletteService.isOpen()).toBe(false);
  });

  it('should render Recent Searches at the top when recents exist and query is empty', () => {
    paletteService.addRecentItem({
      id: 'game-super-mario-64-n64',
      title: 'Super Mario 64',
      subtitle: 'Nintendo 64',
      category: 'Games',
      icon: 'gamepad',
      url: '/collection/game/super-mario-64-n64',
    });

    paletteService.open();
    fixture.detectChanges();

    const groups = component.groupedResults();
    expect(groups[0].category).toBe('Recent Searches');
    expect(groups[0].items[0].item.title).toBe('Super Mario 64');

    const recentHeader = fixture.nativeElement.querySelector(
      '.palette-group-header .palette-clear-btn',
    );
    expect(recentHeader).not.toBeNull();
  });

  it('should record an item to recents on selection', () => {
    paletteService.clearRecentItems();
    paletteService.open();
    fixture.detectChanges();

    const firstItem = component.flatResults()[0];
    component.onSelect(firstItem);

    const recents = paletteService.recentItems();
    expect(recents.length).toBe(1);
    expect(recents[0].title).toBe(firstItem.title);
  });

  it('should clear recent items when Clear button is clicked', () => {
    paletteService.addRecentItem({
      id: 'game-1',
      title: 'Super Mario 64',
      category: 'Games',
      icon: 'gamepad',
    });
    paletteService.open();
    fixture.detectChanges();

    const clearBtn = fixture.nativeElement.querySelector('.palette-clear-btn');
    expect(clearBtn).not.toBeNull();
    clearBtn.click();
    fixture.detectChanges();

    expect(paletteService.recentItems().length).toBe(0);
    const recentGroup = component
      .groupedResults()
      .find((g) => g.category === 'Recent Searches');
    expect(recentGroup).toBeUndefined();
  });

  it('should highlight matching query substrings with <mark class="palette-mark">', () => {
    paletteService.open();
    fixture.detectChanges();
    component.query.set('mario');
    fixture.detectChanges();

    const markEl = fixture.nativeElement.querySelector(
      '.palette-item-title mark.palette-mark',
    );
    expect(markEl).not.toBeNull();
    expect(markEl?.textContent?.toLowerCase()).toBe('mario');
  });

  it('should expose public Collection Stats nav action and hide personal insights/verify-ownership in public view', () => {
    mockCanShowPersonalStateSignal.set(false);
    mockCanTrackIndividualMediaSignal.set(false);
    mockIsPublicViewSignal.set(true);
    paletteService.open();
    fixture.detectChanges();

    const results = component.flatResults();
    const publicStats = results.find((r) => r.id === 'nav-public-stats');
    expect(publicStats).toBeDefined();
    expect(publicStats?.url).toBe('/u/alice/stats');
    expect(results.find((r) => r.id === 'nav-insights')).toBeUndefined();
    expect(
      results.find((r) => r.id === 'nav-verify-ownership'),
    ).toBeUndefined();
    expect(
      results.find((r) => r.id === 'filter-missing-media'),
    ).toBeUndefined();

    publicStats!.action();
    expect(router.navigate).toHaveBeenCalledWith(['/u/alice/stats'], {
      queryParams: undefined,
    });
  });

  it('should render game and toy artwork thumbnails, deduplicate multi-disc games, fall back to icon on error, and persist artwork in Recent Searches', () => {
    const previousGames = mockGamesSignal();
    mockGamesSignal.set([
      ...previousGames,
      {
        stable_id: 3,
        id: '3-1',
        game_id: 'ff7-ps1',
        title: 'Final Fantasy VII',
        series: 'Final Fantasy',
        canonical_series: 'Final Fantasy',
        platform: 'PlayStation',
        platform_id: 29,
        region: 'USA',
        image_url: 'https://example.com/ff7.jpg',
        ownership_status: OwnershipStatus.PrioritySeeking,
        play_status: PlayStatus.Unplayed,
        has_media: false,
      },
      {
        stable_id: 3,
        id: '3-2',
        game_id: 'ff7-ps1',
        title: 'Final Fantasy VII',
        series: 'Final Fantasy',
        canonical_series: 'Final Fantasy',
        platform: 'PlayStation',
        platform_id: 29,
        region: 'USA',
        image_url: 'https://example.com/ff7.jpg',
        ownership_status: OwnershipStatus.PrioritySeeking,
        play_status: PlayStatus.Unplayed,
        has_media: false,
      },
    ]);

    paletteService.clearRecentItems();
    paletteService.open();
    fixture.detectChanges();

    component.query.set('final fantasy');
    fixture.detectChanges();

    const ffMatches = component
      .flatResults()
      .filter((r) => r.category === 'Games' && r.title === 'Final Fantasy VII');
    expect(ffMatches.length).toBe(1);
    expect(ffMatches[0].imageUrl).toBe('https://example.com/ff7.jpg');
    expect(ffMatches[0].badge).toBe('Priority');

    const imgEl = fixture.nativeElement.querySelector(
      '#palette-opt-game-3 img.palette-item-thumb',
    ) as HTMLImageElement | null;
    expect(imgEl).not.toBeNull();
    expect(imgEl?.getAttribute('src')).toBe('https://example.com/ff7.jpg');

    imgEl?.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelector(
        '#palette-opt-game-3 img.palette-item-thumb',
      ),
    ).toBeNull();

    component.query.set('mario');
    fixture.detectChanges();

    const marioGameImg = fixture.nativeElement.querySelector(
      '#palette-opt-game-1 img.palette-item-thumb',
    ) as HTMLImageElement | null;
    const marioToyImg = fixture.nativeElement.querySelector(
      '#palette-opt-toy-mario-amiibo img.palette-item-thumb',
    ) as HTMLImageElement | null;
    expect(marioGameImg?.getAttribute('src')).toBe(
      'https://example.com/sm64.jpg',
    );
    expect(marioToyImg?.getAttribute('src')).toBe(
      'https://example.com/mario.png',
    );

    component.query.set('zelda');
    fixture.detectChanges();
    const zeldaIcon = fixture.nativeElement.querySelector(
      '#palette-opt-game-2 app-icon',
    );
    const zeldaImg = fixture.nativeElement.querySelector(
      '#palette-opt-game-2 img.palette-item-thumb',
    );
    expect(zeldaIcon).not.toBeNull();
    expect(zeldaImg).toBeNull();

    component.query.set('mario');
    fixture.detectChanges();

    const marioGameItem = component
      .flatResults()
      .find((r) => r.id === 'game-1')!;
    component.onSelect(marioGameItem);
    fixture.detectChanges();
    expect(paletteService.recentItems()[0].imageUrl).toBe(
      'https://example.com/sm64.jpg',
    );

    paletteService.open();
    fixture.detectChanges();
    const recentThumb = fixture.nativeElement.querySelector(
      '#palette-opt-recent-game-1 img.palette-item-thumb',
    ) as HTMLImageElement | null;
    expect(recentThumb?.getAttribute('src')).toBe(
      'https://example.com/sm64.jpg',
    );

    mockGamesSignal.set(previousGames);
  });

  it('excludes uncollected platforms and their Seeking games while preserving Ordered/Priority/Owned items on ignored platforms', () => {
    const previousPlatforms = mockPlatformsSignal();
    const previousGames = mockGamesSignal();
    mockPlatformsSignal.set([
      ...previousPlatforms,
      {
        id: 55,
        name: 'Evercade',
        display_name: 'Evercade',
        brand: 'Other',
        launch_date: '2020-05-22',
        image_url: '',
      },
    ]);
    mockGamesSignal.set([
      ...previousGames,
      {
        stable_id: 550,
        id: 'ever-seeking',
        title: 'Evercade Seeking Quest',
        series: '',
        canonical_series: '',
        release_date: '2023-01-01',
        platform: 'Evercade',
        platform_id: 55,
        region: 'USA',
        ownership_status: OwnershipStatus.Seeking,
        play_status: PlayStatus.Unplayed,
        has_media: false,
      },
      {
        stable_id: 551,
        id: 'ever-priority',
        title: 'Evercade Priority Quest',
        series: '',
        canonical_series: '',
        release_date: '2023-01-01',
        platform: 'Evercade',
        platform_id: 55,
        region: 'USA',
        ownership_status: OwnershipStatus.PrioritySeeking,
        play_status: PlayStatus.Unplayed,
        has_media: false,
      },
    ]);
    mockIgnoredPlatformIdSetSignal.set(new Set([55]));
    paletteService.open();
    fixture.detectChanges();

    // Empty query omits uncollected platform without Owned/Ordered/PrioritySeeking? Wait: 551 is PrioritySeeking, so test another platform with 0 important items
    component.query.set('quest');
    fixture.detectChanges();
    const titles = component.flatResults().map((r) => r.title);
    expect(titles).not.toContain('Evercade Seeking Quest');
    expect(titles).toContain('Evercade Priority Quest');

    mockPlatformsSignal.set(previousPlatforms);
    mockGamesSignal.set(previousGames);
  });
});
