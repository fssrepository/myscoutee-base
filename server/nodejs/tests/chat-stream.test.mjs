import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './support/chat-rooms.mjs';
import { MongoServerError } from 'mongodb';
import { activityRecipients, messageDelivery, publish } from '../domain/chat/messages.mjs';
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

test('delivery projects each direction of a block without leaking the actor view', async t => {
  const { db, rows, reads } = fixture(t);
  rows.users = [
    { userId: 's', blockedUserIds: ['c', 'outside'] }, { userId: 'a', blockedUserIds: ['s'] },
    { userId: 'b' }, { userId: 'c' }, { userId: 'other', blockedUserIds: ['b'] },
  ];
  const copies = ['a', 'b', 'c'].map(ownerUserId => ({ ownerUserId, channelType: 'contact', memberIds: ['other'] }));
  const message = { chatId: 'room', id: 'm', sender: 'Alex', senderAvatar: { id: 's' }, text: 'shared', clientId: 'private' };
  const { event, view } = await messageDelivery(db, message, rows.users[1], copies);
  assert.equal(reads.length, 1);
  assert.deepEqual(new Set(reads[0][1].userId.$in), new Set(['s', 'a', 'b', 'c', 'other']));
  assert.deepEqual(event.recipientIds, { a: true, b: true, c: true });
  assert.equal(event.mine, undefined);
  assert.deepEqual(Object.keys(event.viewerMessages).sort(), ['a', 'c']);
  assert.equal(view.senderHidden, true);
  assert.equal(view.clientId, '');
  for (const id of ['a', 'c']) assert.deepEqual(JSON.parse(frame(event, id)).message, view);
  assert.equal(JSON.parse(frame(event, 'b')).message.senderName, 'Alex');
  assert.equal(frame(event, 'other'), null);
  const ordinary = await messageDelivery(db, message, rows.users[2], []);
  assert.equal(ordinary.event.viewerMessages, undefined);
  assert.equal(ordinary.event.recipientIds, undefined);
});

test('activity excludes current blocks and skips a failed audience check', async t => {
  const { db, rows, reads } = fixture(t);
  rows.users = [{ userId: 's', blockedUserIds: ['a'] }, { userId: 'b', blockedUserIds: ['s'] }];
  const rooms = ['s', 'a', 'b', 'c'].map(ownerUserId => ({ ownerUserId, channelType: 'contact' }));
  assert.deepEqual(await activityRecipients(db, [], 's'), {});
  assert.deepEqual(await activityRecipients(db, rooms.slice(0, 2), 's'), { s: true, a: true });
  assert.equal(reads.length, 0);
  const sent = [];
  const req = { db, server: { redis: { sendCommand: args => sent.push(JSON.parse(args[7])) } } };
  await publish(req, { type: 'read', senderId: 's' }, rooms);
  assert.deepEqual(sent[0].recipientIds, { s: true, c: true });
  assert.deepEqual(reads[0][1].$or[1], { userId: { $in: ['s', 'a', 'b', 'c'] }, blockedUserIds: 's' });
  rooms[0].contactGroup = true;
  assert.deepEqual(await activityRecipients(db, rooms.slice(0, 2), 's'), { s: true });
  rooms[0].channelType = 'event';
  rows.users = new MongoServerError({ message: 'read' });
  await publish(req, { type: 'typing', senderId: 's' }, rooms);
  assert.equal(sent.length, 1);
  rows.users = new Error('unexpected');
  await assert.rejects(activityRecipients(db, rooms, 's'), /unexpected/);
});
