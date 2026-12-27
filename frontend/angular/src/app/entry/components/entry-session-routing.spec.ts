import { Component, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, type Routes } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayNavigationStore } from '@fssrepository/myscoutee-components';
import { environment } from '@common/environments/environment';
import { APP_STORAGE_KEYS } from '@common/app/shared/core/common/storage-scope';
import { SESSION_KEYS } from '@common/app/shared/core/base/application-services';
import { FirebaseAppService } from '@common/app/shared/core/base/services/accounts/firebase-app.service';
import { FirebaseAuthService } from '@common/app/shared/core/base/services/accounts/firebase-auth.service';
import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { LANDING_EXPLANATION_GUIDE } from '@common/app/shared/core/base/services/help/landing-explanation-guide';
import { HelpCenterService } from '@common/app/shared/core/base/services/help/help-center.service';
import { OfflineCacheService } from '@common/app/shared/core/base/services/platform/offline-cache.service';
import { PwaService } from '@common/app/shared/core/base/services/platform/pwa.service';
import { DeploymentConfigurationService } from '@common/app/shared/core/base/services/platform/deployment-configuration.service';
import { DEFAULT_DEPLOYMENT_BRANDING } from '@common/app/shared/core/contracts/platform/deployment-configuration.interface';
import { HttpSessionRegistryService } from '@common/app/shared/core/http/services/accounts/session-registry.service';
import { HttpUsersService } from '@common/app/shared/core/http/services/accounts/users.service';
import { SeedDemoBootstrapService } from '@common/app/shared/core/local/seed/services/platform/demo-bootstrap.service';
import { LocalUsersService } from '@common/app/shared/core/local/source/services/accounts/users.service';
import { DemoBootstrapSelectorStore } from '@common/app/shared/ui/context/stores/app/demo-bootstrap-selector.store';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { routes } from '../../app.routes';
import { EntryPageComponent } from './entry-page.component';

@Component({ template: 'workspace' })
class Destination {}

const admin = { id: 'admin-demo-1', name: 'Demo admin', admin: true, profileStatus: 'public' };
const member = { id: 'regular-user', name: 'Regular user', admin: false, profileStatus: 'public' };
const identity = { id: 'firebase-uid', email: 'member@example.test', name: 'Regular user', initials: 'RU' };

