import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { Observable, of } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteDelayService } from '../../../base/services/platform/route-delay.service';
import { HttpNotificationsService } from './notifications.service';

const notice = { id: 'notice/1', recipientUserId: 'owner', title: 'Message', message: 'Hello',
  createdAtIso: '2026-03-05T05:30:00Z', kind: 'chat-message', category: 'chat', revision: 3 };

function setup() {
  const get = vi.fn(), post = vi.fn(), put = vi.fn();
  const withRequestTimeout = vi.fn((_route: string, operation: Promise<unknown>) => operation);
  TestBed.configureTestingModule({ providers: [
    { provide: HttpClient, useValue: { get, post, put } },
    { provide: RouteDelayService, useValue: { withRequestTimeout } }
  ] });
  return { service: TestBed.inject(HttpNotificationsService), get, post, put, withRequestTimeout };
}

afterEach(() => TestBed.resetTestingModule());

describe('Notification HTTP synchronization', () => {
  it('uses the same validation for an initial page and its delta, keeping cursor, badge and revision semantics', async () => {
    const { get, post, service, withRequestTimeout } = setup();
    const records = [
      { ...notice, id: ' notice/1 ', title: ' Message ', payload: { count: 2, empty: null }, revision: -3,
        senderName: ' Sam ', actionPath: ' /chat ', sourceType: ' chat ', sourceId: ' 18 ', occurrenceCount: 0 },
      { ...notice, id: 'new', kind: '', category: 'unknown', occurrenceCount: 2.5 },
      null, { ...notice, id: '' }, { ...notice, recipientUserId: ' ' }, { ...notice, title: null },
      { ...notice, message: '' }, { ...notice, createdAtIso: '' }
    ];
    get.mockReturnValue(of({ records, nextCursor: ' next ', unreadCount: 3.9, muted: true }));
    const result = await service.queryPage(' owner ', { page: 1, pageSize: 130, cursor: ' before ',
      filters: { bucket: 'new', workspace: 'member' } });
    const [url, { params }] = get.mock.calls[0];
    expect(url).toMatch(/\/notifications$/);
    for (const [key, value] of Object.entries({ limit: '100', workspace: 'member', bucket: 'new', cursor: 'before', userId: 'owner' })) {
      expect(params.get(key)).toBe(value);
    }
    expect(result).toMatchObject({ total: 2, nextCursor: 'next', context: { unreadCount: 3, muted: true }, items: [
      { id: 'notice/1', title: 'Message', revision: 1, occurrenceCount: 1, payload: { count: '2', empty: '' },
        senderName: 'Sam', actionPath: '/chat', sourceType: 'chat', sourceId: '18', readAtIso: null },
      { id: 'new', category: 'app-admin', kind: 'notification', occurrenceCount: 2, payload: null }
    ] });
    post.mockReturnValue(of({ upserts: records, removedIds: [' old ', ''], total: 4.9, unreadCount: -1, muted: false }));
    const delta = await service.sync('owner', { bucket: 'new', workspace: 'member', limit: 150,
      knownItems: [{ id: ' new ', revision: -1 }], loadedTail: { id: ' old ', createdAtIso: ' ' + notice.createdAtIso } });
    expect(post.mock.calls[0][0]).toMatch(/\/notifications\/sync$/);
    expect(post.mock.calls[0][1]).toEqual({ bucket: 'new', workspace: 'member', limit: 100,
      knownItems: [{ id: 'new', revision: 1 }], loadedTail: { id: 'old', createdAtIso: notice.createdAtIso } });
    expect(delta).toEqual({ upserts: result.items, removedIds: ['old'], total: 4, unreadCount: 0, muted: false });
    expect(withRequestTimeout).toHaveBeenCalledTimes(2);
  });

  it('preserves known categories, removes missing optional query parameters and supplies empty delta defaults', async () => {
    const { service, get, post } = setup();
    const categories = ['user', 'chat', 'event', 'event-admin', 'asset', 'app-admin', 'scheduled'];
    get.mockReturnValue(of({ records: categories.map(category => ({ ...notice, id: category, category })) }));
    const page = await service.queryPage(' ', { page: 0, pageSize: 0 });
    expect(page.items.map(item => item.category)).toEqual(categories);
    const { params } = get.mock.calls[0][1];
    expect(params.has('userId')).toBe(false);
    expect(params.has('cursor')).toBe(false);
    expect(params.get('limit')).toBe('20');
    expect(params.get('bucket')).toBe('all');
    post.mockReturnValue(of(null));
    expect(await service.sync('', { bucket: 'all', knownItems: [], loadedTail: null, limit: 0 }))
      .toEqual({ upserts: [], removedIds: [], unreadCount: 0, total: 0, muted: false });
    expect(post.mock.calls[0][1]).toEqual({ workspace: 'all', bucket: 'all', limit: 20, knownItems: [], loadedTail: null });
  });

  it('handles incomplete pages and normalizes older notification metadata before a sync round trip', async () => {
    const { service, get, post } = setup();
    const legacy = { id: notice.id, recipientUserId: notice.recipientUserId, title: notice.title,
      message: notice.message, createdAtIso: notice.createdAtIso };
    get.mockReturnValueOnce(of(null)).mockReturnValueOnce(of({ records: [legacy] }));
    const query = { page: 0, pageSize: 10 };
    expect(await service.queryPage('owner', query))
      .toEqual({ items: [], total: 0, nextCursor: null, context: { unreadCount: 0, muted: false } });
    const page = await service.queryPage('owner', query);
    expect(page.items).toMatchObject([{ ...legacy, category: 'app-admin', kind: 'notification', revision: 1 }]);
    post.mockReturnValue(of({ upserts: [{ ...legacy, revision: 'invalid' }] }));
    const delta = await service.sync('owner', {
      bucket: 'all', knownItems: [{ id: legacy.id, revision: 0 }], loadedTail: null, limit: 10
    });
    expect(post.mock.calls[0][1].knownItems).toEqual([{ id: legacy.id, revision: 1 }]);
    expect(delta.upserts).toEqual(page.items);
  });

  it('requires a valid read result, encodes the notification identifier and retains the activity delta', async () => {
    const { service, post } = setup();
    await expect(service.markRead('owner', '  ')).rejects.toThrow('could not be marked as read');
    expect(post).not.toHaveBeenCalled();
    post.mockReturnValueOnce(of({ notification: { id: 'invalid' } })).mockReturnValueOnce(of({
      notification: { ...notice, readAtIso: notice.createdAtIso }, unreadCount: -3, communityActivityDelta: -1
    }));
    await expect(service.markRead('', 'invalid')).rejects.toThrow('invalid response');
    const result = await service.markRead(' owner ', ' notice/1 ');
    expect(post.mock.calls[1][0]).toMatch(/\/notifications\/notice%2F1\/read$/);
    expect(post.mock.calls[1][2].params.get('userId')).toBe('owner');
    expect(result).toMatchObject({ notification: { ...notice, readAtIso: notice.createdAtIso }, unreadCount: 0, communityActivityDelta: -1 });
  });

  it('uses the server preference and cancels in-flight requests when the caller leaves the workspace', async () => {
    const { service, put } = setup();
    const cancel = vi.fn(), controller = new AbortController();
    put.mockReturnValueOnce(of({ muted: false })).mockReturnValueOnce(new Observable(() => cancel));
    expect(await service.updatePreferences(' owner ', { muted: true })).toEqual({ muted: false });
    expect(put.mock.calls[0][0]).toMatch(/\/notifications\/preferences$/);
    expect(put.mock.calls[0][1]).toEqual({ muted: true });
    expect(put.mock.calls[0][2].params.get('userId')).toBe('owner');
    const pending = service.updatePreferences('', { muted: false }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
  });
});
