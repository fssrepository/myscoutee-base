import { reportBackendStatus } from '@common/app/shared/core/common/backend-connectivity';
import { Component, Input, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { EMPTY, firstValueFrom } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogStore, OverlayNavigationStore, PopupComponent, provideUiTranslations, SingleRowComponent, type ListQuery } from '@fssrepository/myscoutee-components';
import { environment } from '@common/environments/environment';
import { ACTIVE_PROFILE } from '@common/app/shared/core/base/application-services';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { NotificationsService } from '@common/app/shared/core/base/services/notifications/notifications.service';
import type { NotificationDto, NotificationListFilters } from '@common/app/shared/core/contracts/notifications/notification.interface';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import { NotificationCenterStore } from '@common/app/shared/ui/context/stores/notification/notification-center.store';
import { notificationSingleRowConverter } from '@common/app/shared/ui/converters/notification/notification-single-row.converter';
import {
  NOTIFICATION_ACTIONS, NotificationCenterPopupComponent, type NotificationActions, type NotificationHeaderMenuContext
} from './notification-center-popup.component';

const chat: NotificationDto = {
  id: 'notice-1', recipientUserId: 'member', category: 'chat', kind: 'new-message',
  sourceType: 'chat', title: 'Message', message: 'Hello', payload: { chatId: 'chat-42' },
  createdAtIso: '2026-10-19T13:00:00Z', revision: 3
};

@Component({ selector: 'app-popup', template: '<ng-content />' })
class NotificationTestSurface {
  @Input() model: unknown;
  @Input() zIndex = 0;
}

function configurePopup(actions?: NotificationActions, realPopup = false) {
  const available = signal(true);
  const api = { markRead: vi.fn(), setMuted: vi.fn(), queryPage: vi.fn(), sync: vi.fn(), pollIntervalMs: () => 4000 };
  const dialogs = { open: vi.fn(), openInfo: vi.fn() };
  const router = { events: EMPTY, navigate: vi.fn(), navigateByUrl: vi.fn() };
  const unregister = vi.fn();
  const registerContext = vi.fn(() => unregister);
  const revision = signal(0);
  const translate = vi.fn((key: string, fallback?: string) =>
    key === 'chat.status' ? (revision() ? 'Elküldve' : 'Sent') : fallback || key);
  const profile = { patchUserActivityCounters: vi.fn(), patchUserNotificationPreferences: vi.fn() };
  TestBed.configureTestingModule({ providers: [
    { provide: Router, useValue: router },
    { provide: NotificationsService, useValue: api },
    { provide: ACTIVE_PROFILE, useValue: profile },
    { provide: AppRuntimeStore, useValue: { isDataSourceAvailable: available } },
    { provide: DialogStore, useValue: dialogs },
    { provide: ExplanationGuideService, useValue: { registerContext, popupOpen: signal(false) } },
    { provide: I18nService, useValue: {
      revision, translate, translateParams: (key: string, values: { count: number }) => key + ':' + values.count
    } },
    ...(actions ? [{ provide: NOTIFICATION_ACTIONS, useValue: actions }] : []),
    provideUiTranslations(I18nService),
    { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } }
  ] });
  if (!realPopup) TestBed.overrideComponent(NotificationCenterPopupComponent, {
    remove: { imports: [PopupComponent] }, add: { imports: [NotificationTestSurface] }
  });
  const store = TestBed.inject(NotificationCenterStore);
  store.initialize('member', 2);
  store.open();
  return { store, api, router, dialogs, available, profile, registerContext, unregister, revision, translate };
}

function popup(actions?: NotificationActions) {
  const { store, api, router, dialogs, available, profile, registerContext, unregister } = configurePopup(actions);
  const view = TestBed.runInInjectionContext(() => new NotificationCenterPopupComponent());
  const model = view['popupModel'];
  const list = { removeVisibleItemByIdentity: vi.fn(), patchVisibleItem: vi.fn() };
  Object.assign(view, { notificationsSmartList: list });
  const header = (context: NotificationHeaderMenuContext, id = 'notification-attention-toggle') => {
    const sourceEvent = new Event('click', { cancelable: true });
    model().onMenuSelect!({ control: { kind: 'menu', id: 'notification-menu' },
      itemSelect: { id, item: { id }, context, sourceEvent } });
    return sourceEvent;
  };
  const select = (id: string, notification: NotificationDto | null = chat) => {
    const sourceEvent = new Event('click', { cancelable: true });
    view['onRowMenuSelect']({ id, item: { id }, context: notification ? { notification } : undefined, sourceEvent });
    return sourceEvent;
  };
  return { view, store, model, api, router, dialogs, available, profile, list, header, select, registerContext, unregister };
}

