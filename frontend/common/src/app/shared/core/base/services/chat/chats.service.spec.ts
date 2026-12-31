import { TestBed } from '@platform/testing';
import { environment } from '../../../../../../environments/environment';
import { UserProfileStore } from '../../../../ui/context/stores/profile/user-profile.store';
import type { ChatDTO, ChatMessageDto } from '../../../contracts/chat/chat.interface';
import { LocalUsersRepository } from '../../../local/source/repositories/accounts/users.repository';
import { LocalChatsRepository } from '../../../local/source/repositories/chat/chats.repository';
import { LocalNotificationsRepository } from '../../../local/source/repositories/notifications/notifications.repository';
import { LocalChatsService } from '../../../local/source/services/chat/chats.service';
import { ROUTE_ADAPTERS } from '../../application-services';
import { SessionService } from '../accounts/session.service';
import { RouteDelayService } from '../platform/route-delay.service';
import { ChatsService } from './chats.service';

const chat: ChatDTO = {
  id: 'group', title: 'Group', memberIds: ['alice', ' bob ', 'bob', '', 'missing'],
  avatar: '', lastMessage: '', lastSenderId: '', unread: 2
};
const actor = { id: 'alice', name: 'Alice', initials: 'A', gender: 'woman', images: ['/alice.webp'] };
const query = { page: 0, pageSize: 10 };
const source = environment.activitiesDataSource;

function setup(mode: 'local' | 'http' = 'local') {
  environment.activitiesDataSource = mode;
  const activeUserId = vi.fn(() => 'alice');
  const waitForRouteDelay = vi.fn().mockResolvedValue(undefined);
  const withRequestTimeout = vi.fn((_route: string, operation: Promise<unknown>) => operation);
  const users = {
    queryAllUsers: vi.fn(),
    queryUserById: vi.fn().mockImplementation((id: string) => {
      if (id === actor.id) return actor;
      return id === 'bob' ? { id, name: ' ', initials: ' ', gender: 'man', images: [] } : null;
    })
  };
  const chats = {
    leaveChat: vi.fn(),
    queryChatItemById: vi.fn().mockReturnValue(chat),
    queryActivitiesChatPage: vi.fn(() => ({ items: [chat], total: 3, nextCursor: 'later' })),
    queryChatMessagesPage: vi.fn().mockReturnValue({ items: [
      { id: 'own', mine: true, readBy: [] },
      { id: 'seen', mine: false, readBy: [{ id: 'alice' }] },
      { id: 'new', mine: false, readBy: [{ id: 'bob' }] }
    ] }),
    markChatRead: vi.fn().mockReturnValue({
      reader: actor, messageIds: ['new'], readAtIso: '2026-01-02T03:04:05.000Z', unread: 0
    }),
    appendChatMessage: vi.fn((_record: ChatDTO, message: ChatMessageDto) => message),
    updateChatMessage: vi.fn().mockReturnValue({ id: 'saved' }),
    flushToIndexedDb: vi.fn().mockResolvedValue(undefined)
  };
  const notifications = { markUnreadBySource: vi.fn(), unreadCount: vi.fn(() => 4) };
  const unwatch = vi.fn();
  const http = {
    watchChatEvents: vi.fn().mockResolvedValue(unwatch),
    sendChatCall: vi.fn().mockResolvedValue(undefined),
    sendChatTyping: vi.fn().mockResolvedValue(undefined),
    queryActivitiesChatPage: vi.fn().mockResolvedValue({ items: [], total: 0 })
  };
  TestBed.configureTestingModule({ providers: [
    { provide: LocalChatsRepository, useValue: chats },
    { provide: LocalUsersRepository, useValue: users },
    { provide: LocalNotificationsRepository, useValue: notifications },
    { provide: UserProfileStore, useValue: { activeUserId } },
    { provide: SessionService, useValue: { currentSession: () => null } },
    { provide: RouteDelayService, useValue: { waitForRouteDelay, withRequestTimeout } },
    { provide: ROUTE_ADAPTERS, useValue: {
      reference: (name: string) => name === 'LocalChatsService' ? TestBed.inject(LocalChatsService) : http
    } }
  ] });
  return { service: TestBed.inject(ChatsService), activeUserId, chats, users, notifications, http, unwatch, withRequestTimeout };
}

afterEach(() => {
  environment.activitiesDataSource = source;
  TestBed.resetTestingModule();
});

