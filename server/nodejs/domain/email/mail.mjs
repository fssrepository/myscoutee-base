import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fail, strings, text } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import { language } from '../help/documents.mjs';
import { load } from '../localization/bundle.mjs';
import { secret as emailSecret } from '../platform/email-secrets.mjs';

async function configuration(req) {
  if (!(await identify(req)).operator) fail(403);
  const rows = req.db.collection('operatorEmailConfigurations');
  let current = (await rows.findOne({ _id: 'global' })) || {},
    revision = current.revision || 0;
  if (req.method === 'PUT') {
    const data = req.body;
    if (!data) fail(400);
    if ((data.expectedRevision ?? 0) !== revision) fail(409);
    const {
      providerId,
      fromName,
      fromEmail,
      credential: secret,
    } = strings(data, 'providerId fromName fromEmail credential');
    if (
      !['', 'sendgrid'].includes(providerId) ||
      fromName.length > 100 ||
      fromEmail.length > 254 ||
      (fromEmail && !/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/.test(fromEmail)) ||
      secret.length > 4096 ||
      /[\r\n]/.test(secret)
    )
      fail(400);
    let credential = data.clearCredential || providerId !== current.providerId ? null : current.credential || null;
    if (secret) credential = await emailSecret(req, 'encrypt', 'PROVIDER', { plaintext: secret });
    const enabled = data.enabled === true;
    if (enabled && !(providerId && fromEmail && credential)) fail(400);
    current = { providerId, enabled, fromEmail, fromName, credential, updatedAtIso: new Date().toISOString() };
    try {
      const result = await rows.updateOne(
        { _id: 'global', revision },
        { $set: current, $inc: { revision: 1 } },
        { upsert: revision === 0 },
      );
      if (!result.matchedCount && !result.upsertedCount) fail(409);
    } catch (e) {
      if (e.code === 11000) fail(409);
      throw e;
    }
    revision++;
  }
  return {
    ...strings(current, 'providerId fromEmail fromName'),
    revision,
    enabled: !!current.enabled,
    credentialConfigured: !!current.credential,
    availableProviders: [{ id: 'sendgrid', label: 'SendGrid', icon: 'mail', palette: 'blue' }],
  };
}
let template;
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
async function page(req, reply) {
  template ??= await readFile(new URL('../../../resources/email/unsubscribe.html', import.meta.url), 'utf8');
  const lang = language(req),
    nonce = randomUUID();
  const { branding } = await req.db
    .collection('deploymentConfigurations')
    .findOne({ _id: 'deployment-configuration' }, { projection: { branding: 1 } });
  const labels = (await load(req.db, lang)).data;
  const origin =
    process.env.EMAIL_BASE_URL ||
    (process.env.SPRING_PROFILES_ACTIVE === 'prod' ? 'https://localhost' : 'http://localhost');
  const logo = new URL(branding.logoUrl, origin.replace(/\/+$/, '') + '/');
  if (!['https:', 'http:'].includes(logo.protocol)) fail(500);
  const values = { nonce, lang, logo: logo.href, product: branding.productName };
  const policy =
    "default-src 'none'; img-src 'self' https: http:; style-src 'nonce-" +
    nonce +
    "'; script-src 'nonce-" +
    nonce +
    "'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  reply
    .headers({ 'Cache-Control': 'no-store', 'Content-Security-Policy': policy, 'Referrer-Policy': 'no-referrer' })
    .type('text/html; charset=utf-8');
  return template.replace(/{{(\w+)}}/g, (_, name) =>
    String(values[name] || labels['email.unsubscribe.' + name] || '').replace(/[<>"'&]/g, (k) => entities[k]),
  );
}
async function unsubscribe(req, reply) {
  const token = req.body?.token;
  if (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{20,2048}$/.test(token)) fail(400);
  let ticket;
  try {
    const env = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    ticket = JSON.parse(await emailSecret(req, 'decrypt', 'UNSUBSCRIBE', { envelope: env }));
  } catch {
    fail(400);
  }
  if (
    !['REAL', 'DEMO'].includes(ticket?.mode) ||
    typeof ticket.recipientHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ticket.recipientHash)
  )
    fail(400);
  const rows = (ticket.mode === 'DEMO' ? req.server.demoDB : req.server.realDB).collection('emailUnsubscriptions'),
    match = { _id: ticket.recipientHash };
  reply.header('Cache-Control', 'no-store');
  if (!req.routeOptions.url.endsWith('/status')) {
    try {
      await rows.updateOne(match, { $setOnInsert: { unsubscribedAtIso: new Date().toISOString() } }, { upsert: true });
      return { unsubscribed: true };
    } catch (e) {
      if (e.code !== 11000) throw e;
    }
  }
  return { unsubscribed: !!(await rows.findOne(match, { projection: { _id: 1 } })) };
}
export function mail(app) {
  app.route({ url: '/operator/email-configuration', method: ['GET', 'PUT'], handler: configuration });
  for (const path of ['/public/email/unsubscribe', '/api/public/email/unsubscribe']) {
    app.get(path, page);
    app.post(path, unsubscribe);
    app.post(path + '/status', unsubscribe);
  }
}
