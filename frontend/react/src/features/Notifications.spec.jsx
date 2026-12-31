// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalMemoryDb } from '@shared/core/common/app.db';
import { UserDto } from '@shared/core/contracts/accounts/user.interface';
import { LocalNotificationsRepository } from '@shared/core/local/source/repositories/notifications/notifications.repository';
import { LocalNotificationsService } from '@shared/core/local/source/services/notifications/notifications.service';
import { HttpNotificationsService } from '@shared/core/http/services/notifications/notifications.service';
import { RouteDelayService } from '@shared/core/base/services/platform/route-delay.service';
import { HttpBackend, HttpClient } from '../runtime/http';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ACTIVE_PROFILE } from '@shared/core/base/application-services';
import { NotificationsService } from '@shared/core/base/services/notifications/notifications.service';
import { NotificationCenterStore } from '@shared/ui/context/stores/notification/notification-center.store';
import { Injector, signal } from '../runtime/services';
import { Notifications, NotificationsLauncher, notificationSyncRequest } from './Notifications';

const row = {
  id: 'notice', recipientUserId: 'alice', kind: 'chat-message', category: 'chat', title: 'Message',
  message: 'Hello', createdAtIso: '2026-10-11T10:00:00Z', sourceType: 'chat', sourceId: 'chat',
  payload: { messageId: 'latest', chatId: 'chat' }, revision: 1
};
const query = { page: 0, pageSize: 20, filters: { bucket: 'new', workspace: 'all' } };
const delta = notificationSyncRequest(query, {
  knownItems: [{ id: row.id, revision: 0 }], loadedTail: { id: row.id, position: row.createdAtIso }
});

