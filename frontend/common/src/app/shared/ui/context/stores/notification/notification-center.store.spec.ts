import { TestBed } from '@platform/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationsService } from '../../../../core/base/services/notifications/notifications.service';
import { NotificationCenterStore } from './notification-center.store';
import { ACTIVE_PROFILE } from '../../../../core/base/application-services';

describe('NotificationCenterStore realtime unread synchronization', () => {
  const patchUserActivityCounters = vi.fn();
  const patchUserNotificationPreferences = vi.fn();

  beforeEach(() => {
    patchUserActivityCounters.mockReset();
    patchUserNotificationPreferences.mockReset();

    TestBed.configureTestingModule({
      providers: [
        NotificationCenterStore,
        {
          provide: NotificationsService,
          useValue: {
            pollIntervalMs: vi.fn().mockReturnValue(30_000),
            queryPage: vi.fn(),
            sync: vi.fn(),
            markRead: vi.fn(),
            setMuted: vi.fn()
          }
        },
        {
          provide: ACTIVE_PROFILE,
          useValue: {
            patchUserActivityCounters,
            patchUserNotificationPreferences
          }
        }
      ]
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('does not write a muted preference to a profile before an account has been selected', () => {
    const store = TestBed.inject(NotificationCenterStore);
    expect(store.activeUserId()).toBe('');
    store['syncMuted'](true);
    expect(store.muted()).toBe(true);
    expect(patchUserNotificationPreferences).not.toHaveBeenCalled();
  });

  const query = { page: 0, pageSize: 10, filters: { bucket: 'new' as const } };
  const request = { bucket: 'new' as const, knownItems: [], loadedTail: null, limit: 10 };
  const page = { items: [], total: 0, nextCursor: null, context: { unreadCount: 6, muted: true } };
  const delta = { upserts: [], removedIds: [], total: 3, unreadCount: 3, muted: false };

  it('retains the live unread count when returning to the new bucket and loading a page without context', async () => {
    const store = TestBed.inject(NotificationCenterStore);
    const service = TestBed.inject(NotificationsService);
    store.initialize('alice', 7);
    store.setBucket('all');
    store.setBucket('new');
    expect(store.bucket()).toBe('new');
    patchUserActivityCounters.mockClear();
    const emptyPage = {items: [], total: 0, nextCursor: null};
    vi.mocked(service.queryPage).mockResolvedValueOnce(emptyPage);
    expect(await store.queryPage(query)).toEqual(emptyPage);
    expect(store.unreadCount()).toBe(7);
    expect(patchUserActivityCounters).not.toHaveBeenCalled();
  });

  it('discards launcher, navigation and filter state on sign-out and blocks requests without an owner', async () => {
    const store = TestBed.inject(NotificationCenterStore);
    const service = TestBed.inject(NotificationsService);
    store.initialize('alice', 3, true);
    store.open();
    store.open();
    store.setBucket('all');
    store.workspace.set('community');
    const position = { x: 45.5, y: -3 };
    store.setDragPosition(position);
    position.x = 0;
    expect(store.dragPosition()).toEqual({ x: 45.5, y: -3 });
    store.setDragPosition({ x: NaN, y: 8 });
    expect(store.dragPosition()).toEqual({ x: 0, y: 8 });
    expect(store.visible()).toBe(true);
    await expect(store.markRead(' ')).rejects.toThrow('could not be marked');
    store.initialize('  ');
    store.open();
    expect(store.activeUserId()).toBe('');
    expect(store.visible()).toBe(false);
    expect(store.workspace()).toBe('all');
    expect(store.bucket()).toBe('new');
    expect(store.dragPosition()).toEqual({ x: 0, y: 0 });
    expect(store.muted()).toBe(false);
    expect(store.unreadCount()).toBe(0);
    expect(store.applyRealtimeUnreadCount(store.captureUnreadSyncToken(), 3)).toBe(false);
    expect(await store.queryPage(query)).toEqual({ ...page, context: { muted: false, unreadCount: 0 } });
    expect(await store.sync(request)).toEqual({ ...delta, total: 0, unreadCount: 0 });
    await expect(store.markRead('notice')).rejects.toThrow('could not be marked');
    await expect(store.setMuted(true)).rejects.toThrow('could not be updated');
    for (const call of [service.queryPage, service.sync, service.markRead, service.setMuted]) {
      expect(call).not.toHaveBeenCalled();
    }
    patchUserActivityCounters.mockClear();
    store.syncUnreadCount(2);
    expect(patchUserActivityCounters).not.toHaveBeenCalled();
  });

  it.each(['page', 'delta'] as const)('uses the most recent request when a %s response arrives late', async first => {
    const store = TestBed.inject(NotificationCenterStore);
    const service = TestBed.inject(NotificationsService);
    const signal = new AbortController().signal;
    store.initialize(' alice ', 1);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(service.queryPage).mockImplementation(async () => {
      if (first === 'page') await gate;
      return page;
    });
    vi.mocked(service.sync).mockImplementation(async () => {
      if (first === 'delta') await gate;
      return delta;
    });
    const read = () => store.queryPage(query, signal);
    const poll = () => store.sync(request, signal);
    const earlier = first === 'page' ? read() : poll();
    await (first === 'page' ? poll() : read());
    const current = store.captureUnreadSyncToken();
    expect(current.unreadCount).toBe(first === 'page' ? 3 : 6);
    expect(store.muted()).toBe(first === 'delta');
    release();
    await earlier;
    expect(store.captureUnreadSyncToken()).toEqual(current);
    expect(store.muted()).toBe(first === 'delta');
    expect(service.queryPage).toHaveBeenCalledExactlyOnceWith('alice', query, signal);
    expect(service.sync).toHaveBeenCalledExactlyOnceWith('alice', request, signal);
  });

  it.each(['real-time counter', 'session change'] as const)('ignores a stale page and sync after a %s', async reason => {
    const store = TestBed.inject(NotificationCenterStore);
    const service = TestBed.inject(NotificationsService);
    store.initialize('alice', 1);
    vi.mocked(service.queryPage).mockResolvedValue(page);
    vi.mocked(service.sync).mockResolvedValue(delta);
    const pending = Promise.all([store.queryPage(query), store.sync(request)]);
    if (reason === 'session change') store.initialize('bob', 9, true);
    else store.syncUnreadCount(9);
    await pending;
    expect(store.unreadCount()).toBe(9);
    expect(store.muted()).toBe(reason === 'session change');
    expect(patchUserActivityCounters).toHaveBeenLastCalledWith(
      reason === 'session change' ? 'bob' : 'alice', { notifications: 9 }
    );
  });

  it('shares the pending preference change, releases it on rejection and lets the user retry', async () => {
    const store = TestBed.inject(NotificationCenterStore);
    const service = TestBed.inject(NotificationsService);
    store.initialize('alice', 3);
    vi.mocked(service.setMuted).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ muted: true });
    const first = expect(store.setMuted(true)).rejects.toThrow('Offline');
    expect(store.permissionActionPending()).toBe(true);
    expect(await store.setMuted(true)).toBe(false);
    await first;
    expect(service.setMuted).toHaveBeenCalledOnce();
    expect(store.permissionActionPending()).toBe(false);
    expect(store.attentionVisible()).toBe(true);
    expect(await store.setMuted(true)).toBe(true);
    expect(store.attentionVisible()).toBe(false);
    expect(patchUserNotificationPreferences).toHaveBeenCalledExactlyOnceWith('alice', true);
  });

  it('rejects a realtime response captured before a newer unread mutation', () => {
    const store = TestBed.inject(NotificationCenterStore);
    store.initialize('user-1', 4);
    const staleToken = store.captureUnreadSyncToken();

    store.syncUnreadCount(3);

    expect(store.applyRealtimeUnreadCount(staleToken, 9)).toBe(false);
    expect(store.unreadCount()).toBe(3);
    expect(patchUserActivityCounters).toHaveBeenLastCalledWith('user-1', { notifications: 3 });
  });

  it('rejects a stale token after reset and reinitialize of the same user', () => {
    const store = TestBed.inject(NotificationCenterStore);
    store.initialize('user-1', 4);
    const staleToken = store.captureUnreadSyncToken();

    store.reset();
    store.initialize('user-1', 4);
    const currentToken = store.captureUnreadSyncToken();

    expect(currentToken.userId).toBe(staleToken.userId);
    expect(currentToken.revision).toBe(staleToken.revision);
    expect(currentToken.generation).not.toBe(staleToken.generation);
    expect(store.applyRealtimeUnreadCount(staleToken, 9)).toBe(false);
    expect(store.unreadCount()).toBe(4);
  });

  it('isolates pending actions across a reset and sign-in with the same account', async () => {
    const store = TestBed.inject(NotificationCenterStore);
    const service = TestBed.inject(NotificationsService);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    vi.mocked(service.markRead).mockResolvedValueOnce({
      notification: { id: 'same-notice', recipientUserId: 'alice', kind: 'chat-message', category: 'chat',
        title: 'Message', message: 'Hello', createdAtIso: '2026-03-20T08:30:00Z', revision: 1 },
      unreadCount: 2
    }).mockImplementationOnce(async () => { await pending; throw new Error('offline'); });
    vi.mocked(service.setMuted).mockResolvedValueOnce({ muted: true })
      .mockImplementationOnce(async () => { await pending; return { muted: true }; });

    store.initialize('alice', 3);
    const previous = Promise.all([store.markRead('same-notice'), store.setMuted(true)]);
    store.reset();
    expect(store.permissionActionPending()).toBe(false);
    expect(store.isMarkReadPending('same-notice')).toBe(false);
    store.initialize('alice', 5);
    const current = Promise.allSettled([store.markRead('same-notice'), store.setMuted(true)]);
    await previous;

    expect(store.unreadCount()).toBe(5);
    expect(store.muted()).toBe(false);
    expect(store.permissionActionPending()).toBe(true);
    expect(store.isMarkReadPending('same-notice')).toBe(true);
    await expect(store.markRead('same-notice')).rejects.toThrow('already');
    expect(service.markRead).toHaveBeenCalledTimes(2);
    finish();
    await current;
    expect(store.permissionActionPending()).toBe(false);
    expect(store.isMarkReadPending('same-notice')).toBe(false);
    expect(store.muted()).toBe(true);
  });

  it('accepts the current token and announces only an increased unread count', () => {
    const store = TestBed.inject(NotificationCenterStore);
    store.initialize('user-1', 4);
    const currentToken = store.captureUnreadSyncToken();

    expect(store.applyRealtimeUnreadCount(currentToken, 5)).toBe(true);
    expect(store.unreadCount()).toBe(5);
    expect(store.attentionVisible()).toBe(true);
  });

  it('shows initial unread attention once without undoing a dismissal on same-user sync', () => {
    const store = TestBed.inject(NotificationCenterStore);

    store.initialize('user-1', 4);
    expect(store.attentionVisible()).toBe(true);

    store.dismissAttention();
    store.initialize('user-1', 4);
    expect(store.attentionVisible()).toBe(false);

    store.syncUnreadCount(5, { announce: true });
    expect(store.attentionVisible()).toBe(true);
  });

  it('keeps initial unread attention hidden when alerts are muted', () => {
    const store = TestBed.inject(NotificationCenterStore);

    store.initialize('user-1', 4, true);

    expect(store.attentionVisible()).toBe(false);
  });

  it('opens and closes the already-loaded popup shell without a server request', () => {
    const store = TestBed.inject(NotificationCenterStore);
    const notificationsService = TestBed.inject(NotificationsService);
    store.initialize('user-1', 4);

    store.open();

    expect(store.isOpen()).toBe(true);
    expect(store.attentionVisible()).toBe(false);
    expect(notificationsService.pollIntervalMs).not.toHaveBeenCalled();

    store.close();

    expect(store.isOpen()).toBe(false);
  });
});
