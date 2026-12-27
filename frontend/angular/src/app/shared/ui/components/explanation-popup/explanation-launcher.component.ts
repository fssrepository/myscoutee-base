import { DialogComponent, type DialogViewConfig } from '@fssrepository/myscoutee-components';
import { SETUP_LAUNCHER, myScouteeTourDialogOptions } from '@common/app/shared/ui/components/explanation-popup/guide-dialog-options';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { Component, DestroyRef, ElementRef, Input, afterEveryRender, computed, inject, signal, untracked, ChangeDetectionStrategy } from '@angular/core';
import {
  FloatingLauncherComponent,
  IndicatorComponent,
  type IndicatorTone,
  I18nPipe,
  PopupPresenceStore,
  type AppMenuDragPosition,
  type AppMenuTrigger
} from '@fssrepository/myscoutee-components';

@Component({ selector: 'app-explanation-launcher', standalone: true,
  imports: [FloatingLauncherComponent, DialogComponent, IndicatorComponent, I18nPipe],
  template: `
    @if (guide.popupOpen() && (guide.loading() || (setup && !guide.hasVisiblePopup()))) {
      <div class="explanation-guide-loading" role="status" aria-busy="true"
        [style.z-index]="layer() - 1" [attr.aria-label]="'loading.explanation.content' | i18n">
        @if (guide.loading()) {
          <app-indicator kind="load-ring" state="loading" [tone]="loadingTone"></app-indicator>
        }
      </div>
    }
    @if (guide.launcherVisible() || setup?.launcherVisible()) {
      <div class="floating-launcher-rail" data-guide-surface="landing.guide" [class.is-embedded]="embedded" [class.with-setup]="!!setup" [style.z-index]="layer()">
        @if (setup && setup.launcherVisible()) {
          <app-floating-launcher class="setup-launcher" data-guide-field="setup-launcher"
            [trigger]="setupTrigger()" [position]="setup.dragPosition()" [layer]="layer()"
            (positionChange)="setup.dragPosition.set($event)" (dismissed)="setup.launcherDismissed.set(true)"
            (itemSelect)="$event.sourceEvent.stopPropagation(); guide.closePopup(); setup.open()"></app-floating-launcher>
        }
        @if (guide.launcherVisible()) {
        <app-floating-launcher class="explanation-guide-menu" data-guide-field="guide-launcher" [style.visibility]="guide.popupOpen() ? 'visible' : null" [trigger]="trigger()" [position]="position()" [layer]="layer()"
          (positionChange)="position.set($event)" (dismissed)="guide.dismissLauncher()"
          (itemSelect)="$event.sourceEvent.stopPropagation(); guide.openCurrent()"></app-floating-launcher>
        }
      </div>
    }
    @if (guide.popupOpen() && !guide.loading()) {
      <app-dialog [dialog]="contentDialog()" [style.--explanation-guide-layer]="layer() + 1"></app-dialog>
    }`,
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './explanation-launcher.component.scss'
})
export class ExplanationLauncherComponent {
  @Input() embedded = false;
  @Input() introduce = false;
  @Input() loadingTone: IndicatorTone = 'bright';
  protected readonly guide = inject(ExplanationGuideService);
  protected readonly setup = inject(SETUP_LAUNCHER, { optional: true });
  private readonly popups = inject(PopupPresenceStore);
  protected readonly position = signal<AppMenuDragPosition>({ x: 0, y: 0 });
  private readonly tourOptions = myScouteeTourDialogOptions();
  private readonly tourActions = {
    close: () => this.guide.closePopup(), empty: () => this.guide.showNoGuide(),
    visibleChange: (visible: boolean) => this.guide.setTourVisible(visible),
    stepChange: (index: number) => this.guide.setStepIndex(index)
  };
  protected readonly contentDialog = computed<DialogViewConfig>(() => this.guide.popupMode() === 'tour'
    ? { mode: 'tour', model: this.guide.dialogModel(), options: this.tourOptions, actions: this.tourActions }
    : { mode: 'explanation', model: this.guide.explanationModel(), actions: { close: this.tourActions.close } });
  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterEveryRender({ read: () => {
      if (this.setup?.guideRequested() && !this.guide.popupOpen()) {
        // A new sign-in action can introduce setup after the guide was dragged away.
        // Keep the user's explicit guide-enabled preference.
        untracked(() => this.guide.beginVisit());
        const setupButton = host.querySelector<HTMLElement>('.setup-launcher button');
        if (this.guide.launcherVisible() && setupButton?.getClientRects().length) untracked(() => this.guide.openCurrent());
      }
      // Once offered (or skipped for a returning visitor), stop measuring the
      // launcher on subsequent renders. Eligibility belongs to the guide.
      if (!this.introduce || !this.guide.canOfferLauncherIntroduction()) return;
      const button = host.querySelector<HTMLElement>('.explanation-guide-menu button');
      if (button?.getClientRects().length && getComputedStyle(button).visibility !== 'hidden') {
        untracked(() => this.guide.offerLauncherIntroduction());
      }
    } });
    inject(DestroyRef).onDestroy(() => {
      if (this.guide.currentContextKey() === 'landing.guide') this.guide.closePopup();
    });
  }
  protected readonly layer = computed(() => Math.max(24060, this.popups.topLayer() + 2));
  protected readonly setupTrigger = computed<AppMenuTrigger>(() => ({
    id: 'app-setup', icon: this.setup!.launcherIcon(), palette: this.setup!.launcherPalette(),
    counter: this.setup!.missingCount(), hideLabel: true, action: 'custom', ariaLabel: 'app.setup.title'
  }));
  // Opening/loading/positioning are already guide mode; keep its launcher stable.
  protected readonly trigger = computed<AppMenuTrigger>(() => ({
    id: 'explanation-guide', icon: 'tips_and_updates',
    palette: this.guide.popupOpen() ? 'brand' : 'neutral-strong', action: 'custom',
    hideLabel: true, ariaLabel: 'explanations'
  }));
}
