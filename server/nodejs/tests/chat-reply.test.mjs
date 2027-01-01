import assert from 'node:assert/strict';
import test from 'node:test';
import { chats } from '../domain/accounts/purge.mjs';
import { finishReply, pendingReply } from '../domain/chat/messages.mjs';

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
    find: filter => filter['senderAvatar.id'] ? [{ _id: 'key', chatId: 'room', id: 'original' }] : [],
    updateOne: (key, update) => calls.push([key, update]),
    updateMany: (key, update) => calls.push([key, update]),
  };
  await chats({ collection: () => rows }, 'a', 0);
  assert.equal(calls[0][1].$set.deletedAtIso, '1970-01-01T00:00:00.000Z');
  assert.deepEqual(calls[1], [{ chatId: 'room', 'replyTo.id': 'original' }, {
    $set: { 'replyTo.sender': 'Deleted user', 'replyTo.text': 'Message unavailable' },
    $unset: { 'replyTo.senderId': '', 'replyTo.subjectUserId': '' },
  }]);
});
