import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoServerError } from 'mongodb';
import { leave } from '../domain/chat/access.mjs';

const actor = { userId: 'profile', accountUserId: ' me ' };
const room = { _id: 'mine', id: 'room', ownerUserId: 'me', memberIds: ['me', 'peer'], channelType: 'contact' };
const owner = { activities: { chats: 3, chat: { contacts: 2 } } };
const approved = { _id: 'current', groupChatId: 'room', status: 'approved', version: 1 };

function script(...replies) {
  const calls = [];
  const session = { withTransaction: run => run() };
  const db = {
    client: { withSession: run => run(session) },
    collection: name => {
      const call = (op, args) => {
        assert.equal(args.pop().session, session);
        calls.push([name + '.' + op, ...args]);
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        return reply;
      };
      return {
        find: (...args) => ({ toArray: () => call('find', args) }),
        findOne: (...args) => call('findOne', args),
        updateOne: (...args) => call('updateOne', args),
        updateMany: (...args) => call('updateMany', args),
        findOneAndUpdate: (...args) => call('findOneAndUpdate', args),
      };
    },
  };
  return { calls, run: (user = actor) => leave(db, user, 'room') };
}

test('leaving retires only this group, archives the account copy and returns fresh counters', async () => {
  const group = { ...room, contactGroup: true, pendingMemberIds: ['other'] };
  const rows = [
    { _id: 'direct', leftUserId: 'me', rightUserId: 'peer', status: 'approved' },
    { ...approved, _id: 'incoming', status: 'pending', requestedBy: 'other' },
    approved,
  ];
  const { calls, run } = script(group, rows, { matchedCount: 1 }, {}, { unread: 2 }, {}, owner);
  const result = await run();
  assert.equal(result.chats, 3);
  assert.equal(result.chatCounters.contacts, 2);
  assert.deepEqual(calls[0], ['chats.findOne', { id: 'room', ownerUserId: 'me', channelType: 'contact' }]);
  assert.deepEqual(calls[1][1]._id.$in, ['2:mepeer', 'room:2:mepeer', '2:meother', 'room:2:meother']);
  assert.deepEqual(calls[2][1], { _id: 'current', version: 1, status: 'approved' });
  assert.equal(calls[2][2].$set.status, 'archived');
  assert.equal(calls[2][2].$set.version, 2);
  assert.deepEqual(calls[3], ['chats.updateMany', { id: 'room', ownerUserId: { $ne: 'me' }, archivedAtIso: null, memberIds: 'me' },
    { $pull: { memberIds: 'me' }, $inc: { revision: 1 } }]);
  assert.equal(calls[4][2].$set.unread, 0);
  assert.equal(calls[4][2].$set.archivedAtIso, calls[2][2].$set.decidedAtIso);
  assert.deepEqual(calls[5][2].$inc, { 'activities.chats': -2, 'activities.chat.all': -2, 'activities.chat.contacts': -2 });
  assert.deepEqual(calls[6], ['users.findOne', { userId: 'me' }]);
});

test('retry and last member departure do not decrement counters twice', async () => {
  const retry = script({ ...room, archivedAtIso: '2026-03-09' }, owner);
  assert.equal((await retry.run({ userId: 'me' })).chats, 3);
  assert.deepEqual(retry.calls.map(([op]) => op), ['chats.findOne', 'users.findOne']);
  const last = script({ ...room, memberIds: ['me'] }, {}, null, owner);
  assert.equal((await last.run()).chats, 3);
  assert.equal(last.calls.length, 4);
});

test('outgoing request without a version clears pending membership and decrements its recipient', async () => {
  const row = { ...approved, status: 'pending', version: null, requestedBy: 'me', leftUserId: 'me', rightUserId: 'peer' };
  const { calls, run } = script(room, [row], { matchedCount: 1 }, {}, { contactRequestsPending: 0 }, {}, {}, owner);
  await run();
  assert.equal(calls[2][2].$set.version, 0);
  assert.deepEqual(calls[3][2].$pull, { pendingMemberIds: 'peer' });
  assert.deepEqual(calls[4][1], { userId: 'peer' });
});

test('missing actors, conflicts and storage failures stop before stale counters', async () => {
  for (const user of [{}, { userId: 'anonymousUser' }]) await assert.rejects(script().run(user), { statusCode: 401 });
  for (const row of [null, { memberIds: ['other'] }]) await assert.rejects(script(row).run(), { statusCode: 404 });
  for (const version of [1, Number.MAX_SAFE_INTEGER])
    await assert.rejects(script(room, [{ ...approved, version }], { matchedCount: 0 }).run(), { statusCode: 409 });
  const steps = [room, [approved], { matchedCount: 1 }, {}, { unread: 1 }, {}, owner];
  for (let i = 0; i < steps.length; i++) {
    const { run, calls } = script(...steps.slice(0, i), new MongoServerError({ message: 'storage' }));
    await assert.rejects(run(), { statusCode: 503 });
    assert.equal(calls.length, i + 1);
  }
  await assert.rejects(script({ ...room, archivedAtIso: 'past' }, null).run(), { statusCode: 503 });
});
