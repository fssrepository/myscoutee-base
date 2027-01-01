import assert from 'node:assert/strict';
import test from 'node:test';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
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

test('discovery validates the room host, binding reply and cache before joining', async t => {
  const { db, rows, owner } = fixture(t);
  rows.chats = [{ id: 'room', ownerUserId: 'b' }];
  const sent = [], probes = [];
  let failure = '', now = 120000;
  t.mock.method(Date, 'now', () => now);
  const old = { CHAT_CALL_STUN_URLS: process.env.CHAT_CALL_STUN_URLS, CHAT_CALL_STUN_PORT: process.env.CHAT_CALL_STUN_PORT };
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.CHAT_CALL_STUN_URLS = '';
  process.env.CHAT_CALL_STUN_PORT = '3479';
  t.mock.method(dgram, 'createSocket', type => {
    assert.equal(type, 'udp4');
    const udp = new EventEmitter();
    probes.push(udp);
    udp.close = () => { udp.closed = true; };
    udp.connect = (port, host, ready) => {
      assert.equal(port, 3478);
      if (failure === 'connect') udp.emit('error', new Error('offline'));
      ready();
    };
    udp.send = request => {
      assert.equal(request.length, 20);
      assert.equal(request.readUInt16BE(), 1);
      const reply = Buffer.from(request);
      reply.writeUInt16BE(257);
      if (failure === 'type') reply[0] = 0;
      if (failure === 'length') reply[3] = 4;
      if (failure === 'transaction') reply[8] ^= 1;
      udp.emit('message', failure === 'short' ? reply.subarray(0, 19) : reply);
      udp.emit('error', new Error('late'));
    };
    return udp;
  });
  const redis = {
    evalSha: async () => { throw new Error('NOSCRIPT missing'); },
    eval: async (_, opts) => {
      assert.equal(opts.keys[0], 'call:false:room');
      assert.equal(opts.arguments[3], 'b');
      sent.push(JSON.parse(opts.arguments[5]));
      return 1;
    },
  };
  const req = { db, demo: false, server: { redis }, chatUser: owner, query: { chatId: 'room' } };
  const call = new Call(req);
  const configure = () => call.receive({ action: 'configuration' });
  for (const hostname of [undefined, '', '[]', 'bad/path']) {
    req.hostname = hostname;
    assert.equal(await configure(), false);
  }
  assert.equal(probes.length, 0);
  req.hostname = '::1';
  for (failure of ['connect', 'short', 'type', 'length', 'transaction', '']) {
    now += 6000;
    assert.equal(await configure(), true);
    assert.equal(sent.at(-1).available, !failure);
    assert.deepEqual(sent.at(-1).nodes[0].urls, ['stun:[::1]:3479']);
    assert.equal(probes.at(-1).closed, true);
    if (failure) assert.equal(await call.receive({ action: 'join', nodeId: 'owned-0' }), false);
  }
  req.hostname = 'chat.example';
  assert.equal(await configure(), true);
  assert.deepEqual(sent.at(-1).nodes[0].urls, ['stun:chat.example:3479']);
  process.env.CHAT_CALL_STUN_URLS = 'stun:first, ,stuns:second';
  assert.equal(await configure(), true);
  assert.equal(sent.at(-1).nodes[1].id, 'owned-1');
  assert.equal(await call.receive({ action: 'join', nodeId: 'other' }), false);
  assert.equal(await call.receive({ action: 'join', nodeId: 'owned-1' }), true);
  assert.equal(probes.length, 6);
  await call.close();
  assert.equal(sent.at(-1).action, 'disconnect');
  assert.equal(await call.receive({ action: 'leave' }), true);
  await call.close();
  assert.equal(sent.at(-1).action, 'leave');
  process.env.CHAT_CALL_STUN_URLS = 'stun:only,https://invalid';
  assert.equal(await configure(), false);
  assert.equal(await call.receive({ action: 'disconnect' }), false);
  assert.equal(await call.receive(null), false);
  call.count = 512;
  assert.equal(await call.receive({ action: 'signal' }), false);
  now += 60000;
  redis.evalSha = async () => 0;
  assert.equal(await call.receive({ action: 'signal' }), false);
  assert.equal(call.count, 1);
  redis.evalSha = async () => { throw new Error('offline'); };
  await assert.rejects(call.receive({ action: 'signal' }), /offline/);
});
