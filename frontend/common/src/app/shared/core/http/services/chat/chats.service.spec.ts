import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { EMPTY, of, Observable, throwError } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_PROFILE } from '../../../base/application-services';
import { SessionService } from '../../../base/services/accounts/session.service';
import { HttpChatsService } from './chats.service';
import { RANDOM_ROOM_WELCOME_MESSAGE, type ChatDTO, type ChatMessageMutation } from '../../../contracts/chat/chat.interface';

const chat: ChatDTO = { id: 'group/id', title: 'Group', avatar: '', lastSenderId: '', lastMessage: '', memberIds: ['me'], unread: 0 };
const sentAtIso = '2026-03-04T10:00:00Z';
const message = { id: 'm1', senderId: 'me', senderName: 'Alex Lee', text: 'Hello', sentAtIso };

function setup() {
  const profile = { activeUserId: vi.fn(() => 'me'), getUserProfile: vi.fn() };
  const session = { currentSession: vi.fn(), currentSessionId: vi.fn(() => 'session'), getAccessToken: vi.fn() };
  const get = vi.fn(), post = vi.fn();
  TestBed.configureTestingModule({ providers: [
    { provide: ACTIVE_PROFILE, useValue: profile }, { provide: SessionService, useValue: session },
    { provide: HttpClient, useValue: { get, post } }
  ] });
  return { service: TestBed.inject(HttpChatsService), get, post, session, profile };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Shared chat HTTP responses', () => {
  it('leaves the selected room with its counters and rejects an empty response', async () => {
    const { service, post } = setup();
    post.mockReturnValueOnce(of({ chats: 4, chatCounters: { contacts: 2.7 } })).mockReturnValueOnce(EMPTY);
    expect(await service.leaveChat('group/id')).toMatchObject({ chats: 4, chatCounters: { contacts: 2 } });
    expect(post).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/activities\/chats\/group%2Fid\/leave$/), {}, expect.anything());
    await expect(service.leaveChat('gone')).rejects.toThrow('Chat unavailable');
  });

  it('omits a non-finite chat badge count without dropping the returned conversations', async () => {
    const {service, get} = setup();
    get.mockReturnValueOnce(of({items: [chat], total: 1, chats: 'Infinity'}));
    const page = await service.queryActivitiesChatPage('me', {page: 0, pageSize: 10});
    expect(page.items.map(row => row.id)).toEqual([chat.id]);
    expect(page).not.toHaveProperty('chats');
  });

  it('resolves the active member and keeps the default chat fields and counters', async () => {
    const profile = { activeUserId: () => 'me', getUserProfile: vi.fn(() => null) };
    const get = vi.fn(() => of({
      items: [{ id: 'group', memberIds: ['me'], unread: -1, metrics: { pendingTotal: 2 } }],
      total: 1, chatCounters: { contacts: 3.9, event: 2, supportCases: { pending: -1 } }
    }));
    TestBed.configureTestingModule({ providers: [
      { provide: ACTIVE_PROFILE, useValue: profile }, { provide: SessionService, useValue: {} },
      { provide: HttpClient, useValue: { get } }
    ] });
    const service = TestBed.inject(HttpChatsService);
    const page = await service.queryActivitiesChatPage('me', { page: 0, pageSize: 10 });
    expect(profile.getUserProfile).toHaveBeenCalledWith('me');
    expect(page.items[0]).toMatchObject({ id: 'group', unread: 0, ownerUserId: 'me' });
    expect(page.items[0]).not.toHaveProperty('metrics');
    expect(page.chatCounters).toMatchObject({ contacts: 3, supportCases: { pending: 0 } });
    expect(page.chatCounters).not.toHaveProperty('event');
  });
});

