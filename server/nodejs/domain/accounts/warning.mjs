import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { prod, text } from '../../common/bootstrap.mjs';
import { load } from '../localization/bundle.mjs';
import { unseal, seal } from '../platform/credentials.mjs';
import { retention } from './purge.mjs';
const layout = ['txt', 'html'].map((ext) =>
  readFileSync(new URL('../../../resources/email/delivery.' + ext, import.meta.url), 'utf8'),
);
const escape = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const stamp = (ms) => new Date(ms).toISOString();
async function send(db, demo, cfg, brand, labels, u, id, purgeAt) {
  const email = text(u, 'email'),
    name = text(u, 'name');
  if (!email) return ['failed'];
  const recipientHash = createHash('sha256').update(email.toLowerCase()).digest('hex');
  if (await db.collection('emailUnsubscriptions').findOne({ _id: recipientHash }, { projection: { _id: 1 } }))
    return ['unsubscribed'];
  const base = (process.env.EMAIL_BASE_URL || (prod ? 'https://localhost' : 'http://localhost')).replace(/\/+$/, '');
  const logo = new URL(brand.logoUrl || '', base + '/');
  if (!['http:', 'https:'].includes(logo.protocol) || !/^https?:\/\//.test(base)) return ['failed'];
  const ticket = await seal('email-unsubscribe-v1', JSON.stringify({ recipientHash, mode: demo ? 'DEMO' : 'REAL' }));
  const token = Buffer.from(JSON.stringify(ticket)).toString('base64url');
  const address = cfg.fromEmail,
    sender = cfg.fromName || brand.productName,
    subject = labels['account.deletion.warning.subject'];
  const body = labels['account.deletion.warning.body']
    .replaceAll('{{purgeAt}}', stamp(purgeAt))
    .replaceAll('{{name}}', () => name);
  const values = {
    logo: logo.href,
    product: brand.productName,
    subject,
    body,
    sender: labels['email.sender'],
    address: sender + ' <' + address + '>',
    link: base + '/api/public/email/unsubscribe#token=' + token,
    action: labels['email.unsubscribe.action'],
  };
  const content = ['text/plain', 'text/html'].map((type, i) => ({
    type,
    value: layout[i].replace(/{{(\w+)}}/g, (_, k) => (i ? escape(values[k]) : values[k])),
  }));
  const data = {
    from: { email: address, name: sender },
    reply_to: { email: address },
    subject,
    personalizations: [{ to: [{ email, name }], custom_args: { deletionEpisode: id } }],
    content,
  };
  const key = await unseal('operator-email-provider', cfg.credential);
  try {
    const r = await fetch(process.env.EMAIL_SENDGRID_ENDPOINT || 'https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify(data),
    });
    await r.body?.cancel();
    if (r.ok) return ['sent', r.headers.get('x-message-id') || ''];
    if (r.status === 429 || r.status >= 500) return ['retry', null, Number(r.headers.get('retry-after')) || 0];
    return ['failed'];
  } catch (e) {
    return [['ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'].includes(e.cause?.code) ? 'retry' : 'unknown'];
  }
}
export async function warnings(db, demo, at) {
  const days = retention();
  if (days < 5) return 0;
  const cfg = await db
    .collection('operatorEmailConfigurations')
    .findOne({ _id: 'global', enabled: true, providerId: 'sendgrid' });
  if (!cfg?.credential) return 0;
  const rows = db.collection('accountDeletionWarnings'),
    users = db.collection('users'),
    ts = stamp(at);
  await rows.updateMany(
    { baseGroupId: null, status: 'sending', startedAtIso: { $lt: stamp(at - 120000) } },
    { $set: { status: 'unknown' } },
  );
  const due = { baseGroupId: null, status: 'retry', nextAttemptAtIso: { $lte: ts }, attemptCount: { $lt: 4 } };
  const window = { $gt: stamp(at - days * 86400000), $lte: stamp(at - (days - 5) * 86400000) };
  const query = {
    profileStatus: 'deleted',
    deletedAtIso: window,
    $expr: { $ne: ['$deletedAtIso', { $ifNull: ['$deletionWarningFor', ''] }] },
  };
  let labels,
    brand,
    sent = 0;
  async function deliver(c) {
    const { _id, userId, deletedAtIso, attemptCount: n } = c,
      match = { userId, deletedAtIso },
      purgeAt = Date.parse(deletedAtIso) + days * 86400000;
    const u = await users.findOne({ ...match, profileStatus: 'deleted' }, { projection: { name: 1, email: 1 } });
    let status = 'cancelled',
      external,
      delay;
    if (u && purgeAt > +at) {
      labels ??= (await load(db, 'en')).data;
      brand ??= (
        await db
          .collection('deploymentConfigurations')
          .findOne({ _id: 'deployment-configuration' }, { projection: { branding: 1 } })
      ).branding;
      [status, external, delay] = await send(db, demo, cfg, brand, labels, u, _id, purgeAt);
    }
    const end = Date.now();
    if (status === 'retry' && n >= 4) status = 'failed';
    const fields = { status, providerMessageId: external ?? null, finishedAtIso: stamp(end) };
    if (status === 'retry') {
      const backoff =
        Math.max(1, Number(process.env.EMAIL_ACCOUNT_WARNING_INITIAL_RETRY_DELAY_SECONDS) || 60) * 2 ** (n - 1);
      fields.nextAttemptAtIso = stamp(Math.min(purgeAt, end + Math.max(backoff, delay || 0) * 1000));
    }
    await rows.updateOne({ _id, status: 'sending', attemptCount: n }, { $set: fields });
    await users.updateOne(match, { $set: { deletionWarningFor: deletedAtIso } });
    if (status === 'sent') sent++;
  }
  for await (const r of rows.find(due).sort({ nextAttemptAtIso: 1, _id: 1 }).limit(100)) {
    const claim = await rows.findOneAndUpdate(
      { ...due, _id: r._id, attemptCount: r.attemptCount },
      { $set: { status: 'sending', startedAtIso: ts }, $inc: { attemptCount: 1 }, $unset: { nextAttemptAtIso: '' } },
      { returnDocument: 'after' },
    );
    if (claim) await deliver(claim);
  }
  for await (const u of users
    .find(query, { projection: { userId: 1, deletedAtIso: 1 } })
    .sort({ deletedAtIso: 1, userId: 1 })
    .limit(100)) {
    const { userId, deletedAtIso } = u,
      _id = userId + ':' + deletedAtIso;
    const claim = {
      _id,
      userId,
      deletedAtIso,
      baseGroupId: null,
      status: 'sending',
      startedAtIso: ts,
      attemptCount: 1,
    };
    const prior = await rows.findOneAndUpdate(
      { _id },
      { $setOnInsert: claim },
      { upsert: true, returnDocument: 'before' },
    );
    if (!prior) await deliver(claim);
    else if (prior.status !== 'sending')
      await users.updateOne({ userId, deletedAtIso }, { $set: { deletionWarningFor: deletedAtIso } });
  }
  return sent;
}
