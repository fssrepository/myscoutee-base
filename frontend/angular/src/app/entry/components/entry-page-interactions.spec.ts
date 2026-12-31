import { By } from '@angular/platform-browser';
import { ErrorHandler, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { EMPTY } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogStore, OverlayNavigationStore, provideUiTranslations } from '@fssrepository/myscoutee-components';
import { environment } from '@common/environments/environment';
import { APP_STORAGE_KEYS } from '@common/app/shared/core/common/storage-scope';
import { FIREBASE_DEPLOYMENT } from '@common/app/shared/core/base/application-services';
import { DEFAULT_DEPLOYMENT_BRANDING } from '@common/app/shared/core/contracts/platform/deployment-configuration.interface';
import { FirebaseAppService } from '@common/app/shared/core/base/services/accounts/firebase-app.service';
import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { UsersService } from '@common/app/shared/core/base/services/accounts/users.service';
import { HelpCenterService } from '@common/app/shared/core/base/services/help/help-center.service';
import { LANDING_EXPLANATION_GUIDE } from '@common/app/shared/core/base/services/help/landing-explanation-guide';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { DeploymentConfigurationService } from '@common/app/shared/core/base/services/platform/deployment-configuration.service';
import { PwaService } from '@common/app/shared/core/base/services/platform/pwa.service';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import { DemoBootstrapSelectorStore } from '@common/app/shared/ui/context/stores/app/demo-bootstrap-selector.store';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { ProfileEditorStore } from '../../shared/ui/context/stores/profile/profile-editor.store';
import { DocumentViewerComponent } from '../../shared/ui/components/document-viewer';
import { POPUP_ADAPTER, POPUP_ADAPTERS } from '../../shared/ui/context/popup-adapter-loaders';
import { EntryPageComponent } from './entry-page.component';

const policy = { id: 'notice', version: 3, title: 'Privacy policy', description: 'Choose your options', summary: 'Privacy policy', sections: [
  { id: 'info', title: 'Mandatory information', contentHtml: '<p>Privacy content</p>' },
  { id: 'statistics', title: 'Anonymous statistics', optional: true }
] };
const consent = { accepted: true, acceptedAtIso: '2026-03-20T08:20:00Z', version: 'privacy:notice:v3' };
const demo = { kind: 'demo', userId: 'member' };
const authenticated = { kind: 'authenticated', profile: { id: 'operator' } };
const account = { id: 'member', profileStatus: 'public', name: 'Member' };
const login = '.entry-auth-btn';
const explore = '.entry-explore button';
const { entryConsent, entryConsentAudit, optionalPrivacyApprovals } = APP_STORAGE_KEYS;

