import { TestBed } from '@platform/testing';
import { environment } from '../../../../../../environments/environment';
import { HttpNotificationsService } from '../../../http/services/notifications/notifications.service';
import { LocalNotificationsService } from '../../../local/source/services/notifications/notifications.service';
import { LocalRoleNotificationsService } from '../../../local/source/services/notifications/role-notifications.service';
import { LocalNotificationsRepository } from '../../../local/source/repositories/notifications/notifications.repository';
import { LocalUsersRepository } from '../../../local/source/repositories/accounts/users.repository';
import { SessionService } from '../accounts/session.service';
import { RouteDelayService } from '../platform/route-delay.service';
import { NotificationsService } from './notifications.service';

describe('Notification adapters', () => {
  const mode = environment.activitiesDataSource;
  afterEach(() => {
    environment.activitiesDataSource = mode;
    TestBed.resetTestingModule();
  });

  it.each(['local', 'http'] as const)('preserves %s read and sync boundaries and detaches transport payloads', async transport => {
    environment.activitiesDataSource = transport;
    const record = { id: 'notice', payload: { messageId: 'message' } };
    const rows = [record, { id: 'legacy' }];
    const adapter = {
      queryPage: vi.fn().mockResolvedValueOnce({ items: rows, total: 3.8, nextCursor: ' tail ', context: { unreadCount: -1, muted: true } })
        .mockResolvedValueOnce({ items: [] }),
      markRead: vi.fn().mockResolvedValueOnce({ notification: record, unreadCount: 2.8, communityActivityDelta: -1 })
        .mockResolvedValueOnce({ notification: rows[1] }),
      sync: vi.fn().mockResolvedValueOnce({ upserts: rows, removedIds: [' expired ', ' '], total: 2, unreadCount: 2, muted: true })
        .mockResolvedValueOnce({ upserts: [], removedIds: [] }),
      updatePreferences: vi.fn().mockResolvedValue({ muted: true })
    };
    const unused = { queryPage: vi.fn() };
    const resolveIntervalMs = vi.fn().mockReturnValue(12000);
    TestBed.configureTestingModule({ providers: [
      { provide: SessionService, useValue: { currentSession: () => null } },
      { provide: RouteDelayService, useValue: { resolveIntervalMs } },
      { provide: HttpNotificationsService, useValue: transport === 'http' ? adapter : unused },
      { provide: LocalNotificationsService, useValue: transport === 'local' ? adapter : unused }
    ] });
    const service = TestBed.inject(NotificationsService);
    const signal = new AbortController().signal;
    const query = { page: 0, pageSize: 10, filters: { bucket: 'new' as const } };
    expect(service.pollIntervalMs()).toBe(12000);
    expect(resolveIntervalMs).toHaveBeenCalledWith('/notifications', 30000);
    const page = await service.queryPage('alice', query, signal);
    expect(adapter.queryPage).toHaveBeenCalledWith('alice', query, signal);
    expect(unused.queryPage).not.toHaveBeenCalled();
    expect(page).toMatchObject({ total: 3, nextCursor: 'tail', context: { unreadCount: 0, muted: true } });
    expect(await service.queryPage('alice', query)).toMatchObject({ total: 0, nextCursor: null, context: { unreadCount: 0, muted: false } });
    const read = await service.markRead('alice', 'notice', signal);
    expect(adapter.markRead).toHaveBeenCalledWith('alice', 'notice', signal);
    expect(read).toMatchObject({ unreadCount: 2, communityActivityDelta: -1 });
    expect(await service.markRead('alice', 'legacy')).toMatchObject({ unreadCount: 0, notification: { payload: null } });
    const request = { bucket: 'all' as const, knownItems: [], loadedTail: null, limit: 20 };
    const delta = await service.sync('alice', request, signal);
    expect(adapter.sync).toHaveBeenCalledWith('alice', request, signal);
    expect(delta).toMatchObject({ removedIds: ['expired'], total: 2, unreadCount: 2, muted: true });
    expect(await service.sync('alice', request)).toMatchObject({ unreadCount: 0, total: 0, muted: false });
    record.payload.messageId = 'changed';
    for (const copy of [page.items[0], read.notification, delta.upserts[0]]) {
      expect(copy.payload).toEqual({ messageId: 'message' });
    }
    expect(await service.setMuted('alice', true, signal)).toEqual({ muted: true });
    expect(adapter.updatePreferences).toHaveBeenCalledWith('alice', { muted: true }, signal);
  });

  it('returns an empty local inbox when signed out and refuses unowned writes before opening storage', async () => {
    const whenReady = vi.fn();
    TestBed.configureTestingModule({ providers: [
      { provide: LocalNotificationsRepository, useValue: { whenReady } },
      { provide: RouteDelayService, useValue: { waitForRouteDelay: vi.fn().mockResolvedValue(undefined) } }
    ] });
    const local = TestBed.inject(LocalNotificationsService);
    expect(await local.queryPage(' ', { page: 0, pageSize: 10, filters: { bucket: 'new' } }))
      .toEqual({ items: [], total: 0, nextCursor: null, context: { unreadCount: 0, muted: false } });
    expect(await local.sync('', { bucket: 'all', knownItems: [], loadedTail: null, limit: 20 }))
      .toEqual({ upserts: [], removedIds: [], total: 0, unreadCount: 0, muted: false });
    await expect(local.markRead('  ', 'notice')).rejects.toThrow('Notification could not be marked as read.');
    await expect(local.markRead('alice', ' ')).rejects.toThrow('Notification could not be marked as read.');
    await expect(local.updatePreferences(' ', { muted: true })).rejects.toThrow('Notification preferences could not be updated.');
    expect(whenReady).not.toHaveBeenCalled();
  });

  it('publishes the live release only to eligible operators, discarding seed metadata and flushing after append', async () => {
    const users = { whenReady: vi.fn().mockResolvedValue(undefined), queryAvailableDemoUsers: vi.fn(() => [{ id: 'one' }, { id: 'two' }]) };
    const append = vi.fn();
    const flushToIndexedDb = vi.fn().mockResolvedValue(undefined);
    TestBed.configureTestingModule({ providers: [
      { provide: LocalUsersRepository, useValue: users },
      { provide: LocalNotificationsRepository, useValue: { append, flushToIndexedDb } }
    ] });
    const publisher = TestBed.inject(LocalRoleNotificationsService);
    await publisher.publish('release-available', 'release', { releaseVersion: '1.8', demo: 'false' });
    expect(users.queryAvailableDemoUsers).toHaveBeenCalledExactlyOnceWith('operator');
    expect(append.mock.calls[0][0]).toHaveLength(2);
    for (const item of append.mock.calls[0][0]) {
      expect(item.id).toBe('role:release-available:release:' + item.recipientUserId);
      expect(item).toMatchObject({ sourceId: 'release', readAtIso: null, payload: { roleTarget: 'updates', releaseVersion: '1.8' } });
      expect(item.payload).not.toHaveProperty('demo');
      expect(item.payload).not.toHaveProperty('seedVersion');
    }
    expect(flushToIndexedDb.mock.invocationCallOrder[0]).toBeGreaterThan(append.mock.invocationCallOrder[0]);
    await publisher.publish('unconfigured', 'other');
    expect(append).toHaveBeenLastCalledWith([]);
    expect(users.queryAvailableDemoUsers).toHaveBeenCalledOnce();
  });
});
