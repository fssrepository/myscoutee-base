import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { deliveryDevices, devices, notify, notifyAccess } from '../domain/notifications/chat.mjs';

function fixture() {
  const inserted = [], inbox = [], updates = [];
  const users = [
    { userId: 'me', blockedUserIds: ['blocked'] }, { userId: 'blocked' },
    { userId: 'other', blockedUserIds: ['me'] }, { userId: 'offline', accountUserId: 'parent' },
    { userId: 'online' },
  ];
  const tables = {
    deploymentConfigurations: { findOne: async () => ({ branding: { logoUrl: 'logo' } }) },
    users: {
      find: q => ({ toArray: async () => users.filter(u => q.userId.$in.includes(u.userId)) }),
      updateMany: async q => updates.push(q.userId.$in),
    },
    notificationOutbox: { findOne: async () => null, insertOne: async row => inserted.push(row) },
    userNotifications: { bulkWrite: async ops => inbox.push(...ops.map(o => o.updateOne.update.$setOnInsert)) },
  };
  const redis = {
    sendCommand: async () => ['1000', '0'],
    multi() { return this; },
    zRemRangeByScore() { return this; },
    zRange() { return this; },
    exec: async () => [0, ['online:' + 'x'.repeat(36)]],
  };
  const req = { demo: true, server: { redis }, db: { collection: name => tables[name] } };
  return { req, inserted, inbox, updates, tables, users };
}

const event = { senderId: 'me', senderName: ' Ada ', id: 'm 1', sentAtIso: '2026-01-01T01:00:00+01:00' };
const rooms = [{ ownerUserId: 'me', memberIds: [' offline ', 'offline', 'online', 'other', 'blocked', null, ''] }];

test('pending chat retries preserve delivery decisions and count only newly inserted inbox entries', async () => {
  const { req, tables, users, updates, inserted } = fixture();
  const outbox = tables.notificationOutbox;
  const old = { _id: 'old', recipientUserIds: ['parent'], firebaseDeliveryRequested: false, nextRetryAt: 'later' };
  const events = [];
  users.push({ userId: 'second' });
  const copies = [{ ownerUserId: 'offline', memberIds: ['second'] }];
  outbox.findOne = async (q, opts) => {
    assert.match(q.collapseKey, /^chat-message:chat:room:chat-members:[a-f0-9]{64}$/);
    assert.equal(q.status, 'pending');
    assert.deepEqual(opts.sort, { createdDate: 1 });
    events.push(q.createdDate.$gte);
    return old;
  };
  let saved = { _id: 'old', syncKey: 'prior' };
  outbox.findOneAndUpdate = async (q, steps, opts) => {
    assert.deepEqual(q, { _id: 'old', status: 'pending' });
    assert.equal(opts.returnDocument, 'after');
    const fields = steps[0].$set;
    assert.equal(Date.parse(fields.updatedDate) - Date.parse(events.at(-1)), 300000);
    assert.deepEqual(fields.updatedUser, { $literal: 'me' });
    assert.deepEqual(fields.recipientUserIds.$setUnion[1].$literal, ['parent', 'second']);
    if (old.deliveryStrategy === 'topic') {
      assert.equal(steps.length, 1);
      assert.equal(fields.firebaseDevices, undefined);
      assert.equal(fields.nextRetryAt, fields.updatedDate);
    } else {
      assert.equal(fields.nextRetryAt, 'later');
      const extra = old.recipientUserIds ? { second: {} } : { parent: {}, second: {} };
      assert.deepEqual(fields.firebaseDevices.$mergeObjects[0].$literal, extra);
      assert.deepEqual(steps[1].$set.deliveryStrategy.$cond, [
        { $gte: [{ $size: '$recipientUserIds' }, 3] }, 'multicast', 'direct',
      ]);
    }
    return saved;
  };
  const batches = [];
  tables.userNotifications.bulkWrite = async ops => {
    batches.push(ops.map(op => op.updateOne.filter.syncKey));
    return { upsertedIds: batches.length === 1 ? { 1: 'new' } : {} };
  };
  await notify(req, 'room', copies, event);
  delete old.recipientUserIds;
  delete old.firebaseDeliveryRequested;
  delete old.nextRetryAt;
  old.deliveryStrategy = 'topic';
  saved = { _id: 'old' };
  await notify(req, 'room', copies, event);
  assert.deepEqual(batches, [['prior:parent', 'prior:second'], ['old:parent', 'old:second']]);
  assert.deepEqual(updates, [['second']]);
  assert.equal(inserted.length, 0);
  delete old.deliveryStrategy;
  old.firebaseDeliveryRequested = true;
  old.nextRetryAt = 'later';
  await notify(req, 'room', copies, event);
  saved = null;
  await notify(req, 'room', copies, event);
  assert.equal(inserted.length, 1);
  assert.notEqual(inserted[0].syncKey, 'prior');
  assert.deepEqual(updates.at(-1), ['parent', 'second']);
  outbox.findOneAndUpdate = async () => { throw new Error('offline'); };
  await assert.rejects(notify(req, 'room', copies, event), /offline/);
  assert.equal(inserted.length, 1);
});

