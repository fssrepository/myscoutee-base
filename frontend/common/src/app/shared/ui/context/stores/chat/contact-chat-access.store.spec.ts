import type { DialogStore } from '@fssrepository/myscoutee-components';
import { signal } from '@platform/runtime';
import { TestBed } from '@platform/testing';
import { vi } from 'vitest';
import { ACTIVE_PROFILE } from '../../../../core/base/application-services';
import { ContactsService } from '../../../../core/base/services/accounts/contacts.service';
import type { ContactChatAccessSnapshot } from '../../../../core/contracts/accounts/contact.interface';
import { ContactChatAccessStore } from './contact-chat-access.store';

describe('incoming chat request state', () => {
  const account = signal('member');
  const pending = signal(1);
  const service = { loadChatAccess: vi.fn(), changeChatAccess: vi.fn() };
  const incoming = { id: 'pair', requestedBy: 'alice', contact: { userId: 'alice', name: 'Alice' }, status: 'pending', version: 2 };
  const snapshot = { pendingCount: 1, contacts: [], records: [incoming,
    { ...incoming, requestedBy: 'member' }, { ...incoming, status: 'rejected' }, { ...incoming, status: 'approved' }] };
  let store: ContactChatAccessStore;
  beforeEach(() => {
    account.set('member');
    pending.set(1);
    service.loadChatAccess.mockReset().mockResolvedValue(snapshot);
    service.changeChatAccess.mockReset();
    TestBed.configureTestingModule({ providers: [
      { provide: ContactsService, useValue: service },
      { provide: ACTIVE_PROFILE, useValue: {
        activeUserId: account,
        activeUserProfile: () => ({ activities: { contactRequestsPending: pending(), blockedCount: 3 } }),
        patchUserActivityCounters: (_actor: string, counters: { contactRequestsPending: number }) =>
          pending.set(counters.contactRequestsPending)
      } }
    ] });
    store = TestBed.inject(ContactChatAccessStore);
    TestBed.tick();
  });
  afterEach(() => TestBed.resetTestingModule());

  it('shows the count before loading, shares a read and reuses the decision snapshot including zero', async () => {
    expect(store.pendingCount()).toBe(1);
    expect(store.blockedCount()).toBe(3);
    expect(service.loadChatAccess).not.toHaveBeenCalled();
    const load = store.ensureLoaded();
    expect(store.ensureLoaded()).toBe(load);
    await load;
    await store.ensureLoaded();
    expect(store.incoming()).toEqual([incoming]);
    service.changeChatAccess.mockResolvedValue({ pendingCount: 0, contacts: [], records: [] });
    await store.change(store.incoming()[0], 'alice', 'approve');
    expect(service.changeChatAccess).toHaveBeenCalledWith('alice', 'approve', 2, undefined);
    await store.ensureLoaded();
    expect(store.incoming()).toEqual([]);
    expect(store.pendingCount()).toBe(0);
    expect(service.loadChatAccess).toHaveBeenCalledTimes(1);
  });

  it.each([['accept', 'approve'], ['remove', 'reject']])('confirms %s and removes only the decided row', async (id, action) => {
    store.requestsOpen.set(true);
    const page = await store.incomingPage({ page: 0, pageSize: 10 });
    const open = vi.fn();
    const remove = vi.fn();
    const context = { card: page.items[0] };
    store.confirmDecision({ id, item: { id, context }, context, sourceEvent: new Event('click') },
      { open } as unknown as DialogStore, remove);
    expect(open).toHaveBeenCalledOnce();
    expect(service.changeChatAccess).not.toHaveBeenCalled();
    const confirm = open.mock.calls[0][0].onConfirm;
    service.changeChatAccess.mockRejectedValueOnce(new Error('retry'));
    await expect(confirm()).rejects.toThrow('retry');
    expect(remove).not.toHaveBeenCalled();
    expect(store.pendingCount()).toBe(1);
    service.changeChatAccess.mockResolvedValue({ pendingCount: 0, contacts: [], records: [] });
    await confirm();
    expect(service.changeChatAccess).toHaveBeenLastCalledWith('alice', action, 2, undefined);
    expect(remove).toHaveBeenCalledExactlyOnceWith('chat-request:pair', undefined);
    expect(store.incomingControl()).toMatchObject({ palette: 'violet', counter: null });
    expect(store.blockedControl().palette).toBe('red');
    expect(service.loadChatAccess).toHaveBeenCalledOnce();
  });

  it('lists only incoming pending requests regardless of the room type', async () => {
    service.loadChatAccess.mockResolvedValue({
      pendingCount: 2, contacts: [], records: [
        incoming, { ...incoming, id: 'group', groupChatId: 'room' },
        { ...incoming, id: 'outgoing', requestedBy: 'member' },
        { ...incoming, id: 'joined', status: 'approved' },
        { ...incoming, id: 'declined', status: 'rejected' }
      ]
    });
    const page = await store.incomingPage({ page: 0, pageSize: 10 });
    expect(page.items.map(row => row.id)).toEqual(['pair', 'group']);
    expect(page.total).toBe(store.pendingCount());
  });

  it('paginates the current snapshot and honors cancellation before a load', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(store.incomingPage({ page: 0, pageSize: 1 }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(service.loadChatAccess).not.toHaveBeenCalled();
    service.loadChatAccess.mockResolvedValue({ ...snapshot, records: [
      incoming, { ...incoming, id: 'other', requestedBy: 'bob', contact: { userId: 'bob' } }
    ] });
    const first = await store.incomingPage({ page: 0, pageSize: 1 });
    expect(first.nextCursor).toBe('1');
    const second = await store.incomingPage({ page: 1, pageSize: 10, cursor: first.nextCursor });
    expect(second.items.map(row => row.request.id)).toEqual(['other']);
    expect(second.nextCursor).toBeNull();
    expect(service.loadChatAccess).toHaveBeenCalledOnce();
  });

  it('keeps the row on a failed decision and reloads after a realtime change', async () => {
    await store.ensureLoaded();
    service.changeChatAccess.mockRejectedValueOnce(new Error('retry'));
    await expect(store.change(store.incoming()[0], 'alice', 'reject')).rejects.toThrow('retry');
    expect(store.incoming()).toEqual([incoming]);
    expect(store.pendingCount()).toBe(1);
    expect(store.busy()).toBe(false);
    pending.set(2);
    await store.ensureLoaded();
    expect(service.loadChatAccess).toHaveBeenCalledTimes(2);
  });

  it('uses the new pending count when a decision arrives during the first page read', async () => {
    service.loadChatAccess.mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({ pendingCount: 0, contacts: [], records: [] });
    const page = store.incomingPage({ page: 0, pageSize: 20 });
    pending.set(0);
    expect(await page).toMatchObject({ items: [], total: 0 });
    expect(store.pendingCount()).toBe(0);
    expect(service.loadChatAccess).toHaveBeenCalledTimes(2);
  });

  it('discards a late response for a previous account', async () => {
    let finish!: (value: ContactChatAccessSnapshot) => void;
    service.loadChatAccess.mockReturnValueOnce(new Promise(resolve => finish = resolve));
    const load = store.ensureLoaded();
    account.set('other');
    TestBed.tick();
    finish({ pendingCount: 99, contacts: [], records: [] });
    await load;
    expect(store.pendingCount()).toBe(1);
    await store.ensureLoaded();
    expect(service.loadChatAccess).toHaveBeenCalledTimes(2);
  });
});
