import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoServerError } from 'mongodb';
import { Call } from '../domain/chat/calls.mjs';
import { fixture } from './support/chat-rooms.mjs';

test('only targeted sessions with current room access receive call frames', async t => {
  const { db, owner, rows, reads } = fixture(t);
  const call = new Call({ db, chatUser: owner, query: { chatId: 'room' } });
  const frame = { kind: 'roster', participants: ['b'] };
  assert.equal(await call.frame({ frame, except: call.id }), null);
  assert.equal(await call.frame({ frame, targets: { other: true } }), null);
  assert.equal(reads.length, 0);
  rows.chats = [{ id: 'room', ownerUserId: 'b' }];
  const packet = { frame, targets: { [call.id]: true } };
  assert.deepEqual(await call.frame(packet), { ...frame, selfSessionId: call.id });
  assert.equal(frame.selfSessionId, undefined);
  const signal = { kind: 'signal' };
  assert.equal(await call.frame({ frame: signal }), signal);
  rows.chats = [];
  await assert.rejects(call.frame(packet), { statusCode: 404 });
  rows.chats = new MongoServerError({ message: 'offline' });
  await assert.rejects(call.frame(packet), /offline/);
});
