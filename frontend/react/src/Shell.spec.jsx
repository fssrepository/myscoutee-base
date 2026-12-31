// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { isOverlayHistoryEntry } from '@fssrepository/myscoutee-components';
import { configure } from './runtime/options.js';

const environment = { activitiesDataSource: 'local', production: false, bootstrapOffsetInDays: 0,
  apiBaseUrl: '/api', serviceWorkerEnabled: false, firebaseLoginEnabled: false, firebaseMessagingEnabled: false };
const options = { storagePrefix: 'react-shell', productName: 'Demo' };
configure(environment, options);
const { createServices } = await import('./runtime/platform');
const { Shell } = await import('./Shell');
const { UserDto } = await import('@shared/core/contracts/accounts/user.interface');
const { resolveRouteConfigEntry } = await import('@shared/core/base/config');
const { preloadAdapterMode } = await import('@shared/core/base/adapter-loaders');
const { HttpUsersService } = await import('@shared/core/http/services/accounts/users.service');
const { USER_LOGOUT_CONTEXT_KEY } = await import('@shared/core/base/services/accounts/account-actions');
const profileRoute = resolveRouteConfigEntry('/auth/me');
const originalDelay = profileRoute.demoDelayMs;
const policy = { id: 'privacy', version: 3, summary: 'Policy', sections: [
  { id: 'required', title: 'Mandatory', contentHtml: '<p>Privacy information</p>' },
  { id: 'custom', title: 'Optional', optional: true, contentHtml: '<p>Optional processing</p>' }
] };
const consent = { revisionId: policy.id, revisionVersion: policy.version, approvedOptionalSectionIds: ['custom'] };
const oauth = '/mcp/authorize?client_id=client&state=return%20%26%20profile';
let services, host, root, user, hydrate, loadConsent, syncConsent, logout;

beforeAll(async () => {
  await preloadAdapterMode('local');
  await preloadAdapterMode('http');
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  history.replaceState(null, '', '/home');
  document.head.innerHTML = '<base href="/">';
  environment.activitiesDataSource = 'local';
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  services = createServices();
  localStorage.setItem(services.keys.explanationGuideIntroductionSeen, 'true');
  services.privacy.applyState({ activeRevision: policy, revisions: [policy], auditTrail: [], availableLanguages: [], guideFields: [] });
  user = { ...new UserDto(), id: 'member', name: 'Alice', initials: 'A', profileStatus: 'public', locationCoordinates: null };
  services.session.startDemoSession(user.id);
  vi.spyOn(services, 'seedDemo').mockResolvedValue();
  vi.spyOn(services.users, 'realtimePollIntervalMs').mockReturnValue(0);
  vi.spyOn(services.operator, 'preloadDeploymentUpdate').mockResolvedValue();
  vi.spyOn(services.users, 'peekCurrentUser').mockImplementation(() => services.profiles.activeUserProfile());
  hydrate = vi.spyOn(services.users, 'loadUserById').mockImplementation(async () => {
    services.profiles.setActiveUserProfile(user);
    return user;
  });
  loadConsent = vi.spyOn(services.privacy, 'loadConsent').mockResolvedValue(consent);
  syncConsent = vi.spyOn(services.privacy, 'syncAnonymousEntryConsent').mockResolvedValue(false);
  logout = vi.spyOn(services.session, 'logout');
});

afterEach(async () => {
  await act(async () => root.unmount());
  services.destroy();
  host.remove();
  history.replaceState(null, '', '/');
  document.head.innerHTML = '';
  localStorage.clear();
  profileRoute.demoDelayMs = originalDelay;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const click = selector => act(async () => document.querySelector(selector).click());
const settled = () => act(async () => { await vi.dynamicImportSettled(); });
async function visit(path = '/home', config = options) {
  await services.router.navigateByUrl(path, { replaceUrl: true });
  await act(async () => root.render(<Shell services={services} options={config} environment={environment}/>));
  await settled();
}

it.each(['blocked', 'inactive'])('keeps the exact MCP return URL on refusal of a %s account', async status => {
  user.profileStatus = status;
  await visit(oauth);
  expect(location.pathname).toBe('/entry');
  expect(new URLSearchParams(location.search).get('redirect')).toBe(oauth);
  expect(host.querySelector('[role=alert]').textContent).toBe('This account is not active.');
  expect(loadConsent).not.toHaveBeenCalled();
  expect(logout).toHaveBeenCalledOnce();
  expect(services.profiles.activeUserId()).toBe('');
});

it.each(['unavailable', 'missing'])('releases the demo admin when its profile is %s', async reason => {
  user.admin = true;
  if (reason === 'missing') hydrate.mockResolvedValueOnce(null);
  else hydrate.mockRejectedValueOnce(new Error('Unavailable'));
  await visit('/admin');
  expect(logout).toHaveBeenCalledOnce();
  expect(await services.session.ensureSession()).toBeNull();
  expect(services.profiles.activeUserId()).toBe('');
  expect(location.pathname).toBe('/entry');
  expect(new URLSearchParams(location.search).get('redirect')).toBe('/admin');
  expect(localStorage.getItem(services.keys.demoActiveUser)).toBeNull();
  expect(host.querySelector('.base-account')).toBeNull();
});

it('does not publish entry choices after the visitor leaves a pending consent check', async () => {
  const wait = Promise.withResolvers();
  loadConsent.mockReturnValueOnce(wait.promise);
  await visit();
  expect(loadConsent).toHaveBeenCalledWith(user.id, policy.id, policy.version);
  expect(host.querySelector('.base-account')).toBeNull();
  vi.spyOn(services.help, 'preload').mockResolvedValue({ activeRevision: policy });
  await act(async () => services.router.navigateByUrl('/terms'));
  await act(async () => wait.resolve(null));
  expect(syncConsent).not.toHaveBeenCalled();
  expect(host.querySelector('.base-public')).toBeTruthy();
  expect(services.router.url).toBe('/terms');
});

it('requests consent for the hydrated profile and keeps saved choices when the provider identity differs', async () => {
  const session = { kind: 'authenticated', profile: { id: 'firebase-uid' } };
  vi.spyOn(services.session, 'ensureSession').mockResolvedValue(session);
  vi.spyOn(services.session, 'currentSession').mockReturnValue(session);
  await visit();
  expect(hydrate).toHaveBeenCalledWith(undefined);
  expect(loadConsent).toHaveBeenCalledExactlyOnceWith(user.id, policy.id, policy.version);
  expect(syncConsent).not.toHaveBeenCalled();
  expect(host.querySelector('.base-account').textContent).toContain(user.name);
});

it.each([null, { revisionId: 'old-policy', revisionVersion: 3 }, { revisionId: 'privacy', revisionVersion: 1 }])(
  'requires account synchronization when saved consent is %j', async saved => {
    loadConsent.mockResolvedValue(saved);
    syncConsent.mockResolvedValue(true);
    await visit();
    expect(syncConsent).toHaveBeenCalledExactlyOnceWith(user.id, expect.objectContaining({ id: policy.id, version: policy.version }));
    expect(host.querySelector('.base-account')).toBeTruthy();
  }
);

it('prevents protected content until the new policy is accepted and confirmed by the account service', async () => {
  loadConsent.mockResolvedValue({ ...consent, revisionVersion: 1 });
  const save = vi.spyOn(services.privacy, 'saveConsent').mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(async () => { loadConsent.mockResolvedValue(consent); return consent; });
  await visit();
  expect(host.querySelector('.base-account')).toBeNull();
  expect(host.querySelector('.base-document [aria-pressed]').getAttribute('aria-pressed')).toBe('true');
  await click('.ui-popup__body button.primary');
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(host.querySelector('.base-account')).toBeNull();
  await click('.ui-popup__body button.primary');
  await settled();
  expect(save).toHaveBeenLastCalledWith({
    userId: user.id, revisionId: policy.id, revisionVersion: policy.version, source: 'settings',
    approvedOptionalSectionIds: ['custom']
  });
  expect(host.querySelector('.base-account')).toBeTruthy();
});

it('waits for confirmation, retains failed reactivation and restores only the prior profile status', async () => {
  Object.assign(user, { profileStatus: 'deleted', previousProfileStatus: 'friends only', deletedAtIso: new Date().toISOString() });
  const save = vi.spyOn(services.users, 'saveUserProfile').mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(async updated => { services.profiles.setActiveUserProfile(updated); return updated; });
  await visit();
  expect(save).not.toHaveBeenCalled();
  expect(loadConsent).not.toHaveBeenCalled();
  await click('.dialog-actions button:last-child');
  expect(host.querySelector('.dialog-error')).toBeTruthy();
  await click('.dialog-actions button:last-child');
  await settled();
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    id: user.id, profileStatus: 'friends only', previousProfileStatus: null, deletedAtIso: null
  }));
  expect(host.querySelector('.base-account')).toBeTruthy();
});

