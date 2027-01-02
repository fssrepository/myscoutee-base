import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { seal } from '../domain/platform/credentials.mjs';
import { Firebase } from '../domain/platform/firebase.mjs';
import { deliveryDevices } from '../domain/notifications/chat.mjs';
import { appleAlert, deliver, huawei, pushPayload } from '../domain/notifications/delivery.mjs';

const at = new Date('2026-01-01T12:00:00Z');

test('push content uses the saved brand and leaves the original intact', () => {
  const payload = Object.freeze({ product_name: ' Community ', product_logo_url: '/brand.png',
    badge: 'assets/logo/heart.png', icon: '/assets/logo/heart.webp', custom: 'kept' });
  const item = { notificationType: 'chat-message', payload };
  const message = pushPayload(item);
  const { data, webpush } = message;
  assert.equal(data.custom, 'kept');
  assert.equal(data.title, 'Community');
  assert.equal(data.body, undefined);
  assert.equal(data.icon, '/brand.png');
  assert.equal(data.badge, '/brand.png');
  assert.equal(webpush.headers.Urgency, 'high');
  assert.equal(webpush.fcm_options.link, '/game');
  assert.equal(webpush.notification.tag, 'chat-message');
  assert.ok(webpush.notification.timestamp > 0);
  const apple = appleAlert(message, 'device');
  assert.equal(apple.apns.headers['apns-priority'], '10');
  assert.deepEqual(apple.apns.payload.aps.alert, { title: 'Community', body: 'You have a new notification.' });
  const news = pushPayload({ ...item, title: 'News', iconUrl: '/article.webp', notificationType: 'news',
    body: 'Message', tag: 'release', clickUrl: '/news' });
  assert.equal(news.webpush.headers.Urgency, 'normal');
  assert.equal(news.data.title, 'News');
  assert.equal(news.data.body, 'Message');
  assert.equal(news.data.icon, '/article.webp');
  assert.equal(news.data.url, '/news');
  assert.equal(news.data.tag, 'release');
  assert.deepEqual(pushPayload({}).data, { url: '/game' });
});

test('Huawei verifies grants and only removes a device named in a consistent report', async t => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  const requests = [], replies = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    const reply = replies.shift();
    return reply instanceof Response ? reply : Response.json(reply);
  });
  const send = () => huawei('phone', { title: 'News', body: 'Hello' });
  process.env.HUAWEI_PUSH_CLIENT_ID = '-';
  process.env.HUAWEI_PUSH_CLIENT_SECRET = ' ';
  await assert.rejects(send);
  process.env.HUAWEI_PUSH_CLIENT_ID = ' 123 ';
  await assert.rejects(send);
  assert.equal(requests.length, 0);
  process.env.HUAWEI_PUSH_CLIENT_SECRET = ' private&secret ';
  const auth = { access_token: 'old', expires_in: '3600' };
  const ok = { code: '80000000' };
  for (const bad of [{}, { ...auth, access_token: ' ' }, { ...auth, access_token: 'x\n' },
    ...[[], 'x', 0, 2147483648].map(expires_in => ({ ...auth, expires_in })),
    new Response('x'.repeat(1048577)), new Response('', { status: 201 })]) {
    replies.push(bad);
    await assert.rejects(send);
  }
  requests.length = 0;
  replies.push({ ...auth, expires_in: 60 }, ok, auth, ok, { code: '80300007' });
  assert.equal(await send(), true);
  assert.equal(await send(), true);
  assert.equal(await send(), false);
  assert.equal(requests.length, 5);
  assert.equal(requests[0].body.toString(), 'grant_type=client_credentials&client_id=123&client_secret=private%26secret');
  assert.equal(requests[1].headers.Authorization, 'Bearer old');
  assert.deepEqual(JSON.parse(requests[1].body).message, { token: ['phone'], android: {
    notification: { title: 'News', body: 'Hello', click_action: { type: 3 }, foreground_show: false },
  } });
  const report = { failure: 1, success: 0, illegal_tokens: ['phone'] };
  for (const change of [{ failure: 2 }, { success: 1 }, { illegal_tokens: null }, { illegal_tokens: [] },
    { illegal_tokens: ['other'] }]) {
    replies.push({ code: '80100000', msg: JSON.stringify({ ...report, ...change }) });
    await assert.rejects(send);
  }
  replies.push({ code: '80100000', msg: JSON.stringify(report) });
  assert.equal(await send(), false);
  for (const rejected of [{ code: '80200001' }, new Response('', { status: 401 })]) {
    replies.push(rejected, { ...auth, access_token: 'new' }, ok);
    await assert.rejects(send);
    assert.equal(await send(), true);
    assert.equal(requests.at(-1).headers.Authorization, 'Bearer new');
  }
  replies.push(new Response('', { status: 401 }));
  await assert.rejects(send);
  assert.deepEqual(replies, []);
});

