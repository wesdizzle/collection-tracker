import {
  ChangeDetectionStrategy,
  Component,
  inject,
  signal,
  computed,
  effect,
  HostListener,
  ViewChild,
  ElementRef,
  DestroyRef,
  AfterViewInit,
} from '@angular/core';
import { Router } from '@angular/router';
import {
  BottomSheetDragController,
  canAnimateKitDialogExit,
} from '@wesdizzle/app-kit/angular';
import { CommandPaletteService } from '../../../core/services/command-palette.service';
import { CollectionService } from '../../../core/services/collection.service';
import { getMediaIconName } from '../../../core/models/collection.models';
import { IconComponent } from '../icon/icon.component';
import { IconName } from '../icon/icon.catalog';
import { HighlightTokensPipe } from '../../pipes/highlight-tokens.pipe';

export interface CommandPaletteItem {
  id: string;
  title: string;
  subtitle?: string;
  region?: string;
  imageUrl?: string;
  category:
    | 'Recent Searches'
    | 'Navigation'
    | 'Quick Filters'
    | 'Platforms'
    | 'Games'
    | 'Toys';
  icon: IconName;
  badge?: string;
  action: () => void;
  url?: string;
  queryParams?: Record<string, string | number>;
  isResetAction?: boolean;
}

export const PLATFORM_NAME_TO_ALIASES: Record<string, string[]> = {
  PlayStation: ['ps1', 'psx', 'psone'],
  'PlayStation 2': ['ps2'],
  'PlayStation 3': ['ps3'],
  'PlayStation 4': ['ps4'],
  'PlayStation 5': ['ps5'],
  'PlayStation Portable': ['psp'],
  'PlayStation Vita': ['psv', 'vita'],
  'Super Nintendo Entertainment System': ['snes', 'super nintendo', 'sfc'],
  'Super Nintendo Entertainment System / Super Famicom': [
    'snes',
    'super nintendo',
    'sfc',
    'super famicom',
  ],
  'Nintendo Entertainment System': ['nes', 'famicom'],
  'Nintendo Entertainment System / Famicom': ['nes', 'famicom'],
  'Nintendo 64': ['n64'],
  'Nintendo 64DD': ['64dd', 'n64dd'],
  'Famicom Disk System': ['fds'],
  'Game Boy': ['gb'],
  'Game Boy Color': ['gbc'],
  'Game Boy Advance': ['gba'],
  'Nintendo DS': ['nds', 'ds'],
  'Nintendo 3DS': ['3ds'],
  'Nintendo GameCube': ['ngc', 'gcn', 'gamecube'],
  'Nintendo Wii': ['wii'],
  'Nintendo Wii U': ['wiiu', 'wii u'],
  'Nintendo Switch': ['switch', 'nsw'],
  'Sega Genesis': ['gen', 'genesis', 'md', 'mega drive'],
  'Genesis / Mega Drive': [
    'gen',
    'genesis',
    'md',
    'mega drive',
    'sega genesis',
  ],
  'Sega Master System': ['sms', 'master system'],
  'Sega Game Gear': ['gg', 'game gear'],
  'Sega Saturn': ['saturn'],
  'Sega Dreamcast': ['dc', 'dreamcast'],
  'Sega CD': ['segacd', 'mega cd', 'mcd'],
  'Sega CD / Mega-CD': ['segacd', 'mega cd', 'mcd', 'mega-cd', 'sega cd'],
  'Sega 32X': ['32x'],
  'TurboGrafx-16': ['tg16', 'pce', 'pc engine'],
  'TurboGrafx-16 / PC Engine': ['tg16', 'pce', 'pc engine', 'turbografx'],
  'TurboGrafx-CD': ['pcecd', 'turbografx-cd'],
  'TurboGrafx CD / PC Engine CD': [
    'tgcd',
    'pcecd',
    'turbografx-cd',
    'pc engine cd',
    'turbografx cd',
  ],
  Xbox: ['xbox', 'ogx'],
  'Xbox 360': ['x360', '360'],
  'Xbox One': ['xone', 'xbone'],
  'Xbox Series X/S': ['xsx', 'xss', 'series x', 'series s'],
  WonderSwan: ['ws', 'bandai wonderswan'],
  'WonderSwan Color': ['wsc', 'swancrystal', 'bandai wonderswan color'],
  'Pokémon mini': ['pokemon mini', 'poke mini'],
  Evercade: ['blaze evercade'],
  'Amiga CD32': ['cd32'],
  'Magnavox Odyssey 2': ['odyssey 2', 'odyssey2', 'videopac', 'g7000'],
  Vectrex: ['gce vectrex'],
  'SG-1000': ['sg1000', 'sega sg-1000'],
  'PC-FX': ['pcfx', 'nec pc-fx'],
  'Fairchild Channel F': ['channel f'],
  'Bally Astrocade': ['astrocade'],
  'Emerson Arcadia 2001': ['arcadia', 'arcadia 2001'],
  'Watara Supervision': ['supervision'],
  'Commodore CDTV': ['cdtv'],
  'Bandai Playdia': ['playdia'],
  'Super Cassette Vision': ['scv', 'epoch'],
  'Apple Bandai Pippin': ['pippin', 'apple pippin'],
  'Mega Duck': ['mega duck', 'cougar boy'],
  Gizmondo: ['tiger gizmondo'],
  'VM Labs Nuon': ['nuon'],
  'Casio Loopy': ['loopy'],
};