test('push previews trim UTF-16 safely and preserve full text, delivery scope and timestamps', async () => {
  const { req, inserted, inbox, updates } = fixture();
  for (const [text, preview] of [
    ['x'.repeat(140), 'x'.repeat(140)],
    ['x'.repeat(141), 'x'.repeat(137) + '...'],
    ['x'.repeat(136) + '😀abc', 'x'.repeat(136) + '�...'],
  ]) {
    await notify(req, 'room +~*', rooms, { ...event, text, senderImageUrl: ' icon ' });
    const row = inserted.at(-1);
    assert.deepEqual(row.recipientUserIds, ['parent']);
    assert.equal(row.body, 'Ada: ' + preview);
    assert.equal(row.title, 'Ada');
    assert.equal(row.payload.text, text);
    assert.equal(row.payload.timestampMillis, '1767225600000');
    assert.equal(row.iconUrl, 'icon');
    assert.equal(row.clickUrl, '/game?chatId=room+%2B~%2A&messageId=m+1');
    assert.equal(inbox.at(-1).recipientUserId, 'parent');
    assert.deepEqual(updates.at(-1), ['parent']);
  }
  assert.equal(inserted.length, 3);
});

test('missing preview fields, invalid timestamps, empty audiences and storage failures', async () => {
  const { req, inserted, tables } = fixture();
  for (const ownerUserId of ['me', 'online', 'blocked', 'other']) await notify(req, 'room', [{ ownerUserId }], event);
  await notify(req, 'room', rooms, { ...event, senderGender: ' SYSTEM ' });
  assert.equal(inserted.length, 0);
  for (const [name, text, ts, expected] of [
    ['Ada', '', 'bad', 'Ada sent a message.'],
    ['', 'hello', '1970-01-01T00:00:00.000999Z', 'hello'],
    ['', '', '', 'New chat message'],
  ]) {
    await notify(req, 'room', rooms, { ...event, senderName: name, text, sentAtIso: ts });
    assert.equal(inserted.at(-1).body, expected);
    assert.equal(inserted.at(-1).title, name || 'Chat');
    assert.equal(inserted.at(-1).iconUrl, 'logo');
    assert.equal(Object.hasOwn(inserted.at(-1).payload, 'timestampMillis'), false);
  }
  tables.notificationOutbox.insertOne = async () => { throw new Error('offline'); };
  await assert.rejects(notify(req, 'room', rooms, event), /offline/);
});

test('workspace links follow the child profile before resolving its inbox account', async () => {
  const { req, inserted, inbox, users } = fixture();
  const child = users.find(u => u.userId === 'offline');
  child.workspaceGroupId = ' team +~* ';
  await notify(req, 'room', rooms, event);
  const target = '/game?chatId=room&messageId=m+1&workspaceGroupId=team+%2B~%2A';
  assert.equal(inserted[0].clickUrl, target);
  assert.equal(inbox[0].actionPath, target);
  assert.equal(inbox[0].payload.workspaceGroupId, 'team +~*');
  assert.equal(inbox[0].recipientUserId, 'parent');
  users.push({ userId: 'sibling', accountUserId: 'parent', workspaceGroupId: 'another' });
  await notify(req, 'room', [{ ownerUserId: 'sibling', memberIds: ['offline'] }], event);
  assert.equal(inserted[1].clickUrl, '/game?chatId=room&messageId=m+1');
  assert.equal('workspaceGroupId' in inbox[1].payload, false);
  assert.deepEqual(inserted[1].recipientUserIds, ['parent']);
  const row = { _id: 'pair', version: 0, status: 'pending', requestedAtIso: 'request' };
  await notifyAccess(req, {}, row, 'me', child);
  assert.equal(inserted[2].clickUrl, '/game?workspaceGroupId=team+%2B~%2A');
  assert.equal(inbox[2].actionPath, inserted[2].clickUrl);
  assert.equal(inbox[2].kind, 'contact-chat-requested');
  await notifyAccess(req, {}, { ...row, version: 1, status: 'approved', decidedAtIso: 'decision' }, 'me', { userId: 'parent' });
  assert.equal(inbox[3].kind, 'contact-chat-approved');
  assert.equal(inbox[3].createdDate, 'decision');
  assert.equal(inbox[3].actionPath, '/game');
});

