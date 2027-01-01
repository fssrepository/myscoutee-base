import { MongoError } from 'mongodb';
import { fail, text, strings } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import { settings } from '../localization/bundle.mjs';
import { changeFirebase } from './firebase.mjs';
import { save } from './update.mjs';
import { unseal } from './credentials.mjs';

// Stable 1.x deployment schemas starting at 1.6.0.
const deploymentSchema = /^1\.(?:[6-9]|[1-9][0-9]+)\.(?:0|[1-9][0-9]*)$/;
const kinds = ['authentication', 'messaging'];
export function firebaseView(f) {
  const client = {
    ...strings(f.publicClient, 'apiKey authDomain storageBucket messagingSenderId appId measurementId vapidKey'),
    projectId: text(f, 'projectId'),
    revision: f.revision || 0,
  };
  const view = {
    projectId: client.projectId,
    publicConfiguration: client,
    active: f.active === true,
    activatedAt: f.activatedAt || null,
    readyToActivate: ['projectId', 'apiKey', 'authDomain', 'messagingSenderId', 'appId', 'vapidKey'].every(
      (k) => !!client[k],
    ),
  };
  for (const k of kinds) {
    view[k + 'CredentialConfigured'] = f[k + 'CredentialEnvelope'] != null;
    view[k + 'TestedAt'] = f[k + 'TestedAt'] || null;
    view.readyToActivate &&= view[k + 'CredentialConfigured'] && f[k + 'TestedRevision'] === client.revision;
  }
  return view;
}
function landing(raw) {
  if (!raw) return {};
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return {};
  }
  const { defaultWorkspaceType, availableWorkspaceTypes } = entry ?? {};
  if (
    !Array.isArray(availableWorkspaceTypes) ||
    !availableWorkspaceTypes.every((type) => typeof type === 'string') ||
    !availableWorkspaceTypes.includes(defaultWorkspaceType)
  ) return {};
  return { defaultWorkspaceType, availableWorkspaceTypes };
}

async function read(req, reply) {
  const path = req.routeOptions.url,
    operator = path.startsWith('/operator/'),
    client = path.endsWith('/firebase-config');
  if (operator && !(await identify(req)).operator) fail(403);
  if (client) {
    reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
    if (req.demo) return reply.code(204).send();
  }
  let doc;
  try {
    doc = await req.db.collection('deploymentConfigurations').findOne({ _id: 'deployment-configuration' });
  } catch (error) {
    if (error instanceof MongoError) fail(503);
    throw error;
  }
  if (!doc?.branding || doc.version == null) fail(503);
  if (typeof doc.schemaVersion !== 'string' || !deploymentSchema.test(doc.schemaVersion)) fail(503);
  if (req.method === 'POST') {
    const result = await changeFirebase(req, doc, firebaseView);
    if (result) return result;
  }
  if (req.method === 'PUT') await save(req.db, doc, req.body);
  const b = doc.branding,
    privacyContact = strings(doc.privacyContact, 'dataControllerName privacyContactEmail');
  privacyContact.configured = Object.values(privacyContact).every(Boolean);
  const branding = {
    ...strings(b, 'productName homeLabel logoUrl'),
    logoCharacterIndex: b.logoCharacterIndex || 0,
    revision: b.revision || 0,
    socialLinks: doc.socialLinks || [],
  };
  const firebase = firebaseView(doc.firebase || {});
  if (!branding.productName || !branding.homeLabel || (firebase.active && !firebase.readyToActivate)) fail(503);
  if (client) {
    if (!firebase.active) return reply.code(204).send();
    for (const k of kinds) await unseal('firebase-' + k + '-credential', doc.firebase[k + 'CredentialEnvelope']);
    return firebase.publicConfiguration;
  }
  if (operator)
    return {
      capability: 'AVAILABLE',
      unavailableReason: null,
      adminEmails: (await settings(req.db)).adminEmails || [],
      branding,
      privacyContact,
      socialLinks: branding.socialLinks,
      integration: { publicBaseUrl: doc.integration?.publicBaseUrl || null },
      firebase,
      updatedAt: doc.updatedAt || null,
    };
  reply.header('cache-control', 'no-store').header('vary', 'User-Agent');
  if (typeof doc.interfaceModeSwitchEnabled === 'boolean') branding.interfaceModeSwitchEnabled = doc.interfaceModeSwitchEnabled;
  return {
    ...branding,
    privacyContact,
    firebaseMessagingConfigured: firebase.messagingCredentialConfigured,
    ...landing(req.headers['x-myscoutee-landing']),
  };
}
export function configuration(app) {
  app.post('/operator/configuration/tests', { bodyLimit: 2 << 20 }, read);
  app.post('/operator/configuration/firebase/activate', read);
  app.put('/operator/configuration', { bodyLimit: 2 << 20 }, read);
  for (const path of [
    '/deployment/configuration',
    '/deployment/configuration/firebase-config',
    '/operator/configuration',
  ])
    app.get(path, read);
}
