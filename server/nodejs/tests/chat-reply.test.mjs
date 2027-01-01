import assert from 'node:assert/strict';
import test from 'node:test';
import { chats } from '../domain/accounts/purge.mjs';
import { MongoServerError } from 'mongodb';
import { fixture } from './support/chat-rooms.mjs';
import { finishReply, pendingReply, saveChange, write } from '../domain/chat/messages.mjs';

test('unchanged edits validate the owner and return the existing view without writing', async t => {
  const { db, rows, reads } = fixture(t);
  const owner = { userId: 'v', name: 'Viewer' };
  const msg = { id: 'm', chatId: 'room', senderAvatar: { id: 'v' }, text: 'hello', editedAtIso: 'then' };
  rows.users = [owner];
  rows.chats = [{ id: 'room', ownerUserId: 'v' }];
  rows.accessPolicyDefinitions = [{ permission: 'chat.message.edit', resourceType: 'chat', grants: [] }];
  const collection = db.collection;
  let stored = msg;
  db.collection = name => name !== 'chatMessages' ? collection(name) : {
    async findOne(filter) {
      assert.deepEqual(filter, { chatId: 'room', id: 'm' });
      return stored;
    },
  };
  const edit = (action = 'edit', id = ' m ', text = ' hello ') =>
    write({ db, query: { userId: ' v ' } }, owner, ' room ', { text }, action, id);
  await assert.rejects(edit('unknown'), { statusCode: 404 });
  await assert.rejects(edit('edit', ' '), { statusCode: 400 });
  assert.equal(reads.length, 0);
  await assert.rejects(edit('edit', 'm', ' '), { statusCode: 400 });
  const result = await edit();
  assert.equal(result.text, 'hello');
  assert.equal(result.editedAtIso, 'then');
  assert.equal(msg.previousText, undefined);
  const policy = reads.find(([table]) => table === 'accessPolicyDefinitions')[1];
  assert.equal(policy[2].$lookup.pipeline[0].$match.resourceId, 'room');
  for (const [row, statusCode] of [[null, 404], [{ ...msg, senderAvatar: null }, 403],
    [{ ...msg, senderAvatar: { id: 'other' } }, 403], [{ ...msg, deletedAtIso: 'now' }, 400]]) {
    stored = row;
    await assert.rejects(edit(), { statusCode });
  }
  assert.deepEqual(rows.writes, []);
});

test('changes require the original room, version and unredacted quote', async () => {
  const identity = { _id: 'key', chatId: 'room' };
  const blank = { $in: [null, ''] };
  const change = { text: 'updated' };
  for (const [extra, expected] of [
    [{ editedAtIso: '', replyTo: null }, { editedAtIso: blank, deletedAtIso: blank }],
    [{ editedAtIso: 'then', deletedAtIso: 'now', replyTo: { text: ' quote ' } },
      { editedAtIso: 'then', deletedAtIso: 'now', 'replyTo.text': ' quote ' }],
    [{ replyTo: {} }, { editedAtIso: blank, deletedAtIso: blank, 'replyTo.text': null }],
  ]) {
    const message = { ...identity, ...extra, text: 'old' };
    for (const statusCode of [409, 503, 200]) {
      const rows = { async updateOne(match, update) {
        assert.deepEqual(match, { ...identity, ...expected });
        assert.deepEqual(update, { $set: change });
        if (statusCode === 503) throw new MongoServerError({ message: 'write' });
        return { matchedCount: Number(statusCode === 200), modifiedCount: 0 };
      } };
      const db = { collection: () => rows };
      if (statusCode === 200) await saveChange(db, message, change);
      else await assert.rejects(saveChange(db, message, change), { statusCode });
      assert.equal(message.text, statusCode === 200 ? 'updated' : 'old');
    }
  }
});

