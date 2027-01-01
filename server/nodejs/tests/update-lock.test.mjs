import assert from 'node:assert/strict';
import test from 'node:test';

test('failed staging only releases its own lock, including after another worker takes over', async t => {
  const announcementId = 'ann_' + 'a'.repeat(32);
  t.mock.module('../domain/accounts/session.mjs', { exports: { identify: async () => ({ operator: true, userId: 'owner' }) } });
  t.mock.module('../domain/notifications/releases.mjs', { exports: { notify: t.mock.fn() } });
  t.mock.module('../domain/platform/releases.mjs', { exports: {
    spec: {}, root: '/mock', flag: () => true, config: t.mock.fn(), version: Number, current: 2,
    jobId: /^upd_/, directory: t.mock.fn(), recovery: t.mock.fn(), overview: t.mock.fn(), job: t.mock.fn(),
    status: t.mock.fn(), jobs: t.mock.fn(), load: t.mock.fn(), releases: async () => ({ items: [{
      announcementId, updateManifest: { minimumCompatibleVersion: 1, maximumCompatibleVersion: 2, releaseVersion: 3 },
    }] }),
  } });
  const fs = await import('node:fs/promises');
  let owner, replace, handler;
  t.mock.module('node:fs/promises', { exports: {
    ...fs, mkdir: async () => {
      if (replace) owner = 'next';
      throw new Error('staging unavailable');
    },
  } });
  const { updates } = await import('../domain/platform/updates.mjs');
  updates({ get() {}, post(path, options, start) { if (start) handler = start; } });
  const redis = {
    async set(key, id, options) {
      assert.equal(key, 'operator:updates:staging');
      assert.deepEqual(options, { NX: true, EX: 3600 });
      if (owner) return false;
      owner = id;
      return true;
    },
    async delEx(key, options) {
      assert.equal(key, 'operator:updates:staging');
      assert.equal(options.condition, 'IFEQ');
      assert.match(options.matchValue, /^upd_[0-9a-f]{32}$/);
      if (owner === options.matchValue) owner = null;
    },
  };
  const submit = () => handler({ params: {}, routeOptions: {}, method: 'POST', body: { announcementId }, server: { redis } });
  await assert.rejects(submit(), /staging unavailable/);
  assert.equal(owner, null);
  replace = true;
  await assert.rejects(submit(), /staging unavailable/);
  assert.equal(owner, 'next');
  await assert.rejects(submit(), { statusCode: 409 });
  assert.equal(owner, 'next');
});
