import '../../../../../test-setup';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NotificationSettingsModalComponent } from './notification-settings-modal.component';
import { NotificationService } from '../../../../core/services/notification.service';
import { signal } from '@angular/core';
import { DealNotificationPreferences } from '../../../../core/models/collection.models';

describe('NotificationSettingsModalComponent', () => {
  let component: NotificationSettingsModalComponent;
  let fixture: ComponentFixture<NotificationSettingsModalComponent>;
  let mockNotificationService: {
    isSupported: ReturnType<typeof signal<boolean>>;
    isSubscribed: ReturnType<typeof signal<boolean>>;
    permissionState: ReturnType<typeof signal<NotificationPermission>>;
    preferences: ReturnType<typeof signal<DealNotificationPreferences>>;
    isProcessing: ReturnType<typeof signal<boolean>>;
    lastTestError: ReturnType<typeof signal<string | null>>;
    lastTestMessage: ReturnType<typeof signal<string | null>>;
    enableNotifications: ReturnType<typeof vi.fn>;
    disableNotifications: ReturnType<typeof vi.fn>;
    updatePreferences: ReturnType<typeof vi.fn>;
    sendTestAlert: ReturnType<typeof vi.fn>;
  };

  const defaultPrefs: DealNotificationPreferences = {
    enabled: true,
    scope: 'seeking_only',
    minDiscountPct: 20,
    maxPriceCents: null,
    platformIds: [],
    stores: ['VGP', 'PNP Games'],
  };

  beforeEach(() => {
    mockNotificationService = {
      isSupported: signal(true),
      isSubscribed: signal(true),
      permissionState: signal('granted'),
      preferences: signal(defaultPrefs),
      isProcessing: signal(false),
      lastTestError: signal<string | null>(null),
      lastTestMessage: signal<string | null>(null),
      enableNotifications: vi.fn().mockResolvedValue(true),
      disableNotifications: vi.fn().mockResolvedValue(true),
      updatePreferences: vi.fn().mockResolvedValue(true),
      sendTestAlert: vi.fn().mockResolvedValue(true),
    };

    TestBed.configureTestingModule({
      imports: [NotificationSettingsModalComponent],
      providers: [
        { provide: NotificationService, useValue: mockNotificationService },
      ],
    });

    fixture = TestBed.createComponent(NotificationSettingsModalComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create and render settings modal', () => {
    expect(component).toBeTruthy();
    const titleEl = fixture.nativeElement.querySelector('.modal-title');
    expect(titleEl?.textContent).toContain('Notifications & Alerts');
  });

  it('should toggle physical scope options', () => {
    expect(component.getPhysicalScope('seeking')).toBe(true);
    component.togglePhysicalScope('seeking');
    expect(component.getPhysicalScope('seeking')).toBe(false);

    expect(component.getPhysicalScope('unowned')).toBe(false);
    component.togglePhysicalScope('unowned');
    expect(component.getPhysicalScope('unowned')).toBe(true);
  });

  it('should render toggle buttons for physical announcement scopes', () => {
    const scopeRows = fixture.nativeElement.querySelectorAll(
      '.setting-card-group .setting-toggle-row',
    );
    expect(scopeRows.length).toBe(4);

    const firstToggleBtn = scopeRows[0].querySelector('button.btn-toggle');
    expect(firstToggleBtn?.classList.contains('active')).toBe(true);

    firstToggleBtn?.click();
    fixture.detectChanges();

    expect(component.getPhysicalScope('seeking')).toBe(false);
    expect(firstToggleBtn?.classList.contains('inactive')).toBe(true);
  });

  it('should toggle watched series addition notifications', () => {
    expect(component.localPrefs.notify_watched_series).not.toBe(false);
    component.toggleNotifyWatchedSeries();
    expect(component.localPrefs.notify_watched_series).toBe(false);
    component.toggleNotifyWatchedSeries();
    expect(component.localPrefs.notify_watched_series).toBe(true);
  });

  it('should configure launch day notification scope and persist on save', async () => {
    expect(component.effectiveLaunchDayScope()).toBe('tracked_and_series');
    const scopeGroup = fixture.nativeElement.querySelector(
      '[data-testid="launch-day-scope-group"]',
    );
    expect(scopeGroup).toBeTruthy();
    expect(scopeGroup.textContent).toContain('Tracked + Watched Series');
    expect(scopeGroup.textContent).toContain('Tracked Only');
    expect(scopeGroup.textContent).toContain('Priority & Ordered');
    expect(scopeGroup.textContent).toContain('Default:');

    component.setLaunchDayScope('priority_and_ordered');
    fixture.detectChanges();
    expect(component.localPrefs.launch_day_scope).toBe('priority_and_ordered');

    await component.onSavePreferences();
    expect(mockNotificationService.updatePreferences).toHaveBeenCalledWith(
      expect.objectContaining({ launch_day_scope: 'priority_and_ordered' }),
    );
  });

  it('should update local dimension choices', () => {
    component.setScope('seeking_and_unowned');
    expect(component.localPrefs.scope).toBe('seeking_and_unowned');

    component.setMinDiscount(50);
    expect(component.localPrefs.minDiscountPct).toBe(50);

    component.onPriceChange(45);
    expect(component.localPrefs.maxPriceCents).toBe(4500);
    expect(component.maxPriceDollars()).toBe(45);

    component.clearMaxPrice();
    expect(component.localPrefs.maxPriceCents).toBeNull();
  });

  it('should toggle store selections while preserving at least one', () => {
    expect(component.isStoreSelected('VGP')).toBe(true);
    component.toggleStore('VGP');
    expect(component.isStoreSelected('VGP')).toBe(false);

    component.toggleStore('VGP');
    expect(component.isStoreSelected('VGP')).toBe(true);
  });

  it('should toggle platform selection', () => {
    expect(component.localPrefs.platformIds.length).toBe(0);
    component.toggleAllPlatforms();
    expect(component.localPrefs.platformIds).toContain(26);

    component.togglePlatform(28);
    expect(component.isPlatformSelected(28)).toBe(true);
  });

  it('should dispatch test alert and report status', async () => {
    await component.onSendTest();
    expect(mockNotificationService.sendTestAlert).toHaveBeenCalled();
    expect(component.testSuccess()).toBe(true);
    expect(component.testMessage()).toContain('Test alert sent');

    mockNotificationService.lastTestMessage.set(
      '✓ Test alert delivered to this device!',
    );
    await component.onSendTest();
    expect(component.testMessage()).toBe(
      '✓ Test alert delivered to this device!',
    );
  });

  it('should save preferences and close modal', async () => {
    component.setScope('all');
    await component.onSavePreferences();

    expect(mockNotificationService.updatePreferences).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'all' }),
    );
    expect(component.saveMessage()).toBe('✓ Saved!');
  });

  it('should emit close on escape key and backdrop click', () => {
    let closed = false;
    component.close.subscribe(() => {
      closed = true;
    });

    component.onEscapeKey();
    expect(closed).toBe(true);

    closed = false;
    const mockBackdropEvent = {
      target: fixture.nativeElement.querySelector('.modal-backdrop'),
      currentTarget: fixture.nativeElement.querySelector('.modal-backdrop'),
    } as unknown as MouseEvent;
    component.onBackdropClick(mockBackdropEvent);
    expect(closed).toBe(true);
  });

  it('should apply embedded-backdrop and embedded-card classes when embedded is true', () => {
    fixture.componentRef.setInput('embedded', true);
    fixture.detectChanges();

    const backdropEl = fixture.nativeElement.querySelector(
      '.modal-backdrop',
    ) as HTMLElement;
    const cardEl = fixture.nativeElement.querySelector(
      '.modal-card',
    ) as HTMLElement;
    const bodyEl = fixture.nativeElement.querySelector(
      '.modal-body',
    ) as HTMLElement;

    expect(backdropEl.classList.contains('embedded-backdrop')).toBe(true);
    expect(backdropEl.getAttribute('role')).toBeNull();
    expect(cardEl.classList.contains('embedded-card')).toBe(true);
    expect(bodyEl).toBeTruthy();
  });

  it('should collapse retail deal filters by default with summary badge and expand on click', () => {
    expect(component.dealsExpanded()).toBe(false);
    expect(
      fixture.nativeElement.querySelector(
        '[data-testid="deals-filters-panel"]',
      ),
    ).toBeNull();

    const toggleBtn = fixture.nativeElement.querySelector(
      '[data-testid="toggle-deals-filters-btn"]',
    ) as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn.textContent).toContain('All Seeking · 20%+ Off');

    toggleBtn.click();
    fixture.detectChanges();

    expect(component.dealsExpanded()).toBe(true);
    expect(
      fixture.nativeElement.querySelector(
        '[data-testid="deals-filters-panel"] .segmented-group',
      ),
    ).toBeTruthy();
  });
});
