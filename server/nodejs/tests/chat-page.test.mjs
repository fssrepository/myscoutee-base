import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoServerError } from 'mongodb';
import { fixture as roomFixture } from './support/chat-rooms.mjs';
import { bounds, listing, page, readCursor } from '../domain/chat/chats.mjs';

const owner = { userId: 'me', activities: { chats: 7 } };
const filter = { ownerUserId: 'me', archivedAtIso: null };
const channels = { $in: ['contact', 'appSupport', 'supportCase'] };

function fixture(items = [], total) {
  const traces = [];
  const db = {
    collection(name) {
      assert.equal(name, 'chats');
      return {
        find(query, options) {
          traces.push({ query, options });
          return { toArray: async () => items.slice() };
        },
        async countDocuments(query) {
          assert.notEqual(total, undefined, 'unexpected count');
          assert.deepEqual(query, filter);
          return total;
        },
      };
    },
  };
  return { db, traces };
}

test('combined contexts retain the owner filter, dates, counters and stable relevance order', async () => {
  const { db, traces } = fixture([{ id: 'a', title: ' Ada ' }]);
  const result = await listing(db, owner, {
    contextFilter: ' contacts,appSupport,unknown ', cursor: ' 2 ', limit: '110', sort: ' Relevance ',
    sortDirection: 'ASC', rangeStartIso: ' 2026-03-01 ', rangeEndIso: '2026-04-01',
  });
  assert.equal(result.chats, 7);
  assert.equal(result.total, 3);
  assert.equal(result.items[0].title, 'Ada');
  assert.equal(result.nextCursor, null);
  assert.deepEqual(traces[0].query, { ...filter, channelType: channels, dateIso: { $gte: '2026-03-01', $lte: '2026-04-01' } });
  assert.deepEqual(traces[0].options, { skip: 2, limit: 100, sort: { unread: 1, dateIso: -1, id: 1 }, projection: undefined });
  await listing(db, owner, { contextFilter: 'contacts' });
  assert.equal(traces[1].query.channelType, 'contact');
  await listing(db, owner, { contextFilter: 'service', limit: '1' }, true);
  assert.deepEqual(traces[2].query.channelType, { $in: ['appSupport', 'supportCase'] });
  assert.equal(traces[2].options.limit, 100);
});

test('reject invalid offsets and cursor fields, clamp totals independently of continuation', () => {
  for (const cursor of ['-2', '2147483648', '1e2', '1.2', '', 'garbage'])
    assert.deepEqual(bounds({ cursor, limit: '-1' }), [0, 10]);
  assert.deepEqual(bounds({ cursor: ' +002 ', limit: '3' }), [2, 3]);
  assert.deepEqual(page([{}], 7, 3e9), { items: [{}], total: 2147483647, nextCursor: '8' });
  for (const raw of ['{', '{}', '{"id":1}', '{"id":"a","at":1}', ...[0.5, 2147483648, -2147483649].map(unread =>
    JSON.stringify({ id: 'a', unread }))]) assert.equal(readCursor(raw), null);
});

test('a missing date falls back to offset only on a first page', async () => {
  const first = { id: 'a', dateIso: 'when', unread: 2 };
  const anchor = JSON.stringify({ id: 'a', at: 'when', unread: 2 });
  for (const cursor of ['', anchor]) {
    for (const item of [first, { id: 'a' }]) {
      const { db, traces } = fixture(cursor ? [item, { id: 'b' }] : [item], 3e9);
      const result = await listing(db, owner, { cursor, limit: '1' });
      assert.equal(result.total, 2147483647);
      assert.equal(result.items.length, 1);
      assert.equal(result.nextCursor, item.dateIso ? anchor : cursor ? null : '1');
      assert.equal(traces[0].options.limit, cursor ? 2 : 1);
    }
  }
});

test('continuations handle ascending dates, ties and null unread values', async () => {
  for (const sortDirection of ['asc', 'desc']) {
    const asc = sortDirection === 'asc', op = asc ? '$gt' : '$lt';
    for (const unread of [null, 2]) {
      const cursor = JSON.stringify({ id: 'a', at: 'd', unread });
      const { db, traces } = fixture([{ id: 'b', dateIso: 'y' }], 8);
      const result = await listing(db, owner, { cursor, sortDirection, secondaryFilter: 'relevant' });
      assert.equal(result.nextCursor, null);
      const choices = [{ unread, dateIso: { $lt: 'd' } }, { unread, dateIso: 'd', id: { $gt: 'a' } }];
      if (unread !== null) {
        choices.push({ unread: { [op]: unread } });
        if (!asc) choices.push({ unread: null });
      } else if (asc) choices.push({ unread: { $ne: null } });
      assert.deepEqual(traces[0].query, { $and: [filter, { $or: choices }] });
      await listing(db, owner, { cursor, sortDirection });
      assert.deepEqual(traces[1].query.$and[1].$or[0], { dateIso: { [op]: 'd' } });
    }
  }
});

test('members use the whole visible roster for the count, including after a cursor', async t => {
  const { app, owner, rows, reads } = roomFixture(t);
  rows.chats = [{ id: 'r', ownerUserId: owner.userId, memberIds: [' a ', 'b', 'b', '', 'c', 'z'] }];
  rows.users = [{ userId: 'b', name: ' 🌍 Bob Jones ', gender: ' WOMAN ', images: [null, ' ', ' image '] }, { userId: 'c' }];
  rows.total = 3;
  const path = '/activities/chats/r/members/page?userId=b';
  const page = await app.inject(path + '&limit=1&cursor=' + encodeURIComponent('{"id":"a"}'));
  assert.equal(page.statusCode, 200);
  assert.deepEqual(page.json(), { total: 3, nextCursor: '{"id":"b"}', items: [
    { id: 'b', name: '🌍 Bob Jones', gender: 'woman', initials: '🌍B', imageUrl: 'image', status: 'accepted' },
  ] });
  const match = { userId: { $in: ['a', 'b', 'c', 'z'], $nin: ['z'] }, blockedUserIds: { $ne: 'b' } };
  assert.deepEqual(rows.counted, match);
  assert.deepEqual(reads[1], ['users', { $and: [match, { userId: { $gt: 'a' } }] }]);
  assert.equal(rows.options[0].limit, 2);
  rows.users = [{ userId: 'c' }, { userId: 'd', initials: 'DD' }];
  const last = (await app.inject(path)).json();
  assert.deepEqual(last.items.map(u => u.initials), ['C', 'DD']);
  assert.equal(last.nextCursor, null);
  rows.users = new MongoServerError({ message: 'users' });
  assert.equal((await app.inject(path)).statusCode, 503);
  assert.equal((await app.inject(path + '&pendingOnly=true')).json().total, 0);
  delete rows.chats[0].memberIds;
  assert.equal((await app.inject(path)).json().total, 0);
});

test('room read routes return 503 for Mongo failures and preserve validation errors', async t => {
  const { app, rows } = roomFixture(t);
  rows.chats = new MongoServerError({ message: 'chats' });
  for (const suffix of ['', '/page', '/by-id/r', '/r/members/page', '/r/header-sync']) {
    const path = '/activities/chats' + suffix;
    assert.equal((await app.inject(path)).statusCode, 400);
    assert.equal((await app.inject(path + '?userId=b')).statusCode, 503);
  }
});
