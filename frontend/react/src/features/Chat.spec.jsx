// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_PROFILE, CALL_TRANSPORT } from '@shared/core/base/application-services';
import { SessionService } from '@shared/core/base/services/accounts/session.service';
import { ChatCallService } from '@shared/core/base/services/chat/chat-call.service';
import { RouteDelayService } from '@shared/core/base/services/platform/route-delay.service';
import { UserDto } from '@shared/core/contracts/accounts/user.interface';
import { LocalMemoryDb } from '@shared/core/common/app.db';
import { HttpChatsService } from '@shared/core/http/services/chat/chats.service';
import { SeedChatsRepository } from '@shared/core/local/seed/repositories/chat/chats-seed.repository';
import { LocalChatsService } from '@shared/core/local/source/services/chat/chats.service';
import { UserProfileStore } from '@shared/ui/context/stores/profile/user-profile.store';
import users from '@shared/core/local/seed/data/users.json';
import { HttpBackend, HttpClient } from '../runtime/http';
import { Injector, signal } from '../runtime/services';
import { Chat } from './Chat';
import { Calls, participantPages } from './Calls';
import { applyReceipt, messageAttempt, useConversation } from './conversation';

function chatAccess() {
  return {
    requestsOpen: signal(false), blockedOpen: signal(false),
    incomingControl: signal({ id: 'chat-requests' }), blockedControl: signal({ id: 'chat-blocked' })
  };
}

