import assert from 'node:assert/strict';
import test from 'node:test';
import { chatDatabase } from './support/chat-database.mjs';
import { fixture } from './support/chat-rooms.mjs';
import { MongoServerError } from 'mongodb';
import { messages, write } from '../domain/chat/messages.mjs';
import { requireChat } from '../domain/chat/chats.mjs';

const path = '/navigator/chat-access';
const blocked = '/navigator/contacts/blocked';
test('chat queries validate before loading rooms and support signed 64-bit revisions', async t => {
  const { app, rows, reads } = fixture(t);
  messages(app);
  const root = '/activities/chats/';
  for (const [path, param] of [
    ['%20/header-sync', ''], ['page', 'pendingOnly=invalid'], ['page', 'limit=1.5'], ['room/members/page', 'adminServiceOnly=yes'],
    ['room/messages', 'limit=2147483648'], ['room/header-sync', 'knownRevision=fail'],
    ['room/header-sync', 'knownRevision=9223372036854775808'], ['room/header-sync', 'knownRevision=-9223372036854775809'],
  ]) assert.equal((await app.inject(root + path + '?userId=b&' + param)).statusCode, 400, param);
  assert.equal((await app.inject(blocked + '?pendingOnly=no')).statusCode, 400);
  assert.deepEqual(reads, []);
  rows.chats = [{ id: 'room', ownerUserId: 'b', revision: 3, memberIds: ['b'] }];
  const header = root + 'room/header-sync?userId=b&knownRevision=';
  for (const value of ['', '3', '9223372036854775807', '-9223372036854775808'])
    assert.equal((await app.inject(header + value)).json().changed, value !== '3');
  for (const value of ['1', 'true', 'T', 't', 'True', 'TRUE']) {
    const response = await app.inject(root + 'room/members/page?userId=b&pendingOnly=' + value + '&adminServiceOnly=F');
    assert.equal(response.json().total, 0);
  }
  assert.equal(reads.some(([name]) => name === 'users'), false);
});

test('snapshot filters invisible requests and peers before returning sorted contact cards', async t => {
  const { app, rows, reads } = fixture(t);
  const event = { leftUserId: 'a', rightUserId: 'b', requestedBy: 'a', status: 'pending', eventId: 'e' };
  rows.chatAccess = [
    { ...event, _id: 'expired', expiresAtIso: '2000-01-01T00:00:00Z' },
    { ...event, _id: 'closed', status: 'approved' },
    { ...event, _id: 'outgoing', leftUserId: 'b', rightUserId: 'a' },
    { ...event, _id: 'archived', status: 'archived' },
    { _id: 'group', leftUserId: 'b', rightUserId: 'a', status: 'approved', requestedAtIso: '2026-01-01',
      groupChatId: 'g', version: 3, message: 'Hello', decidedAtIso: '2026-01-02' },
    { ...event, _id: 'active', requestedAtIso: '2026-02-01', expiresAtIso: '2999-01-01T00:00:00Z' },
    ...['missing', 'deleted', 'old', 'z', 'blocked', 'foreign'].map(id => ({ ...event, leftUserId: id, _id: id })),
  ];
  rows.users = [
    { userId: 'a', gender: ' woman ', images: [{ private: true }] },
    { userId: 'deleted', profileStatus: 'DELETED' }, { userId: 'old', deletedAtIso: 'yesterday' },
    { userId: 'z' }, { userId: 'blocked', blockedUserIds: [' b '] }, { userId: 'foreign', workspaceGroupId: 'other' },
  ];
  const response = await app.inject(path);
  assert.equal(response.statusCode, 200);
  const { records, ...rest } = response.json();
  assert.deepEqual(rest, { contacts: [], pendingCount: 1, blockedCount: 1 });
  assert.deepEqual(records.map(r => r.id), ['active', 'group']);
  assert.deepEqual(records[0].contact, { id: 'a', userId: 'a', name: 'Contact', initials: '', city: '',
    avatarUrl: '', gender: 'woman', headline: '', methods: [], createdAtIso: '2026-02-01', updatedAtIso: '2026-02-01' });
  assert.equal(records[0].eventId, 'e');
  assert.equal(records[1].contact.updatedAtIso, '2026-01-02');
  assert.equal(records[1].groupChatId, 'g');
  assert.equal(records[1].message, 'Hello');
  assert.deepEqual(reads[0], ['chatAccess', { $or: [{ leftUserId: 'b' }, { rightUserId: 'b' }] }]);
  assert.equal(reads.length, 2);
});

