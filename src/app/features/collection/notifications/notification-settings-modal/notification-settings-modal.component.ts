import {
  Component,
  DestroyRef,
  signal,
  input,
  output,
  inject,
  HostListener,
  ChangeDetectionStrategy,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NotificationService } from '../../../../core/services/notification.service';
import {
  DealNotificationPreferences,
  LaunchDayScope,
} from '../../../../core/models/collection.models';
import { IconComponent } from '../../../../shared/components/icon/icon.component';

interface PlatformOption {
  id: number;
  name: string;
}

const COMMON_PLATFORMS: PlatformOption[] = [
  { id: 26, name: 'Nintendo Switch' },
  { id: 33, name: 'PlayStation Vita' },
  { id: 28, name: 'PlayStation 4' },
  { id: 34, name: 'PlayStation 5' },
  { id: 18, name: 'Nintendo 3DS' },
  { id: 24, name: 'PlayStation 3' },
];

@Component({
  selector: 'app-notification-settings-modal',
  standalone: true,
  imports: [FormsModule, IconComponent],
  template: `
    <div
      class="modal-backdrop fade-in"
      [class.embedded-backdrop]="embedded()"
      [class.closing]="isClosing()"
      (click)="onBackdropClick($event)"
      [attr.role]="embedded() ? null : 'dialog'"
      [attr.aria-modal]="embedded() ? null : 'true'"
      aria-labelledby="modal-title"
    >
      <div class="modal-card state-layer" [class.embedded-card]="embedded()">
        <!-- Header -->
        <div class="modal-header">
          <div class="flex items-center gap-xs">
            @if (embedded()) {
              <button
                type="button"
                class="back-button state-layer"
                (click)="back.emit()"
                aria-label="Back to Profile"
                data-testid="notifications-back-btn"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M19 12H5M12 19l-7-7 7-7" />
                </svg>
              </button>
            }
            <span class="header-icon"
              ><app-icon name="bell" [size]="20"
            /></span>
            <h2 id="modal-title" class="modal-title">Notifications & Alerts</h2>
          </div>
          <button
            type="button"
            class="close-button state-layer"
            (click)="requestClose()"
            aria-label="Close settings"
          >
            <app-icon name="close" [size]="18" />
          </button>
        </div>

        <!-- Body -->
        <div class="modal-body">
          <!-- Browser Support & Permission Banners -->
          @if (!notificationService.isSupported()) {
            <div class="alert-banner warning">
              <span class="banner-icon"
                ><app-icon name="alert-triangle" [size]="18"
              /></span>
              <div>
                <strong>Web Push Unsupported</strong>
                <p class="text-xs mt-3xs">
                  Push notifications are not supported in this browser. On iOS,
                  install the app via <em>"Add to Home Screen"</em> in Safari
                  first.
                </p>
              </div>
            </div>
          } @else if (notificationService.permissionState() === 'denied') {
            <div class="alert-banner danger">
              <span class="banner-icon"
                ><app-icon name="ban" [size]="18"
              /></span>
              <div>
                <strong>Notifications Blocked</strong>
                <p class="text-xs mt-3xs">
                  Notification permissions are currently denied in your browser.
                  Please allow notifications in site permissions to receive
                  alerts.
                </p>
              </div>
            </div>
          }

          <!-- Master Switch Row -->
          <div class="setting-row master-switch-row">
            <div>
              <div class="font-semibold text-sm">Push Notifications</div>
              <div class="text-xs text-muted mt-3xs">
                Receive native OS alerts when new physical editions or deals
                drop
              </div>
            </div>
            <div class="flex items-center gap-xs">
              @if (notificationService.isSubscribed()) {
                <span class="status-chip active">Active</span>
                <button
                  type="button"
                  class="btn-toggle active"
                  [disabled]="notificationService.isProcessing()"
                  (click)="onToggleMaster(false)"
                  aria-label="Disable notifications"
                >
                  <span class="toggle-knob"></span>
                </button>
              } @else {
                <span class="status-chip inactive">Disabled</span>
                <button
                  type="button"
                  class="btn-toggle inactive"
                  [disabled]="
                    notificationService.isProcessing() ||
                    !notificationService.isSupported() ||
                    notificationService.permissionState() === 'denied'
                  "
                  (click)="onToggleMaster(true)"
                  aria-label="Enable notifications"
                >
                  <span class="toggle-knob"></span>
                </button>
              }
            </div>
          </div>

          <!-- Section 1: Physical Pre-Orders & Announcements -->
          <div class="setting-section">
            <div class="section-header-row flex items-center justify-between">
              <div>
                <div class="font-bold text-sm flex items-center gap-xs">
                  <app-icon name="physical-box" [size]="16" />
                  <span>Physical Pre-Orders & Announcements</span>
                </div>
                <div class="text-2xs text-muted mt-3xs">
                  Monitors Limited Run, Super Rare, iam8bit, Fangamer, Strictly
                  Limited, VGP, & PNP Games
                </div>
              </div>
              <button
                type="button"
                class="btn-toggle"
                [class.active]="
                  localPrefs.notify_physical_announcements !== false
                "
                [class.inactive]="
                  localPrefs.notify_physical_announcements === false
                "
                (click)="toggleNotifyPhysicalAnnouncements()"
                aria-label="Toggle physical announcement notifications"
              >
                <span class="toggle-knob"></span>
              </button>
            </div>

            @if (localPrefs.notify_physical_announcements !== false) {
              <div class="setting-card-group">
                <div
                  class="setting-toggle-row"
                  (click)="togglePhysicalScope('seeking')"
                >
                  <div class="setting-text">
                    <div class="font-semibold text-xs">
                      Games on Seeking wishlist
                    </div>
                    <div class="text-2xs text-muted mt-3xs">
                      Alert when any game you are seeking receives a physical
                      pre-order
                    </div>
                  </div>
                  <button
                    type="button"
                    class="btn-toggle"
                    [class.active]="getPhysicalScope('seeking')"
                    [class.inactive]="!getPhysicalScope('seeking')"
                    (click)="
                      $event.stopPropagation(); togglePhysicalScope('seeking')
                    "
                    aria-label="Toggle alert for seeking wishlist games"
                  >
                    <span class="toggle-knob"></span>
                  </button>
                </div>

                <div
                  class="setting-toggle-row"
                  (click)="togglePhysicalScope('uncataloged')"
                >
                  <div class="setting-text">
                    <div class="font-semibold text-xs">
                      New boutique releases not yet in tracker
                    </div>
                    <div class="text-2xs text-muted mt-3xs">
                      Discover newly dropped surprise physical announcements
                    </div>
                  </div>
                  <button
                    type="button"
                    class="btn-toggle"
                    [class.active]="getPhysicalScope('uncataloged')"
                    [class.inactive]="!getPhysicalScope('uncataloged')"
                    (click)="
                      $event.stopPropagation();
                      togglePhysicalScope('uncataloged')
                    "
                    aria-label="Toggle alert for uncataloged boutique releases"
                  >
                    <span class="toggle-knob"></span>
                  </button>
                </div>

                <div
                  class="setting-toggle-row"
                  (click)="togglePhysicalScope('special_editions')"
                >
                  <div class="setting-text">
                    <div class="font-semibold text-xs">
                      Collector's, Deluxe, & Limited Editions
                    </div>
                    <div class="text-2xs text-muted mt-3xs">
                      Notify for special editions even if you own a standard
                      physical copy
                    </div>
                  </div>
                  <button
                    type="button"
                    class="btn-toggle"
                    [class.active]="getPhysicalScope('special_editions')"
                    [class.inactive]="!getPhysicalScope('special_editions')"
                    (click)="
                      $event.stopPropagation();
                      togglePhysicalScope('special_editions')
                    "
                    aria-label="Toggle alert for special editions"
                  >
                    <span class="toggle-knob"></span>
                  </button>
                </div>

                <div
                  class="setting-toggle-row"
                  (click)="togglePhysicalScope('unowned')"
                >
                  <div class="setting-text">
                    <div class="font-semibold text-xs">
                      All unowned games in catalog
                    </div>
                    <div class="text-2xs text-muted mt-3xs">
                      Alert on physical release pre-orders for any unowned game
                    </div>
                  </div>
                  <button
                    type="button"
                    class="btn-toggle"
                    [class.active]="getPhysicalScope('unowned')"
                    [class.inactive]="!getPhysicalScope('unowned')"
                    (click)="
                      $event.stopPropagation(); togglePhysicalScope('unowned')
                    "
                    aria-label="Toggle alert for all unowned games"
                  >
                    <span class="toggle-knob"></span>
                  </button>
                </div>
              </div>
            }
          </div>

          <!-- Section 2: Launch Day Alerts -->
          <div class="setting-section">
            <div class="section-header-row flex items-center justify-between">
              <div>
                <div class="font-bold text-sm flex items-center gap-xs">
                  <app-icon name="calendar" [size]="16" />
                  <span>Game Launch Day Alerts</span>
                </div>
                <div class="text-2xs text-muted mt-3xs">
                  Dispatches push alert on launch morning (13:00 UTC) for
                  upcoming releases
                </div>
              </div>
              <button
                type="button"
                class="btn-toggle"
                [class.active]="localPrefs.notify_game_releases !== false"
                [class.inactive]="localPrefs.notify_game_releases === false"
                (click)="toggleNotifyGameReleases()"
                aria-label="Toggle game release notifications"
              >
                <span class="toggle-knob"></span>
              </button>
            </div>

            @if (localPrefs.notify_game_releases !== false) {
              <div
                class="setting-card-group mt-sm"
                data-testid="launch-day-scope-group"
              >
                <div class="setting-section">
                  <label class="section-label">Launch Day Alert Scope</label>
                  <div class="segmented-group">
                    <button
                      type="button"
                      class="segmented-btn"
                      [class.active]="
                        effectiveLaunchDayScope() === 'tracked_and_series'
                      "
                      (click)="setLaunchDayScope('tracked_and_series')"
                    >
                      Tracked + Watched Series
                    </button>
                    <button
                      type="button"
                      class="segmented-btn"
                      [class.active]="
                        effectiveLaunchDayScope() === 'tracked_only'
                      "
                      (click)="setLaunchDayScope('tracked_only')"
                    >
                      Tracked Only
                    </button>
                    <button
                      type="button"
                      class="segmented-btn"
                      [class.active]="
                        effectiveLaunchDayScope() === 'priority_and_ordered'
                      "
                      (click)="setLaunchDayScope('priority_and_ordered')"
                    >
                      Priority &amp; Ordered
                    </button>
                  </div>
                  <p class="text-2xs text-muted mt-2xs">
                    @if (effectiveLaunchDayScope() === 'priority_and_ordered') {
                      Only notify for Priority Seeking and Pre-Ordered releases.
                    } @else if (effectiveLaunchDayScope() === 'tracked_only') {
                      Notify for releases explicitly marked Seeking, Priority
                      Seeking, or Pre-Ordered.
                    } @else {
                      Default: Notify for Seeking, Priority Seeking, and
                      Pre-Ordered releases, plus unowned launches matching your
                      Watched Series rules in your region.
                    }
                  </p>
                </div>
              </div>
            }
          </div>

          <!-- Section 2b: Watched Series Additions -->
          <div class="setting-section">
            <div class="section-header-row flex items-center justify-between">
              <div>
                <div class="font-bold text-sm flex items-center gap-xs">
                  <app-icon name="sparkles" [size]="16" />
                  <span>Watched Series Additions</span>
                </div>
                <div class="text-2xs text-muted mt-3xs">
                  Dispatches push alert when new physical games or amiibo
                  matching your watched series are added
                </div>
              </div>
              <button
                type="button"
                class="btn-toggle"
                [class.active]="localPrefs.notify_watched_series !== false"
                [class.inactive]="localPrefs.notify_watched_series === false"
                (click)="toggleNotifyWatchedSeries()"
                aria-label="Toggle watched series addition notifications"
              >
                <span class="toggle-knob"></span>
              </button>
            </div>
          </div>

          <!-- Section 3: Retail Deals & Price Drops -->
          <div class="setting-section">
            <button
              type="button"
              class="section-header-row section-collapse-btn"
              (click)="toggleDealsExpanded()"
              [attr.aria-expanded]="dealsExpanded()"
              data-testid="toggle-deals-filters-btn"
            >
              <div class="section-collapse-text">
                <div class="font-bold text-sm flex items-center gap-xs">
                  <app-icon name="coins" [size]="16" />
                  <span>Retail Deals & Price Drops</span>
                </div>
                <div class="text-2xs text-muted mt-3xs">
                  Scans Video Games Plus & PNP Games
                </div>
              </div>
              <div class="deals-header-right">
                <span class="deals-summary-badge">{{ dealsSummary() }}</span>
                <svg
                  class="deals-chevron"
                  [class.expanded]="dealsExpanded()"
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </div>
            </button>

            @if (dealsExpanded()) {
              <div class="setting-card-group" data-testid="deals-filters-panel">
                <!-- Dimension 1: Collection Scope -->
                <div class="setting-section">
                  <label class="section-label">Deals Collection Scope</label>
                  <div class="segmented-group">
                    <button
                      type="button"
                      class="segmented-btn"
                      [class.active]="
                        localPrefs.scope === 'priority_seeking_only'
                      "
                      (click)="setScope('priority_seeking_only')"
                    >
                      Priority Seeking
                    </button>
                    <button
                      type="button"
                      class="segmented-btn"
                      [class.active]="
                        localPrefs.scope === 'all_seeking' ||
                        localPrefs.scope === 'seeking_only'
                      "
                      (click)="setScope('all_seeking')"
                    >
                      All Seeking
                    </button>
                    <button
                      type="button"
                      class="segmented-btn"
                      [class.active]="localPrefs.scope === 'all'"
                      (click)="setScope('all')"
                    >
                      All Games
                    </button>
                  </div>
                  <span class="text-2xs text-muted mt-3xs">
                    {{ scopeDescription() }}
                  </span>
                </div>

                <!-- Dimension 2: Minimum Discount -->
                <div class="setting-section">
                  <label class="section-label">Minimum Discount</label>
                  <div class="chip-group">
                    @for (disc of discountOptions; track disc) {
                      <button
                        type="button"
                        class="filter-chip"
                        [class.active]="localPrefs.minDiscountPct === disc"
                        (click)="setMinDiscount(disc)"
                      >
                        {{ disc === 0 ? 'Any Deal' : disc + '%+ Off' }}
                      </button>
                    }
                  </div>
                </div>

                <!-- Dimension 3: Stores / Retailers -->
                <div class="setting-section">
                  <label class="section-label">Retail Stores</label>
                  <div class="chip-group">
                    @for (store of storeOptions; track store) {
                      <button
                        type="button"
                        class="filter-chip"
                        [class.active]="isStoreSelected(store)"
                        (click)="toggleStore(store)"
                      >
                        {{ isStoreSelected(store) ? '✓ ' : '+ ' }}{{ store }}
                      </button>
                    }
                  </div>
                </div>

                <!-- Dimension 4: Price Ceiling -->
                <div class="setting-section">
                  <label class="section-label"
                    >Maximum Price Cap (Optional)</label
                  >
                  <div class="flex items-center gap-xs">
                    <div class="price-input-wrapper">
                      <span class="currency-symbol">$</span>
                      <input
                        type="number"
                        class="price-input"
                        placeholder="No limit"
                        min="0"
                        step="5"
                        [ngModel]="maxPriceDollars()"
                        (ngModelChange)="onPriceChange($event)"
                      />
                    </div>
                    @if (localPrefs.maxPriceCents !== null) {
                      <button
                        type="button"
                        class="btn-text text-xs"
                        (click)="clearMaxPrice()"
                      >
                        Clear Cap
                      </button>
                    }
                  </div>
                </div>

                <!-- Dimension 5: Platforms Filter -->
                <div class="setting-section">
                  <div class="flex items-center justify-between">
                    <label class="section-label">Platforms</label>
                    <button
                      type="button"
                      class="btn-text text-2xs"
                      (click)="toggleAllPlatforms()"
                    >
                      {{
                        localPrefs.platformIds.length === 0
                          ? 'Restrict Platforms'
                          : 'All Platforms'
                      }}
                    </button>
                  </div>
                  @if (localPrefs.platformIds.length === 0) {
                    <div class="text-xs text-muted">
                      Currently tracking deals across all platforms.
                    </div>
                  } @else {
                    <div class="chip-group mt-3xs">
                      @for (plat of platforms; track plat.id) {
                        <button
                          type="button"
                          class="filter-chip"
                          [class.active]="isPlatformSelected(plat.id)"
                          (click)="togglePlatform(plat.id)"
                        >
                          {{ isPlatformSelected(plat.id) ? '✓ ' : '+ '
                          }}{{ plat.name }}
                        </button>
                      }
                    </div>
                  }
                </div>
              </div>
            }
          </div>

          <!-- Test Alert Section -->
          @if (notificationService.isSubscribed() || testMessage()) {
            <div class="test-alert-box">
              <div class="flex items-center justify-between">
                <div>
                  <div class="font-semibold text-xs">Verify Alert Delivery</div>
                  <div class="text-2xs text-muted">
                    Send an instant test notification to this handset
                  </div>
                </div>
                <button
                  type="button"
                  class="btn-secondary text-xs"
                  [disabled]="
                    !notificationService.isSubscribed() ||
                    notificationService.isProcessing() ||
                    isTestingAlert()
                  "
                  (click)="onSendTest()"
                >
                  {{ isTestingAlert() ? 'Sending...' : 'Send Test' }}
                </button>
              </div>
              @if (testMessage()) {
                <div
                  class="text-2xs mt-3xs"
                  [class.text-success]="testSuccess()"
                  [class.text-danger]="!testSuccess()"
                >
                  {{ testMessage() }}
                </div>
              }
            </div>
          }
        </div>

        <!-- Footer -->
        <div class="modal-footer">
          @if (saveMessage()) {
            <span class="save-feedback text-xs text-success">
              {{ saveMessage() }}
            </span>
          }
          <div class="flex gap-xs items-center ml-auto">
            <button
              type="button"
              class="btn-secondary"
              (click)="embedded() ? back.emit() : requestClose()"
            >
              {{ embedded() ? 'Back' : 'Cancel' }}
            </button>
            <button
              type="button"
              class="btn-primary"
              [disabled]="notificationService.isProcessing()"
              (click)="onSavePreferences()"
            >
              Save Settings
            </button>
          </div>
        </div>
      </div>
    </div>
  `,
  styles: [
    `
      :host {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-height: 0;
        overflow: hidden;
      }

      .modal-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.65);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 2000;
        padding: 1rem;
        overscroll-behavior: contain;
        transition: opacity var(--kit-motion-duration-fast, 180ms)
          var(--kit-motion-easing-standard, cubic-bezier(0.2, 0, 0, 1));
      }

      .modal-backdrop.fade-in {
        animation: notifBackdropIn var(--kit-motion-duration-fast, 180ms)
          var(--kit-motion-easing-standard, cubic-bezier(0.2, 0, 0, 1)) forwards;
      }

      @keyframes notifBackdropIn {
        from {
          opacity: 0;
        }
        to {
          opacity: 1;
        }
      }

      .modal-backdrop.closing {
        opacity: 0;
        pointer-events: none;
      }

      .modal-backdrop.closing .modal-card {
        opacity: 0;
        transform: scale(0.96) translateY(10px);
      }

      .modal-backdrop.embedded-backdrop {
        position: static;
        inset: auto;
        background: transparent;
        backdrop-filter: none;
        -webkit-backdrop-filter: none;
        padding: 0;
        flex-direction: column;
        align-items: stretch;
        justify-content: flex-start;
        flex: 1 1 auto;
        min-height: 0;
        width: 100%;
        overflow: hidden;
      }

      .modal-card {
        background: var(--m3-surface-container-high);
        border: 1px solid var(--m3-outline-variant);
        border-radius: 24px;
        width: 100%;
        max-width: 520px;
        max-height: 90vh;
        display: flex;
        flex-direction: column;
        box-shadow: 0 16px 32px rgba(0, 0, 0, 0.45);
        color: var(--m3-on-surface);
        transition:
          opacity var(--kit-motion-duration-medium, 200ms)
            var(--kit-motion-easing-exit, cubic-bezier(0.4, 0, 1, 1)),
          transform var(--kit-motion-duration-medium, 200ms)
            var(--kit-motion-easing-exit, cubic-bezier(0.4, 0, 1, 1));
        animation: notifCardEnter var(--kit-motion-duration-enter, 260ms)
          var(--kit-motion-easing-expressive, cubic-bezier(0.16, 1, 0.3, 1));
      }

      @keyframes notifCardEnter {
        from {
          opacity: 0;
          transform: scale(0.96) translateY(10px);
        }
        to {
          opacity: 1;
          transform: scale(1) translateY(0);
        }
      }

      .modal-card.embedded-card {
        background: transparent;
        border: none;
        border-radius: 0;
        max-width: none;
        max-height: none;
        height: auto;
        flex: 1 1 auto;
        min-height: 0;
        box-shadow: none;
        overflow: hidden;
      }

      :host-context(.theme-light) .modal-card:not(.embedded-card) {
        background: #ffffff;
        box-shadow: 0 20px 40px rgba(15, 23, 42, 0.15);
      }

      .modal-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 1.25rem 1.5rem 0.75rem;
        border-bottom: 1px solid var(--m3-outline-variant);
        flex-shrink: 0;
      }

      .embedded-card .modal-header {
        padding: 1.25rem 1.5rem;
        background: var(--m3-surface-container);
      }

      @media (max-width: 768px) {
        .embedded-card .modal-header {
          touch-action: none;
          user-select: none;
          cursor: grab;
        }
        .embedded-card .modal-header button {
          touch-action: manipulation;
        }
      }

      .back-button {
        background: transparent;
        border: none;
        color: var(--m3-on-surface-variant);
        width: 34px;
        height: 34px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        margin-left: -0.25rem;
        transition:
          color 0.15s ease,
          background-color 0.15s ease;
      }

      .back-button:hover {
        color: var(--m3-on-surface);
        background: var(--m3-surface-container-highest);
      }

      .modal-title {
        margin: 0;
        font-size: 1.15rem;
        font-weight: 700;
        letter-spacing: -0.01em;
        color: var(--m3-on-surface);
      }

      .header-icon {
        font-size: 1.25rem;
        color: var(--m3-primary);
      }

      .close-button {
        background: transparent;
        border: none;
        color: var(--m3-on-surface-variant);
        font-size: 1.15rem;
        cursor: pointer;
        padding: 0.25rem 0.5rem;
        border-radius: 50%;
        transition:
          color 0.15s ease,
          background-color 0.15s ease;
      }

      .close-button:hover {
        color: var(--m3-on-surface);
        background: var(--m3-surface-container-highest);
      }

      .modal-body {
        padding: 1.25rem 1.5rem;
        overflow-y: auto;
        overscroll-behavior: contain;
        -webkit-overflow-scrolling: touch;
        flex: 1 1 auto;
        min-height: 0;
        display: flex;
        flex-direction: column;
        gap: 1.25rem;
      }

      .modal-body > * {
        flex-shrink: 0;
      }

      .alert-banner {
        display: flex;
        gap: 0.75rem;
        padding: 0.75rem 1rem;
        border-radius: 12px;
        font-size: 0.85rem;
      }

      .alert-banner.warning {
        background: var(--kit-warning-subtle);
        border: 1px solid var(--kit-warning-border);
        color: var(--kit-warning);
      }

      .alert-banner.danger {
        background: var(--kit-danger-subtle);
        border: 1px solid var(--kit-danger-border);
        color: var(--kit-danger);
      }

      .banner-icon {
        font-size: 1.15rem;
      }

      .setting-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
      }

      .master-switch-row {
        background: var(--m3-surface-container-low);
        padding: 0.85rem 1rem;
        border-radius: 16px;
        border: 1px solid var(--m3-outline-variant);
      }

      .status-chip {
        font-size: 0.7rem;
        padding: 0.2rem 0.55rem;
        border-radius: 12px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }

      .status-chip.active {
        background: var(--kit-success-subtle);
        color: var(--kit-success);
        border: 1px solid var(--kit-success-border);
      }

      .status-chip.inactive {
        background: var(--m3-surface-container-highest);
        color: var(--m3-on-surface-variant);
        border: 1px solid var(--m3-outline-variant);
      }

      .btn-toggle {
        width: 44px;
        min-width: 44px;
        height: 24px;
        flex-shrink: 0;
        border-radius: 12px;
        border: 1px solid transparent;
        cursor: pointer;
        position: relative;
        transition:
          background 0.2s ease,
          border-color 0.2s ease;
      }

      .btn-toggle.active {
        background: var(--m3-primary);
        border-color: var(--m3-primary);
      }

      .btn-toggle.inactive {
        background: var(--m3-surface-container-highest);
        border-color: var(--m3-outline-variant);
      }

      .toggle-knob {
        position: absolute;
        top: 2px;
        left: 2px;
        width: 18px;
        height: 18px;
        border-radius: 50%;
        background: #ffffff;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
        transition: transform 0.2s ease;
      }

      .btn-toggle.active .toggle-knob {
        transform: translateX(20px);
        background: var(--m3-on-primary);
      }

      .setting-section {
        display: flex;
        flex-direction: column;
        gap: 0.4rem;
      }

      .section-header-row {
        background: var(--m3-surface-container-low);
        padding: 0.75rem 1rem;
        border-radius: 14px;
        border: 1px solid var(--m3-outline-variant);
      }

      .section-collapse-btn {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        width: 100%;
        text-align: left;
        color: inherit;
        font-family: inherit;
        cursor: pointer;
        transition: border-color 0.15s ease;
      }

      .section-collapse-btn:hover {
        border-color: var(--m3-primary);
      }

      .section-collapse-text {
        min-width: 0;
        flex: 1;
      }

      .deals-header-right {
        display: flex;
        align-items: center;
        gap: 0.45rem;
        flex-shrink: 0;
      }

      .deals-summary-badge {
        font-size: 0.6875rem;
        font-weight: 600;
        padding: 0.175rem 0.55rem;
        border-radius: 999px;
        background: var(--m3-surface-container-highest);
        color: var(--m3-on-surface-variant);
        border: 1px solid var(--m3-outline-variant);
        white-space: nowrap;
      }

      .deals-chevron {
        color: var(--m3-on-surface-variant);
        transition: transform 0.2s ease;
      }

      .deals-chevron.expanded {
        transform: rotate(180deg);
      }

      .setting-card-group {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
        background: var(--m3-surface-container-low);
        border: 1px solid var(--m3-outline-variant);
        border-radius: 14px;
        padding: 0.85rem 1rem;
      }

      .setting-toggle-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        cursor: pointer;
      }

      .setting-text {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 0.25rem;
      }

      .section-label {
        font-size: 0.8rem;
        font-weight: 600;
        color: var(--m3-on-surface-variant);
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }

      .segmented-group {
        display: flex;
        background: var(--m3-surface-container-low);
        border: 1px solid var(--m3-outline-variant);
        border-radius: 14px;
        padding: 3px;
        gap: 3px;
      }

      .segmented-btn {
        flex: 1;
        background: transparent;
        border: none;
        color: var(--m3-on-surface-variant);
        padding: 0.5rem 0.6rem;
        font-size: 0.8rem;
        font-weight: 500;
        border-radius: 10px;
        cursor: pointer;
        transition: all 0.15s ease;
      }

      .segmented-btn:hover {
        color: var(--m3-on-surface);
      }

      .segmented-btn.active {
        background: var(--m3-surface-container-highest);
        color: var(--m3-on-surface);
        font-weight: 600;
      }

      :host-context(.theme-light) .segmented-btn.active {
        background: #ffffff;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
      }

      .chip-group {
        display: flex;
        flex-wrap: wrap;
        gap: 0.4rem;
      }

      .filter-chip {
        background: var(--m3-surface-container-low);
        border: 1px solid var(--m3-outline-variant);
        color: var(--m3-on-surface-variant);
        padding: 0.35rem 0.75rem;
        font-size: 0.8rem;
        border-radius: 9999px;
        cursor: pointer;
        transition: all 0.15s ease;
      }

      .filter-chip:hover {
        color: var(--m3-on-surface);
        border-color: var(--m3-outline);
      }

      .filter-chip.active {
        background: var(--m3-primary-container);
        border-color: var(--m3-primary);
        color: var(--m3-on-primary-container);
        font-weight: 600;
      }

      .price-input-wrapper {
        position: relative;
        display: flex;
        align-items: center;
        width: 140px;
      }

      .currency-symbol {
        position: absolute;
        left: 0.75rem;
        color: var(--m3-on-surface-variant);
        font-size: 0.9rem;
      }

      .price-input {
        width: 100%;
        background: var(--m3-surface-container-low);
        border: 1px solid var(--m3-outline-variant);
        border-radius: 12px;
        padding: 0.45rem 0.75rem 0.45rem 1.6rem;
        color: var(--m3-on-surface);
        font-size: 0.85rem;
      }

      .price-input:focus {
        outline: none;
        border-color: var(--m3-primary);
        box-shadow: 0 0 0 2px var(--m3-primary-container);
      }

      .test-alert-box {
        background: var(--m3-surface-container-low);
        border: 1px solid var(--m3-outline-variant);
        border-radius: 14px;
        padding: 0.75rem 1rem;
      }

      .modal-footer {
        padding: 0.85rem 1.5rem;
        border-top: 1px solid var(--m3-outline-variant);
        display: flex;
        align-items: center;
        flex-shrink: 0;
      }

      .btn-primary {
        background: var(--m3-primary);
        color: var(--m3-on-primary);
        border: none;
        padding: 0.5rem 1.15rem;
        border-radius: 12px;
        font-size: 0.85rem;
        font-weight: 600;
        cursor: pointer;
        transition: opacity 0.15s ease;
      }

      .btn-primary:hover:not(:disabled) {
        opacity: 0.9;
      }

      .btn-primary:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      .btn-secondary {
        background: var(--m3-surface-container-low);
        color: var(--m3-on-surface);
        border: 1px solid var(--m3-outline-variant);
        padding: 0.5rem 1rem;
        border-radius: 12px;
        font-size: 0.85rem;
        cursor: pointer;
        transition: background 0.15s ease;
      }

      .btn-secondary:hover:not(:disabled) {
        background: var(--m3-surface-container);
      }

      .btn-text {
        background: transparent;
        border: none;
        color: var(--m3-primary);
        cursor: pointer;
        padding: 0;
      }

      .text-muted {
        color: var(--m3-on-surface-variant);
      }

      .text-success {
        color: var(--kit-success);
      }

      .text-danger {
        color: var(--kit-danger);
      }
    `,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NotificationSettingsModalComponent {
  public readonly embedded = input<boolean>(false);
  public readonly back = output<void>();
  public readonly close = output<void>();

  public readonly notificationService = inject(NotificationService);
  private readonly destroyRef = inject(DestroyRef);

  public readonly platforms = COMMON_PLATFORMS;
  public readonly discountOptions = [0, 15, 20, 25, 50];
  public readonly storeOptions = ['VGP', 'PNP Games'];

  public readonly isTestingAlert = signal<boolean>(false);
  public readonly testMessage = signal<string | null>(null);
  public readonly testSuccess = signal<boolean>(false);
  public readonly saveMessage = signal<string | null>(null);
  public readonly isClosing = signal<boolean>(false);
  public readonly dealsExpanded = signal<boolean>(false);

  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private saveCloseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.closeTimer !== null) {
        clearTimeout(this.closeTimer);
        this.closeTimer = null;
      }
      if (this.saveCloseTimer !== null) {
        clearTimeout(this.saveCloseTimer);
        this.saveCloseTimer = null;
      }
    });
  }

  private readonly _localPrefs = signal<DealNotificationPreferences>({
    ...this.notificationService.preferences(),
  });

  public get localPrefs(): DealNotificationPreferences {
    return this._localPrefs();
  }
  public set localPrefs(value: DealNotificationPreferences) {
    this._localPrefs.set(value);
  }

  public toggleDealsExpanded(): void {
    this.dealsExpanded.update((v) => !v);
  }

  public dealsSummary(): string {
    let scopeLabel = 'All Seeking';
    switch (this.localPrefs.scope) {
      case 'priority_seeking_only':
        scopeLabel = 'Priority Seeking';
        break;
      case 'seeking_and_unowned':
        scopeLabel = 'Seeking + Unowned';
        break;
      case 'all':
        scopeLabel = 'All Games';
        break;
    }
    const discLabel =
      this.localPrefs.minDiscountPct === 0
        ? 'Any Deal'
        : `${this.localPrefs.minDiscountPct}%+ Off`;
    return `${scopeLabel} · ${discLabel}`;
  }

  public scopeDescription(): string {
    switch (this.localPrefs.scope) {
      case 'priority_seeking_only':
        return 'Alerts will only trigger for high-priority target games marked Priority Seeking.';
      case 'all_seeking':
      case 'seeking_only':
        return 'Alerts will trigger for both Priority Seeking and Seeking wishlist games.';
      case 'seeking_and_unowned':
        return 'Alerts will trigger for Seeking wishlist games plus any unowned game.';
      case 'all':
        return 'Alerts will trigger for any game on sale, regardless of collection ownership.';
      default:
        return '';
    }
  }

  public maxPriceDollars(): number | null {
    if (
      this.localPrefs.maxPriceCents === null ||
      this.localPrefs.maxPriceCents === undefined
    ) {
      return null;
    }
    return Math.round(this.localPrefs.maxPriceCents / 100);
  }

  public requestClose(): void {
    if (this.embedded()) {
      this.back.emit();
      return;
    }
    if (this.isClosing()) return;
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: no-preference)').matches ===
        true
    ) {
      this.isClosing.set(true);
      this.closeTimer = setTimeout(() => {
        this.closeTimer = null;
        this.isClosing.set(false);
        this.close.emit();
      }, 200);
      return;
    }
    this.close.emit();
  }

  public onBackdropClick(event: MouseEvent): void {
    if (!this.embedded() && event.target === event.currentTarget) {
      this.requestClose();
    }
  }

  @HostListener('window:keydown.escape')
  public onEscapeKey(): void {
    if (!this.embedded()) {
      this.requestClose();
    }
  }

  public async onToggleMaster(enable: boolean): Promise<void> {
    this.testMessage.set(null);
    if (enable) {
      const ok = await this.notificationService.enableNotifications();
      if (ok) {
        this._localPrefs.update((p) => ({ ...p, enabled: true }));
      }
    } else {
      const ok = await this.notificationService.disableNotifications();
      if (ok) {
        this._localPrefs.update((p) => ({ ...p, enabled: false }));
      }
    }
  }

  public setScope(
    scope:
      | 'priority_seeking_only'
      | 'all_seeking'
      | 'seeking_only'
      | 'seeking_and_unowned'
      | 'all',
  ): void {
    this._localPrefs.update((p) => ({ ...p, scope }));
  }

  public setMinDiscount(disc: number): void {
    this._localPrefs.update((p) => ({ ...p, minDiscountPct: disc }));
  }

  public isStoreSelected(store: string): boolean {
    return this.localPrefs.stores.includes(store);
  }

  public toggleStore(store: string): void {
    if (this.isStoreSelected(store)) {
      if (this.localPrefs.stores.length > 1) {
        this._localPrefs.update((p) => ({
          ...p,
          stores: p.stores.filter((s) => s !== store),
        }));
      }
    } else {
      this._localPrefs.update((p) => ({
        ...p,
        stores: [...p.stores, store],
      }));
    }
  }

  public onPriceChange(value: number | null): void {
    if (value === null || value === undefined || isNaN(value) || value <= 0) {
      this._localPrefs.update((p) => ({ ...p, maxPriceCents: null }));
    } else {
      this._localPrefs.update((p) => ({
        ...p,
        maxPriceCents: Math.round(value * 100),
      }));
    }
  }

  public clearMaxPrice(): void {
    this._localPrefs.update((p) => ({ ...p, maxPriceCents: null }));
  }

  public isPlatformSelected(id: number): boolean {
    return this.localPrefs.platformIds.includes(id);
  }

  public togglePlatform(id: number): void {
    if (this.isPlatformSelected(id)) {
      this._localPrefs.update((p) => ({
        ...p,
        platformIds: p.platformIds.filter((platId) => platId !== id),
      }));
    } else {
      this._localPrefs.update((p) => ({
        ...p,
        platformIds: [...p.platformIds, id],
      }));
    }
  }

  public toggleAllPlatforms(): void {
    if (this.localPrefs.platformIds.length === 0) {
      this._localPrefs.update((p) => ({ ...p, platformIds: [26, 33] }));
    } else {
      this._localPrefs.update((p) => ({ ...p, platformIds: [] }));
    }
  }

  public async onSendTest(): Promise<void> {
    this.isTestingAlert.set(true);
    this.testMessage.set(null);
    try {
      const ok = await this.notificationService.sendTestAlert();
      this.testSuccess.set(ok);
      const okMsg = this.notificationService.lastTestMessage?.();
      const err = this.notificationService.lastTestError?.();
      this.testMessage.set(
        ok
          ? okMsg || '✓ Test alert sent! Check your notification tray.'
          : err
            ? `Failed: ${err}`
            : 'Failed to send test alert. Verify site permissions or VAPID configuration.',
      );
    } finally {
      this.isTestingAlert.set(false);
    }
  }

  public getPhysicalScope(
    key: 'seeking' | 'uncataloged' | 'special_editions' | 'unowned',
  ): boolean {
    const scope = this.localPrefs.physical_announcement_scope;
    const val = scope?.[key];
    return val !== undefined ? val : key !== 'unowned';
  }

  public togglePhysicalScope(
    key: 'seeking' | 'uncataloged' | 'special_editions' | 'unowned',
  ): void {
    const nextVal = !this.getPhysicalScope(key);
    this._localPrefs.update((p) => ({
      ...p,
      physical_announcement_scope: {
        seeking: true,
        uncataloged: true,
        special_editions: true,
        unowned: false,
        ...p.physical_announcement_scope,
        [key]: nextVal,
      },
    }));
  }

  public toggleNotifyGameReleases(): void {
    this._localPrefs.update((p) => ({
      ...p,
      notify_game_releases: p.notify_game_releases === false ? true : false,
    }));
  }

  public effectiveLaunchDayScope(): LaunchDayScope {
    const raw = this.localPrefs.launch_day_scope;
    if (raw === 'priority_and_ordered' || raw === 'tracked_only') {
      return raw;
    }
    return 'tracked_and_series';
  }

  public setLaunchDayScope(scope: LaunchDayScope): void {
    this._localPrefs.update((p) => ({
      ...p,
      launch_day_scope: scope,
    }));
  }

  public toggleNotifyWatchedSeries(): void {
    this._localPrefs.update((p) => ({
      ...p,
      notify_watched_series: p.notify_watched_series === false ? true : false,
    }));
  }

  public toggleNotifyPhysicalAnnouncements(): void {
    this._localPrefs.update((p) => ({
      ...p,
      notify_physical_announcements:
        p.notify_physical_announcements === false ? true : false,
    }));
  }

  public async onSavePreferences(): Promise<void> {
    const ok = await this.notificationService.updatePreferences(
      this.localPrefs,
    );
    if (ok) {
      this.saveMessage.set('✓ Saved!');
      this.saveCloseTimer = setTimeout(() => {
        this.saveCloseTimer = null;
        this.saveMessage.set(null);
        this.requestClose();
      }, 700);
    } else {
      this.saveMessage.set('Failed to save preferences.');
    }
  }
}