describe('Chat feed, header and thread requests', () => {
  it('sends combined chat contexts in one page request', async () => {
    const { get, service } = setup();
    get.mockReturnValue(of({ items: [], total: 0 }));
    await service.queryActivitiesChatPage('me', {
      page: 0, pageSize: 5, filters: { chatContextFilter: ['contacts', 'appSupport'] }
    });
    expect(get).toHaveBeenCalledOnce();
    expect(get.mock.calls[0][1].params.get('contextFilter')).toBe('contacts,appSupport');
  });

  it('passes page filters to the server and drops duplicate or empty chat identifiers', async () => {
    const { get, profile, service } = setup();
    profile.getUserProfile.mockImplementation((id: string) => id === 'me'
      ? { id, name: 'Alex Lee', gender: 'female', images: ['', '/profile.jpg'] } : null);
    const first = { ...chat, id: ' one ', distanceKm: 1.125, memberIds: ['me', ' me ', 'missing'], revision: 0,
      supportCase: { status: ' PICKED ', assignee: { userId: ' operator ', name: ' Morgan ', initials: ' M ' } } };
    get.mockReturnValue(of({ items: [first, { id: 'one', title: 'Duplicate' }, { id: '' }], total: 7.5,
      nextCursor: ' next ', chats: -1, chatCounters: { contacts: 3.2, supportCases: { picked: 1, all: 2 } } }));
    const result = await service.queryActivitiesChatPage(' me ', {
      page: 1, pageSize: 5.7, direction: 'desc', sort: 'name', cursor: 'after', rangeStart: '2026-01-01', rangeEnd: '2026-03-31',
      filters: { secondaryFilter: 'past', chatContextFilter: 'cases', adminServiceOnly: true, supportCaseFilter: 'picked' }
    });
    const [url, { params }] = get.mock.calls[0];
    expect(url).toMatch(/\/activities\/chats\/page$/);
    for (const [key, value] of Object.entries({ userId: 'me', limit: '5', cursor: 'after', sort: 'name', sortDirection: 'desc',
      rangeStartIso: '2026-01-01', rangeEndIso: '2026-03-31', adminServiceOnly: 'true', secondaryFilter: 'past',
      contextFilter: 'cases', supportCaseFilter: 'picked' })) expect(params.get(key)).toBe(value);
    expect(result).toMatchObject({ total: 7, nextCursor: 'next', chats: 0, chatCounters: { contacts: 3, supportCases: { picked: 1 } } });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ id: 'one', title: 'Group', ownerUserId: 'me', distanceMetersExact: 1125, revision: 1,
      members: [{ id: 'me', name: 'Alex Lee', initials: 'AL', gender: 'woman', imageUrl: '/profile.jpg' }],
      supportCase: { status: 'picked', assignee: { userId: 'operator', name: 'Morgan', initials: 'M' } } });
    expect(profile.getUserProfile.mock.calls).toEqual([['me'], ['missing']]);
  });

  it('requests recent conversations by default and isolates empty counters across consecutive pages', async () => {
    const { get, service } = setup();
    get.mockReturnValue(of({ items: [{ id: ' feed ', title: ' Header ' }] }));
    const first = await service.queryActivitiesChatPage('me', { page: 0, pageSize: 10 });
    expect(get.mock.calls[0][1].params.get('secondaryFilter')).toBe('recent');
    expect(first.items).toMatchObject([{ id: 'feed', title: 'Header', memberIds: [] }]);
    expect(first).toMatchObject({ chats: 0, chatCounters: { contacts: 0, supportCases: { pending: 0 } } });
    const next = await service.queryActivitiesChatPage('me', { page: 1, pageSize: 10 });
    expect(next.chatCounters).toEqual(first.chatCounters);
    expect(next.chatCounters?.supportCases).not.toBe(first.chatCounters?.supportCases);
  });

  it('distinguishes an empty or failed feed from an aborted request and releases the subscription', async () => {
    const { get, service } = setup();
    const query = { page: 0, pageSize: 10 };
    const empty = { items: [], total: 0, nextCursor: null };
    expect(await service.queryActivitiesChatPage(' ', query)).toEqual(empty);
    expect(get).not.toHaveBeenCalled();
    get.mockReturnValueOnce(throwError(() => new Error('offline')));
    expect(await service.queryActivitiesChatPage('me', query)).toEqual(empty);
    const stopped = vi.fn(), controller = new AbortController();
    get.mockReturnValueOnce(new Observable(() => stopped));
    const pending = service.queryActivitiesChatPage('me', query, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(stopped).toHaveBeenCalledOnce();
  });

  it('releases the chat list with an empty page when the HTTP stream closes before a response', async () => {
    const { get, service } = setup();
    get.mockReturnValueOnce(EMPTY);
    const page = service.queryActivitiesChatPage('me', { page: 0, pageSize: 10 });
    const nextTask = new Promise(resolve => setTimeout(() => resolve('request still pending'), 0));
    await expect(Promise.race([page, nextTask])).resolves.toMatchObject({ items: [], total: 0, nextCursor: null });
    expect(get).toHaveBeenCalledOnce();
  });

  it('scopes contact creation and member updates to the active user and rejects missing command results', async () => {
    const { service, get, post, profile } = setup();
    const sam = { id: 'sam', name: ' Sam ', imageUrl: ' ', gender: 'man', initials: 'S' };
    post.mockReturnValueOnce(of({ ...chat, members: [sam] })).mockReturnValueOnce(of(chat)).mockReturnValueOnce(of(null));
    const created = await service.ensureContactChat('sam');
    expect(created.members).toEqual([{ ...sam, name: 'Sam', imageUrl: null }]);
    expect(profile.getUserProfile).not.toHaveBeenCalled();
    expect(post.mock.calls[0][0]).toMatch(/\/chats\/contact$/);
    expect(post.mock.calls[0][1]).toEqual({ targetUserId: 'sam' });
    expect(post.mock.calls[0][2].params.get('userId')).toBe('me');
    await service.addContactChatMembers(chat.id, ['sam']);
    expect(post.mock.calls[1][0]).toMatch(/\/chats\/group%2Fid\/members$/);
    expect(post.mock.calls[1][1]).toEqual({ userIds: ['sam'] });
    await expect(service.ensureContactChat('gone')).rejects.toThrow('Chat unavailable');
    get.mockReturnValueOnce(of({ ...chat, distanceMetersExact: 542.7 })).mockReturnValueOnce(of(null));
    expect(await service.queryChatById(' group/id ')).toMatchObject({ id: chat.id, distanceMetersExact: 542 });
    expect(get.mock.calls[0][0]).toMatch(/\/by-id\/group%2Fid$/);
    expect(await service.queryChatById('missing')).toBeNull();
    profile.activeUserId.mockReturnValue('');
    expect(await service.queryChatById(chat.id)).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('normalizes header revisions and counters without requesting a missing thread', async () => {
    const { get, service } = setup();
    expect(await service.syncChatHeader(' ', 4)).toMatchObject({ revision: 1, changed: false, unread: 0 });
    expect(get).not.toHaveBeenCalled();
    get.mockReturnValue(of({ revision: 6.7, changed: true, unread: -2, dateIso: ' ', lastMessage: 'New',
      lastSenderId: ' sam ', chats: 5.3, ownerStatus: 'A', chatCounters: { all: 6, contacts: -2 } }));
    const result = await service.syncChatHeader(chat.id, -4);
    expect(get.mock.calls[0][1].params.get('knownRevision')).toBe('1');
    expect(result).toMatchObject({ revision: 6, changed: true, unread: 0, lastSenderId: 'sam', lastMessage: 'New',
      dateIso: null, ownerStatus: 'A', chats: 5, chatCounters: { all: 6, contacts: 0 } });
  });

  it('keeps the active sender name and photo without an id for opening a profile', async () => {
    const { service, get } = setup();
    get.mockReturnValue(of({ items: [{ ...message, senderId: '', senderName: 'Sam', senderImageUrl: 'assets/avatar.png' }], total: 1 }));
    const result = await service.queryChatMessagesPage(chat, { page: 0, pageSize: 10 });
    expect(result.items[0]).toMatchObject({ sender: 'Sam', senderAvatar: { id: '', imageUrl: 'assets/avatar.png' } });
  });

  it('keeps hidden senders anonymous without losing the text or restoring a cached avatar', async () => {
    const { service, get } = setup();
    get.mockReturnValue(of({ items: [{ ...message, senderHidden: true, senderId: '', senderName: '', senderImageUrl: '' }], total: 1 }));
    const result = await service.queryChatMessagesPage(chat, { page: 0, pageSize: 10 });
    expect(result.items[0]).toMatchObject({ sender: '', text: 'Hello', senderAvatar: { id: '', initials: '' } });
    expect(result.items[0].senderAvatar.imageUrl).toBeFalsy();
  });

  it('orders a thread newest first, resolves sender and read receipts and strips deleted content', async () => {
    const { service, get } = setup();
    const attachment = { id: ' a ', type: 'image', title: ' Picture ', entityId: ' file ', status: ' AVAILABLE ',
      url: '/media/a.jpg', sizeBytes: 15.9, previewUrl: 'media/a.jpg', description: ' Photo ', mimeType: ' image/jpeg ' };
    const normal = { ...message, senderGender: 'F', readBy: [{ id: 'me' }, { id: ' sam ', gender: 'DU' }],
      pinnedAtIso: sentAtIso, editedAtIso: sentAtIso, attachments: [attachment],
      reactions: [{ userGender: 'W', emoji: '👍' }], replyTo: { id: 'reply', text: 'Hello' } };
    get.mockReturnValue(of({ items: [normal, { ...normal, id: 'm2', deletedAtIso: sentAtIso, deletedByUserId: 'moderator' }],
      total: 4.9, nextCursor: ' older ', notificationUnread: -4,
      read: { userId: ' me ', userGender: 'system', readAtIso: sentAtIso, messageIds: [' m1 ', ''], unread: 3.2 } }));
    const result = await service.queryChatMessagesPage(chat, { page: 1, pageSize: 2, cursor: 'prior', filters: { targetMessageId: ' m1 ' } });
    const { params } = get.mock.calls[0][1];
    expect(params.get('cursor')).toBe('prior');
    expect(params.get('targetMessageId')).toBe('m1');
    expect(result).toMatchObject({ total: 4, nextCursor: 'older', notificationUnread: 0,
      readReceipt: { userId: 'me', userGender: 'system', messageIds: ['m1'], unread: 3 } });
    expect(result.items[0]).toMatchObject({ id: 'm2', text: '', deletedByUserId: 'moderator', readBy: [], reactions: [],
      attachments: [], pinnedAtIso: null, editedAtIso: null, replyTo: null });
    expect(result.items[1]).toMatchObject({ id: 'm1', mine: true, senderAvatar: { gender: 'woman', initials: 'AL' },
      readBy: [{ id: 'sam', gender: 'deleted' }], reactions: [{ userGender: 'woman' }],
      attachments: [{ id: 'a', title: 'Picture', status: 'available', entityId: 'file', url: expect.stringMatching(/\/media\/a.jpg$/),
        sizeBytes: 15, mimeType: 'image/jpeg', description: 'Photo' }] });
  });

  it('pages legacy arrays locally, preserving fallback identifiers and canonical system welcomes', async () => {
    const { service, get } = setup();
    get.mockReturnValue(of([
      { clientId: 'random-room-welcome', text: 'Old', sentAtIso: '2026-03-05T05:30:00Z' },
      { id: 'system:tournament-room-welcome', text: 'Tournament', sentAtIso },
      { senderAvatar: { id: 'sam', gender: 'W' }, text: 'Photo', sentAtIso: '2026-03-03T00:00:00Z',
        attachments: [{ id: 'a', type: 'image', title: 'Picture' }] }
    ]));
    const recent = await service.queryChatMessagesPage(chat, { page: 0, pageSize: 2 });
    expect(recent).toMatchObject({ total: 3, nextCursor: '2', items: [
      { id: 'client:random-room-welcome', sender: 'MyScoutee System', text: RANDOM_ROOM_WELCOME_MESSAGE },
      { senderAvatar: { gender: 'system', imageUrl: null }, text: 'Tournament' }
    ] });
    const older = await service.queryChatMessagesPage(chat, { page: 0, pageSize: 2, cursor: recent.nextCursor });
    expect(older.nextCursor).toBeNull();
    expect(older.items[0]).toMatchObject({ id: expect.stringMatching(/^http-message:/), sender: 'sam', mine: false });
    expect(await service.queryChatMessagesPage(chat, { page: 1, pageSize: 2 })).toEqual(older);
  });
});

function liveChat(autoOpen = true) {
  const api = setup();
  const sockets: TestSocket[] = [];
  class TestSocket {
    static readonly OPEN = 1;
    static readonly CONNECTING = 0;
    readyState = TestSocket.CONNECTING;
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number }) => void;
    readonly sent: unknown[] = [];
    constructor(readonly url: string) {
      sockets.push(this);
      if (autoOpen) queueMicrotask(() => this.open());
    }
    open() { this.readyState = TestSocket.OPEN; this.onopen?.(); }
    send(text: string) { this.sent.push(JSON.parse(text)); }
    receive(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
    close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  }
  vi.stubGlobal('WebSocket', TestSocket);
  return { ...api, sockets };
}