function landing(options: { current?: typeof demo | typeof authenticated; local?: boolean; revision?: typeof policy | null } = {}) {
  environment.activitiesDataSource = options.local ? 'local' : 'http';
  environment.firebaseLoginEnabled = true;
  const online = signal(true);
  const firebase = { ensureFirebaseRuntime: vi.fn().mockResolvedValue(true) };
  const help = {
    activePrivacyRevision: signal(options.revision === undefined ? policy : options.revision),
    activePrivacyVersionLabel: signal('v3'), preload: vi.fn().mockResolvedValue(undefined)
  };
  const deployment = { branding: signal({ ...DEFAULT_DEPLOYMENT_BRANDING, productName: 'Community' }), privacyContact: signal(null) };
  const router = { events: EMPTY, navigateByUrl: vi.fn().mockResolvedValue(true) };
  const route = { snapshot: { data: {}, queryParamMap: convertToParamMap({}) } };
  const selector = { openDemoBootstrapSelector: vi.fn() };
  const dialogs = { open: vi.fn(), dialog: signal(null) };
  const editor = { begin: vi.fn(), open: signal(false) };
  const profiles = { setActiveUserId: vi.fn(), setActiveUserProfile: vi.fn() };
  const users = {
    loadUserById: vi.fn().mockResolvedValue(account), saveUserProfile: vi.fn(), checkLocationEligibility: vi.fn(),
    peekCachedUserById: vi.fn().mockReturnValue(account)
  };
  const session = {
    currentSession: vi.fn().mockReturnValue(options.current || null), authMode: 'firebase',
    authBusy: signal(false), authNotice: signal(''), startAuthSession: vi.fn(), logout: vi.fn(),
    startTrackedDemoSession: vi.fn().mockResolvedValue(demo), startDemoSession: vi.fn().mockReturnValue(demo)
  };
  const release = vi.fn();
  const guide = {
    beginVisit: vi.fn(), registerContext: vi.fn(() => release), currentContextKey: () => 'landing.entry',
    popupOpen: signal(false), launcherVisible: signal(false), canOfferLauncherIntroduction: () => false
  };
  TestBed.configureTestingModule({ providers: [
    provideUiTranslations(I18nService),
    { provide: I18nService, useValue: {
      revision: signal(0), translate: (key: string) => key, translateParams: (key: string) => key, currentLanguage: () => 'en'
    } },
    { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } },
    { provide: Router, useValue: router }, { provide: ActivatedRoute, useValue: route },
    { provide: LANDING_EXPLANATION_GUIDE, useValue: guide }, { provide: DialogStore, useValue: dialogs },
    { provide: FirebaseAppService, useValue: firebase }, { provide: DeploymentConfigurationService, useValue: deployment },
    { provide: FIREBASE_DEPLOYMENT, useValue: deployment }, { provide: PwaService, useValue: { appVersionLabel: () => 'Release 3' } },
    { provide: HelpCenterService, useValue: help }, { provide: SessionService, useValue: session },
    { provide: AppRuntimeStore, useValue: { isOnline: online } }, { provide: UsersService, useValue: users },
    { provide: UserProfileStore, useValue: profiles }, { provide: DemoBootstrapSelectorStore, useValue: selector },
    { provide: ProfileEditorStore, useValue: editor }
  ] });
  const fixture = TestBed.createComponent(EntryPageComponent);
  const host = fixture.nativeElement as HTMLElement;
  const render = () => fixture.detectChanges();
  const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
  const click = (selector: string) => { button(selector).click(); render(); };
  const wait = (selector: string) => vi.waitFor(() => {
    render();
    expect(host.querySelector(selector)).not.toBeNull();
  }, { timeout: 3000 });
  const choose = (label: string) => {
    const actions = host.querySelectorAll<HTMLButtonElement>('.document-viewer-actions button');
    const action = Array.from(actions).find(control => control.textContent?.includes(label));
    expect(action?.disabled).toBe(false);
    action!.click();
    render();
  };
  render();
  return { fixture, host, render, click, wait, button, choose, online, help, guide, release,
    session, selector, users, router, firebase, editor, profiles, dialogs, route };
}

