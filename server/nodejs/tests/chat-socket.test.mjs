import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fixture } from './support/chat-rooms.mjs';
import { presence as roomPresence } from '../domain/notifications/chat.mjs';
import { socket } from '../domain/chat/socket.mjs';
import { localization } from '../domain/localization/bundle.mjs';
import { Call, calls } from '../domain/chat/calls.mjs';
import { stream } from '../domain/chat/messages.mjs';

function setup(t) {
  const { db, rows, owner } = fixture(t);
  rows.chats = [{ id: 'room', ownerUserId: 'b' }];
  rows.i18n_messages = [{ key: 'chat.send.failed', value: 'failed' }, { key: 'chat.call.error.signaling', value: 'call failed' }];
  const presence = [], reader = new EventEmitter();
  let deliver, authorize, open;
  const hooks = {}, pool = new EventEmitter();
  pool.connect = async () => { pool.isOpen = true; };
  pool.destroy = () => { pool.isOpen = false; };
  const redis = {
    createPool(options) {
      assert.equal(options.minimum, 0);
      return pool;
    },
    duplicate: () => reader,
    sendCommand: async command => {
      assert.deepEqual(command, ['TIME']);
      return ['1000', '0'];
    },
    multi() { return this; },
    zRemRangeByScore(key, min, max) {
      assert.deepEqual([key, min, max], ['activities:chat:presence:real:room', '-inf', 1000]);
      return this;
    },
    zAdd(key, {score, value}) {
      assert.equal(score, 1090);
      presence.push(['join', ...value.split(':')]);
      return this;
    },
    expire(key, seconds) { assert.equal(seconds, 100); return this; },
    async exec() { return [0, 1, 1]; },
    async zRem(key, value) { presence.push(['leave', ...value.split(':')]); },
  };
  reader.connect = async () => { reader.isOpen = true; };
  reader.xRead = () => new Promise(resolve => { deliver = resolve; });
  reader.destroy = () => { reader.isOpen = false; deliver?.(null); };
  localization({ realDB: db, demoDB: db, get() {} });
  socket({ redis, addHook(name, fn) { hooks[name] = fn; }, get(path, options, start) {
    assert.equal(path, '/activities/chats/ws');
    authorize = options.preValidation;
    open = start;
  } });
  const req = { server: { redis }, db, ws: true, demo: false, raw: { url: '/ws?chatId=%20room%20' }, headers: {}, query: { chatId: ' room ' }, delegated: owner };
  const sent = [], closed = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send = (data, done) => { sent.push(JSON.parse(data)); done(); };
  ws.close = code => {
    if (ws.readyState === 1) {
      ws.readyState = 3;
      closed.push(code);
      ws.emit('close');
    }
  };
  t.after(() => ws.close(1000));
  async function entries(name, messages) {
    deliver([{ name, messages: messages.map((message, i) => ({ id: (i + 1) + '-0', message })) }]);
    await setImmediate();
  }
  const batch = async (name, event, demo = 'false') => {
    const message = { demo, payload: JSON.stringify({ chatId: 'room', ...event }) };
    await entries(name, [message]);
  };
  async function connect() {
    await hooks.onReady();
    assert.equal(pool.isOpen, true);
    t.after(async () => {
      await hooks.onClose();
      assert.equal(pool.isOpen, false);
    });
    await authorize(req);
    open(ws, req);
    await setImmediate();
  }
  return { req, authorize, connect, open, reader, pool, entries, batch, sent, closed, ws, rows, presence };
}

test('presence keeps a user online while another socket is open and isolates demo rooms', async t => {
  const { req } = setup(t);
  const key = 'activities:chat:presence:demo:room';
  req.demo = true;
  const redis = req.server.redis;
  redis.zRemRangeByScore = (name, min, max) => {
    assert.deepEqual([name, min, max], [key, '-inf', 1000]);
    return redis;
  };
  redis.zRange = (name, start, end) => { assert.deepEqual([name, start, end], [key, 0, -1]); return redis; };
  redis.exec = async () => [1, ['user:b:' + 'a'.repeat(36), 'user:b:' + 'b'.repeat(36)]];
  assert.deepEqual(await roomPresence(req, 'room', 'offline', 'a', 'user:b', 'c'), ['a', 'c']);
});