describe('Live chat events and delivery', () => {
  it('shares one transport across listeners and isolates message callbacks from typing, calls and malformed events', async () => {
    const { service, sockets, session } = liveChat();
    session.currentSession.mockReturnValue({ kind: 'demo', sessionId: 'demo-session' });
    const onEvent = vi.fn(), onMessage = vi.fn();
    const [stopEvents, stopMessages] = await Promise.all([
      service.watchChatEvents(chat, onEvent), service.watchChatMessages(chat, onMessage)
    ]);
    expect(sockets).toHaveLength(1);
    const socket = sockets[0];
    const url = new URL(socket.url);
    expect(url.searchParams.get('chatId')).toBe(chat.id);
    expect(url.searchParams.get('userId')).toBe('me');
    expect(url.searchParams.get('sessionKind')).toBe('demo');
    expect(url.searchParams.get('sessionId')).toBe('demo-session');
    socket.onmessage!(new MessageEvent('message'));
    socket.onmessage!({ data: 'not json' });
    socket.receive({ type: 'typing' });
    socket.receive({ type: 'typing', typing: { userId: ' sam ', userGender: 'female', userName: ' Sam ', typing: true } });
    socket.receive({ type: 'call', kind: 'availability', available: true });
    socket.receive(message);
    socket.receive({ type: 'message', message: { ...message, id: 'm2' } });
    expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(['typing', 'call', 'message', 'message']);
    expect(onEvent.mock.calls[0][0]).toMatchObject({ chatId: chat.id, typing: { userId: 'sam', userName: 'Sam', userGender: 'woman', typing: true } });
    expect(onEvent.mock.calls[1][0].call).toMatchObject({ kind: 'availability', available: true });
    expect(onMessage.mock.calls.map(([item]) => item.id)).toEqual(['m1', 'm2']);
    stopEvents();
    await service.sendChatTyping(chat, true);
    await service.sendChatCall(chat, { action: 'configuration' });
    expect(socket.sent).toEqual([{ type: 'typing', typing: true }, { type: 'call', call: { action: 'configuration' } }]);
    stopMessages();
    expect(socket.readyState).toBe(3);
    expect(onEvent).toHaveBeenCalledTimes(4);
  });

  it('does not open a live chat for a missing authenticated session token or an empty operation', async () => {
    const { service, sockets, session } = liveChat();
    session.currentSession.mockReturnValue({ kind: 'authenticated' });
    session.getAccessToken.mockResolvedValue(null);
    expect(await service.sendChatMessage(chat, '   ')).toBeNull();
    expect(await service.updateChatMessage(chat, 'm1', {})).toBeNull();
    expect(await service.markChatRead(chat, ['  '])).toBeNull();
    expect(session.getAccessToken).not.toHaveBeenCalled();
    await expect(service.sendChatCall(chat, { action: 'configuration' })).rejects.toThrow('signaling is unavailable');
    expect(await service.sendChatMessage(chat, 'Hello')).toBeNull();
    expect(sockets).toHaveLength(0);
  });

  it('keeps an attachment reply pending through unsubscribe until its own acknowledgement arrives', async () => {
    const { service, sockets } = liveChat();
    const stop = await service.watchChatEvents(chat, vi.fn());
    const socket = sockets[0];
    const pending = service.sendChatMessageWithAttachments(chat, '  ',
      [{ id: ' a ', type: 'image', title: ' Photo ', sizeBytes: 150 }], ' client-1 ', { id: ' prev ', sender: ' Sam ', text: ' Hi ' });
    await Promise.resolve();
    expect(socket.sent).toMatchObject([{ type: 'message', clientId: 'client-1', text: '',
      attachments: [{ id: 'a', title: 'Photo', type: 'image', sizeBytes: 150 }], replyTo: { id: 'prev', sender: 'Sam', text: 'Hi' } }]);
    stop();
    socket.receive({ type: 'ack', clientId: 'different' });
    expect(socket.readyState).toBe(1);
    socket.receive({ type: 'ack', message: { ...message, clientId: 'client-1' } });
    await expect(pending).resolves.toMatchObject({ id: message.id, clientId: 'client-1', mine: true });
    expect(socket.readyState).toBe(3);
  });

  const edits: [string, ChatMessageMutation, object][] = [
    ['edit', { text: ' New ' }, { text: 'New' }],
    ['delete', { deleted: true }, {}],
    ['pin', { pinned: false }, { pinned: false }],
    ['reaction', { reactionEmoji: null }, { emoji: '' }],
    ['attachments', { attachments: [{ id: 'x', type: 'link', title: ' Link ' }] }, { attachments: [{ id: 'x', title: 'Link' }] }]
  ];
  it.each(edits)('sends a %s mutation and matches the corresponding message update', async (type, mutation, payload) => {
    const { service, sockets } = liveChat();
    const stop = await service.watchChatEvents(chat, vi.fn());
    const pending = service.updateChatMessage(chat, ' m1 ', mutation);
    await Promise.resolve();
    expect(sockets[0].sent).toMatchObject([{ type, messageId: 'm1', ...payload }]);
    sockets[0].receive({ type: 'message', message: { ...message, id: 'another' } });
    sockets[0].receive({ type: 'message', message: { ...message, text: 'Confirmed' } });
    await expect(pending).resolves.toMatchObject({ id: 'm1', text: 'Confirmed' });
    stop();
  });

  it('handles two simultaneous receipt requests independently when user and thread IDs are padded', async () => {
    const { service, sockets } = liveChat();
    const padded = { ...chat, id: ' ' + chat.id + ' ' };
    const stop = await service.watchChatEvents(padded, vi.fn());
    const first = service.markChatRead(padded, [' first ', '  ']);
    const second = service.markChatRead(padded, [' second ']);
    await Promise.resolve();
    const socket = sockets[0];
    expect(socket.sent).toEqual([{ type: 'read', messageIds: ['first'] }, { type: 'read', messageIds: ['second'] }]);
    const receipt = (id: string) => socket.receive({ type: 'read', chatId: padded.id,
      read: { userId: ' me ', messageIds: [' ' + id + ' '] } });
    receipt('second');
    await expect(second).resolves.toMatchObject({ userId: 'me', messageIds: ['second'] });
    stop();
    expect(socket.readyState).toBe(1);
    receipt('first');
    await expect(first).resolves.toMatchObject({ userId: 'me', messageIds: ['first'] });
    expect(socket.readyState).toBe(3);
  });

  it('completes read operations only for matching messages of the active user and thread', async () => {
    const { service, sockets } = liveChat();
    const stop = await service.watchChatEvents(chat, vi.fn());
    const pending = service.markChatRead(chat, [' m1 ', ' ', 'm2']);
    await Promise.resolve();
    const socket = sockets[0];
    expect(socket.sent).toEqual([{ type: 'read', messageIds: ['m1', 'm2'] }]);
    const read = { userId: 'me', messageIds: ['m1'], unread: 10 };
    socket.receive({ type: 'read', read: { ...read, userId: 'sam' } });
    socket.receive({ type: 'read', chatId: 'other', read });
    socket.receive({ type: 'read', read: { ...read, messageIds: ['another'] } });
    socket.receive({ type: 'read', read: { ...read, messageIds: [] } });
    socket.receive({ type: 'read', read: { ...read, messageIds: [' m2 ', ''], unread: -1 } });
    await expect(pending).resolves.toMatchObject({ userId: 'me', messageIds: ['m2'], unread: 0 });
    stop();
  });

  it.each(['timeout', 'disconnect', 'error'])('releases pending deliveries on %s and allows cleanup', async reason => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, sockets } = liveChat();
    const stop = await service.watchChatEvents(chat, vi.fn());
    const pending = Promise.all([service.sendChatMessage(chat, 'Hello', 'outgoing'),
      service.updateChatMessage(chat, 'm1', { pinned: true }), service.markChatRead(chat, ['m2'])]);
    await Promise.resolve();
    if (reason === 'disconnect') sockets[0].close(1008);
    else if (reason === 'error') sockets[0].receive({ type: 'error', clientId: 'outgoing', messageId: 'm1', error: 'Rejected' });
    stop();
    if (reason !== 'disconnect') {
      expect(sockets[0].readyState).toBe(1);
      vi.advanceTimersByTime(3000);
    }
    await expect(pending).resolves.toEqual([null, null, null]);
    expect(sockets[0].readyState).toBe(3);
    expect(sockets).toHaveLength(1);
  });

  it.each([1003, 1008, 1006])('only reconnects retryable closures while subscribed, code %s', async code => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, sockets } = liveChat();
    const listener = vi.fn();
    const stop = await service.watchChatEvents(chat, listener);
    sockets[0].close(code);
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'disconnected', chatId: chat.id });
    await vi.advanceTimersByTimeAsync(749);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    if (code === 1006) {
      expect(sockets).toHaveLength(2);
      expect(listener).toHaveBeenLastCalledWith({ type: 'reconnected', chatId: chat.id });
      sockets[1].close(1006);
    } else {
      expect(sockets).toHaveLength(1);
    }
    stop();
    const count = sockets.length;
    await vi.advanceTimersByTimeAsync(8000);
    expect(sockets).toHaveLength(count);
  });
});

