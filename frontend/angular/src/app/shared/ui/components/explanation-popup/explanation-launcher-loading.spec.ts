import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { TestBed } from '@angular/core/testing';
import { SETUP_LAUNCHER } from '@common/app/shared/ui/components/explanation-popup/guide-dialog-options';
import { Component, Input, signal } from '@angular/core';
import { ExplanationLauncherComponent } from './explanation-launcher.component';
import { FloatingLauncherComponent, PopupPresenceStore, IndicatorComponent, DialogComponent, type DialogViewConfig } from '@fssrepository/myscoutee-components';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';

import { RouteDelayService } from '@common/app/shared/core/base/services/platform/route-delay.service';

import { By } from '@angular/platform-browser';

describe('Guide launcher loading indication', () => {
  it('renders the shared ring while content is pending, before the deferred popup, and removes it on close', async () => {
    const loading = signal(false);
    const open = signal(false);
    const visible = signal(false);
    const launcherVisible = signal(true);
    TestBed.configureTestingModule({
      imports: [ExplanationLauncherComponent],
      providers: [
        { provide: ExplanationGuideService, useValue: {
          popupOpen: open, loading, launcherVisible,
          popupMode: () => 'tour', dialogModel: () => null,
          hasVisiblePopup: visible, currentContextKey: () => 'landing.home'
        } },
        { provide: PopupPresenceStore, useValue: { topLayer: () => 0 } },
        { provide: RouteDelayService, useValue: { resolveDelayMs: () => 1500, resolveRequestTimeoutMs: () => 3000 } },
        { provide: I18nService, useValue: { translate: (key: string) => key, revision: signal(0) } }
      ]
    });
    await TestBed.compileComponents();
    const fixture = TestBed.createComponent(ExplanationLauncherComponent);
    fixture.detectChanges();
    const rail = fixture.nativeElement.querySelector('.floating-launcher-rail');
    expect(rail.classList.contains('with-setup')).toBe(false);
    expect(rail.querySelector('.explanation-guide-menu button')).not.toBeNull();
    expect(rail.querySelector('.setup-launcher')).toBeNull();
    launcherVisible.set(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.floating-launcher-rail')).toBeNull();
    expect(fixture.nativeElement.querySelector('[role=status]')).toBeNull();
    open.set(true); loading.set(true);
    fixture.detectChanges();
    const overlay = fixture.nativeElement.querySelector('[role=status]');
    expect(overlay?.getAttribute('aria-busy')).toBe('true');
    expect(overlay?.querySelector('.app-indicator--load-ring')).not.toBeNull();
    expect(overlay?.querySelector('.app-indicator-host--tone-bright')).not.toBeNull();
    expect(overlay?.querySelector('.app-indicator--spinner-ring')).toBeNull();
    expect(fixture.debugElement.query(By.directive(IndicatorComponent)).componentInstance.durationMs).toBe(3000);
    expect(fixture.nativeElement.querySelector('app-explanation-popup')).toBeNull();
    // Positioning already loaded content must not flash the loading backdrop.
    loading.set(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.explanation-guide-loading')).toBeNull();
    visible.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.explanation-guide-loading')).toBeNull();
    open.set(false); loading.set(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[role=status]')).toBeNull();
    fixture.destroy();
    TestBed.resetTestingModule();
  });
});

@Component({ selector: 'app-dialog', template: '' })
class TestDialog { @Input() dialog: DialogViewConfig | null = null; }

describe('Guide launcher common dialog binding', () => {
  it('keeps loading separate, passes each prepared model and sends UI actions back to its service', async () => {
    const open = signal(false), loading = signal(false), visible = signal(false), mode = signal('tour');
    const tourModel = {}, explanationModel = {};
    const guide = { popupOpen: open, loading, hasVisiblePopup: visible, popupMode: mode,
      launcherVisible: () => false, currentContextKey: () => 'landing.home',
      dialogModel: () => tourModel, explanationModel: () => explanationModel,
      closePopup: vi.fn(), showNoGuide: vi.fn(), setTourVisible: vi.fn(), setStepIndex: vi.fn() };
    TestBed.configureTestingModule({ imports: [ExplanationLauncherComponent], providers: [
      { provide: ExplanationGuideService, useValue: guide },
      { provide: SETUP_LAUNCHER, useValue: { launcherVisible: () => false, guideRequested: signal(false) } },
      { provide: PopupPresenceStore, useValue: { topLayer: () => 0 } }
    ] }).overrideComponent(ExplanationLauncherComponent, { remove: { imports: [DialogComponent] }, add: { imports: [TestDialog] } });
    const fixture = TestBed.createComponent(ExplanationLauncherComponent);
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.directive(TestDialog))).toBeNull();
    open.set(true); loading.set(true); fixture.detectChanges();
    const shade = fixture.nativeElement.querySelector('[role=status]');
    expect(shade?.getAttribute('aria-busy')).toBe('true');
    expect(fixture.debugElement.query(By.directive(TestDialog))).toBeNull();
    loading.set(false); fixture.detectChanges();
    const dialog = fixture.debugElement.query(By.directive(TestDialog)).componentInstance as TestDialog;
    expect(dialog.dialog?.mode).toBe('tour');
    if (dialog.dialog?.mode !== 'tour') throw Error('Expected tour mode');
    expect(dialog.dialog.model).toBe(tourModel);
    dialog.dialog.actions.stepChange(2); expect(guide.setStepIndex).toHaveBeenCalledExactlyOnceWith(2);
    dialog.dialog.actions.visibleChange(true);
    expect(guide.setTourVisible).toHaveBeenCalledExactlyOnceWith(true);
    dialog.dialog.actions.empty();
    expect(guide.showNoGuide).toHaveBeenCalledOnce();
    visible.set(true); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[role=status]')).toBeNull();
    mode.set('document'); fixture.detectChanges();
    const documentDialog = fixture.debugElement.query(By.directive(TestDialog)).componentInstance as TestDialog;
    expect(documentDialog.dialog?.mode).toBe('explanation');
    if (documentDialog.dialog?.mode !== 'explanation') throw Error('Expected explanation mode');
    expect(documentDialog.dialog.model).toBe(explanationModel);
    documentDialog.dialog.actions.close(); expect(guide.closePopup).toHaveBeenCalledOnce();
    open.set(false); fixture.detectChanges();
    expect(fixture.debugElement.query(By.directive(TestDialog))).toBeNull();
    fixture.destroy();
  });
});

describe('Guide and setup launcher controls', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
  });

  function render() {
    const popupOpen = signal(false);
    const guide = {
      popupOpen, loading: signal(false), launcherVisible: signal(true), hasVisiblePopup: signal(false),
      currentContextKey: signal('home'), popupMode: () => 'tour', dialogModel: () => null,
      openCurrent: vi.fn(() => popupOpen.set(true)), closePopup: vi.fn(() => popupOpen.set(false)),
      dismissLauncher: vi.fn(), beginVisit: vi.fn(), canOfferLauncherIntroduction: vi.fn(() => true),
      offerLauncherIntroduction: vi.fn()
    };
    const setup = {
      launcherVisible: signal(true), launcherIcon: signal('shield'), launcherPalette: signal('orange'),
      missingCount: signal(2), guideRequested: signal(false), dragPosition: signal({ x: 0, y: 0 }),
      launcherDismissed: signal(false), open: vi.fn()
    };
    const topLayer = signal(25000);
    TestBed.configureTestingModule({ imports: [ExplanationLauncherComponent], providers: [
      { provide: ExplanationGuideService, useValue: guide },
      { provide: SETUP_LAUNCHER, useValue: setup },
      { provide: PopupPresenceStore, useValue: { topLayer } },
      { provide: I18nService, useValue: { translate: (key: string) => key, revision: signal(0) } }
    ] });
    const fixture = TestBed.createComponent(ExplanationLauncherComponent);
    fixture.componentRef.setInput('embedded', true);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const launcher = (selector: string) =>
      fixture.debugElement.query(By.css(selector)).componentInstance as FloatingLauncherComponent;
    const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector + ' button')!;
    const show = (selector: string) => {
      vi.spyOn(button(selector), 'getClientRects').mockReturnValue([new DOMRect(10, 10, 40, 40)] as unknown as DOMRectList);
    };
    return { fixture, host, setup, guide, launcher, button, topLayer, show };
  }

  it('distinguishes setup actions from the guide, preserving independent positions and overlay order', () => {
    const { fixture, host, setup, guide, launcher, button, topLayer } = render();
    const rail = host.querySelector<HTMLElement>('.floating-launcher-rail')!;
    expect(rail.classList.contains('is-embedded')).toBe(true);
    expect(rail.style.zIndex).toBe('25002');
    const setupControl = launcher('.setup-launcher');
    const helpControl = launcher('.explanation-guide-menu');
    expect(setupControl.trigger).toMatchObject({ icon: 'shield', palette: 'orange', counter: 2 });
    expect(helpControl.trigger.palette).toBe('neutral-strong');
    setupControl.positionChange.emit({ x: 20, y: 12 });
    helpControl.positionChange.emit({ x: 45, y: 72 });
    topLayer.set(20);
    fixture.detectChanges();
    expect(rail.style.zIndex).toBe('24060');
    expect(setup.dragPosition()).toEqual({ x: 20, y: 12 });
    expect(helpControl.position).toEqual({ x: 45, y: 72 });
    button('.explanation-guide-menu').click();
    fixture.detectChanges();
    expect(guide.openCurrent).toHaveBeenCalledOnce();
    expect(helpControl.trigger.palette).toBe('brand');
    expect(host.querySelector('[role=status]')).not.toBeNull();
    expect(host.querySelector('app-indicator')).toBeNull();
    button('.setup-launcher').click();
    fixture.detectChanges();
    expect(guide.closePopup).toHaveBeenCalledOnce();
    expect(setup.open).toHaveBeenCalledOnce();
    expect(guide.closePopup.mock.invocationCallOrder[0]).toBeLessThan(setup.open.mock.invocationCallOrder[0]);
    setupControl.dismissed.emit();
    expect(setup.launcherDismissed()).toBe(true);
    expect(guide.dismissLauncher).not.toHaveBeenCalled();
    helpControl.dismissed.emit();
    expect(guide.dismissLauncher).toHaveBeenCalledOnce();
  });

  it('waits for a visible launcher before offering the introduction and closes its own introduction on disposal', () => {
    const { fixture, show, button, guide } = render();
    show('.explanation-guide-menu');
    const target = button('.explanation-guide-menu');
    target.style.visibility = 'hidden';
    fixture.componentRef.setInput('introduce', true);
    fixture.detectChanges();
    expect(guide.offerLauncherIntroduction).not.toHaveBeenCalled();
    target.style.visibility = 'visible';
    fixture.componentRef.setInput('embedded', false);
    fixture.detectChanges();
    expect(guide.offerLauncherIntroduction).toHaveBeenCalledOnce();
    guide.canOfferLauncherIntroduction.mockReturnValue(false);
    fixture.componentRef.setInput('embedded', true);
    fixture.detectChanges();
    expect(guide.offerLauncherIntroduction).toHaveBeenCalledOnce();
    guide.currentContextKey.set('landing.guide');
    fixture.destroy();
    expect(guide.closePopup).toHaveBeenCalledOnce();
  });

  it('opens a requested setup tour only when its target exists and leaves a hidden launcher preference intact', () => {
    const { fixture, guide, setup, show } = render();
    setup.guideRequested.set(true);
    guide.launcherVisible.set(false);
    fixture.detectChanges();
    expect(guide.beginVisit).toHaveBeenCalled();
    expect(guide.openCurrent).not.toHaveBeenCalled();
    guide.launcherVisible.set(true);
    fixture.detectChanges();
    expect(guide.openCurrent).not.toHaveBeenCalled();
    show('.setup-launcher');
    fixture.componentRef.setInput('embedded', false);
    fixture.detectChanges();
    expect(guide.openCurrent).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('embedded', true);
    fixture.detectChanges();
    expect(guide.openCurrent).toHaveBeenCalledOnce();
  });

  it('restores a guide-only rail after both launchers were hidden and retains its previous position', () => {
    const { fixture, host, setup, guide, launcher } = render();
    launcher('.explanation-guide-menu').positionChange.emit({ x: 24, y: 40 });
    guide.launcherVisible.set(false);
    fixture.detectChanges();
    expect(host.querySelector('.setup-launcher')).not.toBeNull();
    expect(host.querySelector('.explanation-guide-menu')).toBeNull();
    setup.launcherVisible.set(false);
    fixture.detectChanges();
    expect(host.querySelector('.floating-launcher-rail')).toBeNull();
    guide.launcherVisible.set(true);
    fixture.detectChanges();
    expect(host.querySelector('.setup-launcher')).toBeNull();
    expect(launcher('.explanation-guide-menu').position).toEqual({ x: 24, y: 40 });
    expect(guide.openCurrent).not.toHaveBeenCalled();
  });
});
