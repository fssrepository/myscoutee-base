import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { MongoServerError } from 'mongodb';
import { chatDatabase } from './support/chat-database.mjs';

const notifyAccess = mock.fn(async () => {});
mock.module('../domain/notifications/chat.mjs', { exports: { notifyAccess } });
const { changeAccess, increments, requestRoomId } = await import('../domain/chat/access.mjs');

const users = [{ userId: 'a', name: 'Alice', initials: 'A' }, { userId: 'b', name: 'Bob' }];
const pending = { status: 'pending', requestedBy: 'a', requestedAtIso: '2026-01-03T08:00:00Z', version: 1 };
const matched = { matchedCount: 1 };
const counter = { contactRequestsPending: 2 };
const direct = { memberIds: ['a', 'b'], lastMessage: 'Third', lastSubjectUserId: 'c', lastSenderId: 'a', dateIso: 'now' };

function decide(action, current, ...replies) {
  const { db, calls } = chatDatabase(users, current, ...replies);
  const body = { action, version: current?.version, groupChatId: current?.groupChatId };
  return { calls, run: () => changeAccess({ db, body }, 'b', 'a') };
}

test('direct invitation uses one room id across the message, approval and rejection', async () => {
  for (const message of ['First', '']) {
    const { db, calls } = chatDatabase(users, null, {}, ...(message ? [{}] : []), {}, counter);
    const result = await changeAccess({ db, body: { action: 'request', message } }, 'a', 'b');
    assert.equal(result.pendingCount, undefined);
    const saved = calls[2][1];
    assert.equal(saved.version, 0);
    const insert = calls.at(-2)[2];
    const fields = insert.$setOnInsert;
    assert.equal(fields.id, 'c-contact-YQpi.1');
    assert.equal(fields.ownerUserId, 'a');
    assert.equal(fields.title, 'Bob');
    assert.deepEqual(fields.memberIds, ['a']);
    assert.deepEqual(insert.$addToSet, { pendingMemberIds: 'b' });
    assert.equal(fields.lastMessage, message);
    if (message) {
      const opening = calls[3][2].$setOnInsert;
      assert.equal(opening.id, fields.lastMessageId);
      assert.equal(opening.senderAvatar.id, 'a');
      assert.equal(opening.text, 'First');
      assert.equal(calls[3][1]._id, 'chat-message:' + fields.id + ':' + opening.id);
    }
    const approve = decide('approve', saved, matched, direct, matched, counter);
    assert.equal((await approve.run()).pendingCount, 2);
    assert.equal(approve.calls[2][1].version, 0);
    const copy = approve.calls[4][2].$setOnInsert;
    assert.equal(copy.id, fields.id);
    assert.equal(copy.ownerUserId, 'b');
    assert.equal(copy.title, 'Alice');
    assert.equal(copy.lastMessage, 'Third');
    assert.equal(copy.lastSubjectUserId, 'c');
    assert.equal(copy.createdBy, undefined);
  }
  const reject = decide('reject', pending, matched, {}, counter);
  assert.equal((await reject.run()).pendingCount, 2);
  assert.deepEqual(reject.calls[3][2], { $pull: { pendingMemberIds: 'b' } });
});