describe('Chat compatibility and delivery recovery', () => {
  it('uses explicit server participant snapshots even when the profile store has a different display name', async () => {
    const { get, profile, service } = setup();
    const members = [{ id: 'me', name: '  ', initials: 'A', gender: 'woman', imageUrl: ' /img.jpg ' }];
    get.mockReturnValue(of({ items: [{ ...chat, members, distanceMetersExact: 24.9, supportCase: { status: 'pending' } }] }));
    const result = await service.queryActivitiesChatPage('me', { page: 0, pageSize: 0 });
    members[0].name = 'renamed';
    expect(profile.getUserProfile).not.toHaveBeenCalled();
    expect(result.items[0]).toMatchObject({
      members: [{ id: 'me', name: null, imageUrl: '/img.jpg' }],
      distanceMetersExact: 24, supportCase: { status: 'pending', assignee: null }
    });
    expect(get.mock.calls[0][1].params.get('limit')).toBe('10');
  });

  it('handles sparse header and message responses without publishing stale cursor or read state', async () => {
    const { service, get } = setup();
    get.mockReturnValueOnce(of({})).mockReturnValueOnce(of(null)).mockReturnValueOnce(of({
      items: [message], read: { userId: 'me', messageIds: ['m1'] }, nextCursor: ' '
    }));
    expect(await service.syncChatHeader(chat.id, 0)).toMatchObject({
      revision: 1, changed: false, lastMessage: '', lastSenderId: null, unread: 0, ownerStatus: null, dateIso: null, chats: 0
    });
    expect(await service.queryChatMessagesPage(chat, { page: 0, pageSize: 0 })).toEqual({
      items: [], total: 0, nextCursor: null, readReceipt: null, notificationUnread: null
    });
    const page = await service.queryChatMessagesPage(chat, { page: 0, pageSize: 10 });
    expect(page).toMatchObject({ total: 1, nextCursor: null, readReceipt: { userId: 'me', messageIds: ['m1'], unread: null } });
    expect(page.readReceipt?.readAtIso).toBeTruthy();
  });

  it('ignores blank chat and message identifiers and degrades when the browser has no socket transport', async () => {
    const { service, sockets } = liveChat();
    const blank = { ...chat, id: ' ' };
    const stop = await service.watchChatEvents(blank, vi.fn());
    stop();
    expect(await service.sendChatMessage(blank, 'text')).toBeNull();
    expect(await service.updateChatMessage(blank, 'm1', { deleted: true })).toBeNull();
    expect(await service.updateChatMessage(chat, '', { pinned: true })).toBeNull();
    vi.stubGlobal('WebSocket', undefined);
    expect(await service.markChatRead(chat, ['m1'])).toBeNull();
    expect(await service.updateChatMessage(chat, 'm1', { pinned: true })).toBeNull();
    expect(await service.sendChatMessage(chat, 'message')).toBeNull();
    await service.sendChatTyping(chat, true);
    expect(sockets).toHaveLength(0);
  });

  it('resolves superseded in-flight sends and edits without dropping the latest acknowledgement', async () => {
    const { service, sockets } = liveChat();
    const stop = await service.watchChatEvents(chat, vi.fn());
    const first = service.sendChatMessage(chat, 'first', 'retry');
    const retry = service.sendChatMessage(chat, 'retry', 'retry');
    const oldEdit = service.updateChatMessage(chat, message.id, { text: 'first' });
    const edit = service.updateChatMessage(chat, message.id, { text: 'retry' });
    await expect(first).resolves.toBeNull();
    await expect(oldEdit).resolves.toBeNull();
    sockets[0].receive({ type: 'ack', clientId: 'retry', message: { ...message, text: 'saved' } });
    await expect(retry).resolves.toMatchObject({ id: message.id, text: 'saved' });
    await expect(edit).resolves.toMatchObject({ id: message.id, text: 'saved' });
    stop();
    expect(sockets[0].readyState).toBe(3);
  });

  it('releases pending message and mutation requests when the browser rejects a socket send', async () => {
    const { service, sockets } = liveChat();
    const stop = await service.watchChatEvents(chat, vi.fn());
    vi.spyOn(sockets[0], 'send').mockImplementation(() => { throw new Error('socket closed'); });
    expect(await service.sendChatMessage(chat, 'text', 'request')).toBeNull();
    expect(await service.updateChatMessage(chat, message.id, { deleted: true })).toBeNull();
    stop();
    expect(sockets[0].readyState).toBe(3);
  });

  it('defers reconnecting while the host window is absent and resumes once the browser returns', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, sockets } = liveChat();
    const listener = vi.fn();
    const stop = await service.watchChatEvents(chat, listener);
    sockets[0].close(1006);
    const browser = window;
    vi.stubGlobal('window', undefined);
    try {
      await vi.advanceTimersByTimeAsync(750);
      expect(sockets).toHaveLength(1);
    } finally {
      vi.stubGlobal('window', browser);
    }
    await vi.advanceTimersByTimeAsync(1500);
    expect(sockets).toHaveLength(2);
    expect(listener).toHaveBeenLastCalledWith({ type: 'reconnected', chatId: chat.id });
    stop();
  });

  it('retries an unavailable authenticated session with backoff and cancels pending retry after unsubscribe', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, sockets, session } = liveChat();
    session.currentSession.mockReturnValue({ kind: 'authenticated' });
    session.getAccessToken.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue('session-token');
    const stop = await service.watchChatEvents(chat, vi.fn());
    expect(sockets).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(750);
    expect(session.getAccessToken).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1499);
    expect(sockets).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(1);
    const url = new URL(sockets[0].url);
    expect(url.searchParams.get('sessionId')).toBe('session');
    expect(url.searchParams.get('token')).toBe('session-token');
    sockets[0].close(1006);
    stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(session.getAccessToken).toHaveBeenCalledTimes(3);
  });

  it('reconnects a failed transport once and drops pending operations on rejection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, sockets } = liveChat();
    const listener = vi.fn();
    const stop = await service.watchChatEvents(chat, listener);
    const pending = service.sendChatMessage(chat, 'new message', 'pending');
    await Promise.resolve();
    sockets[0].onerror!();
    await expect(pending).resolves.toBeNull();
    expect(listener).toHaveBeenLastCalledWith({ type: 'disconnected', chatId: chat.id });
    await vi.advanceTimersByTimeAsync(750);
    expect(sockets).toHaveLength(2);
    expect(listener).toHaveBeenLastCalledWith({ type: 'reconnected', chatId: chat.id });
    sockets[1].close(1008);
    await vi.advanceTimersByTimeAsync(3000);
    expect(sockets).toHaveLength(2);
    stop();
  });
});

