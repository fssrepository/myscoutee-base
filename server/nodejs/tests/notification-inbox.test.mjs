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

const date = '2026-03-01T10:00:00.123456789Z';
const encode = raw => Buffer.from(raw).toString('base64url');

test('invalid page limits and cursors fail before storage', async t => {
  const { app, rows, reads } = setup(t);
  const tokens = ['new', 'new\nbad\nn', 'new\n2026-03-01T10:00:00\nn', 'new\n2026-02-30T00:00:00Z\nn',
    'new\nnow\nn\nmore', 'new\n' + date + '\n ', 'all\n' + date + '\nn'].map(encode);
  const params = ['bucket=invalid', 'limit=abc', ...['=', 'x', ...tokens, tokens[0] + '!'].map(v => 'cursor=' + v)];
  for (const q of params) assert.equal((await app.inject('/notifications?' + q)).statusCode, 400, q);
  assert.equal(rows.counted, undefined);
  assert.deepEqual(reads, []);
});

test('pages retain the timestamp and id tie breaker inside the requested workspace', async t => {
  const { app, rows, reads } = setup(t);
  rows.total = 4000000000;
  const edge = { _id: '0', createdDate: date };
  const last = { _id: '-', createdDate: date };
  rows.userNotifications = [edge, last];
  const first = (await app.inject('/notifications?bucket=ALL&workspace=main&limit=0')).json();
  assert.equal(first.nextCursor, encode('all\n' + date + '\n0'));
  assert.equal(first.records.length, 1);
  assert.equal(first.unreadCount, 2147483647);
  assert.deepEqual(reads[0][1], { recipientUserId: 'b', hiddenByBlock: { $ne: true }, 'payload.workspaceGroupId': null });
  assert.equal(rows.options[0].limit, 2);
  rows.userNotifications = [last];
  const cursor = encode(' All \n' + date + '\n 0 ') + '=';
  const next = (await app.inject('/notifications?bucket=all&workspace=w&limit=99&cursor=' + cursor)).json();
  assert.equal(next.nextCursor, null);
  assert.equal(next.records[0].id, '-');
  assert.equal(rows.options[1].limit, 51);
  assert.equal(reads[1][1]['payload.workspaceGroupId'], 'w');
  assert.deepEqual(reads[1][1].$or, [{ createdDate: { $lt: date } }, { createdDate: date, _id: { $lt: '0' } }]);
  assert.equal((await app.inject('/notifications?limit=')).statusCode, 200);
  assert.equal(rows.options[2].limit, 21);
  assert.equal(reads[2][1].readAtIso, null);
  rows.userNotifications = new MongoServerError({ message: 'unavailable' });
  assert.equal((await app.inject('/notifications')).statusCode, 503);
});

function syncing(t) {
  const { app, rows, db } = setup(t);
  rows.total = 3;
  rows.userNotifications = [];
  const notifications = db.collection('userNotifications');
  const find = notifications.find;
  notifications.find = (q, opts) => {
    if (opts) { rows.match = q; return find(q, opts); }
    rows.visible = q;
    return rows.cached;
  };
  const collection = db.collection;
  db.collection = key => key === 'userNotifications' ? notifications : collection(key);
  const sync = payload => app.inject({ method: 'POST', url: '/notifications/sync',
    headers: { 'content-type': 'application/json' }, payload });
  return { app, rows, sync };
}

test('sync validates known items before reading and counts only nonblank ids', async t => {
  const { app, rows, sync } = syncing(t);
  assert.equal((await app.inject({ method: 'POST', url: '/notifications/sync' })).statusCode, 400);
  for (const body of [undefined, '{', '{} {}', [], 4, { bucket: 1 }, { workspace: false }, { limit: '1' },
    { loadedTail: [] }, { loadedTail: { id: true } }, { knownItems: {} }, { knownItems: [1] },
    { knownItems: [{ id: 1 }] }, { knownItems: [{ revision: '2' }] }, { knownItems: [{ revision: 1e20 }] },
    { knownItems: Array(501).fill({ id: 'n' }) }])
    assert.equal((await sync(body)).statusCode, 400, JSON.stringify(body)?.slice(0, 60));
  assert.equal(rows.counted, undefined);
  assert.equal(rows.visible, undefined);
  rows.cached = [];
  const valid = await sync({ knownItems: [null, { id: ' ' }, ...Array(500).fill({ id: '0' })] });
  assert.deepEqual(valid.json().removedIds, ['0']);
  assert.equal(rows.options[0].limit, 500);
  assert.equal((await sync('null')).statusCode, 200);
});

test('sync preserves known order and removes read, moved and missing notifications', async t => {
  const { rows, sync } = syncing(t);
  const row = (id, revision, group = 'g') => ({ _id: id, revision, payload: { workspaceGroupId: group } });
  rows.cached = [row('later', 3), row('same', 4000000000), row('other', 2, 'h'),
    { ...row('read', 1), readAtIso: date }, row('edited', 2)];
  rows.userNotifications = [row('new', 1), row('edited', 4)];
  const knownItems = [' edited ', 'later', '0', 'other', 'read', 'edited', ' '].map(id => ({ id }));
  knownItems.push({ id: 'same', revision: 4000000000 });
  const result = await sync({ workspace: 'g', knownItems, loadedTail: { id: '0', createdAtIso: date } });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json().removedIds, ['0', 'other', 'read']);
  assert.deepEqual(result.json().upserts.map(r => [r.id, r.revision]), [['edited', 4], ['later', 3], ['new', 1]]);
  assert.deepEqual(rows.visible, { recipientUserId: 'b', hiddenByBlock: { $ne: true },
    _id: { $in: ['edited', 'later', '0', 'other', 'read', 'same'] } });
  assert.deepEqual(rows.match.$or, [{ createdDate: { $gt: date } }, { createdDate: date, _id: { $gte: '0' } }]);
  assert.equal(rows.options[0].limit, 27);
  rows.userNotifications = [];
  rows.cached = [{ ...row('read', 2, ''), readAtIso: date }, row('moved', 2)];
  const main = (await sync({ bucket: 'all', workspace: 'main', knownItems: [{ id: 'read' }, { id: 'moved' }] })).json();
  assert.deepEqual(main.removedIds, ['moved']);
  assert.equal(main.upserts[0].id, 'read');
});

test('legacy ObjectId notifications compare by string id and ignore incomplete tails', async t => {
  const { rows, sync } = syncing(t);
  const id = '507f1f77bcf86cd799439011';
  rows.cached = [];
  rows.userNotifications = [{ _id: 'legacy' }];
  const reply = await sync({ knownItems: [{ id }], loadedTail: { createdAtIso: date } });
  assert.equal(rows.visible._id.$in[0].toHexString(), id);
  assert.equal(rows.match.$or, undefined);
  assert.deepEqual(reply.json().removedIds, [id]);
  assert.equal(reply.json().upserts[0].revision, 1);
});