describe('Landing actions with dynamically loaded privacy and sign-in controls', () => {
  const keys = [entryConsent, entryConsentAudit, optionalPrivacyApprovals];
  const initialMode = environment.activitiesDataSource;
  const initialFirebase = environment.firebaseLoginEnabled;
  let previous: Array<string | null>;

  beforeEach(() => {
    previous = keys.map(key => localStorage.getItem(key));
    keys.forEach(key => localStorage.removeItem(key));
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    environment.activitiesDataSource = initialMode;
    environment.firebaseLoginEnabled = initialFirebase;
    keys.forEach((key, index) => {
      const item = previous[index];
      if (item === null) localStorage.removeItem(key);
      else localStorage.setItem(key, item);
    });
  });

  it('keeps the compact choices mounted behind details and accepts all without starting a demo', async () => {
    const { click, wait, host, selector } = landing();
    await wait('.entry-consent');
    const banner = host.querySelector('.entry-consent')!;
    expect(banner.textContent).toContain('Choose your options');
    expect(banner.querySelector('.entry-consent-version')?.textContent).toBe('v3');
    click('.entry-consent .options');
    await wait('.document-viewer-actions');
    expect(banner.hasAttribute('inert')).toBe(true);
    click('[data-guide-control=close]');
    expect(host.querySelector('.entry-consent')).toBe(banner);
    expect(banner.hasAttribute('inert')).toBe(false);
    click('.entry-consent .accept');
    expect(host.querySelector('.entry-consent')).toBeNull();
    expect(JSON.parse(localStorage.getItem(optionalPrivacyApprovals)!)).toMatchObject({ approvedSectionIds: ['statistics'] });
    expect(selector.openDemoBootstrapSelector).not.toHaveBeenCalled();
  });

  it('clears optional choices when rejecting a revised notice and remembers the rejection', async () => {
    localStorage.setItem(entryConsentAudit, JSON.stringify([{ action: 'rejected', version: 'privacy:notice:v2' }]));
    localStorage.setItem(optionalPrivacyApprovals, JSON.stringify({ revisionKey: 'notice:v3', approvedSectionIds: ['statistics'] }));
    const { click, wait, host, fixture } = landing();
    await wait('.entry-consent');
    expect(host.textContent).toContain('privacy.consent.updated');
    click('.entry-consent-actions button:nth-child(2)');
    expect(host.querySelector('.entry-consent')).toBeNull();
    expect(JSON.parse(localStorage.getItem(optionalPrivacyApprovals)!)).toMatchObject({ approvedSectionIds: [] });
    fixture.destroy();
    TestBed.resetTestingModule();
    const next = landing();
    await next.fixture.whenStable();
    next.render();
    expect(next.host.querySelector('.entry-consent')).toBeNull();
  });

  it('accepts selected sections from details without continuing an unrequested entry', async () => {
    localStorage.setItem(entryConsentAudit, 'null');
    const { click, wait, choose, host, selector } = landing();
    await wait('.entry-consent');
    click('.entry-consent .options');
    await wait('.document-viewer-actions');
    choose('privacy.consent.accept');
    expect(host.querySelector('.entry-consent, app-document-viewer')).toBeNull();
    expect(selector.openDemoBootstrapSelector).not.toHaveBeenCalled();
  });

  it('starts the landing guide and Firebase once, and disables offline exploration until connectivity recovers', () => {
    const { host, guide, release, fixture, firebase, online, render, button } = landing();
    expect(guide.beginVisit).toHaveBeenCalledOnce();
    expect(guide.registerContext).toHaveBeenCalledWith('landing.entry');
    expect(firebase.ensureFirebaseRuntime).toHaveBeenCalledOnce();
    expect(host.querySelector('.brand')?.getAttribute('aria-label')).toBe('Community');
    expect(host.querySelector('.version')?.textContent).toBe('Release 3');
    online.set(false);
    render();
    expect(button(explore).disabled).toBe(true);
    expect(host.querySelector('app-explanation-launcher')).toBeNull();
    online.set(true);
    render();
    expect(button(explore).disabled).toBe(false);
    expect(host.querySelector('app-explanation-launcher')).not.toBeNull();
    fixture.destroy();
    expect(release).toHaveBeenCalledOnce();
  });

  it('persists optional choices and a bounded audit before opening the demo selector, then skips repeat consent', async () => {
    localStorage.setItem(entryConsentAudit, JSON.stringify(Array.from({ length: 100 }, (_, index) => ({ index }))));
    const { click, choose, wait, host, selector, users, session, router, button, render } = landing();
    click(explore);
    await wait('.document-viewer-actions');
    expect(selector.openDemoBootstrapSelector).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Mandatory information');
    click('.ui-accordion__select');
    choose('privacy.consent.accept');
    await vi.waitFor(() => expect(selector.openDemoBootstrapSelector).toHaveBeenCalledOnce());
    expect(JSON.parse(localStorage.getItem(entryConsent)!)).toMatchObject({ accepted: true, version: consent.version,
      acceptedAtIso: expect.any(String) });
    expect(JSON.parse(localStorage.getItem(optionalPrivacyApprovals)!)).toEqual({
      revisionKey: 'notice:v3', approvedSectionIds: ['statistics']
    });
    const audit = JSON.parse(localStorage.getItem(entryConsentAudit)!);
    expect(audit).toHaveLength(100);
    expect(audit[0]).toEqual({ index: 1 });
    expect(audit.at(-1)).toMatchObject({ source: 'entry', action: 'accepted', version: consent.version });
    await vi.waitFor(() => { render(); expect(button(explore).disabled).toBe(false); });
    click(explore);
    await vi.waitFor(() => expect(selector.openDemoBootstrapSelector).toHaveBeenCalledTimes(2));
    session.currentSession.mockReturnValue(demo);
    const select = selector.openDemoBootstrapSelector.mock.calls[1][0].onSelect;
    expect(await select('member')).toBe(true);
    expect(session.startTrackedDemoSession).toHaveBeenCalledWith('member');
    expect(users.loadUserById).toHaveBeenCalledWith('member');
    expect(router.navigateByUrl).toHaveBeenCalledExactlyOnceWith('/home', { state: { avatarLoading: true } });
  });

  it.each(['invalid', JSON.stringify({ ...consent, version: 'privacy:notice:v1' })])(
    'asks again for invalid or outdated consent, and drops it on rejection (%s)', async stored => {
      localStorage.setItem(entryConsent, stored);
      localStorage.setItem(entryConsentAudit, 'corrupted');
      const { click, choose, wait, host, selector, router } = landing();
      click(login);
      await wait('.document-viewer-actions');
      choose('cancel');
      expect(localStorage.getItem(entryConsent)).toBeNull();
      expect(JSON.parse(localStorage.getItem(entryConsentAudit)!)).toEqual([
        expect.objectContaining({ action: 'rejected', source: 'entry', version: consent.version })
      ]);
      expect(host.querySelector('app-document-viewer')).toBeNull();
      expect(host.querySelector('.firebase-auth-panel')).toBeNull();
      expect(selector.openDemoBootstrapSelector).not.toHaveBeenCalled();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    }
  );

  it('keeps unsaved choices visible if browser storage fails and permits a retry', async () => {
    const { click, choose, wait, host, selector } = landing();
    click(explore);
    await wait('.document-viewer-actions');
    const fail = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('Quota'); });
    choose('privacy.consent.accept');
    expect(host.querySelector('.document-viewer-status-message-error')?.textContent).toContain('Privacy choices could not be saved.');
    expect(selector.openDemoBootstrapSelector).not.toHaveBeenCalled();
    fail.mockRestore();
    choose('privacy.consent.accept');
    expect(selector.openDemoBootstrapSelector).toHaveBeenCalledOnce();
  });

  it('blocks entry with unavailable policy content and recovers when a revision is published', async () => {
    const { click, wait, help, host, selector } = landing({ revision: null });
    click(explore);
    await wait('.entry-error');
    expect(host.querySelector('.entry-error')?.textContent).toContain('Privacy content is not available');
    expect(host.querySelector('app-document-viewer')).toBeNull();
    expect(selector.openDemoBootstrapSelector).not.toHaveBeenCalled();
    help.activePrivacyRevision.set(policy);
    click(explore);
    await wait('.document-viewer-actions');
    expect(host.querySelector('.entry-error')).toBeNull();
  });

  it('routes unsuccessful and successful authentication through the loaded login popup and supports dismissal', async () => {
    localStorage.setItem(entryConsent, JSON.stringify(consent));
    const { host, click, wait, button, render, session, router, guide, users } = landing();
    const google = '.firebase-auth-provider-btn.google';
    click(login);
    await wait(google);
    expect(guide.registerContext).toHaveBeenCalledWith('landing.auth');
    expect(host.querySelector('.document-viewer-actions')).toBeNull();
    session.startAuthSession.mockResolvedValueOnce(null);
    click(google);
    session.authBusy.set(true);
    session.authNotice.set('Try another account');
    render();
    expect(button(google).disabled).toBe(true);
    expect(host.querySelector('.firebase-auth-status')?.textContent).toBe('Try another account');
    expect(router.navigateByUrl).not.toHaveBeenCalled();
    session.authBusy.set(false);
    click('.firebase-auth-backdrop');
    expect(host.querySelector('.firebase-auth-panel')).toBeNull();
    click(login);
    await wait(google);
    session.currentSession.mockReturnValue(authenticated);
    users.loadUserById.mockResolvedValueOnce({ ...account, operator: true });
    session.startAuthSession.mockResolvedValueOnce(authenticated);
    click(google);
    await vi.waitFor(() => expect(router.navigateByUrl).toHaveBeenCalledExactlyOnceWith('/operator'));
    render();
    expect(session.startAuthSession).toHaveBeenLastCalledWith({ provider: 'google' });
    expect(host.querySelector('.firebase-auth-panel')).toBeNull();
  });

  it('keeps the session error on the landing page when a restored profile is unavailable', async () => {
    const { users, host, wait, button, router } = landing({ current: demo });
    expect(button(login).disabled).toBe(true);
    users.loadUserById.mockResolvedValueOnce(null);
    await wait('.entry-error');
    expect(host.querySelector('.entry-error')?.textContent).toBe('entry.user.open.error');
    expect(button(login).disabled).toBe(false);
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('does not auto-open a cached demo session and surfaces selector and location failures without navigating', async () => {
    localStorage.setItem(entryConsent, JSON.stringify(consent));
    const { session, click, selector, router, users, profiles } = landing({ local: true, current: demo });
    click(explore);
    await vi.waitFor(() => expect(selector.openDemoBootstrapSelector).toHaveBeenCalledOnce());
    const select = selector.openDemoBootstrapSelector.mock.calls[0][0].onSelect;
    session.startDemoSession.mockReturnValueOnce(null);
    session.authNotice.set('Unavailable account');
    expect(await select('member')).toBe('Unavailable account');
    session.authNotice.set('');
    session.startDemoSession.mockReturnValueOnce(null);
    expect(await select('member')).toBe('demo.session.open.error');
    users.peekCachedUserById.mockReturnValue({ ...account, locationCoordinates: { latitude: 47, longitude: 19 } });
    users.checkLocationEligibility.mockResolvedValue({ eligible: false });
    expect(await select('member')).toBe(false);
    expect(profiles.setActiveUserId).toHaveBeenCalledWith('');
    expect(session.logout).toHaveBeenCalledOnce();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('finishes registration for a new Firebase profile before navigating to the guarded workspace', async () => {
    const { editor, profiles, router, users, wait } = landing({ current: authenticated });
    const newUser = { ...account, profileStatus: 'onboarding' };
    users.loadUserById.mockResolvedValueOnce(newUser);
    await vi.waitFor(() => expect(editor.begin.mock.calls.length + router.navigateByUrl.mock.calls.length).toBeGreaterThan(0));
    expect(router.navigateByUrl).not.toHaveBeenCalled();
    await wait('app-profile-editor-host');
    expect(profiles.setActiveUserProfile).toHaveBeenCalledExactlyOnceWith(newUser);
    await editor.begin.mock.calls[0][0].onSaved(account);
    expect(router.navigateByUrl).toHaveBeenCalledExactlyOnceWith('/home');
  });

  it('cancels onboarding through the editor without opening a partially registered account', async () => {
    const { editor, profiles, router, session, users, wait } = landing({ current: demo });
    const newUser = { ...account, profileStatus: 'onboarding' };
    users.loadUserById.mockResolvedValueOnce(newUser);
    await wait('app-profile-editor-host');
    expect(profiles.setActiveUserProfile).toHaveBeenCalledExactlyOnceWith(newUser);
    await editor.begin.mock.calls[0][0].onCancel();
    expect(session.logout).toHaveBeenCalledOnce();
    expect(profiles.setActiveUserId).toHaveBeenCalledWith('');
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('closes the consent document without recording a rejection or continuing the previous action', async () => {
    const { click, wait, host, selector, choose } = landing();
    click(login);
    await wait('.document-viewer-actions');
    click('[data-guide-control=close]');
    expect(host.querySelector('app-document-viewer')).toBeNull();
    expect(localStorage.getItem(entryConsentAudit)).toBeNull();
    expect(localStorage.getItem(entryConsent)).toBeNull();
    click(explore);
    await wait('.document-viewer-actions');
    choose('privacy.consent.accept');
    expect(selector.openDemoBootstrapSelector).toHaveBeenCalledOnce();
    expect(host.querySelector('.firebase-auth-panel')).toBeNull();
  });

  it('returns to the landing page after a Firebase login whose workspace profile cannot be loaded', async () => {
    localStorage.setItem(entryConsent, JSON.stringify(consent));
    const { click, wait, session, users, router, host } = landing();
    click(login);
    await wait('.firebase-auth-provider-btn.google');
    session.startAuthSession.mockResolvedValueOnce(authenticated);
    session.currentSession.mockReturnValue(authenticated);
    users.loadUserById.mockRejectedValueOnce(new Error('Profile lookup unavailable'));
    click('.firebase-auth-provider-btn.google');
    await wait('.entry-error');
    expect(host.querySelector('.entry-error')?.textContent).toBe('entry.user.open.error');
    expect(host.querySelector('.firebase-auth-panel')).toBeNull();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('ignores a tracked demo selection when an authenticated session supersedes it', async () => {
    localStorage.setItem(entryConsent, JSON.stringify(consent));
    const { click, selector, session, router, users } = landing();
    click(explore);
    await vi.waitFor(() => expect(selector.openDemoBootstrapSelector).toHaveBeenCalledOnce());
    const selected = selector.openDemoBootstrapSelector.mock.calls[0][0].onSelect(demo.userId);
    session.currentSession.mockReturnValue(authenticated);
    expect(await selected).toBe(false);
    expect(session.startTrackedDemoSession).toHaveBeenCalledExactlyOnceWith(demo.userId);
    expect(users.loadUserById).not.toHaveBeenCalled();
    expect(session.logout).not.toHaveBeenCalled();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('keeps reactivation pending until the server confirms the save and defaults an absent prior status to public', async () => {
    const { dialogs, users, router, session } = landing({ current: authenticated });
    users.loadUserById.mockResolvedValueOnce({ ...account, profileStatus: 'deleted' });
    await vi.waitFor(() => expect(dialogs.open).toHaveBeenCalledOnce());
    const confirmation = dialogs.open.mock.calls[0][0];
    users.saveUserProfile.mockResolvedValueOnce(null).mockResolvedValueOnce(account);
    await expect(confirmation.onConfirm()).rejects.toThrow('Unable to reactivate account.');
    expect(router.navigateByUrl).not.toHaveBeenCalled();
    expect(session.logout).not.toHaveBeenCalled();
    await confirmation.onConfirm();
    expect(users.saveUserProfile).toHaveBeenLastCalledWith({ ...account, previousProfileStatus: null, deletedAtIso: null });
    await vi.waitFor(() => expect(router.navigateByUrl).toHaveBeenCalledExactlyOnceWith('/home'));
  });

  it('blocks restored standalone authorization when policy content is unavailable', async () => {
    const { route, wait, users, router, host } = landing({ current: authenticated, revision: null });
    route.snapshot.queryParamMap = convertToParamMap({ redirect: '/mcp/authorize?state=return' });
    await wait('.entry-error');
    expect(users.loadUserById).toHaveBeenCalled();
    expect(host.querySelector('.entry-error')?.textContent).toBe('entry.user.open.error');
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it.each(['document', 'login'] as const)('reports a rejected %s popup chunk through the Angular error handler', async target => {
    if (target === 'login') localStorage.setItem(entryConsent, JSON.stringify(consent));
    const { click, render, router, selector } = landing();
    const failure = new Error('Chunk not available');
    const report = vi.spyOn(TestBed.inject(ErrorHandler), 'handleError').mockImplementation(() => {});
    const load = vi.spyOn(TestBed.inject(POPUP_ADAPTERS), 'load').mockRejectedValueOnce(failure);
    click(target === 'login' ? login : explore);
    await vi.waitFor(() => { render(); expect(report).toHaveBeenCalledWith(failure); });
    expect(load).toHaveBeenCalledWith(target === 'login' ? POPUP_ADAPTER.ENTRY_AUTH : POPUP_ADAPTER.DOCUMENT_VIEWER);
    expect(router.navigateByUrl).not.toHaveBeenCalled();
    expect(selector.openDemoBootstrapSelector).not.toHaveBeenCalled();
  });

  it.each(['document', 'login', 'profile'] as const)('ignores a %s popup chunk which resolves after leaving entry', async target => {
    if (target === 'login') localStorage.setItem(entryConsent, JSON.stringify(consent));
    const { click, render, fixture, editor, profiles, router, users } = landing({
      current: target === 'profile' ? authenticated : undefined
    });
    const adapters = TestBed.inject(POPUP_ADAPTERS);
    const original = adapters.load.bind(adapters);
    const key = target === 'login' ? POPUP_ADAPTER.ENTRY_AUTH
      : target === 'profile' ? POPUP_ADAPTER.PROFILE_EDITOR_HOST : POPUP_ADAPTER.DOCUMENT_VIEWER;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; }).then(() => original(key));
    const load = vi.spyOn(adapters, 'load').mockReturnValueOnce(pending);
    if (target === 'profile') users.loadUserById.mockResolvedValueOnce({ ...account, profileStatus: 'onboarding' });
    else click(target === 'login' ? login : explore);
    await vi.waitFor(() => { render(); expect(load).toHaveBeenCalledWith(key); });
    fixture.destroy();
    release();
    await pending;
    await Promise.resolve();
    expect(fixture.componentInstance['documentViewerComponent']()).toBeNull();
    expect(fixture.componentInstance['authPopupComponent']()).toBeNull();
    expect(fixture.componentInstance['profileEditorHostComponent']()).toBeNull();
    expect(editor.begin).not.toHaveBeenCalled();
    expect(profiles.setActiveUserProfile).not.toHaveBeenCalled();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('does not open a restored account if the session ends during entry preparation', async () => {
    const { session, users, router, button, render } = landing({ current: authenticated });
    session.currentSession.mockReturnValue(null);
    await vi.waitFor(() => { render(); expect(button(login).disabled).toBe(false); });
    expect(users.loadUserById).not.toHaveBeenCalled();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('ignores an unrelated document action and an approval for a withdrawn privacy revision', async () => {
    const { fixture, help, wait, click, selector, render } = landing();
    click(explore);
    await wait('.document-viewer-actions');
    const document = fixture.debugElement.query(By.directive(DocumentViewerComponent)).componentInstance as DocumentViewerComponent;
    const submit = (id: string) => document.action.emit({
      id, action: { id, label: id }, selectedSectionIds: ['statistics'], sourceEvent: new MouseEvent('click')
    });
    submit('print');
    expect(localStorage.getItem(entryConsentAudit)).toBeNull();
    help.activePrivacyRevision.set(null);
    render();
    expect(document.config()?.actions?.find(item => item.id === 'entry-privacy-accept')?.disabled).toBe(true);
    submit('entry-privacy-accept');
    expect(localStorage.getItem(entryConsent)).toBeNull();
    expect(selector.openDemoBootstrapSelector).not.toHaveBeenCalled();
  });

  it('retains the first login intent across rapid entry and consent clicks before controls repaint', async () => {
    const { button, wait, fixture, host, selector } = landing();
    button(login).click();
    button(explore).click();
    await wait('.document-viewer-actions');
    const document = fixture.debugElement.query(By.directive(DocumentViewerComponent)).componentInstance as DocumentViewerComponent;
    const accept = document.config()!.actions!.find(item => item.id === 'entry-privacy-accept')!;
    const event = { id: accept.id, action: accept, selectedSectionIds: [], sourceEvent: new MouseEvent('click') };
    document.action.emit(event);
    document.action.emit(event);
    document.config()!.onClose!();
    expect(fixture.componentInstance['privacyConfig']().actions?.find(item => item.id === accept.id)).toMatchObject({
      disabled: true, icon: 'hourglass_top', progress: { state: 'loading', shape: 'button' }
    });
    await wait('.firebase-auth-panel');
    expect(host.querySelectorAll('.firebase-auth-panel')).toHaveLength(1);
    expect(selector.openDemoBootstrapSelector).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(entryConsentAudit)!)).toHaveLength(1);
  });
});