test('quotes become visible only after a same-room source check', async () => {
  const input = { id: ' original ', sender: 'forged', text: ' excerpt ', subjectUserId: 'bad', senderId: 'bad' };
  const msg = { _id: 'key', chatId: 'room', replyTo: pendingReply(input) };
  assert.equal(pendingReply(null), null);
  assert.equal(pendingReply({ id: ' ' }), null);
  assert.deepEqual(msg.replyTo, { id: 'original', sender: '', text: '' });
  const regular = { sender: 'Alex', senderAvatar: { id: 'a' }, text: 'full' };
  const notice = { subjectUserId: 'b', text: 'joined.' };
  const unavailable = { id: 'original', sender: 'Deleted user', text: 'Message unavailable' };
  for (const [source, saved] of [
    [regular, { id: 'original', sender: 'Alex', senderId: 'a', text: 'excerpt' }],
    [notice, { id: 'original', sender: 'System', ...notice }],
    [null, unavailable],
    [{ ...regular, deletedAtIso: 'now' }, unavailable],
  ]) {
    for (const matchedCount of [0, 1]) {
      const rows = {
        async findOne(filter, options) {
          assert.deepEqual(filter, { chatId: 'room', id: 'original' });
          assert.equal(options.projection.subjectUserId, 1);
          return source;
        },
        async updateOne(filter, change) {
          assert.deepEqual(filter, { _id: 'key', 'replyTo.id': 'original', 'replyTo.sender': '', 'replyTo.text': '' });
          assert.deepEqual(change, { $set: { replyTo: saved } });
          return { matchedCount };
        },
      };
      assert.deepEqual(await finishReply(rows, msg, input), matchedCount ? saved : unavailable);
    }
  }
});

test('purge hides the source before removing text and identities from every pending quote', async () => {
  const calls = [];
  const rows = {
    distinct(field, filter) {
      assert.equal(filter.$or.length, 4);
      assert.ok(filter.$or.every(row => Object.values(row)[0] === 'a'));
      return field === 'id' ? [' room ', '', null] : ['room', 'empty'];
    },
    findOne(filter, options) {
      assert.deepEqual(options.sort, { sentAtIso: -1, id: -1 });
      return filter.chatId === 'room' ? { id: 'm', text: 'next', senderAvatar: { id: ' p ' }, sentAtIso: 'later' } : null;
    },
    find: filter => filter['senderAvatar.id'] ? [{ _id: 'key', chatId: 'room', id: 'original' }] : [],
    updateOne: (key, update) => { calls.push([key, update]); return { matchedCount: 1 }; },
    updateMany: (key, update) => calls.push([key, update]),
  };
  await chats(null, ' ', 0);
  await chats({ collection: () => rows }, ' a ', 0);
  assert.deepEqual(calls[0][1].$set.previousText, []);
  assert.deepEqual(calls[0][1].$set.messageAttachmentKeys, []);
  assert.deepEqual(calls.slice(-4), ['room', 'empty'].flatMap(id => [
    [{ id, archivedAtIso: null }, { $set: id === 'room'
      ? { lastMessageId: 'm', lastMessage: 'next', lastSenderId: 'p', lastSubjectUserId: null }
      : { lastMessageId: '', lastMessage: '', lastSenderId: '', lastSubjectUserId: null } }],
    [{ id, archivedAtIso: { $ne: null }, $or: [{ lastSenderId: 'a' }, { lastSubjectUserId: 'a' }] }, {
      $set: { lastMessage: 'Message unavailable', lastSenderId: '' }, $unset: { lastSubjectUserId: '' },
    }],
  ]));
  assert.equal(calls.filter(([filter]) => filter.id === 'room').length, 2);
  assert.equal(calls[0][1].$set.deletedAtIso, '1970-01-01T00:00:00.000Z');
  assert.deepEqual(calls[1], [{ chatId: 'room', 'replyTo.id': 'original' }, {
    $set: { 'replyTo.sender': 'Deleted user', 'replyTo.text': 'Message unavailable' },
    $unset: { 'replyTo.senderId': '', 'replyTo.subjectUserId': '' },
  }]);
  const quote = calls[1];
  calls.length = 0;
  const message = { _id: 'key', chatId: 'room', id: 'original' };
  const db = { collection: name => name === 'chatMessages' ? rows : {
    updateMany(filter, update) {
      assert.equal(name, 'chats');
      calls.push([filter, update]);
    },
  } };
  await saveChange(db, message, { deletedAtIso: 'now' });
  assert.deepEqual(calls[0][1].$set, {
    deletedAtIso: 'now', readBy: [], messageReadByUserIds: [], reactions: [], messageReactionUserIds: [],
  });
  assert.deepEqual(calls[1], quote);
  assert.deepEqual(calls[2], [{ id: 'room', archivedAtIso: { $ne: null }, lastMessageId: 'original' }, {
    $set: { lastMessage: 'Message unavailable', lastSenderId: '' }, $unset: { lastSubjectUserId: '' },
  }]);
});