it('cancels account restoration without writing or starting consent', async () => {
  Object.assign(user, { profileStatus: 'deleted', deletedAtIso: new Date().toISOString() });
  const save = vi.spyOn(services.users, 'saveUserProfile');
  await visit();
  await click('.dialog-actions button:first-child');
  expect(services.router.url).toBe('/entry');
  expect(save).not.toHaveBeenCalled();
  expect(loadConsent).not.toHaveBeenCalled();
  expect(logout).toHaveBeenCalledOnce();
});

it('defers onboarding writes until the user completes the profile and checks consent afterwards', async () => {
  user.profileStatus = 'onboarding';
  const save = vi.spyOn(services.users, 'saveUserProfile').mockImplementation(async updated => {
    services.profiles.setActiveUserProfile(updated);
    return updated;
  });
  await visit();
  expect(host.querySelector('[data-guide-field="profile-form"]')).toBeTruthy();
  expect(loadConsent).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  await click('[data-guide-field="profile-save"]');
  await settled();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ profileStatus: 'public', deletedAtIso: null }));
  expect(loadConsent).toHaveBeenCalledOnce();
  expect(host.querySelector('.base-account')).toBeTruthy();
});

it('uses the matching demo profile preview during hydration and replaces it with the live profile', async () => {
  const wait = Promise.withResolvers();
  hydrate.mockReturnValueOnce(wait.promise);
  const image = '/api/media/public?key=images%2Fowner%2Fprofile%2Fupload%2Flarge.webp';
  const cache = vi.spyOn(services.offlineCache, 'readUser').mockReturnValue({ user: { id: user.id, images: [image] } });
  await visit();
  expect(cache).toHaveBeenCalledWith(user.id);
  const avatar = host.querySelector('[data-guide-item="navigator-avatar"]');
  expect(avatar.disabled).toBe(true);
  expect(avatar.querySelector('.app-menu__button-row-ring')).toBeTruthy();
  expect(avatar.querySelector('img').getAttribute('src')).toBe(image.replace('large', 'small'));
  expect(loadConsent).not.toHaveBeenCalled();
  await act(async () => {
    services.profiles.setActiveUserProfile(user);
    wait.resolve(user);
  });
  await settled();
  expect(host.querySelector('[data-guide-item="navigator-avatar"]')).toBeNull();
  expect(host.querySelector('.base-account').textContent).toContain(user.name);
});

it('discards a demo preview owned by another user', async () => {
  hydrate.mockReturnValueOnce(new Promise(() => {}));
  vi.spyOn(services.offlineCache, 'readUser').mockReturnValue({ user: { id: 'other', images: ['/other.webp'] } });
  await visit();
  expect(host.querySelector('[data-guide-item="navigator-avatar"] img')).toBeNull();
  expect(host.querySelector('[data-guide-item="navigator-avatar"]').disabled).toBe(true);
});

it.each([undefined, 'data:image/webp;base64,UklGRg=='])(
  'uses only a session preview (%s) during authenticated startup, without requesting protected media', async preview => {
    const login = { kind: 'authenticated', profile: { id: 'firebase' },
      avatarImageUrl: '/api/media/private?key=images%2Fowner%2Flarge.webp', avatarImageDataUrl: preview };
    vi.spyOn(services.session, 'ensureSession').mockResolvedValue(login);
    vi.spyOn(services.session, 'currentSession').mockReturnValue(login);
    const cache = vi.spyOn(services.offlineCache, 'readUser');
    hydrate.mockReturnValueOnce(new Promise(() => {}));
    await visit();
    const avatar = host.querySelector('[data-guide-item="navigator-avatar"]');
    expect(avatar.disabled).toBe(true);
    expect(avatar.querySelector('img')?.getAttribute('src')).toBe(preview);
    expect(cache).not.toHaveBeenCalled();
  }
);

const confirmAction = '.dialog-actions button:last-child';
const logoutStatus = () => services.runtime.getLoadingState(USER_LOGOUT_CONTEXT_KEY).status;
async function openAccountAction(action) {
  await click('[data-guide-field="member-avatar"]');
  await click('[data-guide-item="settings"]');
  await click('[data-guide-item="' + action + '"]');
}

it.each([['member', '/home'], ['admin', '/admin'], ['operator', '/operator']])(
  'keeps the %s session until the configured logout delay expires, then skips a second revocation', async (role, path) => {
    Object.assign(user, { admin: role === 'admin', operator: role === 'operator' });
    profileRoute.demoDelayMs = 1500;
    await visit(path);
    await openAccountAction('logout');
    expect(logout).not.toHaveBeenCalled();
    vi.useFakeTimers();
    await click(confirmAction);
    expect(logoutStatus()).toBe('loading');
    expect(host.querySelector(confirmAction).disabled).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(1499));
    expect(logout).not.toHaveBeenCalled();
    expect(services.router.url).toBe(path);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(logout).toHaveBeenCalledExactlyOnceWith({ sessionAlreadyRevoked: true });
    expect(services.profiles.activeUserId()).toBe('');
    expect(services.router.url).toBe('/entry');
  }
);

