/**
 * ITEM DETAIL COMPONENT
 *
 * An immersive, high-contrast detail view for individual games, toys, and platforms.
 * It synthesizes multiple metadata sources into a single, cohesive narrative.
 *
 * DESIGN RATIONALE:
 * - **Immersive UI**: Uses large typography, tonal surfaces, and high-quality
 *   imagery to create a premium feel.
 * - **Signal Interop**: Leverages `toSignal` to bridge between the RxJS-based
 *   ActivatedRoute and the component's reactive computed signals.
 * - **Dynamic Metadata**: Adapts the layout and metadata boxes based on the
 *   item 'type', ensuring relevance (e.g. showing 'Line' for toys vs 'Platform' for games).
 * - **Context-Aware Navigation**: The 'filterBySeries' method doesn't just
 *   navigate; it intelligently updates the collection state to apply an exact
 *   match filter, streamlining franchise exploration.
 */

import {
  Component,
  ChangeDetectionStrategy,
  inject,
  computed,
  signal,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  ActivatedRoute,
  RouterModule,
  Router,
  RouteReuseStrategy,
} from '@angular/router';
import { CollectionRouteReuseStrategy } from '../../../../core/routing/collection-route-reuse-strategy';
import { CollectionService } from '../../../../core/services/collection.service';
import {
  Game,
  Toy,
  Platform,
  OwnershipStatus,
  PlayStatus,
  GameRelease,
  ConstituentGameLink,
  CompatibleToySummary,
  CompatibleGameSummary,
  getMediaIconName,
  getMediaNoun,
  JournalEntry,
  STANDARD_MERCHANTS,
  formatJournalDate,
} from '../../../../core/models/collection.models';
import {
  findGameJournalEntries,
  findToyJournalEntries,
} from '../../../../core/models/provenance-analytics';
import { combineLatest, of, Observable } from 'rxjs';
import { switchMap, catchError, startWith } from 'rxjs/operators';
import { toSignal, toObservable } from '@angular/core/rxjs-interop';
import { KitDetailShellComponent } from '@wesdizzle/app-kit/angular';
import { NavigationHistoryService } from '../../../../core/services/navigation-history.service';
import { IconComponent } from '../../../../shared/components/icon/icon.component';
import { IconName } from '../../../../shared/components/icon/icon.catalog';
import { ItemMarketPriceComponent } from '../item-market-price/item-market-price.component';
import {
  getVerificationSourceLink,
  VerificationSourceLink,
} from '../../../../../../shared/verification_links';
import {
  extractExplicitMediaRevisionToken,
  hasVoucherOrCodeInBoxNote,
} from '../../../../../../shared/tracking_rules';

@Component({
  selector: 'app-item-detail',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    DatePipe,
    FormsModule,
    RouterModule,
    KitDetailShellComponent,
    IconComponent,
    ItemMarketPriceComponent,
  ],
  templateUrl: './item-detail.component.html',
  styleUrls: ['./item-detail.component.css'],
})
export class ItemDetailComponent {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  public collectionService = inject(CollectionService);
  private routeReuseStrategy = inject(RouteReuseStrategy, { optional: true });
  public navigationHistory = inject(NavigationHistoryService);
  public readonly Math = Math;
  public readonly standardMerchants = STANDARD_MERCHANTS;

  public journalRefreshTrigger = signal<number>(0);

  public isEditingJournal = signal<boolean>(false);
  public editingJournalEntryId = signal<number | null>(null);
  public journalSaving = signal<boolean>(false);
  public journalSaveError = signal<string | null>(null);
  public compatSearch = signal<string>('');
  public compatExpanded = signal<boolean>(false);
  public readonly compatCollapseLimit = 12;

  public journalForm: {
    datePrecision: 'exact' | 'month' | 'year' | 'unknown';
    purchaseDate: string;
    isApproximateDate: boolean;
    pricePaid: string | number;
    merchant: string;
    giftedBy: string;
    receiptUrl: string;
    notes: string;
  } = {
    datePrecision: 'exact',
    purchaseDate: '',
    isApproximateDate: false,
    pricePaid: '',
    merchant: '',
    giftedBy: '',
    receiptUrl: '',
    notes: '',
  };

