import assert from 'node:assert/strict';
import test from 'node:test';
import { localization } from '../domain/localization/bundle.mjs';

test('release notices only check existing deliveries for primary operator accounts', async () => {
  const prior = process.env.OPERATOR_USER;
  const firebase = process.env.FIREBASE_ENABLED;
  process.env.OPERATOR_USER = ' Operator@Example.org ';
  try {
    const { notify } = await import('../domain/notifications/releases.mjs');
    const keys = [];
    const tables = {
      users: { find(query, { projection }) {
        assert.equal(query.operator, true);
        assert.equal(query.status.$ne, 'D');
        assert.ok(query.email.$in.includes('operator@example.org'));
        assert.equal(projection.workspaceGroupId, 1);
        return [{ userId: 'child', workspaceGroupId: 'g' }, {}, { userId: 'owner', workspaceGroupId: ' ' }];
      } },
      notificationOutbox: { async findOne({ _id }) { keys.push(_id); return { _id }; } },
    };
    await notify({}, null, ' ');
    await notify({}, { collection: name => tables[name] }, 'v2');
    assert.deepEqual(keys, ['role:release-available:v2:owner']);

    const queued = [], inbox = [], counters = [], attention = [];
    const operator = { userId: 'owner', locationCoordinates: { latitude: 1, longitude: 2 },
      devices: [{ deviceId: 'phone', notificationsEnabled: true, firebaseToken: 'secret' }] };
    let active = true;
    const records = {
      users: { find: () => [operator], updateOne: async (q, u) => counters.push([q, u]) },
      i18n_bundles: { findOne: async () => ({ version: 'v1' }) },
      i18n_messages: { find: () => [
        { key: 'notification.kind.release-available.title', value: 'New version' },
        { key: 'notification.kind.release-available.message', value: 'Version {releaseVersion}' },
      ] },
      deploymentConfigurations: { findOne: async (_, { projection }) => {
        assert.equal(projection.branding, 1);
        return active ? { firebase: { active }, branding: { productName: ' Community ', logoUrl: '/brand', revision: 4 } } : null;
      } },
      notificationOutbox: { findOne: async () => null, updateOne: async (q, u, opts) => {
        assert.ok(opts.upsert);
        queued.push(u.$setOnInsert);
        return { upsertedCount: Number(!q._id.includes(':lost:')) };
      } },
      userNotifications: { updateOne: async (q, u) => {
        inbox.push(u.$setOnInsert);
        return { upsertedCount: Number(!q.syncKey.includes(':old:')) };
      } },
      mcpEventSubscriptions: { find: q => ({ toArray: async () => { attention.push(q.ownerUserId); return []; } }) },
    };
    const db = { collection: name => records[name] };
    const demo = { collection: name => records[name] };
    const app = { realDB: db, demoDB: demo, get() {} };
    localization(app);
    await notify(app, db, 'v3');
    await notify(app, db, 'lost');
    await notify(app, db, 'old');
    await notify(app, demo, 'demo');
    active = false;
    await notify(app, db, 'off');
    const first = queued[0];
    assert.equal(first.payload.productName, 'Community');
    assert.equal(first.payload.productBrandingRevision, '4');
    assert.equal(first.payload.icon, '/brand');
    assert.equal(first.payload.badge, '/brand');
    assert.equal(first.payload.roleTarget, 'updates');
    assert.equal(first.payload.recipientScope, 'app-admin:operator');
    assert.equal(first.clickUrl, '/operator?notificationTarget=updates');
    assert.match(first.firebaseDevices.owner.phone, /^[a-f0-9]{64}$/);
    assert.deepEqual(queued[3].firebaseDevices.owner, {});
    assert.equal(queued[3].firebaseDeliveryRequested, false);
    assert.equal(queued[4].payload.icon, undefined);
    assert.equal(inbox.length, 4);
    assert.equal(inbox[0].message, 'Version v3');
    assert.equal(inbox[0].outboxId, 'role:release-available:v3:owner');
    assert.deepEqual(counters, Array(3).fill([{ userId: 'owner' }, { $inc: { 'activities.notifications': 1 } }]));
    assert.ok(attention.length && attention.every(id => id === 'owner'));
    process.env.FIREBASE_ENABLED = 'false';
    active = 'false';
    await notify(app, db, 'invalid');
    assert.equal(queued.at(-1).firebaseDeliveryRequested, false);
    process.env.FIREBASE_ENABLED = 'TRUE';
    await notify(app, db, 'startup');
    assert.equal(queued.at(-1).firebaseDevices.owner.phone, first.firebaseDevices.owner.phone);
  } finally {
    if (firebase === undefined) delete process.env.FIREBASE_ENABLED;
    else process.env.FIREBASE_ENABLED = firebase;
    if (prior === undefined) delete process.env.OPERATOR_USER;
    else process.env.OPERATOR_USER = prior;
  }
});
