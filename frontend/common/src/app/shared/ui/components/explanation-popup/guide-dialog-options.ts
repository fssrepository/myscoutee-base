import { inject, InjectionToken, type Signal, type WritableSignal } from '@platform/runtime';
import type { AppMenuDragPosition, AppMenuPalette, TourDialogOptions } from '@fssrepository/myscoutee-components';

export const SETUP_LAUNCHER = new InjectionToken<{
  launcherVisible: Signal<boolean>;
  launcherIcon: Signal<string>;
  launcherPalette: Signal<AppMenuPalette>;
  launcherDismissed: WritableSignal<boolean>;
  guideRequested: WritableSignal<boolean>;
  dragPosition: WritableSignal<AppMenuDragPosition>;
  missingCount: Signal<number>;
  open(): void;
}>('Setup launcher');

export function myScouteeTourDialogOptions(): TourDialogOptions {
  const setup = inject(SETUP_LAUNCHER, { optional: true });
  const setupOptions: TourDialogOptions = setup ? {
    trailingStepIds: ['close', 'setup-launcher'],
    requestedStepId: () => setup.guideRequested() ? 'setup-launcher' : null,
    onRequestedStepSelected: () => setup.guideRequested.set(false),
    resolveField: (field, _root, isRendered) => {
      if (field.id !== 'setup-launcher') return undefined;
      return Array.from(document.querySelectorAll<HTMLElement>('app-explanation-launcher [data-guide-field="setup-launcher"]'))
        .find(isRendered) ?? null;
    },
  } : {};
  return {
    ...setupOptions,
    ignoreClickSelector: '.floating-launcher-rail',
    resolveSurface: (contextKey, isRendered) => {
      if (contextKey === 'landing.guide') {
        return document.querySelector<HTMLElement>('app-explanation-launcher [data-guide-surface="landing.guide"]');
      }
      const popups = Array.from(document.querySelectorAll<HTMLElement>('.ui-popup'))
        .filter(popup => isRendered(popup))
        .sort((left, right) => Number(getComputedStyle(left).zIndex) - Number(getComputedStyle(right).zIndex));
      const context = contextKey;
      if (context?.startsWith('landing.')) {
        const surface = document.querySelector<HTMLElement>(`[data-guide-surface="${context}"]`);
        const topPopup = popups[popups.length - 1];
        if (surface && isRendered(surface) && (!topPopup || topPopup.contains(surface))) {
          return topPopup ?? surface;
        }
      }
      return popups[popups.length - 1]
        ?? document.querySelector<HTMLElement>('.user-menu-panel.open[data-guide-surface]')
        ?? document.querySelector<HTMLElement>('[data-guide-surface]');
    }
  };
}