test('blocked page preserves the original order, missing profiles and cursor', async t => {
  const { app, owner, rows, reads } = fixture(t);
  owner.blockedUserIds = ['missing', ' a ', 'b'];
  rows.users = [{ userId: 'a', name: ' A ', initials: 'A', city: 'Paris', images: ['first', 'second'] }];
  assert.deepEqual((await app.inject(blocked + '?limit=2')).json(), {
    items: [{ id: 'missing' }, { id: 'a', name: 'A', initials: 'A', city: 'Paris', avatarUrl: 'first' }],
    total: 3, nextCursor: '2',
  });
  assert.deepEqual(reads[0], ['users', { userId: { $in: ['missing', 'a'] } }]);
  assert.deepEqual((await app.inject(blocked + '?cursor=3')).json(), { items: [], total: 3, nextCursor: null });
  assert.equal(reads.length, 1);
});

test('snapshot rejects anonymous users and returns 503 on either database read failure', async t => {
  const { app, owner, rows, reads } = fixture(t);
  for (const id of ['', 'anonymousUser']) {
    owner.userId = id;
    assert.equal((await app.inject(path)).statusCode, 401);
  }
  assert.equal(reads.length, 0);
  owner.userId = 'b';
  rows.chatAccess = new MongoServerError({ message: 'records' });
  assert.equal((await app.inject(path)).statusCode, 503);
  rows.chatAccess = [{ leftUserId: 'a', rightUserId: 'b' }];
  rows.users = new MongoServerError({ message: 'profiles' });
  assert.equal((await app.inject(path)).statusCode, 503);
  assert.equal((await app.inject(blocked)).statusCode, 503);
});

test('PUT selects only a still-visible room in the requested group after commit', async t => {
  const { app, rows, reads } = fixture(t);
  const put = (action = 'request', groupChatId = '') =>
    app.inject({ method: 'PUT', url: path + '/a', payload: { action, groupChatId } });
  const pending = { _id: 'pair', leftUserId: 'a', rightUserId: 'b', requestedBy: 'b', status: 'pending', version: 3 };
  rows.current = pending;
  rows.users = [{ userId: 'a' }, { userId: 'other' }];
  for (const change of [{ requestedBy: 'a' }, { status: 'rejected' }, { leftUserId: 'other' },
    { eventId: 'e' }, { groupChatId: 'other' }, { status: 'archived' }]) {
    rows.chatAccess = [{ ...pending, ...change }];
    const response = await put();
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().chat, undefined);
  }
  rows.chatAccess = [pending];
  rows.users = [{ userId: 'a', blockedUserIds: ['b'] }];
  assert.equal((await put()).json().chat, undefined);
  assert.equal(reads.filter(([name]) => name === 'chats').length, 0);
  rows.users = [{ userId: 'a' }];
  const room = { id: 'c-contact-YQpi.4', ownerUserId: 'b', memberIds: ['a', 'b'] };
  rows.chats = [room];
  assert.equal((await put()).json().chat.id, room.id);
  assert.deepEqual(reads.at(-1), ['chats', { id: room.id, ownerUserId: 'b', archivedAtIso: null }]);
  rows.chats = new MongoServerError({ message: 'room' });
  assert.equal((await put()).statusCode, 503);
  rows.current = { ...pending, status: 'approved', requestedBy: 'a' };
  rows.chatAccess = [rows.current];
  rows.chats = [room];
  assert.equal((await put('approve')).json().chat, undefined);
  rows.chats.push({ ...room, ownerUserId: 'a' });
  assert.equal((await put('approve')).json().chat.id, room.id);
  rows.current.groupChatId = 'g';
  rows.chats = [{ ...room, id: 'g' }];
  assert.equal((await put('approve', 'g')).json().chat.id, 'g');
  rows.current = { ...rows.current, status: 'rejected' };
  assert.equal((await put('reject', 'g')).json().chat, undefined);
});

test('PUT rejects invalid targets and commands before accessing storage', async t => {
  const { app, reads, owner } = fixture(t);
  const put = (id, payload) => app.inject({ method: 'PUT', url: path + '/' + id, payload });
  for (const id of ['b', '%20']) assert.equal((await put(id, {})).statusCode, 404);
  for (const body of [undefined, { action: 1 }, { message: [] }, { groupChatId: {} }, { version: true }])
    assert.equal((await put('a', body)).statusCode, 400);
  owner.userId = 'anonymousUser';
  assert.equal((await put('a', { action: 'request' })).statusCode, 401);
  assert.deepEqual(reads, []);
});