async function setup(local = false) {
  environment.activitiesDataSource = local ? 'local' : 'http';
  environment.firebaseLoginEnabled = true;
  environment.firebaseMessagingEnabled = false;
  const selector = { openDemoBootstrapSelector: vi.fn() };
  const registry = {
    registerDemoLogin: vi.fn().mockResolvedValue({ accepted: true }),
    registerLogin: vi.fn(async (sessionId: string) => ({
      accepted: true, session: { profile: identity, expiresAt: '2099-12-01T10:00:00Z', sessionId, accessToken: 'app-access' }
    })),
    revokeDemoSession: vi.fn().mockResolvedValue(undefined), revokeSession: vi.fn().mockResolvedValue(undefined)
  };
  const auth = {
    signIn: vi.fn().mockResolvedValue({ profile: identity }), signOut: vi.fn().mockResolvedValue(undefined),
    getIdToken: vi.fn().mockResolvedValue('firebase-id-token')
  };
  const data = {
    queryUserById: vi.fn(async (id?: string) => ({ user: id === admin.id ? admin : member })),
    peekCachedUserById: vi.fn((id: string) => id === admin.id ? admin : member)
  };
  const seed = { ensureDemoSelectorReady: vi.fn().mockResolvedValue(undefined) };
  // Exercise the product's actual workspace guards without mounting the destination's realtime UI.
  const protectedRoutes: Routes = routes.filter(route => ['home', 'admin', 'operator'].includes(route.path!))
    .map(({ path, data, canActivate, resolve }) => ({ path, data, canActivate, resolve, component: Destination }));
  TestBed.configureTestingModule({ providers: [
    provideRouter([{ path: 'entry', component: EntryPageComponent }, ...protectedRoutes]),
    { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } },
    { provide: PwaService, useValue: { appVersionLabel: () => '' } },
    { provide: DeploymentConfigurationService, useValue: { branding: signal(DEFAULT_DEPLOYMENT_BRANDING) } },
    { provide: HelpCenterService, useValue: {
      activePrivacyRevision: signal({ id: 'policy', version: 1, sections: [] }), activePrivacyVersionLabel: signal('v1')
    } },
    { provide: LANDING_EXPLANATION_GUIDE, useValue: {
      registerContext: () => () => undefined, beginVisit: vi.fn(), popupOpen: signal(false),
      launcherVisible: signal(false), canOfferLauncherIntroduction: () => false, currentContextKey: () => 'landing.entry'
    } },
    { provide: DemoBootstrapSelectorStore, useValue: selector }, { provide: SeedDemoBootstrapService, useValue: seed },
    { provide: LocalUsersService, useValue: data }, { provide: HttpUsersService, useValue: data },
    { provide: HttpSessionRegistryService, useValue: registry }, { provide: FirebaseAuthService, useValue: auth },
    { provide: FirebaseAppService, useFactory: () => {
      const session = inject(SessionService);
      return { ensureFirebaseRuntime: async () => { session.setFirebaseRuntimeAvailable(true); } };
    } },
    { provide: OfflineCacheService, useValue: { activateUser: vi.fn(), clearUser: vi.fn().mockResolvedValue(undefined) } },
    { provide: SESSION_KEYS, useValue: {
      readIndexedDbTableEntry: async () => null,
      updateIndexedDbTableEntry: async (_id: string, update: (value: null) => CryptoKey) => update(null)
    } }
  ] });
  localStorage.setItem(APP_STORAGE_KEYS.entryConsent, JSON.stringify({
    version: 'privacy:policy:v1', accepted: true, acceptedAtIso: '2026-03-20T08:20:00Z'
  }));
  const harness = await RouterTestingHarness.create('/entry');
  const session = TestBed.inject(SessionService);
  const profiles = TestBed.inject(UserProfileStore);
  const router = TestBed.inject(Router);
  const button = (css: string) => harness.routeNativeElement?.querySelector<HTMLButtonElement>(css);
  async function selectAdmin() {
    button('.entry-explore button')!.click();
    await vi.waitFor(() => expect(selector.openDemoBootstrapSelector).toHaveBeenCalledOnce());
    const choice = selector.openDemoBootstrapSelector.mock.calls[0][0];
    expect(choice.selectableModes).toContain('admin');
    return choice.onSelect(admin.id, 'admin');
  }
  async function requestSignIn() {
    button('.entry-auth-btn')!.click();
    await vi.waitFor(() => {
      harness.detectChanges();
      expect(button('.firebase-auth-provider-btn.google')).toBeTruthy();
    }, { timeout: 3000 });
    button('.firebase-auth-provider-btn.google')!.click();
  }
  async function signIn(destination = '/home', profileId = member.id) {
    await requestSignIn();
    await vi.waitFor(() => expect(router.url).toBe(destination), { timeout: 3000 });
    expect(await session.ensureSession()).toMatchObject({ kind: 'authenticated', profile: identity });
    expect(profiles.activeUserId()).toBe(profileId);
  }
  return { harness, session, router, registry, seed, profiles, data, auth, selectAdmin, requestSignIn, signIn };
}