test('group approval merges active copies, preserves provenance and restores only archived rows', async () => {
  for (const existing of [true, false]) {
    const row = { ...pending, groupChatId: 'room' };
    const room = { ...direct, contactGroup: existing, createdBy: 'c', createdAtIso: 'start',
      ...(existing && { groupCreatedBy: 'c', groupCreatedAtIso: 'group-start', pendingMemberIds: ['e'] }) };
    const copies = [{ memberIds: ['a', 'c'] }, { memberIds: [' d ', '', 'c'] }, {}];
    const saved = { matchedCount: Number(existing) };
    const { calls, run } = decide('approve', row, matched, room, copies, users,
      ...(!existing ? [{}] : []), saved, ...(existing ? [{}] : []), {}, {}, counter);
    assert.equal((await run()).group, 'room');
    const ids = ['a', 'b', 'c', 'd'];
    assert.deepEqual(calls[4], ['chats.find', { id: 'room', archivedAtIso: null }]);
    assert.deepEqual(calls[5][1].userId.$in, ids);
    const insert = calls[existing ? 6 : 7][2].$setOnInsert;
    assert.deepEqual(insert.memberIds, ids);
    assert.deepEqual(insert.pendingMemberIds, existing ? ['e'] : []);
    assert.equal(insert.createdBy, 'c');
    assert.equal(insert.groupCreatedBy, existing ? 'c' : 'a');
    assert.equal(insert.invitedAtIso, pending.requestedAtIso);
    if (existing) {
      assert.deepEqual(calls[7][1].archivedAtIso, { $ne: null });
      assert.equal(calls[7][2].$set.unread, undefined);
      assert.equal(calls[7][2].$unset.archivedAtIso, '');
    } else assert.deepEqual(calls[6][1].contactGroup, { $ne: true });
    assert.deepEqual(calls[8][1].memberIds, { $not: { $all: ids } });
    assert.deepEqual(calls[8][2].$addToSet, { memberIds: { $each: ids } });
    assert.deepEqual(calls[9][2].$pull, { pendingMemberIds: 'b' });
  }
});

test('blocked members, stale versions and unavailable rooms stop before notification', async () => {
  notifyAccess.mock.resetCalls();
  const group = { ...pending, groupChatId: 'room' };
  const room = { ...direct, memberIds: ['a', 'b', 'c'] };
  for (const { run } of [
    decide('approve', group, matched, null),
    decide('approve', group, { matchedCount: 0 }),
    decide('approve', group, matched, { ...direct }, [{ memberIds: ['c'] }], [{ userId: 'c', blockedUserIds: ['b'] }]),
    decide('approve', pending, matched, room, [{ userId: 'c', blockedUserIds: ['b'] }]),
  ]) await assert.rejects(run(), { statusCode: 409 });
  const failed = decide('approve', group, matched, { ...direct }, new MongoServerError({ message: 'copies' }));
  await assert.rejects(failed.run(), { statusCode: 503 });
  assert.equal(notifyAccess.mock.callCount(), 0);
});

test('reverse request uses the creator id when unnamed and empty preview when missing', async () => {
  const { db, calls } = chatDatabase([users[0], { userId: 'b' }], null, {}, {}, {}, counter);
  await changeAccess({ db, body: { action: 'request', message: 'Hello' } }, 'b', 'a');
  assert.equal(calls[3][2].$setOnInsert.sender, 'b');
  assert.equal(calls[4][2].$addToSet.pendingMemberIds, 'a');
  const approval = decide('approve', pending, matched, { memberIds: ['a', 'b'] }, matched, counter);
  await approval.run();
  const copy = approval.calls[4][2].$setOnInsert;
  assert.equal(copy.id, requestRoomId(['a', 'b'], 2));
  assert.equal(copy.lastMessage, '');
  assert.equal(copy.lastSenderId, '');
  assert.equal(copy.dateIso, '');
});

test('rejects missing profiles, overflowing versions and missing pending counters', async () => {
  const { db } = chatDatabase([]);
  await assert.rejects(changeAccess({ db, body: { action: 'request' } }, 'a', 'b'), { statusCode: 404 });
  const full = { ...pending, version: Number.MAX_SAFE_INTEGER };
  await assert.rejects(decide('approve', full).run(), { statusCode: 409 });
  await assert.rejects(decide('reject', pending, matched, {}, null).run(), { statusCode: 503 });
});

test('support channels share their own counter and other channels affect only totals', () => {
  const totals = { 'activities.chats': -2, 'activities.chat.all': -2 };
  for (const channelType of ['supportCase', 'appSupport'])
    assert.deepEqual(increments({ channelType }, -2), { ...totals, 'activities.chat.appSupport': -2 });
  assert.deepEqual(increments({ channelType: 'event' }, -2), totals);
});
