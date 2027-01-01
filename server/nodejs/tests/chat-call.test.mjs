import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { WatchError } from 'redis';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { MongoServerError } from 'mongodb';
import { Call } from '../domain/chat/calls.mjs';
import { fixture } from './support/chat-rooms.mjs';

function callsStore() {
  const events = [];
  let pending;
  return {
    room: null, events, isWatching: false,
    execute(run) { return run(this); },
    async watch(key) {
      assert.equal(key, 'call:false:room');
      assert.equal(this.isWatching, false);
      this.isWatching = true;
    },
    async unwatch() { this.isWatching = false; },
    async get() { return this.room && JSON.stringify(this.room); },
    async sendCommand(args) { assert.deepEqual(args, ['TIME']); return ['1000', '0']; },
    multi() { pending = []; return this; },
    set(key, value, options) {
      assert.deepEqual([key, options], ['call:false:room', { EX: 7200 }]);
      pending.push(() => { this.room = JSON.parse(value); });
    },
    del(key) { assert.equal(key, 'call:false:room'); pending.push(() => { this.room = null; }); },
    expire(key, ttl) { assert.equal(ttl, key === 'call:false:room' ? 7200 : 45); return this; },
    addCommand(args) {
      assert.deepEqual(args.slice(0, 7), ['XADD', 'activities:chat:calls', 'MINID', '~', '970000-0', '*', 'payload']);
      assert.deepEqual(args.slice(8), ['demo', 'false']);
      pending.push(() => events.push(JSON.parse(args[7])));
    },
    async exec() {
      this.isWatching = false;
      if (this.conflict) {
        this.conflict();
        throw new WatchError();
      }
      pending.forEach(apply => apply());
    },
  };
}

const callId = randomUUID();
const join = () => ({ action: 'join', callId, bundle: 'AQ==', nodeId: 'owned-0', clientId: randomUUID() });

test('native calls retry concurrent joins, preserve moderation and only relay current frames', async () => {
  const store = callsStore();
  const client = (userId, hostTier = '') => new Call({ demo: false, query: { chatId: 'room' }, chatUser: { userId, hostTier } }, store);
  const a = client('a', 'admin'), b = client('b'), c = client('c');
  const first = join(), second = join();
  assert.equal(await a.dispatch(first), true);
  assert.deepEqual(store.events.map(p => p.frame.kind), ['roster', 'invite']);
  assert.equal(store.events[1].except, a.id);
  assert.equal(await a.dispatch(first), true);
  assert.equal(await a.dispatch(join()), false);
  assert.equal(await b.dispatch(first), false);
  assert.equal(await b.dispatch({ ...second, nodeId: 'owned-1' }), false);
  assert.equal(await b.dispatch({ ...second, callId: randomUUID() }), false);
  assert.equal(await b.dispatch({ action: 'configuration', nodes: [], available: true }), true);
  assert.deepEqual(store.events.at(-1).targets, { [b.id]: true });
  assert.equal(await b.dispatch({ action: 'decline', callId }), true);
  assert.deepEqual(store.events.at(-1).targets, { [a.id]: true });
  store.events.length = 0;
  store.conflict = () => {
    store.room = c.transition(store.room, join()).room;
    delete store.conflict;
  };
  assert.equal(await b.dispatch(second), true);
  assert.equal(store.events.length, 1);
  assert.deepEqual(store.events[0].frame.participants.map(p => p.userId), ['a', 'c', 'b']);
  const mute = { action: 'mute', callId, targetSessionId: b.id, muted: true };
  for (const invalid of [{...mute, muted: null}, {...mute, targetSessionId: a.id}, {...mute, targetSessionId: 'gone'}]) {
    assert.equal(await a.dispatch(invalid), false);
  }
  assert.equal(await c.dispatch(mute), false);
  for (const muted of [true, false]) {
    assert.equal(await a.dispatch({ ...mute, muted }), true);
    assert.equal(store.events.at(-1).frame.participants.at(-1).mutedByAdmin, muted);
  }
  const commit = { action: 'commit', callId, epoch: 0, data: 'opaque' };
  assert.equal(await b.dispatch(commit), false);
  assert.equal(await a.dispatch(commit), true);
  assert.equal(await a.dispatch(commit), false);
  assert.deepEqual(store.events.slice(-2).map(p => [p.frame.kind, p.frame.epoch]), [['mls', 1], ['committed', 1]]);
  const signal = { action: 'signal', callId, data: 'a'.repeat(49152), targetSessionId: a.id };
  assert.equal(await b.dispatch(signal), true);
  assert.equal(store.events.at(-1).except, b.id);
  assert.deepEqual(Object.keys(store.events.at(-1).targets), [a.id, c.id, b.id]);
  for (const bad of [{targetSessionId: b.id}, {targetSessionId: 'gone'}, {data: null}, {data: signal.data + 'x'}, {action:'bad'}]) {
    assert.equal(await b.dispatch({ ...signal, ...bad }), false);
  }
  assert.equal(await b.dispatch({ action: 'disconnect' }), true);
  assert.equal(await b.dispatch(signal), false);
  assert.equal(await c.dispatch({ action: 'leave', callId }), true);
  assert.equal(await a.dispatch({ action: 'disconnect' }), true);
  assert.equal(store.room, null);
  assert.equal(store.events.at(-1).frame.kind, 'ended');
  assert.equal(store.isWatching, false);
});