describe('Entry selector, workspace guards and subsequent Firebase login', () => {
  const keys = [APP_STORAGE_KEYS.entryConsent, APP_STORAGE_KEYS.demoActiveUser, APP_STORAGE_KEYS.session];
  const initialMode = environment.activitiesDataSource;
  const initialFirebase = environment.firebaseLoginEnabled;
  const initialMessaging = environment.firebaseMessagingEnabled;
  let previous: Array<string | null>;

  beforeEach(async () => {
    const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto');
    vi.stubGlobal('crypto', webcrypto);
    previous = keys.map(key => localStorage.getItem(key));
    keys.forEach(key => localStorage.removeItem(key));
  });

  afterEach(async () => {
    await TestBed.inject(SessionService).ensureSession();
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    environment.activitiesDataSource = initialMode;
    environment.firebaseLoginEnabled = initialFirebase;
    environment.firebaseMessagingEnabled = initialMessaging;
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    });
  });

  it.each([true, false])('enters the actual admin route and stays there with a valid demo session (local=%s)', async local => {
    const { session, data, seed, registry, router, selectAdmin, harness } = await setup(local);
    expect(await selectAdmin()).toBe(true);
    expect(router.url).toBe('/admin');
    expect(harness.routeNativeElement?.textContent).toContain('workspace');
    expect(await session.ensureSession()).toMatchObject({ kind: 'demo', userId: admin.id });
    if (local) {
      expect(seed.ensureDemoSelectorReady).toHaveBeenCalledWith('union');
      expect(data.peekCachedUserById).toHaveBeenCalledWith(admin.id);
      expect(registry.registerDemoLogin).not.toHaveBeenCalled();
    } else {
      expect(registry.registerDemoLogin).toHaveBeenCalledOnce();
      expect(data.queryUserById).toHaveBeenCalledExactlyOnceWith(admin.id);
      expect(seed.ensureDemoSelectorReady).not.toHaveBeenCalled();
    }
    await harness.navigateByUrl('/home');
    expect(router.url).toBe('/admin');
  });

  it.each([
    ['/admin', admin, '/operator'],
    ['/operator', { ...member, id: 'ops', operator: true }, '/admin'],
    ['/home', member, '/operator']
  ] as const)('uses the server profile for %s and enforces the same role on later navigations', async (destination, profile, forbidden) => {
    const { data, router, harness, signIn } = await setup();
    data.queryUserById.mockResolvedValue({ user: profile });
    await signIn(destination, profile.id);
    expect(data.queryUserById).toHaveBeenCalledExactlyOnceWith(undefined);
    await harness.navigateByUrl(forbidden);
    expect(router.url).toBe(destination);
    expect(harness.routeNativeElement?.textContent).toContain('workspace');
  });

  it.each(['inactive', 'blocked'])('rejects a Firebase profile with %s status before opening a role page', async profileStatus => {
    const { data, router, harness, requestSignIn, auth, session, profiles } = await setup();
    data.queryUserById.mockResolvedValueOnce({ user: { ...member, profileStatus } });
    await requestSignIn();
    await vi.waitFor(() => {
      harness.detectChanges();
      expect(harness.routeNativeElement?.querySelector('[role=alert]')?.textContent).toContain('This account is not active.');
    });
    expect(auth.signOut).toHaveBeenCalledOnce();
    expect(router.url).toBe('/entry');
    expect(await session.ensureSession()).toBeNull();
    expect(profiles.activeUserId()).toBe('');
  });

  it.each(['demo', 'regular'])('opens a fresh Firebase session after ending the previous %s session', async previousKind => {
    const { session, profiles, auth, registry, selectAdmin, signIn, harness } = await setup();
    if (previousKind === 'demo') expect(await selectAdmin()).toBe(true);
    else await signIn();
    const previousId = session.currentSessionId();
    await session.logout();
    profiles.setActiveUserId('');
    expect(session.currentSession()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
    if (previousKind === 'demo') {
      expect(registry.revokeDemoSession).toHaveBeenCalledWith(previousId, admin.id);
    } else {
      expect(auth.signOut).toHaveBeenCalledOnce();
      expect(registry.revokeSession).toHaveBeenCalledWith(previousId, identity.id, 'app-access');
    }
    await harness.navigateByUrl('/entry', EntryPageComponent);
    await signIn();
    expect(auth.signIn).toHaveBeenLastCalledWith({ provider: 'google' });
    expect(registry.registerLogin).toHaveBeenLastCalledWith(session.currentSessionId(), 'firebase-id-token',
      expect.objectContaining({ provider: 'google' }));
    expect(session.currentSessionId()).not.toBe(previousId);
  });

  it.each(['failed-load', 'cancelled-navigation'])('does not strand a session after a demo admin selection with %s', async reason => {
    const { session, data, router, selectAdmin, registry, profiles } = await setup();
    if (reason === 'failed-load') data.queryUserById.mockRejectedValueOnce(new Error('unavailable'));
    else vi.spyOn(router, 'navigateByUrl').mockResolvedValueOnce(false);
    expect(await selectAdmin()).toBe(false);
    expect(await session.ensureSession()).toBeNull();
    expect(registry.revokeDemoSession).toHaveBeenCalledWith(expect.any(String), admin.id);
    expect(profiles.activeUserId()).toBe('');
    expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBeNull();
  });

  it('does not revoke a tracked admin session reused by the selector', async () => {
    const { session, router, selectAdmin, registry, profiles } = await setup();
    const previous = await session.startTrackedDemoSession(admin.id);
    vi.spyOn(router, 'navigateByUrl').mockResolvedValueOnce(false);
    expect(await selectAdmin()).toBe(false);
    expect(await session.ensureSession()).toEqual(previous);
    expect(profiles.activeUserId()).toBe(admin.id);
    expect(registry.revokeDemoSession).not.toHaveBeenCalled();
  });

  it('keeps the replacement session and active profile if the first navigation is cancelled late', async () => {
    const { session, router, selectAdmin, registry, profiles } = await setup();
    vi.spyOn(router, 'navigateByUrl').mockImplementationOnce(async () => {
      session.startDemoSession(member.id);
      profiles.setActiveUserId(member.id);
      return false;
    });
    expect(await selectAdmin()).toBe(false);
    expect(await session.ensureSession()).toMatchObject({ kind: 'demo', userId: member.id });
    expect(profiles.activeUserId()).toBe(member.id);
    expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBe(member.id);
    expect(registry.revokeDemoSession).not.toHaveBeenCalled();
  });
});
