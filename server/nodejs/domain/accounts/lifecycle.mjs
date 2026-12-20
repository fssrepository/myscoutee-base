import { authorize } from '../access/policy.mjs';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { fail, text } from '../../common/bootstrap.mjs';
import { identify } from './session.mjs';
const callback = '/auth/facebook/data-deletion';

async function schedule(db, match, source) {
  const ts = new Date().toISOString();
  const fields = {
    status: 'D',
    profileStatus: 'deleted',
    deletedAtIso: ts,
    accountPurgePendingCounterTracked: true,
    previousProfileStatus: {
      $cond: [
        { $eq: ['$profileStatus', 'deleted'] },
        '$previousProfileStatus',
        { $ifNull: ['$profileStatus', 'public'] },
      ],
    },
  };
  const before = await db
    .collection('users')
    .findOneAndUpdate(match, [{ $set: fields }], { projection: { userId: 1, accountPurgePendingCounterTracked: 1 } });
  if (!before) return false;
  if (!before.accountPurgePendingCounterTracked) await adjustPending(db, 1, ts);
  const uid = before.userId;
  await db.collection('userSessionActions').insertOne({
    userId: uid,
    syncKey: randomUUID(),
    action: 'delete',
    metadata: source,
    createdDate: ts,
    createdUser: uid,
    updatedDate: ts,
    updatedUser: uid,
  });
  return true;
}

async function facebook(req) {
  const signed = req.body?.signed_request;
  if (typeof signed !== 'string') fail(400);
  const secret = process.env.FACEBOOK_APP_SECRET;
  if (!secret) fail(503);
  const parts = signed.trim().split('.');
  if (parts.length !== 2) fail(400);
  const [sig, payload] = parts,
    actual = Buffer.from(sig, 'base64url'),
    expected = createHmac('sha256', secret).update(payload).digest();
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail(400);
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch {
    fail(400);
  }
  if (
    !['', 'HMAC-SHA256'].includes(text(data, 'algorithm').toUpperCase()) ||
    !['string', 'number'].includes(typeof data?.user_id)
  )
    fail(400);
  const fid = String(data.user_id).trim();
  if (!fid) fail(400);
  await schedule(req.db, { facebookId: fid }, 'facebook-data-deletion');
  const code = 'FB' + createHash('sha256').update(fid).digest('hex').slice(0, 24).toUpperCase();
  const origin =
    (
      process.env.EMAIL_BASE_URL ??
      (process.env.SPRING_PROFILES_ACTIVE === 'prod' ? 'https://localhost' : 'http://localhost')
    ).trim() || 'https://myscoutee.com';
  return { url: origin.replace(/\/+$/, '') + '/api' + callback + '/status?code=' + code, confirmation_code: code };
}
export function lifecycle(app) {
  app.post(callback, facebook);
  app.get(callback + '/status', async (req, reply) => {
    const escapes = { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' };
    const code = text(req.query, 'code').replace(/[<>&"']/g, (c) => escapes[c]);
    return reply
      .type('text/html; charset=utf-8')
      .send(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>MyScoutee data deletion status</title><style>body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;background:#f6f7fb;color:#10233f;}main{max-width:720px;margin:48px auto;padding:32px;background:#fff;border:1px solid #d8e0ee;border-radius:12px;box-shadow:0 16px 40px rgba(16,35,63,.08);}h1{margin:0 0 12px;font-size:28px;line-height:1.15;}p{font-size:16px;line-height:1.6;color:#41516d;}strong{color:#10233f;}</style></head><body><main><h1>MyScoutee data deletion status</h1>' +
          (code != ''
            ? '<p>Confirmation code: <strong>' +
              code +
              '</strong></p><p>The deletion request has been received. If it matches an existing MyScoutee account, that account is scheduled for deletion through the same account deletion flow used in the app.</p>'
            : '<p>No confirmation code was provided. If you requested deletion through Meta/Facebook, use the status URL returned with the confirmation response.</p>') +
          '<p>Deleted accounts can be reactivated within 30 days. After that window, eligible account data is permanently purged or anonymized according to the privacy policy.</p></main></body></html>',
      );
  });
  app.post('/auth/me/delete', async (req) => {
    const { userId } = await identify(req);
    if (req.body?.userId && req.body.userId !== userId) fail(403);
    if (!req.demo) await authorize(req.db, 'user.profile.delete', userId, userId, userId);
    return { submitted: await schedule(req.db, { userId }, 'status:D'), message: null };
  });
}

export async function adjustPending(db, delta, ts) {
  await db.collection('notificationRuleConfigs').updateOne({ baseGroupId: null, ruleKey: 'account-purge' }, [
    {
      $set: {
        'runState.pendingCount': { $max: [0, { $add: [{ $ifNull: ['$runState.pendingCount', 0] }, delta] }] },
        'runState.pendingCountUnit': 'admin.jobs.table.affected',
        'runState.pendingCountUpdatedAtIso': ts,
      },
    },
  ]);
}
