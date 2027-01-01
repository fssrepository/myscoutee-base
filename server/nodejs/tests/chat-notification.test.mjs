import assert from 'node:assert/strict';
import test from 'node:test';
import { devices, notify } from '../domain/notifications/chat.mjs';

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
    notificationOutbox: { insertOne: async row => inserted.push(row) },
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
  return { req, inserted, inbox, updates, tables };
}

const event = { senderId: 'me', senderName: ' Ada ', id: 'm 1', sentAtIso: '2026-01-01T01:00:00+01:00' };
const rooms = [{ ownerUserId: 'me', memberIds: [' offline ', 'offline', 'online', 'other', 'blocked', null, ''] }];

test('push previews trim UTF-16 safely and preserve full text, delivery scope and timestamps', async () => {
  const { req, inserted, inbox, updates } = fixture();
  for (const [text, preview] of [
    ['x'.repeat(140), 'x'.repeat(140)],
    ['x'.repeat(141), 'x'.repeat(137) + '...'],
    ['x'.repeat(136) + '😀abc', 'x'.repeat(136) + '�...'],
  ]) {
    await notify(req, 'room +', rooms, { ...event, text, senderImageUrl: ' icon ' });
    const row = inserted.at(-1);
    assert.deepEqual(row.recipientUserIds, ['parent']);
    assert.equal(row.body, 'Ada: ' + preview);
    assert.equal(row.title, 'Ada');
    assert.equal(row.payload.text, text);
    assert.equal(row.payload.timestampMillis, '1767225600000');
    assert.equal(row.iconUrl, 'icon');
    assert.equal(row.clickUrl, '/game?chatId=room+%2B&messageId=m+1');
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
