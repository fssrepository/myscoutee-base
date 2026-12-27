import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export function applyReceipt(messages, receipt) {
  const ids = new Set(receipt.messageIds);
  const reader = {
    id: receipt.userId, initials: receipt.userInitials, gender: receipt.userGender,
    imageUrl: receipt.userImageUrl
  };
  return messages.map(message =>
    ids.has(message.id) && !message.readBy.some(person => person.id === reader.id)
      ? { ...message, readBy: [...message.readBy, reader] }
      : message);
}

export function messageAttempt(previous, text, replyTo) {
  const replyId = replyTo?.id ?? '';
  if (previous?.text === text && previous.replyId === replyId) return previous;
  return { text, replyId, clientId: crypto.randomUUID() };
}

export function useConversation({ services, chat, userId, channels, thread }) {
  const { chats, notificationCenter, calls } = services;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(true);
  const [typing, setTyping] = useState([]);
  const pending = useRef(new Set());
  const localTyping = useRef(null);
  const retry = useRef(null);
  const active = useRef(false);
  const sending = useRef(false);
  const query = useMemo(() => ({ filters: { chatId: chat.id } }), [chat.id]);

  const updateChannel = useCallback(receipt => {
    if (receipt.userId === userId && typeof receipt.unread === 'number') {
      channels.current?.patchVisibleItem(chat.id, item => ({ ...item, unread: receipt.unread }));
    }
  }, [channels, chat.id, userId]);

  const receiveReceipt = useCallback(receipt => {
    if (!active.current) return;
    updateChannel(receipt);
    const list = thread.current;
    if (!list) return;
    const items = list.itemsSnapshot();
    const next = applyReceipt(items, receipt);
    if (next.some((message, index) => items[index] !== message)) list.replaceVisibleItems(next);
  }, [thread, updateChannel]);

  const read = useCallback(async ids => {
    const unread = ids.filter(id => !pending.current.has(id));
    if (!unread.length) return;
    unread.forEach(id => pending.current.add(id));
    try {
      const receipt = await chats.markChatRead(chat, unread);
      if (receipt) receiveReceipt(receipt);
    } catch { if (active.current) setError('chat.read.failed'); }
    finally { unread.forEach(id => pending.current.delete(id)); }
  }, [chat, chats, receiveReceipt]);

  const visibleMessages = useCallback(messages => {
    const unread = messages.filter(message => !message.mine && !message.deletedAtIso &&
      !message.readBy.some(reader => reader.id === userId));
    if (unread.length) void read(unread.map(message => message.id));
  }, [read, userId]);

  const loadPage = useCallback(async (query, context) => {
    const token = notificationCenter.captureUnreadSyncToken();
    const page = await chats.queryChatMessagesPage(chat, query);
    context?.signal?.throwIfAborted();
    if (typeof page.notificationUnread === 'number') {
      notificationCenter.applyRealtimeUnreadCount(token, page.notificationUnread);
    }
    if (!page.readReceipt) return page;
    updateChannel(page.readReceipt);
    return { ...page, items: applyReceipt(page.items, page.readReceipt) };
  }, [chat, chats, notificationCenter, updateChannel]);

  const applyMessage = useCallback(message => {
    const list = thread.current;
    if (!list) return;
    list.upsertConvertedVisibleItem(message);
  }, [thread]);

  const stopTyping = useCallback(() => {
    if (localTyping.current === null) return;
    clearTimeout(localTyping.current);
    localTyping.current = null;
    void chats.sendChatTyping(chat, false).catch(() => {});
  }, [chats, chat]);

  function sendTyping(draft) {
    if (!draft.trim()) return stopTyping();
    if (localTyping.current === null) void chats.sendChatTyping(chat, true).catch(() => {});
    else clearTimeout(localTyping.current);
    localTyping.current = setTimeout(stopTyping, 1800);
  }

  useEffect(() => {
    active.current = true;
    const timers = new Map();
    let closed = false;
    let disconnect;
    function clearTyping() {
      timers.forEach(timer => clearTimeout(timer));
      timers.clear();
    }
    function onTyping(person) {
      if (person.userId === userId) return;
      clearTimeout(timers.get(person.userId));
      timers.delete(person.userId);
      setTyping(previous => [
        ...previous.filter(item => item.userId !== person.userId),
        ...(person.typing ? [person] : [])
      ]);
      if (person.typing) timers.set(person.userId, setTimeout(() => onTyping({ ...person, typing: false }), 3200));
    }
    function receive(event) {
      if (closed || event.chatId !== chat.id) return;
      switch (event.type) {
        case 'ack':
        case 'message':
          if (event.message) {
            applyMessage(event.message);
            visibleMessages([event.message]);
          }
          break;
        case 'read': receiveReceipt(event.read); break;
        case 'typing': onTyping(event.typing); break;
        case 'disconnected':
          setConnected(false);
          clearTyping();
          setTyping([]);
          break;
        case 'reconnected':
          setConnected(true);
          void thread.current?.refreshVisibleItems();
          break;
        case 'error': setError('chat.update.failed'); break;
      }
    }
    void chats.watchChatEvents(chat, receive).then(stop => {
      if (closed) stop();
      else disconnect = stop;
    }).catch(() => { if (!closed) setError('chat.connection.failed'); });
    void calls.bindChat(chat).catch(() => { if (!closed) calls.error.set('chat.call.error.signaling'); });
    return () => {
      closed = true;
      active.current = false;
      stopTyping();
      clearTyping();
      disconnect?.();
      void calls.bindChat(null);
    };
  }, [applyMessage, calls, chat, chats, visibleMessages, receiveReceipt, stopTyping, thread, userId]);

  async function commit(operation, failure) {
    if (sending.current) return false;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await operation();
      if (!active.current) return false;
      if (!result) throw new Error(failure);
      applyMessage(result);
      return true;
    } catch { if (active.current) setError(failure); return false; }
    finally {
      sending.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function send(text, edit, reply) {
    if (sending.current || !text.trim()) return false;
    stopTyping();
    const normalized = text.trim();
    if (edit && (!edit.mine || edit.deletedAtIso)) return false;
    const saved = await commit(() => {
      if (edit) return chats.updateChatMessage(chat, edit.id, { text: normalized });
      retry.current = messageAttempt(retry.current, normalized, reply);
      return chats.sendChatMessageWithAttachments(chat, normalized, [], retry.current.clientId, reply);
    }, 'chat.send.failed');
    if (saved) retry.current = null;
    return saved;
  }

  function mutate(message, action, emoji) {
    const current = thread.current?.itemsSnapshot().find(item => item.id === message.id);
    if (!current || current.deletedAtIso) return;
    if (action === 'resend' && current.mine && current.deliveryState === 'timed-out') {
      return commit(() => chats.sendChatMessageWithAttachments(chat, current.text, current.attachments ?? [],
        current.clientId ?? current.id, current.replyTo), 'chat.send.failed');
    }
    const mine = current.reactions?.find(reaction => reaction.userId === userId);
    let change;
    if (action === 'pin') change = { pinned: !current.pinnedAtIso };
    else if (action === 'unsend' && current.mine) change = { deleted: true };
    else if (action === 'react' && emoji) change = { reactionEmoji: mine?.emoji === emoji ? null : emoji };
    else return;
    return commit(() => chats.updateChatMessage(chat, current.id, change), 'chat.update.failed');
  }

  return { connected, typing, error, busy, query, loadPage, visibleMessages, sendTyping, send, mutate };
}