it('cancels the pending logout request when leaving the application', async () => {
  profileRoute.demoDelayMs = 1500;
  await visit();
  await openAccountAction('logout');
  vi.useFakeTimers();
  await click(confirmAction);
  expect(logoutStatus()).toBe('loading');
  await act(async () => root.render(null));
  expect(logoutStatus()).toBe('idle');
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(logout).not.toHaveBeenCalled();
  expect(services.session.currentSession().userId).toBe(user.id);
});

it('shows a rejected remote logout, keeps the session and lets the user retry', async () => {
  await visit();
  environment.activitiesDataSource = 'http';
  const submit = vi.spyOn(HttpUsersService.prototype, 'logoutUser')
    .mockResolvedValueOnce({ submitted: false, message: 'Try again' })
    .mockResolvedValueOnce({ submitted: true, message: null });
  await openAccountAction('logout');
  await click(confirmAction);
  expect(submit).toHaveBeenCalledWith({ userId: user.id }, expect.any(AbortSignal), undefined);
  expect(logoutStatus()).toBe('error');
  expect(host.textContent).toContain('Try again');
  expect(host.querySelectorAll('.dialog-actions button')).toHaveLength(1);
  await click(confirmAction);
  await vi.waitFor(() => expect(isOverlayHistoryEntry()).toBe(false));
  expect(submit).toHaveBeenCalledTimes(1);
  expect(logout).not.toHaveBeenCalled();
  expect(services.profiles.activeUserId()).toBe(user.id);
  await click('[data-guide-item="settings"]');
  await click('[data-guide-item="logout"]');
  await click(confirmAction);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(logout).toHaveBeenCalledExactlyOnceWith({ sessionAlreadyRevoked: true });
  expect(services.router.url).toBe('/entry');
});

it.each(['read', 'sync'])('keeps content locked after a failed consent %s and checks again on retry', async stage => {
  const loadPages = vi.fn().mockResolvedValue([]);
  if (stage === 'read') loadConsent.mockRejectedValueOnce(new Error('offline'));
  else {
    loadConsent.mockResolvedValueOnce(null);
    syncConsent.mockRejectedValueOnce(new Error('offline'));
  }
  await visit('/home?page=articles', { ...options, loadMemberPages: loadPages });
  expect(host.querySelector('[role=alert]').textContent).toBe('document.load.failed');
  expect(host.querySelector('.base-workspace')).toBeNull();
  expect(loadPages).not.toHaveBeenCalled();
  expect(logout).not.toHaveBeenCalled();
  const retry = Promise.withResolvers();
  loadConsent.mockReturnValueOnce(retry.promise);
  await click('.base-public button.primary');
  expect(loadConsent).toHaveBeenCalledTimes(2);
  expect(host.querySelector('.base-workspace')).toBeNull();
  expect(loadPages).not.toHaveBeenCalled();
  await act(async () => retry.resolve(consent));
  await settled();
  expect(loadPages).toHaveBeenCalledOnce();
  expect(host.querySelector('.base-account').textContent).toContain(user.name);
  expect(services.router.url).toBe('/home?page=articles');
});

it('preserves the MCP request and returns to entry when its account consent cannot be checked', async () => {
  loadConsent.mockRejectedValueOnce(new Error('offline'));
  await visit(oauth);
  expect(services.router.url).toBe('/entry?redirect=' + encodeURIComponent(oauth));
  expect(syncConsent).not.toHaveBeenCalled();
  expect(logout).toHaveBeenCalledOnce();
  expect(host.querySelector('.base-workspace')).toBeNull();
});

it('rejects a mismatched demo profile before granting elevated access or loading consent', async () => {
  Object.assign(user, { id: 'different-account', operator: true });
  await visit('/operator');
  expect(hydrate).toHaveBeenCalledWith('member');
  expect(loadConsent).not.toHaveBeenCalled();
  expect(services.operator.preloadDeploymentUpdate).not.toHaveBeenCalled();
  expect(logout).toHaveBeenCalledOnce();
  expect(services.router.url).toBe('/entry?redirect=%2Foperator');
});

it('does not apply an old consent response to a different profile in the same session', async () => {
  const wait = Promise.withResolvers();
  loadConsent.mockReturnValueOnce(wait.promise);
  await visit();
  await act(async () => {
    services.profiles.setActiveUserProfile({ ...user, id: 'another' });
    wait.resolve(null);
  });
  expect(syncConsent).not.toHaveBeenCalled();
  expect(host.querySelector('.base-workspace')).toBeNull();
  expect(logout).toHaveBeenCalledOnce();
});

it('refuses a deleted profile outside its recovery period and never offers to restore it', async () => {
  Object.assign(user, { profileStatus: 'deleted', deletedAtIso: new Date(Date.now() - 31 * 86400000).toISOString() });
  const save = vi.spyOn(services.users, 'saveUserProfile');
  await visit();
  expect(host.querySelector('.dialog-actions')).toBeNull();
  expect(host.querySelector('[role=alert]').textContent).toBe('This account can no longer be reactivated.');
  expect(save).not.toHaveBeenCalled();
  expect(loadConsent).not.toHaveBeenCalled();
  expect(logout).toHaveBeenCalledOnce();
});

it('consumes an operator update notification once, keeping the other parameters without replaying on Back', async () => {
  user.operator = true;
  const load = vi.spyOn(services.operator, 'loadDeploymentUpdate').mockResolvedValue();
  await visit('/operator');
  await click('[data-guide-field="member-avatar"]');
  const panel = () => host.querySelector('[data-guide-surface="operator.updates"]');
  const navigate = vi.spyOn(services.router, 'navigateByUrl');
  const request = '/operator?source=notice&notificationTarget=updates&tag=a&tag=b#release';
  const consumed = '/operator?source=notice&tag=a&tag=b#release';
  await act(async () => services.router.navigateByUrl(request));
  await settled();
  expect(navigate).toHaveBeenLastCalledWith(consumed, { replaceUrl: true });
  expect(services.router.url).toBe(consumed);
  expect(host.querySelector('.base-navigation')).toBeNull();
  expect(panel()).toBeTruthy();
  expect(load).toHaveBeenCalledOnce();
  const length = history.length;
  await click('.ui-popup__close');
  expect(history.length).toBe(length);
  expect(services.router.url).toBe(consumed);
  expect(panel()).toBeNull();
  await act(async () => services.router.navigateByUrl('/operator'));
  await act(async () => {
    const back = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
    history.back();
    await back;
  });
  expect(services.router.url).toBe(consumed);
  expect(panel()).toBeNull();
  expect(load).toHaveBeenCalledOnce();
});

it('ignores unknown notification targets and still opens the ordinary updates page from the operator menu', async () => {
  user.operator = true;
  const load = vi.spyOn(services.operator, 'loadDeploymentUpdate').mockResolvedValue();
  await visit('/operator?notificationTarget=unrelated');
  expect(load).not.toHaveBeenCalled();
  expect(services.router.url).toBe('/operator?notificationTarget=unrelated');
  await click('[data-guide-item="updates"]');
  await settled();
  expect(load).toHaveBeenCalledOnce();
  expect(services.router.url).toBe('/operator?page=updates');
  await click('.ui-popup__close');
  expect(services.router.url).toBe('/operator');
});

