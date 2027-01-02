import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { firebaseAccountPath, firebaseEnabled } from '../domain/platform/credentials.mjs';
import { proof } from '../domain/accounts/identity.mjs';
import { localization } from '../domain/localization/bundle.mjs';

test('Firebase uses production defaults, explicit overrides and rejects a missing project before login', async t => {
  const prior = process.env;
  const dir = await mkdtemp(tmpdir() + '/login-');
  t.after(async () => { process.env = prior; await rm(dir, { recursive: true }); });
  process.env = { ...prior, SPRING_PROFILES_ACTIVE: 'prod' };
  delete process.env.FIREBASE_ENABLED;
  delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  assert.equal(firebaseEnabled(), true);
  assert.equal(firebaseAccountPath(), '/run/secrets/firebase-service-account.json');
  process.env.SPRING_PROFILES_ACTIVE = 'dev';
  assert.equal(firebaseEnabled(), false);
  assert.equal(firebaseAccountPath(), '../../secrets/firebase-service-account.json');
  process.env.FIREBASE_SERVICE_ACCOUNT_PATH = dir + '/mock.json';
  await writeFile(firebaseAccountPath(), '{}');
  const req = { body: {}, db: { collection: () => ({ findOne: async () => null }) },
    headers: { authorization: 'Bearer fixture' } };
  for (const enabled of ['false', 'TRUE']) {
    process.env.FIREBASE_ENABLED = enabled;
    assert.equal(firebaseEnabled(), enabled === 'TRUE');
    await assert.rejects(proof(req), { statusCode: 401 });
  }
});

test('operator failures keep a fixed one-minute window and success clears the counter', async t => {
  const email = 'operator-0123456789abcdef01234567@deployment.invalid';
  const sha = s => createHash('sha256').update(s).digest('hex');
  const expected = sha('fixture');
  const key = 'login:bootstrap:' + sha(email + ':' + expected);
  const vars = { OPERATOR_BOOTSTRAP_ALLOW_INSECURE: 'false', OPERATOR_BOOTSTRAP_PASSWORD_SHA256: expected,
    OPERATOR_USER: email, OPERATOR_BOOTSTRAP_EMAIL: email };
  for (const [k,v] of Object.entries(vars)) {
    const old = process.env[k];
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
    process.env[k] = v;
  }
  let now = 0, count = 0, until = null, race = false;
  const redis = {
    async get(k) {
      assert.equal(k, key);
      if (until !== null && now >= until) await this.del(k);
      return count;
    },
    async del(k) { assert.equal(k, key); count = 0; until = null; },
    multi() { return this; },
    incr(k) { assert.equal(k, key); return this; },
    expire(k, ttl, mode) { assert.deepEqual([k, ttl, mode], [key, 60, 'NX']); return this; },
    async exec() { until ??= now + 60; if (race) count = 5; return [++count, 1]; },
  };
  const users = {
    find() { return this; }, limit() { return this; },
    async toArray() { return [{ _id: 1, email }]; },
    async findOneAndUpdate(query, change) { return { email, ...change.$set }; },
  };
  const db = { collection: name => name === 'users' ? users : { findOne: async () => ({}) } };
  localization({ realDB: db, demoDB: db, get() {} });
  const req = { server: { redis }, db, protocol: 'http', headers: {} };
  const check = (password, data = {}) => proof({ ...req, body: { email, password, ...data } });
  const reject = (statusCode, raw = 'wrong', data) => assert.rejects(check(raw, data), {statusCode});
  await reject(426);
  req.headers['x-forwarded-proto'] = 'HTTPS, http';
  await reject(404, 'wrong', { email: 'other@example.org' });
  await reject(400, '😀'.repeat(257));
  await reject(400, false);
  await reject(401, '   ');
  assert.equal(count, 0);
  await reject(401, '😀'.repeat(256));
  now = 50;
  for (let i = 0; i < 4; i++) await reject(401);
  now = 59;
  await reject(429, 'fixture');
  assert.equal(until, 60);
  now = 60;
  await reject(401);
  req.protocol = 'https';
  assert.equal((await check('fixture')).user.operator, true);
  assert.equal(count, 0);
  race = true;
  await reject(429);
});
