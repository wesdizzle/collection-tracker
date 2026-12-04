import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  OnDestroy,
  computed,
  inject,
  signal,
} from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { SwUpdate } from '@angular/service-worker';
import { KitPwaInstallPromptComponent } from '@wesdizzle/app-kit/angular';
import { ConfirmationDialogComponent } from './shared/components/confirmation-dialog/confirmation-dialog.component';
import { CommandPaletteComponent } from './shared/components/command-palette/command-palette.component';
import { BrandingService } from './core/services/branding.service';
import { DialogService } from './core/services/dialog.service';
import { CommandPaletteService } from './core/services/command-palette.service';
import { NotificationService } from './core/services/notification.service';

@Component({
  selector: 'app-root',
  imports: [
    RouterOutlet,
    ConfirmationDialogComponent,
    CommandPaletteComponent,
    KitPwaInstallPromptComponent,
  ],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppComponent implements OnDestroy {
  public title = 'tracker';
  public readonly branding = inject(BrandingService);
  private readonly dialogService = inject(DialogService);
  private readonly commandPaletteService = inject(CommandPaletteService);
  private readonly notificationService = inject(NotificationService);
  private readonly swUpdate = inject(SwUpdate, { optional: true });
  public readonly dialogState = this.dialogService.dialogState;
  public readonly paletteRequested = signal(false);
  public readonly paletteOpen = computed(
    () => this.paletteRequested() || this.commandPaletteService.isOpen(),
  );
  private visibilityListener?: () => void;

  constructor() {
    if (this.swUpdate?.isEnabled) {
      this.swUpdate.versionUpdates.subscribe((event) => {
        if (event.type === 'VERSION_READY') {
          this.swUpdate?.activateUpdate().then(() => {
            if (typeof window !== 'undefined') {
              window.location.reload();
            }
          });
        }
      });
      this.swUpdate.checkForUpdate?.().catch(() => {});
      if (typeof document !== 'undefined') {
        this.visibilityListener = () => {
          if (document.visibilityState === 'visible') {
            this.swUpdate?.checkForUpdate?.().catch(() => {});
          }
        };
        document.addEventListener('visibilitychange', this.visibilityListener);
      }
    }
  }

  ngOnDestroy(): void {
    if (typeof document !== 'undefined' && this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = undefined;
    }
  }

  @HostListener('window:keydown', ['$event'])
  public onGlobalKeydown(event: KeyboardEvent): void {
    if (
      !this.paletteRequested() &&
      (event.metaKey || event.ctrlKey) &&
      event.key.toLowerCase() === 'k'
    ) {
      event.preventDefault();
      this.paletteRequested.set(true);
      this.commandPaletteService.open();
    }
  }

  onConfirm(value?: string | number) {
    const state = this.dialogState();
    if (state.onConfirm) {
      state.onConfirm(value);
    }
    this.dialogService.closeDialog();
  }

  onCancel() {
    this.dialogService.closeDialog();
  }
}
