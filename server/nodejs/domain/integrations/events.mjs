import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fail } from '../../common/bootstrap.mjs';
import { unseal, seal } from '../platform/credentials.mjs';
import { active, mode, digest, endpoint } from './settings.mjs';
import { connection } from './oauth.mjs';
import { address, secretKey, send } from './callback.mjs';

const read = (file) =>
  JSON.parse(readFileSync(new URL('../../../resources/integrations/' + file + '.json', import.meta.url)));
const catalog = read('operator.attention'),
  errors = read('event-errors');
const queue = { protocol: 'mcp-events', status: { $in: ['PENDING', 'RETRY', 'SENDING'] } };
const iso = (ms) => new Date(ms).toISOString();
function error(key, reason) {
  const [code, message] = errors[key];
  return { error: { code, message, data: { [code === -32013 ? 'limit' : 'reason']: reason } } };
}
export async function full(db, uid, extra = 0) {
  for (const [limit, filter] of [
    [10000, {}],
    [1000, { ownerUserId: uid }],
  ]) {
    if (
      (await db.collection('integrationWebhookDeliveries').countDocuments({ ...queue, ...filter }, { limit })) +
        extra >=
      limit
    )
      return true;
  }
  return false;
}
async function allowed(db, s) {
  const { origin } = await endpoint(db);
  const grant = await db.collection('mcpAuthorizations').findOne({
    _id: s.grantId,
    ownerUserId: s.ownerUserId,
    tokenId: s.tokenId,
    clientId: s.clientId,
    kind: 'grant',
    resource: origin + '/mcp/private',
    revoked: { $ne: true },
    expiresAt: { $gt: new Date() },
  });
  if (!(await connection(db, grant))) return false;
  const u = await db.collection('users').findOne({ userId: s.ownerUserId });
  return active(u) && u.operator === true && !u.workspaceGroupId && mode(u, s.tokenId, true) === 'full';
}
export async function events(req, user, access, grant) {
  if (!grant) fail(403);
  const can = access === 'full' && user.operator === true;
  if (req.method === 'GET') return { result: { events: can ? [catalog] : [] } };
  const add = req.routeOptions.url.endsWith('/subscribe');
  if (add && access !== 'full') return error('denied', 'access_denied');
  const q = req.body;
  if (!q || typeof q !== 'object' || Array.isArray(q) || Buffer.byteLength(JSON.stringify(q)) > 65536) fail(400);
  const d = q.delivery,
    args = q.arguments;
  if (
    q.name !== catalog.name ||
    d?.mode !== 'webhook' ||
    !args ||
    Object.keys(args).length !== 1 ||
    typeof args.resourceId !== 'string' ||
    !args.resourceId ||
    args.resourceId.trim() !== args.resourceId ||
    args.resourceId.length > 200
  )
    return error('invalid', 'invalid_arguments');
  try {
    address(d.url);
  } catch {
    return error('invalid', 'invalid_callback_url');
  }
  if (add)
    try {
      secretKey(d.secret);
    } catch {
      return error('invalid', 'invalid_signing_secret');
    }
  if (q.cursor != null) return error('invalid', 'replay_not_supported');
  const db = req.db,
    uid = user.userId,
    { tokenId, clientId } = grant;
  const sid =
    'sub_' + digest([uid, tokenId, clientId, d.url, q.name, args.resourceId].map((v) => v.length + ':' + v).join(''));
  const rows = db.collection('mcpEventSubscriptions'),
    old = await rows.findOne({ _id: sid });
  const where = { _id: sid, version: old?.version ?? null };
  if (!add) {
    if (old) {
      const fields = { enabled: false, generation: randomUUID(), deleteAfter: new Date(Date.now() + 604800000) };
      if (
        !(
          await rows.updateOne(where, {
            $set: fields,
            $inc: { version: 1 },
            $unset: { secret: '', previousSecret: '', verifiedUntil: '' },
          })
        ).matchedCount
      )
        return error('conflict', 'conflict');
    }
    return { result: {} };
  }
  if (!can || args.resourceId !== 'node') return error('denied', 'access_denied');
  if (await full(db, uid)) return error('queue', 'pending_deliveries');
  const ttl = q.ttlMs ?? 86400000;
  if (!Number.isSafeInteger(ttl) || ttl < 1) return error('invalid', 'invalid_ttl');
  const live = old?.enabled && old.expiresAt > new Date();
  const limited = async () =>
    !live &&
    (await rows.countDocuments({ ownerUserId: uid, enabled: true, expiresAt: { $gt: new Date() } }, { limit: 100 })) >=
      100;
  if (await limited()) return error('limit', 'subscriptions');
  const filter = {
    ownerUserId: uid,
    tokenId,
    clientId,
    callbackUrl: d.url,
    secretHash: digest(d.secret),
    enabled: true,
  };
  const row = {
    ...filter,
    _id: sid,
    grantId: grant._id,
    name: catalog.name,
    resourceId: 'node',
    truncated: false,
    secret: await seal('mcp-events/' + sid, d.secret),
    version: (old?.version ?? -1) + 1,
  };
  const cached = await rows.findOne({ ...filter, verifiedUntil: { $gt: new Date() } });
  if (cached) row.verifiedUntil = cached.verifiedUntil;
  else {
    const gate = 'mcp:verify:' + Math.floor(Date.now() / 1000);
    if ((await req.server.redis.incr(gate)) > 4) return error('throttle', 'callback_rate');
    await req.server.redis.expire(gate, 2);
    const challenge = randomUUID() + randomUUID();
    try {
      const [code, raw] = await send(
        d.url,
        sid,
        'msg_verification_' + randomUUID(),
        [d.secret],
        JSON.stringify({ type: 'verification', challenge }),
      );
      if (code < 200 || code >= 300 || !timingSafeEqual(Buffer.from(JSON.parse(raw).challenge), Buffer.from(challenge)))
        throw Error();
    } catch (e) {
      return e.name === 'TimeoutError' ? error('timeout', 'timeout') : error('callback', 'challenge_failed');
    }
    row.verifiedUntil = new Date(Date.now() + 300000);
  }
  if (!(await allowed(db, row))) return error('denied', 'access_denied');
  if (await limited()) return error('limit', 'subscriptions');
  row.generation = live && old.grantId === grant._id ? old.generation : randomUUID();
  if (old?.secret && old.secretHash !== row.secretHash)
    Object.assign(row, { previousSecret: old.secret, previousSecretUntil: new Date(Date.now() + 120000) });
  else if (old?.previousSecret && old.previousSecretUntil > new Date())
    Object.assign(row, { previousSecret: old.previousSecret, previousSecretUntil: old.previousSecretUntil });
  row.expiresAt = new Date(Date.now() + Math.min(ttl, 86400000));
  row.deleteAfter = new Date(+row.expiresAt + 604800000);
  try {
    if (old) {
      if (!(await rows.replaceOne(where, row)).matchedCount) return error('conflict', 'conflict');
    } else await rows.insertOne(row);
  } catch (e) {
    if (e.code === 11000) return error('conflict', 'conflict');
    throw e;
  }
  return { result: { id: sid, refreshBefore: row.expiresAt.toISOString(), cursor: null, truncated: !!old?.truncated } };
}
export async function enqueue(db, user, key) {
  const uid = user.userId,
    now = new Date(),
    ts = now.toISOString(),
    rows = db.collection('mcpEventSubscriptions');
  const subs = await rows
    .find(
      { ownerUserId: uid, name: catalog.name, resourceId: 'node', enabled: true, expiresAt: { $gt: now } },
      { projection: { generation: 1, tokenId: 1 } },
    )
    .toArray();
  if (!subs.length) return;
  if (await full(db, uid, subs.length)) {
    await rows.updateMany(
      { _id: { $in: subs.map((s) => s._id) } },
      { $set: { truncated: true }, $inc: { version: 1 } },
    );
    return;
  }
  for (const sub of subs) {
    if (mode(user, sub.tokenId, true) !== 'full') continue;
    const id = 'evt_' + digest(sub._id + ':' + sub.generation + ':' + key);
    const payloadJson = JSON.stringify({
      eventId: id,
      name: catalog.name,
      timestamp: ts,
      data: { resourceId: 'node', kind: 'release-available' },
      cursor: null,
    });
    const item = {
      subscriptionId: sub._id,
      ownerUserId: uid,
      eventType: catalog.name,
      resourceType: 'operator',
      resourceExternalId: 'node',
      protocol: 'mcp-events',
      subscriptionGeneration: sub.generation,
      payloadJson,
      status: 'PENDING',
      attemptCount: 0,
      createdAtIso: ts,
      nextAttemptAtIso: ts,
      deleteAfter: new Date(+now + 604800000),
    };
    await db
      .collection('integrationWebhookDeliveries')
      .updateOne({ _id: id }, { $setOnInsert: item }, { upsert: true });
  }
}
export async function webhooks(db, demo, at) {
  const rows = db.collection('integrationWebhookDeliveries'),
    due = { ...queue, nextAttemptAtIso: { $lte: iso(at) } };
  let count = 0;
  for await (const item of rows.find(due).sort({ nextAttemptAtIso: 1 }).limit(4)) {
    const _id = item._id,
      lease = { status: 'SENDING', nextAttemptAtIso: iso(Date.now() + 60000) };
    if (!(await rows.updateOne({ ...due, _id, status: item.status }, { $set: lease })).matchedCount) continue;
    let code = 410;
    try {
      const sub = await db.collection('mcpEventSubscriptions').findOne({
        _id: item.subscriptionId,
        ownerUserId: item.ownerUserId,
        generation: item.subscriptionGeneration,
        resourceId: 'node',
        name: catalog.name,
        enabled: true,
        expiresAt: { $gt: new Date() },
      });
      if (sub && item.eventType === sub.name && item.resourceExternalId === 'node' && (await allowed(db, sub))) {
        const purpose = 'mcp-events/' + sub._id,
          keys = [await unseal(purpose, sub.secret)];
        if (sub.previousSecret && sub.previousSecretUntil > new Date())
          keys.push(await unseal(purpose, sub.previousSecret));
        [code] = await send(sub.callbackUrl, sub._id, _id, keys, item.payloadJson);
      }
    } catch {
      code = 0;
    }
    let changed = { status: 'SENT', sentAtIso: iso(Date.now()), lastError: '' };
    if (code < 200 || code >= 300) {
      const final = code >= 400 && code < 500 && code !== 429,
        n = Number(item.attemptCount || 0) + (final ? 0 : 1);
      changed = {
        status: final || n >= 3 ? 'FAILED' : 'RETRY',
        attemptCount: n,
        lastError: code ? 'http_' + code : 'IOException',
      };
      if (changed.status === 'RETRY') changed.nextAttemptAtIso = iso(Date.now() + (n === 1 ? 5000 : 30000));
    }
    await rows.updateOne({ _id, ...lease }, { $set: changed });
    count++;
  }
  return count;
}
