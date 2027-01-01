import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fixture } from './support/chat-rooms.mjs';
import { presence as roomPresence } from '../domain/notifications/chat.mjs';
import { socket } from '../domain/chat/socket.mjs';
import { localization } from '../domain/localization/bundle.mjs';
import { calls } from '../domain/chat/calls.mjs';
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
  const req = { server: { redis }, db, demo: false, raw: { url: '/ws?chatId=%20room%20' }, headers: {}, query: { chatId: ' room ' }, delegated: owner };
  const sent = [], closed = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send = data => sent.push(JSON.parse(data));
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
  return { req, authorize, connect, reader, entries, batch, sent, closed, ws, rows, presence };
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
  for (const url of ['/ws', '/ws?chatId=%20', '/ws?chatId=%zz', '/ws?chatId=room&bad=%', '/ws?chatId=x;y']) {
    await assert.rejects(authorize({ ...req, raw: { url }, query: {} }), { statusCode: 400 });
  }
  const literal = { ...req, raw: { url: '/ws?chatId=event%3Aone+two&chatId=other' }, query: {} };
  await authorize(literal);
  assert.equal(literal.query.chatId, 'event:one+two');
  await authorize(req);
  assert.equal(req.query.chatId, 'room');
  assert.equal(req.chatUser.userId, 'b');
  rows.chats = [];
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