test('push hours use local time, bounded settings and the optional Firebase override', async t => {
  const prior = process.env;
  process.env = { ...prior, NOTIFICATIONS_OUTBOX_BATCH_SIZE: '1.5',
    MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_START_HOUR: '-2', MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_END_HOUR: '25' };
  t.after(() => { process.env = prior; });
  const { db, rows } = queue({});
  const find = t.mock.method(rows, 'find');
  for (const [start, end, hour, inside] of [
    [8, 18, 7, false],
    [8, 18, 8, true],
    [8, 18, 18, false],
    [22, 6, 23, true],
    [22, 6, 5, true],
    [22, 6, 6, false],
    [22, 6, 12, false],
    [8, 8, 3, true],
    [0, 24, 23, true],
    [-1, 25, 12, true],
    [24, 24, 8, false],
    [24, 24, 23, true],
  ]) {
    process.env.NOTIFICATIONS_OUTBOX_DELIVERY_WINDOW_START_HOUR = String(start);
    process.env.NOTIFICATIONS_OUTBOX_DELIVERY_WINDOW_END_HOUR = String(end);
    rows.now = new Date(2026, 0, 5, hour);
    await deliver(db, false, rows.now);
    assert.equal(find.mock.calls.at(-1).arguments[0].firebaseDeliveryRequested, inside ? undefined : false);
  }
  process.env.MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_START_HOUR = '8';
  process.env.MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_END_HOUR = '15';
  rows.now = new Date(2026, 0, 5, 15);
  await deliver(db, false, rows.now);
  assert.equal(find.mock.calls.at(-1).arguments[0].firebaseDeliveryRequested, false);
  rows.now = new Date(2026, 0, 5, 8);
  await deliver(db, false, rows.now);
  assert.equal(find.mock.calls.at(-1).arguments[0].firebaseDeliveryRequested, undefined);
});

function queue(items) {
  const claims = [], updates = [], reads = [];
  const rows = {
    now: at,
    updateMany: async (filter, update) => {
      assert.deepEqual(filter, { baseGroupId: null, status: 'running', lockedUntil: { $lte: rows.now.toISOString() } });
      assert.equal(update.$set.status, 'pending');
    },
    find: filter => ({
      sort: order => ({ limit: n => {
        assert.equal(filter.status, 'pending');
        assert.equal(filter.$and.length, 2);
        assert.equal(order.createdDate, 1);
        assert.equal(n, 50);
        return [{}, { _id: null }, { _id: '' }, ...Object.keys(items).map(_id => ({ _id }))];
      } }),
    }),
    findOneAndUpdate: async (query, { $set }, opts) => {
      assert.equal(opts.returnDocument, 'after');
      assert.equal(query.status, 'pending');
      claims.push(query._id);
      return items[query._id] && { ...items[query._id], ...$set };
    },
    updateOne: async (query, update) => updates.push({ query, ...update }),
  };
  const users = { find: q => {
    reads.push(q.userId.$in);
    return { toArray: async () => [] };
  } };
  const deploymentConfigurations = { findOne: async () => null };
  return { db: { collection: name => ({ notificationOutbox: rows, users, deploymentConfigurations })[name] },
    claims, updates, reads, rows, users };
}

