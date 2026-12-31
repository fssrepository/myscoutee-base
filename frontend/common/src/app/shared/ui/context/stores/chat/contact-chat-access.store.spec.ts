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
  const service = { blockedPage: vi.fn(), loadChatAccess: vi.fn(), changeChatAccess: vi.fn() };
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
        activeUserProfile: () => !account() ? null : ({ activities: { contactRequestsPending: pending(), blockedCount: 3 } }),
        patchUserActivityCounters: (_actor: string, counters: { contactRequestsPending: number }) =>
          pending.set(counters.contactRequestsPending)
      } }
    ] });
    store = TestBed.inject(ContactChatAccessStore);
    TestBed.tick();
  });
  afterEach(() => TestBed.resetTestingModule());

  it('drops both pages after a profile change and clears the counters on logout', async () => {
    const query = { page: 0, pageSize: 1 };
    service.blockedPage.mockResolvedValue({ items: [{ id: 'alice' }], total: 1 });
    const blocked = store.blockedPage(query);
    const requests = store.incomingPage(query);
    account.set('');
    TestBed.tick();
    expect(await blocked).toEqual({ items: [], total: 0 });
    expect(await requests).toEqual({ items: [], total: 0 });
    expect(await store.blockedPage(query)).toEqual({ items: [], total: 0 });
    expect(store.pendingCount()).toBe(0);
    expect(store.blockedCount()).toBe(0);
  });

  it('shares a pending reload and reports failures only for the initiating profile', async () => {
    service.loadChatAccess.mockRejectedValueOnce(new Error('offline'));
    const first = store.load();
    expect(store.load()).toBe(first);
    await expect(first).rejects.toThrow('offline');
    expect(store.error()).toBe(true);
    service.loadChatAccess.mockRejectedValueOnce(new Error('late'));
    const second = store.load();
    account.set('other');
    await expect(second).rejects.toThrow('late');
    expect(store.error()).toBe(false);
  });

  it('keeps a room decision valid through contact invalidation and sends a message only for a new request', async () => {
    service.loadChatAccess.mockResolvedValue({ ...snapshot, records: [{ ...incoming, groupChatId: 'room' }] });
    await store.load();
    service.changeChatAccess.mockResolvedValue({ ...snapshot, chat: { id: 'room' } });
    const change = store.change(store.incoming()[0], 'alice', 'approve');
    store['invalidateRead']();
    expect(await change).toEqual({ id: 'room' });
    expect(service.changeChatAccess).toHaveBeenCalledWith('alice', 'approve', 2, { groupChatId: 'room' });
    await store.change(undefined, 'bob', 'request', 'Hello');
    expect(service.changeChatAccess).toHaveBeenCalledWith('bob', 'request', undefined, { message: 'Hello' });
  });

  it.each(['leaveResource', 'blockUser'])('keeps the active profile’s list after a late %s', async id => {
    const open = vi.fn(), remove = vi.fn(), refresh = vi.fn();
    const card = { id: 'room', title: 'Title', menuActions: ['leaveResource'], blockTarget: { id: 'peer', name: 'Peer' } };
    const context = { card };
    const leaveChat = vi.fn().mockResolvedValue({});
    service.changeChatAccess.mockResolvedValue(snapshot);
    store.confirmChannelAction({ id, item: { id }, context, sourceEvent: new Event('click') },
      { open } as unknown as DialogStore, { leaveChat }, remove, refresh);
    const dialog = open.mock.calls[0][0];
    expect(dialog.title).toBe(id === 'leaveResource' ? card.title : card.blockTarget.name);
    const finished = dialog.onConfirm();
    account.set('other');
    await finished;
    await dialog.onConfirm();
    expect(leaveChat.mock.calls.length + service.changeChatAccess.mock.calls.length).toBe(1);
    expect(remove).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('ignores requests and channel actions outside the current account', async () => {
    const open = vi.fn();
    const dialogs = { open } as unknown as DialogStore;
    const chats = { leaveChat: vi.fn() };
    const event = { id: 'blockUser', item: { id: 'blockUser' }, sourceEvent: new Event('click') };
    store.confirmChannelAction({ ...event, context: { card: { blockTarget: { id: 'member' } } } }, dialogs, chats, vi.fn(), vi.fn());
    store.confirmDecision({ ...event, context: {} }, dialogs, vi.fn());
    account.set('');
    TestBed.tick();
    store.confirmChannelAction({ ...event, context: {} }, dialogs, chats, vi.fn(), vi.fn());
    expect(open).not.toHaveBeenCalled();
    expect(store.incoming()).toEqual([]);
    await store.load();
    await store.change(undefined, 'alice', 'block');
    expect(service.loadChatAccess).not.toHaveBeenCalled();
    expect(service.changeChatAccess).not.toHaveBeenCalled();
  });

  it('ignores a stale decision and never removes a row from a closed popup', async () => {
    const { items } = await store.incomingPage({ page: 0, pageSize: 1 });
    const open = vi.fn(), remove = vi.fn();
    store.confirmDecision({ id: 'accept', item: { id: 'accept' }, context: { card: items[0] }, sourceEvent: new Event('click') },
      { open } as unknown as DialogStore, remove);
    const confirm = open.mock.calls[0][0].onConfirm;
    store.busy.set(true);
    await confirm();
    store.busy.set(false);
    service.loadChatAccess.mockResolvedValueOnce({ ...snapshot, records: [] });
    await store.load();
    await confirm();
    expect(service.changeChatAccess).not.toHaveBeenCalled();
    await store.load();
    service.changeChatAccess.mockResolvedValue(snapshot);
    await confirm();
    expect(service.changeChatAccess).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
  });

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
