import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoServerError } from 'mongodb';
import { fixture as roomFixture } from './support/chat-rooms.mjs';
import { history, messagePreview } from '../domain/chat/messages.mjs';
import { bounds, chatInitials, listing, page, profiles, readCursor } from '../domain/chat/chats.mjs';

test('chat initials prefer saved values and use whole Unicode characters', () => {
  assert.equal(chatInitials({ initials: 'ID' }, ''), 'ID');
  for (const [name, expected] of [['', 'CH'], [' \t ', 'CH'], ['ő', 'Ő'], ['🌍b', '🌍B'], ['  Éva M  Nagy ', 'ÉN']])
    assert.equal(chatInitials({}, name), expected);
});

test('default profile reads omit block lists and deduplicate participants', async () => {
  const db = { collection: () => ({ find(filter, { projection }) {
    assert.deepEqual(filter, { userId: { $in: ['a'] } });
    assert.equal(projection.name, 1);
    assert.equal(projection.blockedUserIds, undefined);
    return [{ userId: 'a', name: 'Alex' }];
  } }) };
  assert.equal((await profiles(db, ['a', '', 'a'])).get('a').name, 'Alex');
});

test('preview uses the first attachment unless text or a deletion supersedes it', () => {
  for (const [type, title, expected] of [
    [' IMAGE ', ' ', 'Sent an image'],
    ['event', ' ', 'Shared an event'],
    ['asset', ' ', 'Shared an asset'],
    ['voice', ' ', 'Sent a voice clip'],
    ['poll', ' ', 'Created a poll'],
    ['link', ' ', 'Shared a link'],
    ['doc', ' Notes ', 'Notes'],
    ['file', ' ', 'Shared an attachment'],
  ]) {
    const attachments = [{ type, title }, { type: 'poll' }];
    assert.equal(messagePreview({ attachments, text: ' ' }).lastMessage, expected);
    assert.equal(messagePreview({ attachments, text: ' hi ' }).lastMessage, 'hi');
  }
  assert.equal(messagePreview({}).lastMessage, '');
  const deleted = messagePreview({ deletedAtIso: 'now', subjectUserId: 'b', text: 'secret' });
  assert.equal(deleted.lastMessage, 'Deleted a message');
  assert.equal(deleted.lastSubjectUserId, null);
});

test('a normal message clears the previous notice subject', () => {
  const notice = messagePreview({ text: 'joined', subjectUserId: 'b' });
  assert.equal(notice.lastSubjectUserId, 'b');
  const next = messagePreview({ id: 'm', text: ' hello ', senderAvatar: { id: 'a' }, sentAtIso: 'now' });
  assert.deepEqual({ ...notice, ...next }, {
    lastMessageId: 'm', lastSubjectUserId: null, lastSenderId: 'a', lastMessage: 'hello', dateIso: 'now',
  });
});

test('target seeks by time and id within the resolved room and continuation ignores newer inserts', async t => {
  const { db, rows, reads } = roomFixture(t);
  rows.chats = [{ id: 'room', ownerUserId: 'me' }];
  const sentAtIso = '2026-01-03T08:00:00Z';
  const owner = { userId: 'me' };
  const message = id => ({ id, sentAtIso, senderAvatar: { id: 'peer' } });
  rows.users = [{ userId: 'peer' }];
  rows.chatMessages = ['m', 'b', 'a'].map(message);
  const collection = db.collection;
  let newer = 14001, boundary = message('z'), target = message('m');
  db.collection = name => name !== 'chatMessages' ? collection(name) : {
    ...collection(name),
    findOne: async (filter, options) => {
      assert.equal(filter.chatId, 'room');
      if (filter.id) {
        assert.equal(filter.id, 'm');
        return target;
      }
      assert.equal(options.skip, 1);
      assert.deepEqual(options.projection, { _id: 0, id: 1, sentAtIso: 1 });
      assert.deepEqual(options.sort, { sentAtIso: 1, id: 1 });
      assert.deepEqual(filter.$or[1], { sentAtIso, id: { $gt: 'm' } });
      return boundary;
    },
    countDocuments: async filter => filter.$or ? newer : 14005,
  };
  rows.total = 2;
  const read = cursor => history({ db }, owner, ' room ', { targetMessageId: ' m ', limit: '2', cursor });
  const result = await read('  ');
  assert.equal(result.total, 14005);
  assert.equal(result.notificationUnread, 2);
  assert.deepEqual(result.items.map(item => item.id), ['m', 'b']);
  assert.deepEqual(JSON.parse(result.nextCursor), { id: 'b', at: sentAtIso });
  const before = () => reads.findLast(([name]) => name === 'chatMessages')[1].$and[1].$or[1].id.$lt;
  assert.equal(before(), 'z');
  assert.deepEqual(reads.findLast(([name]) => name === 'users')[1], { userId: { $in: ['peer'] } });
  rows.chatMessages = [message('a')];
  assert.equal((await read(result.nextCursor)).nextCursor, null);
  assert.equal(before(), 'b');
  boundary = null;
  assert.equal((await read('')).total, 1);
  newer = 1;
  assert.equal((await read('')).total, 1);
  target = null;
  await assert.rejects(read(''), { statusCode: 404 });
});