test('Firebase retries skip confirmed tokens and remove only verified failures while the lease is held', async t => {
  const prior = { ...process.env };
  const path = await mkdtemp(tmpdir() + '/outbox-');
  t.after(async () => { process.env = prior; await rm(path, { recursive: true }); });
  process.env.FIREBASE_SERVICE_ACCOUNT_PATH = path + '/account.json';
  await writeFile(process.env.FIREBASE_SERVICE_ACCOUNT_PATH, JSON.stringify({
    type: 'service_account', project_id: 'mock', client_email: 'mock@example.org',
  }));
  process.env.FIREBASE_ENABLED = 'true';
  t.mock.method(Firebase.prototype, 'access', async () => 'mock');
  const sent = [], removed = [], records = [];
  const errors = { gone: 'UNREGISTERED', invalid: 'INVALID_ARGUMENT', other: 'OTHER' };
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (url.startsWith('https://oauth-login.')) return Response.json({ access_token: 'hms', expires_in: 300 });
    const { message } = JSON.parse(body);
    if (url.startsWith('https://push-api.')) {
      assert.deepEqual(message.token, ['offline']);
      return Response.json({ code: '80300007' });
    }
    sent.push(message);
    if (message.token === 'retry') return Response.json({}, { status: 503 });
    const errorCode = errors[message.token];
    if (errorCode) return Response.json({ error: { details: [{ errorCode }] } }, { status: 400 });
    return Response.json({ name: 'projects/mock/messages/m' });
  });
  const user = { userId: 'owner', locationCoordinates: { latitude: 1, longitude: 2 },
    devices: ['ok', 'gone', 'invalid', 'other', 'ok', 'retry'].map((firebaseToken, i) => ({
      deviceId: String(i), firebaseToken, platform: i === 1 ? 'ios-native' : 'web', notificationsEnabled: true,
    })) };
  const snapshot = deliveryDevices(user, true, false);
  const item = { firebaseDeliveryRequested: true, firebaseDevices: { owner: snapshot } };
  const items = { direct: item };
  const { db, users, rows } = queue(items);
  users.find = () => ({ toArray: async () => [user] });
  users.updateOne = async (_, update) => removed.push(update.$pull.devices);
  let held = true;
  rows.updateOne = async (claim, update) => { records.push({ claim, ...update }); return { matchedCount: Number(held) }; };
  await deliver(db, false, at);
  assert.deepEqual(sent.map(v => v.token), ['ok', 'gone', 'invalid', 'other', 'retry']);
  assert.ok(sent[1].apns && !sent[1].webpush);
  assert.deepEqual(removed.map(v => v.firebaseToken), ['gone', 'invalid']);
  assert.equal(removed[0].platform, 'ios-native');
  assert.equal(records.at(-1).$set.status, 'pending');
  assert.deepEqual(records[3].$set, { tokenSuccessCount: 1, tokenFailureCount: 3 });
  const hashes = records.slice(0, -1).map(r => r.$addToSet.completedPushHashes);
  assert.deepEqual(hashes, [snapshot[0], snapshot[1], snapshot[2], snapshot[3]]);
  Object.assign(item, records[3].$set, { completedPushHashes: hashes });
  user.devices.at(-1).firebaseToken = 'changed';
  await deliver(db, false, at);
  assert.equal(sent.length, 5);
  assert.equal(records.at(-1).$set.status, 'sent');
  items.direct = { firebaseDeliveryRequested: true, firebaseDevices: { owner: { 1: snapshot[1] } } };
  held = false;
  await deliver(db, false, at);
  assert.equal(removed.length, 2);
  assert.equal(records.at(-1).$set.status, 'pending');
  held = true;
  process.env.HUAWEI_PUSH_CLIENT_ID = '-';
  user.devices = [
    { deviceId: 'web', firebaseToken: 'retry' },
    { deviceId: 'next', firebaseToken: 'later' },
    { deviceId: 'hms', huaweiToken: 'offline', platform: 'huawei-native' },
    { deviceId: 'phone', firebaseToken: 'apple', platform: 'ios-native' },
  ].map(device => ({ ...device, notificationsEnabled: true }));
  const plan = deliveryDevices(user, true, true);
  items.direct = { firebaseDeliveryRequested: true, firebaseDevices: { owner: plan } };
  sent.length = 0;
  await deliver(db, false, at);
  assert.deepEqual(sent.map(v => v.token), ['retry', 'apple']);
  assert.equal(records.at(-2).$addToSet.completedPushHashes, plan.phone);
  assert.equal(records.at(-1).$set.status, 'pending');
  Object.assign(items.direct, { tokenSuccessCount: 1, completedPushHashes: [plan.phone] });
  await deliver(db, false, at);
  assert.deepEqual(sent.map(v => v.token), ['retry', 'apple', 'retry']);
  process.env.HUAWEI_PUSH_CLIENT_ID = '456';
  process.env.HUAWEI_PUSH_CLIENT_SECRET = 'mock';
  items.direct = { firebaseDeliveryRequested: true, firebaseDevices: { owner: { hms: plan.hms } } };
  await deliver(db, false, at);
  assert.equal(records.at(-1).$set.tokenFailureCount, 1);
  assert.equal(removed.at(-1).huaweiToken, 'offline');
  user.devices[0].firebaseToken = user.devices[1].firebaseToken;
  items.direct = { recipientUserIds: ['owner'] };
  sent.length = 0;
  await deliver(db, false, at);
  assert.deepEqual(sent.map(entry => entry.token), ['later']);
  assert.equal(records.at(-1).$set.tokenSuccessCount, 1);
  assert.equal(records.at(-1).$set.tokenFailureCount, 0);
  items.direct = { deliveryStrategy: 'topic', topicName: ' /topics/news ' };
  await deliver(db, false, at);
  assert.equal(sent.at(-1).topic, 'news');
  assert.equal(records.at(-1).$set.tokenSuccessCount, 1);
  process.env.FIREBASE_ENABLED = 'false';
  await deliver(db, false, at);
  assert.equal(records.at(-1).$set.status, 'pending');
  process.env.OPERATOR_CONFIGURATION_MASTER_KEY_PATH = path + '/key';
  await writeFile(process.env.OPERATOR_CONFIGURATION_MASTER_KEY_PATH, 'a'.repeat(64));
  const account = JSON.stringify({ type: 'service_account', project_id: 'mock', client_email: 'mock@example.org' });
  const messagingCredentialEnvelope = await seal('firebase-messaging-credential', account);
  const firebase = { active: 'false', projectId: 'mock', messagingCredentialEnvelope };
  db.collection('deploymentConfigurations').findOne = async () => ({ firebase });
  await deliver(db, false, at);
  assert.equal(records.at(-1).$set.status, 'pending');
  firebase.active = true;
  await deliver(db, false, at);
  assert.equal(records.at(-1).$set.status, 'sent');
  assert.equal(sent.at(-1).topic, 'news');
});