test('personal blocks revoke direct reads, including header sync on an open session', async t => {
  const { app, rows, reads } = fixture(t);
  const a = { userId: 'a', name: 'Alice' }, b = { userId: 'b' };
  const room = { id: 'room', ownerUserId: 'b', channelType: 'contact', memberIds: ['a', 'b'], unread: 7 };
  rows.chats = [room];
  rows.users = [a, b];
  const view = '/activities/chats/by-id/room?userId=b';
  const header = '/activities/chats/room/header-sync?userId=b';
  const result = (await app.inject(view)).json();
  assert.equal(result.unread, 7);
  assert.equal(result.members[0].name, 'Alice');
  assert.equal(reads.filter(([name]) => name === 'users').length, 1);
  for (const [user, target] of [[a, 'b'], [b, 'a']]) {
    user.blockedUserIds = [' ' + target + ' '];
    for (const url of [view, header]) assert.equal((await app.inject(url)).statusCode, 404);
    delete user.blockedUserIds;
  }
  rows.users = new MongoServerError({ message: 'unavailable' });
  assert.equal((await app.inject(header)).statusCode, 503);
  rows.users = new Error('unexpected');
  assert.equal((await app.inject(header)).statusCode, 500);
  for (const copy of [{ ...room, contactGroup: true }, { ...room, memberIds: ['b'] }, { ...room, channelType: 'event' }]) {
    rows.chats = [copy];
    assert.equal((await app.inject(header)).statusCode, 200);
  }
  rows.users = [];
  assert.deepEqual((await app.inject(view)).json().members, []);
  rows.chats = [room];
  assert.equal((await app.inject(header)).statusCode, 200);
});

test('block returns both updated counters and leave returns the latest owner counts', async t => {
  const { app, owner, db: reads } = fixture(t);
  const pending = { _id: 'g:a:b', leftUserId: 'a', rightUserId: 'b', requestedBy: 'a', status: 'pending', groupChatId: 'g' };
  const { db, calls } = chatDatabase(
    [owner, { userId: 'a' }], [pending], { matchedCount: 1 }, {}, { contactRequestsPending: 0 },
    { blockedUserIds: ['z', 'a'] }, { matchedCount: 0 }, { matchedCount: 0 },
    { memberIds: ['b'], archivedAtIso: '2026-01-03T08:00:00Z' }, { activities: { chats: 3 } },
  );
  const collection = db.collection;
  db.collection = name => {
    const rows = collection(name);
    if (name !== 'chatAccess') return rows;
    return { ...rows, find: (query, options) => options?.session
      ? rows.find(query, options) : reads.collection(name).find(query, options) };
  };
  app.addHook('onRequest', async req => { req.db = db; });
  const result = await app.inject({ method: 'PUT', url: '/navigator/chat-access/a', payload: { action: 'block' } });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json(), { records: [], contacts: [], pendingCount: 0, blockedCount: 2 });
  const leave = await app.inject({ method: 'POST', url: '/activities/chats/g/leave' });
  assert.equal(leave.json().chats, 3);
  assert.deepEqual(calls.at(-2), ['chats.findOne', { id: 'g', ownerUserId: 'b', channelType: 'contact' }]);
  assert.equal(calls.length, 10);
});

test('account owns contact headers and message grants while event rooms keep the selected profile', async t => {
  const { app, owner, rows, reads, db } = fixture(t);
  Object.assign(owner, { userId: 'child', accountUserId: ' b ' });
  const header = '/activities/chats/room/header-sync?userId=child';
  const room = { id: 'room', ownerUserId: 'b', channelType: 'contact', unread: 7 };
  rows.chats = [room];
  assert.equal((await app.inject(header)).statusCode, 401);
  assert.deepEqual(reads, [
    ['chats', { ownerUserId: 'b', id: 'room', channelType: 'contact' }],
    ['users', { userId: 'b' }],
  ]);
  rows.users = new MongoServerError({ message: 'account' });
  assert.equal((await app.inject(header)).statusCode, 503);
  rows.users = [{ userId: 'b' }];
  assert.equal((await app.inject(header)).json().unread, 7);
  rows.accessPolicyDefinitions = [{ permission: 'chat.message.delete', resourceType: 'chat', grants: [] }];
  for (const [userId, statusCode] of [['child', 404], ['b', 404], ['other', 403]]) {
    await assert.rejects(write({ db, query: { userId } }, owner, 'room', {}, 'delete', 'missing'), { statusCode });
    assert.equal(reads.findLast(([name]) => name === 'accessPolicyDefinitions')[1][2].$lookup.pipeline[0].$match.subjectUserId, 'b');
  }
  rows.chats = [{ ...room, channelType: 'event', ownerUserId: 'child', unread: 3 }];
  assert.equal((await app.inject(header)).json().unread, 3);
  assert.equal(owner.userId, 'child');
  assert.deepEqual(rows.writes, []);
});

