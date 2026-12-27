import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AppSetupStore } from '@common/app/shared/ui/context/stores/app/app-setup.store';
import { PopupPresenceStore, DialogStore, provideUiTranslations } from '@fssrepository/myscoutee-components';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { AppSetupPopupComponent } from './app-setup-popup.component';
import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { PrivacyPolicyService } from '@common/app/shared/core/base/services/help/privacy-policy.service';
import { ROUTE_ADAPTERS } from '@common/app/shared/core/base/application-services';

describe('Setup permission help', () => {
  afterEach(() => TestBed.resetTestingModule());

  it.each([false, true])('keeps browser guidance and its action visible regardless of detected capability (%s)', externalBrowserAvailable => {
    const openInBrowser = vi.fn(), install = vi.fn(), allow = vi.fn();
    const reference = vi.fn();
    const privacyLabel = signal('Privacy');
    const store = {
      privacyMissing: signal(true), missingCount: () => 4, locationSetupMissing: () => true, openPrivacy: vi.fn(),
      isOpen: signal(true), loginRequested: signal(false), loginNextEnabled: signal(false), actionPending: signal(false), busy: signal(false),
      notificationConfigurationPending: signal(false), locationPermissionPending: signal(false),
      locationPermission: signal('prompt'), locationAvailable: signal(false), locationSelected: signal(false),
      activeControl: signal(null), notificationsSelected: signal(false),
      saveSucceeded: signal(false), error: signal(''), allow, install,
      pwa: { installed: signal(false), externalBrowserAvailable, openInBrowser, installAvailable: signal(false), installActionPending: signal(false), installBusy: signal(false) },
      messaging: { deviceNotificationsEnabled: () => false, notificationPermission: signal(null), notificationsConfigured: false }
    };
    TestBed.configureTestingModule({ imports: [AppSetupPopupComponent], providers: [
      provideUiTranslations(I18nService),
      { provide: AppSetupStore, useValue: store },
      { provide: SessionService, useValue: {} },
      { provide: ROUTE_ADAPTERS, useValue: { reference } },
      { provide: I18nService, useValue: { currentLanguage: () => 'en', revision: () => 0,
        translate: (value: string) => value === 'privacy' ? privacyLabel() : value } }
    ] });
    const policy = TestBed.inject(PrivacyPolicyService);
    const publish = (version: number) => policy.applyState({
      activeRevision: { id: 'privacy', version, lang: 'en', languageLabel: 'English', title: 'Privacy',
        summary: '', description: '', sections: [], active: true,
        createdAtIso: '', createdByUserId: '', updatedAtIso: '', updatedByUserId: '' },
      revisions: [], auditTrail: [], availableLanguages: [], guideFields: []
    });
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    fixture.detectChanges();
    const section = (fixture.nativeElement as HTMLElement).querySelector('[aria-labelledby="setup-browser"]');
    expect(section).not.toBeNull();
    const installSection = (fixture.nativeElement as HTMLElement).querySelector('[aria-labelledby="setup-install"]')!;
    expect(installSection).not.toBeNull();
    expect(installSection.querySelector<HTMLButtonElement>('button')!.disabled).toBe(true);
    expect(installSection.querySelector('.app-setup-step-badge')?.textContent).toBe('block');
    installSection.querySelector<HTMLButtonElement>('button')!.click();
    expect(install).not.toHaveBeenCalled();
    expect(section?.textContent).toContain('app.setup.open.browser.help');
    expect(section!.querySelector<HTMLButtonElement>('button')!.disabled).toBe(false);
    section!.querySelector<HTMLButtonElement>('button')!.click();
    expect(openInBrowser).toHaveBeenCalledOnce();
    const root = fixture.nativeElement as HTMLElement;
    const next = () => root.querySelector<HTMLButtonElement>('.app-setup-next button');
    expect(next()).toBeNull();
    store.loginRequested.set(true);
    store.locationPermission.set('granted');
    store.locationSelected.set(false);
    fixture.detectChanges();
    expect(next()?.disabled).toBe(true);
    next()!.click();
    expect(allow).not.toHaveBeenCalled();
    const notice = root.querySelector('.ui-popup__error');
    expect(notice?.getAttribute('role')).toBe('alert');
    expect(notice?.textContent).toContain('entry.permissions.location.required');
    expect(fixture.componentInstance.toggles()[0].checked).toBe(false);
    expect(fixture.componentInstance.toggles()[0].togglePalette).toBe('slate');
    store.error.set('Region is unavailable');
    fixture.detectChanges();
    expect(root.querySelector('.ui-popup__error')?.textContent).toContain('Region is unavailable');
    store.error.set('');
    store.loginNextEnabled.set(true);
    fixture.detectChanges();
    const nextActions = fixture.componentInstance.loginActions();
    fixture.detectChanges();
    expect(fixture.componentInstance.loginActions()).toBe(nextActions);
    expect(next()?.disabled).toBe(false);
    expect(next()?.textContent).toContain('next');
    next()!.click();
    expect(allow).toHaveBeenCalledExactlyOnceWith('next');
    allow.mockClear();
    store.loginRequested.set(false);
    fixture.detectChanges();
    expect(next()).toBeNull();
    expect(root.querySelector('.ui-popup__error')?.textContent).toContain('entry.permissions.location.required');
    store.locationSelected.set(true);
    fixture.detectChanges();
    expect(root.querySelector('.ui-popup__error')).toBeNull();
    store.locationSelected.set(false);

    const privacy = root.querySelector('[data-step="privacy"]')!;
    const buttonLabel = () => privacy.querySelector('.app-menu__button-row-label')?.textContent?.trim();
    const buttonBadge = () => privacy.querySelector('.app-menu__counter--trigger')?.textContent?.trim();
    expect(buttonLabel()).toBe('Privacy');
    expect(buttonBadge()).toBe('1');
    publish(2);
    fixture.detectChanges();
    expect(buttonLabel()).toBe('Privacy');
    expect(buttonBadge()).toBe('v2');
    const actions = fixture.componentInstance.privacyActions();
    fixture.detectChanges();
    expect(fixture.componentInstance.privacyActions()).toBe(actions);
    privacyLabel.set('Adatvédelem');
    publish(3);
    fixture.detectChanges();
    expect(buttonLabel()).toBe('Adatvédelem');
    expect(buttonBadge()).toBe('v3');
    expect(reference).not.toHaveBeenCalled();
    expect(privacy.querySelector('.app-setup-step-badge')?.textContent).toBe('priority_high');
    expect(privacy.querySelector('.app-menu__counter.app-menu__palette--red')).not.toBeNull();
    expect(root.querySelector('.app-setup-step-status')).toBeNull();
    expect(root.querySelector('[data-step="notifications"] .app-setup-step-badge')?.textContent).toBe('block');
    expect(root.querySelector('[data-step="location"] .app-setup-step-badge')?.textContent).toBe('priority_high');
    store.actionPending.set(true);
    fixture.detectChanges();
    expect(root.querySelector('[data-step="location"] .app-setup-step-badge')?.textContent).toBe('priority_high');
    expect(privacy.querySelector('.app-setup-step-badge')?.textContent).toBe('priority_high');
    store.locationPermissionPending.set(true);
    store.notificationConfigurationPending.set(true);
    fixture.detectChanges();
    expect(root.querySelector('[data-step="location"] .app-setup-step-badge')?.textContent).toBe('priority_high');
    expect(root.querySelector('[data-step="notifications"] .app-setup-step-badge')?.textContent).toBe('priority_high');
    store.locationPermissionPending.set(false);
    store.notificationConfigurationPending.set(false);
    store.actionPending.set(false);
    store.privacyMissing.set(false);
    fixture.detectChanges();
    expect(privacy.querySelector('.app-setup-step-badge')?.textContent).toBe('check');
    expect(fixture.componentInstance.privacyActions()[0].palette).toBe('green');
    expect(buttonLabel()).toBe('Adatvédelem');
    expect(buttonBadge()).toBe('v3');
    expect(privacy.querySelector('.app-menu__counter.app-menu__palette--violet')).not.toBeNull();
    privacy.querySelector<HTMLButtonElement>('button')!.click();
    expect(store.openPrivacy).toHaveBeenCalledOnce();
    expect(install).not.toHaveBeenCalled();
    expect(allow).not.toHaveBeenCalled();
    store.pwa.installAvailable.set(true);
    fixture.detectChanges();
    expect(installSection.querySelector<HTMLButtonElement>('button')!.disabled).toBe(false);
    expect(installSection.querySelector('.app-setup-step-badge')?.textContent).toBe('priority_high');
    installSection.querySelector<HTMLButtonElement>('button')!.click();
    expect(install).toHaveBeenCalledOnce();
    store.pwa.installAvailable.set(false);
    store.pwa.installActionPending.set(true);
    fixture.detectChanges();
    expect(installSection.querySelector<HTMLButtonElement>('button')!.disabled).toBe(true);
    expect(installSection.querySelector('.app-setup-step-badge')?.textContent).toBe('priority_high');
    expect(installSection.querySelector('.app-setup-step')?.classList.contains('is-blocked')).toBe(false);
    installSection.querySelector<HTMLButtonElement>('button')!.click();
    expect(install).toHaveBeenCalledOnce();
    store.pwa.installBusy.set(true);
    fixture.detectChanges();
    expect(installSection.querySelector('.app-setup-step-badge')?.textContent).toBe('priority_high');
    store.pwa.installed.set(true);
    fixture.detectChanges();
    expect(installSection.querySelector('.app-setup-step-badge')?.textContent).toBe('check');
  });

  it('opens above the unchanged setup and closes only the help without requesting permissions', () => {
    const allow = vi.fn(), close = vi.fn();
    const store = {
      privacyMissing: signal(true), missingCount: () => 4, locationSetupMissing: () => true, openPrivacy: vi.fn(),
      isOpen: signal(true), loginRequested: signal(false), loginNextEnabled: signal(false), actionPending: signal(false), busy: signal(false),
      notificationConfigurationPending: signal(false), locationPermissionPending: signal(false), locationMissing: signal(false),
      locationPermission: signal('denied'), locationAvailable: signal(false), locationSelected: signal(false), locationGranted: signal(false),
      activeControl: signal(null), nativePending: signal(false),
      notificationsSelected: signal(false), saveSucceeded: signal(false), error: signal(''), allowDisabled: signal(false),
      allow, close,
      pwa: { installed: signal(false), installPromptVisible: signal(false), installAvailable: signal(false), installActionPending: signal(false), installBusy: signal(false) },
      messaging: { deviceNotificationsEnabled: () => false, notificationPermission: signal('denied'), notificationsConfigured: true }
    };
    TestBed.configureTestingModule({ imports: [AppSetupPopupComponent], providers: [
      { provide: AppSetupStore, useValue: store },
      { provide: SessionService, useValue: { currentSession: () => null } },
      { provide: I18nService, useValue: { currentLanguage: () => 'en', revision: () => 0, translate: (value: string) => value } }
    ] });
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-guide-field="permissions-save"]')).toBeNull();
    const root = fixture.nativeElement as HTMLElement;
    const setup = root.querySelector('.ui-popup')!;
    const presence = TestBed.inject(PopupPresenceStore);
    const initialLayer = presence.topLayer();
    const help = root.querySelector<HTMLButtonElement>('button[aria-label="app.setup.help.title"]')!;
    expect(help.nextElementSibling?.classList.contains('ui-popup__close')).toBe(true);
    help.click();
    fixture.detectChanges();
    expect(root.querySelectorAll('.ui-popup')).toHaveLength(2);
    expect(root.querySelector('.ui-popup')).toBe(setup);
    expect(presence.topLayer()).toBeGreaterThan(initialLayer);
    expect(root.querySelectorAll('.app-setup-help-card')).toHaveLength(6);
    root.querySelectorAll<HTMLButtonElement>('.ui-popup__close')[1].click();
    fixture.detectChanges();
    expect(root.querySelectorAll('.ui-popup')).toHaveLength(1);
    expect(presence.topLayer()).toBe(initialLayer);
    expect(store.isOpen()).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(allow).not.toHaveBeenCalled();
  });
});