it('leaves operator notification parameters inert for a member', async () => {
  const load = vi.spyOn(services.operator, 'loadDeploymentUpdate');
  await visit('/home?notificationTarget=updates');
  expect(services.router.url).toBe('/home?notificationTarget=updates');
  expect(host.querySelector('.base-account')).toBeTruthy();
  expect(load).not.toHaveBeenCalled();
});

it('keeps the user signed in after failed deletion and requires a fresh confirmation before trying again', async () => {
  const remove = vi.spyOn(services.users, 'deleteUser').mockRejectedValueOnce(new Error('Internal service failure'))
    .mockResolvedValueOnce();
  await visit();
  await openAccountAction('delete');
  expect(host.textContent).toContain('account.deletion.retention.warning');
  expect(remove).not.toHaveBeenCalled();
  await click(confirmAction);
  expect(host.textContent).toContain('account.delete.error');
  expect(host.textContent).not.toContain('Internal service failure');
  expect(host.querySelectorAll('.dialog-actions button')).toHaveLength(1);
  await click(confirmAction);
  // Wait for the browser to leave the dismissed notice before starting a new deletion.
  await vi.waitFor(() => expect(isOverlayHistoryEntry()).toBe(false));
  expect(remove).toHaveBeenCalledExactlyOnceWith(user.id);
  expect(logout).not.toHaveBeenCalled();
  expect(services.profiles.activeUserId()).toBe(user.id);
  await click('[data-guide-item="settings"]');
  await click('[data-guide-item="delete"]');
  await click(confirmAction);
  expect(remove).toHaveBeenCalledTimes(2);
  expect(logout).toHaveBeenCalledExactlyOnceWith({ sessionAlreadyRevoked: false });
  expect(services.router.url).toBe('/entry');
});