describe('Chat routing and local conversation state', () => {
  it('keeps sending and displaying legacy conversations without member lists or profile pictures', async () => {
    const {service, users, chats} = setup();
    const previous = {...chat};
    Reflect.deleteProperty(previous, 'memberIds');
    chats.queryChatItemById.mockReturnValueOnce(previous);
    expect(await service.queryChatById('group')).toMatchObject({memberIds: [], members: []});
    const sender = {...actor};
    Reflect.deleteProperty(sender, 'images');
    users.queryUserById.mockReturnValueOnce(sender);
    const sent = await service.sendChatMessage(chat, 'No avatar');
    expect(sent?.senderAvatar).toMatchObject({id: actor.id, initials: actor.initials, imageUrl: null});
  });

  it('hydrates distinct known member profiles on both the feed and direct navigation', async () => {
    const { service, chats, users } = setup();
    const page = await service.queryActivitiesChatPage('alice', query);
    expect(users.queryAllUsers).not.toHaveBeenCalled();
    expect(users.queryUserById.mock.calls.flat()).toEqual(['alice', 'bob', 'missing']);
    expect(page).toMatchObject({ total: 3, nextCursor: 'later' });
    expect(page.items[0]?.members).toEqual([
      { id: 'alice', initials: 'A', name: 'Alice', gender: 'woman', imageUrl: '/alice.webp' },
      { id: 'bob', initials: 'BO', name: 'bob', gender: 'man', imageUrl: '' }
    ]);
    expect(await service.queryChatById('group')).toEqual(page.items[0]);
    chats.queryChatItemById.mockReturnValue(null);
    expect(await service.queryChatById('gone')).toBeNull();
  });

  it('keeps system senders and unnamed legacy profiles in the member list', async () => {
    const { service, users, chats } = setup();
    chats.queryChatItemById.mockReturnValueOnce({ ...chat, memberIds: ['bot', 'old'] });
    users.queryUserById.mockReturnValueOnce({ id: 'bot', gender: 'System' }).mockReturnValueOnce({ id: 'old' });
    expect((await service.queryChatById('group'))?.members).toMatchObject([
      { id: 'bot', name: 'bot', gender: 'system' }, { id: 'old', name: 'old', gender: 'man' }
    ]);
  });

  it('rejects cancelled requests and actor changes before exposing data or changing the old chat', async () => {
    const { service, activeUserId, chats } = setup();
    const request = new AbortController();
    request.abort();
    await expect(service.queryActivitiesChatPage('alice', query, request.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(service.queryActivitiesChatPage('bob', query)).rejects.toThrow('Chat session changed');
    const pending = service.sendChatMessage(chat, 'delayed');
    activeUserId.mockReturnValue('bob');
    await expect(pending).rejects.toThrow('Chat session changed');
    activeUserId.mockReturnValue('');
    await expect(service.markChatRead(chat, ['new'])).rejects.toThrow('Chat session changed');
    expect(chats.queryActivitiesChatPage).not.toHaveBeenCalled();
    expect(chats.queryChatItemById).not.toHaveBeenCalled();
    expect(chats.flushToIndexedDb).not.toHaveBeenCalled();
  });

  it('marks the channel on first load but only newly visible message IDs when paging older history', async () => {
    const { service, notifications, chats, withRequestTimeout } = setup();
    const first = await service.queryChatMessagesPage(chat, query);
    expect(chats.markChatRead).toHaveBeenLastCalledWith(chat, 'alice', ['new'], true);
    expect(notifications.markUnreadBySource).toHaveBeenLastCalledWith('alice', 'chat-message', 'chat', 'group', undefined);
    expect(first).toMatchObject({
      readReceipt: { userId: 'alice', userInitials: 'A', userGender: 'woman', userImageUrl: null, messageIds: ['new'], unread: 0 },
      notificationUnread: 4
    });
    expect(withRequestTimeout).toHaveBeenCalledWith('/activities/chats', expect.any(Promise));
    await service.queryChatMessagesPage(chat, { ...query, cursor: 'older' });
    expect(chats.markChatRead).toHaveBeenLastCalledWith(chat, 'alice', ['new'], false);
    expect(notifications.markUnreadBySource).toHaveBeenLastCalledWith('alice', 'chat-message', 'chat', 'group', ['new']);
    chats.markChatRead.mockReturnValueOnce(null);
    expect(await service.markChatRead(chat, ['seen'])).toBeNull();
    expect(notifications.markUnreadBySource).toHaveBeenCalledTimes(2);
    expect(chats.flushToIndexedDb).toHaveBeenCalledTimes(2);
  });

  it('flushes the chat counters on leave and opens archived messages without read receipts', async () => {
    const { service, chats } = setup();
    chats.leaveChat.mockReturnValueOnce({ chats: 3, chat: { contacts: 2 } }).mockReturnValueOnce({});
    expect(await service.leaveChat(chat.id)).toMatchObject({ chats: 3, chatCounters: { contacts: 2 } });
    expect(chats.leaveChat).toHaveBeenCalledWith('alice', chat.id);
    expect(await service.leaveChat('last')).toMatchObject({ chats: 0 });
    chats.queryChatItemById.mockReturnValueOnce({ ...chat, archivedAtIso: '2026-01-03T02:00:00Z' });
    expect(await service.queryChatMessagesPage(chat, query)).toMatchObject({ readReceipt: null, notificationUnread: 4 });
    expect(chats.markChatRead).not.toHaveBeenCalled();
    expect(chats.flushToIndexedDb).toHaveBeenCalledTimes(2);
  });

  it('persists detached reply and attachment snapshots and ignores empty text-only messages', async () => {
    const { service, chats } = setup();
    expect(await service.sendChatMessage(chat, '  ')).toBeNull();
    const attachment = { id: 'file', title: 'Photo', type: 'image' as const };
    const reply = { id: 'original', sender: 'Bob', text: 'Original' };
    const sent = await service.sendChatMessageWithAttachments(chat, ' ', [attachment], 'retry', reply);
    attachment.title = 'Edited';
    reply.text = 'Changed';
    expect(sent).toMatchObject({
      id: 'retry', clientId: 'retry', mine: true, text: '', sender: 'Alice',
      senderAvatar: { id: 'alice', imageUrl: '/alice.webp' }, readBy: [],
      attachments: [{ title: 'Photo' }], replyTo: { text: 'Original' }
    });
    const text = await service.sendChatMessage(chat, ' Hello ');
    expect(text).toMatchObject({ text: 'Hello', attachments: [], replyTo: null });
    expect(text?.id).toBeTruthy();
    expect(chats.appendChatMessage).toHaveBeenCalledTimes(2);
    expect(chats.flushToIndexedDb).toHaveBeenCalledTimes(2);
  });

  it('saves text and metadata edits, propagating persistence failure to the caller', async () => {
    const { service, chats } = setup();
    expect(await service.updateChatMessage(chat, 'old', { text: '  edit  ' })).toEqual({ id: 'saved' });
    expect(chats.updateChatMessage).toHaveBeenLastCalledWith(chat, 'old', { text: 'edit' });
    chats.flushToIndexedDb.mockRejectedValueOnce(new Error('storage failed'));
    await expect(service.updateChatMessage(chat, 'old', { pinned: true })).rejects.toThrow('storage failed');
    expect(chats.updateChatMessage).toHaveBeenLastCalledWith(chat, 'old', { pinned: true });
  });

  it('fails closed when the sender profile or thread disappears before an action', async () => {
    const { service, chats, users } = setup();
    users.queryUserById.mockReturnValueOnce(null);
    await expect(service.sendChatMessage(chat, 'message')).rejects.toThrow('Chat unavailable');
    chats.queryChatItemById.mockReturnValue(null);
    await expect(service.queryChatMessagesPage(chat, query)).rejects.toThrow('Chat unavailable');
    await expect(service.updateChatMessage(chat, 'old', { deleted: true })).rejects.toThrow('Chat unavailable');
    await expect(service.markChatRead(chat, ['old'])).rejects.toThrow('Chat unavailable');
    expect(chats.flushToIndexedDb).not.toHaveBeenCalled();
  });

  it('keeps demo typing and watches offline and explains why calls require a server', async () => {
    const { service, http } = setup();
    expect(service.chatCallsSupported()).toBe(false);
    const stop = await service.watchChatEvents(chat, vi.fn());
    stop();
    await service.sendChatTyping(chat, true);
    await expect(service.sendChatCall(chat, { action: 'configuration' })).rejects.toThrow('backend-connected');
    expect(http.sendChatCall).not.toHaveBeenCalled();
    expect(http.sendChatTyping).not.toHaveBeenCalled();
    expect(http.watchChatEvents).not.toHaveBeenCalled();
  });

  it('forwards the active chat, cancellation signal and event lifecycle to the remote adapter', async () => {
    const { service, http, unwatch } = setup('http');
    const onEvent = vi.fn();
    const signal = new AbortController().signal;
    expect(service.chatCallsSupported()).toBe(true);
    await service.queryActivitiesChatPage('alice', query, signal);
    const stop = await service.watchChatEvents(chat, onEvent);
    await service.sendChatTyping(chat, false);
    await service.sendChatCall(chat, { action: 'configuration' });
    stop();
    expect(unwatch).toHaveBeenCalledOnce();
    expect(http.queryActivitiesChatPage).toHaveBeenCalledWith('alice', query, signal);
    expect(http.watchChatEvents).toHaveBeenCalledWith(chat, onEvent);
    expect(http.sendChatCall).toHaveBeenCalledWith(chat, { action: 'configuration' });
    expect(http.sendChatTyping).toHaveBeenCalledWith(chat, false);
  });
});
