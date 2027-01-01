import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { configuration } from '../domain/platform/configuration.mjs';

test('deployment landing entry', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const doc = { schemaVersion: '1.6.2', version: 1, branding: { productName: 'Sample', homeLabel: 'Home' } };
  const db = {
    collection(name) {
      assert.equal(name, 'deploymentConfigurations');
      return { findOne: async (filter) => {
        assert.deepEqual(filter, { _id: 'deployment-configuration' });
        return doc;
      } };
    },
  };
  app.decorateRequest('db', null);
  app.addHook('onRequest', async (req) => { req.db = db; });
  configuration(app);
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
