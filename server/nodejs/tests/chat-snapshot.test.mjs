import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { MongoServerError } from 'mongodb';
import { chats } from '../domain/chat/chats.mjs';

const path = '/navigator/chat-access';
const blocked = '/navigator/contacts/blocked';
function fixture(t) {
  const app = Fastify();
  t.after(() => app.close());
  const owner = { userId: 'b', contactRequestsPending: 1, blockedUserIds: [' z ', null, ''] };
  const rows = { chatAccess: [], users: [] };
  const reads = [];
  const db = { collection: name => ({ find(query) {
    reads.push([name, query]);
    if (rows[name] instanceof Error) throw rows[name];
    return rows[name];
  } }) };
  app.addHook('onRequest', async req => { req.db = db; req.delegated = owner; });
  chats(app);
  return { app, owner, rows, reads };
}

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