test('expired leases are reclaimed, lost claims are skipped and saved device choices are binding', async () => {
  const saved = { firebaseDeliveryRequested: true, recipientUserIds: ['later'] };
  const { db, claims, updates, reads } = queue({
    lost: null, missing: saved, empty: { ...saved, firebaseDevices: { later: {}, absent: null } },
    disabled: { firebaseDeliveryRequested: false }, noRecipients: {},
    selected: { ...saved, firebaseDevices: { other: {}, owner: { phone: 'hash' } } },
    old: { recipientUserIds: ['legacy'], deliveryStrategy: 'topic', topicName: ' ' },
  });
  assert.equal(await deliver(db, false, at), 6);
  assert.deepEqual(claims, ['lost', 'missing', 'empty', 'disabled', 'noRecipients', 'selected', 'old']);
  assert.deepEqual(reads, [['owner'], ['legacy']]);
  assert.equal(updates.length, 6);
  for (const { query, $set, $unset } of updates) {
    assert.equal(query.status, 'running');
    assert.ok(query.lockedUntil);
    assert.equal($set.status, 'sent');
    assert.equal($set.pendingCounterTracked, false);
    assert.deepEqual($unset, { lockedUntil: '', lastError: '', completedPushHashes: '' });
  }
});

test('only legacy chat delivery rechecks current presence using the fallback room', async () => {
  const keys = [];
  const redis = {
    sendCommand: async () => ['1000', '0'],
    multi() { return this; },
    zRemRangeByScore(key) { keys.push(key); return this; },
    zRange() { return this; },
    exec: async () => [0, ['online:' + 'x'.repeat(36)]],
  };
  const chat = { notificationType: 'chat-message', recipientUserIds: ['online', ' offline ', 'offline', null, ''] };
  const { db, reads } = queue({
    fallback: { ...chat, payload: { chatId: 'room' } },
    explicit: { ...chat, entityId: 'other', recipientUserIds: ['online'] },
    missing: chat,
    saved: { ...chat, entityId: 'room', firebaseDeliveryRequested: true, firebaseDevices: { online: { d: 'saved' } } },
  });
  assert.equal(await deliver(db, false, at, redis), 4);
  assert.deepEqual(keys, ['activities:chat:presence:real:room', 'activities:chat:presence:real:other']);
  assert.deepEqual(reads, [['offline'], ['online', 'offline'], ['online']]);
});

test('missing checkpoints retry up to the configured limit, demo avoids dispatch and storage errors propagate', async t => {
  const prior = process.env;
  process.env = { ...prior, MYSCOUTEE_NOTIFICATIONS_INITIAL_BACKOFF_SECONDS: '3' };
  t.after(() => { process.env = prior; });
  const partial = { tokenSuccessCount: 1, recipientUserIds: ['u'], pendingCounterTracked: true };
  const { db, updates, rows } = queue({ first: partial, last: { ...partial, retryCount: 4 } });
  assert.equal(await deliver(db, false, at), 2);
  assert.equal(updates[0].$set.status, 'pending');
  assert.equal(updates[0].$set.retryCount, 1);
  assert.equal(updates[0].$set.pendingCounterTracked, true);
  const first = updates[0].$set;
  assert.ok(Math.abs(Date.parse(first.nextRetryAt) - Date.parse(first.updatedDate) - 3000) < 1000);
  assert.equal(updates[1].$set.status, 'failed');
  assert.equal(updates[1].$set.nextRetryAt, null);
  assert.deepEqual(updates[1].$unset, { lockedUntil: '' });
  await deliver(db, true, at);
  assert.equal(updates[2].$set.status, 'sent');
  process.env.MYSCOUTEE_NOTIFICATIONS_MAX_RETRIES = '0';
  await deliver(db, false, at);
  assert.equal(updates.at(-2).query._id, 'first');
  assert.equal(updates.at(-2).$set.status, 'failed');
  assert.equal(updates.at(-2).$set.nextRetryAt, null);
  rows.updateOne = async () => { throw Error('finish'); };
  await assert.rejects(deliver(db, true, at), /finish/);
  rows.findOneAndUpdate = async () => { throw Error('claim'); };
  await assert.rejects(deliver(db, true, at), /claim/);
});