describe('Setup permission progress', () => {
  afterEach(() => TestBed.resetTestingModule());

  it.each(['location', 'notifications'] as const)('starts the %s timeout only after the native decision', control => {
    const store = {
      privacyMissing: signal(true), missingCount: () => 4, locationSetupMissing: () => true, openPrivacy: vi.fn(),
      activeControl: signal(control), nativePending: signal(true), actionPending: signal(true), busy: signal(false),
      notificationConfigurationPending: signal(false), locationPermissionPending: signal(false),
      locationPermission: signal('prompt'), locationAvailable: signal(false), locationSelected: signal(control === 'location'),
      notificationsSelected: signal(control === 'notifications'), saveSucceeded: signal(false), error: signal(''),
      messaging: { deviceNotificationsEnabled: () => false, notificationPermission: signal('default'), notificationsConfigured: true }
    };
    TestBed.configureTestingModule({ providers: [
      { provide: AppSetupStore, useValue: store },
      { provide: I18nService, useValue: { translate: (key: string) => key } }
    ] });
    const component = TestBed.runInInjectionContext(() => new AppSetupPopupComponent());
    const pending = component.toggles().find(item => item.id === control)?.progress;
    expect(pending).toMatchObject({ state: 'loading', shape: 'button' });
    expect(pending?.durationMs).toBeUndefined();
    expect(component.toggles().find(item => item.id !== control)?.progress).toBeNull();
    expect(component.toggles().find(item => item.id === control)?.disabled).toBe(true);
    store.nativePending.set(false);
    store.busy.set(true);
    expect(component.toggles().find(item => item.id === control)?.progress?.durationMs).toBe(10_000);
    expect(component.toggles().find(item => item.id === control)?.progress?.state).toBe('loading');
    expect(component.toggles().find(item => item.id !== control)?.progress).toBeNull();
    store.busy.set(false);
    store.actionPending.set(false);
    store.error.set('Permission denied');
    expect(component.toggles().find(item => item.id === control)?.progress?.state).toBe('error');
  });

  it('does not show request rings while reading the initial permission state', () => {
    const store = {
      privacyMissing: signal(true), missingCount: () => 4, locationSetupMissing: () => true, openPrivacy: vi.fn(),
      activeControl: signal(null), actionPending: signal(false), busy: signal(false),
      notificationConfigurationPending: signal(true), locationPermissionPending: signal(true),
      locationPermission: signal(null), locationAvailable: signal(false), locationSelected: signal(false), notificationsSelected: signal(false),
      saveSucceeded: signal(false), error: signal(''),
      messaging: { deviceNotificationsEnabled: () => false, notificationPermission: signal('default'), notificationsConfigured: false }
    };
    TestBed.configureTestingModule({ providers: [
      { provide: AppSetupStore, useValue: store },
      { provide: I18nService, useValue: { translate: (key: string) => key } }
    ] });
    const component = TestBed.runInInjectionContext(() => new AppSetupPopupComponent());
    expect(component.toggles().every(item => item.progress == null && item.disabled)).toBe(true);
  });
});

