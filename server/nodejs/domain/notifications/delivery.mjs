import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Firebase } from '../platform/firebase.mjs';
import { unseal } from '../platform/credentials.mjs';
import { prod, text } from '../../common/bootstrap.mjs';
import { removeRejectedDevice } from '../accounts/devices.mjs';
import { devices, deliveryUsers, huaweiCredentials, roomPresence } from './chat.mjs';
function option(key, fallback, low = -2147483648, high = 2147483647, prefix = 'NOTIFICATIONS_OUTBOX_') {
  const raw = process.env[prefix + key];
  if (!/^[+-]?\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return n >= low && n <= high ? n : fallback;
}
const parameter = (key, fallback, low, high) =>
  option(key, Math.min(high, Math.max(low, fallback)), low, high, 'MYSCOUTEE_NOTIFICATIONS_');
const stamp = (ms) => new Date(ms).toISOString();
async function messaging(db) {
  const cfg = await db
    .collection('deploymentConfigurations')
    .findOne({ _id: 'deployment-configuration' }, { projection: { firebase: 1 } });
  const f = cfg?.firebase;
  if (f?.active)
    return new Firebase(f.projectId, await unseal('firebase-messaging-credential', f.messagingCredentialEnvelope));
  if ((process.env.FIREBASE_ENABLED ?? String(prod)) !== 'true') throw Error('Messaging is disabled');
  const raw = await readFile(
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
      (prod ? '/run/secrets/firebase-service-account.json' : '../../secrets/firebase-service-account.json'),
    'utf8',
  );
  return new Firebase(JSON.parse(raw).project_id, raw);
}
let grant;
async function huaweiPost(url, body, access) {
  const response = await fetch(url, {
    method: 'POST',
    headers: access ? { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' } : {},
    body, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (response.status === 401 && grant?.token === access) grant = undefined;
  if (response.status !== 200) throw Error('Huawei rejected delivery');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > 1048576) throw Error('Invalid Huawei response');
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function huawei(token, item) {
  const credentials = huaweiCredentials();
  if (!credentials) throw Error('Huawei unavailable');
  const { id, secret } = credentials;
  const now = Date.now();
  if (grant?.id !== id || grant.secret !== secret || now >= grant.renew) {
    const auth = await huaweiPost('https://oauth-login.cloud.huawei.com/oauth2/v3/token',
      new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret }));
    const lifetime = auth.expires_in;
    if (typeof auth.access_token !== 'string' || !auth.access_token.trim() || /\p{Cc}/u.test(auth.access_token) ||
        !['number', 'string'].includes(typeof lifetime) || !/^\d+$/.test(lifetime) || lifetime < 1 || lifetime > 2147483647)
      throw Error('Invalid Huawei grant');
    grant = { id, secret, token: auth.access_token, renew: now + Math.max(0, lifetime - 60) * 1000 };
  }
  const access = grant.token;
  const payload = {
    validate_only: false,
    message: {
      token: [token],
      android: {
        notification: { title: item.title, body: item.body, click_action: { type: 3 }, foreground_show: false },
      },
    },
  };
  const { code, msg } = await huaweiPost('https://push-api.cloud.huawei.com/v1/' + id + '/messages:send',
    JSON.stringify(payload), access);
  if (code === '80000000') return true;
  if (code === '80300007') return false;
  if (code === '80200001' && grant?.token === access) grant = undefined;
  if (code === '80100000') {
    const report = JSON.parse(msg);
    if (report.failure === 1 && report.success === 0 && Array.isArray(report.illegal_tokens) &&
        report.illegal_tokens.length && report.illegal_tokens.every(value => value === token)) return false;
  }
  throw Error('Huawei rejected delivery');
}
export function pushPayload(item) {
  const data = Object.fromEntries(Object.entries(item.payload ?? {}).filter(([, v]) => typeof v === 'string'));
  const kind = text(item, 'notificationType');
  const logo = text(data, 'productLogoUrl') || text(data, 'product_logo_url');
  const image = (key) => {
    const value = text(item, key + 'Url') || text(data, key);
    return !value || /^\/?assets\/logo\/heart\.(png|webp)$/i.test(value) ? logo : value;
  };
  const title = text(item, 'title') || text(data, 'title') || text(data, 'productName') || text(data, 'product_name');
  const body = text(item, 'body') || text(data, 'body') || 'You have a new notification.';
  const url = text(item, 'clickUrl') || text(data, 'url') || '/game';
  const tag = text(item, 'tag') || text(data, 'tag') || kind;
  const icon = image('icon'), badge = image('badge');
  delete data.icon;
  delete data.badge;
  const fields = { type: kind, title, body: text(item, 'body'), url, tag, icon, badge };
  for (const [k, v] of Object.entries(fields)) if (v) data[k] = v;
  const webpush = {
    data,
    headers: { Urgency: /chat|invite|asset-review/.test(kind) ? 'high' : 'normal' },
    fcm_options: { link: url },
    notification: { title, body, icon, badge, tag, timestamp: Date.now() },
  };
  return { data, webpush };
}
export function appleAlert({ data, webpush }, token) {
  const { title, body } = webpush.notification;
  return {
    token, data,
    apns: {
      headers: { 'apns-push-type': 'alert', 'apns-priority': '10' },
      payload: { aps: { alert: { title, body }, sound: 'default' } },
    },
  };
}
async function dispatch(db, item, claim, redis) {
  const message = pushPayload(item);
  const { data, webpush } = message;
  const topic = item.topicName?.trim();
  if (item.deliveryStrategy === 'topic' && topic) {
    await (await messaging(db)).send({ topic: topic.replace(/^\/topics\//, ''), ...message });
    return [1, 0];
  }
  const snapshot = item.firebaseDevices ?? (item.firebaseDeliveryRequested == null ? null : {});
  let ids = snapshot
    ? Object.keys(snapshot).filter(id => Object.keys(snapshot[id] ?? {}).length)
    : [...new Set((item.recipientUserIds || []).filter(id => typeof id === 'string').map(id => id.trim()).filter(Boolean))];
  if (!snapshot && item.notificationType === 'chat-message' && ids.length) {
    const room = item.entityId?.trim() || data.chatId?.trim();
    if (room && redis) ids = await roomPresence(redis, false, room, 'offline', ...ids);
  }
  const done = new Set(item.completedPushHashes || []);
  let success = item.tokenSuccessCount || 0,
    failure = item.tokenFailureCount || 0,
    fcm;
  if (!ids.length) return [success, failure];
  if ((success || failure) && !done.size) throw Error('Missing delivery checkpoint');
  const failed = new Map();
  const users = db.collection('users');
  const sender = data.senderUserId || data.actorUserId || item.createdUser;
  for (const u of await deliveryUsers(db, ids, sender)) {
    for (const [device, addr] of devices(u)) {
      const key = createHash('sha256').update(addr).digest('hex');
      if (done.has(key) || (snapshot ? snapshot[u.userId]?.[device] !== key : /^(hms|ios):/.test(addr))) continue;
      const token = addr.replace(/^(hms|ios):/, '');
      let accepted = true, invalid = false;
      const provider = addr.startsWith('hms:') ? 'hms' : addr.startsWith('ios:') ? 'ios' : 'firebase';
      if (failed.has(provider)) continue;
      try {
        if (provider === 'hms') {
          accepted = await huawei(token, webpush.notification);
          invalid = !accepted;
        } else {
          fcm ??= await messaging(db);
          const payload = provider === 'ios' ? appleAlert(message, token) : { token, ...message };
          try {
            await fcm.send(payload);
          } catch (e) {
            if (!e.deliveryCode) throw e;
            accepted = false;
            invalid = ['UNREGISTERED', 'INVALID_ARGUMENT'].includes(e.deliveryCode);
          }
        }
      } catch (error) {
        failed.set(provider, error);
        continue;
      }
      if (accepted) success++;
      else failure++;
      done.add(key);
      const result = await db.collection('notificationOutbox').updateOne(claim, {
        $addToSet: { completedPushHashes: key },
        $set: { tokenSuccessCount: success, tokenFailureCount: failure },
      });
      if (!result.matchedCount) throw Error('Delivery lease changed');
      if (invalid) await removeRejectedDevice(users, u.userId, device, addr);
    }
  }
  if (failed.size) throw failed.values().next().value;
  return [success, failure];
}
export async function deliver(db, demo, at, redis) {
  const rows = db.collection('notificationOutbox'),
    ts = stamp(at);
  await rows.updateMany(
    { baseGroupId: null, status: 'running', lockedUntil: { $lte: ts } },
    { $set: { status: 'pending' }, $unset: { lockedUntil: '' } },
  );
  const due = {
    baseGroupId: null,
    status: 'pending',
    $and: ['nextRetryAt', 'lockedUntil'].map((k) => ({ $or: [{ [k]: null }, { [k]: { $lte: ts } }] })),
  };
  const hour = at.getHours(),
    start = parameter('FIREBASE_WINDOW_START_HOUR', option('DELIVERY_WINDOW_START_HOUR', 0, 0, 24), 0, 23),
    end = parameter('FIREBASE_WINDOW_END_HOUR', option('DELIVERY_WINDOW_END_HOUR', 24, 0, 24), 0, 24);
  if (!(start < end ? hour >= start && hour < end : hour >= start || hour < end)) due.firebaseDeliveryRequested = false;
  let count = 0;
  for await (const row of rows
    .find(due, { projection: { _id: 1 } })
    .sort({ createdDate: 1 })
    .limit(Math.min(500, Math.max(1, option('BATCH_SIZE', 50))))) {
    if (row._id == null || row._id === '') continue;
    const lock = {
      status: 'running',
      startedDate: ts,
      updatedDate: ts,
      lockedUntil: stamp(Date.now() + Math.max(1000, option('LEASE_MS', 300000))),
    };
    const item = await rows.findOneAndUpdate({ ...due, _id: row._id }, { $set: lock }, { returnDocument: 'after' });
    if (!item) continue;
    const claim = { _id: row._id, status: 'running', lockedUntil: lock.lockedUntil };
    const fields = { pendingCounterTracked: false },
      unset = { lockedUntil: '' };
    try {
      const [ok, bad] = demo || item.firebaseDeliveryRequested === false ? [0, 0] : await dispatch(db, item, claim, redis);
      Object.assign(fields, {
        status: 'sent',
        sentDate: stamp(Date.now()),
        tokenSuccessCount: ok,
        tokenFailureCount: bad,
      });
      Object.assign(unset, { lastError: '', completedPushHashes: '' });
    } catch {
      const n = (item.retryCount || 0) + 1;
      Object.assign(fields, { status: 'failed', retryCount: n, nextRetryAt: null, lastError: 'Push delivery failed.' });
      if (n < parameter('MAX_RETRIES', Math.max(1, option('MAX_RETRIES', 5)), 0, 20)) {
        const seconds = parameter('INITIAL_BACKOFF_SECONDS', Math.trunc(option('RETRY_BASE_MS', 60000) / 1000), 1, 86400);
        const nextRetryAt = stamp(
          Date.now() + seconds * 1000 * 2 ** Math.min(n - 1, 8),
        );
        Object.assign(fields, { status: 'pending', nextRetryAt, pendingCounterTracked: !!item.pendingCounterTracked });
      }
    }
    fields.updatedDate = stamp(Date.now());
    await rows.updateOne(claim, { $set: fields, $unset: unset });
    count++;
  }
  return count;
}