describe('Chat compatibility with incomplete feed and history payloads', () => {
  it('keeps older messages readable when a participant snapshot or attachment caption is missing', async () => {
    const {service, get} = setup();
    get.mockReturnValueOnce(of({items: [{...message,
      readBy: [{id: 'me'}, {initials: ' EX ', gender: 'deleted'}],
      attachments: [{type: 'image', url: '/media/legacy.webp'}, {type: 'link', title: '  Archive  '}]
    }]}));
    const result = await service.queryChatMessagesPage(chat, {page: 0, pageSize: 10});
    expect(result.items).toMatchObject([{
      id: 'm1', text: 'Hello', readBy: [{id: '', initials: 'EX'}],
      attachments: [{id: '', title: '', type: 'image', url: expect.stringMatching(/legacy\.webp$/)},
        {id: '', title: 'Archive', type: 'link', url: null}]
    }]);
  });

  it('keeps the first page of relevant conversations scoped to the current workspace and support state', async () => {
    const {service, get} = setup();
    get.mockReturnValueOnce(of({items: [{title: 'No identifier'}, {id: ' queue ', supportCase: {status: 'warned'}}],
      total: 1, nextCursor: '  ', chats: 3.9}));
    const result = await service.queryActivitiesChatPage('member', {page: 0, pageSize: 20,
      filters: {secondaryFilter: 'relevant', chatContextFilter: 'service', supportCaseFilter: 'warned'}});
    const params = get.mock.calls[0][1].params;
    expect(params.get('userId')).toBe('member');
    expect(params.get('secondaryFilter')).toBe('relevant');
    expect(params.get('supportCaseFilter')).toBe('warned');
    expect(params.get('contextFilter')).toBe('service');
    expect(result).toMatchObject({items: [{id: 'queue', memberIds: [], supportCase: {status: 'warned'}}],
      total: 1, chats: 3, nextCursor: null});
  });

  it('distinguishes a missing feed from a failed request and hydrates only available profiles', async () => {
    const { get, profile, service } = setup();
    get.mockReturnValueOnce(of(null)).mockReturnValueOnce(of({ items: [
      { title: 'No identifier' },
      { id: 'one', memberIds: [null, ' sam ', 'other'] },
      { id: 'two' }
    ] }));
    profile.getUserProfile.mockImplementation((id: string) => id === 'sam' ? { id, initials: 'S' } : { id: 'wrong' });
    const query = { page: 0, pageSize: 8, filters: { secondaryFilter: 'relevant' as const } };
    expect(await service.queryActivitiesChatPage('me', query)).toMatchObject({
      items: [], total: 0, nextCursor: null, chats: 0, chatCounters: expect.any(Object)
    });
    expect(get.mock.calls[0][1].params.get('secondaryFilter')).toBe('relevant');
    const page = await service.queryActivitiesChatPage('me', query);
    expect(page.items).toMatchObject([
      { id: 'one', members: [{ id: 'sam', name: 'sam', initials: 'S' }] },
      { id: 'two', memberIds: [], members: [] }
    ]);
    expect(profile.getUserProfile.mock.calls).toEqual([['sam'], ['other']]);
  });

  it('retains the original media locations and unavailable attachment metadata for historical messages', async () => {
    const { service, get } = setup();
    const urls = ['https://cdn.example.org/a.jpg', '/api/files/2', 'blob:local', 'indexeddb:pending', 'assets/photo.png'];
    get.mockReturnValue(of({
      items: [{
        text: ' Shared ', sender: ' Sam ', sentAtIso: 'invalid', time: ' 10:20 ',
        senderAvatar: { avatarUrl: 'assets/avatar.png' },
        attachments: urls.map((url, index) => ({
          id: 'item-' + index, type: 'image', title: ' Pic ', url: ' ' + url + ' ', subtitle: ' Preview ',
          status: ' Unavailable ', ownerUserId: ' sam ', unavailableReason: ' Expired ', sizeBytes: -15
        }))
      }],
      read: { userId: 'me', unread: 'not a number' }
    }));
    const result = await service.queryChatMessagesPage(chat, { page: 0, pageSize: 10 });
    expect(result.readReceipt).toMatchObject({ userId: 'me', messageIds: [], unread: 0 });
    expect(result.items[0]).toMatchObject({ sender: 'Sam', time: '10:20', text: 'Shared', senderAvatar: { imageUrl: 'assets/avatar.png' } });
    expect(result.items[0].attachments?.map(attachment => attachment.url)).toEqual(urls);
    expect(result.items[0].attachments?.[0]).toMatchObject({
      ownerUserId: 'sam', title: 'Pic', subtitle: 'Preview', status: 'unavailable', unavailableReason: 'Expired', sizeBytes: 0
    });
  });

  it('uses the default page size and stable fallback keys for anonymous legacy messages', async () => {
    const { service, get, profile } = setup();
    profile.activeUserId.mockReturnValue('');
    const items = Array.from({ length: 11 }, (_, i) => ({ text: 'legacy-' + i, sentAtIso }));
    get.mockReturnValue(of(items));
    const query = { page: 0, pageSize: 0 };
    const first = await service.queryChatMessagesPage(chat, query);
    expect(get.mock.calls[0][1].params.get('userId')).toBeNull();
    expect(first).toMatchObject({ total: 11, nextCursor: '10' });
    expect(first.items).toHaveLength(10);
    expect(first.items[0]).toMatchObject({ sender: 'User', mine: false, id: expect.stringMatching(/^http-message:/) });
    expect((await service.queryChatMessagesPage(chat, query)).items).toEqual(first.items);
    const last = await service.queryChatMessagesPage(chat, { ...query, cursor: first.nextCursor });
    expect(last.nextCursor).toBeNull();
    expect(new Set([...first.items, ...last.items].map(item => item.id)).size).toBe(11);
  });

  it('assigns a receive timestamp to undated messages and preserves sender initials without a profile lookup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(sentAtIso));
    const { service, get, profile } = setup();
    get.mockReturnValue(of({ items: [{ id: 'older', senderInitials: ' XY ', text: 'Hi' }] }));
    const page = await service.queryChatMessagesPage(chat, { page: 0, pageSize: 5 });
    expect(page.items[0]).toMatchObject({
      id: 'older', senderAvatar: { initials: 'XY' }, sentAtIso: new Date(sentAtIso).toISOString()
    });
    expect(profile.getUserProfile).not.toHaveBeenCalled();
  });
});

