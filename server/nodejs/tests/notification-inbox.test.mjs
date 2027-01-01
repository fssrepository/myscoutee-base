import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoServerError } from 'mongodb';
import { inbox } from '../domain/notifications/inbox.mjs';
import { fixture } from './support/chat-rooms.mjs';

function setup(t) {
  const state = fixture(t);
  inbox(state.app);
  const preferences = payload => state.app.inject({
    method: 'PUT', url: '/notifications/preferences?userId=other', payload,
    headers: { 'content-type': 'application/json' },
  });
  return { ...state, preferences };
}

test('preferences require an authenticated owner and a boolean', async t => {
  const { preferences, owner, rows } = setup(t);
  for (const body of ['{', '{"muted":true} {}', {}, { muted: 'false' }, { muted: 1 }, { muted: null }])
    assert.equal((await preferences(body)).statusCode, 400);
  owner.userId = ' ';
  assert.equal((await preferences({ muted: true })).statusCode, 401);
  assert.deepEqual(rows.writes, []);
});

test('preferences ignore supplied identities and propagate storage failures', async t => {
  const { preferences, rows } = setup(t);
  for (const muted of [true, false]) {
    const reply = await preferences({ userId: 'other', muted });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.json(), { muted });
    const { key, change } = rows.writes.at(-1);
    assert.deepEqual(key, { userId: 'b' });
    assert.deepEqual(change, { $set: { 'notificationPreferences.muted': muted } });
  }
  rows.failWrite = 3;
  assert.equal((await preferences({ muted: true })).statusCode, 503);
});

function reads(t) {
  const { app, rows, db } = setup(t);
  const collection = db.collection;
  const notifications = collection('userNotifications');
  db.collection = name => name === 'userNotifications' ? notifications : collection(name);
  const read = (id = ' n ') => app.inject({ method: 'POST', url: '/notifications/' + encodeURIComponent(id) + '/read' });
  return { read, rows, notifications };
}

test('only the first read decrements the owner counter and the response uses current sender details', async t => {
  const { read, rows, notifications } = reads(t);
  const record = { _id: 'n', senderUserId: 'sender', revision: 4000000000, readAtIso: ' now ',
    payload: { senderName: ' old ', senderAvatarUrl: ' /old ' } };
  const filter = { recipientUserId: 'b', hiddenByBlock: { $ne: true }, _id: 'n' };
  let changed = true;
  notifications.findOneAndUpdate = async (q, [update], options) => {
    assert.deepEqual(q, { ...filter, readAtIso: null });
    assert.equal(options.returnDocument, 'after');
    assert.deepEqual(update.$set.updatedUser, { $literal: 'b' });
    assert.deepEqual(update.$set.revision, { $add: [{ $ifNull: ['$revision', 1] }, 1] });
    assert.equal(update.$set.readAtIso, update.$set.updatedDate);
    return changed ? record : null;
  };
  notifications.findOne = async q => { assert.deepEqual(q, filter); return record; };
  rows.users = [{ userId: 'sender', name: ' Ada ', images: [null, ' ', ' /photo '] }];
  rows.total = 4000000000;
  for (const [name, image, count] of [['Ada', '/photo', 2147483647], ['old', '/old', 4]]) {
    const reply = await read();
    assert.equal(reply.statusCode, 200);
    const { notification, unreadCount } = reply.json();
    assert.equal(notification.senderName, name);
    assert.equal(notification.senderAvatarUrl, image);
    assert.equal(notification.readAtIso, 'now');
    assert.equal(notification.revision, 4000000000);
    assert.equal(notification.occurrenceCount, 1);
    assert.equal(unreadCount, count);
    assert.deepEqual(rows.counted, { recipientUserId: 'b', readAtIso: null, hiddenByBlock: { $ne: true } });
    changed = false;
    rows.users = [];
    rows.total = 4;
  }
  assert.equal(rows.writes.length, 1);
  assert.deepEqual(rows.writes[0].key, { userId: 'b' });
  assert.deepEqual(rows.writes[0].change, { $inc: { 'activities.notifications': -1 } });
});

test('missing, blocked and failed reads never trigger a second decrement', async t => {
  const { read, rows, notifications } = reads(t);
  const failed = async () => { throw new MongoServerError({ message: 'offline' }); };
  notifications.findOneAndUpdate = failed;
  assert.equal((await read(' ')).statusCode, 400);
  assert.equal((await read()).statusCode, 503);
  notifications.findOneAndUpdate = async () => null;
  notifications.findOne = failed;
  assert.equal((await read()).statusCode, 503);
  notifications.findOne = async () => null;
  assert.equal((await read()).statusCode, 404);
  notifications.findOne = async () => ({ _id: 'n' });
  rows.total = 0;
  const { notification } = (await read()).json();
  assert.equal(notification.senderName, null);
  assert.equal(notification.senderAvatarUrl, null);
  assert.equal(notification.senderUserId, null);
  assert.equal(notification.readAtIso, null);
  assert.equal(notification.revision, 1);
  notifications.countDocuments = failed;
  assert.equal((await read()).statusCode, 503);
  assert.deepEqual(rows.writes, []);
  rows.failWrite = 1;
  notifications.findOneAndUpdate = notifications.findOne;
  assert.equal((await read()).statusCode, 503);
  assert.equal(rows.writes.length, 1);
});