it('retains the account menu when member pages fail to load and lets the user toggle explanations and dismiss the menu', async () => {
  const pending = Promise.withResolvers();
  const loadMemberPages = vi.fn(() => pending.promise);
  await visit('/home', { ...options, loadMemberPages });
  expect(loadMemberPages).toHaveBeenCalledOnce();
  await act(async () => pending.reject(new Error('offline')));
  expect(host.querySelector('[role=alert]').textContent).toBe('content.load.error.title');
  const account = host.querySelector('[data-guide-field="member-avatar"]');
  const initiallyEnabled = services.guide.enabled();
  await click('.base-account');
  expect(document.activeElement).toBe(host.querySelector('[data-guide-field="close"]'));
  await click('[data-guide-item="explanations"]');
  expect(services.guide.enabled()).toBe(!initiallyEnabled);
  await act(async () => host.querySelector('.base-navigation').dispatchEvent(new KeyboardEvent('keydown', {
    bubbles: true, key: 'Escape'
  })));
  expect(account.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(account);
  await click('.base-account');
  await click('.base-shade');
  expect(document.activeElement).toBe(account);
  expect(host.querySelector('.base-navigation')).toBeNull();
});

it('retains member page filters but removes the previous chat selection when opening and closing a registered page', async () => {
  const articles = {
    menu: { id: 'articles', label: 'Articles', icon: 'article' },
    component: ({ user, params }) => <p data-current={user.id}>{params.view || 'latest'}</p>
  };
  await visit('/home?view=month&tag=a&tag=b&chatId=old', { ...options, loadMemberPages: async () => [articles] });
  await click('.base-account');
  await click('[data-guide-item="articles"]');
  expect(host.querySelector('.base-navigation')).toBeNull();
  expect(host.querySelector('[data-current="member"]').textContent).toBe('month');
  expect(services.router.url).toBe('/home?view=month&tag=a&tag=b&page=articles');
  await click('.ui-popup__close');
  expect(services.router.url).toBe('/home?view=month&tag=a&tag=b');
});

it('opens an explicitly targeted chat but drops that chat ID on close and when using the chat menu again', async () => {
  const load = vi.spyOn(services.chats, 'queryChatById').mockResolvedValue(null);
  vi.spyOn(services.chats, 'queryActivitiesChatPage').mockResolvedValue({ items: [], total: 0 });
  await visit('/home?page=chat&chatId=notice&view=week');
  expect(load).toHaveBeenCalledExactlyOnceWith('notice');
  await click('.ui-popup__close');
  expect(services.router.url).toBe('/home?view=week');
  await click('.base-account');
  await click('[data-guide-item="chat"]');
  expect(services.router.url).toBe('/home?view=week&page=chat');
  expect(load).toHaveBeenCalledOnce();
});

const request = {
  id: 'invite', requestedBy: 'bob', status: 'pending', version: 3, requestedAtIso: '2026-10-11T10:00:00Z',
  contact: { userId: 'bob', name: 'Bob', initials: 'B', city: 'Bratislava' }
};
const room = {
  id: 'direct', title: 'Private room', dateIso: request.requestedAtIso, channelType: 'contact',
  memberIds: ['member', 'bob'], members: [{ id: 'bob', name: 'Bob' }]
};
const emptyAccess = { records: [], pendingCount: 0, blockedCount: 0 };
async function confirmCard(selector, action) {
  await click(selector + ' [data-guide-field="card-actions"]');
  await click('[data-guide-item="' + action + '"]');
  await click('.dialog-actions button[data-palette]');
}

it.each(['accept', 'remove'])('handles %s from an incoming chat link without reopening it on return', async action => {
  const access = services.chatAccess;
  const approved = action === 'accept';
  vi.spyOn(services.chats, 'queryActivitiesChatPage').mockResolvedValue({ items: [], total: 0 });
  vi.spyOn(access.service, 'loadChatAccess').mockResolvedValue({ ...emptyAccess, records: [request], pendingCount: 1 });
  const change = vi.spyOn(access.service, 'changeChatAccess').mockResolvedValue({ ...emptyAccess, chat: approved ? room : undefined });
  await visit('/home?page=chat&chatRequests=incoming&view=week');
  expect(host.querySelector('[data-guide-control="chat-requests"] .ui-popup__action-counter').textContent).toBe('1');
  expect(host.querySelector('[data-single-row-id="invite"]').textContent).toContain('Bob');
  await confirmCard('[data-single-row-id="invite"]', action);
  expect(change).toHaveBeenCalledExactlyOnceWith('bob', approved ? 'approve' : 'reject', 3, undefined);
  expect(host.querySelector('[data-single-row-id="invite"]')).toBeNull();
  expect(access.pendingCount()).toBe(0);
  expect(!!host.querySelector('[data-single-row-id="direct"]')).toBe(approved);
  await click('.ui-popup__body .ui-popup__close');
  expect(access.requestsOpen()).toBe(false);
  await click('.ui-popup__close');
  expect(services.router.url).toBe('/home?view=week');
});

it('refreshes channels when a pending request is approved on another device', async () => {
  const access = services.chatAccess;
  const snapshot = Promise.withResolvers();
  services.users.realtimePollIntervalMs.mockReturnValue(60_000);
  const poll = vi.spyOn(services.users, 'pollUserRealtimeSnapshot').mockReturnValueOnce(snapshot.promise);
  const load = vi.spyOn(services.chats, 'queryActivitiesChatPage').mockResolvedValueOnce({ items: [], total: 0 })
    .mockResolvedValue({ items: [room], total: 1 });
  const permissions = Promise.withResolvers();
  vi.spyOn(access.service, 'loadChatAccess')
    .mockResolvedValueOnce({ ...emptyAccess, records: [request], pendingCount: 1 })
    .mockReturnValueOnce(permissions.promise);
  await visit('/home?page=chat');
  await click('[data-guide-control="chat-requests"]');
  expect(host.querySelector('[data-single-row-id="invite"]')).toBeTruthy();
  await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
  await act(async () => snapshot.resolve({
    cursor: 'next', counters: { chats: 1, chat: 0, contactRequestsPending: 0, blockedCount: 2 }, notificationDevices: []
  }));
  expect(host.querySelector('[data-guide-control="chat-blocked"] .ui-popup__action-counter').textContent).toBe('2');
  expect(access.pendingCount()).toBe(0);
  await act(async () => permissions.resolve({ ...emptyAccess, blockedCount: 2, records: [{ ...request, status: 'approved' }] }));
  expect(load).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[data-single-row-id="invite"]')).toBeNull();
  expect(host.querySelector('[data-single-row-id="direct"]')).toBeTruthy();
});

it('blocks a chat participant and unblocks them from the blocked contacts list', async () => {
  const access = services.chatAccess;
  vi.spyOn(services.chats, 'queryActivitiesChatPage').mockResolvedValue({ items: [room], total: 1 });
  vi.spyOn(access.service, 'blockedPage').mockResolvedValue({ items: [{ id: 'bob', name: 'Bob' }], total: 1 });
  const change = vi.spyOn(access.service, 'changeChatAccess').mockResolvedValueOnce({ ...emptyAccess, blockedCount: 1 })
    .mockResolvedValue(emptyAccess);
  await visit('/home?page=chat');
  await confirmCard('[data-single-row-id="direct"]', 'blockUser');
  expect(change).toHaveBeenCalledWith('bob', 'block', undefined, undefined);
  expect(host.querySelector('[data-single-row-id="direct"]')).toBeNull();
  expect(host.querySelector('[data-guide-control="chat-blocked"] .ui-popup__action-counter').textContent).toBe('1');
  await click('[data-guide-control="chat-blocked"]');
  expect(host.querySelector('.ui-image-card').textContent).toContain('Bob');
  await confirmCard('.ui-image-card', 'unblock');
  expect(change).toHaveBeenLastCalledWith('bob', 'unblock', undefined, undefined);
  expect(host.querySelector('.ui-image-card')).toBeNull();
  expect(access.blockedCount()).toBe(0);
  await click('.ui-popup__body .ui-popup__close');
  expect(access.blockedOpen()).toBe(false);
});

it('applies the server counters when leaving a room', async () => {
  vi.spyOn(services.chats, 'queryActivitiesChatPage').mockResolvedValue({ items: [room], total: 1 });
  const leave = vi.spyOn(services.chats, 'leaveChat').mockResolvedValue({ chats: 3, chatCounters: 2 });
  await visit('/home?page=chat');
  await confirmCard('[data-single-row-id="direct"]', 'leaveResource');
  expect(leave).toHaveBeenCalledExactlyOnceWith('direct');
  expect(services.profiles.activeUserProfile().activities).toMatchObject({ chats: 3, chat: 2 });
  expect(host.querySelector('[data-single-row-id="direct"]')).toBeNull();
});

it.each(['Location is not supported', ''])('rejects an ineligible member before consent (%s)', async message => {
  user.locationCoordinates = { latitude: 47, longitude: 18 };
  const eligibility = vi.spyOn(services.users, 'checkLocationEligibility').mockResolvedValue({ eligible: false, message });
  await visit('/home?view=week');
  expect(eligibility).toHaveBeenCalledWith(user.locationCoordinates);
  expect(host.querySelector('[role=alert]').textContent).toBe(message || 'Unavailable in your country');
  expect(loadConsent).not.toHaveBeenCalled();
  expect(services.router.url).toBe('/entry?redirect=%2Fhome%3Fview%3Dweek');
  expect(logout).toHaveBeenCalledOnce();
});

it('does not request consent after a missing policy or try to resume an expired login', async () => {
  const prepare = vi.spyOn(services.privacy, 'prepareOpen').mockResolvedValueOnce(null);
  await visit();
  expect(prepare).toHaveBeenCalled();
  expect(host.querySelector('[role=alert]').textContent).toBe('Privacy content is not available right now.');
  expect(loadConsent).not.toHaveBeenCalled();
  expect(logout).toHaveBeenCalledOnce();
  expect(host.querySelector('.base-workspace')).toBeNull();
});

it('reports a lost session at entry without dropping the pending redirect or loading user data', async () => {
  environment.activitiesDataSource = 'http';
  vi.spyOn(services.session, 'ensureSession').mockResolvedValue(null);
  const target = '/entry?redirect=%2Fhome%3Fpage%3Dchat';
  await visit(target);
  expect(services.router.url).toBe(target);
  expect(host.querySelector('[role=alert]').textContent).toBe('entry.user.open.error');
  expect(hydrate).not.toHaveBeenCalled();
  expect(logout).toHaveBeenCalledOnce();
});

it.each(['profile', 'location', 'policy', 'sync', 'read error'])(
  'discards a late %s result after navigating to the public terms page', async stage => {
    const work = Promise.withResolvers();
    const eligibility = vi.spyOn(services.users, 'checkLocationEligibility').mockResolvedValue({ eligible: true });
    const prepare = vi.spyOn(services.privacy, 'prepareOpen');
    user.locationCoordinates = { latitude: 47, longitude: 18 };
    if (stage === 'profile') hydrate.mockReturnValueOnce(work.promise);
    if (stage === 'location') eligibility.mockReturnValueOnce(work.promise);
    if (stage === 'policy') prepare.mockReturnValueOnce(work.promise);
    if (stage === 'sync') {
      loadConsent.mockResolvedValueOnce(null);
      syncConsent.mockReturnValueOnce(work.promise);
    }
    if (stage === 'read error') loadConsent.mockReturnValueOnce(work.promise);
    await visit();
    expect(host.querySelector('.base-account')).toBeNull();
    vi.spyOn(services.help, 'preload').mockResolvedValue({ activeRevision: policy });
    await act(async () => services.router.navigateByUrl('/terms'));
    await act(async () => {
      if (stage === 'read error') work.reject(new Error('offline'));
      else work.resolve({ profile: user, location: { eligible: true }, policy, sync: true }[stage]);
    });
    if (stage === 'profile') expect(eligibility).not.toHaveBeenCalled();
    if (stage === 'location') expect(prepare).not.toHaveBeenCalled();
    if (stage === 'policy') expect(loadConsent).not.toHaveBeenCalled();
    if (stage === 'sync') expect(syncConsent).toHaveBeenCalledOnce();
    if (stage === 'read error') expect(loadConsent).toHaveBeenCalledOnce();
    expect(services.router.url).toBe('/terms');
    expect(host.querySelector('.base-workspace')).toBeNull();
    expect(logout).not.toHaveBeenCalled();
  }
);

it('lets the user log out from a failed consent check without opening a protected page', async () => {
  loadConsent.mockRejectedValueOnce(new Error('Unavailable'));
  await visit();
  await click('.base-public button:not(.primary)');
  expect(services.router.url).toBe('/entry');
  expect(loadConsent).toHaveBeenCalledOnce();
  expect(logout).toHaveBeenCalledExactlyOnceWith({ sessionAlreadyRevoked: false });
  expect(host.querySelector('.base-workspace')).toBeNull();
});

it('immediately hides protected content when a new privacy revision is published and waits for consent', async () => {
  await visit();
  expect(host.querySelector('.base-account')).toBeTruthy();
  const next = { ...policy, version: 4 };
  const pending = Promise.withResolvers();
  loadConsent.mockReturnValueOnce(pending.promise);
  await act(async () => services.privacy.applyState({
    activeRevision: next, revisions: [next, policy], auditTrail: [], availableLanguages: [], guideFields: []
  }));
  expect(host.querySelector('.base-workspace')).toBeNull();
  expect(loadConsent).toHaveBeenLastCalledWith(user.id, next.id, next.version);
  await act(async () => pending.resolve(consent));
  expect(syncConsent).toHaveBeenCalledWith(user.id, services.privacy.activeRevision());
  expect(host.querySelector('.base-workspace')).toBeNull();
  expect(host.querySelector('.base-document')).toBeTruthy();
});

it('rejects an empty reactivation result and never restores an unsupported status', async () => {
  Object.assign(user, { profileStatus: 'deleted', previousProfileStatus: 'deleted', deletedAtIso: new Date().toISOString() });
  const save = vi.spyOn(services.users, 'saveUserProfile').mockResolvedValue(null);
  await visit();
  await click(confirmAction);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ profileStatus: 'public', deletedAtIso: null }));
  expect(host.querySelector('.dialog-error').textContent).toContain('account.reactivate.error');
  expect(loadConsent).not.toHaveBeenCalled();
  expect(host.querySelector('.base-workspace')).toBeNull();
});

