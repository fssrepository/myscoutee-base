import { MongoError } from 'mongodb';
import { fail, text, strings } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import { settings } from '../localization/bundle.mjs';
import { changeFirebase } from './firebase.mjs';
import { normalizeSocialLinks, save, validPrivacyContact } from './update.mjs';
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

function views(doc) {
  const { branding: b, privacyContact: privacy, firebase: f } = doc;
  if (doc.integration == null || b.logoUrl == null || f?.projectId == null ||
      !privacy || typeof privacy !== 'object' || Array.isArray(privacy) || !Array.isArray(doc.socialLinks)) fail(503);
  const branding = strings(b, 'productName homeLabel logoUrl');
  const index = b.logoCharacterIndex ?? 0;
  if (!Number.isInteger(index) || index < -1 || index >= Array.from(branding.productName).length ||
      !Number.isInteger(b.revision) || b.revision < 0 ||
      !Number.isInteger(f.revision ?? 0) || f.revision < 0) fail(503);
  const privacyContact = strings(privacy, 'dataControllerName privacyContactEmail');
  const { dataControllerName: owner, privacyContactEmail: mail } = privacyContact;
  if (Object.entries(privacyContact).some(([k, v]) => privacy[k] != null && privacy[k] !== v) ||
      !validPrivacyContact(owner, mail)) fail(503);
  privacyContact.configured = !!owner;
  branding.logoCharacterIndex = index;
  branding.revision = b.revision;
  branding.socialLinks = normalizeSocialLinks(doc.socialLinks, true);
  const firebase = firebaseView(f);
  if (!branding.productName || !branding.homeLabel || (firebase.active && !firebase.readyToActivate)) fail(503);
  return { branding, privacyContact, firebase };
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
  const { branding, privacyContact, firebase } = views(doc);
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
