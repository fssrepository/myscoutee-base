import { describe, expect, it, vi } from 'vitest';
import type { NotificationRecord } from '../../entity/notifications/notification.entity';
import templates from '../../../seed/data/role-notifications.json';
import { RoleNotificationPublisher } from './role-notifications.service';

function setup() {
  const whenReady = vi.fn(async () => {});
  const queryAvailableDemoUsers = vi.fn((role: 'operator' | 'admin') =>
    role === 'operator' ? [{ id: 'ops-one' }, { id: 'ops-two' }] : [{ id: 'admin' }]);
  const append = vi.fn((records: readonly NotificationRecord[]) => [...records]);
  const flushToIndexedDb = vi.fn(async () => {});
  class Publisher extends RoleNotificationPublisher {
    protected readonly users = { whenReady, queryAvailableDemoUsers };
    protected readonly notifications = { append, flushToIndexedDb };
    protected readonly templates = [
      ...templates,
      { role: 'admin', kind: 'moderation', title: 'Review', message: 'A new report', category: 'app-admin',
        payload: { roleTarget: 'reports', reportId: '' } }
    ];
  }
  return { publisher: new Publisher(), whenReady, queryAvailableDemoUsers, append, flushToIndexedDb };
}

describe('Role notification delivery', () => {
  it('waits for the local directory and creates one release notice per eligible operator', async () => {
    const { publisher, whenReady, queryAvailableDemoUsers, append, flushToIndexedDb } = setup();
    let ready!: () => void;
    whenReady.mockReturnValueOnce(new Promise<void>(resolve => { ready = resolve; }));
    const parameters = { releaseVersion: '1.2.3', seedVersion: 'old' };
    const published = publisher.publish('release-available', 'build-47', parameters);
    expect(queryAvailableDemoUsers).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    ready();
    await published;
    expect(queryAvailableDemoUsers).toHaveBeenCalledExactlyOnceWith('operator');
    expect(append).toHaveBeenCalledOnce();
    const [records] = append.mock.calls[0];
    expect(records).toHaveLength(2);
    expect(parameters).toEqual({ releaseVersion: '1.2.3', seedVersion: 'old' });
    for (const [index, recipient] of ['ops-one', 'ops-two'].entries()) {
      expect(records[index]).toMatchObject({
        id: 'role:release-available:build-47:' + recipient, recipientUserId: recipient, sourceId: 'build-47',
        readAtIso: null, actionPath: '/operator?notificationTarget=updates',
        payload: { releaseVersion: '1.2.3', roleTarget: 'updates' }
      });
      expect(records[index].payload).not.toHaveProperty('demo');
      expect(records[index].payload).not.toHaveProperty('seedVersion');
    }
    expect(append).toHaveBeenCalledBefore(flushToIndexedDb);
    expect(flushToIndexedDb).toHaveBeenCalledOnce();
  });

  it('uses the administrator directory for a moderation template and reports failed persistence', async () => {
    const { publisher, queryAvailableDemoUsers, append, flushToIndexedDb } = setup();
    flushToIndexedDb.mockRejectedValueOnce(new Error('Storage unavailable'));
    await expect(publisher.publish('moderation', 'report-1', { reportId: '1' })).rejects.toThrow('Storage unavailable');
    expect(queryAvailableDemoUsers).toHaveBeenCalledExactlyOnceWith('admin');
    expect(append).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({
      recipientUserId: 'admin', sourceId: 'report-1', kind: 'moderation',
      payload: { roleTarget: 'reports', reportId: '1' }
    })]);
  });

  it('propagates a directory error before writing any partial notifications', async () => {
    const { publisher, whenReady, append, flushToIndexedDb } = setup();
    whenReady.mockRejectedValueOnce(new Error('Directory offline'));
    await expect(publisher.publish('release-available', 'build-47')).rejects.toThrow('Directory offline');
    expect(append).not.toHaveBeenCalled();
    expect(flushToIndexedDb).not.toHaveBeenCalled();
  });
});
