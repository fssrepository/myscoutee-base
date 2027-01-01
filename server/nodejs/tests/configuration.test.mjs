import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { MongoServerError } from 'mongodb';
import Fastify from 'fastify';
const unseal = mock.fn(async () => 'private');
const changeFirebase = mock.fn();
mock.module('../domain/platform/credentials.mjs', { exports: { unseal, seal: mock.fn() } });
mock.module('../domain/platform/firebase.mjs', { exports: { changeFirebase } });
mock.module('../domain/accounts/session.mjs', { exports: { identify: async req => req.delegated } });
mock.module('../domain/localization/bundle.mjs', { exports: {
  settings: async db => db.settings, setSettings: (db, value) => { db.settings = value; },
} });
const { configuration } = await import('../domain/platform/configuration.mjs');

function deployment() {
  return {
    _id: 'deployment-configuration', schemaVersion: '1.6.2', version: 1,
    branding: { productName: 'Sample', homeLabel: 'Home', logoUrl: '', revision: 1 },
    privacyContact: {}, integration: {}, socialLinks: [], firebase: { projectId: '' },
  };
}

function fixture(t) {
  const app = Fastify();
  t.after(() => app.close());
  const state = { row: deployment(), operator: false, settings: {} };
  const findOne = t.mock.fn(async filter => {
    assert.deepEqual(filter, { _id: 'deployment-configuration' });
    if (state.row instanceof Error) throw state.row;
    return state.row;
  });
  const updateOne = t.mock.fn(async () => ({ matchedCount: 1 }));
  const db = {
    deploymentConfigurations: { findOne, updateOne },
    appSettings: { findOneAndUpdate: async (_, update) => update.$set },
  };
  state.collection = name => db[name];
  app.decorateRequest('db', null);
  app.addHook('onRequest', async req => {
    req.demo = req.query.sessionKind === 'demo';
    req.delegated = { operator: state.operator };
    req.db = state;
  });
  configuration(app);
  return { app, state, findOne, updateOne };
}

test('deployment landing entry', async (t) => {
  const { app, state } = fixture(t);
  const doc = state.row;
  async function read(raw) {
    const headers = raw === undefined ? {} : { 'x-myscoutee-landing': raw };
    const response = await app.inject({ url: '/deployment/configuration', headers });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers.vary, 'User-Agent');
    return response.json();
  }
  const expected = await read();
  assert.equal(expected.productName, 'Sample');
  assert.equal('interfaceModeSwitchEnabled' in expected, false);
  assert.equal('defaultWorkspaceType' in expected, false);
  assert.equal('availableWorkspaceTypes' in expected, false);
  doc.interfaceModeSwitchEnabled = expected.interfaceModeSwitchEnabled = false;
  const entry = { defaultWorkspaceType: 'work', availableWorkspaceTypes: ['work', 'dating'] };
  for (const raw of ['{', 'null', '{}', ...['work', ['dating'], ['work', 1]].map(
    availableWorkspaceTypes => JSON.stringify({ ...entry, availableWorkspaceTypes }),
  )]) assert.deepEqual(await read(raw), expected);
  const raw = JSON.stringify({ ...entry, apps: { private: {} }, interfaceModeSwitchEnabled: true });
  assert.deepEqual(await read(raw), { ...expected, ...entry });
  assert.deepEqual(await read(), expected);
});

test('Firebase demo and unavailable configurations never return cached data', async (t) => {
  const { app, state, findOne } = fixture(t);
  const doc = state.row;
  const path = '/deployment/configuration/firebase-config';
  for (const [mode, stored, status] of [
    ['demo', null, 204],
    ['inactive', doc, 204],
    ['missing', null, 503],
    ['error', new MongoServerError({ message: 'read failed' }), 503],
    ['unsupported', { ...doc, schemaVersion: '1.6.1+build' }, 503],
    ['incomplete', { ...doc, firebase: { projectId: 'test', active: true } }, 503],
    ['unexpected', new Error('unexpected'), 500],
  ]) {
    state.row = stored;
    findOne.mock.resetCalls();
    const response = await app.inject({ url: mode === 'demo' ? path + '?sessionKind=demo' : path });
    assert.equal(response.statusCode, status, mode);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers.pragma, 'no-cache');
    assert.equal(findOne.mock.callCount(), mode === 'demo' ? 0 : 1);
    if (status === 204) assert.equal(response.body, '');
  }
});

