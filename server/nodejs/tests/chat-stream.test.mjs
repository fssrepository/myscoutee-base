import assert from 'node:assert/strict';
import test from 'node:test';
import { nameUUID } from '../common/bootstrap.mjs';
import { fixture } from './support/chat-rooms.mjs';
import { MongoServerError } from 'mongodb';
import { activityRecipients, mark, messageChange, messageDelivery, publish, write } from '../domain/chat/messages.mjs';
import { frame, receive } from '../domain/chat/socket.mjs';

test('editing preserves original spacing and does not mutate prior history before a successful write', () => {
  const actor = { uid: 'a', name: 'Alex' };
  const msg = { senderAvatar: { id: 'a' }, previousText: [{ text: 'first' }], text: ' old ', editedAtIso: 'at' };
  const change = action => messageChange(msg, action, { text: ' new ' }, [], actor, 'now');
  assert.deepEqual(change('edit').previousText, [{ text: 'first' }, { text: ' old ', editedAtIso: 'at' }]);
  assert.deepEqual(msg.previousText, [{ text: 'first' }]);
  delete msg.text;
  assert.equal(change('edit').previousText[1].text, '');
  assert.throws(() => change('send'), { statusCode: 404 });
});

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

test('socket activity resolves names and distinct ids only in an accessible room', async t => {
  const { db, rows, reads } = fixture(t);
  rows.chats = [{ ownerUserId: 'viewer', id: 'room', channelType: 'contact' }];
  const sent = [];
  const req = { db, server: { redis: { sendCommand: async args => sent.push(JSON.parse(args[7])) } } };
  const user = { userId: 'viewer', gender: ' Female ' };
  await receive(req, user, 'room', { type: ' TYPING ', typing: true });
  assert.deepEqual(sent[0], {
    type: 'typing', chatId: 'room', senderId: 'viewer', senderName: 'viewer', senderInitials: 'VI',
    senderGender: 'woman', typing: true, recipientIds: { viewer: true },
  });
  await receive(req, { ...user, name: ' Ada Smith ' }, 'room', { type: 'typing' });
  assert.equal(sent[1].senderInitials, 'AS');
  assert.equal(sent[1].typing, false);
  rows.chatMessages = { toArray: async () => [] };
  for (const messageIds of [[], [' ', null], [' m ', 'm', '', '0']])
    await receive(req, user, 'room', { type: 'read', messageIds });
  assert.deepEqual(reads.filter(([table]) => table === 'chatMessages'), [
    ['chatMessages', { chatId: 'room', id: { $in: ['m', '0'] } }],
  ]);
  rows.chats = [];
  await assert.rejects(receive(req, user, 'room', { type: 'typing' }), { statusCode: 404 });
  assert.equal(sent.length, 2);
});