it('replaces an unknown route with the public entry and permits direct public privacy navigation', async () => {
  vi.spyOn(services.help, 'preload').mockResolvedValue({ activeRevision: policy });
  const navigate = vi.spyOn(services.router, 'navigateByUrl');
  await visit('/unrecognized?view=week');
  expect(navigate).toHaveBeenLastCalledWith('/entry', { replaceUrl: true });
  expect(host.querySelector('.base-landing')).toBeTruthy();
  await act(async () => services.router.navigateByUrl('/privacy-policy'));
  expect(services.router.url).toBe('/privacy-policy');
  expect(host.querySelector('.base-public .base-document')).toBeTruthy();
  expect(hydrate).not.toHaveBeenCalled();
});

it.each([['member', '/home'], ['admin', '/admin']])(
  'returns to the %s workspace after closing a malformed OAuth request without authorizing it', async (role, path) => {
    user.admin = role === 'admin';
    const consent = vi.spyOn(services.integrations, 'mcpConsent');
    const navigate = vi.spyOn(services.router, 'navigateByUrl');
    await visit(oauth);
    expect(host.querySelector('[role=alert]').textContent).toBe('mcp.authorization.failed');
    expect(host.querySelector('.base-workspace')).toBeNull();
    await click('.ui-popup__close');
    expect(navigate).toHaveBeenLastCalledWith(path, { replaceUrl: true });
    expect(host.querySelector('.base-account')).toBeTruthy();
    expect(consent).not.toHaveBeenCalled();
  }
);

