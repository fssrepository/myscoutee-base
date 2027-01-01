import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { MongoServerError } from 'mongodb';
import { clients } from '../domain/integrations/clients.mjs';
import { localization, setSettings } from '../domain/localization/bundle.mjs';

const admin = '/admin-client/v1/overview';
const role = '/integrations/v1/query/admin/overview';
const headers = { authorization: 'Bearer msc_fixture', 'x-myscoutee-client-id': 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' };

function fixture(t) {
  const app = Fastify();
  t.after(() => app.close());
  const state = {
    user: { userId: 'owner', email: 'Admin@example.test', hostTier: 'Admin', activities: { chat: { all: 9 }, adminJobs: 3 } },
    row: { dateIso: 'recent' },
    reads: 0,
  };
  const collections = {
    integrationTokens: { async findOneAndUpdate(match) {
      state.scope = match.scope;
      return { _id: 'key', ownerUserId: 'owner' };
    } },
    users: { async findOne(match) {
      assert.deepEqual(match, { userId: 'owner' });
      return structuredClone(state.user);
    } },
    chats: { async findOne(filter, options) {
      state.reads++;
      assert.deepEqual(filter, { ownerUserId: 'owner', unread: { $gt: 0 }, lastSenderId: { $ne: 'owner' } });
      assert.deepEqual(options, { projection: { dateIso: 1 }, sort: { dateIso: -1 } });
      if (state.row instanceof Error) throw state.row;
      return state.row;
    } },
  };
  const db = { collection: name => collections[name] };
  localization({ realDB: db, demoDB: db, get() {} });
  setSettings(db, { adminAccessEnabled: true, adminEmails: ['admin@example.test'] });
  app.addHook('onRequest', async req => { req.db = db; });
  clients(app);
  state.get = async (url, status, auth = headers) => {
    const response = await app.inject({ url, headers: auth });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  return state;
}

test('admin token reads the newest incoming revision without optional moderation data', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.get(admin, 200), { attention: { unreadMessages: 9, unreadVersion: 'recent', failedJobs: 3 } });
  assert.equal(f.scope, 'admin-client');
  f.user.integrationAccess = { clients: { key: 'READ' } };
  f.row = null;
  f.user.activities = { chat: { all: -2 }, adminJobs: true };
  assert.deepEqual(await f.get(role, 200), { attention: { unreadMessages: 0, unreadVersion: '', failedJobs: 0 } });
  assert.deepEqual(f.scope, { $in: [null, '', 'integration'] });
  f.row = { dateIso: 4 };
  await f.get(role, 503);
  f.row = new MongoServerError({ message: 'offline' });
  await f.get(admin, 503);
  f.row = new TypeError('unexpected');
  await f.get(admin, 500);
});

test('missing, disabled and unprivileged tokens cannot query chats', async t => {
  const f = fixture(t);
  await f.get(admin, 401, {});
  await f.get(admin, 401, { authorization: 'Bearer mca_fixture' });
  await f.get(admin, 401, { ...headers, authorization: 'Bearer invalid' });
  await f.get(role, 403);
  for (const access of [42, [], { mcp: false }, { clients: false }, { clients: [] }, { clients: { key: 1 } }, { clients: { key: 'blocked' } }]) {
    f.user.integrationAccess = access;
    await f.get(admin, 403);
  }
  f.user.integrationAccess = { clients: { key: 'full' } };
  for (const fields of [{ accountUserId: 'parent' }, { workspaceGroupId: 'group' }, { hostTier: 'member', admin: true }]) {
    const before = f.user;
    f.user = { ...before, ...fields };
    await f.get(role, 403);
    f.user = before;
  }
  f.user.status = 'B';
  await f.get(admin, 403);
  await f.get(role, 401);
  f.user = null;
  await f.get(admin, 403);
  await f.get(role, 401);
  assert.equal(f.reads, 0);
});
