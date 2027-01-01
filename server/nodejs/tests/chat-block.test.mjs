import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoServerError } from 'mongodb';
import { chatDatabase } from './support/chat-database.mjs';
import { changeAccess } from '../domain/chat/access.mjs';

const me = { userId: 'me', accountUserId: ' owner ' };
const peer = { userId: 'peer', accountUserId: ' other ' };
const blocked = { ...me, blockedUserIds: [' peer ', 5, 'peer', 'keep'] };
const matched = { matchedCount: 1, modifiedCount: 0 };
const absent = { matchedCount: 0 };
const saved = { blockedUserIds: ['peer'] };

function script(action, ...replies) {
  const { db, calls } = chatDatabase(...replies);
  return { calls, run: () => changeAccess({ db, body: { action } }, 'me', 'peer') };
}

test('block archives only my direct copy and cancels incoming group invites', async () => {
  const direct = { _id: 'direct', leftUserId: 'me', rightUserId: 'peer', status: 'approved', version: 3 };
  const group = { ...direct, _id: 'existing', groupChatId: 'group' };
  const pending = { ...group, _id: 'invite', status: 'pending', requestedBy: 'peer' };
  const mine = { _id: 'mine', ownerUserId: 'me', channelType: 'contact' };
  const { calls, run } = script('block', [me, peer], [group, direct, pending], [mine], {}, null,
    matched, matched, {}, { contactRequestsPending: 2 }, saved, matched, 4, {}, absent);
  assert.deepEqual(await run(), { pendingCount: 2, blockedUserIds: ['peer'] });
  assert.deepEqual(calls[1][1].eventId, { $exists: false });
  assert.equal(calls[2][1].ownerUserId, 'me');
  assert.equal(calls[3][1].ownerUserId, 'peer');
  assert.deepEqual(calls[3][2].$pull, { memberIds: 'me' });
  assert.deepEqual(calls[3][2].$set, { title: '', avatar: '', lastSenderId: '' });
  assert.equal(calls[4][1]._id, 'mine');
  assert.equal(calls[5][1]._id, 'direct');
  assert.equal(calls[6][1]._id, 'invite');
  assert.deepEqual(calls[7][2], { $pull: { pendingMemberIds: 'me' } });
  assert.deepEqual(calls[8][1], { userId: 'me' });
  assert.deepEqual(calls[9][2], { $addToSet: { blockedUserIds: 'peer' } });
  assert.deepEqual(calls[10], ['userNotifications.updateMany', { recipientUserId: 'owner', senderUserId: 'peer' },
    { $set: { hiddenByBlock: true } }]);
  assert.deepEqual(calls[11][1], { recipientUserId: 'owner', readAtIso: null, hiddenByBlock: { $ne: true } });
  assert.deepEqual(calls[12], ['users.updateOne', { userId: 'owner' }, { $set: { 'activities.notifications': 4 } }]);
  assert.deepEqual(calls[13][1], { recipientUserId: 'other', senderUserId: 'me' });
});

test('unblock removes every spelling, respects the reverse block and handles absent peers', async () => {
  for (const other of [peer, { ...peer, blockedUserIds: [' me '] }, null]) {
    const { run, calls } = script('unblock', other ? [blocked, other] : [blocked], [], { blockedUserIds: ['keep'] }, absent, absent);
    assert.deepEqual((await run()).blockedUserIds, ['keep']);
    assert.deepEqual(calls[2][2], { $pull: { blockedUserIds: { $in: [' peer ', 'peer'] } } });
    const expected = other?.blockedUserIds ? { $set: { hiddenByBlock: true } } : { $unset: { hiddenByBlock: '' } };
    assert.deepEqual(calls[3][2], expected);
    assert.deepEqual(calls[4][2], expected);
    assert.equal(calls[4][1].recipientUserId, other ? 'other' : 'peer');
  }
  const retry = script('block', [blocked], [], absent, absent);
  await retry.run();
  assert.equal(retry.calls.length, 4);
  const noop = script('unblock', [{ userId: 'me' }], absent, absent);
  assert.deepEqual((await noop.run()).blockedUserIds, []);
  assert.equal(noop.calls.length, 3);
});

test('invalid targets and write errors stop the block transaction', async () => {
  for (const users of [[peer], [me], [me, { ...peer, workspaceGroupId: 'other' }]])
    await assert.rejects(script('block', users).run(), { statusCode: 404 });
  await assert.rejects(script(' block ', [me, peer], null).run(), { statusCode: 400 });
  await assert.rejects(script('block', [me, peer], [], null).run(), { statusCode: 503 });
  const steps = [[me, peer], [], saved, matched, 1, {}, absent];
  for (let index = 0; index < steps.length; index++) {
    const { calls, run } = script('block', ...steps.slice(0, index), new MongoServerError({ message: 'write failed' }));
    await assert.rejects(run(), { statusCode: 503 });
    assert.equal(calls.length, index + 1);
  }
  await assert.rejects(script('block', [me, peer], [], new MongoServerError({ code: 11000 })).run(), { statusCode: 409 });
});

test('blocking a pending direct request debits the recipient without group updates', async () => {
  const row = { _id: 'p', status: 'pending', requestedBy: 'peer', leftUserId: 'me', rightUserId: 'peer' };
  const { calls, run } = script('block', [me, peer], [row], [], {}, matched, { contactRequestsPending: 1 }, saved, absent, absent);
  assert.equal((await run()).pendingCount, 1);
  assert.deepEqual(calls[5].slice(0, 2), ['users.findOneAndUpdate', { userId: 'me' }]);
  const result = await script('unblock', [blocked, peer], [], {}, absent, absent).run();
  assert.deepEqual(result.blockedUserIds, []);
});