describe('Base conversations under the React runtime', () => {
  let scope;
  beforeEach(() => { scope = new Injector(); });
  afterEach(() => { scope.destroy(); vi.unstubAllGlobals(); });

  it('keeps the client id on a retry but changes it when the reply target or text changes', () => {
    const first = messageAttempt(null, 'Hi', { id: 'm1' });
    expect(messageAttempt(first, 'Hi', { id: 'm1' })).toBe(first);
    expect(messageAttempt(first, 'Hi', { id: 'm2' }).clientId).not.toBe(first.clientId);
    expect(messageAttempt(first, 'Hello', { id: 'm1' }).clientId).not.toBe(first.clientId);
  });

  it('applies delivered receipts once and preserves the identity of unaffected messages', () => {
    const messages = [{ id: 'm1', readBy: [] }, { id: 'm2', readBy: [] }];
    const receipt = { messageIds: ['m2'], userId: 'peer', userInitials: 'A', userGender: 'man' };
    const next = applyReceipt(messages, receipt);
    expect(next[0]).toBe(messages[0]);
    expect(next[1].readBy).toEqual([expect.objectContaining({ id: 'peer' })]);
    expect(applyReceipt(next, receipt)[1]).toBe(next[1]);
  });

  it('coalesces overlapping viewport and live receipts, skipping deleted, owned and read messages', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.createElement('div'));
    const chat = { id: 'room' };
    const seen = Promise.withResolvers();
    const rows = [
      { id: 'visible', readBy: [] }, { id: 'mine', mine: true, readBy: [] },
      { id: 'deleted', deletedAtIso: '2026-01-01', readBy: [] }, { id: 'read', readBy: [{ id: 'user' }] }
    ];
    let receive, report;
    const chats = {
      watchChatEvents: async (_chat, listener) => { receive = listener; return vi.fn(); },
      markChatRead: vi.fn(() => seen.promise)
    };
    const channels = { current: { patchVisibleItem: vi.fn() } };
    const list = {
      visibleItemByKey: id => rows.find(row => row.id === id), upsertConvertedVisibleItem: vi.fn(), patchVisibleItemsByKey: vi.fn()
    };
    const input = {
      services: { chats, calls: { bindChat: async () => {} } }, chat, userId: 'user',
      channels, thread: { current: list }
    };
    function View() { report = useConversation(input).visibleMessages; return null; }
    try {
      await act(async () => root.render(<View />));
      await act(async () => {
        report(rows);
        receive({ type: 'message', chatId: chat.id, message: rows[0] });
      });
      expect(chats.markChatRead).toHaveBeenCalledOnce();
      expect(chats.markChatRead).toHaveBeenCalledWith(chat, ['visible']);
      await act(async () => seen.resolve({ userId: 'user', messageIds: ['visible'], unread: 2 }));
      expect(list.patchVisibleItemsByKey).toHaveBeenCalledExactlyOnceWith(['visible'], expect.any(Function));
      expect(list.patchVisibleItemsByKey.mock.calls[0][1](rows[0]).readBy[0].id).toBe('user');
      expect(channels.current.patchVisibleItem.mock.calls[0][1]({ id: chat.id })).toMatchObject({ unread: 2 });
    } finally { act(() => root.unmount()); }
  });

  it('opens a linked room, keeps a failed draft and resends it exactly once through the same client id', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const chat = { id: 'room', title: 'Team', dateIso: '2026-10-11T10:00:00Z' };
    const stop = vi.fn();
    const chats = {
      queryChatById: vi.fn(async () => chat),
      queryActivitiesChatPage: async () => ({ items: [chat], total: 1 }),
      queryChatMessagesPage: async () => ({ items: [], total: 0 }),
      watchChatEvents: async () => stop,
      sendChatTyping: async () => {},
      sendChatMessageWithAttachments: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
        id: 'sent', mine: true, readBy: [], text: 'Hello', sender: 'Alice', sentAtIso: chat.dateIso
      })
    };
    const services = {
      chats, chatAccess: chatAccess(), runtime: { isDataSourceAvailable: signal(true) },
      calls: { bindChat: async () => {}, available: signal(false) },
      notificationCenter: { captureUnreadSyncToken: () => null },
      profiles: { userProfilesByUserId: signal({}) }
    };
    try {
      await act(async () => root.render(<Chat services={services} user={{ id: 'alice', name: 'Alice' }}
        t={key => key} params={{ chatId: 'room' }} />));
      expect(chats.queryChatById).toHaveBeenCalledWith('room');
      const draft = host.querySelector('textarea[name="message"]');
      const submit = host.querySelector('[data-guide-field="chat-send"]');
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(draft, 'Hello');
        draft.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => submit.click());
      expect(draft.value).toBe('Hello');
      expect(host.querySelector('[role=alert]').textContent).toBe('chat.send.failed');
      await act(async () => submit.click());
      const attempts = chats.sendChatMessageWithAttachments.mock.calls;
      expect(attempts).toHaveLength(2);
      expect(attempts[0][3]).toBe(attempts[1][3]);
      expect(host.querySelectorAll('[data-chat-message-id="sent"]')).toHaveLength(1);
      expect(draft.value).toBe('');
      await act(async () => host.querySelector('[aria-label="chat.popup.close.aria"]').click());
      expect(stop).toHaveBeenCalledOnce();
      expect(host.querySelector('textarea')).toBeNull();
    } finally { act(() => root.unmount()); host.remove(); }
  });

  it('saves messages once in the local adapter, reflects edits on the other side and requires sender ownership', async () => {
    const first = '100000000000000000000001', second = '100000000000000000000002';
    let state = {
      users: { ids: users.map(user => user.id), byId: Object.fromEntries(users.map(user => [user.id, { ...new UserDto(), ...user }])) },
      notifications: { byId: {}, ids: [], idsByRecipientUserId: {}, mutedByUserId: {}, seededUserIds: [] },
      chats: { byId: {}, ids: [] }, chatMessages: { byId: {}, ids: [], idsByChatKey: {} },
      contacts: { chatAccessById: {} }, helpCenter: {}
    };
    scope.values.set(LocalMemoryDb, {
      read: () => state, write: apply => { state = apply(state); }, flushToIndexedDb: async () => {}
    });
    scope.values.set(RouteDelayService, { waitForRouteDelay: async () => {} });
    scope.get(SeedChatsRepository).seedDefaults();
    const profiles = scope.get(UserProfileStore);
    profiles.setActiveUserId(first);
    const chats = scope.get(LocalChatsService);
    const page = { page: 0, pageSize: 20 };
    const [chat] = (await chats.queryActivitiesChatPage(first, page)).items;
    const clientId = 'outbound';
    await chats.sendChatMessage(chat, 'Hello', clientId);
    await chats.sendChatMessage(chat, 'Hello', clientId);
    await chats.updateChatMessage(chat, clientId, { text: 'Edited' });
    profiles.setActiveUserId(second);
    const other = await chats.queryChatById(chat.id);
    const messages = await chats.queryChatMessagesPage(other, page);
    expect(messages.items.filter(item => item.id === clientId)).toEqual([expect.objectContaining({ mine: false, text: 'Edited' })]);
    await expect(chats.updateChatMessage(other, clientId, { text: 'Not mine' })).rejects.toThrow('Forbidden');
    await expect(chats.sendChatCall(other, { action: 'configuration' })).rejects.toThrow('backend-connected');
  });

  it('fetches the requested HTTP thread cursor under the active user and returns notification context', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      items: [], total: 15, notificationUnread: 2, nextCursor: null
    })));
    vi.stubGlobal('fetch', fetch);
    scope.values.set(HttpClient, new HttpClient(new HttpBackend()));
    scope.values.set(SessionService, {});
    scope.values.set(ACTIVE_PROFILE, { activeUserId: () => 'alice' });
    const chats = scope.get(HttpChatsService);
    const result = await chats.queryChatMessagesPage({ id: 'a/b' }, { page: 1, pageSize: 10, cursor: 'next' });
    const [url] = fetch.mock.calls[0];
    expect(url.pathname).toMatch(/\/activities\/chats\/a%2Fb\/messages$/);
    expect(Object.fromEntries(url.searchParams)).toEqual({ userId: 'alice', limit: '10', cursor: 'next' });
    expect(result).toMatchObject({ items: [], total: 15, notificationUnread: 2, nextCursor: null });
  });

  it('ignores events from other rooms and stops late watch registrations when the thread unmounts', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const stop = vi.fn();
    const registration = Promise.withResolvers();
    const chat = { id: 'room' };
    let receive;
    const chats = { watchChatEvents: vi.fn((_chat, listener) => { receive = listener; return registration.promise; }) };
    const calls = { bindChat: vi.fn(async () => {}) };
    const upsertConvertedVisibleItem = vi.fn();
    const input = {
      services: { chats, calls }, chat, userId: 'user', channels: { current: null },
      thread: { current: { upsertConvertedVisibleItem } }
    };
    function View() { useConversation(input); return null; }
    await act(async () => root.render(<View />));
    const message = { id: 'message', mine: true };
    await act(async () => {
      receive({ type: 'message', chatId: 'other', message });
      receive({ type: 'ack', chatId: chat.id, message });
    });
    expect(upsertConvertedVisibleItem).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
    registration.resolve(stop);
    await registration.promise;
    receive({ type: 'message', chatId: chat.id, message });
    expect(stop).toHaveBeenCalledOnce();
    expect(upsertConvertedVisibleItem).toHaveBeenCalledOnce();
    expect(calls.bindChat).toHaveBeenLastCalledWith(null);
  });

  it('fits call participants into the available stage, preserving speaker order and a full-width final tile', () => {
    const peers = ['speaker', 'self', 'b', 'c', 'd', 'e', 'f'];
    const pages = participantPages(peers, false, 900, 340);
    expect(pages.map(page => page.columns)).toEqual([3, 1]);
    expect(pages.flatMap(page => page.items)).toEqual(peers);
    expect(participantPages(peers, false, 600, 240)[0].items).toEqual(['speaker', 'self']);
    expect(participantPages(peers, true, 320, 320)[0].items).toHaveLength(4);
  });

  it('controls peer playback and releases the volume guide when the call closes', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    scope.values.set(CALL_TRANSPORT, {});
    const calls = scope.get(ChatCallService);
    const release = vi.fn();
    const guide = { registerContext: vi.fn(() => release) };
    calls.open.set(true);
    calls.participants.set([{ sessionId: 'peer', userId: 'bob', mutedByAdmin: false }]);
    try {
      await act(async () => root.render(<Calls services={{ calls, guide }} t={key => key}
        user={{ id: 'alice', images: [], initials: 'A' }} />));
      await act(async () => host.querySelector('[data-call-volume-button]').click());
      expect(guide.registerContext).toHaveBeenLastCalledWith('chat.call.volume');
      await act(async () => document.querySelector('[data-call-peer-mute="peer"]').click());
      expect(calls.peerMuted().peer).toBe(true);
      expect(host.querySelector('[data-call-tile-mute="peer"]').getAttribute('aria-pressed')).toBe('true');
      await act(async () => document.querySelector('[data-call-peer-receive-video="peer"]').click());
      expect(calls.allowsVideo('peer')).toBe(false);
      await act(async () => calls.open.set(false));
      expect(release).toHaveBeenCalledTimes(2);
      expect(document.querySelector('[data-call-peer-mute]')).toBeNull();
    } finally { act(() => root.unmount()); host.remove(); }
  });

  it('uses the call service to bind configuration, decline an invitation and release the room on close', async () => {
    let receive;
    const stop = vi.fn();
    const transport = {
      chatCallsSupported: () => true,
      watchChatEvents: async (_chat, listener) => { receive = listener; return stop; },
      sendChatCall: vi.fn(async () => {})
    };
    scope.values.set(CALL_TRANSPORT, transport);
    const call = scope.get(ChatCallService);
    const chat = { id: 'room', title: 'Sam' };
    await call.bindChat(chat);
    expect(transport.sendChatCall).toHaveBeenCalledWith(chat, { action: 'configuration' });
    receive({ type: 'call', chatId: chat.id, call: { kind: 'invite', callId: 'call', nodeId: 'direct', video: false } });
    await call.events;
    expect(call.status()).toBe('incoming');
    expect(call.open()).toBe(true);
    call.decline();
    expect(transport.sendChatCall).toHaveBeenCalledWith(chat, { action: 'decline', callId: 'call' });
    expect(call.open()).toBe(false);
    await call.bindChat(null);
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe('React conversation lifecycle', () => {
  let root, host, chat, peer, mine, rows, chats, channels, thread, services, receive, current;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    chat = { id: 'room', title: 'Team', dateIso: '2026-10-11T10:00:00Z',
      members: [{ id: 'bob', name: 'Bob', initials: 'B', gender: 'man' }] };
    peer = { id: 'peer', sender: 'Bob', text: 'Question', mine: false, sentAtIso: chat.dateIso,
      readBy: [{ id: 'alice', initials: 'A' }], reactions: [{ userId: 'alice', userName: 'Alice', emoji: '👍' }] };
    mine = { id: 'mine', sender: 'Alice', text: 'Answer', mine: true, readBy: [],
      sentAtIso: '2026-10-11T10:01:00Z', pinnedAtIso: '2026-10-11T10:02:00Z' };
    rows = [mine, peer];
    chats = {
      queryChatById: vi.fn(async () => chat),
      queryActivitiesChatPage: async () => ({ items: [chat], total: 1 }),
      queryChatMessagesPage: vi.fn(async () => ({ items: rows, total: rows.length })),
      watchChatEvents: vi.fn(async (_chat, listener) => { receive = listener; return vi.fn(); }),
      sendChatTyping: vi.fn(async () => {}),
      sendChatMessageWithAttachments: vi.fn(async () => mine),
      updateChatMessage: vi.fn(async (_chat, id, updates) => ({ ...rows.find(row => row.id === id), ...updates }))
    };
    thread = { current: {
      visibleItemByKey: id => rows.find(row => row.id === id), upsertConvertedVisibleItem: vi.fn(), patchVisibleItemsByKey: vi.fn(), refreshVisibleItems: vi.fn()
    } };
    channels = { current: { patchVisibleItem: vi.fn() } };
    services = {
      chats, chatAccess: chatAccess(), runtime: { isDataSourceAvailable: signal(true) },
      calls: { bindChat: async () => {}, available: signal(false) },
      notificationCenter: { captureUnreadSyncToken: () => 'revision', applyRealtimeUnreadCount: vi.fn() },
      profiles: { userProfilesByUserId: signal({}) }
    };
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  function View() {
    current = useConversation({ services, userId: 'alice', chat, channels, thread });
    return null;
  }
  const mount = () => act(async () => root.render(<View/>));
  const emit = (type, payload) => act(() => receive({ type, chatId: chat.id, ...payload }));

  it('merges page read receipts and unread revisions unless the page request was cancelled', async () => {
    await mount();
    const page = { items: rows, notificationUnread: 5, readReceipt: { userId: 'alice', messageIds: ['mine'], unread: 2 } };
    chats.queryChatMessagesPage.mockResolvedValue(page);
    await expect(current.loadPage({}, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(services.notificationCenter.applyRealtimeUnreadCount).not.toHaveBeenCalled();
    const result = await current.loadPage({ page: 0 });
    expect(services.notificationCenter.applyRealtimeUnreadCount).toHaveBeenCalledWith('revision', 5);
    expect(result.items[0].readBy[0].id).toBe('alice');
    expect(mine.readBy).toEqual([]);
    expect(channels.current.patchVisibleItem.mock.calls[0][1]({ id: chat.id })).toMatchObject({ unread: 2 });
    emit('read', { read: { userId: 'bob', messageIds: ['mine'] } });
    expect(thread.current.patchVisibleItemsByKey).toHaveBeenCalledExactlyOnceWith(['mine'], expect.any(Function));
    expect(thread.current.patchVisibleItemsByKey.mock.calls[0][1](mine).readBy[0].id).toBe('bob');
    expect(channels.current.patchVisibleItem).toHaveBeenCalledOnce();
  });

  it('debounces local typing, expires remote indicators and refreshes the visible thread when reconnected', async () => {
    await mount();
    vi.useFakeTimers();
    current.sendTyping('one');
    vi.advanceTimersByTime(900);
    current.sendTyping('two');
    vi.advanceTimersByTime(1000);
    expect(chats.sendChatTyping).toHaveBeenCalledExactlyOnceWith(chat, true);
    vi.advanceTimersByTime(800);
    expect(chats.sendChatTyping).toHaveBeenLastCalledWith(chat, false);
    current.sendTyping('three');
    current.sendTyping('  ');
    expect(chats.sendChatTyping).toHaveBeenCalledTimes(4);
    emit('typing', { typing: { userId: 'alice', typing: true } });
    expect(current.typing).toEqual([]);
    emit('typing', { typing: { userId: 'bob', typing: true } });
    expect(current.typing).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(3200); });
    expect(current.typing).toEqual([]);
    emit('typing', { typing: { userId: 'bob', typing: true } });
    emit('disconnected');
    expect(current.connected).toBe(false);
    expect(current.typing).toEqual([]);
    emit('reconnected');
    expect(current.connected).toBe(true);
    expect(thread.current.refreshVisibleItems).toHaveBeenCalledOnce();
  });

  it('uses the current message state for reactions, pin toggles, unsending and timeout retries', async () => {
    await mount();
    const mutate = (message, action, emoji) => act(async () => { await current.mutate(message, action, emoji); });
    await mutate(peer, 'unsend');
    await mutate(peer, 'resend');
    await mutate({ id: 'missing' }, 'pin');
    expect(chats.updateChatMessage).not.toHaveBeenCalled();
    expect(chats.sendChatMessageWithAttachments).not.toHaveBeenCalled();
    await mutate(peer, 'react', '👍');
    expect(chats.updateChatMessage).toHaveBeenLastCalledWith(chat, 'peer', { reactionEmoji: null });
    await mutate(peer, 'react', '❤️');
    expect(chats.updateChatMessage).toHaveBeenLastCalledWith(chat, 'peer', { reactionEmoji: '❤️' });
    await mutate(mine, 'pin');
    expect(chats.updateChatMessage).toHaveBeenLastCalledWith(chat, 'mine', { pinned: false });
    await mutate(mine, 'unsend');
    expect(chats.updateChatMessage).toHaveBeenLastCalledWith(chat, 'mine', { deleted: true });
    rows = [{ ...mine, deletedAtIso: chat.dateIso }];
    await mutate(mine, 'pin');
    expect(chats.updateChatMessage).toHaveBeenCalledTimes(4);
    rows = [{ ...mine, deliveryState: 'timed-out', clientId: 'retry', replyTo: peer, attachments: ['photo'] }];
    await mutate(mine, 'resend');
    expect(chats.sendChatMessageWithAttachments).toHaveBeenCalledExactlyOnceWith(chat, mine.text, ['photo'], 'retry', peer);
  });

  it('does not send a duplicate while an edit is pending and retains the original error for a failed edit', async () => {
    await mount();
    const pending = Promise.withResolvers();
    chats.updateChatMessage.mockReturnValueOnce(pending.promise);
    expect(await current.send('  ', null, null)).toBe(false);
    expect(await current.send('Edit', peer, null)).toBe(false);
    expect(await current.send('Edit', { ...mine, deletedAtIso: chat.dateIso }, null)).toBe(false);
    let operation;
    act(() => { operation = current.send('  Corrected  ', mine, null); });
    expect(current.busy).toBe(true);
    expect(await current.send('Second', mine, null)).toBe(false);
    expect(chats.updateChatMessage).toHaveBeenCalledExactlyOnceWith(chat, 'mine', { text: 'Corrected' });
    await act(async () => { pending.resolve(null); await operation; });
    expect(current.busy).toBe(false);
    expect(current.error).toBe('chat.send.failed');
    expect(thread.current.upsertConvertedVisibleItem).not.toHaveBeenCalled();
  });

  it('recovers a failed deep link and exposes participants, pins, reaction details and a cancellable reply', async () => {
    chats.queryChatById.mockRejectedValueOnce(new Error('offline'));
    const click = selector => act(async () => document.querySelector(selector).click());
    await act(async () => root.render(<Chat services={services} user={{ id: 'alice', name: 'Alice' }}
      t={key => key} params={{ chatId: 'room' }}/>));
    expect(host.querySelector('[role=alert]').textContent).toBe('chat.unavailable');
    await click('.chat-channels > .row button');
    expect(chats.queryChatById).toHaveBeenCalledTimes(2);
    await click('[data-guide-item="chat-header-members"]');
    expect(host.querySelector('.chat-supplement').textContent).toContain('Bob');
    await click('[role=dialog][aria-label=members] .ui-popup__close');
    await click('[data-guide-item="chat-header-pins"]');
    expect(host.querySelector('.chat-supplement').textContent).toContain('Answer');
    await click('[aria-label="chat.pins.close.aria"]');
    await click('[data-chat-message-id=peer] [aria-label="chat.reactions.title"]');
    expect(host.querySelector('[role=dialog][aria-label="chat.reactions.title"]').textContent).toContain('Alice');
    await click('[aria-label="chat.reactions.close.aria"]');
    await click('[data-chat-message-id=peer] .message-bubble');
    await click('[data-chat-message-id=peer] .row > button:first-child');
    expect(host.querySelector('.chat-composer').textContent).toContain('Bob · Question');
    await click('[aria-label="chat.reply.cancel.aria"]');
    expect(host.querySelector('.chat-composer').textContent).not.toContain('Question');
    expect(chats.sendChatMessageWithAttachments).not.toHaveBeenCalled();
  });

  const renderChat = (chatId = 'room') => act(async () => root.render(
    <Chat services={services} user={{ id: 'alice', name: 'Alice' }} t={key => key} params={{ chatId }}/>
  ));
  const clickButton = selector => act(async () => document.querySelector(selector).click());
  const setDraft = value => act(() => {
    const input = host.querySelector('textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  it('ignores a late success and failure for rooms superseded by a more recent deep link', async () => {
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    chats.queryChatById.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await renderChat('one');
    expect(host.querySelector('.chat-list').hasAttribute('inert')).toBe(true);
    await renderChat('two');
    await renderChat();
    await act(async () => { first.resolve({ ...chat, id: 'one' }); second.reject(new Error('offline')); });
    expect(host.querySelector('.conversation').dataset.chatId).toBe('room');
    expect(host.querySelector('.chat-channels [role=alert]')).toBeNull();
    expect(chats.watchChatEvents).toHaveBeenCalledOnce();
  });

  it('binds the call toolbar and shows remote typing until the connection is lost', async () => {
    services.calls.available.set(true);
    services.calls.supported = () => true;
    services.calls.show = vi.fn();
    chat.members.push({ id: 'casey', initials: 'CW' });
    await renderChat();
    await clickButton('[aria-label="chat.call.open"]');
    expect(services.calls.show).toHaveBeenCalledOnce();
    await clickButton('[data-guide-item="chat-header-members"]');
    expect(host.querySelector('.chat-supplement').textContent).toContain('CW');
    await clickButton('[role=dialog][aria-label=members] .ui-popup__close');
    emit('typing', { typing: { userId: 'bob', userName: 'Bob', typing: true } });
    emit('typing', { typing: { userId: 'casey', userInitials: 'CW', typing: true } });
    expect(host.textContent).toContain('Bob, CW is typing');
    emit('disconnected');
    act(() => services.runtime.isDataSourceAvailable.set(false));
    expect(host.textContent).toContain('chat.reconnecting');
    expect(host.textContent).not.toContain('is typing');
    await act(async () => receive({ type: 'reconnected', chatId: chat.id }));
    expect(host.textContent).not.toContain('chat.reconnecting');
  });

  it('navigates to a reply and sorted pins, excluding a deleted pinned message', async () => {
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: value => value });
    mine.replyTo = { id: peer.id, text: peer.text, sender: peer.sender };
    mine.editedAtIso = chat.dateIso;
    peer.pinnedAtIso = '2026-10-11T10:03:00Z';
    rows.push({ ...mine, id: 'gone', deletedAtIso: chat.dateIso, text: 'Hidden' });
    await renderChat();
    const target = host.querySelector('[data-chat-message-id=peer]');
    target.scrollIntoView = vi.fn();
    expect(host.querySelector('[data-chat-message-id=gone] button').disabled).toBe(true);
    expect(host.textContent).not.toContain('Hidden');
    expect(host.textContent).toContain('chat.edited');
    await clickButton('.message-reply');
    expect(document.activeElement).toBe(target.querySelector('.message-bubble'));
    await clickButton('[data-guide-item="chat-header-pins"]');
    const pins = host.querySelectorAll('.chat-supplement button.row');
    expect(pins).toHaveLength(2);
    expect(pins[0].textContent).toContain('Question');
    await act(async () => pins[0].click());
    expect(target.scrollIntoView).toHaveBeenCalledTimes(2);
    expect(host.querySelector('.chat-supplement')).toBeNull();
  });

  it('replaces only the trailing emoji token and reserves Enter for desktop, outside IME composition', async () => {
    await renderChat();
    const input = host.querySelector('textarea');
    const enter = options => act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ...options }));
    });
    setDraft('Hi :)');
    const suggestion = host.querySelector('[aria-label="chat.emoji.suggestions.aria"] button');
    expect(suggestion.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))).toBe(false);
    await act(async () => suggestion.click());
    expect(input.value).toBe('Hi 🙂');
    expect(document.activeElement).toBe(input);
    await enter({ shiftKey: true });
    await enter({ isComposing: true });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await enter();
    expect(chats.sendChatMessageWithAttachments).not.toHaveBeenCalled();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    await enter();
    expect(chats.sendChatMessageWithAttachments).toHaveBeenCalledExactlyOnceWith(chat, 'Hi 🙂', [], expect.any(String), null);
    expect(input.value).toBe('');
  });

  it('starts a new delivery after saving an edit even when the previous send timed out', async () => {
    const send = chats.sendChatMessageWithAttachments;
    send.mockResolvedValueOnce(null).mockImplementation(async (_chat, text, _files, clientId) =>
      ({ ...mine, id: clientId, clientId, text }));
    await renderChat();
    const submit = () => clickButton('[data-guide-field="chat-send"]');
    setDraft('OK');
    await submit();
    expect(host.textContent).toContain('chat.send.failed');
    const firstId = send.mock.calls[0][3];
    // The server saved the message but its acknowledgement arrived after the timeout.
    emit('ack', { message: { ...mine, id: firstId, clientId: firstId, text: 'OK' } });

    await clickButton('[data-chat-message-id=mine] .message-bubble');
    await clickButton('[data-chat-message-id=mine] .row [aria-label="chat.message.actions.aria"]');
    await clickButton('[data-guide-item="chat-message-edit-mine"]');
    setDraft('Corrected answer');
    await submit();
    expect(chats.updateChatMessage).toHaveBeenCalledExactlyOnceWith(chat, mine.id, { text: 'Corrected answer' });
    expect(host.querySelector('textarea').value).toBe('');

    setDraft('OK');
    await submit();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][3]).not.toBe(firstId);
    expect(Array.from(host.querySelectorAll('.message-text')).filter(row => row.textContent === 'OK')).toHaveLength(2);
  });

  it('switches from a reply to edit mode and can cancel the edit before retrying a timed-out message', async () => {
    mine.deliveryState = 'timed-out';
    await renderChat();
    const bubble = '[data-chat-message-id=mine] .message-bubble';
    const action = async name => {
      await clickButton(bubble);
      await clickButton('[data-chat-message-id=mine] .row [aria-label="chat.message.actions.aria"]');
      await clickButton('[data-guide-item="chat-message-' + name + '-mine"]');
    };
    await clickButton(bubble);
    await clickButton('[data-chat-message-id=mine] .row > button:first-child');
    expect(host.querySelector('.chat-composer').textContent).toContain('yourself · Answer');
    await action('edit');
    expect(host.querySelector('.chat-composer').textContent).not.toContain('yourself');
    expect(host.querySelector('textarea').value).toBe('Answer');
    setDraft('Discard');
    await clickButton('[aria-label="chat.message.edit.cancel.aria"]');
    expect(host.querySelector('textarea').value).toBe('');
    expect(chats.updateChatMessage).not.toHaveBeenCalled();
    await action('resend');
    expect(chats.sendChatMessageWithAttachments).toHaveBeenCalledExactlyOnceWith(chat, 'Answer', [], 'mine', undefined);
  });

  it('keeps reaction details on the live message and closes them after a deletion', async () => {
    await renderChat();
    await clickButton('[data-chat-message-id=peer] [aria-label="chat.reactions.title"]');
    const details = () => host.querySelector('[role=dialog][aria-label="chat.reactions.title"]');
    expect(details().textContent).toContain('Alice');
    const changed = { ...peer, reactions: [{ userId:'bob', userName:'Bob', emoji:'❤️' }] };
    emit('message', { message: changed });
    expect(details().textContent).toContain('Bob');
    expect(details().textContent).not.toContain('Alice');
    emit('read', { read: { userId:'bob', messageIds:['missing','peer','mine','peer'] } });
    expect(details().textContent).toContain('Bob');
    emit('message', { message: { ...changed, deletedAtIso:chat.dateIso } });
    expect(details()).toBeNull();
  });

  it('discards a reply click when a deletion arrives before the selected bubble has repainted', async () => {
    await renderChat();
    await clickButton('[data-chat-message-id=peer] .message-bubble');
    const reply = host.querySelector('[data-chat-message-id=peer] .row > button:first-child');
    await act(async () => {
      receive({ type: 'message', chatId: chat.id, message: { ...peer, deletedAtIso: chat.dateIso } });
      reply.click();
    });
    expect(host.querySelector('[data-chat-message-id=peer] .message-bubble').disabled).toBe(true);
    expect(host.querySelector('[aria-label="chat.reply.cancel.aria"]')).toBeNull();
    expect(host.querySelector('.chat-composer').textContent).not.toContain('Question');
    expect(chats.sendChatMessageWithAttachments).not.toHaveBeenCalled();
  });

  it('disables reply, reactions and the action menu while a send is pending', async () => {
    const delivery = Promise.withResolvers();
    chats.sendChatMessageWithAttachments.mockReturnValueOnce(delivery.promise);
    await renderChat();
    setDraft('Sending');
    await clickButton('[data-guide-field=chat-send]');
    await clickButton('[data-chat-message-id=peer] .message-bubble');
    const actions = '[data-chat-message-id=peer] .row > button:first-child';
    const reply = host.querySelector(actions);
    expect(reply.disabled).toBe(true);
    expect(host.querySelector('.message [aria-pressed]').disabled).toBe(true);
    expect(host.querySelector('[data-chat-message-id=peer] .row [aria-label="chat.message.actions.aria"]').disabled).toBe(true);
    await clickButton(actions);
    expect(host.querySelector('[aria-label="chat.reply.cancel.aria"]')).toBeNull();
    await act(async () => delivery.resolve(mine));
    await clickButton(actions);
    expect(host.querySelector('[aria-label="chat.reply.cancel.aria"]')).toBeTruthy();
    expect(chats.sendChatMessageWithAttachments).toHaveBeenCalledOnce();
  });

  it('toggles message actions and applies quick reactions and emoji menu selections', async () => {
    await renderChat();
    const bubble = '[data-chat-message-id=peer] .message-bubble';
    await clickButton(bubble);
    await clickButton(bubble);
    expect(host.querySelector('.message [aria-pressed]')).toBeNull();
    await clickButton(bubble);
    await clickButton('.message [aria-pressed]');
    await clickButton('.message-reactions > button');
    expect(chats.updateChatMessage).toHaveBeenCalledWith(chat, 'peer', { reactionEmoji: '❤️' });
    await clickButton(bubble);
    await clickButton('.message [aria-pressed]');
    await clickButton('[aria-label="chat.emoji.search"]');
    const smile = [...document.querySelectorAll('.app-menu__tabs-items [data-guide-item]')]
      .find(button => button.dataset.guideItem === 'emoji:😀');
    await act(async () => smile.click());
    expect(chats.updateChatMessage).toHaveBeenLastCalledWith(chat, 'peer', { reactionEmoji: '😀' });
  });

  it('reports watcher and call signaling failures separately, without leaving a stale error after closing', async () => {
    const late = Promise.withResolvers();
    services.calls.error = signal(null);
    services.calls.bindChat = vi.fn().mockRejectedValueOnce(new Error('signaling')).mockResolvedValue(null);
    chats.watchChatEvents.mockRejectedValueOnce(new Error('socket'));
    await mount();
    expect(current.error).toBe('chat.connection.failed');
    expect(services.calls.error()).toBe('chat.call.error.signaling');
    act(() => root.render(null));
    services.calls.error.set(null);
    chats.watchChatEvents.mockReturnValueOnce(late.promise);
    services.calls.bindChat.mockReturnValueOnce(late.promise);
    await mount();
    act(() => root.render(null));
    await act(async () => late.reject(new Error('closed')));
    expect(services.calls.error()).toBeNull();
  });

  it('retries failed receipts, ignoring empty acknowledgements, unchanged readers and late read or send responses', async () => {
    const read = Promise.withResolvers(), edit = Promise.withResolvers();
    chats.markChatRead = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null)
      .mockReturnValueOnce(read.promise);
    chats.updateChatMessage.mockReturnValueOnce(edit.promise);
    const unread = { ...peer, readBy: [] };
    await mount();
    emit('ack');
    emit('read', { read: { userId: 'alice', messageIds: [peer.id] } });
    expect(thread.current.patchVisibleItemsByKey.mock.calls[0][1](peer)).toBe(peer);
    await act(async () => current.visibleMessages([unread]));
    expect(current.error).toBe('chat.read.failed');
    emit('error');
    expect(current.error).toBe('chat.update.failed');
    await act(async () => current.visibleMessages([unread]));
    current.visibleMessages([unread]);
    expect(chats.markChatRead).toHaveBeenCalledTimes(3);
    let response;
    act(() => { response = current.mutate(mine, 'pin'); });
    expect(await current.mutate(mine, 'unsend')).toBe(false);
    expect(chats.updateChatMessage).toHaveBeenCalledOnce();
    act(() => root.render(null));
    edit.resolve(mine);
    read.resolve({ userId: 'alice', messageIds: ['peer'], unread: 0 });
    expect(await response).toBe(false);
    expect(thread.current.upsertConvertedVisibleItem).not.toHaveBeenCalled();
    expect(channels.current.patchVisibleItem).not.toHaveBeenCalled();
  });

  it('keeps the first chat day in the sticky header and adds one heading for the previous day', async () => {
    const previous = {...chat, id: 'archive', title: 'Archive', dateIso: '2026-10-10T10:00:00Z'};
    chats.queryActivitiesChatPage = async () => ({ items: [chat, previous], total: 2 });
    await renderChat('');
    const list = host.querySelector('.chat-channels');
    const header = list.querySelector('.smart-list__sticky-label').textContent.trim();
    const markers = list.querySelectorAll('.smart-list__group-marker');
    expect(list.querySelectorAll('[data-single-row-id]')).toHaveLength(2);
    expect(markers).toHaveLength(1);
    expect(header).not.toBe('');
    expect(markers[0].textContent.trim()).not.toBe(header);
  });

  it('uses the missing date label for an undated conversation', async () => {
    delete chat.dateIso;
    await renderChat('');
    expect(host.querySelector('.chat-channels .smart-list__sticky-label').textContent.trim()).toBe('Date unavailable');
  });

  it('opens a room directly from the channel list and safely handles a missing roster', async () => {
    await renderChat('');
    delete chat.members;
    await clickButton('.chat-channels [data-single-row-id]');
    expect(host.querySelector('.conversation').dataset.chatId).toBe('room');
    expect(chats.queryChatById).not.toHaveBeenCalled();
    await clickButton('[data-guide-item="chat-header-members"]');
    expect(host.querySelector('.chat-supplement [data-single-row-id]')).toBeNull();
  });

  it('localizes a reply to the current account and moves focus to the original message', async () => {
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: value => value });
    peer.replyTo = { id: mine.id, sender: 'yourself', text: mine.text };
    await act(async () => root.render(<Chat services={services} user={{ id: 'alice', name: 'Alice' }}
      t={key => key === 'yourself' ? 'You' : key} params={{ chatId: chat.id }}/>));
    expect(host.querySelector('.message-reply').textContent).toBe('You · Answer');
    await clickButton('.message-reply');
    expect(document.activeElement).toBe(host.querySelector('[data-chat-message-id=mine] .message-bubble'));
  });

  it('continues updating unread counters when the visible thread has been detached', async () => {
    await mount();
    const previous = thread.current;
    thread.current = null;
    emit('read', { read: { userId: 'alice', messageIds: [peer.id], unread: 2 } });
    emit('message', { message: mine });
    expect(channels.current.patchVisibleItem).toHaveBeenCalledWith(chat.id, expect.any(Function));
    expect(previous.patchVisibleItemsByKey).not.toHaveBeenCalled();
    expect(previous.upsertConvertedVisibleItem).not.toHaveBeenCalled();
  });

  it('does not publish read or delivery failures from an abandoned conversation into the reopened room', async () => {
    const read = Promise.withResolvers(), send = Promise.withResolvers();
    chats.markChatRead = vi.fn().mockReturnValueOnce(read.promise);
    chats.sendChatMessageWithAttachments.mockReturnValueOnce(send.promise);
    await mount();
    current.visibleMessages([{ ...peer, readBy: [] }]);
    let response;
    act(() => { response = current.send('Hello', null, null); });
    expect(current.busy).toBe(true);
    act(() => root.render(null));
    await mount();
    await act(async () => {
      read.reject(new Error('old read'));
      send.reject(new Error('old delivery'));
      expect(await response).toBe(false);
    });
    expect(current.error).toBe('');
    expect(current.busy).toBe(false);
    expect(thread.current.upsertConvertedVisibleItem).not.toHaveBeenCalled();
  });
});