it('supports keyboard navigation, closes the drawer explicitly and opens the profile from its header', async () => {
  await visit();
  await click('.base-account');
  const menu = host.querySelector('.base-navigation');
  act(() => menu.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Tab' })));
  expect(menu.isConnected).toBe(true);
  await click('.base-navigation-header [data-guide-field="close"]');
  expect(menu.isConnected).toBe(false);
  await click('.base-account');
  await click('[data-guide-field="navigation-profile"]');
  expect(services.router.url).toBe('/home?page=profile');
  expect(host.querySelector('.base-navigation')).toBeNull();
  expect(host.querySelector('form[data-guide-surface="profile"]')).toBeTruthy();
  await click('.ui-popup__close');
  expect(services.router.url).toBe('/home');
});

it('exposes the role-specific integration panel on direct navigation and clears it on close', async () => {
  const load = vi.spyOn(services.integrations, 'loadSettings').mockRejectedValueOnce(new Error('offline'));
  await visit('/home?page=integrations');
  expect(load).toHaveBeenCalledExactlyOnceWith(false);
  expect(host.querySelector('[data-guide-field=integration-settings] [role=alert]').textContent).toBe('integration.load.failed');
  await click('.ui-popup__close');
  expect(services.router.url).toBe('/home');
  expect(services.integrationSettings.error()).toBe('');
});

it('opens terms from the member menu while the notification button is disabled for missing location', async () => {
  vi.spyOn(services.help, 'preload').mockResolvedValue({ activeRevision: policy });
  await visit('/home?page=notifications');
  expect(host.querySelector('.ui-popup__body')).toBeNull();
  await click('.base-account');
  const notifications = host.querySelector('[data-guide-item="notifications"]');
  expect(notifications.disabled).toBe(true);
  expect(notifications.textContent).toContain('notifications_off');
  await click('[data-guide-item="settings"]');
  expect(services.router.url).toBe('/home?page=notifications');
  expect(host.querySelector('.base-navigation')).toBeTruthy();
  const setup = document.querySelector('[data-guide-item="setup"]');
  expect(setup.classList).toContain('app-menu__item--surface-tinted');
  expect(setup.classList).toContain('app-menu__palette--violet');
  await act(async () => services.setup.locationPermission.set('denied'));
  expect(document.querySelector('[data-guide-item="setup"]').classList).toContain('app-menu__palette--orange');
  await click('[data-guide-item="terms"]');
  expect(services.router.url).toBe('/home?page=terms');
  expect(host.querySelector('.base-document')).toBeTruthy();
});

it('applies activity counters, device changes and notification revisions from the same real-time snapshot', async () => {
  const snapshot = Promise.withResolvers();
  services.users.realtimePollIntervalMs.mockReturnValue(60_000);
  const poll = vi.spyOn(services.users, 'pollUserRealtimeSnapshot').mockReturnValueOnce(snapshot.promise);
  const update = vi.spyOn(services.notificationCenter, 'applyRealtimeUnreadCount');
  await visit();
  await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
  expect(poll).toHaveBeenCalledWith(user.id, null, expect.any(AbortSignal));
  const notificationDevices = [{ id: 'browser', enabled: true }];
  await act(async () => snapshot.resolve({
    cursor: 'next', counters: { chats: 8, chat: 2, notifications: 4 }, notificationDevices
  }));
  expect(update).toHaveBeenCalledWith(expect.anything(), 4);
  expect(services.profiles.activeUserProfile()).toMatchObject({
    activities: { chats: 8, chat: 2 }, notificationDevices
  });
  expect(services.notificationCenter.unreadCount()).toBe(4);
  await click('.base-account');
  expect(host.querySelector('[data-guide-item="chat"]').textContent).toContain('8');
});

it.each(['partial', 'cancelled', 'empty'])('guards the previous unread count against a %s realtime response', async mode => {
  const snapshot = Promise.withResolvers();
  services.users.realtimePollIntervalMs.mockReturnValue(60_000);
  const poll = vi.spyOn(services.users, 'pollUserRealtimeSnapshot').mockReturnValueOnce(snapshot.promise);
  const update = vi.spyOn(services.notificationCenter, 'applyRealtimeUnreadCount');
  user.activities = { ...user.activities, contactRequestsPending: 3, blockedCount: 1 };
  const devices = vi.spyOn(services.profiles, 'applyUserRealtimeNotificationDevices');
  await visit();
  await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
  if (mode === 'cancelled') {
    await act(async () => root.render(null));
    expect(poll.mock.calls[0][2].aborted).toBe(true);
  }
  await act(async () => snapshot.resolve(mode === 'empty' ? null : {
    cursor: 'next', counters: { chat: 2, chats: 1 }, notificationDevices: []
  }));
  expect(devices).toHaveBeenCalledTimes(mode === 'partial' ? 1 : 0);
  expect(services.profiles.activeUserProfile().activities).toMatchObject({ contactRequestsPending: 3, blockedCount: 1 });
  expect(update).not.toHaveBeenCalled();
});

it('keeps unsaved profile changes while the nested integration panel is open and returns to the editor on close', async () => {
  vi.spyOn(services.integrations, 'loadSettings').mockRejectedValueOnce(new Error('offline'));
  await visit('/home?page=profile');
  const form = host.querySelector('form[data-guide-surface=profile]');
  await click('[data-guide-field="profile-api-integration"]');
  expect(form.hasAttribute('inert')).toBe(true);
  expect(host.querySelector('[data-guide-field="integration-settings"]')).toBeTruthy();
  await click('[data-guide-surface="profile.integrations"] .ui-popup__close');
  expect(form.hasAttribute('inert')).toBe(false);
  expect(host.querySelector('form[data-guide-surface=profile]')).toBe(form);
  expect(services.router.url).toBe('/home?page=profile');
});

it.each(['success', 'failure'])('ignores a late member module %s after the user switches to a public page', async outcome => {
  const pending = Promise.withResolvers();
  const component = vi.fn(() => <span>Private page</span>);
  vi.spyOn(services.help, 'preload').mockResolvedValue({ activeRevision: policy });
  await visit('/home?page=private', { ...options, loadMemberPages: () => pending.promise });
  await act(async () => services.router.navigateByUrl('/terms'));
  await act(async () => {
    if (outcome === 'success') pending.resolve([{ menu: { id: 'private' }, component }]);
    else pending.reject(new Error('not available'));
  });
  expect(component).not.toHaveBeenCalled();
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.querySelector('.base-public')).toBeTruthy();
});

it('uses the localized fallback for an activation failure with no server message', async () => {
  hydrate.mockRejectedValueOnce(new Error());
  await visit('/home?filter=unread');
  expect(host.querySelector('[role=alert]').textContent).toBe('entry.user.open.error');
  expect(services.router.url).toBe('/entry?redirect=%2Fhome%3Ffilter%3Dunread');
  expect(loadConsent).not.toHaveBeenCalled();
});

it('ignores a failed activation after the visitor leaves the workspace', async () => {
  const request = Promise.withResolvers();
  hydrate.mockReturnValueOnce(request.promise);
  vi.spyOn(services.help, 'preload').mockResolvedValue({ activeRevision: policy });
  await visit();
  await act(async () => services.router.navigateByUrl('/terms'));
  await act(async () => request.reject(new Error('late error')));
  expect(host.querySelector('.base-public .base-document')).toBeTruthy();
  expect(host.textContent).not.toContain('late error');
  expect(logout).not.toHaveBeenCalled();
});

it('uses a fallback notice when logout is rejected without a message and retains the current profile', async () => {
  vi.spyOn(services.users, 'logoutUser').mockResolvedValueOnce({ submitted: false });
  await visit();
  await openAccountAction('logout');
  await click(confirmAction);
  expect(host.textContent).toContain('account.logout.error');
  expect(logout).not.toHaveBeenCalled();
  expect(services.profiles.activeUserId()).toBe(user.id);
});

it('never signs out a replacement account after an earlier account deletion finishes', async () => {
  const pending = Promise.withResolvers();
  const remove = vi.spyOn(services.users, 'deleteUser').mockReturnValueOnce(pending.promise);
  vi.spyOn(services.help, 'preload').mockResolvedValue({ activeRevision: policy });
  await visit();
  await openAccountAction('delete');
  await click(confirmAction);
  expect(remove).toHaveBeenCalledWith(user.id);
  await act(async () => services.router.navigateByUrl('/terms'));
  await act(async () => services.session.startDemoSession('next-member'));
  await act(async () => pending.resolve());
  expect(services.session.currentSession().userId).toBe('next-member');
  expect(services.router.url).toBe('/terms');
  expect(logout).not.toHaveBeenCalled();
});

function withNotifications(items = []) {
  user.locationCoordinates = { latitude: 47, longitude: 18 };
  user.activities = { ...user.activities, notifications: 1 };
  vi.spyOn(services.users, 'checkLocationEligibility').mockResolvedValue({ eligible: true });
  vi.spyOn(services.notifications, 'queryPage').mockResolvedValue({
    items, total: items.length, context: { unreadCount: items.length, muted: false }
  });
  vi.spyOn(services.notifications, 'pollIntervalMs').mockReturnValue(0);
}