describe('Notification adapters under the React runtime', () => {
  let scope;
  beforeEach(() => { scope = new Injector(); });
  afterEach(() => { scope.destroy(); vi.unstubAllGlobals(); });

  it('allows opening the floating counter online and suppresses it for muted or incomplete profiles', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const open = vi.fn();
    const profiles = {
      activeUserLocationMissing: signal(false),
      patchUserActivityCounters: vi.fn(),
      patchUserNotificationPreferences: vi.fn()
    };
    scope.values.set(ACTIVE_PROFILE, profiles);
    scope.values.set(NotificationsService, {});
    const notificationCenter = scope.get(NotificationCenterStore);
    notificationCenter.initialize('alice', 4);
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = offline => act(async () => root.render(<NotificationsLauncher
      services={{ profiles, notificationCenter }} t={key => key} open={open}
      unread={4} attention={notificationCenter.attentionVisible()} disabled={offline} offline={offline} />));
    try {
      await render(true);
      expect(host.querySelector('button').getAttribute('aria-label')).toContain('network.offline');
      await act(async () => host.querySelector('button').click());
      expect(open).not.toHaveBeenCalled();
      await render(false);
      await act(async () => host.querySelector('button').click());
      expect(open).toHaveBeenCalledWith('notifications');
      await act(async () => profiles.activeUserLocationMissing.set(true));
      expect(host.querySelector('button')).toBeNull();
      await act(async () => {
        profiles.activeUserLocationMissing.set(false);
        notificationCenter.initialize('alice', 4, true);
      });
      await render(true);
      expect(host.querySelector('button')).toBeNull();
    } finally { act(() => root.unmount()); }
  });

  it('clears only the intended local notification and removes the read row from a new-only window', async () => {
    let state = {
      users: { ids: ['alice', 'bob'], byId: { alice: { ...new UserDto(), id: 'alice' }, bob: { ...new UserDto(), id: 'bob' } } },
      notifications: { byId: {}, ids: [], idsByRecipientUserId: {}, mutedByUserId: {}, seededUserIds: [] }
    };
    const flush = vi.fn(async () => {});
    scope.values.set(LocalMemoryDb, {
      read: () => state, write: apply => { state = apply(state); }, whenReady: async () => {}, flushToIndexedDb: flush
    });
    scope.values.set(RouteDelayService, { waitForRouteDelay: async () => {} });
    scope.get(LocalNotificationsRepository).append([row, { ...row, id: 'other', recipientUserId: 'bob' }]);
    const api = scope.get(LocalNotificationsService);
    await expect(api.queryPage('alice', query)).resolves.toMatchObject({ total: 1, context: { unreadCount: 1 } });
    await expect(api.markRead('bob', row.id)).rejects.toThrow();
    await expect(api.updatePreferences('alice', { muted: true })).resolves.toEqual({ muted: true });
    await expect(api.markRead('alice', row.id)).resolves.toMatchObject({ unreadCount: 0 });
    await expect(api.sync('alice', delta)).resolves.toMatchObject({ removedIds: [row.id], total: 0, unreadCount: 0, muted: true });
    await expect(api.queryPage('bob', query)).resolves.toMatchObject({ total: 1 });
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it('sends the visible boundary and normalized revisions with the active HTTP owner and respects cancellation', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ upserts: [row], removedIds: [], unreadCount: 1, total: 1 })));
    vi.stubGlobal('fetch', fetch);
    scope.values.set(HttpClient, new HttpClient(new HttpBackend()));
    const api = scope.get(HttpNotificationsService);
    await expect(api.sync('alice', delta)).resolves.toMatchObject({ upserts: [expect.objectContaining(row)], total: 1 });
    const [url, options] = fetch.mock.calls[0];
    expect(url.pathname).toMatch(/\/notifications\/sync$/);
    expect(url.searchParams.get('userId')).toBe('alice');
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual({
      bucket: 'new', workspace: 'all', limit: 20, knownItems: [{ id: row.id, revision: 1 }],
      loadedTail: { id: row.id, createdAtIso: row.createdAtIso }
    });
    await expect(api.queryPage('alice', query, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('Notification popup', () => {
  let scope, root, host, notifications, store, services, open;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    scope = new Injector();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    open = vi.fn();
    const profiles = { patchUserActivityCounters: vi.fn(), patchUserNotificationPreferences: vi.fn() };
    notifications = {
      pollIntervalMs: () => 0,
      queryPage: vi.fn(async () => ({ items: [row], total: 1, context: { unreadCount: 1, muted: false } })),
      markRead: vi.fn(async () => ({ notification: { ...row, readAtIso: '2026-10-12T10:00:00Z' }, unreadCount: 0 })),
      setMuted: vi.fn(async (_userId, muted) => ({ muted }))
    };
    scope.values.set(ACTIVE_PROFILE, profiles);
    scope.values.set(NotificationsService, notifications);
    store = scope.get(NotificationCenterStore);
    store.initialize('alice', 1);
    services = {
      notificationCenter: store, profiles,
      i18n: { currentLanguage: () => 'en', translate: (key, fallback) => fallback ?? key },
      runtime: { isDataSourceAvailable: signal(true) }
    };
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    scope.destroy();
    vi.unstubAllGlobals();
  });
  const render = () => act(async () => root.render(<Notifications user={{ id: 'alice' }} services={services} open={open}
    environment={{ activitiesDataSource: 'http' }} t={key => key}/>));
  const click = selector => act(async () => document.querySelector(selector).click());
  const choose = async action => {
    await click('[data-guide-field="card-actions"]');
    await click('[data-guide-item="' + action + '"]');
  };

  it('opens the targeted chat, retries a read failure and removes a read row from the new bucket', async () => {
    notifications.markRead.mockRejectedValueOnce(new Error('offline'));
    await render();
    expect(store.isOpen()).toBe(true);
    expect(store.attentionVisible()).toBe(false);
    await choose('openNotificationChat');
    expect(open).toHaveBeenCalledWith('chat', { chatId: 'chat' });
    await choose('markNotificationRead');
    expect(host.querySelector('[role=alert]').textContent).toBe('notifications.update.error.title');
    expect(store.unreadCount()).toBe(1);
    await choose('markNotificationRead');
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(host.querySelector('[data-single-row-id="notice"]')).toBeNull();
    expect(services.profiles.patchUserActivityCounters).toHaveBeenLastCalledWith('alice', { notifications: 0 });
    await act(async () => store.initialize('bob', 1));
    expect(host.querySelector('.notification-list')).toBeNull();
    expect(store.isOpen()).toBe(false);
  });

  it.each([
    ['contact-chat-requested', 'openNotificationChatRequests', { chatRequests: 'incoming' }],
    ['contact-chat-approved', 'openNotificationChats', {}],
    ['contact-chat-rejected', 'openNotificationChats', {}]
  ])('opens the destination for %s and marks the notification read', async (kind, action, params) => {
    notifications.queryPage.mockResolvedValue({ items: [{ ...row, kind, payload: {} }], total: 1, context: { unreadCount: 1 } });
    await render();
    await choose(action);
    expect(open).toHaveBeenCalledExactlyOnceWith('chat', params);
    expect(notifications.markRead).toHaveBeenCalledOnce();
    expect(store.unreadCount()).toBe(0);
  });

  it('does not navigate when a notification loses its target while the action menu is open', async () => {
    const notice = { ...row, payload: { ...row.payload } };
    notifications.queryPage.mockResolvedValue({ items: [notice], total: 1, context: { unreadCount: 1 } });
    await render();
    await click('[data-guide-field="card-actions"]');
    notice.payload.chatId = null;
    await click('[data-guide-item="openNotificationChat"]');
    expect(open).not.toHaveBeenCalled();
    expect(notifications.markRead).not.toHaveBeenCalled();
    expect(store.unreadCount()).toBe(1);
  });

  it('retains a read row in all notifications and opens an operator update only through its role target', async () => {
    const operator = { ...row, sourceType: 'operator', payload: { roleTarget: 'updates' } };
    notifications.queryPage.mockResolvedValue({ items: [operator], total: 1, context: { unreadCount: 1 } });
    notifications.markRead.mockResolvedValue({ notification: { ...operator, readAtIso: row.createdAtIso }, unreadCount: 0 });
    await render();
    await click('.notification-list .actions button:nth-child(2)');
    expect(store.bucket()).toBe('all');
    await choose('openNotificationRoleTarget');
    expect(open).toHaveBeenCalledWith('operator', { notificationTarget: 'updates' });
    await choose('markNotificationRead');
    expect(host.querySelector('[data-single-row-id="notice"]').textContent).toContain('Read');
    expect(store.unreadCount()).toBe(0);
  });

  it('requires confirmation for mute, retries a failure and disables changes when the data source is down', async () => {
    notifications.setMuted.mockRejectedValueOnce(new Error('offline'));
    const toggle = '[data-guide-field="notification-attention-toggle"]';
    await render();
    await click(toggle);
    await click('.dialog-actions button:first-child');
    expect(notifications.setMuted).not.toHaveBeenCalled();
    await click(toggle);
    await click('.dialog-actions button:last-child');
    expect(host.querySelector('[role=alert]').textContent).toBe('notifications.update.error.title');
    await click('.dialog-actions button:last-child');
    expect(store.muted()).toBe(true);
    expect(host.querySelector(toggle).getAttribute('aria-pressed')).toBe('true');
    await click(toggle);
    await click('.dialog-actions button:last-child');
    expect(store.muted()).toBe(false);
    expect(services.profiles.patchUserNotificationPreferences).toHaveBeenLastCalledWith('alice', false);
    await act(async () => services.runtime.isDataSourceAvailable.set(false));
    expect(host.querySelector(toggle).disabled).toBe(true);
  });

  it('synchronizes the rendered notification window, removes stale rows and updates the capped unread badge', async () => {
    vi.useFakeTimers();
    try {
      notifications.pollIntervalMs = () => 500;
      notifications.sync = vi.fn().mockResolvedValue({
        upserts: [{ ...row, id: 'later', createdAtIso: '2026-10-12T10:00:00Z' }],
        removedIds: [row.id], total: 1, muted: false, unreadCount: 111
      });
      await render();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(notifications.sync).toHaveBeenCalledExactlyOnceWith('alice', expect.objectContaining({
        bucket: 'new', limit: 20, knownItems: [{ id: row.id, revision: 1 }],
        loadedTail: { id: row.id, createdAtIso: row.createdAtIso }
      }), expect.any(AbortSignal));
      expect(host.querySelector('[data-single-row-id="notice"]')).toBeNull();
      expect(host.querySelector('[data-single-row-id="later"]')).toBeTruthy();
      expect(host.querySelector('.notification-list .actions strong').textContent).toBe('99+');
      expect(store.unreadCount()).toBe(111);
    } finally { vi.useRealTimers(); }
  });

  it('uses the default window for an empty all-notification view and ignores an invalid page limit', () => {
    expect(notificationSyncRequest({ filters: { bucket: 'all', workspace: 'member' }, pageSize: 0 }, {
      knownItems: [], loadedTail: null
    })).toEqual({ bucket: 'all', workspace: 'member', limit: 20, knownItems: [], loadedTail: null });
  });

  it('does not apply the previous profile read result to a newly active recipient', async () => {
    const read = Promise.withResolvers();
    notifications.markRead.mockReturnValueOnce(read.promise);
    await render();
    await choose('markNotificationRead');
    expect(store.isMarkReadPending(row.id)).toBe(true);
    await act(async () => store.initialize('bob', 3));
    await act(async () => read.resolve({ notification: { ...row, readAtIso: row.createdAtIso }, unreadCount: 0 }));
    expect(store.activeUserId()).toBe('bob');
    expect(store.unreadCount()).toBe(3);
    expect(host.querySelector('.notification-list')).toBeNull();
  });

  it('does not dispatch mute confirmation after a network interruption', async () => {
    await render();
    await click('[data-guide-field="notification-attention-toggle"]');
    await act(async () => services.runtime.isDataSourceAvailable.set(false));
    await click('.dialog-actions button:last-child');
    expect(notifications.setMuted).not.toHaveBeenCalled();
    expect(store.muted()).toBe(false);
  });

  it('dismisses the offline launcher by dragging to the target, restoring it only after the next interruption', async () => {
    vi.useFakeTimers();
    services.profiles.activeUserLocationMissing = signal(false);
    const show = offline => act(async () => root.render(<NotificationsLauncher {...{ services, open, offline }}
      disabled={offline} unread={0} attention={false} t={key => key}/>));
    function pointer(target, type, point) {
      const event = new MouseEvent(type, { bubbles: true, clientX: point, clientY: point, button: 0 });
      Object.assign(event, { pointerId: 1, isPrimary: true, pointerType: 'touch' });
      act(() => { target.dispatchEvent(event); });
    }
    try {
      await show(true);
      const button = host.querySelector('button');
      expect(button.getAttribute('aria-label')).toContain('notifications.open.aria');
      button.getBoundingClientRect = () => new DOMRect(10, 10, 40, 40);
      pointer(button, 'pointerdown', 30);
      act(() => { vi.advanceTimersByTime(355); });
      host.querySelector('.floating-launcher-dismiss-target').getBoundingClientRect = () => new DOMRect(80, 80, 40, 40);
      pointer(window, 'pointermove', 100);
      expect(store.dragPosition()).toEqual({ x: 70, y: 70 });
      pointer(window, 'pointerup', 100);
      expect(host.querySelector('button')).toBeNull();
      expect(store.dragPosition()).toEqual({ x: 0, y: 0 });
      expect(open).not.toHaveBeenCalled();
      await show(false);
      expect(host.querySelector('button')).toBeNull();
      await show(true);
      expect(host.querySelector('button')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('does not submit a second mark-read request if the recipient already has an outstanding update', async () => {
    const read = Promise.withResolvers();
    notifications.markRead.mockReturnValueOnce(read.promise);
    await render();
    await click('[data-guide-field="card-actions"]');
    const mark = document.querySelector('[data-guide-item="markNotificationRead"]');
    let pending;
    await act(async () => {
      pending = store.markRead(row.id);
      mark.click();
    });
    expect(notifications.markRead).toHaveBeenCalledOnce();
    await act(async () => {
      read.resolve({ notification: { ...row, readAtIso: row.createdAtIso }, unreadCount: 0 });
      await pending;
    });
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(store.unreadCount()).toBe(0);
  });

  it('keeps an undated legacy notification behind a newer dated item after a refresh', async () => {
    vi.useFakeTimers();
    try {
      notifications.pollIntervalMs = () => 500;
      notifications.sync = vi.fn().mockResolvedValue({
        upserts: [{ ...row, id: 'legacy', createdAtIso: '' }],
        removedIds: [], total: 2, muted: false, unreadCount: 2
      });
      await render();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      const ids = [...host.querySelectorAll('[data-single-row-id]')].map(node => node.dataset.singleRowId);
      expect(ids).toEqual(['notice', 'legacy']);
      expect(host.textContent).toContain('Date unavailable');
      expect(store.unreadCount()).toBe(2);
    } finally { vi.useRealTimers(); }
  });
});