describe('Chat socket ownership and sparse live events', () => {
  it('does not open a third socket when the disconnect listener already started a replacement', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const {service, sockets} = liveChat(false);
    const listener = vi.fn();
    let replacement!: Promise<() => void>;
    const first = service.watchChatEvents(chat, event => {
      if (event.type === 'disconnected') replacement = service.watchChatEvents(chat, listener);
    });
    await vi.advanceTimersByTimeAsync(0);
    // Failing before open also completes the original subscription attempt.
    // Its retry must leave the new handshake alone even when that is slow.
    sockets[0].onerror!();
    const stopFirst = await first;
    stopFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(8000);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    const stop = await replacement;
    sockets[1].receive(message);
    expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type: 'message', chatId: chat.id}));
    stop();
    expect(sockets[1].readyState).toBe(3);
  });

  it('does not retain an orphan receipt when the selected chat is cleared during connection', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const {service, sockets} = liveChat(false);
    const selected = {...chat};
    const subscription = service.watchChatEvents(selected, vi.fn());
    const receipt = service.markChatRead(selected, [message.id]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    selected.id = '';
    sockets[0].open();
    const stop = await subscription;
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(sockets[0].readyState).toBe(3);
    await expect(receipt).resolves.toBeNull();
  });

  it('uses the secure WebSocket endpoint on HTTPS and encodes the credential and thread separately', async () => {
    const {service, sockets, session} = liveChat();
    session.currentSession.mockReturnValue({kind: 'authenticated'});
    session.currentSessionId.mockReturnValue('session:one');
    session.getAccessToken.mockResolvedValue('token+value/with?punctuation=#');
    vi.stubGlobal('window', {location: new URL('https://members.example.test/app/')});
    const stop = await service.watchChatEvents(chat, vi.fn());
    const url = new URL(sockets[0].url);
    expect(url.protocol).toBe('wss:');
    expect(url.pathname).toMatch(/\/activities\/chats\/ws$/);
    expect(url.searchParams.get('chatId')).toBe(chat.id);
    expect(url.searchParams.get('sessionId')).toBe('session:one');
    expect(url.searchParams.get('token')).toBe('token+value/with?punctuation=#');
    expect(url.searchParams.has('sessionKind')).toBe(false);
    stop();
    expect(sockets[0].readyState).toBe(3);
  });

  it('delivers an untyped message envelope after a malformed event without stealing another receipt', async () => {
    const {service, sockets} = liveChat();
    const listener = vi.fn();
    const stop = await service.watchChatEvents(chat, listener);
    const socket = sockets[0];
    socket.receive(null);
    socket.receive({type: null, message});
    expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'message', chatId: chat.id, message: expect.objectContaining({id: message.id, text: message.text})
    }));
    const first = service.markChatRead(chat, ['first']);
    const second = service.markChatRead(chat, ['second']);
    await Promise.resolve();
    stop();
    socket.receive({type: 'read', read: {userId: 'me', messageIds: ['second'], unread: 2}});
    expect(await second).toMatchObject({messageIds: ['second'], unread: 2});
    expect(socket.readyState).toBe(1);
    socket.receive({type: 'read', read: {userId: 'me', messageIds: ['first'], unread: 1}});
    expect(await first).toMatchObject({messageIds: ['first'], unread: 1});
    expect(socket.readyState).toBe(3);
  });

  it('keeps a second subscriber attached when the first detaches during a delayed connection', async () => {
    const {service, sockets} = liveChat(false);
    const old = vi.fn(), active = vi.fn();
    const first = service.watchChatEvents(chat, old);
    const next = service.watchChatMessages(chat, active);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].open();
    const [stopFirst, stopNext] = await Promise.all([first, next]);
    stopFirst();
    sockets[0].receive(message);
    expect(active).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({id: message.id}));
    expect(old).not.toHaveBeenCalled();
    stopNext();
    expect(sockets[0].readyState).toBe(3);
  });

  it('defaults incomplete live events to their current thread without completing an unrelated delivery', async () => {
    const { service, sockets } = liveChat();
    const listener = vi.fn();
    const stop = await service.watchChatEvents(chat, listener);
    const socket = sockets[0];
    const pending = service.sendChatMessage(chat, 'hello', 'local');
    await Promise.resolve();
    socket.receive({ type: 'typing', chatId: ' ', typing: {} });
    socket.receive({ type: 'read', read: {} });
    socket.receive({ type: 'read', read: { userId: ' sam ', messageIds: [null, ' first '], unread: 'none' } });
    socket.receive({ type: 'error' });
    socket.receive({ type: 'ack' });
    socket.receive({ type: 'ack', clientId: 'local', message });
    await expect(pending).resolves.toMatchObject({ id: message.id });
    expect(listener.mock.calls.map(([event]) => event)).toMatchObject([
      { type: 'typing', chatId: chat.id, typing: { userId: '', userName: '', typing: false } },
      { type: 'read', chatId: chat.id, read: { userId: '', unread: null, messageIds: [] } },
      { type: 'read', read: { userId: 'sam', unread: 0, messageIds: ['first'] } },
      { type: 'error', clientId: undefined, messageId: undefined, error: undefined },
      { type: 'ack', messageId: undefined, clientId: undefined },
      { type: 'ack', messageId: message.id, clientId: 'local' }
    ]);
    stop();
  });

  it('omits blank reply IDs and generates distinct request IDs when the profile and demo session ID are absent', async () => {
    const { profile, session, service, sockets } = liveChat();
    profile.activeUserId.mockReturnValue('');
    session.currentSession.mockReturnValue({ kind: 'demo' });
    const stop = await service.watchChatEvents(chat, vi.fn());
    const socket = sockets[0];
    const url = new URL(socket.url);
    expect(url.searchParams.get('userId')).toBeNull();
    expect(url.searchParams.get('sessionId')).toBeNull();
    const send = () => service.sendChatMessageWithAttachments(chat, 'Reply', [], undefined,
      { id: ' ', sender: 'Sam', text: 'old message' });
    const pending = Promise.all([send(), send()]);
    await Promise.resolve();
    const requests = socket.sent as { clientId: string; replyTo: unknown }[];
    expect(requests).toHaveLength(2);
    expect(requests[0].clientId).not.toBe(requests[1].clientId);
    for (const request of requests) {
      expect(request.replyTo).toBeNull();
      expect(request.clientId).toContain('ws:' + chat.id + ':self:');
      socket.receive({ type: 'ack', clientId: request.clientId, message });
    }
    await expect(pending).resolves.toHaveLength(2);
    stop();
  });

  it.each([1006, 1008])('does not disconnect a replacement thread when the failed socket closes late with %s', async code => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, sockets } = liveChat();
    const stop = await service.watchChatEvents(chat, vi.fn());
    sockets[0].onerror!();
    const next = { ...chat, id: 'next' };
    const listener = vi.fn();
    const stopNext = await service.watchChatEvents(next, listener);
    stop();
    sockets[0].close(code);
    expect(listener).not.toHaveBeenCalled();
    await service.sendChatTyping(next, true);
    expect(sockets[1].sent).toEqual([{ type: 'typing', typing: true }]);
    await vi.advanceTimersByTimeAsync(8000);
    expect(sockets).toHaveLength(2);
    stopNext();
    expect(sockets[1].readyState).toBe(3);
  });

  it('lets a failed send without any subscribers expire without reconnecting the closed conversation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, sockets } = liveChat();
    const pending = service.sendChatMessage(chat, 'message', 'only');
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[0].sent).toMatchObject([{ clientId: 'only' }]);
    sockets[0].close(1006);
    await expect(pending).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(8000);
    expect(sockets).toHaveLength(1);
  });

  it('ignores a browser error during intentional cleanup and cancels reconnect on duplicate disconnect callbacks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, sockets } = liveChat();
    const stop = await service.watchChatEvents(chat, vi.fn());
    vi.spyOn(sockets[0], 'close').mockImplementationOnce(() => { sockets[0].onerror!(); });
    stop();
    await vi.advanceTimersByTimeAsync(8000);
    expect(sockets).toHaveLength(1);
    const stopNext = await service.watchChatEvents(chat, vi.fn());
    sockets[1].onerror!();
    sockets[1].close(1006);
    await vi.advanceTimersByTimeAsync(750);
    expect(sockets).toHaveLength(3);
    stopNext();
    await vi.advanceTimersByTimeAsync(8000);
    expect(sockets).toHaveLength(3);
  });

  it.each([1006, 1008])('preserves the room opened by a disconnect listener for close code %s', async code => {
    const { service, sockets } = liveChat();
    const next = { ...chat, id: 'next' };
    let opening!: Promise<() => void>;
    const nextListener = vi.fn();
    const stop = await service.watchChatEvents(chat, event => {
      if (event.type === 'disconnected') opening = service.watchChatEvents(next, nextListener);
    });
    sockets[0].close(code);
    const stopNext = await opening;
    expect(nextListener).not.toHaveBeenCalled();
    stop();
    await service.sendChatTyping(next, true);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].sent).toEqual([{ type: 'typing', typing: true }]);
    stopNext();
  });

  it('cancels the retry if a socket error is followed by a policy rejection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, sockets } = liveChat();
    const listener = vi.fn();
    const stop = await service.watchChatEvents(chat, listener);
    sockets[0].onerror!();
    sockets[0].close(1008);
    await vi.advanceTimersByTimeAsync(8000);
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'disconnected', chatId: chat.id });
    expect(sockets).toHaveLength(1);
    stop();
  });

  it('ignores a late opening, message and close after leaving and returning to the same room', async () => {
    const { service, sockets } = liveChat(false);
    const previous = service.watchChatEvents(chat, vi.fn());
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const elsewhere = service.watchChatEvents({ ...chat, id: 'other' }, vi.fn());
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    const listener = vi.fn();
    const current = service.watchChatEvents(chat, listener);
    await vi.waitFor(() => expect(sockets).toHaveLength(3));
    sockets[2].open();
    const stop = await current;
    sockets[1].open();
    sockets[0].open();
    (await previous)();
    (await elsewhere)();
    sockets[0].receive(message);
    sockets[0].close(1008);
    expect(listener).not.toHaveBeenCalled();
    await service.sendChatTyping(chat, true);
    expect(sockets[2].sent).toEqual([{ type: 'typing', typing: true }]);
    expect(sockets).toHaveLength(3);
    stop();
  });

  it('keeps sending to the active chat when an earlier token lookup finishes after switching rooms', async () => {
    const { service, sockets, session } = liveChat();
    let release!: (token: string) => void;
    const token = new Promise<string>(resolve => { release = resolve; });
    session.currentSession.mockReturnValue({ kind: 'authenticated' });
    session.getAccessToken.mockReturnValueOnce(token).mockResolvedValue('current');
    const previous = service.watchChatEvents(chat, vi.fn());
    const active = { ...chat, id: 'next' };
    const stopActive = await service.watchChatEvents(active, vi.fn());
    try {
      expect(sockets).toHaveLength(1);
      const currentSocket = sockets[0];
      expect(new URL(currentSocket.url).searchParams.get('chatId')).toBe(active.id);
      release('earlier');
      const stopPrevious = await previous;
      stopPrevious();
      await service.sendChatTyping(active, true);
      expect(currentSocket.sent).toEqual([{ type: 'typing', typing: true }]);
      for (const socket of sockets.filter(item => item !== currentSocket)) {
        expect(socket.sent).toEqual([]);
        expect(socket.readyState).toBe(3);
      }
    } finally { stopActive(); }
  });
});