test('archived history keeps nanosecond cutoffs across message cursors without marking read', async t => {
  const { db, rows, reads } = roomFixture(t);
  const sent = '2026-01-03T08:00:00Z', first = '2026-01-03T08:00:01.100000001Z';
  const last = '2026-01-03T08:00:01.100000002Z';
  const archive = { id: 'room', ownerUserId: 'me' };
  rows.chats = [archive];
  rows.latest = [];
  rows.total = 2;
  rows.users = [owner];
  const message = {
    id: 'm', sentAtIso: sent, senderAvatar: { id: 'me' }, text: 'last', editedAtIso: last,
    previousText: [{ text: 'original' }, { text: 'first', editedAtIso: first }, { text: 'invalid', editedAtIso: 'bad' }, null],
  };
  for (const [cutoff, expected] of [[sent, 'original'], ['2026-01-03T10:00:01.1+02:00', 'original'],
    [first, 'first'], [last, 'last']]) {
    archive.archivedAtIso = cutoff;
    rows.chatMessages = [{ ...message }];
    const page = await history({ db }, owner, 'room', { cursor: '{"id":"ignored"}', limit: '1' }, true);
    assert.deepEqual(reads.findLast(([name]) => name === 'chatMessages')[1], { chatId: 'room', sentAtIso: { $lte: cutoff } });
    assert.equal(page.items[0].text, expected);
    assert.equal(page.items[0].mine, true);
    assert.equal(page.read, null);
    assert.deepEqual(JSON.parse(page.nextCursor), { id: 'm', at: sent });
    assert.equal(rows.counted.recipientUserId, 'me');
  }
  rows.chatMessages = [{ ...message, editedAtIso: 'bad', previousText: [], sentAtIso: '' }, message];
  const next = await history({ db }, owner, 'room', { limit: '1', cursor: JSON.stringify({ id: 'm', at: sent }) }, true);
  assert.deepEqual(reads.findLast(([name]) => name === 'chatMessages')[1].$and, [
    { chatId: 'room', sentAtIso: { $lte: last } },
    { $or: [{ sentAtIso: { $lt: sent } }, { sentAtIso: sent, id: { $lt: 'm' } }] },
  ]);
  assert.equal(next.items[0].text, 'Message unavailable');
  assert.deepEqual(JSON.parse(next.nextCursor), { id: 'm' });
  assert.equal(next.read, null);
  rows.latest = [{ id: 'room', ownerUserId: 'me' }];
  rows.chatMessages = [message];
  const own = await history({ db }, owner, 'room', { cursor: JSON.stringify({ id: 'prev', at: last }) }, true);
  assert.equal(own.read, null);
  assert.equal(own.items[0].mine, true);
  assert.deepEqual(rows.writes, []);
});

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

test('support cases only expose normalized status, time and public assignee fields', async () => {
  const hidden = { internal: 'private' };
  const rows = [
    { id: 'plain' }, { id: 'c-support-admin-42' }, { channelType: ' SUPPORTCASE ' },
    { supportCase: { status: 'other', assignee: { userId: '  ' } } },
    ...['Warned', 'Picked', 'Solved', 'Blocked'].map(status => ({
      supportCase: { ...hidden, status: ' ' + status + ' ', updatedAtIso: ' now ',
        assignee: { ...hidden, userId: ' a ', name: ' Ada ', initials: ' A ' } },
    })),
  ];
  const { db } = fixture(rows);
  const { items } = await listing(db, owner, { limit: '20' });
  assert.equal(items[0].supportCase, null);
  for (const item of items.slice(1, 4))
    assert.deepEqual(item.supportCase, { status: 'pending', assignee: null, updatedAtIso: '' });
  for (const [index, status] of ['warned', 'picked', 'solved', 'blocked'].entries())
    assert.deepEqual(items[index + 4].supportCase, {
      status, assignee: { userId: 'a', name: 'Ada', initials: 'A' }, updatedAtIso: 'now',
    });
});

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
  await listing(db, owner, { contextFilter: 'service' });
  assert.deepEqual(traces[2].query.channelType, { $in: ['appSupport', 'supportCase'] });
  await listing(db, owner, { contextFilter: 'service', sort: 'relevance', limit: '1', cursor: '5' }, true);
  assert.deepEqual(traces[3], { query: filter, options: { limit: 100, skip: 0, sort: { dateIso: -1, id: 1 }, projection: undefined } });
});

