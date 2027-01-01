import assert from 'node:assert/strict';
import test from 'node:test';
import { frame } from '../domain/chat/socket.mjs';

test('private views stay separate from cached sender and recipient frames', () => {
  const hidden = { senderHidden: true, text: 'masked', mine: false };
  const shared = { senderId: 's', senderName: 'Alex', text: 'shared' };
  const event = {
    type: 'message', chatId: 'room', ...shared, viewerMessages: { a: hidden },
    recipientIds: { a: true, b: true, s: true, c: false },
  };
  const cache = new Map();
  for (const id of ['b', 'a', 's', 'a', 'b']) {
    const data = JSON.parse(frame(event, id, cache));
    assert.deepEqual(data.message, id === 'a' ? hidden : { ...shared, mine: id === 's' });
  }
  assert.equal(cache.size, 2);
  assert.equal(frame(event, 'c', cache), null);
  assert.equal(frame(event, 'other', cache), null);
  assert.equal(JSON.parse(frame({ ...shared, type: 'message', chatId: 'room' }, 's')).message.mine, true);
});

test('read and typing frames only include the permitted identity', () => {
  const event = { type: 'read', chatId: 'room', senderId: 's', messageIds: ['m'], recipientIds: { b: true } };
  assert.equal(frame(event, 'a'), null);
  assert.deepEqual(JSON.parse(frame(event, 'b')).read, { userId: 's', messageIds: ['m'] });
  const typing = { ...event, type: 'typing', typing: true };
  assert.deepEqual(JSON.parse(frame(typing, 'b')).typing, { userId: 's', typing: true });
});