  constructor() {
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    }
    this.route.paramMap.subscribe((params) => {
      this.isEditingJournal.set(false);
      this.editingJournalEntryId.set(null);
      this.journalSaveError.set(null);
      this.compatSearch.set('');
      this.compatExpanded.set(false);
      const itemType = params.get('type');
      const id = params.get('id');
      if ((itemType === 'game' || itemType === 'toy') && id) {
        this.collectionService.setActiveTransitionItem(itemType, id);
      }
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
      }
    });
  }

  onBack(event?: Event) {
    if (event) {
      event.preventDefault();
    }
    const tab = this.type() === 'toy' ? 'toys' : 'games';
    this.navigationHistory.back(this.collectionService.getTabRoute(tab));
  }

  /** The current item type ('game', 'toy', or 'platform') derived from the route */
  public type = toSignal(
    this.route.paramMap.pipe(switchMap((p) => [p.get('type') || ''])),
    {
      initialValue: '',
    },
  );

  /** Holds any error message encountered during metadata retrieval */
  public errorMessage = signal<string | null>(null);

  private itemOverride = signal<Game | Toy | Platform | null>(null);

  public routeReleaseId = toSignal<string | null>(
    this.route.queryParamMap
      ? this.route.queryParamMap.pipe(
          switchMap((q) => [q.get('release') || null]),
        )
      : of(null),
    { initialValue: null },
  );

  /**
   * Reactive signal containing the full metadata for the current item.
   * Dynamically fetches data from the CollectionService based on the route parameters.
   */
  private fetchedItem = toSignal(
    combineLatest([
      this.route.paramMap,
      this.route.queryParamMap ?? of(null),
      toObservable(this.collectionService.refreshTrigger),
    ]).pipe(
      switchMap(([params, queryParams, _]) => {
        this.errorMessage.set(null);
        this.itemOverride.set(null);
        const type = params.get('type') || '';
        const id = params.get('id');
        const releaseId = queryParams
          ? queryParams.get('release') || null
          : null;
        if (!id) {
          this.errorMessage.set('Item identifier was not provided.');
          return of(null);
        }

        let fetch$: Observable<Game | Toy | Platform>;
        let cached: Game | Toy | null = null;
        switch (type) {
          case 'game':
            this.collectionService.setActiveTransitionItem('game', id);
            cached = this.collectionService.getCachedGameById(id, releaseId);
            fetch$ = this.collectionService.getGameById(id, releaseId);
            break;
          case 'toy':
            this.collectionService.setActiveTransitionItem('toy', id);
            cached = this.collectionService.getCachedToyById(id);
            fetch$ = this.collectionService.getToyById(id);
            break;
          case 'platform':
            fetch$ = this.collectionService.getPlatformById(Number(id));
            break;
          default:
            this.errorMessage.set(`Unknown item type: ${type}`);
            return of(null);
        }

        const stream$ = cached ? fetch$.pipe(startWith(cached)) : fetch$;

        return stream$.pipe(
          catchError((err) => {
            console.error(
              '[ItemDetailComponent] Failed to load item metadata:',
              err,
            );
            this.errorMessage.set(
              'Unable to retrieve item metadata. Please try again later.',
            );
            return of(null);
          }),
        );
      }),
    ),
  );

  private cachedRouteItem = computed<Game | Toy | null>(() => {
    if (this.errorMessage()) return null;
    const itemType = this.type();
    const id = this.routeId();
    if (!id) return null;
    if (itemType === 'game') {
      return this.collectionService.getCachedGameById(
        id,
        this.routeReleaseId(),
      );
    }
    if (itemType === 'toy') {
      return this.collectionService.getCachedToyById(id);
    }
    return null;
  });

  public item = computed(
    () => this.itemOverride() ?? this.fetchedItem() ?? this.cachedRouteItem(),
  );

  /** --- Type-Safe Accessors for Computed Metadata --- */
  public game = computed(() =>
    this.type() === 'game' ? (this.item() as Game) : null,
  );
  public toy = computed(() =>
    this.type() === 'toy' ? (this.item() as Toy) : null,
  );
  public platform = computed(() =>
    this.type() === 'platform' ? (this.item() as Platform) : null,
  );

  public readonly constituentGames = computed<ConstituentGameLink[]>(() => {
    const g = this.game();
    if (!g) return [];
    if (Array.isArray(g.constituent_games) && g.constituent_games.length > 0) {
      return g.constituent_games;
    }
    if (g.metadata_json) {
      try {
        const parsed = JSON.parse(g.metadata_json) as {
          constituent_games?: unknown;
        };
        if (Array.isArray(parsed?.constituent_games)) {
          return parsed.constituent_games.filter(
            (c): c is ConstituentGameLink =>
              Boolean(c && typeof c === 'object' && 'igdb_id' in c),
          );
        }
      } catch {
        // ignore malformed metadata_json
      }
    }
    return [];
  });

  public readonly splitCovers = computed<string[]>(() => {
    const g = this.game();
    if (!g || g.image_url) return [];
    const imgs = this.constituentGames()
      .map((c) => (c.image_url || '').trim())
      .filter(Boolean);
    return imgs.length >= 2 ? imgs.slice(0, 2) : [];
  });

  public filteredCompatibleToys = computed<CompatibleToySummary[]>(() => {
    const toys = this.game()?.compatible_toys || [];
    const q = this.compatSearch().trim().toLowerCase();
    if (!q) return toys;
    return toys.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.line.toLowerCase().includes(q) ||
        (t.series_name || '').toLowerCase().includes(q) ||
        (t.description || '').toLowerCase().includes(q),
    );
  });

  public visibleCompatibleToys = computed<CompatibleToySummary[]>(() => {
    const list = this.filteredCompatibleToys();
    if (this.compatExpanded() || this.compatSearch().trim()) {
      return list;
    }
    return list.slice(0, this.compatCollapseLimit);
  });

  public filteredCompatibleGames = computed<CompatibleGameSummary[]>(() => {
    const games = this.toy()?.compatible_games || [];
    const q = this.compatSearch().trim().toLowerCase();
    if (!q) return games;
    return games.filter(
      (g) =>
        g.title.toLowerCase().includes(q) ||
        (g.platform_name || '').toLowerCase().includes(q) ||
        (g.description || '').toLowerCase().includes(q),
    );
  });

  public visibleCompatibleGames = computed<CompatibleGameSummary[]>(() => {
    const list = this.filteredCompatibleGames();
    if (this.compatExpanded() || this.compatSearch().trim()) {
      return list;
    }
    return list.slice(0, this.compatCollapseLimit);
  });

  compatOwnershipLabel(
    status?: OwnershipStatus | number | null,
  ): string | null {
    switch (status) {
      case OwnershipStatus.Owned:
        return 'Owned';
      case OwnershipStatus.Seeking:
        return 'Seeking';
      case OwnershipStatus.Ordered:
        return 'Ordered';
      case OwnershipStatus.PrioritySeeking:
        return 'Priority';
      default:
        return null;
    }
  }

  /** The current item identifier derived from the route */
  public routeId = toSignal(
    this.route.paramMap.pipe(switchMap((p) => [p.get('id') || ''])),
    {
      initialValue: '',
    },
  );

  public readonly mediaViewTransitionName = computed<string | null>(() => {
    const itemType = this.type();
    if (itemType !== 'game' && itemType !== 'toy') return null;
    const g = this.game();
    const t = this.toy();
    const rawId =
      itemType === 'game'
        ? this.routeId() || g?.id || g?.stable_id
        : this.routeId() || t?.id || t?.stable_id;
    if (!rawId) return null;
    // Safe regex boundary: sanitizes CSS View-Transition name characters (`[a-zA-Z0-9_-]`).
    const safeId = String(rawId).replace(/[^a-zA-Z0-9_-]/g, '-');
    return `catalog-media-${itemType}-${safeId}`;
  });

  public readonly activeJournalReleaseId = computed<string | null>(() => {
    if (this.type() !== 'game') return null;
    const g = this.game();
    return this.routeReleaseId() || g?.id || g?.releases?.[0]?.id || null;
  });

  /**
   * Computed signal deriving all release- or toy-scoped acquisition journal entries
   * directly from CollectionService's already-loaded journal state.
   */
  public journalEntries = computed<JournalEntry[]>(() => {
    this.journalRefreshTrigger();
    if (!this.collectionService.canShowPersonalState()) {
      return [];
    }
    const itemType = this.type();
    if (itemType !== 'game' && itemType !== 'toy') {
      return [];
    }
    const map = this.collectionService.journalEntriesMap();
    const idFromRoute = this.routeId();
    if (itemType === 'game') {
      const targetReleaseId = this.activeJournalReleaseId();
      if (!targetReleaseId) return [];
      const g = this.game();
      const sameRelease = g && g.id === targetReleaseId;
      return findGameJournalEntries(
        {
          id: targetReleaseId,
          rom_name: sameRelease ? g.rom_name : null,
          mediaItems: sameRelease ? g.mediaItems : undefined,
          releases: sameRelease ? g.releases : undefined,
        },
        map,
      );
    }
    const toyId = this.toy()?.id || idFromRoute;
    if (!toyId) return [];
    return findToyJournalEntries({ id: toyId }, map);
  });

  /**
   * Primary acquisition journal entry for single-entry summary widgets (e.g. market price gain/loss).
   */
  public journalEntry = computed<JournalEntry | null>(
    () => this.journalEntries()[0] ?? null,
  );

  formatAcquisitionDate(
    dateStr?: string | null,
    isApproximate?: number | boolean | null,
  ): string {
    return formatJournalDate(dateStr, isApproximate);
  }

  isApproximateEntry(entry: JournalEntry): boolean {
    if (entry.is_approximate_date) return true;
    const d = (entry.purchase_date || '').trim();
    // Safe regex boundary: treats YYYY / YYYY-MM partial ISO dates as approximate in the journal editor.
    return /^\d{4}(-\d{2})?$/.test(d);
  }

  openJournalEditor(entryToEdit: JournalEntry | null = null): void {
    const entry = entryToEdit;
    this.editingJournalEntryId.set(entry ? entry.id : null);
    this.journalSaveError.set(null);

    if (entry) {
      const rawDate = (entry.purchase_date || '').trim();
      let precision: 'exact' | 'month' | 'year' | 'unknown';
      if (!rawDate) {
        precision = 'unknown';
        // Safe regex boundary: detects YYYY year-precision purchase date input.
      } else if (/^\d{4}$/.test(rawDate)) {
        precision = 'year';
        // Safe regex boundary: detects YYYY-MM month-precision purchase date input.
      } else if (/^\d{4}-\d{2}$/.test(rawDate)) {
        precision = 'month';
      } else {
        precision = 'exact';
      }

      this.journalForm = {
        datePrecision: precision,
        purchaseDate: rawDate,
        isApproximateDate: Boolean(entry.is_approximate_date),
        pricePaid:
          entry.price_paid !== null && entry.price_paid !== undefined
            ? entry.price_paid
            : '',
        merchant: entry.merchant || '',
        giftedBy: entry.gifted_by || '',
        receiptUrl: entry.receipt_url || '',
        notes: entry.notes || '',
      };
    } else {
      this.journalForm = {
        datePrecision: 'exact',
        purchaseDate: '',
        isApproximateDate: false,
        pricePaid: '',
        merchant: '',
        giftedBy: '',
        receiptUrl: '',
        notes: '',
      };
    }

    this.isEditingJournal.set(true);
  }

  onDatePrecisionChange(
    precision: 'exact' | 'month' | 'year' | 'unknown',
  ): void {
    if (precision === 'unknown') {
      this.journalForm.purchaseDate = '';
      this.journalForm.isApproximateDate = false;
    } else if (precision === 'year') {
      // Safe regex boundary: extracts leading YYYY year prefix when switching journal date precision.
      const match = String(this.journalForm.purchaseDate || '').match(/^\d{4}/);
      this.journalForm.purchaseDate = match ? match[0] : '';
      this.journalForm.isApproximateDate = true;
    } else if (precision === 'month') {
      // Safe regex boundary: extracts leading YYYY-MM month prefix when switching journal date precision.
      const match = String(this.journalForm.purchaseDate || '').match(
        /^\d{4}-\d{2}/,
      );
      this.journalForm.purchaseDate = match ? match[0] : '';
      this.journalForm.isApproximateDate = true;
    }
  }

  cancelJournalEdit(): void {
    this.isEditingJournal.set(false);
    this.editingJournalEntryId.set(null);
    this.journalSaveError.set(null);
  }

  onSaveJournalEntry(): void {
    const itemType = this.type();
    const currentItem = this.item();
    if ((itemType !== 'game' && itemType !== 'toy') || !currentItem) {
      return;
    }

    const editingId = this.editingJournalEntryId();
    const releaseId =
      itemType === 'game' ? this.activeJournalReleaseId() : null;
    const toyId =
      itemType === 'toy' ? String(this.toy()?.id || currentItem.id) : null;
    if (itemType === 'game' && !releaseId) return;
    if (itemType === 'toy' && !toyId) return;

    let purchaseDate: string | null = String(
      this.journalForm.purchaseDate || '',
    ).trim();
    let isApprox = this.journalForm.isApproximateDate;

    if (this.journalForm.datePrecision === 'unknown' || !purchaseDate) {
      purchaseDate = null;
      isApprox = false;
    } else if (
      this.journalForm.datePrecision === 'year' ||
      this.journalForm.datePrecision === 'month'
    ) {
      isApprox = true;
    }

    const rawPrice = this.journalForm.pricePaid;
    let pricePaid: number | null = null;
    if (
      rawPrice !== null &&
      rawPrice !== undefined &&
      String(rawPrice).trim() !== ''
    ) {
      const parsed = Number(rawPrice);
      if (Number.isNaN(parsed) || parsed < 0) {
        this.journalSaveError.set('Price paid must be a non-negative number.');
        return;
      }
      pricePaid = Math.round(parsed * 100) / 100;
    }

    this.journalSaving.set(true);
    this.journalSaveError.set(null);

    this.collectionService
      .saveJournalEntry({
        ...(editingId !== null ? { id: editingId } : {}),
        ...(itemType === 'game'
          ? { release_id: releaseId }
          : { toy_id: toyId }),
        purchase_date: purchaseDate,
        is_approximate_date: isApprox ? 1 : 0,
        price_paid: pricePaid,
        merchant: this.journalForm.merchant.trim() || null,
        gifted_by: this.journalForm.giftedBy.trim() || null,
        receipt_url: this.journalForm.receiptUrl.trim() || null,
        notes: this.journalForm.notes.trim() || null,
      })
      .subscribe({
        next: () => {
          this.journalSaving.set(false);
          this.isEditingJournal.set(false);
          this.editingJournalEntryId.set(null);
          this.journalRefreshTrigger.update((v) => v + 1);
        },
        error: (err) => {
          this.journalSaving.set(false);
          this.journalSaveError.set(
            err?.error?.error || 'Failed to save provenance record.',
          );
        },
      });
  }

  onDeleteJournalEntry(): void {
    const itemType = this.type();
    const entryId = this.editingJournalEntryId();
    if ((itemType !== 'game' && itemType !== 'toy') || entryId === null) {
      return;
    }

    this.journalSaving.set(true);
    this.journalSaveError.set(null);

    this.collectionService.deleteJournalEntry({ id: entryId }).subscribe({
      next: () => {
        this.journalSaving.set(false);
        this.isEditingJournal.set(false);
        this.editingJournalEntryId.set(null);
        this.journalRefreshTrigger.update((v) => v + 1);
      },
      error: () => {
        this.journalSaving.set(false);
        this.journalSaveError.set('Failed to delete provenance record.');
      },
    });
  }

  /**
   * Computes a human-readable, long-form release date.
   * Handles string splitting to avoid browser-specific UTC offset bugs with Date objects.
   */
  public formattedDate = computed(() => {
    const releaseDate = this.game()?.release_date || this.toy()?.release_date;
    if (!releaseDate) return null;

    try {
      // Split YYYY-MM-DD to avoid UTC offset issues by creating the date in local time
      const parts = releaseDate.split('-');
      if (parts.length === 3) {
        const year = parseInt(parts[0]);
        const month = parseInt(parts[1]) - 1; // JS months are 0-indexed
        const day = parseInt(parts[2]);
        const date = new Date(year, month, day);

        return new Intl.DateTimeFormat('en-US', {
          weekday: 'long',
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        }).format(date);
      }
      return releaseDate;
    } catch {
      return releaseDate;
    }
  });

  /**
   * Computes upcoming status, launch countdown, and boutique pre-order storefront link.
   */
  public upcomingReleaseInfo = computed(() => {
    const g = this.game();
    if (!g) return null;
    const isUpcomingDate = Boolean(
      g.release_date && new Date(g.release_date) > new Date(),
    );
    if (!isUpcomingDate) return null;

    let countdownText: string | null = null;
    let isReleased = false;

    if (g.release_date) {
      const parts = g.release_date.split('-');
      if (parts.length === 3) {
        const year = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10) - 1;
        const day = parseInt(parts[2], 10);
        const target = new Date(year, month, day);
        const now = new Date();
        const nowMidnight = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        );
        const diffMs = target.getTime() - nowMidnight.getTime();
        const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));

        if (diffDays > 1) {
          countdownText = `Releases in ${diffDays} days (${g.release_date})`;
        } else if (diffDays === 1) {
          countdownText = `Releases tomorrow (${g.release_date})`;
        } else if (diffDays === 0) {
          countdownText = 'Releases today!';
          isReleased = true;
        } else {
          countdownText = `Released on ${g.release_date}`;
          isReleased = true;
        }
      } else if (g.release_date) {
        countdownText = `Target: ${g.release_date}`;
      }
    }

    return {
      isAnnounced: isUpcomingDate,
      countdownText,
      isReleased,
      hasStoreLink: !!g.retail_url,
      storeName: g.retail_store || 'Publisher Store',
      retailUrl: g.retail_url,
      price: g.retail_price ? `$${(g.retail_price / 100).toFixed(2)}` : null,
    };
  });

  /**
   * Retrieves the launch date of the parent platform for game items.
   */
  public platformLaunchDate = computed(() => {
    const g = this.game();
    if (!g?.platform_launch_date) return 'Unknown';
    return g.platform_launch_date;
  });

  /**
   * Identifies the regional physical release edition represented by a retailer or boutique publisher.
   */
  public storeRegionLabel(store: string | null | undefined): string {
    if (!store) return 'Physical Edition';
    const s = store.toLowerCase();
    if (
      s.includes('super rare') ||
      s.includes('strictly limited') ||
      s.includes('clear river')
    ) {
      return 'European Physical Edition';
    }
    if (
      s.includes('fangamer') ||
      s.includes('limited run') ||
      s.includes('iam8bit') ||
      s.includes('nis america') ||
      s.includes('aksys') ||
      s.includes('serenity forge') ||
      s.includes('premium edition') ||
      s.includes('castlemania') ||
      s.includes('vgp') ||
      s.includes('pnp')
    ) {
      return 'USA / NA Physical Edition';
    }
    if (s.includes('best buy')) {
      return 'USA Retail Edition';
    }
    return 'Physical Edition';
  }

  /**
   * Returns true if the game is upcoming and not yet owned.
   */
  public isUpcomingRelease(game?: Game | null): boolean {
    if (!game?.release_date) return false;
    if (this.hasOwnedPhysical(game)) return false;
    return new Date(game.release_date) > new Date();
  }

  /**
   * Returns true if the game has at least one owned physical release copy.
   */
  public hasOwnedPhysical(game?: Game | null): boolean {
    if (!game) return false;
    if (game.releases && game.releases.length > 0) {
      return game.releases.some((r) => r.ownership_status === 1);
    }
    return game.ownership_status === 1;
  }

  /**
   * Returns true if the game represents a known physical release.
   * Every cataloged entry in `games` is physical by definition.
   */
  public hasPhysicalRelease(game?: Game | null): boolean {
    return Boolean(game);
  }

  /**
   * Applies an exact series filter and navigates back to the collection list.
   * This is used for franchise exploration links in the UI.
   *
   * @param series The normalized series name to filter by.
   */
  filterBySeries(series: string) {
    const tab = this.type() === 'toy' ? 'toys' : 'games';
    if (this.routeReuseStrategy instanceof CollectionRouteReuseStrategy) {
      this.routeReuseStrategy.clearRoute(tab);
    }
    const currentState = this.collectionService.getListState(tab);
    if (currentState) {
      this.collectionService.updateListState({
        ...currentState,
        filters: {
          ...currentState.filters,
          seriesOrName: series,
          seriesExact: true,
        },
        scrollX: 0,
        scrollY: 0,
      });
    } else {
      this.collectionService.updateListState({
        tab,
        filters: {
          ownership: 1,
          seriesOrName: series,
          seriesExact: true,
          line: '',
          type: '',
        },
        displayLimit: 100,
        scrollX: 0,
        scrollY: 0,
      });
    }
    this.router.navigate(this.collectionService.getTabRoute(tab));
  }

  getOwnershipStatusIconName(status: number): IconName {
    switch (status) {
      case 1:
        return 'owned';
      case 4:
        return 'seeking';
      case 2:
        return 'wishlist';
      case 3:
        return 'ordered';
      default:
        return 'unowned';
    }
  }

  getOwnershipStatusLabel(status?: number | null): string {
    switch (status) {
      case 1:
        return 'Owned';
      case 4:
        return 'Priority Seeking';
      case 2:
        return 'Seeking';
      case 3:
        return 'Ordered';
      default:
        return 'Unowned';
    }
  }

  getReleaseMediaBadge(other: GameRelease): string | null {
    if (hasVoucherOrCodeInBoxNote(other.comments)) {
      return 'Code in Box';
    }
    if (
      extractExplicitMediaRevisionToken(other.variants, other.rom_name) !== null
    ) {
      return 'Distinct Revision';
    }
    return null;
  }

  getPlayStatusIconName(status: PlayStatus): IconName {
    switch (status) {
      case PlayStatus.Unplayed:
        return 'hourglass';
      case PlayStatus.Played:
        return 'gamepad';
      case PlayStatus.Playing:
        return 'play';
      case PlayStatus.Queued:
        return 'list-queued';
      case PlayStatus.Paused:
        return 'pause';
      case PlayStatus.Dropped:
        return 'stop-circle';
      default:
        return 'hourglass';
    }
  }

  getPlayStatusText(status: PlayStatus): string {
    switch (status) {
      case PlayStatus.Unplayed:
        return 'Unplayed';
      case PlayStatus.Played:
        return 'Played';
      case PlayStatus.Playing:
        return 'Playing';
      case PlayStatus.Queued:
        return 'Queued';
      case PlayStatus.Paused:
        return 'Paused';
      case PlayStatus.Dropped:
        return 'Dropped';
      default:
        return 'Unplayed';
    }
  }

  onEditOwnership(item: Game | Toy, type: 'game' | 'toy') {
    if (!this.collectionService.canShowPersonalState()) return;
    this.collectionService.showOptions(
      'Ownership Status',
      'Select the ownership status for this item:',
      [
        { value: 1, label: 'Owned' },
        { value: 4, label: 'Priority Seeking' },
        { value: 2, label: 'Seeking' },
        { value: 3, label: 'Ordered' },
        { value: 0, label: 'Unowned' },
      ],
      (value: string | number) => {
        const numVal = Number(value);
        this.collectionService
          .toggleOwnership(item.id, type, numVal)
          .subscribe((res) => {
            item.ownership_status = numVal;
            const clearedSet = new Set(res?.clearedSeekingReleaseIds ?? []);
            if (type === 'game') {
              const gItem = item as Game;
              const nextOther =
                clearedSet.size > 0 && gItem.other_releases
                  ? gItem.other_releases.map((rel) =>
                      clearedSet.has(rel.id)
                        ? { ...rel, ownership_status: 0 }
                        : rel,
                    )
                  : gItem.other_releases;
              const nextReleases =
                clearedSet.size > 0 && gItem.releases
                  ? gItem.releases.map((rel) =>
                      clearedSet.has(rel.id)
                        ? { ...rel, ownership_status: 0 }
                        : rel,
                    )
                  : gItem.releases;
              if (nextOther) gItem.other_releases = nextOther;
              if (nextReleases) gItem.releases = nextReleases;
              this.itemOverride.set({
                ...gItem,
                ownership_status: numVal,
                ...(nextOther ? { other_releases: nextOther } : {}),
                ...(nextReleases ? { releases: nextReleases } : {}),
              });
              this.collectionService.patchGameOptimistic(item.id, {
                ownership_status: numVal,
              });
            } else {
              this.itemOverride.set({ ...item, ownership_status: numVal });
              this.collectionService.patchToyOptimistic(item.id, {
                ownership_status: numVal,
              });
            }
          });
      },
    );
  }

  onIgnoreSeries(game: Game) {
    if (
      !this.collectionService.canShowPersonalState() ||
      !game.canonical_series
    )
      return;
    const seriesName = game.canonical_series;
    this.collectionService.showOptions(
      'Ignore / Unfollow Series',
      `Stop auto-tracking future games in "${seriesName}"?`,
      [
        {
          value: 'clear',
          label: 'Ignore series & set existing Seeking games to Unowned',
        },
        {
          value: 'keep',
          label: 'Ignore series (keep existing Seeking games)',
        },
      ],
      (value: string | number) => {
        const clearExisting = String(value) === 'clear';
        this.collectionService
          .saveTrackingRule({
            rule_type: 'series',
            target_value: seriesName,
            is_ignored: true,
            clear_existing_seeking: clearExisting,
          })
          .subscribe(() => {
            if (clearExisting && game.ownership_status === 2) {
              game.ownership_status = 0;
              this.itemOverride.set({ ...game, ownership_status: 0 });
              this.collectionService.patchGameOptimistic(game.id, {
                ownership_status: 0,
              });
            }
            void this.collectionService.refreshAll();
          });
      },
    );
  }

  onEditPlayed(game: Game) {
    if (!this.collectionService.canShowPersonalState()) return;
    this.collectionService.showOptions(
      'Play Status',
      'Select the play status for this game:',
      [
        { value: PlayStatus.Played, label: 'Played' },
        { value: PlayStatus.Playing, label: 'Playing' },
        { value: PlayStatus.Queued, label: 'Queued' },
        { value: PlayStatus.Paused, label: 'Paused' },
        { value: PlayStatus.Dropped, label: 'Dropped' },
        { value: PlayStatus.Unplayed, label: 'Unplayed' },
      ],
      (value: string | number) => {
        const playVal = Number(value) as PlayStatus;
        this.collectionService
          .updatePlayStatus(game.id, playVal)
          .subscribe(() => {
            game.play_status = playVal;
            this.itemOverride.set({ ...game, play_status: playVal });
            this.collectionService.patchGameOptimistic(game.id, {
              play_status: playVal,
            });
          });
      },
    );
  }

  onEditMediaOwned(game: Game) {
    if (!this.collectionService.canTrackIndividualMedia()) return;
    const ownedLabel = `${getMediaNoun(game.display_name || game.platform, false)} Owned`;
    this.collectionService.showOptions(
      'Media Ownership',
      'Select the physical media status for this game:',
      [
        { value: 1, label: ownedLabel },
        { value: 0, label: 'Missing' },
      ],
      (value: string | number) => {
        const mediaVal = Number(value);
        this.collectionService
          .updateMediaOwned(game.id, mediaVal)
          .subscribe(() => {
            game.has_media = mediaVal;
            this.itemOverride.set({ ...game, has_media: mediaVal });
            this.collectionService.patchGameOptimistic(game.id, {
              has_media: mediaVal,
            });
          });
      },
    );
  }

  getMediaIcon(
    platform: string | null | undefined,
    mediaOwned: boolean | number,
  ): IconName {
    return getMediaIconName(platform, mediaOwned);
  }

  getMediaOwnedLabel(
    platform: string | null | undefined,
    mediaOwned: boolean | number | undefined,
  ): string {
    if (!mediaOwned) return 'Missing';
    return `${getMediaNoun(platform, false)} Owned`;
  }

  getReleasesSectionLabel(game: Game): string {
    const isDisc =
      this.getMediaIcon(game.display_name || game.platform, 1) === 'disc';
    if (game.releases && game.releases.length > 1) {
      return isDisc
        ? 'Physical Discs (Multi-Disc Set)'
        : 'Physical Releases & Revisions';
    }
    return isDisc ? 'Physical Disc Release' : 'Physical Cartridge Release';
  }

  /**
   * Returns true when a release carries catalog metadata worth rendering in the
   * physical media section (labels, revisions, serial codes, differing region,
   * companion links, comments, or unmatched catalog warning).
   */
  public hasReleaseMetadata(game: Game, release: GameRelease): boolean {
    return Boolean(
      release.disc_label ||
      (release.variants && release.variants !== release.disc_label) ||
      release.serial_code ||
      (release.region && game.region && release.region !== game.region) ||
      release.companion_game_id ||
      (game.releases && game.releases.length > 1 && release.also_released_as) ||
      release.publisher ||
      release.comments ||
      (!release.rom_name && !release.canonical_release_id),
    );
  }

  /**
   * Determines whether the physical cartridge/disc releases section should render.
   * Shown for multi-item sets, when individual media ownership tracking is enabled,
   * or when a single release has explicit catalog metadata/annotations.
   */
  public shouldShowReleasesSection(game: Game): boolean {
    if (!game.releases || game.releases.length === 0) return false;
    if (game.releases.length > 1) return true;
    if (this.collectionService.canTrackIndividualMedia()) return true;
    return game.releases.some((r) => this.hasReleaseMetadata(game, r));
  }

  /**
   * Returns a fallback badge label for releases that lack an explicit disc label,
   * variant/revision label, or serial code.
   */
  public getDefaultReleaseLabel(
    game: Game,
    release: GameRelease,
    index: number,
  ): string | null {
    if (release.disc_label || release.variants || release.serial_code) {
      return null;
    }
    const platform = game.display_name || game.platform;
    const isDisc = this.getMediaIcon(platform, 1) === 'disc';
    if (game.releases && game.releases.length > 1) {
      return `${getMediaNoun(platform, false)} ${index + 1}`;
    }
    return isDisc ? 'Single Disc' : 'Single Cartridge';
  }

  public hasNintendoRevisedVerification(game: Game): boolean {
    if (game.platform_id !== 26 && game.platform_id !== 27) {
      return false;
    }
    const isNintendoRevised = (src: string | null | undefined): boolean =>
      (src || '').trim().toLowerCase() === 'nintendo_revised';
    if (isNintendoRevised(game.source)) {
      return true;
    }
    return Boolean(game.releases?.some((rel) => isNintendoRevised(rel.source)));
  }

  public getReleaseVerificationLink(
    game: Game,
    release: GameRelease,
  ): VerificationSourceLink | null {
    return getVerificationSourceLink({
      source: release.source,
      platformId: game.platform_id,
      title: release.title || game.title,
      serialCode: release.serial_code,
      retailUrl: game.retail_url,
    });
  }

  public getPrimaryVerificationLink(game: Game): VerificationSourceLink | null {
    if (game.source) {
      const direct = getVerificationSourceLink({
        source: game.source,
        platformId: game.platform_id,
        title: game.title,
        retailUrl: game.retail_url,
      });
      if (direct) return direct;
    }
    for (const rel of game.releases || []) {
      const relLink = this.getReleaseVerificationLink(game, rel);
      if (relLink) return relLink;
    }
    return null;
  }

  onToggleDiscMediaOwned(release: GameRelease) {
    if (!this.collectionService.canTrackIndividualMedia()) return;
    const game = this.game();
    const noun = getMediaNoun(game?.display_name || game?.platform, false);
    const ownedLabel = `${noun} Owned`;
    this.collectionService.showOptions(
      'Media Ownership',
      `Select physical ${noun.toLowerCase()} status for this release:`,
      [
        { value: 1, label: ownedLabel },
        { value: 0, label: 'Missing' },
      ],
      (value: string | number) => {
        const mediaVal = Number(value);
        this.collectionService
          .updateMediaOwned(release.id, mediaVal)
          .subscribe(() => {
            release.has_media = mediaVal;
            const g = this.game();
            if (g && g.releases) {
              const targetRel = g.releases.find((r) => r.id === release.id);
              if (targetRel) targetRel.has_media = mediaVal;
              const nextReleases = g.releases.map((r) =>
                r.id === release.id ? { ...r, has_media: mediaVal } : r,
              );
              const nextHasMedia = nextReleases.every((r) => r.has_media === 1)
                ? 1
                : 0;
              g.has_media = nextHasMedia;
              this.itemOverride.set({
                ...g,
                releases: nextReleases,
                has_media: nextHasMedia,
              });
            }
            this.collectionService.patchDiscMediaOptimistic(
              release.id,
              mediaVal,
            );
          });
      },
    );
  }

  /**
   * Generates a URL to the game's page on IGDB based on its title.
   * Since IGDB doesn't allow direct routing via numeric ID, we construct a slug
   * from the game's title (e.g., "The Legend of Zelda" -> "the-legend-of-zelda").
   *
   * @param game The game object.
   * @returns The fully qualified IGDB URL string.
   */
  getIgdbUrl(game: Game): string {
    // Standard IGDB slug generation pattern:
    // 1. Lowercase the title.
    // 2. Replace accented characters with standard equivalents.
    // 3. Remove non-alphanumeric/non-space characters.
    // 4. Replace spaces/consecutive spaces with a single hyphen.
    // 5. Trim leading/trailing hyphens.
    // Safe regex boundary: builds lowercase URL-safe IGDB slug (diacritic strip, ASCII punctuation strip, hyphen normalization).
    const slug = game.title
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // remove diacritics
      .replace(/[^a-z0-9\s-]/g, '') // remove special characters
      .replace(/\s+/g, '-') // replace spaces with hyphens
      .replace(/-+/g, '-') // collapse multiple hyphens
      .replace(/^-+|-+$/g, ''); // trim leading/trailing hyphens

    return `https://www.igdb.com/games/${slug}`;
  }

  /**
   * Computes the primary external source reference URL and human-friendly label for a toy.
   *
   * @param toy The toy object.
   * @returns An object with the URL and label, or null if no source is available.
   */
  getToySource(toy: Toy): { url: string; label: string } | null {
    if (toy.line === 'Skylanders' && toy.scl_url) {
      return { url: toy.scl_url, label: 'SCL Character Page' };
    }
    if (toy.line === 'amiibo' && toy.amiibo_id) {
      return {
        url: `https://amiiboapi.org/api/amiibo/?id=${toy.amiibo_id}`,
        label: 'AmiiboAPI',
      };
    }
    if (toy.line === 'Starlink') {
      return {
        url: this.getStarlinkWikiUrl(toy.name),
        label: 'Starlink Wiki',
      };
    }
    if (toy.scl_url) {
      return { url: toy.scl_url, label: 'SCL Character Page' };
    }
    return null;
  }

  /**
   * Generates a canonical Fandom Wiki URL for a Starlink toy.
   *
   * @param toyName The name of the Starlink toy.
   * @returns The fully-qualified Fandom Wiki page URL.
   */
  getStarlinkWikiUrl(toyName: string): string {
    // Safe regex boundary: replaces Starlink ship name `/` delimiter with space for Fandom wiki page lookup.
    const name = toyName.trim().replace(/\//g, ' ');
    // Safe regex boundary: splits whitespace tokens for Title_Case Wiki slug construction.
    const words = name.split(/\s+/).map((w) => {
      const lw = w.toLowerCase();
      if (lw === 'da' || lw === 'de') return lw;
      return w.charAt(0).toUpperCase() + w.slice(1);
    });
    let formatted = words.join('_');
    if (
      formatted.toLowerCase().includes('karl_zeon') ||
      formatted.toLowerCase().includes('kharl_zeon')
    ) {
      formatted = 'Kharl_Zeon';
    } else if (formatted.toLowerCase().includes('chase_da_silva')) {
      formatted = 'Calisto_Chase_Da_Silva';
      // Safe regex boundary: normalizes Starlink ship `Mk II / Mk 2` designation to wiki `_Mk._2` suffix.
    } else if (name.match(/\bMk\.?\s*2\b/i)) {
      const cleanBase = formatted.replace(/_Mk\.?\s*2\b/i, '');
      formatted = cleanBase + '_Mk._2';
    }
    return `https://starlink.fandom.com/wiki/${encodeURIComponent(formatted)}`;
  }

  /**
   * Constructs a pre-filtered clean eBay search URL.
   * Focuses on physical video games category (_sacat=139973) and collector conditions.
   */
  getSmartEbayUrl(
    game: Game,
    condition: 'cib' | 'loose' | 'all' = 'cib',
  ): string {
    const platformName = game.display_name || game.platform || '';
    let query = `${game.title} ${platformName}`;
    if (condition === 'cib') {
      query += ' cib complete';
    } else if (condition === 'loose') {
      query += ' authentic';
    }
    return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(query)}&_sacat=139973`;
  }

  /**
   * Constructs a direct search link to Deku Deals.
   */
  getDekuDealsUrl(game: Game): string {
    return `https://www.dekudeals.com/search?q=${encodeURIComponent(game.title)}`;
  }

  /**
   * Generates a targeted Best Buy search query.
   */
  getBestBuyUrl(game: Game): string {
    const platformName = game.display_name || game.platform || '';
    return `https://www.bestbuy.com/site/searchpage.jsp?st=${encodeURIComponent(game.title + ' ' + platformName)}`;
  }

  /**
   * Returns the direct VGP product link if matched, otherwise generates a targeted search query.
   */
  getVgpUrl(game: Game): string {
    if (game.retail_url && game.retail_store === 'VGP') {
      return game.retail_url;
    }
    const platformName = game.display_name || game.platform || '';
    return `https://videogamesplus.ca/search?q=${encodeURIComponent(game.title + ' ' + platformName)}`;
  }

  /**
   * Returns the direct PNP Games product link if matched, otherwise generates a targeted search query.
   */
  getPnpUrl(game: Game): string {
    if (game.retail_url && game.retail_store === 'PNP Games') {
      return game.retail_url;
    }
    const platformName = game.display_name || game.platform || '';
    return `https://pnpgamesonline.com/?s=${encodeURIComponent(game.title + ' ' + platformName)}&post_type=product`;
  }

  /**
   * Constructs a pre-filtered clean eBay search URL for a toy/figure.
   */
  getSmartEbayToyUrl(
    toy: Toy,
    condition: 'all' | 'loose' | 'new' = 'all',
  ): string {
    let query = `${toy.name} ${toy.line || ''}`;
    if (condition === 'new') {
      query += ' nib sealed';
    } else if (condition === 'loose') {
      query += ' loose';
    }
    return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(query.trim())}`;
  }

  getBestBuyToyUrl(toy: Toy): string {
    const query = `${toy.name} ${toy.line || ''}`.trim();
    return `https://www.bestbuy.com/site/searchpage.jsp?st=${encodeURIComponent(query)}`;
  }

  getVgpToyUrl(toy: Toy): string {
    if (toy.retail_url && toy.retail_store === 'VGP') {
      return toy.retail_url;
    }
    const query = `${toy.name} ${toy.line || ''}`.trim();
    return `https://videogamesplus.ca/search?q=${encodeURIComponent(query)}`;
  }

  getPnpToyUrl(toy: Toy): string {
    if (toy.retail_url && toy.retail_store === 'PNP Games') {
      return toy.retail_url;
    }
    const query = `${toy.name} ${toy.line || ''}`.trim();
    return `https://pnpgamesonline.com/?s=${encodeURIComponent(query)}&post_type=product`;
  }
}