test('handshake normalizes the room and rejects missing or inaccessible rooms before joining', async t => {
  const { req, authorize, rows, presence } = setup(t);
  await assert.rejects(authorize({ ...req, headers: { origin: 'https://other.invalid' } }), { statusCode: 403 });
  if (!process.env.WEBSOCKET_ALLOWED_ORIGIN_PATTERNS) {
    const prod = process.env.SPRING_PROFILES_ACTIVE === 'prod';
    const local = port => ({ ...req, headers: { origin: 'http://localhost:' + port } });
    await authorize(local(prod ? 8080 : 4200));
    await assert.rejects(authorize(local(prod ? 4200 : 8080)), { statusCode: 403 });
  }
  for (const url of ['/ws', '/ws?chatId=%20', '/ws?chatId=%zz', '/ws?chatId=room&bad=%', '/ws?chatId=x;y']) {
    await assert.rejects(authorize({ ...req, raw: { url }, query: {} }), { statusCode: 400 });
  }
  const literal = { ...req, raw: { url: '/ws?chatId=event%3Aone+two&chatId=other' }, query: {} };
  await authorize(literal);
  assert.equal(literal.query.chatId, 'event:one+two');
  await authorize(req);
  assert.equal(req.query.chatId, 'room');
  assert.equal(req.chatUser.userId, 'b');
  await assert.rejects(authorize({ ...req, ws: false }), { statusCode: 426 });
  rows.chats = [];
  await assert.rejects(authorize({ ...req, ws: false }), { statusCode: 404 });
  await assert.rejects(authorize(req), { statusCode: 404 });
  assert.deepEqual(presence, []);
});

test('stream frames stay in their own session and a revoked call closes only its recipient', async t => {
  const { connect, sent, batch, entries, closed, rows, reader, presence } = setup(t);
  await connect();
  await batch(stream, { type: 'message' }, 'true');
  await batch(stream, { type: 'message', chatId: 'other' });
  await batch(stream, { type: 'message', recipientIds: { other: true } });
  await batch(calls, { targets: { other: true } });
  assert.deepEqual(sent, []);
  const payload = JSON.stringify({ type: 'message', senderId: 'b', chatId: 'room', text: 'first' });
  await entries(stream, [
    { payload }, { demo: 'unknown', payload }, { demo: 'false' }, { demo: 'false', payload: '{' },
    { demo: 'false', payload: 'null' }, { demo: 'false', payload: '{"chatId":["room"]}' },
    { demo: 'false', payload },
  ]);
  await batch(calls, { frame: { kind: 'roster' } });
  assert.equal(sent[0].message.mine, true);
  assert.equal(sent[0].message.text, 'first');
  assert.ok(sent[1].selfSessionId);
  rows.chats = [];
  await batch(calls, { frame: { kind: 'signal' } });
  assert.deepEqual(closed, [1008]);
  assert.equal(sent.length, 2);
  assert.equal(reader.isOpen, false);
  assert.deepEqual(presence, [['join', 'b', presence[0][2]], ['leave', 'b', presence[0][2]]]);
});

test('a stalled or broken client cannot lose events for other connections', async t => {
  const { connect, open, req, reader, entries, sent } = setup(t);
  await connect();
  const connectPeer = send => {
    const peer = new EventEmitter();
    peer.readyState = 1;
    peer.send = send;
    peer.terminate = () => { peer.readyState = 3; peer.emit('close'); };
    open(peer, req);
    return peer;
  };
  let queued = 0;
  const slow = connectPeer(() => queued++);
  const failed = connectPeer((_, done) => done(new Error('offline')));
  const broken = connectPeer(() => { throw new Error('unwritable'); });
  const closing = connectPeer(() => assert.fail('sent while closing'));
  closing.readyState = 2;
  await setImmediate();
  const events = Array.from({ length: 130 }, (_, i) => ({
    demo: 'false', payload: JSON.stringify({ type: 'message', chatId: 'room', text: String(i) }),
  }));
  await entries(stream, events);
  assert.equal(queued, 128);
  assert.equal(slow.readyState, 3);
  assert.equal(failed.readyState, 3);
  assert.equal(broken.readyState, 3);
  closing.terminate();
  assert.equal(reader.isOpen, true);
  assert.deepEqual(sent.map(e => e.message.text), events.map((_, i) => String(i)));
});

test('only the last socket closes the shared room reader', async t => {
  const { connect, open, req, reader, ws, batch, sent, presence } = setup(t);
  await connect();
  const second = new EventEmitter();
  second.readyState = 1;
  second.send = () => assert.fail('sent to disconnected socket');
  open(second, req);
  await setImmediate();
  second.emit('close');
  assert.equal(reader.isOpen, true);
  await batch(stream, { type: 'message', text: 'retained' });
  assert.equal(sent[0].message.text, 'retained');
  ws.close(1000);
  await setImmediate();
  assert.equal(reader.isOpen, false);
  assert.deepEqual(presence.map(p => p[0]), ['join', 'join', 'leave', 'leave']);
  assert.notEqual(presence[0][2], presence[1][2]);
});

test('immediate reconnect does not attach to the closing reader', async t => {
  const { connect, open, req, reader, ws } = setup(t);
  await connect();
  const next = new EventEmitter();
  let deliver;
  next.connect = async () => { next.isOpen = true; };
  next.xRead = () => new Promise(resolve => { deliver = resolve; });
  next.destroy = () => { next.isOpen = false; deliver?.(null); };
  req.server.redis.duplicate = () => next;
  ws.close(1000);
  const peer = new EventEmitter();
  peer.readyState = 1;
  const sent = [];
  peer.send = data => sent.push(JSON.parse(data));
  open(peer, req);
  try {
    await setImmediate();
    assert.equal(reader.isOpen, false);
    assert.equal(next.isOpen, true);
    deliver([{ name: stream, messages: [{
      id: '2-0', message: { demo: 'false', payload: '{"chatId":"room","text":"new"}' },
    }] }]);
    await setImmediate();
    assert.equal(sent[0].message.text, 'new');
  } finally {
    peer.emit('close');
  }
});

