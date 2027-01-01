import assert from 'node:assert/strict';
import test from 'node:test';
import { decision } from '../domain/chat/access.mjs';

const now = '2026-01-03T00:00:00.000Z';
const pending = { status: 'pending', requestedBy: 'peer', version: 3, message: 'Hello', requestedAtIso: 'earlier' };
function decide(row, action, changes = {}, group = '') {
  return decision(row, 'me', { action, version: 3, ...changes }, group, now);
}

test('direct requests respect the 160 UTF-16 unit limit and allow retries', () => {
  for (const message of ['á'.repeat(160), '🌍'.repeat(80)]) {
    assert.deepEqual(decide(null, ' request ', { message: ' ' + message + ' ' }),
      { requestedBy: 'me', status: 'pending', requestedAtIso: now, message });
    assert.throws(() => decide(null, 'request', { message: message + 'a' }), { statusCode: 400 });
  }
  for (const status of ['rejected', 'archived']) {
    assert.deepEqual(decide({ status }, 'request'), { requestedBy: 'me', status: 'pending', requestedAtIso: now });
  }
  for (const status of ['pending', 'approved']) assert.equal(decide({ status }, 'request'), undefined);
});

test('decisions preserve the request, reject invalid versions and ignore duplicates', () => {
  for (const [action, status] of [['approve', 'approved'], ['reject', 'rejected']]) {
    const row = { ...pending, groupChatId: 'room' };
    const decided = decide(row, action, {}, 'room');
    assert.deepEqual(decided, { ...row, status, decidedAtIso: now });
    assert.equal(row.status, 'pending');
    assert.equal(decide(decided, action, {}, 'room'), undefined);
  }
  const event = { ...pending, eventId: 'event' };
  for (const [code, row, action, changes, group] of [
    [400, event, 'request', {}, 'room'], [409, event, 'approve'], [400, null, 'invalid'],
    [403, null, 'approve'], [403, { ...pending, requestedBy: 'me' }, 'reject'],
    [403, pending, 'approve', {}, 'room'], [409, { ...pending, status: 'archived' }, 'approve'],
    [409, { ...pending, version: null }, 'approve'], [409, pending, 'approve', { version: null }],
    [409, pending, 'approve', { version: 2 }],
  ]) assert.throws(() => decide(row, action, changes, group), { statusCode: code });
});