export interface CommandPaletteGroup {
  category: string;
  items: Array<{ item: CommandPaletteItem; flatIndex: number }>;
}

@Component({
  selector: 'app-command-palette',
  standalone: true,
  imports: [IconComponent, HighlightTokensPipe],
  templateUrl: './command-palette.component.html',
  styleUrl: './command-palette.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CommandPaletteComponent implements AfterViewInit {
  public paletteService = inject(CommandPaletteService);
  private collectionService = inject(CollectionService);
  private router = inject(Router);
  private destroyRef = inject(DestroyRef);

  @ViewChild('dialogEl') dialogRef?: ElementRef<HTMLDialogElement>;
  @ViewChild('searchInput') searchInput?: ElementRef<HTMLInputElement>;
  @ViewChild('resultsContainer') resultsContainer?: ElementRef<HTMLDivElement>;

  public query = signal('');
  public selectedIndex = signal(0);
  public brokenImageIds = signal<ReadonlySet<string>>(new Set());
  private wasOpen = false;

  public isEntering = signal(false);
  public isClosing = signal(false);
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  public readonly sheetDrag = new BottomSheetDragController(59);
  public readonly sheetTransformY = this.sheetDrag.effectiveTransformY;
  public readonly isDraggingSheet = this.sheetDrag.isDragging;

  public readonly effectiveTransformY = computed<number | null>(() => {
    if (this.isClosing()) {
      return null;
    }
    if (this.isDraggingSheet()) {
      return this.sheetTransformY();
    }
    if (
      this.paletteService.isDragging() &&
      this.paletteService.dragTranslateY() !== null
    ) {
      return this.paletteService.dragTranslateY();
    }
    return null;
  });

  public readonly activeOptionId = computed<string | null>(() => {
    const flat = this.flatResults();
    const idx = this.selectedIndex();
    if (flat.length === 0 || idx < 0 || idx >= flat.length) {
      return null;
    }
    return `palette-opt-${flat[idx].id}`;
  });

  constructor() {
    effect(() => {
      const open = this.paletteService.isOpen();
      const dragging = this.paletteService.isDragging();
      if (open && !this.wasOpen) {
        this.wasOpen = true;
        this.query.set('');
        this.selectedIndex.set(0);
        this.brokenImageIds.set(new Set());
        this.isClosing.set(false);
        if (this.collectionService.games().length === 0) {
          this.collectionService.refreshAll();
        }
        if (typeof document !== 'undefined') {
          document.body.style.overflow = 'hidden';
        }
        this.openDialog();

        if (!dragging) {
          this.isEntering.set(true);
          setTimeout(() => {
            this.isEntering.set(false);
          }, 280);
          setTimeout(() => {
            this.searchInput?.nativeElement.focus();
          }, 50);
        }
      } else if (open && this.wasOpen && !dragging) {
        setTimeout(() => {
          this.searchInput?.nativeElement.focus();
        }, 50);
      } else if (!open && this.wasOpen) {
        this.wasOpen = false;
        this.isClosing.set(false);
        this.isEntering.set(false);
        if (typeof document !== 'undefined') {
          document.body.style.overflow = '';
        }
        this.closeDialog();
      }
    });

    this.destroyRef.onDestroy(() => {
      if (this.closeTimer !== null) {
        clearTimeout(this.closeTimer);
        this.closeTimer = null;
      }
      if (typeof document !== 'undefined') {
        document.body.style.overflow = '';
      }
    });
  }

  public ngAfterViewInit(): void {
    if (this.paletteService.isOpen()) {
      this.openDialog();
    }
  }

  private openDialog(): void {
    const dialog = this.dialogRef?.nativeElement;
    if (!dialog) return;
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        try {
          dialog.showModal();
        } catch {
          dialog.setAttribute('open', '');
        }
      } else {
        dialog.setAttribute('open', '');
      }
    }
  }

  private closeDialog(): void {
    const dialog = this.dialogRef?.nativeElement;
    if (!dialog) return;
    if (dialog.open) {
      if (typeof dialog.close === 'function') {
        try {
          dialog.close();
        } catch {
          dialog.removeAttribute('open');
        }
      } else {
        dialog.removeAttribute('open');
      }
    }
  }

  public requestDismiss(): void {
    if (this.isClosing()) return;
    if (canAnimateKitDialogExit(this.dialogRef?.nativeElement)) {
      this.isClosing.set(true);
      this.closeTimer = setTimeout(() => {
        this.closeTimer = null;
        this.paletteService.close();
        this.isClosing.set(false);
        this.sheetDrag.reset();
      }, 200);
      return;
    }
    this.paletteService.close();
  }

  public onDialogClick(event: MouseEvent): void {
    const dialog = this.dialogRef?.nativeElement;
    if (!dialog) return;
    const rect = dialog.getBoundingClientRect();
    const isInDialog =
      rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!isInDialog) {
      this.requestDismiss();
    }
  }

  public onDialogCancel(event: Event): void {
    event.preventDefault();
    this.requestDismiss();
  }

  private getGamesTabUrl(): string {
    return this.collectionService.getTabUrl?.('games') ?? '/collection/games';
  }

  private getToysTabUrl(): string {
    return this.collectionService.getTabUrl?.('toys') ?? '/collection/toys';
  }

  private isPersonalView(): boolean {
    return this.collectionService.canShowPersonalState?.() ?? true;
  }

  private canTrackMedia(): boolean {
    return this.collectionService.canTrackIndividualMedia?.() ?? false;
  }

  private isAdminUser(): boolean {
    return this.collectionService.isAdmin?.() ?? false;
  }

  private get navigationActions(): CommandPaletteItem[] {
    const gamesUrl = this.getGamesTabUrl();
    const toysUrl = this.getToysTabUrl();
    const items: CommandPaletteItem[] = [
      {
        id: 'nav-games',
        title: 'Games Catalog',
        subtitle: 'Browse all video games',
        category: 'Navigation',
        icon: 'gamepad',
        url: gamesUrl,
        action: () => this.navigate(gamesUrl),
      },
      {
        id: 'nav-toys',
        title: 'Toys & Figures',
        subtitle: 'Browse Amiibo and collectibles',
        category: 'Navigation',
        icon: 'figure-toy',
        url: toysUrl,
        action: () => this.navigate(toysUrl),
      },
    ];
    if (this.isPersonalView()) {
      items.push({
        id: 'nav-insights',
        title: 'Collection Insights',
        subtitle: 'Stats, era decade breakdown, & completion graphs',
        category: 'Navigation',
        icon: 'flame',
        url: '/collection/insights',
        action: () => this.navigate('/collection/insights'),
      });
      if (this.isAdminUser()) {
        items.push(
          {
            id: 'nav-admin',
            title: 'Admin Center',
            subtitle:
              'Inspect autonomous pipeline health, D1 quota, and cron logs',
            category: 'Navigation',
            icon: 'compass',
            url: '/admin',
            action: () => this.navigate('/admin'),
          },
          {
            id: 'nav-verify-ownership',
            title: 'Verify Owned Media',
            subtitle:
              'Match local filenames against catalog releases & audit disc/cart ownership',
            category: 'Navigation',
            icon: 'disc',
            url: '/admin/verify-ownership',
            action: () => this.navigate('/admin/verify-ownership'),
          },
        );
      }
    } else if (this.collectionService.isPublicView?.()) {
      const statsUrl = this.collectionService.getTabUrl?.('stats') ?? '/';
      items.push({
        id: 'nav-public-stats',
        title: 'Collection Stats',
        subtitle: 'View public library stats & catalog completion',
        category: 'Navigation',
        icon: 'chart',
        url: statsUrl,
        action: () => this.navigate(statsUrl),
      });
    }
    return items;
  }

  private get filterActions(): CommandPaletteItem[] {
    const gamesUrl = this.getGamesTabUrl();
    const items: CommandPaletteItem[] = [
      {
        id: 'filter-reset',
        title: 'Reset All Filters',
        subtitle: 'Clear all active filters and return to default owned view',
        category: 'Quick Filters',
        icon: 'refresh',
        isResetAction: true,
        action: () => this.resetAllFilters(),
      },
    ];
    if (this.isPersonalView()) {
      items.push(
        {
          id: 'filter-deals',
          title: 'Unowned Deals',
          subtitle: 'Games currently on sale or below retail price',
          category: 'Quick Filters',
          icon: 'coins',
          url: gamesUrl,
          queryParams: {
            deals_only: 'true',
            ownership: '0',
          },
          action: () =>
            this.navigate(gamesUrl, {
              deals_only: 'true',
              ownership: '0',
            }),
        },
        {
          id: 'filter-backlog',
          title: 'Backlog Queue',
          subtitle: 'Games queued up to play next',
          category: 'Quick Filters',
          icon: 'list-queued',
          url: gamesUrl,
          queryParams: { play_status: '3' },
          action: () => this.navigate(gamesUrl, { play_status: '3' }),
        },
        {
          id: 'filter-playing',
          title: 'Currently Playing',
          subtitle: 'Active playthroughs',
          category: 'Quick Filters',
          icon: 'play',
          url: gamesUrl,
          queryParams: { play_status: '2' },
          action: () => this.navigate(gamesUrl, { play_status: '2' }),
        },
        {
          id: 'filter-priority-seeking',
          title: 'Priority Seeking',
          subtitle: 'High-priority target games',
          category: 'Quick Filters',
          icon: 'seeking',
          url: gamesUrl,
          queryParams: { ownership: '4' },
          action: () => this.navigate(gamesUrl, { ownership: '4' }),
        },
        {
          id: 'filter-seeking',
          title: 'Seeking Wishlist',
          subtitle: 'Games marked as seeking',
          category: 'Quick Filters',
          icon: 'wishlist',
          url: gamesUrl,
          queryParams: { ownership: '2' },
          action: () => this.navigate(gamesUrl, { ownership: '2' }),
        },
      );
      if (this.canTrackMedia()) {
        items.push({
          id: 'filter-missing-media',
          title: 'Missing Discs / Carts',
          subtitle: 'Owned games not yet marked as having physical media',
          category: 'Quick Filters',
          icon: 'missing-dump',
          url: gamesUrl,
          queryParams: { ownership: '1', has_media: '0' },
          action: () =>
            this.navigate(gamesUrl, { ownership: '1', has_media: '0' }),
        });
      }
    }
    return items;
  }

  public readonly flatResults = computed<CommandPaletteItem[]>(() => {
    const rawQuery = this.query().trim().toLowerCase();
    const platforms = this.collectionService.platforms();
    const games = this.collectionService.games();
    const ignoredPlatIds = this.collectionService.ignoredPlatformIdSet?.();

    const ownedCountsByPlatform = new Map<number, number>();
    const importantCountsByPlatform = new Map<number, number>();
    for (const g of games) {
      if (g.platform_id != null) {
        if (g.ownership_status === 1) {
          ownedCountsByPlatform.set(
            g.platform_id,
            (ownedCountsByPlatform.get(g.platform_id) || 0) + 1,
          );
        }
        if (
          g.ownership_status === 1 ||
          g.ownership_status === 3 ||
          g.ownership_status === 4
        ) {
          importantCountsByPlatform.set(
            g.platform_id,
            (importantCountsByPlatform.get(g.platform_id) || 0) + 1,
          );
        }
      }
    }
    const visiblePlatforms = platforms.filter((p) => {
      if (
        ignoredPlatIds &&
        ignoredPlatIds.size > 0 &&
        ignoredPlatIds.has(p.id)
      ) {
        return (importantCountsByPlatform.get(p.id) || 0) > 0;
      }
      return true;
    });

    if (!rawQuery) {
      const recentItems: CommandPaletteItem[] = this.paletteService
        .recentItems()
        .map((r) => ({
          id: `recent-${r.id}`,
          title: r.title,
          subtitle: r.subtitle,
          region: r.region,
          imageUrl: r.imageUrl,
          category: 'Recent Searches' as const,
          icon: r.icon,
          badge: r.badge,
          url: r.url,
          queryParams: r.queryParams,
          isResetAction: r.isResetAction,
          action: () => {
            if (r.isResetAction) {
              this.resetAllFilters();
            } else if (r.url) {
              this.navigate(r.url, r.queryParams);
            }
          },
        }));

      const sortedPlatforms = [...visiblePlatforms].sort((a, b) => {
        const countA = ownedCountsByPlatform.get(a.id) || 0;
        const countB = ownedCountsByPlatform.get(b.id) || 0;
        if (countB !== countA) return countB - countA;
        return (a.display_name || a.name).localeCompare(
          b.display_name || b.name,
        );
      });

      const topPlatforms: CommandPaletteItem[] = sortedPlatforms
        .slice(0, 8)
        .map((p) => {
          const count = ownedCountsByPlatform.get(p.id) || 0;
          return {
            id: `platform-${p.id}`,
            title: p.display_name || p.name,
            subtitle: `${p.brand} platform${count > 0 ? ` • ${count} owned` : ''}`,
            category: 'Platforms',
            icon: 'gamepad' as IconName,
            url: this.getGamesTabUrl(),
            queryParams: { platform_id: p.id },
            action: () =>
              this.navigate(this.getGamesTabUrl(), { platform_id: p.id }),
          };
        });

      return [
        ...recentItems,
        ...this.navigationActions,
        ...this.filterActions,
        ...topPlatforms,
      ];
    }

    // Safe regex boundary: tokenizes command palette search input on whitespace boundaries.
    const tokens = rawQuery.split(/\s+/).filter(Boolean);
    const matchesTokens = (text: string) => {
      const lower = text.toLowerCase();
      return tokens.every((token) => lower.includes(token));
    };

    const matchingNav = this.navigationActions.filter(
      (a) =>
        matchesTokens(a.title) || (a.subtitle && matchesTokens(a.subtitle)),
    );

    const matchingFilters = this.filterActions.filter(
      (f) =>
        matchesTokens(f.title) || (f.subtitle && matchesTokens(f.subtitle)),
    );

    const matchingPlatforms: CommandPaletteItem[] = visiblePlatforms
      .filter((p) => {
        const aliases = Object.prototype.hasOwnProperty.call(
          PLATFORM_NAME_TO_ALIASES,
          p.name,
        )
          ? PLATFORM_NAME_TO_ALIASES[p.name]
          : [];
        const platformSearchText = [
          p.name,
          p.display_name || '',
          p.brand || '',
          ...aliases,
        ]
          .join(' ')
          .toLowerCase();
        return tokens.every((token) => platformSearchText.includes(token));
      })
      .sort((a, b) => {
        const countA = ownedCountsByPlatform.get(a.id) || 0;
        const countB = ownedCountsByPlatform.get(b.id) || 0;
        return countB - countA;
      })
      .slice(0, 6)
      .map((p) => {
        const count = ownedCountsByPlatform.get(p.id) || 0;
        return {
          id: `platform-${p.id}`,
          title: p.display_name || p.name,
          subtitle: `${p.brand} platform${count > 0 ? ` • ${count} owned` : ''}`,
          category: 'Platforms',
          icon: 'gamepad' as IconName,
          url: this.getGamesTabUrl(),
          queryParams: { platform_id: p.id },
          action: () =>
            this.navigate(this.getGamesTabUrl(), { platform_id: p.id }),
        };
      });

    const showPersonal = this.isPersonalView();
    const canTrackMedia = this.canTrackMedia();
    const getOwnershipBadge = (status?: number): string | undefined => {
      if (!showPersonal) return undefined;
      switch (status) {
        case 1:
          return 'Owned';
        case 3:
          return 'Ordered';
        case 4:
          return 'Priority';
        case 2:
          return 'Seeking';
        default:
          return undefined;
      }
    };
    const ownershipRank = (status?: number): number => {
      switch (status) {
        case 1:
          return 4;
        case 3:
          return 3;
        case 4:
          return 2;
        case 2:
          return 1;
        default:
          return 0;
      }
    };

    const dedupedMatchedGames = new Map<string, (typeof games)[number]>();
    for (const g of games) {
      if (
        ignoredPlatIds &&
        ignoredPlatIds.size > 0 &&
        g.ownership_status !== 1 &&
        g.ownership_status !== 3 &&
        g.ownership_status !== 4 &&
        ignoredPlatIds.has(g.platform_id)
      ) {
        continue;
      }
      const aliases =
        g.platform &&
        Object.prototype.hasOwnProperty.call(
          PLATFORM_NAME_TO_ALIASES,
          g.platform,
        )
          ? PLATFORM_NAME_TO_ALIASES[g.platform]
          : [];
      const gameSearchText = [
        g.title,
        g.series || '',
        g.canonical_series || '',
        g.platform || '',
        g.region || '',
        ...aliases,
      ]
        .join(' ')
        .toLowerCase();
      if (!tokens.every((token) => gameSearchText.includes(token))) {
        continue;
      }
      const entityKey =
        g.stable_id != null ? String(g.stable_id) : String(g.game_id || g.id);
      const prev = dedupedMatchedGames.get(entityKey);
      if (!prev) {
        dedupedMatchedGames.set(entityKey, g);
      } else {
        const nextRank = ownershipRank(g.ownership_status);
        const prevRank = ownershipRank(prev.ownership_status);
        if (
          nextRank > prevRank ||
          (nextRank === prevRank && !prev.image_url && Boolean(g.image_url))
        ) {
          dedupedMatchedGames.set(entityKey, g);
        }
      }
    }

    const matchingGames: CommandPaletteItem[] = Array.from(
      dedupedMatchedGames.values(),
    )
      .slice(0, 15)
      .map((g) => ({
        id: `game-${g.stable_id ?? g.id}`,
        title: g.title,
        subtitle: `${g.platform || ''}${g.series ? ' • ' + g.series : ''}`,
        region: g.region || undefined,
        imageUrl: g.image_url || undefined,
        category: 'Games',
        icon: getMediaIconName(
          g.display_name || g.platform,
          canTrackMedia ? g.has_media : false,
        ) as IconName,
        badge: getOwnershipBadge(g.ownership_status),
        url: `/game/${g.stable_id ?? g.id}`,
        action: () => this.navigate(`/game/${g.stable_id ?? g.id}`),
      }));

    const toys = this.collectionService.toys();
    const matchingToys: CommandPaletteItem[] = toys
      .filter(
        (t) =>
          matchesTokens(t.name) ||
          (t.series_name && matchesTokens(t.series_name)) ||
          (t.line && matchesTokens(t.line)),
      )
      .slice(0, 10)
      .map((t) => ({
        id: `toy-${t.id || t.stable_id}`,
        title: t.name,
        subtitle: `${t.line || ''}${t.series_name ? ' • ' + t.series_name : ''}`,
        imageUrl: t.image_url || undefined,
        category: 'Toys',
        icon: 'figure-toy' as IconName,
        badge: getOwnershipBadge(t.ownership_status),
        url: `/toy/${t.id || t.stable_id}`,
        action: () => this.navigate(`/toy/${t.id || t.stable_id}`),
      }));

    return [
      ...matchingNav,
      ...matchingFilters,
      ...matchingPlatforms,
      ...matchingGames,
      ...matchingToys,
    ];
  });

  public readonly groupedResults = computed<CommandPaletteGroup[]>(() => {
    const flat = this.flatResults();
    const map = new Map<
      string,
      Array<{ item: CommandPaletteItem; flatIndex: number }>
    >();

    const order: Array<CommandPaletteItem['category']> = [
      'Recent Searches',
      'Navigation',
      'Quick Filters',
      'Platforms',
      'Games',
      'Toys',
    ];
    order.forEach((cat) => map.set(cat, []));

    flat.forEach((item, flatIndex) => {
      if (!map.has(item.category)) {
        map.set(item.category, []);
      }
      map.get(item.category)!.push({ item, flatIndex });
    });

    const groups: CommandPaletteGroup[] = [];
    for (const [category, items] of map.entries()) {
      if (items.length > 0) {
        groups.push({ category, items });
      }
    }
    return groups;
  });

  @HostListener('window:keydown', ['$event'])
  onGlobalKeydown(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.paletteService.toggle();
      return;
    }

    if (!this.paletteService.isOpen()) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      this.requestDismiss();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.moveSelection(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.moveSelection(-1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      this.executeSelected();
    }
  }

  public onInputChange(event: Event) {
    const target = event.target as HTMLInputElement;
    this.query.set(target.value);
    this.selectedIndex.set(0);
  }

  public moveSelection(delta: number) {
    const total = this.flatResults().length;
    if (total === 0) return;
    this.selectedIndex.update((i) => (i + delta + total) % total);
    this.scrollActiveItemIntoView();
  }

  public executeSelected() {
    const flat = this.flatResults();
    const idx = this.selectedIndex();
    if (flat[idx]) {
      this.recordRecentItem(flat[idx]);
      flat[idx].action();
    }
  }

  public onSelect(item: CommandPaletteItem) {
    this.recordRecentItem(item);
    item.action();
  }

  public onClearRecents(event: MouseEvent): void {
    event.stopPropagation();
    this.paletteService.clearRecentItems();
  }

  public onRemoveRecent(id: string, event: MouseEvent): void {
    event.stopPropagation();
    const rawId = id.startsWith('recent-') ? id.replace('recent-', '') : id;
    this.paletteService.removeRecentItem(rawId);
  }

  private recordRecentItem(item: CommandPaletteItem): void {
    const rawId = item.id.startsWith('recent-')
      ? item.id.replace('recent-', '')
      : item.id;
    const category =
      item.category === 'Recent Searches'
        ? ('Navigation' as const)
        : item.category;

    this.paletteService.addRecentItem({
      id: rawId,
      title: item.title,
      subtitle: item.subtitle,
      region: item.region,
      imageUrl: item.imageUrl,
      category,
      icon: item.icon,
      badge: item.badge,
      url: item.url,
      queryParams: item.queryParams,
      isResetAction: item.isResetAction,
    });
  }

  public onImageError(itemId: string): void {
    this.brokenImageIds.update((prev) => {
      if (prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.add(itemId);
      return next;
    });
  }

  public onHover(index: number) {
    this.selectedIndex.set(index);
  }

  // --- Mobile Bottom Sheet Drag-to-Dismiss Gesture ---

  public onDragHandleTouchStart(event: TouchEvent): void {
    this.sheetDrag.onTouchStart(event);
  }

  public onDragHandleTouchMove(event: TouchEvent): void {
    this.sheetDrag.onTouchMove(event);
  }

  public onDragHandleTouchEnd(): void {
    this.sheetDrag.onTouchEnd(() => {
      this.isClosing.set(true);
      setTimeout(() => {
        this.paletteService.close();
        this.isClosing.set(false);
        this.sheetDrag.reset();
      }, 220);
    });
  }

  private scrollActiveItemIntoView() {
    if (typeof document === 'undefined') return;
    setTimeout(() => {
      const activeEl = document.querySelector('.palette-item.selected');
      if (activeEl) {
        activeEl.scrollIntoView({ block: 'nearest' });
      }
    }, 0);
  }

  private resetAllFilters() {
    this.paletteService.close();
    this.collectionService.resetListState();
    this.router.navigate([this.getGamesTabUrl()], {
      queryParams: { reset: '1' },
    });
  }

  private navigate(
    path: string,
    queryParams?: Record<string, string | number>,
  ) {
    this.paletteService.close();
    this.router.navigate([path], { queryParams });
  }
}
