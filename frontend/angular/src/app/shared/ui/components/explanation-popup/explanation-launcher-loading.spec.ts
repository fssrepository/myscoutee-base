import { ExplanationGuideService } from '../../../core/base/services/help/explanation-guide.service';
import { TestBed } from '@angular/core/testing';
import { SETUP_LAUNCHER } from './guide-dialog-options';
import { Component, Input, signal } from '@angular/core';
import { ExplanationLauncherComponent } from './explanation-launcher.component';
import { PopupPresenceStore, IndicatorComponent, DialogComponent, type DialogViewConfig } from '@fssrepository/myscoutee-components';
import { I18nService } from '../../../core/base/services/localization/i18n.service';

import { RouteDelayService } from '../../../core/base/services/platform/route-delay.service';

import { By } from '@angular/platform-browser';

describe('Guide launcher loading indication', () => {
  it('renders the shared ring while content is pending, before the deferred popup, and removes it on close', async () => {
    const loading = signal(false);
    const open = signal(false);
    const visible = signal(false);
    TestBed.configureTestingModule({
      imports: [ExplanationLauncherComponent],
      providers: [
        { provide: ExplanationGuideService, useValue: {
          popupOpen: open, loading, launcherVisible: () => false,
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
