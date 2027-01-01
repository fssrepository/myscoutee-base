import assert from 'node:assert/strict';
import test from 'node:test';
import { inbox } from '../domain/notifications/inbox.mjs';
import { fixture } from './support/chat-rooms.mjs';

function setup(t) {
  const state = fixture(t);
  inbox(state.app);
  const preferences = payload => state.app.inject({
    method: 'PUT', url: '/notifications/preferences?userId=other', payload,
    headers: { 'content-type': 'application/json' },
  });
  return { ...state, preferences };
}

test('preferences require an authenticated owner and a boolean', async t => {
  const { preferences, owner, rows } = setup(t);
  for (const body of ['{', '{"muted":true} {}', {}, { muted: 'false' }, { muted: 1 }, { muted: null }])
    assert.equal((await preferences(body)).statusCode, 400);
  owner.userId = ' ';
  assert.equal((await preferences({ muted: true })).statusCode, 401);
  assert.deepEqual(rows.writes, []);
});

test('preferences ignore supplied identities and propagate storage failures', async t => {
  const { preferences, rows } = setup(t);
  for (const muted of [true, false]) {
    const reply = await preferences({ userId: 'other', muted });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.json(), { muted });
    const { key, change } = rows.writes.at(-1);
    assert.deepEqual(key, { userId: 'b' });
    assert.deepEqual(change, { $set: { 'notificationPreferences.muted': muted } });
  }
  rows.failWrite = 3;
  assert.equal((await preferences({ muted: true })).statusCode, 503);
});