test('closing during a reader failure cancels retries and tolerates failed cleanup', async t => {
  const { connect, req, reader, ws, sent } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const errors = t.mock.method(console, 'error', () => {});
  let fail;
  reader.xRead = () => new Promise((_, reject) => { fail = reject; });
  reader.destroy = () => { reader.isOpen = false; fail(new Error('closed')); };
  req.server.redis.zRem = async () => { throw new Error('offline'); };
  const disconnect = t.mock.method(Call.prototype, 'close', async () => { throw new Error('offline'); });
  await connect();
  ws.emit('message', Buffer.from('{"type":"call"}'));
  ws.emit('message', Buffer.from('{'));
  ws.close(1000);
  await setImmediate();
  t.mock.timers.tick(1000);
  assert.equal(disconnect.mock.callCount(), 1);
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(reader.isOpen, false);
  assert.deepEqual(sent, []);
});

test('leaving during the retry delay does not create an orphan reader', async t => {
  const { connect, reader, ws } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => {});
  const attempt = t.mock.method(reader, 'connect', async () => { throw new Error('offline'); });
  await connect();
  ws.close(1000);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(attempt.mock.callCount(), 1);
});

test('retry a lost reader only while clients remain and release the pool', async t => {
  const { connect, reader, pool, batch, sent, ws } = setup(t);
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = reader.xRead;
  reader.xRead = async () => { throw new Error('mock loss'); };
  await connect();
  assert.equal(reader.isOpen, false);
  reader.emit('error', { code: 'offline' });
  pool.emit('error', { code: 'timeout' });
  assert.deepEqual(logs, [['Chat reader', 'Error'], ['Chat stream', 'offline'], ['Chat call', 'timeout']]);
  reader.xRead = read;
  t.mock.timers.tick(1000);
  await setImmediate();
  await batch(stream, { type: 'message', text: 'resumed' });
  assert.equal(sent[0].message.text, 'resumed');
  ws.close(1000);
  assert.equal(reader.isOpen, false);
});

test('failed presence closes only the affected socket', async t => {
  const { connect, req, closed, reader } = setup(t);
  req.server.redis.exec = async () => { throw new Error('unavailable'); };
  await connect();
  assert.deepEqual(closed, [1011]);
  assert.equal(reader.isOpen, false);
});

test('a successfully relayed call needs no chat acknowledgement or error', async t => {
  const { connect, ws, sent } = setup(t);
  const relay = t.mock.method(Call.prototype, 'receive', async () => true);
  await connect();
  ws.emit('message', Buffer.from('{"type":"call","call":{"kind":"join"}}'));
  await setImmediate();
  assert.equal(relay.mock.callCount(), 1);
  assert.deepEqual(relay.mock.calls[0].arguments, [{ kind: 'join' }]);
  assert.deepEqual(sent, []);
});

test('socket errors retain only request identifiers and never reuse stale data', async t => {
  const { connect, ws, req, rows, sent, closed } = setup(t);
  rows.accessPolicyDefinitions = [{ permission: 'chat.message', resourceType: 'chat', grants: [] }];
  rows.chatMessages = { id: 'm', chatId: 'room', senderAvatar: { id: 'b' }, text: 'hello', clientId: 'stored' };
  const collection = req.db.collection;
  req.db.collection = name => name === 'chatMessages' ? { findOne: async () => rows.chatMessages } : collection(name);
  rows.users = [req.delegated];
  await connect();
  for (const raw of ['{"type":"edit","messageId":" m ","clientId":" c "}', '{', '[]', '{}', '{"type":"call"}'])
    ws.emit('message', Buffer.from(raw));
  await setImmediate();
  assert.equal(sent.length, 4);
  assert.deepEqual(sent.map(e => e.error), ['failed', 'failed', 'failed', 'call failed']);
  assert.equal(sent[0].messageId, 'm');
  assert.equal(sent[0].clientId, 'c');
  assert.equal(sent[1].messageId, null);
  assert.equal(sent[2].clientId, null);
  assert.equal(sent[3].kind, 'error');
  ws.emit('message', Buffer.from('{"type":"edit","messageId":"m","text":"hello"}'));
  await setImmediate();
  assert.equal(sent[4].type, 'ack');
  assert.equal(sent[4].clientId, 'stored');
  ws.emit('message', Buffer.alloc(65537));
  assert.deepEqual(closed, [1009]);
});

test('binary messages close without interpreting them as chat actions', async t => {
  const { connect, ws, closed, sent } = setup(t);
  await connect();
  ws.emit('message', Buffer.from('{}'), true);
  assert.deepEqual(closed, [1003]);
  assert.deepEqual(sent, []);
});
