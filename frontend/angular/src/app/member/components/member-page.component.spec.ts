import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, EMPTY } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogStore, PopupPresenceStore, UI_BRANDING, UiPollCoordinator, provideUiTranslations } from '@fssrepository/myscoutee-components';
import { ACTIVE_PROFILE } from '@common/app/shared/core/base/application-services';
import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { UsersService } from '@common/app/shared/core/base/services/accounts/users.service';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { HelpCenterService } from '@common/app/shared/core/base/services/help/help-center.service';
import { PrivacyPolicyService } from '@common/app/shared/core/base/services/help/privacy-policy.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { NotificationsService } from '@common/app/shared/core/base/services/notifications/notifications.service';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import { AppSetupStore } from '@common/app/shared/ui/context/stores/app/app-setup.store';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { ProfileEditorStore } from '../../shared/ui/context/stores/profile/profile-editor.store';
import { MemberPageComponent } from './member-page.component';

const member = {
  id: 'alice', name: 'Alice', gender: 'woman', initials: 'AC', images: ['alice.jpg'], city: 'Budapest',
  activities: { notifications: 2, chats: 3 }, notificationPreferences: { muted: false }, headline: ''
};
const auth = { kind: 'authenticated', profile: { id: 'firebase-uid', email: 'alice@example.test' } };
type Session = typeof auth | { kind: string; userId: string };

async function workspace(role = 'member', withExtension = true, template: 'isolated' | 'signed-in' | 'empty' = 'isolated') {
  const params = new BehaviorSubject(convertToParamMap({}));
  const popup = vi.fn(() => ({ title: 'Calendar', height: 'full' }));
  const extension = { menu: { id: 'calendar', label: 'Calendar' }, popup };
  const route = { queryParamMap: params, snapshot: { queryParamMap: params.value, data: { role, memberPages: withExtension ? [extension] : undefined } } };
  const router = { events: EMPTY, navigate: vi.fn(), navigateByUrl: vi.fn() };
  const session = signal<Session | null>(template === 'signed-in' ? { kind: 'demo', userId: member.id } : null);
  const logout = vi.fn();
  const status = signal({ status: 'success' });
  const isOnline = signal(true);
  const id = signal(template === 'empty' ? '' : member.id);
  const user = signal<typeof member | null>(template === 'empty' ? null : member);
  const missingLocation = signal(false);
  const profiles = {
    activeUserId: id, activeUserProfile: user, activeUserLocationMissing: missingLocation,
    setActiveUserProfile: vi.fn(user.set), setActiveUserId: vi.fn(id.set),
    patchUserActivityCounters: vi.fn(), patchUserNotificationPreferences: vi.fn(),
    applyUserRealtimeNotificationDevices: vi.fn()
  };
  const users = {
    loadUserById: vi.fn().mockResolvedValue(null), peekCurrentUser: vi.fn(() => user()),
    realtimePollIntervalMs: vi.fn(() => 0), pollUserRealtimeSnapshot: vi.fn(),
    deleteUser: vi.fn(), logoutUser: vi.fn()
  };
  const setup = { launcherPalette: () => 'violet', isOpen: signal(false), privacyRequested: signal(false), privacyMissing: signal<boolean | null>(null), open: vi.fn(), close: vi.fn() };
  const editor = { begin: vi.fn(), open: signal(false), saving: signal(false), error: signal(false) };
  const dialogs = { open: vi.fn(), openInfo: vi.fn() };
  const contexts = new Set<string>();
  const guide = {
    enabled: signal(false), launcherVisible: signal(false), toggleEnabled: vi.fn(), closePopup: vi.fn(),
    registerContext: (name: string) => { contexts.add(name); return () => contexts.delete(name); }
  };
  const topLayer = signal(0);
  const preload = vi.fn().mockResolvedValue(undefined);
  const revision = signal<{ id: string; version: number } | null>(null);
  const privacy = { activeRevision: revision, prepareOpen: vi.fn(), loadConsent: vi.fn(), syncAnonymousEntryConsent: vi.fn() };
  TestBed.configureTestingModule({ providers: [
    { provide: ActivatedRoute, useValue: route }, { provide: Router, useValue: router },
    { provide: SessionService, useValue: { session, currentSession: session, logout } },
    { provide: UserProfileStore, useValue: profiles }, { provide: ACTIVE_PROFILE, useValue: profiles },
    { provide: UsersService, useValue: users }, { provide: NotificationsService, useValue: {} },
    { provide: AppRuntimeStore, useValue: { selectLoadingState: () => status, isOnline, setOnlineState: isOnline.set } },
    { provide: HelpCenterService, useValue: { preload } }, { provide: PrivacyPolicyService, useValue: privacy },
    { provide: PopupPresenceStore, useValue: { topLayer, visible: signal(false) } },
    { provide: DialogStore, useValue: dialogs }, { provide: ExplanationGuideService, useValue: guide },
    { provide: AppSetupStore, useValue: setup }, { provide: ProfileEditorStore, useValue: editor },
    { provide: UI_BRANDING, useValue: signal({ productName: 'Vienna', logoUrl: '' }) },
    provideUiTranslations(I18nService),
    { provide: I18nService, useValue: {
      revision: signal(0), currentLanguage: () => 'en',
      translate: (key: string) => key, translateParams: (key: string, value: { count: number }) => key + ':' + value.count
    } },
    { provide: UiPollCoordinator, useValue: {
      run: (_priority: string, task: (context: { signal: AbortSignal }) => Promise<void>, signal: AbortSignal) => task({ signal })
    } }
  ] });
  if (template === 'isolated') {
    // Exercise route changes and effects without mounting each destination.
    TestBed.overrideComponent(MemberPageComponent, { set: { template: '', imports: [] } });
  }
  await TestBed.compileComponents();
  const fixture = TestBed.createComponent(MemberPageComponent);
  const page = fixture.componentInstance;
  const tick = () => fixture.detectChanges();
  const query = (values: Record<string, string>) => { params.next(convertToParamMap(values)); tick(); };
  tick();
  return { fixture, page, tick, route, popup, query, router, params, session, logout, id, user, profiles, users,
    contexts, guide, missingLocation, status, topLayer, setup, dialogs, editor, preload, revision, privacy,
    center: page['notifications'], profile: page['profile'], menu: page['menuOpen'] };
}