test('contact invite reads settings and devices from the write session, then supports multicast', async () => {
  const { req, inserted, inbox, tables, users } = fixture();
  const tx = {};
  req.demo = false;
  const peer = { userId: 'parent' };
  const row = { _id: 'pair', version: 0, status: 'pending', requestedAtIso: 'request' };
  tables.deploymentConfigurations.findOne = async (_, { session }) => {
    assert.equal(session, tx);
    return { firebase: { active: true }, branding: { productName: 'Scoped' } };
  };
  const find = tables.users.find;
  tables.users.find = (query, { session }) => {
    assert.equal(session, tx);
    return find(query);
  };
  users.push(peer, { userId: 'b' }, { userId: 'c' });
  await notifyAccess(req, tx, row, 'me', peer);
  assert.equal(inserted[0].title, 'Scoped');
  assert.equal(inserted[0].payload.icon, '');
  tables.users.find = find;
  tables.deploymentConfigurations.findOne = async () => null;
  await notify(req, 'room', [{ ownerUserId: 'parent', memberIds: ['b', 'c'] }], event);
  assert.equal(inserted[1].deliveryStrategy, 'multicast');
  assert.deepEqual(inbox.slice(1).map(item => item.recipientUserId).sort(), ['b', 'c', 'parent']);
});

test('device snapshots select enabled providers and the parent registration, excluding blank IDs', async () => {
  const { req, inserted, users, tables } = fixture();
  const active = { notificationsEnabled: true };
  const parent = {
    userId: 'parent', locationCoordinates: { latitude: 0, longitude: 0 },
    devices: [
      { ...active, deviceId: '0', huaweiToken: 'one' },
      { ...active, deviceId: 'web', firebaseToken: 'two' },
      { ...active, deviceId: ' ', firebaseToken: 'unused' },
    ],
  };
  const digest = value => createHash('sha256').update(value).digest('hex');
  assert.deepEqual(deliveryDevices(parent, false, true), { '0': digest('hms:one') });
  assert.deepEqual(deliveryDevices(parent, false, false), {});
  users.push(parent);
  tables.deploymentConfigurations.findOne = async () => ({ firebase: { active: true } });
  await notify(req, 'room', rooms, event);
  assert.deepEqual(inserted[0].firebaseDevices, { parent: {} });
  req.demo = false;
  await notify(req, 'room', rooms, event);
  await notify(req, 'room', [{ ownerUserId: 'parent' }], event);
  for (const row of inserted.slice(1)) {
    assert.equal(row.firebaseDeliveryRequested, true);
    assert.deepEqual(row.firebaseDevices, { parent: { web: digest('two') } });
  }
  tables.deploymentConfigurations.findOne = async () => ({ firebase: { active: 'false' } });
  await notify(req, 'room', rooms, event);
  assert.equal(inserted.at(-1).firebaseDeliveryRequested, false);
});

test('only valid destinations with finite coordinates reach delivery', () => {
  const active = { notificationsEnabled: true };
  const rows = [
    null, false, {}, { ...active, huaweiToken: 'h', firebaseToken: 'f' },
    { ...active, firebaseToken: 'ios:internal' }, { ...active, huaweiToken: 'x'.repeat(8189) },
    { ...active, deviceId: ' d ', firebaseToken: ' valid ', platform: ' ios-native ' },
    { ...active, deviceId: 'second', huaweiToken: ' two ' },
    { ...active, deviceId: 'third', firebaseToken: 'three' },
  ];
  const selected = longitude => [...devices({ devices: rows, locationCoordinates: { latitude: 0, longitude } })];
  assert.deepEqual(selected(2.5), [['d', 'ios:valid'], ['second', 'hms:two'], ['third', 'three']]);
  for (const missing of [undefined, '1', false, Infinity, NaN]) assert.deepEqual(selected(missing), []);
  assert.deepEqual([...devices({ locationCoordinates: { latitude: 1, longitude: 2 } })], []);
});