test('native calls reject malformed identities, a seventeenth member and stale writes', async () => {
  const store = callsStore();
  const client = () => new Call({ demo: false, query: {chatId: 'room'}, chatUser: {userId: 'b'} }, store);
  const caller = client();
  for (const bad of [{video: 'true'}, {callId: 1}, {clientId: 'bad'}, {bundle: 1}, {bundle: 'x'.repeat(8193)}, {bundle: '!!!'}]) {
    assert.equal(await caller.dispatch({ ...join(), ...bad }), false);
  }
  store.conflict = () => {};
  assert.equal(await caller.dispatch(join()), false);
  assert.deepEqual(store.events, []);
  delete store.conflict;
  for (let i = 0; i < 16; i++) assert.equal(await client().dispatch({ ...join(), video: true }), true);
  assert.equal(await caller.dispatch(join()), false);
  assert.equal(store.room.participants.length, 16);
});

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
  const probes = [];
  let failure = '', now = 120000;
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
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
      if (failure === 'timeout') return t.mock.timers.tick(800);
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
  const redis = callsStore();
  const req = { db, demo: false, chatUser: owner, query: { chatId: 'room' } };
  const call = new Call(req, redis);
  const configure = () => call.receive({ action: 'configuration' });
  for (const hostname of [undefined, '', '[]', 'bad/path']) {
    req.hostname = hostname;
    assert.equal(await configure(), false);
  }
  assert.equal(probes.length, 0);
  req.hostname = '::1';
  for (failure of ['connect', 'timeout', 'short', 'type', 'length', 'transaction', '']) {
    now += 6000;
    assert.equal(await configure(), true);
    assert.equal(redis.events.at(-1).frame.available, !failure);
    assert.deepEqual(redis.events.at(-1).frame.nodes[0].urls, ['stun:[::1]:3479']);
    assert.equal(probes.at(-1).closed, true);
    if (failure) assert.equal(await call.receive({ action: 'join', nodeId: 'owned-0' }), false);
  }
  process.env.CHAT_CALL_STUN_PORT = '';
  req.hostname = '[::1]';
  assert.equal(await configure(), true);
  assert.deepEqual(redis.events.at(-1).frame.nodes[0].urls, ['stun:[::1]:3478']);
  process.env.CHAT_CALL_STUN_PORT = '3479';
  req.hostname = 'chat.example';
  assert.equal(await configure(), true);
  assert.deepEqual(redis.events.at(-1).frame.nodes[0].urls, ['stun:chat.example:3479']);
  process.env.CHAT_CALL_STUN_URLS = 'stun:first, ,stuns:second';
  assert.equal(await configure(), true);
  assert.equal(redis.events.at(-1).frame.nodes[1].id, 'owned-1');
  assert.equal(await call.receive({ action: 'join', nodeId: 'other' }), false);
  assert.equal(await call.receive({ ...join(), nodeId: 'owned-1' }), true);
  assert.equal(probes.length, 7);
  await call.close();
  assert.equal(redis.events.at(-1).frame.kind, 'ended');
  const end = redis.events.length;
  await call.close();
  assert.equal(await call.receive({ action: 'signal' }), false);
  assert.equal(await call.frame({ frame: { kind: 'signal' } }), null);
  assert.equal(redis.events.length, end);

  const next = new Call(req, redis);
  assert.equal(await next.receive({ ...join(), nodeId: 'owned-1' }), true);
  assert.equal(await next.receive({ action: 'leave', callId }), true);
  process.env.CHAT_CALL_STUN_URLS = 'stun:only,https://invalid';
  assert.equal(await next.receive({ action: 'configuration' }), false);
  assert.equal(await next.receive({ action: 'disconnect' }), false);
  assert.equal(await next.receive(null), false);
  await next.close();
  assert.equal(redis.events.at(-1).frame.kind, 'ended');
  const limited = new Call(req, redis);
  limited.minute = Math.floor(now / 60000);
  limited.count = 512;
  assert.equal(await limited.receive({ action: 'signal' }), false);
  now += 60000;
  assert.equal(await limited.receive({ action: 'signal' }), false);
  assert.equal(limited.count, 1);
  redis.get = async () => { throw new Error('offline'); };
  await assert.rejects(limited.receive({ action: 'signal' }), /offline/);
});
