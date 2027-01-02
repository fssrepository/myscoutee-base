import { createPublicKey } from 'node:crypto';
import { SignJWT, importPKCS8 } from 'jose';
import { fail, text } from '../../common/bootstrap.mjs';
import { message } from '../localization/bundle.mjs';
import { unseal } from './credentials.mjs';
const oauth = 'https://oauth2.googleapis.com/token';
const key = 'operator.configuration.firebase.test.';
const kinds = new Map([
  ['FIREBASE_AUTHENTICATION', 'authentication'],
  ['FIREBASE_MESSAGING', 'messaging'],
]);
async function exchange(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    const info = await response.json().catch(() => ({}));
    const e = new Error('Firebase request failed');
    e.deliveryCode = info.error?.details?.map(detail => text(detail, 'errorCode')).find(Boolean);
    throw e;
  }
  return response.json();
}
export class Firebase {
  expires = 0;
  constructor(project, credential) {
    const account = JSON.parse(credential);
    this.project = project || account.project_id;
    if (
      !this.project ||
      !/^[a-zA-Z0-9._:-]+$/.test(this.project) ||
      ['.', '..'].includes(this.project) ||
      (account.project_id && account.project_id !== this.project) ||
      account.type !== 'service_account' ||
      !account.client_email
    )
      fail(400);
    this.account = account;
  }
  async access() {
    const now = Math.floor(Date.now() / 1000);
    if (this.expires <= now) {
      const a = this.account;
      const privateKey = await importPKCS8(a.private_key, 'RS256');
      const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/cloud-platform' })
        .setProtectedHeader({ alg: 'RS256', kid: a.private_key_id, typ: 'JWT' })
        .setAudience(oauth)
        .setIssuer(a.client_email)
        .setIssuedAt(now)
        .setExpirationTime(now + 3600)
        .sign(privateKey);
      const result = await exchange(oauth, {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      });
      if (!result.access_token) fail(503);
      this.token = result.access_token;
      this.expires = now + Math.min(result.expires_in || 0, 3600) - 60;
    }
    return this.token;
  }
  async call(url, data, origin) {
    const headers = origin
      ? { Origin: origin, Referer: origin + '/' }
      : { Authorization: 'Bearer ' + (await this.access()) };
    if (data) headers['Content-Type'] = 'application/json';
    return exchange(url, { headers, method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined });
  }
  async send(payload) {
    const result = await this.call('https://fcm.googleapis.com/v1/projects/' + this.project + '/messages:send', {
      message: payload,
    });
    if (!result.name?.startsWith('projects/' + this.project + '/messages/')) fail(503);
  }
  async verify(c, kind, q, title, notice) {
    if (
      !['apiKey', 'messagingSenderId', 'appId', 'authDomain'].every((k) => text(c, k)) ||
      ['.', '..'].includes(c.appId)
    )
      return false;
    const actual = await this.call(
      'https://firebase.googleapis.com/v1beta1/projects/' +
        this.project +
        '/webApps/' +
        encodeURIComponent(c.appId) +
        '/config',
    );
    for (const k of [
      'apiKey',
      'messagingSenderId',
      'appId',
      'measurementId',
      'storageBucket',
      'projectId',
      'projectNumber',
    ]) {
      const expected = k === 'projectId' ? this.project : k === 'projectNumber' ? c.messagingSenderId : text(c, k);
      if (expected && expected !== actual[k] && !(k === 'storageBucket' && !actual[k])) return false;
    }
    if (kind === 'messaging') {
      const raw = Buffer.from(c.vapidKey, 'base64url');
      if (raw.length !== 65 || raw[0] !== 4) return false;
      createPublicKey({
        format: 'jwk',
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: raw.subarray(1, 33).toString('base64url'),
          y: raw.subarray(33).toString('base64url'),
        },
      });
      for (const token of new Set([text(q, 'browserReadinessToken'), text(q, 'destinationToken')]))
        if (token)
          await this.send({ token, notification: { title, body: notice }, data: { operator_capability_test: 'true' } });
      return true;
    }
    const api = 'https://identitytoolkit.googleapis.com/',
      admin = api + 'v2/projects/' + this.project;
    const config = await this.call(
      admin + '/config?fields=name,authorizedDomains,signIn(email(enabled,passwordRequired))',
    );
    const domain = (s) => s.trim().toLowerCase().replace(/\.+$/, '');
    if (
      !config.authorizedDomains.some((d) => domain(d) === domain(c.authDomain)) ||
      config.signIn?.email?.enabled !== true
    )
      return false;
    const provider = await this.call(admin + '/defaultSupportedIdpConfigs/google.com?fields=name,enabled,clientId');
    if (
      provider.enabled !== true ||
      !provider.clientId ||
      !provider.name?.endsWith('/defaultSupportedIdpConfigs/google.com')
    )
      return false;
    const origin = 'https://' + c.authDomain;
    const result = await this.call(
      api + 'v1/accounts:createAuthUri?key=' + encodeURIComponent(c.apiKey),
      { providerId: 'google.com', continueUri: origin + '/entry' },
      origin,
    );
    if (result.providerId !== 'google.com' || !result.authUri || !result.sessionId) return false;
    await this.call(api + 'v1/projects/' + this.project + '/accounts:lookup', {
      localId: ['myscoutee-operator-capability-test'],
    });
    return true;
  }
}
export async function changeFirebase(req, doc, view) {
  const f = doc.firebase,
    testedAt = new Date().toISOString();
  async function save() {
    const r = await req.db
      .collection('deploymentConfigurations')
      .updateOne(
        { _id: doc._id, version: doc.version },
        { $set: { firebase: f, updatedAt: testedAt }, $inc: { version: 1 } },
      );
    if (!r.matchedCount) fail(409);
    doc.updatedAt = testedAt;
  }
  if (req.routeOptions.url.endsWith('/activate')) {
    if (req.demo || !view(f).readyToActivate) fail(409);
    for (const k of kinds.values()) await unseal('firebase-' + k + '-credential', f[k + 'CredentialEnvelope']);
    f.active = true;
    f.activatedAt = testedAt;
    await save();
    return;
  }
  const q = req.body,
    k = kinds.get(q?.kind);
  if (
    !k ||
    text(q, 'browserReadinessToken').length > 4096 ||
    text(q, 'destinationToken').length > 4096 ||
    text(q, 'browserAppId').length > 256
  )
    fail(400);
  let success = false,
    result = req.demo ? 'demo' : k + '.unavailable';
  if (!req.demo && f.projectId && f[k + 'CredentialEnvelope']) {
    const c = f.publicClient || {};
    if (
      k === 'messaging' &&
      (!text(q, 'browserReadinessToken') ||
        !text(q, 'browserAppId') ||
        text(q, 'browserAppId') !== c.appId ||
        q.browserConfigurationRevision !== (f.revision || 0))
    )
      result = k + '.proof';
    else {
      try {
        const service = new Firebase(
          f.projectId,
          await unseal('firebase-' + k + '-credential', f[k + 'CredentialEnvelope']),
        );
        success = await service.verify(
          c,
          k,
          q,
          doc.branding.productName,
          await message(req, key + 'messaging.success'),
        );
      } catch {
        success = false;
      }
      result = k + (success ? '.success' : '.failed');
    }
    f[k + 'TestedRevision'] = success ? f.revision || 0 : null;
    f[k + 'TestedAt'] = success ? testedAt : null;
    if (!success) {
      f.active = false;
      f.activatedAt = null;
    }
    await save();
  }
  return {
    kind: q.kind,
    success,
    testedAt,
    message: await message(req, key + result),
    firebase: req.demo ? null : view(f),
  };
}
