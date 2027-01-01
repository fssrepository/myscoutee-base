import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoServerError } from 'mongodb';
import { nameUUID } from '../common/bootstrap.mjs';
import { devices, removeRejectedDevice } from '../domain/accounts/devices.mjs';
import { fixture } from './support/chat-rooms.mjs';

const path = '/activities/chats/devices';
const phone = { deviceId: 'phone', firebaseToken: 'one' };
const other = { deviceId: 'second', huaweiToken: 'two' };
const user = (...devices) => ({ _id: 42, userId: 'b', devices });
const limit = '😀'.repeat(4094);

function setup(t) {
  const { app, owner, rows, reads } = fixture(t);
  devices(app);
  rows.users = [user(phone, other)];
  const send = async (payload, method = 'POST', suffix = '') =>
    (await app.inject({ method, url: path + suffix, payload,
      headers: payload === undefined ? {} : { 'content-type': 'application/json' } })).statusCode;
  return { owner, rows, reads, send };
}

test('device input is typed and validated before the account read', async t => {
  const { reads, owner, send } = setup(t);
  for (const body of [undefined, '{} {}', [], 1, { deviceId: 7 }, { notificationsEnabled: 'false' },
    { firebaseToken: 'one', huaweiToken: 'two' }, { firebaseToken: 'ios:x' }, { firebaseToken: 'hms:x' },
    { huaweiToken: 'two' }, { firebaseToken: 'one', platform: 'huawei-native' },
    { platform: 'ios-native', firebaseToken: limit + 'x' }, { platform: 'huawei-native', huaweiToken: limit + 'x' },
  ]) assert.equal(await send(body), 400);
  for (const body of ['null', {}, { deviceId: ' ' }]) assert.equal(await send(body), 200);
  assert.equal(await send(undefined, 'DELETE', '?huaweiToken=two'), 200);
  delete owner.userId;
  assert.equal(await send(phone), 200);
  assert.deepEqual(reads, []);
});

test('registration retries a concurrent change without overwriting the profile or another provider', async t => {
  const { rows, reads, send } = setup(t);
  rows.conflict = 1;
  rows.updated = [user(null, other, phone)];
  assert.equal(await send({ deviceId: ' phone ', firebaseToken: ' two ', platform: ' ios-native ',
    userId: 'other', notificationsEnabled: false }), 200);
  assert.deepEqual(reads, Array(2).fill(['users', { userId: 'b' }]));
  const { key, change } = rows.writes[1];
  assert.deepEqual(key, { _id: 42, devices: [null, other, phone] });
  const [, , record] = change.$set.devices;
  assert.ok(record.lastSeenAtIso);
  assert.deepEqual(change, { $set: { devices: [null, other, { deviceId: 'phone', platform: 'ios-native',
    firebaseToken: 'two', notificationsEnabled: false, lastSeenAtIso: record.lastSeenAtIso,
    lastRegisteredAtIso: record.lastSeenAtIso }] } });
  assert.equal(await send({ huaweiToken: ' two ', platform: 'huawei-native' }), 200);
  const updated = rows.writes[2].change.$set.devices;
  assert.equal(updated.length, 3);
  assert.equal(updated[1].deviceId, nameUUID('hms:two'));
  assert.equal(updated[1].notificationsEnabled, true);
  assert.equal(updated[1].huaweiToken, 'two');
  rows.updated = [{ _id: 42, userId: 'b' }];
  assert.equal(await send({ platform: 'ios-native', firebaseToken: limit }), 200);
  assert.equal(rows.writes[3].key.devices, null);
  assert.equal(rows.writes[3].change.$set.devices[0].firebaseToken, limit);
});

test('a late opt-out cannot remove a rotated token and the body takes precedence', async t => {
  const { rows, send } = setup(t);
  const query = '?deviceId=phone&firebaseToken=one';
  rows.conflict = 1;
  rows.updated = [user({ ...phone, firebaseToken: 'new' })];
  assert.equal(await send(undefined, 'DELETE', query), 200);
  assert.equal(rows.writes.length, 1);
  assert.deepEqual(rows.writes[0].change.$set.devices, [other]);
  rows.updated = rows.users;
  assert.equal(await send({ huaweiToken: 'two' }, 'DELETE', query), 200);
  assert.deepEqual(rows.writes[1].change.$set.devices, [phone]);
  assert.equal(await send({ deviceId: 'phone' }, 'DELETE'), 200);
  assert.deepEqual(rows.writes[2].change.$set.devices, [other]);
});

test('missing accounts skip storage and invalid stored destinations and Mongo outages return 503', async t => {
  const { rows, send } = setup(t);
  rows.users = [];
  assert.equal(await send(phone), 200);
  rows.users = [{ _id: 42, userId: 'b' }];
  assert.equal(await send(phone, 'DELETE'), 200);
  assert.equal(rows.writes.length, 0);
  rows.users = [user({ firebaseToken: 'f', huaweiToken: 'h' })];
  assert.equal(await send(phone), 503);
  rows.users = [user()];
  rows.failWrite = 1;
  assert.equal(await send(phone), 503);
  rows.users = new MongoServerError({ message: 'read' });
  assert.equal(await send(phone, 'DELETE'), 503);
  rows.users = new Error('unexpected');
  assert.equal(await send(phone), 500);
});

test('late provider rejection matches the device, the original token and the delivery platform', async t => {
  const { db, rows } = fixture(t);
  const absent = { $in: [null, ''] };
  for (const [address, match] of [
    ['ios:x', { firebaseToken: 'x', huaweiToken: absent, platform: 'ios-native' }],
    ['x', { firebaseToken: 'x', huaweiToken: absent, platform: { $ne: 'ios-native' } }],
    ['hms:x', { huaweiToken: 'x', firebaseToken: absent }],
  ]) {
    await removeRejectedDevice(db.collection('users'), 'b', 'phone', address);
    const { key, change } = rows.writes.at(-1);
    assert.deepEqual(key, { userId: 'b' });
    assert.deepEqual(change, { $pull: { devices: { deviceId: 'phone', ...match } } });
  }
});