test('public deployment validates schema, branding, contact and social links', async t => {
  const { app, state } = fixture(t);
  const doc = deployment();
  const link = { provider: 'Site', label: 'Visit', url: 'https://site.test' };
  const email = 'privacy@example.org';
  async function read(row, status) {
    state.row = row;
    const response = await app.inject('/deployment/configuration');
    assert.equal(response.statusCode, status, JSON.stringify(row));
    return response.json();
  }
  for (const schemaVersion of ['1.6.0', '1.6.1', '1.6.2', '1.6.10', '1.10.0']) {
    const body = await read({ ...doc, schemaVersion, socialLinks: [{ ...link, secret: 'private' }],
      privacyContact: { dataControllerName: 'Example', privacyContactEmail: email } }, 200);
    assert.deepEqual(body.socialLinks, [{ ...link, provider: 'site', handle: null, icon: null }]);
    assert.equal(body.privacyContact.configured, true);
  }
  for (const schemaVersion of [null, 5, '', '1.5.2', '1.6', '1.6.01', '1.6.3-invalid', '1.6.3+build', '2.0.0'])
    await read({ ...doc, schemaVersion }, 503);
  for (const field of ['version', 'branding', 'privacyContact', 'integration', 'socialLinks', 'firebase'])
    await read({ ...doc, [field]: null }, 503);
  for (const [field, value] of [['productName', ''], ['homeLabel', ' '], ['logoUrl', null],
    ['revision', null], ['revision', -1], ['logoCharacterIndex', -2], ['logoCharacterIndex', 6]])
    await read({ ...doc, branding: { ...doc.branding, [field]: value } }, 503);
  for (const firebase of [{ projectId: null }, { projectId: '', revision: -1 }])
    await read({ ...doc, firebase }, 503);
  for (const [dataControllerName, privacyContactEmail] of [
    ['Example', ''], ['', email], ['Example', 'PRIVACY@example.org'], ['Example', 'invalid'],
    ['Example ', email], ['Example', ' ' + email], ['A\nB', email], ['x'.repeat(161), email],
    ['Example', 'x'.repeat(255) + '@example.org'],
  ]) await read({ ...doc, privacyContact: { dataControllerName, privacyContactEmail } }, 503);
  for (const [key, value] of [
    ['provider', 'site'], ['provider', 'bad name'], ['url', link.url], ['url', 'http://other.test'],
    ['provider', '.site'], ['url', 'https://@other.test'],
    ['url', 'https://:password@other.test'], ['url', 'https://other.test\\page'],
    ['url', 'https://other.test/a b'], ['url', 'https://user@other.test'], ['url', 'https:///a'], ['url', '%zz'], ['label', ' '],
    ['icon', 'embedded\nnewline'], ['handle', 'x'.repeat(81)],
  ]) await read({ ...doc, socialLinks: [link, { provider: 'other', label: 'Another', url: 'https://other.test', [key]: value }] }, 503);
});

test('Firebase checks both envelopes before serving only public fields', async t => {
  const { app, state } = fixture(t);
  const url = '/deployment/configuration/firebase-config';
  const publicClient = { apiKey: 'key', authDomain: 'test.invalid', messagingSenderId: 'id', appId: 'app', vapidKey: 'key' };
  const f = state.row.firebase = {
    active: true, projectId: 'test', publicClient, revision: 1,
    authenticationCredentialEnvelope: { private: 'auth' }, messagingCredentialEnvelope: { private: 'messaging' },
    authenticationTestedRevision: 0, messagingTestedRevision: 1,
  };
  assert.equal((await app.inject(url)).statusCode, 503);
  assert.equal(unseal.mock.callCount(), 0);
  f.authenticationTestedRevision = 1;
  const response = await app.inject(url);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.json(), { ...publicClient, projectId: 'test', revision: 1, storageBucket: '', measurementId: '' });
  assert.deepEqual(unseal.mock.calls.map(c => c.arguments), [
    ['firebase-authentication-credential', f.authenticationCredentialEnvelope],
    ['firebase-messaging-credential', f.messagingCredentialEnvelope],
  ]);
});