test('reject invalid offsets and cursor fields, clamp totals independently of continuation', () => {
  for (const cursor of ['-2', '2147483648', '1e2', '1.2', '', 'garbage'])
    assert.deepEqual(bounds({ cursor, limit: '-1' }), [0, 10]);
  assert.deepEqual(bounds({ cursor: ' +002 ', limit: '3' }), [2, 3]);
  assert.deepEqual(page([{}], 7, 3e9), { items: [{}], total: 2147483647, nextCursor: '8' });
  assert.deepEqual(readCursor('{"id":"0","at":null,"unread":null}'), { id: '0', at: null, unread: null });
  for (const raw of ['{', '{}', '{"id":1}', '{"id":"a","at":1}', '{"id":"a"}{}',
    '{"id":"a","unread":1.0}', '{"id":"a","unread":1e0}', ...[0.5, 2147483648, -2147483649].map(unread =>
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

test('empty offset pages keep the total and unset unread counts are omitted from cursors', async () => {
  const empty = await listing(fixture([], 3).db, owner, { cursor: '5' });
  assert.equal(empty.total, 3);
  assert.equal(empty.nextCursor, null);
  const first = await listing(fixture([{ id: 'a', dateIso: 'when' }], 2).db, owner, { limit: '1' });
  assert.deepEqual(JSON.parse(first.nextCursor), { id: 'a', at: 'when' });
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

test('support pages select the workspace and viewer copy before status and date', async () => {
  const traces = [];
  let result = { metadata: [{ total: 5 }], items: [{ id: 'case' }] };
  const db = { collection: () => ({ aggregate(pipeline) {
    traces.push(pipeline);
    return { next: async () => result };
  } }) };
  const q = { contextFilter: 'service', adminServiceOnly: 'TRUE', limit: '1' };
  const admin = { ...owner, workspaceGroupId: 'team', hostTier: ' Admin ' };
  const reversed = { rangeStartIso: '2026-04-02', rangeEndIso: '2026-04-01T10:00' };
  for (const query of [reversed, { ...q, ...reversed }]) {
    const empty = await listing(db, owner, query);
    assert.deepEqual([empty.total, empty.chats, empty.nextCursor], [0, 7, null]);
  }
  assert.equal((await listing(db, {}, {})).total, 0);
  await assert.rejects(listing(db, owner, q), { statusCode: 403 });
  assert.equal(traces.length, 0);
  const page = await listing(db, admin, { ...q, rangeStartIso: '2026-03-01', rangeEndIso: '2026-04-01T01:00:00.123456+01:00',
    secondaryFilter: 'relevant', sortDirection: 'ASC', supportCaseFilter: ' Solved ' });
  assert.deepEqual([page.total, page.nextCursor, page.items[0].id], [5, '1', 'case']);
  assert.equal(traces[0][0].$match.supportBaseGroupId, 'team');
  assert.equal(traces[0][3].$group._id, '$id');
  assert.deepEqual(traces[0][5].$match, { 'supportCase.status': 'solved',
    dateIso: { $gte: '2026-03-01T00:00:00Z', $lte: '2026-04-01T00:00:00.123Z' } });
  assert.deepEqual(traces[0][6].$facet.items, [{ $sort: { unread: 1, dateIso: -1, id: 1 } }, { $skip: 0 }, { $limit: 1 }]);
  result = null;
  assert.equal((await listing(db, { userId: 'admin-demo-ava' }, {
    ...q, rangeStartIso: '2026-02-30', rangeEndIso: 'invalid' })).total, 0);
  assert.equal(traces[1].length, 6);
  result = { metadata: [], items: [] };
  assert.equal((await listing(db, { userId: 'a', statusText: 'ADMIN WORKSPACE' },
    { ...q, rangeStartIso: '1970-01-01T00:00:00Z', rangeEndIso: '2026-03-02T00:00:00+99:99' })).total, 0);
  assert.deepEqual(traces[2][5].$match, { dateIso: { $gte: '1970-01-01T00:00:00Z' } });
});

test('member notice previews resolve names only for visible subjects', async t => {
  const { app, owner, rows, reads } = roomFixture(t);
  const room = { id: 'r', ownerUserId: owner.userId, channelType: 'event', lastMessage: 'joined.', lastSubjectUserId: 'a' };
  const person = { userId: 'a', name: ' Alex ' };
  rows.chats = [room];
  for (const [memberIds, profile, name] of [
    [['a', 'b'], { blockedUserIds: ['b'] }, 'Alex'], [['b'], { blockedUserIds: ['b'] }, 'A member'],
    [['a'], { blockedUserIds: ['b'] }, 'A member'], [['b'], {}, 'Alex'],
    [['a', 'b'], { status: 'd' }, 'A member'], [['b'], { profileStatus: 'DELETED' }, 'A member'],
    [['b'], null, 'A member'],
  ]) {
    room.memberIds = memberIds;
    rows.users = profile ? [{ ...person, ...profile }] : [];
    for (const path of ['page', 'by-id/r', 'r/header-sync']) {
      const result = (await app.inject('/activities/chats/' + path + '?userId=b')).json();
      const item = path === 'page' ? result.items[0] : result;
      assert.equal(item.lastMessage, name + ' joined.');
      assert.equal(item.lastSubjectUserId, undefined);
      assert.ok(reads.at(-1)[1].userId.$in.includes('a'));
    }
  }
  rows.users = new MongoServerError({ message: 'subject' });
  assert.equal((await app.inject('/activities/chats/r/header-sync?userId=b')).statusCode, 503);
});

test('personal blocks hide group labels and senders across page, room and header without hiding messages', async t => {
  const { app, owner, rows, reads } = roomFixture(t);
  const room = { id: 'r', ownerUserId: 'b', memberIds: ['b', 'bob', 'c'], contactGroup: true, channelType: 'contact',
    title: 'Bob', avatar: 'B', lastSenderId: 'bob', invitedByUserId: 'bob', lastMessage: 'hello' };
  const bob = { userId: 'bob' };
  rows.users = [owner, bob, { userId: 'c' }];
  rows.chats = [room];
  const get = path => app.inject('/activities/chats/' + path + '?userId=b');
  for (const incoming of [false, true]) {
    owner.blockedUserIds = incoming ? [] : [' bob '];
    bob.blockedUserIds = incoming ? ['b'] : [];
    const item = (await get('page')).json().items[0];
    assert.deepEqual(item.memberIds, ['b', 'c']);
    assert.deepEqual(item.members.map(m => m.id), item.memberIds);
    assert.deepEqual([item.title, item.avatar, item.lastSenderId, item.lastMessage], ['', '', '', 'hello']);
    assert.ok(!('invitedByUserId' in item));
    assert.deepEqual((await get('by-id/r')).json(), item);
    const before = reads.length;
    const header = (await get('r/header-sync')).json();
    assert.equal(header.lastSenderId, null);
    assert.equal(header.lastMessage, 'hello');
    assert.equal(reads.length - before, incoming ? 2 : 1);
    if (incoming) assert.deepEqual(reads.at(-1), ['users', { userId: 'bob', blockedUserIds: { $ne: 'b' } }]);
  }
  room.channelType = 'event';
  room.invitedByUserId = 'c';
  const event = (await get('by-id/r')).json();
  assert.equal(event.title, 'Bob');
  assert.equal(event.invitedByUserId, 'c');
  room.invitedByUserId = 'b';
  assert.ok(!('invitedByUserId' in (await get('by-id/r')).json()));
  room.ownerUserId = 'c';
  room.invitedByUserId = 'bob';
  bob.blockedUserIds = [];
  assert.ok(!('invitedByUserId' in (await get('by-id/r')).json()));
  assert.equal((await get('r/header-sync')).statusCode, 404);
  room.ownerUserId = 'b';
  for (const sender of ['b', 'bob', 'absent']) {
    room.lastSenderId = sender;
    assert.equal((await get('r/header-sync')).json().lastSenderId, sender === 'absent' ? null : sender);
  }
  rows.users = new MongoServerError({ message: 'sender' });
  assert.equal((await get('r/header-sync')).statusCode, 503);
});

test('notice bodies and quoted replies share preview visibility without exposing internal IDs', async t => {
  const { db, rows, reads } = roomFixture(t);
  rows.users = [{ userId: 'a', name: ' Alex ', images: ['photo'], blockedUserIds: ['me'] }, { userId: 'c' }];
  const notice = { id: 'm', subjectUserId: 'a', text: 'joined.', sender: 'System' };
  const regular = { id: 't', senderId: 'a', sender: 'Alex', text: 'Hello' };
  rows.chatMessages = [notice, { id: 'n', replyTo: notice }, { id: 'p', replyTo: regular },
    { ...notice, id: 'q', deletedAtIso: 'now', replyTo: notice }, { id: 'r', replyTo: { ...regular, senderId: 'c' } }];
  const message = {
    id: 's', sender: 'Alex', senderAvatar: { id: 'a', initials: 'A' }, clientId: 'private', text: 'hello',
    readBy: [{ id: ' a ' }, { id: ' c ' }], reactions: [
      { userId: ' a ' }, { userId: 'c', userName: ' Chris ', userGender: ' Female ', emoji: ' ok ', private: true },
      { userId: 'gone', userName: 'Old', userInitials: 'O', emoji: 'hi', reactedAtIso: ' then ' },
    ],
    attachments: [
      { ownerUserId: ' a ', url: 'private' },
      { ownerUserId: 'c', title: ' Photo ', lifecycleRevision: 7, internal: true, status: ' unavailable ', sizeBytes: 123 },
      { ownerUserId: 'c', type: 'link' },
    ], pinnedByUserId: 'a',
  };
  rows.chatMessages.push(message, { ...message, id: 'v', senderAvatar: { id: 'c' } },
    { id: 'd', sender: 'Old', senderAvatar: { id: 'gone', initials: 'O' }, deletedAtIso: 'now', deletedByUserId: 'a', deletedByName: 'Alex' });
  rows.total = rows.chatMessages.length;
  for (const [memberIds, visible] of [[['a', 'me'], true], [['me'], false], [['a'], false]]) {
    rows.chats = [{ id: 'room', ownerUserId: 'me', memberIds, channelType: 'event' }];
    const { items } = await history({ db }, owner, 'room', {});
    const expected = visible ? 'Alex joined.' : 'A member joined.';
    assert.equal(items[0].text, expected);
    assert.deepEqual(items[1].replyTo, { id: 'm', sender: 'System', text: expected });
    assert.deepEqual(items[2].replyTo, { id: 't', sender: visible ? 'Alex' : '', text: 'Hello' });
    assert.equal(items[3].text, '');
    assert.equal(items[3].replyTo, null);
    assert.equal(items[4].replyTo.sender, 'Alex');
    const blocked = items[5];
    assert.equal(blocked.text, 'hello');
    assert.equal(blocked.senderId, '');
    assert.equal(blocked.clientId, '');
    assert.equal(blocked.senderHidden, visible ? undefined : true);
    assert.equal(blocked.senderName, visible ? 'Alex' : '');
    assert.equal(blocked.senderImageUrl, visible ? 'photo' : '');
    assert.equal(blocked.pinnedByUserId, '');
    assert.deepEqual(blocked.readBy.map(r => r.id), ['c']);
    assert.deepEqual(blocked.reactions, [
      { userId: 'c', userName: 'Chris', userGender: 'woman', userInitials: '', emoji: 'ok', reactedAtIso: '' },
      { userId: 'gone', userName: 'Deleted user', userGender: 'deleted', userInitials: 'DU', emoji: 'hi', reactedAtIso: 'then' },
    ]);
    assert.deepEqual(blocked.attachments, []);
    const [photo, link] = items[6].attachments;
    assert.equal(items[6].attachments.length, 2);
    assert.equal(photo.ownerUserId, 'c');
    assert.equal(photo.title, 'Photo');
    assert.equal(photo.status, 'unavailable');
    assert.equal(photo.sizeBytes, 123);
    assert.equal('lifecycleRevision' in photo || 'internal' in photo, false);
    assert.equal(link.status, 'available');
    assert.equal(link.sizeBytes, null);
    assert.equal(items[6].senderId, 'c');
    assert.equal(items[7].senderName, 'Deleted user');
    assert.equal(items[7].senderInitials, 'DU');
    assert.equal(items[7].senderImageUrl, '');
    assert.equal(items[7].deletedByName, '');
    assert.equal(items[7].deletedByUserId, '');
    assert.equal(JSON.stringify(items).includes('subjectUserId'), false);
    assert.deepEqual(reads.findLast(([name]) => name === 'users')[1].userId.$in, ['a', 'c', 'gone']);
  }
});
