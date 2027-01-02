import assert from 'node:assert/strict';
import test from 'node:test';
import { appleAlert, deliver, pushPayload } from '../domain/notifications/delivery.mjs';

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

function queue(items) {
  const claims = [], updates = [], reads = [];
  const rows = {
    updateMany: async (filter, update) => {
      assert.deepEqual(filter, { baseGroupId: null, status: 'running', lockedUntil: { $lte: at.toISOString() } });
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
  return { db: { collection: name => ({ notificationOutbox: rows, users })[name] }, claims, updates, reads, rows };
}

test('expired leases are reclaimed, lost claims are skipped and saved device choices are binding', async () => {
  const saved = { firebaseDeliveryRequested: true, recipientUserIds: ['later'] };
  const { db, claims, updates, reads } = queue({
    lost: null, missing: saved, empty: { ...saved, firebaseDevices: { later: {} } },
    disabled: { firebaseDeliveryRequested: false },
    selected: { ...saved, firebaseDevices: { other: {}, owner: { phone: 'hash' } } },
    old: { recipientUserIds: ['legacy'], deliveryStrategy: 'topic', topicName: ' ' },
  });
  assert.equal(await deliver(db, false, at), 5);
  assert.deepEqual(claims, ['lost', 'missing', 'empty', 'disabled', 'selected', 'old']);
  assert.deepEqual(reads, [['owner'], ['legacy']]);
  assert.equal(updates.length, 5);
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

test('missing checkpoints retry up to the configured limit, demo avoids dispatch and storage errors propagate', async () => {
  const partial = { tokenSuccessCount: 1, recipientUserIds: ['u'], pendingCounterTracked: true };
  const { db, updates, rows } = queue({ first: partial, last: { ...partial, retryCount: 4 } });
  assert.equal(await deliver(db, false, at), 2);
  assert.equal(updates[0].$set.status, 'pending');
  assert.equal(updates[0].$set.retryCount, 1);
  assert.equal(updates[0].$set.pendingCounterTracked, true);
  assert.ok(updates[0].$set.nextRetryAt);
  assert.equal(updates[1].$set.status, 'failed');
  assert.equal(updates[1].$set.nextRetryAt, null);
  assert.deepEqual(updates[1].$unset, { lockedUntil: '' });
  await deliver(db, true, at);
  assert.equal(updates[2].$set.status, 'sent');
  rows.updateOne = async () => { throw Error('finish'); };
  await assert.rejects(deliver(db, true, at), /finish/);
  rows.findOneAndUpdate = async () => { throw Error('claim'); };
  await assert.rejects(deliver(db, true, at), /claim/);
});