describe('Member page workspace', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  it('keeps navigation inert and a chat deep link unmounted until a profile is available', async () => {
    const { fixture, query, router, tick } = await workspace('member', false, 'empty');
    const host: HTMLElement = fixture.nativeElement;
    query({ page: 'chat', chatId: 'private' });
    expect(host.querySelector('.game-brand')?.getAttribute('aria-label')).toBe('Vienna home');
    const avatar = host.querySelector<HTMLButtonElement>('[data-guide-item="navigator-avatar"]')!;
    expect(avatar.disabled).toBe(true);
    avatar.click();
    tick();
    expect(host.querySelector('aside')?.hasAttribute('inert')).toBe(true);
    expect(host.querySelector('app-template-chat')).toBeNull();
    expect(host.querySelector('.floating-launcher-rail')).toBeNull();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it.each(['calendar', 'chat'])('navigates through the rendered %s tile and closes the member menu', async destination => {
    const { fixture, router, route, tick } = await workspace('member', true, 'signed-in');
    const host: HTMLElement = fixture.nativeElement;
    const panel = host.querySelector('aside')!;
    host.querySelector<HTMLButtonElement>('[data-guide-item="navigator-avatar"]')!.click();
    tick();
    expect(panel.hasAttribute('inert')).toBe(false);
    expect(panel.getAttribute('data-guide-surface')).toBe('navigation');
    expect(panel.querySelector('h3')?.textContent).toContain('Alice');
    panel.querySelector<HTMLButtonElement>(`[data-guide-item="${destination}"]`)!.click();
    tick();
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith([], {
      relativeTo: route, queryParamsHandling: 'merge', queryParams: { page: destination, chatId: null, chatRequests: null }
    });
    expect(panel.hasAttribute('inert')).toBe(true);
    expect(host.querySelector('.user-menu-backdrop')).toBeNull();
  });

  it('updates the rendered notification action on network changes without exposing member pages to an admin', async () => {
    const { fixture, query, tick } = await workspace('admin', true, 'signed-in');
    const host: HTMLElement = fixture.nativeElement;
    query({ page: 'chat' });
    expect(host.getAttribute('data-guide-surface')).toBe('home');
    host.querySelector<HTMLButtonElement>('[data-guide-item="navigator-avatar"]')!.click();
    tick();
    expect(host.querySelector('[data-guide-item="chat"]')).toBeNull();
    expect(host.querySelector('[data-guide-item="calendar"]')).toBeNull();
    const notificationLabel = () => host.querySelector('[data-guide-item="notifications"]')?.getAttribute('aria-label');
    const online = notificationLabel();
    expect(online).toContain('notifications.open.count.aria');
    window.dispatchEvent(new Event('offline'));
    tick();
    expect(notificationLabel()).toContain('Offline');
    window.dispatchEvent(new Event('online'));
    tick();
    expect(notificationLabel()).toBe(online);
  });

  it('requires a loaded profile matching the current user before looking up consent', async () => {
    const { page, user, users } = await workspace();
    const account = user()!;
    expect(page['privacyConsentAccountId']()).toBe(account.id);
    users.peekCurrentUser.mockReturnValueOnce({ ...account, id: 'previous' });
    expect(page['privacyConsentAccountId']()).toBe('');
    user.set(null);
    expect(page['privacyConsentAccountId']()).toBe('');
  });

  it('resolves registered pages, forwards route parameters, and clears stale chat IDs when switching pages', async () => {
    const { page, popup, router, route, menu, query, params, user } = await workspace();
    expect(page['pages']().groups?.[0].items).toMatchObject([
      { id: 'calendar' }, { id: 'chat', counter: { value: 3, max: 99 } }
    ]);
    query({ page: 'unknown' });
    expect(page['page']()).toBeNull();
    menu.set(true);
    page['changePage']('calendar');
    expect(menu()).toBe(false);
    expect(router.navigate).toHaveBeenCalledWith([], {
      relativeTo: route, queryParamsHandling: 'merge', queryParams: { page: 'calendar', chatId: null, chatRequests: null }
    });
    query({ page: 'calendar', view: 'month' });
    expect(page['pagePopup']().title).toBe('Calendar');
    expect(popup).toHaveBeenCalledWith(params.value, router, route);
    page['pagePopup']().onClose!(new Event('close'));
    expect(router.navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { page: null, chatId: null, chatRequests: null } }));
    user.set(null);
    expect(page['pages']().groups?.[0].items?.[1].counter).toBeNull();
  });

  it('releases navigation and chat guides on close and clears account state on destroy', async () => {
    const { query, contexts, menu, tick, fixture, setup, guide, center } = await workspace();
    expect([...contexts]).toEqual(['home']);
    query({ page: 'chat' });
    menu.set(true);
    tick();
    expect([...contexts]).toEqual(['home', 'chat', 'navigation']);
    menu.set(false);
    query({});
    expect([...contexts]).toEqual(['home']);
    fixture.destroy();
    expect(contexts.size).toBe(0);
    expect(guide.closePopup).toHaveBeenCalledOnce();
    expect(setup.close).toHaveBeenCalledOnce();
    expect(setup.privacyMissing()).toBeNull();
    expect(center.activeUserId()).toBe('');
  });

  it.each(['operator', 'admin', 'member'])('uses the %s profile, settings and deployment link permissions', async role => {
    const { query, router, page, route, menu, editor, user } = await workspace(role);
    const operator = role === 'operator';
    const settings = page['settings']().map(item => item.id);
    expect(page['settings']().filter(item => item.surface === 'tinted').map(item => item.id))
      .toEqual(role === 'member' ? ['app-setup'] : []);
    expect(settings).toEqual(role === 'member' ? ['app-setup', 'help', 'privacy', 'terms', 'delete-account', 'logout']
      : ['help', 'privacy', 'terms', 'logout']);
    expect(page['header']()).toMatchObject({ title: 'Alice', admin: role !== 'member', showEdit: true,
      meta: operator ? 'operator.workspace.title' : role === 'admin' ? 'Admin workspace' : 'Budapest',
      badgeLabel: operator ? 'OPERATOR' : role === 'admin' ? 'ADMIN' : null });
    user.set({ ...member, headline: '  Operations  ' });
    if (operator) expect(page['header']().meta).toBe('Operations');
    menu.set(true);
    query({ notificationTarget: 'updates' });
    expect(page['updateOpen']()).toBe(operator);
    expect(menu()).toBe(!operator);
    if (operator) expect(router.navigate).toHaveBeenCalledExactlyOnceWith([], {
      relativeTo: route, queryParams: { notificationTarget: null }, queryParamsHandling: 'merge', replaceUrl: true
    });
    else expect(router.navigate).not.toHaveBeenCalled();
    page['editProfile']();
    expect(editor.begin).toHaveBeenCalledOnce();
    expect(menu()).toBe(false);
    editor.saving.set(true);
    editor.error.set(true);
    expect(page['header']()).toMatchObject({ showRing: true, ringState: 'error' });
  });

  it('keeps the avatar disabled until the current profile loads and changes its accessible action with the menu', async () => {
    const { user, session, page, menu, status } = await workspace();
    const avatar = () => page['avatar']()[0];
    user.set(null);
    expect(page['header']()).toMatchObject({ title: '', showEdit: false });
    session.set(auth);
    expect(page['header']().title).toBe(auth.profile.email);
    expect(avatar().disabled).toBe(true);
    user.set(member);
    for (const state of ['idle', 'loading', 'timeout', 'error']) {
      status.set({ status: state });
      const failed = state === 'timeout' || state === 'error';
      expect(avatar()).toMatchObject({ disabled: true, progress: { state: failed ? 'error' : 'loading' },
        ariaLabel: failed ? 'game.profile.load.failed.title' : 'loading.profile' });
    }
    status.set({ status: 'success' });
    expect(avatar()).toMatchObject({ disabled: false, imageUrl: 'alice.jpg', imageFallback: 'AC', palette: 'pink',
      ariaLabel: 'menu.user.open.aria', progress: null });
    user.set({ ...member, images: [], gender: 'man' });
    menu.set(true);
    expect(avatar()).toMatchObject({ ariaLabel: 'menu.user.close.aria', palette: 'blue' });
  });

  it('guards offline and location-restricted notification launchers, restoring attention after reconnecting', async () => {
    const { page, menu, center, topLayer, missingLocation, tick } = await workspace();
    const launcher = page['notificationAttentionTrigger'];
    const visible = page['notificationAttentionVisible'];
    const action = () => page['headerActions']()[0];
    expect(visible()).toBe(true);
    expect(launcher()).toMatchObject({ icon: 'notifications_active', palette: 'violet',
      ariaLabel: 'notifications.open.count.aria:2', counter: { value: 2, max: 99 } });
    expect(action()).toMatchObject({ palette: 'violet', counter: { value: 2, max: 99 } });
    expect(page['floatingLauncherZIndex']()).toBe(24060);
    topLayer.set(30000);
    expect(page['floatingLauncherZIndex']()).toBe(30002);
    menu.set(true);
    missingLocation.set(true);
    expect(visible()).toBe(false);
    expect(action()).toMatchObject({ disabled: true, icon: 'notifications_off' });
    page['headerAction']('notifications');
    expect(center.isOpen()).toBe(false);
    missingLocation.set(false);
    center.syncUnreadCount(0);
    expect(action()).toMatchObject({ counter: null, palette: 'neutral' });
    window.dispatchEvent(new Event('offline'));
    tick();
    expect(launcher()).toMatchObject({ icon: 'cloud_off', ariaLabel: 'notifications.open.aria — Offline' });
    expect(action().palette).toBe('offline');
    expect(visible()).toBe(true);
    const event = new Event('click', { cancelable: true });
    page['openNotifications'](event);
    expect(event.defaultPrevented).toBe(true);
    expect(center.isOpen()).toBe(false);
    expect(menu()).toBe(true);
    page['dismissNotificationLauncher']();
    expect(visible()).toBe(false);
    window.dispatchEvent(new Event('online'));
    tick();
    window.dispatchEvent(new Event('offline'));
    expect(visible()).toBe(true);
    window.dispatchEvent(new Event('online'));
    page['headerAction']('notifications');
    expect(center.isOpen()).toBe(true);
    expect(menu()).toBe(false);
  });

  it('shows muted and pending states, and shares the explanation setting with the guide', async () => {
    const { page, guide, center } = await workspace();
    const actions = page['headerActions'];
    center.initialize(member.id, 4, true);
    expect(page['notificationAttentionVisible']()).toBe(false);
    expect(actions()[0]).toMatchObject({ icon: 'notifications_off', palette: 'slate', ariaLabel: 'notifications.open.muted.count.aria:4' });
    center.syncUnreadCount(0);
    center.permissionBusy.set(true);
    expect(actions()[0]).toMatchObject({ disabled: true, ariaLabel: 'notifications.open.muted.aria', progress: { state: 'loading' } });
    expect(actions()[1]).toMatchObject({ checked: false, ariaLabel: 'turn.explanations.on' });
    page['headerAction']('explanations');
    expect(guide.toggleEnabled).toHaveBeenCalledOnce();
    guide.enabled.set(true);
    expect(actions()[1]).toMatchObject({ checked: true, ariaLabel: 'turn.explanations.off' });
  });

  it('routes setup requests and makes an unsatisfied consent visible without automatically opening the policy', async () => {
    const { menu, tick, setup, profile, page } = await workspace();
    menu.set(true);
    page['headerAction']('app-setup');
    expect(setup.open).toHaveBeenCalledOnce();
    expect(menu()).toBe(false);
    profile.requirePrivacyConsent('policy:v2');
    tick();
    expect(setup.privacyMissing()).toBe(true);
    expect(profile.settingsPopup()).toBeNull();
    setup.privacyRequested.set(true);
    tick();
    expect(setup.privacyRequested()).toBe(false);
    expect(profile.settingsPopup()).toBe('privacy');
    await page['selectSetting']('configuration');
    expect(page['configurationOpen']()).toBe(true);
    await page['selectSetting']('updates');
    expect(page['updateOpen']()).toBe(true);
  });

  it('loads the selected settings document and reports unavailable content', async () => {
    const { menu, profile, page, preload, dialogs } = await workspace();
    page['headerAction']('settings');
    expect(preload).not.toHaveBeenCalled();
    for (const document of ['help', 'privacy', 'terms'] as const) {
      menu.set(true);
      await page['selectSetting'](document);
      expect(menu()).toBe(false);
      expect(profile.settingsPopup()).toBe(document);
      expect(preload).toHaveBeenLastCalledWith(document);
    }
    preload.mockRejectedValueOnce(new Error('offline'));
    await page['selectSetting']('help');
    expect(dialogs.openInfo).toHaveBeenCalledWith('document.load.failed', { title: 'content.load.error.title' });
  });

  it.each([true, false])('confirms account deletion first and only clears the session on success (%s)', async accepted => {
    const { page, dialogs, users, id, router, logout } = await workspace();
    if (!accepted) users.deleteUser.mockRejectedValueOnce(new Error('rejected'));
    await page['selectSetting']('delete-account');
    expect(users.deleteUser).not.toHaveBeenCalled();
    const confirmation = dialogs.open.mock.calls[0][0];
    expect(confirmation).toMatchObject({ message: 'Alice', warningMessage: 'account.deletion.retention.warning', confirmTone: 'danger' });
    await confirmation.onConfirm();
    expect(users.deleteUser).toHaveBeenCalledWith(member.id);
    if (accepted) {
      expect(logout).toHaveBeenCalledWith({ sessionAlreadyRevoked: false });
      expect(id()).toBe('');
      expect(router.navigateByUrl).toHaveBeenCalledWith('/entry');
    } else {
      expect(dialogs.openInfo).toHaveBeenCalledWith('account.delete.error', expect.objectContaining({ confirmTone: 'danger' }));
      expect(logout).not.toHaveBeenCalled();
      expect(id()).toBe(member.id);
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    }
  });

  it('ignores a stale demo response and checks consent once per hydrated account revision after login', async () => {
    const { tick, user, users, session, profiles, revision, privacy, profile } = await workspace();
    user.set(null);
    let resolve!: (value: typeof member) => void;
    users.loadUserById.mockReturnValueOnce(new Promise(done => { resolve = done; })).mockResolvedValueOnce(member);
    session.set({ kind: 'demo', userId: 'old' });
    tick();
    expect(users.loadUserById).toHaveBeenCalledWith('old');
    session.set(auth);
    tick();
    expect(users.loadUserById).toHaveBeenLastCalledWith(undefined);
    await Promise.resolve();
    tick();
    expect(privacy.prepareOpen).toHaveBeenCalled();
    resolve({ ...member, id: 'old' });
    await Promise.resolve();
    expect(profiles.setActiveUserProfile).toHaveBeenCalledExactlyOnceWith(member);
    revision.set({ id: 'policy', version: 3 });
    tick();
    user.set({ ...member });
    tick();
    expect(privacy.loadConsent).toHaveBeenCalledExactlyOnceWith('alice', 'policy', 3);
    await vi.waitFor(() => expect(profile.privacyConsentRequiredKey()).toBe('alice::policy:v3'));
    session.set(null);
    tick();
    expect(profile.privacyConsentRequired()).toBe(false);
  });

  it('uses the realtime cursor for the same account and ignores an in-flight snapshot after switching users', async () => {
    const { tick, session, profiles, users, center, id } = await workspace();
    vi.useFakeTimers();
    users.realtimePollIntervalMs.mockReturnValue(1000);
    const snapshot = { cursor: 'next', counters: { notifications: 5, chats: 7, contactRequestsPending: 0, blockedCount: 0, chat: { unread: 2 } }, notificationDevices: [] };
    users.pollUserRealtimeSnapshot.mockResolvedValueOnce(snapshot).mockResolvedValue(null);
    session.set(auth);
    tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(users.pollUserRealtimeSnapshot).toHaveBeenCalledWith('firebase-uid', null, expect.any(AbortSignal));
    expect(profiles.patchUserActivityCounters).toHaveBeenCalledWith('firebase-uid', { chats: 7, contactRequestsPending: 0, blockedCount: 0, chat: { unread: 2 } });
    expect(profiles.applyUserRealtimeNotificationDevices).toHaveBeenCalledWith('firebase-uid', []);
    expect(center.unreadCount()).toBe(5);
    let finish!: (value: typeof snapshot) => void;
    users.pollUserRealtimeSnapshot.mockReturnValueOnce(new Promise(done => { finish = done; }));
    await vi.advanceTimersByTimeAsync(1000);
    const [, cursor, signal] = users.pollUserRealtimeSnapshot.mock.calls[1];
    expect(cursor).toBe('next');
    id.set('other');
    tick();
    expect(signal.aborted).toBe(true);
    finish({ ...snapshot, counters: { ...snapshot.counters, notifications: 20 } });
    await Promise.resolve();
    expect(center.unreadCount()).toBe(5);
    expect(profiles.applyUserRealtimeNotificationDevices).toHaveBeenCalledOnce();
  });

  it('keeps chat available without host extensions and ignores unregistered settings', async () => {
    const { page, query, router, preload, dialogs, menu } = await workspace('member', false);
    expect(page['pages']().groups?.[0].items).toMatchObject([{ id: 'chat' }]);
    query({ page: 'calendar' });
    expect(page['page']()).toBeNull();
    menu.set(true);
    page['headerAction']('unregistered');
    expect(menu()).toBe(true);
    expect(preload).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
    expect(dialogs.open).not.toHaveBeenCalled();
  });

  it('finishes local logout when the active profile has already gone away', async () => {
    const { page, dialogs, users, id, user, logout, router, tick } = await workspace();
    user.set(null);
    id.set('');
    tick();
    await page['selectSetting']('logout');
    const confirmation = dialogs.open.mock.calls[0][0];
    expect(confirmation.message).toBe('');
    await confirmation.onConfirm();
    expect(users.logoutUser).not.toHaveBeenCalled();
    expect(logout).toHaveBeenCalledExactlyOnceWith({ sessionAlreadyRevoked: false });
    expect(router.navigateByUrl).toHaveBeenCalledWith('/entry');
  });

  it('keeps the active account and reports the default error if revocation is refused without details', async () => {
    const { page, dialogs, users, id, router, logout } = await workspace();
    users.logoutUser.mockResolvedValueOnce({ submitted: false });
    await page['selectSetting']('logout');
    await dialogs.open.mock.calls[0][0].onConfirm();
    expect(dialogs.openInfo).toHaveBeenCalledWith('account.logout.error', expect.objectContaining({ title: 'logout' }));
    expect(id()).toBe(member.id);
    expect(logout).not.toHaveBeenCalled();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it.each(['settles', 'rejects'])('ignores a stale anonymous consent sync that %s after the user logs out', async outcome => {
    const { session, tick, privacy, revision, profile, users } = await workspace();
    let finish!: () => void;
    privacy.loadConsent.mockResolvedValue(null);
    privacy.syncAnonymousEntryConsent.mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = () => outcome === 'settles' ? resolve(false) : reject(new Error('offline'));
    }));
    revision.set({ id: 'policy', version: 5 });
    session.set(auth);
    tick();
    await Promise.resolve();
    expect(privacy.syncAnonymousEntryConsent).toHaveBeenCalledOnce();
    session.set({ ...auth });
    tick();
    expect(users.loadUserById).toHaveBeenCalledOnce();
    session.set(null);
    tick();
    finish();
    await Promise.resolve();
    expect(profile.privacyConsentRequired()).toBe(false);
  });

  it('preserves the unread counter on a chat-only realtime update', async () => {
    const { tick, session, users, profiles, center } = await workspace();
    vi.useFakeTimers();
    users.realtimePollIntervalMs.mockReturnValue(1000);
    users.pollUserRealtimeSnapshot.mockResolvedValueOnce({
      cursor: 'next', counters: { chats: 4, chat: { unread: 2 } }, notificationDevices: []
    });
    session.set(auth);
    tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(profiles.patchUserActivityCounters).toHaveBeenCalledWith('firebase-uid', { chats: 4, chat: { unread: 2 } });
    expect(center.unreadCount()).toBe(2);
  });

  it('defers account consent checks until the current local profile agrees with the visible profile', async () => {
    const { users, privacy, revision, tick, session, user } = await workspace();
    users.peekCurrentUser.mockReturnValueOnce({ ...member, id: 'old-account' });
    revision.set({ id: 'policy', version: 3 });
    session.set(auth);
    tick();
    expect(privacy.loadConsent).not.toHaveBeenCalled();
    user.set({ ...member });
    tick();
    expect(privacy.loadConsent).toHaveBeenCalledExactlyOnceWith(member.id, 'policy', 3);
  });
});
