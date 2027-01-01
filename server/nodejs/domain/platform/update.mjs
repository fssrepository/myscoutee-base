import { fail } from '../../common/bootstrap.mjs';
import { setSettings } from '../localization/bundle.mjs';
import { seal } from './credentials.mjs';

function field(data, k, limit, status = 400) {
  const v = data?.[k] ?? '';
  if (typeof v !== 'string' || Array.from(v).length > limit || /[\x00-\x1f\x7f-\x9f]/.test(v.trim())) fail(status);
  return v.trim();
}
function endpoint(value, local = false, status = 400) {
  let u;
  try {
    u = new URL(value);
  } catch {
    fail(status);
  }
  if (
    !u.hostname ||
    !/^https?:\/\/[^/]/i.test(value) ||
    u.username ||
    u.password ||
    /[ \\]/.test(value) ||
    (local && (/[?#]/.test(value) || value.includes('..')))
  )
    fail(status);
  if (
    u.protocol !== 'https:' &&
    !(local && u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
  )
    fail(status);
  return u.href;
}
async function updateFirebase(f, source) {
  let changed = false;
  for (const [key, limit] of Object.entries({
    projectId: 160,
    apiKey: 256,
    authDomain: 253,
    storageBucket: 512,
    messagingSenderId: 64,
    appId: 256,
    measurementId: 64,
    vapidKey: 512,
  })) {
    if (source[key] == null) continue;
    let v = field(source, key, limit);
    if (key === 'authDomain' && v) {
      if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.?$/.test(v))
        fail(400);
      v = v.toLowerCase();
    }
    const dest = key === 'projectId' ? f : (f.publicClient ??= {});
    if (dest[key] !== v) {
      dest[key] = v;
      changed = true;
    }
  }
  for (const kind of ['authentication', 'messaging']) {
    const raw = source[kind + 'Credential'] ?? '';
    if (typeof raw !== 'string' || raw.length > 65536) fail(400);
    if (raw.trim()) {
      f[kind + 'CredentialEnvelope'] = await seal('firebase-' + kind + '-credential', raw.trim());
      changed = true;
    }
  }
  if (changed) {
    f.active = false;
    f.revision = (f.revision || 0) + 1;
    f.activatedAt = null;
    for (const kind of ['authentication', 'messaging']) f[kind + 'TestedRevision'] = f[kind + 'TestedAt'] = null;
  }
}

export function validPrivacyContact(owner, mail) {
  return !!owner === !!mail && Array.from(owner).length <= 160 && Buffer.byteLength(mail) <= 254 &&
    !/\p{Cc}/u.test(owner + mail) &&
    (!mail || (mail === mail.toLowerCase() && /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/.test(mail)));
}

export function normalizeSocialLinks(links, stored = false) {
  const status = stored ? 503 : 400;
  const socialLinks = [], urls = new Set(), providers = new Set();
  for (const raw of links) {
    const item = {
      provider: field(raw, 'provider', 32, status).toLowerCase(),
      label: field(raw, 'label', 80, status),
      url: field(raw, 'url', 2048, status),
      icon: field(raw, 'icon', 64, status) || null,
      handle: field(raw, 'handle', 80, status) || null,
    };
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(item.provider) || !item.label || !item.url) fail(status);
    if (!stored && socialLinks.some((v) => JSON.stringify(v) === JSON.stringify(item))) continue;
    const url = endpoint(item.url, false, status);
    const key = stored ? item.url : url;
    if (urls.has(key) || providers.has(item.provider)) fail(status);
    providers.add(item.provider);
    urls.add(key);
    socialLinks.push(item);
  }
  return socialLinks;
}

export async function save(db, doc, data) {
  const {
    adminEmails: admins,
    socialLinks: links,
    branding: b,
    privacyContact: contact,
    integration,
    firebase,
  } = data || {};
  if (!Array.isArray(admins) || admins.length > 32 || !Array.isArray(links) || links.length > 12 || !b) fail(400);
  if (admins.some((a) => typeof a !== 'string' || a.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(a.trim()))) fail(400);
  const adminEmails = [...new Set(admins.map((a) => a.trim().toLowerCase()))];
  const socialLinks = normalizeSocialLinks(links);
  const productName = field(b, 'productName', 80),
    logoCharacterIndex = b.logoCharacterIndex ?? 0,
    logoUrl = field(b, 'logoUrl', 2048);
  if (
    !productName ||
    !Number.isInteger(logoCharacterIndex) ||
    logoCharacterIndex < -1 ||
    logoCharacterIndex >= Array.from(productName).length ||
    typeof b.logoUrl !== 'string' ||
    field(b, 'homeLabel', 120).length > 120
  )
    fail(400);
  if (
    !['', 'assets/logo/heart.webp', 'assets/logo/heart.png'].includes(logoUrl) &&
    !/^\/media\/public\?(?:[^ #\\]*&)?key=[^ #\\]+$/.test(logoUrl)
  )
    fail(400);
  const branding = { ...doc.branding, productName, logoCharacterIndex, logoUrl, revision: doc.branding.revision + 1 };
  const changes = { branding, updatedAt: new Date().toISOString(), socialLinks };
  if (contact != null) {
    const dataControllerName = field(contact, 'dataControllerName', 160),
      privacyContactEmail = field(contact, 'privacyContactEmail', 254).toLowerCase();
    if (!validPrivacyContact(dataControllerName, privacyContactEmail)) fail(400);
    changes.privacyContact = { dataControllerName, privacyContactEmail };
  }
  if (integration != null) {
    const v = field(integration, 'publicBaseUrl', 2048);
    if (v) endpoint(v, true);
    changes.integration = { publicBaseUrl: v.replace(/\/+$/, '') };
  }
  if (firebase != null) {
    await updateFirebase(doc.firebase, firebase);
    changes.firebase = doc.firebase;
  }
  if (
    !(
      await db
        .collection('deploymentConfigurations')
        .updateOne({ _id: doc._id, version: doc.version }, { $set: changes, $inc: { version: 1 } })
    ).matchedCount
  )
    fail(409);
  Object.assign(doc, changes);
  const settings = await db
    .collection('appSettings')
    .findOneAndUpdate(
      { settingsKey: 'global' },
      { $set: { adminEmails, adminAccessEnabled: true, updatedDate: changes.updatedAt } },
      { returnDocument: 'after' },
    );
  if (!settings) fail(503);
  setSettings(db, settings);
}