test('operator permission, test, activation and save use the selected deployment', async t => {
  const { app, state, findOne, updateOne } = fixture(t);
  const url = '/operator/configuration';
  assert.equal((await app.inject(url)).statusCode, 403);
  assert.equal(findOne.mock.callCount(), 0);
  state.operator = true;
  assert.deepEqual((await app.inject(url)).json().adminEmails, []);
  changeFirebase.mock.mockImplementationOnce(async () => ({ success: true }));
  assert.deepEqual((await app.inject({ method: 'POST', url: url + '/tests' })).json(), { success: true });
  assert.equal((await app.inject({ method: 'POST', url: url + '/firebase/activate' })).json().capability, 'AVAILABLE');
  const link = { provider: 'Site', label: 'Visit', url: 'https://site.test' };
  const payload = { adminEmails: ['ADMIN@example.org'], branding: { productName: 'New', logoUrl: '' }, socialLinks: [link, link] };
  const result = await app.inject({ method: 'PUT', url, payload });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().branding.revision, 2);
  assert.deepEqual(result.json().adminEmails, ['admin@example.org']);
  assert.equal(result.json().socialLinks.length, 1);
  assert.deepEqual(updateOne.mock.calls[0].arguments[0], { _id: state.row._id, version: 1 });
  payload.socialLinks[1] = { ...link, url: 'https://other.test' };
  assert.equal((await app.inject({ method: 'PUT', url, payload })).statusCode, 400);
  payload.socialLinks = [];
  payload.privacyContact = { dataControllerName: 'Example', privacyContactEmail: 'é'.repeat(122) + '@example.org' };
  assert.equal((await app.inject({ method: 'PUT', url, payload })).statusCode, 400);
  assert.equal(updateOne.mock.callCount(), 1);
});

test('operator saves use the current version and only publish settings after a successful write', async t => {
  const { app, state, updateOne } = fixture(t);
  state.operator = true;
  const settings = t.mock.fn(async (_, update) => update.$set);
  state.collection('appSettings').findOneAndUpdate = settings;
  const payload = {
    adminEmails: ['Admin@example.org', 'admin@example.org'], socialLinks: [],
    branding: { productName: 'New project', logoUrl: 'assets/logo/heart.webp' },
    privacyContact: { dataControllerName: 'Example', privacyContactEmail: 'Privacy@example.org' },
    integration: { publicBaseUrl: 'https://example.org/api/integrations/v1/' },
  };
  const save = () => app.inject({ method: 'PUT', url: '/operator/configuration', payload });
  state.row.firebase.authenticationCredentialEnvelope = { ciphertext: 'private fixture' };
  updateOne.mock.mockImplementationOnce(async () => ({ matchedCount: 0 }));
  assert.equal((await save()).statusCode, 409);
  updateOne.mock.mockImplementationOnce(async () => { throw new MongoServerError({ message: 'write failed' }); });
  assert.equal((await save()).statusCode, 500);
  assert.equal(settings.mock.callCount(), 0);
  assert.equal(state.row.branding.revision, 1);
  const response = await save();
  assert.equal(response.statusCode, 200);
  assert.doesNotMatch(response.body, /ciphertext|private fixture/);
  const view = response.json();
  assert.equal(view.branding.productName, 'New project');
  assert.equal(view.branding.revision, 2);
  assert.deepEqual(view.adminEmails, ['admin@example.org']);
  assert.equal(view.privacyContact.privacyContactEmail, 'privacy@example.org');
  assert.equal(view.integration.publicBaseUrl, 'https://example.org/api/integrations/v1');
  for (const { arguments: [query, change] } of updateOne.mock.calls) {
    assert.deepEqual(query, { _id: 'deployment-configuration', version: 1 });
    assert.deepEqual(change.$inc, { version: 1 });
    assert.equal('firebase' in change.$set, false);
  }
  assert.equal(settings.mock.callCount(), 1);
  const [query, change, options] = settings.mock.calls[0].arguments;
  assert.deepEqual(query, { settingsKey: 'global' });
  assert.equal(options.returnDocument, 'after');
  assert.equal(change.$set.adminAccessEnabled, true);
  assert.deepEqual(change.$set.adminEmails, ['admin@example.org']);
  settings.mock.mockImplementationOnce(async () => null);
  assert.equal((await save()).statusCode, 503);
  assert.equal(state.settings, change.$set);
});