describe('Notification center popup', () => {
  const mode = environment.activitiesDataSource;
  afterEach(() => {
    environment.activitiesDataSource = mode;
    TestBed.resetTestingModule();
  });

  it('mounts and dismisses the notification list inside the standard popup', async () => {
    const { api, store } = configurePopup(undefined, true);
    api.queryPage.mockResolvedValue({ items: [chat], total: 1 });
    const fixture = TestBed.createComponent(NotificationCenterPopupComponent);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('app-popup app-smart-list')).not.toBeNull();
      expect(fixture.nativeElement.textContent).toContain('Hello');
    });
    store.close();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-popup')).toBeNull();
  });

  it('registers the guide only while open, releasing it on close and destruction', () => {
    const { view, model, store, registerContext, unregister } = popup();
    TestBed.tick();
    expect(registerContext).toHaveBeenCalledExactlyOnceWith('notifications');
    model().onClose!(new Event('close'));
    TestBed.tick();
    expect(store.isOpen()).toBe(false);
    expect(unregister).toHaveBeenCalledOnce();
    store.open();
    TestBed.tick();
    expect(registerContext).toHaveBeenCalledTimes(2);
    view.ngOnDestroy();
    expect(unregister).toHaveBeenCalledTimes(2);
  });

  it('keeps the active bucket, counters and workspace synchronized with the list query', () => {
    const { store, view, model, header } = popup();
    expect(model().subtitle).toBe('notifications.unread.count:2');
    expect(model().headerControls?.[0]).toMatchObject({
      trigger: { label: 'new', counter: { value: 2, max: 99 } },
      items: [{ checked: true }, { checked: false }]
    });
    const setBucket = vi.spyOn(store, 'setBucket');
    header({ action: 'set-bucket', bucket: 'new' }, 'notification-bucket:new');
    expect(setBucket).not.toHaveBeenCalled();
    header({ action: 'set-workspace', workspace: 'group-a' }, 'workspace');
    header({ action: 'set-bucket', bucket: 'all' }, 'notification-bucket:all');
    store.syncUnreadCount(1);
    expect(view['query']()).toEqual({ page: 0, pageSize: 20, sort: 'createdAt', direction: 'desc',
      filters: { workspace: 'group-a', bucket: 'all' } });
    expect(model().subtitle).toBe('notifications.badge.single');
    expect(model().headerControls?.[0]).toMatchObject({ trigger: { label: 'all', counter: null } });
    store.syncUnreadCount(0);
    expect(model().headerControls?.[0]).toMatchObject({ items: [{ counter: null }, { checked: true }] });
  });

  it('keeps stable row identities and places malformed dates after dated items', () => {
    const { view } = popup();
    const config = view['smartListConfig'];
    const query = { page: 0, pageSize: 20 };
    if (typeof config.cacheable !== 'object' || typeof config.sortable !== 'object') {
      throw new Error('Notification list requires a cache identity and sort key.');
    }
    const invalid = { ...chat, id: 'missing-date', createdAtIso: 'not-a-date' };
    expect(config.cacheable.identity!(chat, 0, query)).toBe(chat.id);
    expect(config.trackBy!(7, { ...chat, revision: 5 })).toBe(chat.id);
    expect(config.sortable.sortKey!(chat, 0, query)).toEqual([-Date.parse(chat.createdAtIso), chat.id]);
    expect(config.sortable.sortKey!(invalid, 1, query)).toEqual([Number.POSITIVE_INFINITY, invalid.id]);
    expect(config.groupBy!(invalid, query)).toBe('Date unavailable');
    expect(config.groupBy!(chat, query)).not.toBe('Date unavailable');
    expect(typeof config.pollIntervalMs === 'function' && config.pollIntervalMs(query)).toBe(4000);
  });

  it('forwards cancellation and normalized delta boundaries with the current workspace', async () => {
    const { store, view, api } = popup();
    store.workspace.set('work');
    const config = view['smartListConfig'];
    const delta = config.pollDelta!;
    const query: ListQuery<NotificationListFilters> = { page: 0, pageSize: 14.8, filters: { bucket: 'new' } };
    const signal = new AbortController().signal;
    const page = { items: [chat], total: 1, nextCursor: null };
    api.queryPage.mockResolvedValue(page);
    expect(await firstValueFrom(view['loadPage'](query, { signal }))).toEqual(page);
    expect(api.queryPage).toHaveBeenCalledWith('member', query, signal);
    const changes = { upserts: [], removedIds: [chat.id], total: 0, unreadCount: 0, muted: false };
    api.sync.mockResolvedValue(changes);
    const snapshot = { knownItems: [{ id: chat.id, revision: delta.revision(chat, 0, query) }, { id: 'old', revision: 0 }],
      loadedTail: { id: chat.id, position: delta.position(chat, 0, query) } };
    expect(await firstValueFrom(delta.load(query, snapshot, { signal }))).toEqual(changes);
    expect(api.sync).toHaveBeenCalledWith('member', {
      bucket: 'new', workspace: 'work', limit: 14,
      knownItems: [{ id: chat.id, revision: 3 }, { id: 'old', revision: 1 }],
      loadedTail: { id: chat.id, createdAtIso: chat.createdAtIso }
    }, signal);
    expect(store.unreadCount()).toBe(0);
    await firstValueFrom(delta.load({ page: 0, pageSize: 0 }, { knownItems: [], loadedTail: null }));
    expect(api.sync).toHaveBeenLastCalledWith('member', {
      bucket: 'all', workspace: 'work', limit: 20, knownItems: [], loadedTail: null
    }, undefined);
  });

  it.each([false, true])('confirms the alert preference before persisting muted=%s', async muted => {
    environment.activitiesDataSource = 'local';
    const { store, dialogs, api, model, header, profile } = popup();
    store.initialize('member', 2, !muted);
    expect(header({ action: 'toggle-muted' }).defaultPrevented).toBe(true);
    const dialog = dialogs.open.mock.calls[0][0];
    expect(dialog.title).toBe(muted ? 'confirmation.mute.notification.alerts' : 'confirmation.unmute.notification.alerts');
    expect(api.setMuted).not.toHaveBeenCalled();
    api.setMuted.mockResolvedValue({ muted });
    const saving = dialog.onConfirm();
    expect(model().headerControls?.[1]).toMatchObject({ items: [{ disabled: true, progress: { state: 'loading' } }] });
    header({ action: 'toggle-muted' });
    expect(dialogs.open).toHaveBeenCalledOnce();
    await saving;
    expect(api.setMuted).toHaveBeenCalledExactlyOnceWith('member', muted, undefined);
    expect(profile.patchUserNotificationPreferences).toHaveBeenLastCalledWith('member', muted);
    expect(model().headerControls?.[1]).toMatchObject({ items: [{ checked: muted, disabled: false }] });
  });

  it('disables the HTTP alert switch during an outage and reenables it on recovery', () => {
    environment.activitiesDataSource = 'http';
    const { model } = popup();
    try {
      reportBackendStatus(503);
      expect(model().headerControls?.[1]).toMatchObject({ items: [{ disabled: true }] });
    } finally { reportBackendStatus(200); }
    expect(model().headerControls?.[1]).toMatchObject({ items: [{ disabled: false }] });
  });

  it('does not open a confirmation for offline, unrelated or signed-out actions', () => {
    const { available, dialogs, model, store, header } = popup();
    available.set(false);
    expect(model().headerControls?.[1]).toMatchObject({ items: [{ disabled: true }] });
    header({ action: 'toggle-muted' });
    available.set(true);
    header({ action: 'toggle-muted' }, 'different-control');
    store.reset();
    header({ action: 'toggle-muted' });
    expect(dialogs.open).not.toHaveBeenCalled();
  });

  it.each(['new', 'all'] as const)('updates the %s bucket once after a successful read', async bucket => {
    const { store, api, select, list } = popup();
    store.setBucket(bucket);
    const updated = { ...chat, readAtIso: '2026-10-19T14:00:00Z' };
    api.markRead.mockResolvedValue({ notification: updated, unreadCount: 1 });
    expect(select('markNotificationRead').defaultPrevented).toBe(true);
    select('markNotificationRead');
    select('markNotificationRead', updated);
    await vi.waitFor(() => expect(store.unreadCount()).toBe(1));
    expect(api.markRead).toHaveBeenCalledExactlyOnceWith('member', chat.id, undefined);
    if (bucket === 'new') {
      expect(list.removeVisibleItemByIdentity).toHaveBeenCalledWith(chat.id, { totalDelta: -1 });
      expect(list.patchVisibleItem).not.toHaveBeenCalled();
    } else {
      const [matches, patch] = list.patchVisibleItem.mock.calls[0];
      expect(matches(chat)).toBe(true);
      expect(matches({ ...chat, id: 'elsewhere' })).toBe(false);
      expect(patch(chat)).toEqual(updated);
      expect(list.removeVisibleItemByIdentity).not.toHaveBeenCalled();
    }
  });

  it.each(['Network unavailable', ''])('keeps the row on a rejected read (%s)', async message => {
    const { api, select, dialogs, list } = popup();
    api.markRead.mockRejectedValue(new Error(message));
    select('markNotificationRead');
    await vi.waitFor(() => expect(dialogs.openInfo).toHaveBeenCalledWith(
      message || 'Unable to mark this notification as read.', { title: 'notifications.update.error.title', confirmTone: 'danger' }));
    expect(list.removeVisibleItemByIdentity).not.toHaveBeenCalled();
    expect(list.patchVisibleItem).not.toHaveBeenCalled();
  });

  it('keeps the menu open when the selected chat target is no longer available', async () => {
    const { view, router, store } = popup();
    await view['openNotificationTarget']({ ...chat, payload: {} }, 'openNotificationChat');
    expect(store.isOpen()).toBe(true);
    expect(router.navigate).not.toHaveBeenCalled();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('opens the incoming view for a chat request without a channel id', () => {
    const { select, router, store } = popup();
    select('openNotificationChatRequests', {
      ...chat, sourceType: 'contact', kind: 'contact-chat-requested', payload: {}, readAtIso: chat.createdAtIso
    });
    expect(store.isOpen()).toBe(false);
    expect(router.navigate).toHaveBeenCalledWith(['/home'], { queryParams: { page: 'chat', chatRequests: 'incoming' } });
  });

  it('opens the chat list for a request decision without an address book', () => {
    const { select, router, store } = popup();
    select('openNotificationChats', {
      ...chat, sourceType: 'contact', kind: 'contact-chat-approved', payload: {}, readAtIso: chat.createdAtIso
    });
    expect(store.isOpen()).toBe(false);
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/home'], { queryParams: { page: 'chat' } });
  });

  it('navigates only to the matching chat and operator targets', () => {
    const { select, router, store } = popup();
    expect(select('openNotificationChat', null).defaultPrevented).toBe(false);
    select('openNotificationRoleTarget');
    expect(store.isOpen()).toBe(true);
    expect(router.navigateByUrl).not.toHaveBeenCalled();
    select('openNotificationChat');
    expect(store.isOpen()).toBe(false);
    expect(router.navigate).toHaveBeenCalledWith(['/home'], { queryParams: { page: 'chat', chatId: 'chat-42' } });
    store.open();
    select('openNotificationRoleTarget', { ...chat, sourceType: 'operator', payload: { roleTarget: 'updates' } });
    expect(router.navigateByUrl).toHaveBeenCalledWith('/operator?notificationTarget=updates');
    expect(store.isOpen()).toBe(false);
  });

  it('uses the host toolbar, label and explicit read callback instead of navigating twice', async () => {
    const open = vi.fn(async (_item: NotificationDto, _id: string, markRead: () => Promise<void>) => markRead());
    const { select, model, api, router } = popup({
      converter: notificationSingleRowConverter, open, unreadLabelKey: () => 'host.count',
      toolbarControls: () => [{ id: 'workspace', kind: 'menu', items: [] }]
    });
    expect(model().toolbarControls?.[0].id).toBe('workspace');
    expect(model().headerControls?.[0]).toMatchObject({ trigger: { ariaLabel: 'host.count:2' } });
    api.markRead.mockResolvedValue({ notification: chat, unreadCount: 1 });
    select('openNotificationChat');
    await open.mock.results[0].value;
    expect(open).toHaveBeenCalledWith(chat, 'openNotificationChat', expect.any(Function));
    expect(api.markRead).toHaveBeenCalledOnce();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it.each(['default', 'host'])('refreshes the %s row translation and progress without another page request', async mode => {
    const { api, store, revision, translate } = configurePopup(mode === 'host' ? {
      converter: notificationSingleRowConverter, unreadLabelKey: () => 'host.count',
      toolbarControls: () => [], open: vi.fn()
    } : undefined);
    const notice = { ...chat, payload: { ...chat.payload, notification_status_badge_key: 'chat.status',
      notification_status_badge_fallback: 'Sent message' } };
    api.queryPage.mockResolvedValue({ items: [notice], total: 1, nextCursor: null,
      context: { unreadCount: 1, muted: false } });
    const fixture = TestBed.createComponent(NotificationCenterPopupComponent);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('single-row')).not.toBeNull();
    });
    const row = () => fixture.debugElement.query(By.directive(SingleRowComponent)).componentInstance.row;
    expect(translate).toHaveBeenCalledWith('chat.status', 'Sent message');
    expect(row()).toMatchObject({ id: notice.id, progressRing: false, badges: expect.arrayContaining([
      expect.objectContaining({ label: 'Sent' })
    ]) });
    revision.set(1);
    api.markRead.mockResolvedValue({ notification: { ...notice, readAtIso: '2026-10-19T14:00:00Z' }, unreadCount: 0 });
    const reading = store.markRead(notice.id);
    fixture.detectChanges();
    expect(row()).toMatchObject({ progressRing: true, badges: expect.arrayContaining([
      expect.objectContaining({ label: 'Elküldve' })
    ]) });
    await reading;
    fixture.detectChanges();
    expect(row().progressRing).toBe(false);
    expect(api.queryPage).toHaveBeenCalledOnce();
  });
});