test('activity excludes current blocks and skips a failed audience check', async t => {
  const { db, rows, reads } = fixture(t);
  rows.users = [{ userId: 's', blockedUserIds: ['a'] }, { userId: 'b', blockedUserIds: ['s'] }];
  const rooms = ['s', 'a', 'b', 'c'].map(ownerUserId => ({ ownerUserId, channelType: 'contact' }));
  assert.deepEqual(await activityRecipients(db, [], 's'), {});
  assert.deepEqual(await activityRecipients(db, rooms.slice(0, 2), 's'), { s: true, a: true });
  assert.equal(reads.length, 0);
  const sent = [];
  const req = { db, server: { redis: { sendCommand: async args => sent.push(JSON.parse(args[7])) } } };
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

test('read receipts count only modified rows and use the persisted channel and parent inbox', async () => {
  const events = [], updates = [], notifications = [], counters = [], matches = [];
  const user = { userId: 'v', name: 'Viewer Alex', gender: 'Female', images: [' photo '], accountUserId: 'parent' };
  const chat = { ownerUserId: 'v', id: 'room', channelType: 'contact', unread: 10 };
  let before = { ...chat, unread: 3, channelType: 'supportCase' }, seen = 0, alerts = 1;
  const tables = {
    chatMessages: {
      updateOne: (match, change) => {
        updates.push([match, change]);
        return { modifiedCount: Number(match.id !== 'race') };
      },
      updateMany: match => { updates.push([match]); return { modifiedCount: seen }; },
    },
    userNotifications: { updateMany: match => { notifications.push(match); return { modifiedCount: alerts }; } },
    users: { updateOne: (match, change) => counters.push([match.userId, change.$inc]) },
    chats: { findOneAndUpdate: (match, steps) => { matches.push([match, steps]); return before; } },
  };
  const req = { db: { collection: key => tables[key] }, server: { redis: { sendCommand: async args => events.push(JSON.parse(args[7])) } } };
  const rows = [
    { id: '' }, { id: 'own', senderAvatar: { id: ' v ' } }, { id: 'gone', deletedAtIso: 'now' },
    { id: 'already', readBy: [{ id: ' v ' }] }, { id: 'indexed', messageReadByUserIds: ['v'] },
    { id: 'race' }, { id: 'first' }, { id: 'second', readBy: [], messageReadByUserIds: [] },
  ];
  const receipt = await mark(req, user, chat, rows, false);
  assert.deepEqual(receipt.messageIds, ['first', 'second']);
  assert.equal(receipt.unread, 1);
  assert.equal(receipt.userImageUrl, 'photo');
  assert.deepEqual(rows[6].readBy, [{ id: 'v', initials: 'VA', gender: 'woman' }]);
  assert.deepEqual(rows[7].messageReadByUserIds, ['v']);
  assert.deepEqual(updates.map(([q]) => q.id), ['race', 'first', 'second']);
  assert.deepEqual(updates[0][0].deletedAtIso, { $in: [null, ''] });
  assert.equal(rows[5].readBy, undefined);
  assert.deepEqual(notifications[0]['payload.messageId'].$in, receipt.messageIds);
  assert.equal(notifications[0].recipientUserId, 'parent');
  assert.deepEqual(counters, [['parent', { 'activities.notifications': -1 }],
    ['v', { 'activities.chats': -2, 'activities.chat.all': -2, 'activities.chat.appSupport': -2 }]]);
  assert.deepEqual(matches[0][1][0].$set.unread.$max[1].$subtract, ['$unread', 2]);
  assert.deepEqual(events[0].messageIds, receipt.messageIds);
  assert.equal(await mark(req, user, chat, rows, false, 'race'), null);
  assert.equal(notifications.length, 1);
  assert.equal(events.length, 1);

  alerts = 0;
  before = null;
  assert.equal(await mark(req, user, { ...chat, unread: 0 }, [], true), null);
  assert.equal(await mark(req, user, { ...chat, unread: 0 }, [{ id: 'race' }], true), null);
  assert.equal((await mark(req, user, chat, [], true)).unread, 0);
  assert.equal(events.length, 1);
  before = chat;
  seen = 2;
  const all = await mark(req, user, chat, [{ id: 'm' }], true);
  assert.equal(all.unread, 0);
  assert.equal(updates.at(-1)[0].id, undefined);
  assert.equal(notifications.at(-1)['payload.messageId'], undefined);
  assert.equal(counters.at(-1)[1]['activities.chat.contacts'], -10);
  assert.equal(matches.at(-1)[1][0].$set.unread, 0);
  await mark(req, { userId: 'v' }, { ...chat, ownerUserId: 'other' }, [{ id: 'm' }], false);
  assert.equal(matches.length, 3);
});

test('send and changes refresh the preview, reaction ids and attachment keys without debiting twice', async t => {
  const { db, rows } = fixture(t);
  const viewer = { userId: 'v', name: 'Viewer Alex', gender: 'Female' };
  const room = { _id: 'mine', id: 'room', ownerUserId: 'v', unread: 2, channelType: 'contact' };
  rows.users = [viewer, { userId: 'p' }];
  rows.chats = [room];
  rows.accessPolicyDefinitions = [{ permission: 'chat.message', resourceType: 'chat', grants: [] }];
  let stored, latest = true;
  const events = [], summaries = [], counters = [], hidden = [];
  const messages = {
    insertOne(message) { stored = structuredClone(message); },
    findOne(filter) {
      if (filter.id === 'source') {
        assert.deepEqual(filter, { chatId: 'room', id: 'source' });
        assert.deepEqual(stored.replyTo, { id: 'source', sender: '', text: '' });
        return { sender: 'Peer', senderAvatar: { id: 'p' }, text: 'full' };
      }
      return filter.id || latest ? structuredClone(stored) : null;
    },
    updateOne(filter, { $set }) {
      assert.equal(filter._id, stored._id);
      Object.assign(stored, structuredClone($set));
      return { matchedCount: 1 };
    },
    updateMany(filter) { hidden.push(filter); },
  };
  const collection = db.collection;
  db.collection = name => name === 'chatMessages' ? messages : {
    ...collection(name),
    bulkWrite(updates) { (name === 'users' ? counters : summaries).push(updates[0].updateOne); },
    updateMany(filter) { hidden.push(filter); },
  };
  const warnings = [];
  const req = { db, query: {}, log: { warn: message => warnings.push(message) }, server: { redis: {
    async sendCommand(args) {
      events.push(JSON.parse(args[7]));
      if (events.length === 1) throw new Error('stream offline');
    },
  } } };
  const apply = (action, data) => write(req, viewer, 'room', data, action, stored?.id, ' client ');
  for (const attachments of ['bad', [null, { type: 'image', entityId: 'file' }]])
    await assert.rejects(apply('send', { attachments }), { statusCode: 400 });
  assert.equal(stored, undefined);
  const attachments = [
    { type: ' IMAGE ', entityId: ' file ', title: ' Photo ', sizeBytes: -5, lifecycleRevision: 9 },
    { type: 'image', entityId: 'file', id: ' thumb ', previewUrl: ' link ', status: ' unavailable ' },
    { type: 'voice' }, { title: 'missing' }, null,
  ];
  const sent = await apply('send', { attachments, replyTo: { id: ' source ', text: ' excerpt ', sender: 'forged' } });
  assert.deepEqual(sent.replyTo, { id: 'source', text: 'excerpt', sender: 'Peer' });
  assert.equal(stored.replyTo.senderId, 'p');
  assert.equal(warnings.length, 1);
  assert.equal(sent.senderInitials, 'VA');
  assert.equal(sent.senderGender, 'woman');
  const sentAt = new Date(stored.sentAtIso);
  const hour = sentAt.getUTCHours();
  assert.equal(stored.time, (hour % 12 || 12) + ':' + stored.sentAtIso.slice(14, 16) + (hour < 12 ? ' AM' : ' PM'));
  assert.equal(stored.clientId, 'client');
  assert.equal(stored.attachments.length, 2);
  const [image, thumb] = stored.attachments;
  assert.equal(image.title, 'Photo');
  assert.match(image.id, /^[0-9a-f-]{36}$/);
  assert.equal(image.status, 'available');
  assert.equal(image.sizeBytes, 0);
  assert.equal(Object.hasOwn(image, 'lifecycleRevision'), false);
  assert.equal(thumb.id, 'thumb');
  assert.equal(thumb.previewUrl, 'link');
  assert.equal(thumb.status, 'unavailable');
  assert.deepEqual(stored.messageAttachmentKeys, ['image:file']);
  assert.deepEqual(stored.messageReactionUserIds, []);
  assert.equal(summaries[0].update.$set.unread, 0);
  assert.equal(counters[0].update.$inc['activities.chat.contacts'], -2);
  assert.equal((await apply('edit', { text: ' first ' })).text, 'first');
  assert.deepEqual(stored.previousText, [{ text: '', editedAtIso: '' }]);
  const edited = stored.editedAtIso;
  await apply('edit', { text: 'second' });
  assert.deepEqual(stored.previousText[1], { text: 'first', editedAtIso: edited });
  for (const pinned of [true, false]) {
    await apply('pin', { pinned });
    assert.equal(stored.pinnedByUserId, pinned ? 'v' : '');
    assert.equal(Boolean(stored.pinnedAtIso), pinned);
  }
  delete stored.reactions;
  const cleared = await apply('reaction', { emoji: '' });
  assert.deepEqual(cleared.reactions, []);
  assert.deepEqual(stored.messageReactionUserIds, []);
  stored.reactions = [{ userId: ' p ', emoji: 'p' }, { userId: 'v', emoji: 'old' }];
  await apply('reaction', { emoji: ' yes ' });
  assert.deepEqual(stored.messageReactionUserIds, ['p', 'v']);
  assert.equal(stored.reactions[1].userInitials, 'VA');
  assert.equal(stored.reactions[1].userGender, 'woman');
  assert.equal(stored.reactions[1].emoji, 'yes');
  await apply('reaction', { emoji: '' });
  assert.deepEqual(stored.messageReactionUserIds, ['p']);
  delete stored.attachments;
  await apply('attachments', { attachments: [{ type: 'event', entityId: 'e', url: ' event ' }, { type: 'link', url: 'local' }] });
  assert.deepEqual(stored.messageAttachmentKeys, ['event:e']);
  const poll = ids => ({
    type: 'poll', id: 'vote', title: 'Choose',
    description: JSON.stringify({ options: [{ id: 'yes', votes: ids.map(userId => ({ userId })) }] }),
  });
  stored.attachments = [poll(['p', 1]), null];
  const voted = await apply('attachments', { attachments: [poll(['v'])] });
  assert.deepEqual(stored.pollVoterUserIds, ['p', '1', 'v']);
  assert.equal(voted.attachments.length, 1);
  const votes = JSON.parse(voted.attachments[0].description).options[0].votes;
  assert.deepEqual(votes[1], { userId: 1 });
  assert.equal(votes[2].name, 'Viewer Alex');
  assert.equal(summaries.length, 10);
  for (const change of summaries.slice(1)) {
    assert.deepEqual(change.update.$inc, { revision: 1 });
    assert.equal(change.update.$set.unread, undefined);
    assert.deepEqual(change.filter, { _id: 'mine', archivedAtIso: null });
  }
  latest = false;
  await apply('delete', {});
  assert.equal(summaries.length, 10);
  assert.equal(counters.length, 1);
  assert.equal(hidden.length, 2);
  for (const field of ['messageAttachmentKeys', 'pollVoterUserIds', 'messageReactionUserIds', 'previousText'])
    assert.deepEqual(stored[field], []);
  assert.equal(events.length, 11);
  assert.equal(events.at(-1).text, '');
  assert.equal(events.at(-1).messageAttachmentKeys, undefined);
});

test('only stable sends can replay the stored result without another notification or counter change', async t => {
  const { db, rows } = fixture(t);
  rows.chats = [{ _id: 'mine', id: 'room', ownerUserId: 'v' }];
  const viewer = { userId: 'v' };
  rows.users = [viewer];
  rows.accessPolicyDefinitions = [{ permission: 'chat.message', resourceType: 'chat', grants: [] }];
  let inserted, finds = 0, code = 11000;
  const collection = db.collection;
  db.collection = name => name !== 'chatMessages' ? collection(name) : {
    insertOne(msg) {
      inserted = msg;
      throw new MongoServerError({ code, message: 'write' });
    },
    findOne(query) {
      assert.deepEqual(query, { _id: inserted._id, 'senderAvatar.id': 'v' });
      if (++finds === 1) return { ...inserted, text: 'original' };
      if (finds === 2) return null;
      throw new MongoServerError({ message: 'read' });
    },
  };
  const retry = client => write({ db, query: {} }, viewer, 'room', { text: 'retry' }, 'send', '', client);
  for (const data of [{}, { type: 'message', text: ' ' }, { type: 'unknown' }])
    assert.equal(await receive({ db }, viewer, 'room', data), undefined);
  const ack = await receive({ db, query: {} }, viewer, 'room', { type: ' MESSAGE ', text: 'retry', clientId: ' client ' });
  const original = ack.message;
  assert.deepEqual(ack, {
    type: 'ack', chatId: 'room', message: original, messageId: original.id, clientId: 'client',
    read: null, typing: null, error: null,
  });
  assert.equal(original.text, 'original');
  assert.equal(original.mine, true);
  assert.equal(original.senderName, 'v');
  assert.equal(inserted.clientId, 'client');
  for (let i = 0; i < 2; i++) {
    await assert.rejects(retry('client'), { statusCode: 503 });
    assert.equal(inserted.id, original.id);
  }
  await assert.rejects(retry(' '), { statusCode: 503 });
  assert.notEqual(inserted.id, original.id);
  code = 121;
  await assert.rejects(retry('client'), { statusCode: 503 });
  assert.equal(finds, 3);
  assert.deepEqual(rows.writes, []);
});

test('direct sends repair a missing peer copy only after approval and count unread history', async t => {
  for (const [failure, statusCode] of [['permission', 503], ['denied', 403], ['count', 503], ['copy', 503], ['', 200]]) {
    const { db, rows, reads } = fixture(t);
    const viewer = { userId: 'v' };
    rows.chats = [{ _id: 'mine', id: 'room', ownerUserId: 'v', channelType: 'contact', memberIds: ['v', 'p'] }];
    rows.users = [viewer, { userId: 'p' }];
    rows.accessPolicyDefinitions = [{ permission: 'chat.message.create', resourceType: 'chat', grants: [] }];
    if (failure === 'permission') rows.chatAccess = new MongoServerError({ message: 'permission' });
    else if (failure !== 'denied') rows.current = { status: 'approved' };
    if (failure === 'copy') rows.failWrite = 1;
    const inserts = [], updates = {}, events = [];
    const collection = db.collection;
    db.collection = name => ({
      ...collection(name),
      async countDocuments(query) {
        rows.counted = query;
        if (failure === 'count') throw new MongoServerError({ message: 'count' });
        return 3;
      },
      insertOne(row) { inserts.push(row); },
      bulkWrite(operations) { updates[name] = operations.map(op => op.updateOne); },
    });
    const redis = {
      async sendCommand(args) {
        if (args[0] === 'TIME') return ['1000', '0'];
        events.push(JSON.parse(args[7]));
      },
      multi() { return this; },
      zRemRangeByScore() { return this; },
      zRange() { return this; },
      async exec() { return [0, ['p:' + 'x'.repeat(36)]]; },
    };
    const send = write({ db, query: {}, server: { redis } }, viewer, 'room', { text: 'hello' });
    if (statusCode !== 200) {
      await assert.rejects(send, { statusCode });
      assert.equal(inserts.length, 0);
      assert.equal(rows.writes.length, Number(failure === 'copy'));
      assert.equal(events.length, 0);
      continue;
    }
    assert.equal((await send).text, 'hello');
    assert.equal(inserts.length, 1);
    assert.deepEqual(reads.find(([name]) => name === 'chatAccess')[1], { _id: '1:pv', status: 'approved' });
    assert.deepEqual(rows.counted, { chatId: 'room', 'senderAvatar.id': { $ne: 'p' }, 'readBy.id': { $ne: 'p' } });
    const [{ key, change, options }] = rows.writes;
    assert.equal(options.upsert, true);
    assert.equal(key._id, 'chat-owner-copy:' + nameUUID('p|room'));
    assert.deepEqual(change.$setOnInsert, { ...rows.chats[0], ...key, ownerUserId: 'p', unread: 3 });
    assert.equal(updates.chats[1].update.$inc.unread, 1);
    assert.equal(updates.users[0].update.$inc['activities.chat.contacts'], 1);
    assert.deepEqual(events[0].recipientIds, { v: true, p: true });

    rows.chats = [rows.chats[0], { ...change.$setOnInsert, unread: 2147483647 }];
    delete updates.users;
    await write({ db, query: {}, server: { redis } }, viewer, 'room', { text: 'limit' });
    assert.equal(rows.writes.length, 1);
    assert.deepEqual(updates.chats[1].update.$inc, { revision: 1 });
    assert.equal(updates.users, undefined);
  }
});