describe('Setup automatic installation offer', () => {
  afterEach(() => TestBed.resetTestingModule());

  function setup(session: unknown) {
    const currentSession = signal(session);
    const store = {
      privacyMissing: signal(true), missingCount: () => 4, locationSetupMissing: () => true, openPrivacy: vi.fn(),
      isOpen: signal(false),
      open: vi.fn(),
      pwa: { installed: signal(false), installPromptVisible: signal(false) }
    };
    TestBed.configureTestingModule({ providers: [
      { provide: AppSetupStore, useValue: store },
      { provide: SessionService, useValue: { currentSession } },
      { provide: DialogStore, useValue: { dialog: signal(null) } },
      { provide: PopupPresenceStore, useValue: { visible: signal(false) } },
      { provide: I18nService, useValue: { currentLanguage: () => 'en', revision: () => 0 } }
    ] });
    TestBed.runInInjectionContext(() => new AppSetupPopupComponent());
    TestBed.tick();
    return { store, currentSession };
  }

  it.each(['demo', 'authenticated'])('does not open automatically for a %s session before or after profile loading', kind => {
    const { store } = setup({ kind });
    store.pwa.installPromptVisible.set(true);
    TestBed.tick();
    expect(store.open).not.toHaveBeenCalled();
    // A caller may still explicitly open Settings or an entry permission gate.
    store.isOpen.set(true);
    TestBed.tick();
    expect(store.isOpen()).toBe(true);
    expect(store.open).not.toHaveBeenCalled();
  });

  it('does not open permission setup for a signed-out installable browser', () => {
    const { store } = setup(null);
    store.pwa.installPromptVisible.set(true);
    TestBed.tick();
    expect(store.open).not.toHaveBeenCalled();
  });

  it('refreshes only an open native permission sheet on focus and directs progress to the active action', () => {
    const store = {
      pwa: { nativeContainer: true }, isOpen: signal(true), refreshPermissions: vi.fn(),
      loginRequested: signal(true), loginNextEnabled: signal(false), busy: signal(true), actionPending: signal(true),
      locationSetupMissing: signal(false), locationSelected: signal(true), locationAvailable: signal(true),
      locationPermission: signal('granted'), locationPermissionPending: signal(false),
      activeControl: signal<string | null>(null), error: signal(''), saveSucceeded: signal(false),
      notificationConfigurationPending: signal(false), notificationsSelected: signal(true),
      messaging: { notificationsConfigured: true, deviceNotificationsEnabled: signal(true), notificationPermission: signal('granted') },
      privacyMissing: signal(false), toggleLocation: vi.fn(), toggleNotifications: vi.fn(), allow: vi.fn()
    };
    TestBed.configureTestingModule({ providers: [
      { provide: AppSetupStore, useValue: store },
      { provide: PrivacyPolicyService, useValue: { activeVersionLabel: signal('') } },
      { provide: I18nService, useValue: { revision: signal(0), currentLanguage: () => 'en', translate: (key: string) => key } }
    ] });
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    const component = fixture.componentInstance;
    const host: HTMLElement = fixture.nativeElement;
    fixture.detectChanges();
    expect(host.querySelector('#setup-install, #setup-browser')).toBeNull();
    expect(component.helpSections().some(section => section.id === 'install')).toBe(false);
    expect(component.privacyActions()[0].counter).toBeNull();
    expect(component.loginActions()[0].progress).toMatchObject({ state: 'loading', shape: 'button' });
    window.dispatchEvent(new Event('focus'));
    expect(store.refreshPermissions).toHaveBeenCalledOnce();
    store.activeControl.set('notifications');
    expect(component.loginActions()[0].progress).toBeNull();
    store.actionPending.set(false);
    store.busy.set(false);
    fixture.detectChanges();
    const location = host.querySelector<HTMLButtonElement>('[data-step=location] button')!;
    const notifications = host.querySelector<HTMLButtonElement>('[data-step=notifications] button')!;
    location.click();
    store.actionPending.set(true);
    notifications.click();
    expect(store.toggleLocation).toHaveBeenCalledOnce();
    expect(store.toggleNotifications).not.toHaveBeenCalled();
    store.actionPending.set(false);
    notifications.click();
    expect(store.toggleNotifications).toHaveBeenCalledOnce();
    const removed = { id: 'retired', item: { id: 'retired' }, sourceEvent: new Event('click') };
    component.toggle(removed);
    component.action(removed);
    expect(store.toggleLocation).toHaveBeenCalledOnce();
    expect(store.toggleNotifications).toHaveBeenCalledOnce();
    expect(store.allow).not.toHaveBeenCalled();
    store.isOpen.set(false);
    fixture.detectChanges();
    window.dispatchEvent(new Event('focus'));
    expect(store.refreshPermissions).toHaveBeenCalledOnce();
  });
});
