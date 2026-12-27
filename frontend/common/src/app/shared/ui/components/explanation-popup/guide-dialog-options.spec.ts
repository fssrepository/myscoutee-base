import { TestBed } from '@platform/testing';
import { signal } from '@platform/runtime';
import { SETUP_LAUNCHER, myScouteeTourDialogOptions } from './guide-dialog-options';

describe('Application guide dialog bindings', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('retains launcher introduction ownership above a consent popup and normal popup ownership afterward', () => {
    const options = TestBed.runInInjectionContext(myScouteeTourDialogOptions);
    const launcher = document.createElement('app-explanation-launcher');
    const introduction = document.createElement('div');
    introduction.dataset['guideSurface'] = 'landing.guide';
    launcher.append(introduction);
    const popup = document.createElement('section');
    popup.className = 'ui-popup';
    popup.style.zIndex = '100';
    const consent = document.createElement('div');
    consent.dataset['guideSurface'] = 'landing.consent';
    popup.append(consent);
    document.body.append(launcher, popup);
    try {
      expect(options.resolveSurface?.('landing.guide', () => true)).toBe(introduction);
      expect(options.resolveSurface?.('landing.consent', () => true)).toBe(popup);
      expect(options.resolveSurface?.('some.application.popup', () => true)).toBe(popup);
    } finally {
      launcher.remove(); popup.remove();
    }
  });

  it('consumes a setup request only after the shared dialog selects its external launcher', () => {
    const guideRequested = signal(true);
    TestBed.configureTestingModule({ providers: [{ provide: SETUP_LAUNCHER, useValue: { guideRequested } }] });
    const options = TestBed.runInInjectionContext(myScouteeTourDialogOptions);
    expect(options.requestedStepId?.()).toBe('setup-launcher');
    expect(guideRequested()).toBe(true);
    options.onRequestedStepSelected?.('setup-launcher');
    expect(guideRequested()).toBe(false);
    expect(options.requestedStepId?.()).toBeNull();
    expect(options.trailingStepIds).toEqual(['close', 'setup-launcher']);
  });

  it('resolves only the visible external setup launcher and leaves ordinary fields to the dialog', () => {
    TestBed.configureTestingModule({ providers: [{ provide: SETUP_LAUNCHER, useValue: { guideRequested: signal(true) } }] });
    const options = TestBed.runInInjectionContext(myScouteeTourDialogOptions);
    const launcher = document.createElement('app-explanation-launcher');
    launcher.innerHTML = '<button hidden data-guide-field="setup-launcher"></button>'
      + '<button data-guide-field="setup-launcher"></button>';
    const surface = document.createElement('section');
    surface.innerHTML = '<button data-guide-field="setup-launcher"></button>';
    document.body.append(surface, launcher);
    const step = { id: 'setup-launcher', label: 'Setup', order: 2, group: 'Account', description: 'Device options' };
    const visible = (element: HTMLElement) => !element.hidden;
    try {
      expect(options.resolveField?.(step, surface, visible)).toBe(launcher.lastElementChild);
      expect(options.resolveField?.({ ...step, id: 'close' }, surface, visible)).toBeUndefined();
      launcher.remove();
      expect(options.resolveField?.(step, surface, visible)).toBeNull();
    } finally { launcher.remove(); surface.remove(); }
  });

  it('uses the topmost visible popup, then an open user menu, then the route surface', () => {
    const options = TestBed.runInInjectionContext(myScouteeTourDialogOptions);
    const host = document.createElement('div');
    host.innerHTML = '<main data-guide-surface="landing.home"></main>'
      + '<nav class="user-menu-panel open" data-guide-surface="navigation"></nav>'
      + '<section class="ui-popup" style="z-index: 300"></section>'
      + '<section class="ui-popup" style="z-index: 200"><div data-guide-surface="landing.consent"></div></section>';
    document.body.append(host);
    const [home, menu, upper, lower] = host.querySelectorAll<HTMLElement>('main, nav, section');
    const visible = (element: HTMLElement) => !element.hidden;
    try {
      expect(options.resolveSurface?.('landing.consent', visible)).toBe(upper);
      upper.hidden = true;
      expect(options.resolveSurface?.('landing.consent', visible)).toBe(lower);
      lower.remove();
      expect(options.resolveSurface?.('landing.home', visible)).toBe(home);
      expect(options.resolveSurface?.(null, visible)).toBe(menu);
      menu.classList.remove('open');
      expect(options.resolveSurface?.('profile', visible)).toBe(home);
    } finally { host.remove(); }
  });

});