it.each(['close', 'back'])('preserves the live room and unsent chat draft on notification %s', async mode => {
  withNotifications();
  const route = '/home?page=chat&chatId=room&view=week';
  const chat = { id: 'room', title: 'Team', dateIso: '2026-10-11T10:00:00Z' };
  const disconnect = vi.fn();
  const watch = vi.spyOn(services.chats, 'watchChatEvents').mockResolvedValue(disconnect);
  vi.spyOn(services.chats, 'queryChatById').mockResolvedValue(chat);
  vi.spyOn(services.chats, 'queryActivitiesChatPage').mockResolvedValue({ items: [chat], total: 1 });
  vi.spyOn(services.chats, 'queryChatMessagesPage').mockResolvedValue({ items: [], total: 0 });
  vi.spyOn(services.chats, 'sendChatTyping').mockResolvedValue();
  vi.spyOn(services.calls, 'bindChat').mockResolvedValue();
  await visit(route);
  const draft = host.querySelector('.chat-composer textarea');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(draft, 'Working draft');
    draft.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await vi.waitFor(() => expect(isOverlayHistoryEntry()).toBe(true));
  const chatState = history.state;
  await click('.base-attention button');
  const notice = host.querySelector('[data-guide-surface="notifications"]');
  expect(notice).toBeTruthy();
  await vi.waitFor(() => expect(history.state).not.toEqual(chatState));
  expect(disconnect).not.toHaveBeenCalled();
  expect(host.querySelector('.chat-composer textarea')?.value).toBe('Working draft');
  if (mode === 'back') {
    await act(async () => {
      history.back();
      await vi.waitFor(() => expect(notice.isConnected).toBe(false));
    });
  } else {
    await act(async () => notice.closest('.ui-popup').querySelector('.ui-popup__close').click());
  }
  // Button dismissal also goes back asynchronously, leaving the room open.
  await vi.waitFor(() => expect(history.state).toEqual(chatState));
  expect(notice.isConnected).toBe(false);
  expect(services.notificationCenter.isOpen()).toBe(false);
  expect(host.querySelector('.chat-composer textarea')).toBe(draft);
  expect(draft.value).toBe('Working draft');
  expect(watch).toHaveBeenCalledOnce();
  expect(disconnect).not.toHaveBeenCalled();
  expect(services.router.url).toBe(route);
  await act(async () => {
    history.back();
    await vi.waitFor(() => expect(draft.isConnected).toBe(false));
  });
  expect(isOverlayHistoryEntry()).toBe(false);
  expect(disconnect).toHaveBeenCalledOnce();
});

it('opens a request from the notification overlay and clears its unread count while the room list stays mounted', async () => {
  const notice = {
    id: 'notice', recipientUserId: user.id, kind: 'contact-chat-requested', category: 'chat',
    title: 'Request', message: 'Hello', createdAtIso: request.requestedAtIso, sourceType: 'chat',
    sourceId: request.id, payload: {}, revision: 1
  };
  withNotifications([notice]);
  const mark = vi.spyOn(services.notifications, 'markRead').mockResolvedValue({
    notification: { ...notice, readAtIso: request.requestedAtIso }, unreadCount: 0
  });
  const load = vi.spyOn(services.chats, 'queryActivitiesChatPage').mockResolvedValue({ items: [], total: 0 });
  vi.spyOn(services.chatAccess.service, 'loadChatAccess').mockResolvedValue({
    ...emptyAccess, records: [request], pendingCount: 1
  });
  await visit('/home?page=chat');
  await click('.base-attention button');
  await click('[data-guide-surface="notifications"] [data-guide-field="card-actions"]');
  await click('[data-guide-item="openNotificationChatRequests"]');
  expect(services.notificationCenter.isOpen()).toBe(false);
  expect(services.notificationCenter.unreadCount()).toBe(0);
  expect(mark).toHaveBeenCalledOnce();
  expect(load).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-single-row-id="invite"]').textContent).toContain('Bob');
});

it.each(['direct link', 'floating launcher'])('navigates to a selected chat from a notification opened via %s', async mode => {
  withNotifications([{
    id: 'notice', recipientUserId: user.id, kind: 'chat-message', category: 'chat', title: 'Message',
    message: 'Hello', createdAtIso: '2026-10-11T10:00:00Z', sourceType: 'chat', sourceId: 'target',
    payload: { messageId: 'latest', chatId: 'target' }, revision: 1
  }]);
  const load = vi.spyOn(services.chats, 'queryChatById').mockResolvedValue(null);
  vi.spyOn(services.chats, 'queryActivitiesChatPage').mockResolvedValue({ items: [], total: 0 });
  if (mode === 'direct link') {
    await visit('/home?page=notifications');
  } else {
    await visit('/home?page=chat');
    await click('.base-attention button');
  }
  await click('[data-guide-surface="notifications"] [data-guide-field="card-actions"]');
  await click('[data-guide-item="openNotificationChat"]');
  expect(load).toHaveBeenCalledExactlyOnceWith('target');
  expect(new URLSearchParams(location.search).get('page')).toBe('chat');
  expect(host.querySelector('[data-guide-surface="notifications"]')).toBeNull();
  expect(services.notificationCenter.isOpen()).toBe(false);
});

it('keeps offline notifications disabled and opens the live list after connectivity is restored', async () => {
  user.locationCoordinates = { latitude: 47, longitude: 18 };
  vi.spyOn(services.users, 'checkLocationEligibility').mockResolvedValue({ eligible: true });
  const page = vi.spyOn(services.notifications, 'queryPage').mockResolvedValue({
    items: [], total: 0, context: { unreadCount: 0, muted: false }
  });
  vi.spyOn(services.notifications, 'pollIntervalMs').mockReturnValue(0);
  await visit();
  await act(async () => services.runtime.setOnlineState(false));
  await click('.base-account');
  const action = '[data-guide-item="notifications"]';
  expect(host.querySelector(action).textContent).toContain('cloud_off');
  expect(host.querySelector(action).disabled).toBe(true);
  await click(action);
  expect(page).not.toHaveBeenCalled();
  await act(async () => services.runtime.setOnlineState(true));
  await click(action);
  expect(services.router.url).toBe('/home?page=notifications');
  expect(host.querySelector('[data-guide-surface="notifications"]')).toBeTruthy();
  expect(page).toHaveBeenCalledOnce();
  await click('.ui-popup__close');
  expect(services.notificationCenter.isOpen()).toBe(false);
});

it('retains the available-update badge while leaving a notification and does not reopen it when revisiting its clean URL', async () => {
  const { OperatorUpdateService } = await import('@shared/core/base/services/operator/operator-update.service');
  const load = vi.spyOn(OperatorUpdateService.prototype, 'loadDeploymentUpdate').mockResolvedValue({
    currentVersion: '1.0', availableVersion: '2.0', updateAvailable: true, progress: { phase: 'IDLE' }
  });
  user.operator = true;
  await visit('/operator?notificationTarget=updates&from=email');
  expect(load).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-guide-surface="operator.updates"]')).toBeTruthy();
  const badge = () => host.querySelector('[data-guide-item="updates"]');
  expect(badge().textContent).toContain('operator.action.updates.available');
  await act(async () => services.router.navigateByUrl('/operator'));
  expect(host.querySelector('[data-guide-surface="operator.updates"]')).toBeNull();
  expect(badge().textContent).toContain('operator.action.updates.available');
  await act(async () => services.router.navigateByUrl('/operator?from=email'));
  expect(host.querySelector('[data-guide-surface="operator.updates"]')).toBeNull();
  expect(load).toHaveBeenCalledOnce();
});