test('room selection prefers owner, honors scoped support and limits archives to history', async () => {
  const room = { id: 'room', ownerUserId: 'a', memberIds: ['b'], channelType: 'event' };
  const me = { userId: 'b' };
  const mine = { ...room, ownerUserId: 'b' };
  let copies = [room, mine], archive;
  const db = { collection: () => ({
    find: filter => {
      assert.deepEqual(filter, { id: 'room', archivedAtIso: null });
      return { toArray: async () => copies };
    },
    findOne: async filter => {
      assert.equal(filter.ownerUserId, 'b');
      return archive;
    },
  }) };
  const read = (user = me, history = false) => requireChat(db, user, ' room ', history);
  assert.equal((await read()).viewer, mine);
  copies = [room];
  assert.equal((await read()).viewer, room);
  copies = [{ ownerUserId: 'a', channelType: 'supportCase' }];
  await assert.rejects(read(), { statusCode: 404 });
  await assert.rejects(read({ ...me, admin: true, workspaceGroupId: 'foreign' }), { statusCode: 404 });
  assert.equal((await read({ ...me, admin: true })).viewer, copies[0]);
  for (const shape of [{ channelType: ' SupportCASE ' }, { supportCase: {} }, { id: 'c-support-admin-42' }]) {
    const support = { ...shape, ownerUserId: 'a', memberIds: [' b '], supportBaseGroupId: 'g' };
    copies = [support];
    assert.equal((await read()).viewer, support);
    await assert.rejects(read({ ...me, admin: true, workspaceGroupId: 'other' }), { statusCode: 404 });
    await assert.rejects(read({ ...me, hostTier: 'Admin', workspaceGroupId: 'other' }), { statusCode: 404 });
    assert.equal((await read({ userId: 'admin-demo-ava', workspaceGroupId: 'g' })).viewer, support);
    assert.equal((await read({ userId: 'ops', statusText: 'Admin workspace', workspaceGroupId: 'g' })).viewer, support);
  }
  copies = [{ ownerUserId: 'a', channelType: 'appSupport', supportBaseGroupId: 'g' }];
  assert.equal((await read({ ...me, admin: true, workspaceGroupId: 'g' })).viewer, copies[0]);
  await assert.rejects(read({ ...me, hostTier: 'admin', workspaceGroupId: 'g' }), { statusCode: 404 });
  copies = [];
  await assert.rejects(requireChat(db, me, ' '), { statusCode: 404 });
  await assert.rejects(read({}), { statusCode: 401 });
  await assert.rejects(read(me, true), { statusCode: 404 });
  for (const archivedAtIso of ['bad', '2026-01-03', '2026-01-03T08:00:00', '2026-02-31T08:00:00Z']) {
    archive = { ...mine, archivedAtIso };
    await assert.rejects(read(me, true), { statusCode: 404 });
  }
  archive.archivedAtIso = '2026-01-03T08:00:00Z';
  await assert.rejects(read(), { statusCode: 404 });
  assert.deepEqual(await read(me, true), { viewer: { ...archive, memberIds: [] }, copies: [], actor: me });
  assert.deepEqual(archive.memberIds, ['b']);
  archive.ownerUserId = 'a';
  await assert.rejects(read(me, true), { statusCode: 404 });
});

test('contact opens only a shared room and returns fresh counters without overwriting messages', async t => {
  const { app, owner, rows, reads } = fixture(t);
  const post = () => app.inject({ method: 'POST', url: '/activities/chats/contact', payload: { targetUserId: ' a ' } });
  owner.accountUserId = 'b';
  owner.userId = 'child';
  rows.current = { version: 3 };
  rows.users = [{ userId: 'a', name: '🌍anna Test' }, { userId: 'b', name: '🌍b' }];
  const room = { id: 'existing', ownerUserId: 'b', channelType: 'contact', memberIds: ['a', 'b'], unread: 2 };
  rows.chats = [room, { ...room, ownerUserId: 'a' }];
  rows.latest = [{ ...room, unread: 7 }];
  assert.equal((await post()).json().unread, 7);
  assert.deepEqual(reads[0], ['chatAccess', { _id: '1:ab', status: 'approved' }]);
  assert.equal(rows.writes.length, 0);
  rows.chats[1].id = 'other';
  rows.latest = [{ ...room, id: 'c-contact-YQpi.3', lastMessage: 'latest' }];
  const result = (await post()).json();
  assert.equal(result.lastMessage, 'latest');
  assert.equal(result.id, 'c-contact-YQpi.3');
  assert.deepEqual(rows.writes.map(w => w.change.$setOnInsert.ownerUserId), ['a', 'b']);
  assert.deepEqual(rows.writes.map(w => w.change.$setOnInsert.avatar), ['🌍B', '🌍T']);
  for (const { change, options } of rows.writes) {
    assert.deepEqual(Object.keys(change), ['$setOnInsert']);
    assert.equal(change.$setOnInsert.id, result.id);
    assert.deepEqual(change.$setOnInsert.memberIds, ['a', 'b']);
    assert.equal(options.upsert, true);
  }
  rows.updated = [{ userId: 'a', blockedUserIds: ['b'] }, { userId: 'b' }];
  assert.equal((await post()).statusCode, 404);
});

test('missing permissions, unavailable users, and storage errors stop contact creation', async t => {
  const { app, owner, rows } = fixture(t);
  const post = (targetUserId = 'a') => app.inject({ method: 'POST', url: '/activities/chats/contact', payload: { targetUserId } });
  assert.equal((await post('b')).statusCode, 400);
  assert.equal((await post('')).statusCode, 400);
  owner.userId = '';
  assert.equal((await post()).statusCode, 401);
  owner.userId = 'b';
  assert.equal((await post()).statusCode, 403);
  rows.current = {};
  assert.equal((await post()).statusCode, 404);
  rows.users = [{ userId: 'a' }, { userId: 'b', deletedAtIso: 'deleted' }];
  assert.equal((await post()).statusCode, 404);
  rows.users = [{ userId: 'a', initials: 'A' }, { userId: 'b' }];
  rows.chats = [];
  for (const name of ['chatAccess', 'users', 'chats']) {
    const saved = rows[name];
    rows[name] = new MongoServerError({ message: name });
    assert.equal((await post()).statusCode, 503);
    rows[name] = saved;
  }
  for (const step of [1, 2]) {
    rows.writes.length = 0;
    rows.failWrite = step;
    assert.equal((await post()).statusCode, 503);
    assert.equal(rows.writes.length, step);
  }
  assert.equal(rows.writes[1].change.$setOnInsert.avatar, 'A');
  assert.equal(rows.writes[1].change.$setOnInsert.id, 'c-contact-YQpi');
});

test('message routes separate new sends, edits, missing rooms and failed reads', async t => {
  const { app, rows, reads } = fixture(t);
  messages(app);
  const url = '/activities/chats/room/messages';
  const post = (suffix, payload) => app.inject({ method: 'POST', url: url + suffix, payload });
  assert.equal((await app.inject(url)).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: url + '/m/send',
    headers: { 'content-type': 'application/json' }, payload: '{' })).statusCode, 404);
  for (const payload of [undefined, [], { pinned: 'false' }, { pinned: 1 }, { text: 7 }, { emoji: false }])
    assert.equal((await post('/m/pin', payload)).statusCode, 400);
  assert.equal((await post('/m/edit', { text: ' ' })).statusCode, 400);
  assert.equal((await post('', {})).statusCode, 400);
  assert.deepEqual(reads, []);
  rows.chats = [];
  assert.equal((await post('', { text: 'hello' })).statusCode, 403);
  for (const pinned of [false, true, null])
    assert.equal((await post('/m/pin', { pinned })).statusCode, 403);
  assert.equal((await post('/m/delete')).statusCode, 403);
  assert.equal((await app.inject(url + '?userId=b')).statusCode, 404);
  rows.chats = new MongoServerError({ message: 'read' });
  assert.equal((await app.inject(url + '?userId=b')).statusCode, 503);
  assert.deepEqual(rows.writes, []);
});
