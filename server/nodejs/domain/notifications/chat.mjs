import { createHash, randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { destination } from '../accounts/devices.mjs';
import { chatDate } from '../chat/preview.mjs';
import { firebaseEnabled } from '../platform/credentials.mjs';
import { text } from '../../common/bootstrap.mjs';
export function option(key, fallback, low = -2147483648, high = 2147483647, prefix = 'NOTIFICATIONS_OUTBOX_') {
  const raw = process.env[prefix + key];
  if (!/^[+-]?\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return n >= low && n <= high ? n : fallback;
}
export const parameter = (key, fallback, low, high) =>
  option(key, Math.min(high, Math.max(low, fallback)), low, high, 'MYSCOUTEE_NOTIFICATIONS_');

const digest = (s) => createHash('sha256').update(s).digest('hex');
export function presence(req, cid, command, ...args) {
  return roomPresence(req.server.redis, req.demo, cid, command, ...args);
}

export async function roomPresence(redis, demo, cid, command, ...args) {
  const key = 'activities:chat:presence:' + (demo ? 'demo:' : 'real:') + cid;
  if (command === 'leave') return redis.zRem(key, args.join(':'));
  const [seconds] = await redis.sendCommand(['TIME']);
  const tx = redis.multi().zRemRangeByScore(key, '-inf', Number(seconds));
  if (command === 'join') {
    const [, , ttl] = await tx.zAdd(key, { score: Number(seconds) + 90, value: args.join(':') }).expire(key, 100).exec();
    return ttl;
  }
  const [, sockets] = await tx.zRange(key, 0, -1).exec();
  const online = new Set(sockets.map(socket => socket.slice(0, -37)));
  return args.filter(id => !online.has(id));
}
export function* devices(user) {
  const loc = user.locationCoordinates;
  if (!Number.isFinite(loc?.latitude) || !Number.isFinite(loc?.longitude)) return;
  for (const d of user.devices || []) {
    if (d?.notificationsEnabled !== true) continue;
    let token = destination(d);
    if (token && text(d, 'platform') === 'ios-native') token = 'ios:' + token;
    if (token) yield [text(d, 'deviceId'), token];
  }
}
export function notificationBrand(brand) {
  return {
    productName: text(brand, 'productName'),
    productLogoUrl: text(brand, 'logoUrl'),
    productBrandingRevision: String(Math.max(0, brand.revision || 0)),
  };
}

export function huaweiCredentials() {
  const id = text(process.env, 'HUAWEI_PUSH_CLIENT_ID');
  const secret = text(process.env, 'HUAWEI_PUSH_CLIENT_SECRET');
  return /^\d+$/.test(id) && secret ? { id, secret } : null;
}

export function deliveryDevices(user, firebase, huawei) {
  return Object.fromEntries([...devices(user)]
    .filter(([id, token]) => id && (token.startsWith('hms:') ? huawei : firebase))
    .map(([id, token]) => [id, digest(token)]));
}
function queryString(values) {
  return new URLSearchParams(values).toString().replaceAll('*', '%2A').replaceAll('%7E', '~');
}
export async function notify(req, cid, copies, v) {
  const sender = text(v, 'senderId');
  if (text(v, 'senderGender').toLowerCase() === 'system') return;
  const members = new Set(copies.flatMap(c => [c.ownerUserId, ...(c.memberIds || [])])
    .filter(id => typeof id === 'string').map(id => id.trim()).filter(id => id && id !== sender));
  if (!members.size) return;
  const offline = await presence(req, cid, 'offline', ...members);
  if (!offline.length) return;
  const settings = await delivery(req, offline, undefined, sender);
  const ids = Object.keys(settings.snapshot);
  if (!ids.length) return;
  const { brand } = settings,
    db = req.db;
  const name = text(v, 'senderName'), mid = text(v, 'id'), ts = text(v, 'sentAtIso');
  const title = text(copies[0], 'title') || name || 'Chat';
  const content = text(v, 'text');
  const preview = content.length > 140 ? content.slice(0, 137).toWellFormed() + '...' : content;
  const body = preview ? (name ? name + ': ' + preview : preview) : (name ? name + ' sent a message.' : 'New chat message');
  const millis = chatDate(ts, true)?.time;
  const url = '/game?' + queryString({ chatId: cid, messageId: mid }),
    logo = brand.logoUrl || '',
    icon = text(v, 'senderImageUrl') || logo;
  const payload = {
    chatId: cid,
    messageId: mid,
    ...(settings.space ? { workspaceGroupId: settings.space } : {}),
    senderId: sender,
    senderName: name,
    chatTitle: title,
    text: content,
    ...(millis > 0 ? { timestampMillis: String(millis) } : {}),
    notification_title_key: 'notification.kind.chat-message.title',
    notification_message_key: 'notification.kind.chat-message.message',
    ...notificationBrand(brand),
    type: 'chat-message',
    title,
    body,
    url,
    tag: 'chat-' + cid,
    icon,
    badge: logo,
  };
  await store(db, settings, ids, sender, cid, new Date().toISOString(), payload);
}

export async function deliveryUsers(db, ids, sender, withDevices = true, session) {
  const projection = { userId: 1, accountUserId: 1, workspaceGroupId: 1, blockedUserIds: 1 };
  if (withDevices) Object.assign(projection, { devices: 1, locationCoordinates: 1 });
  const users = await db
    .collection('users')
    .find({ userId: { $in: sender ? [...ids, sender] : ids } }, { projection, session })
    .toArray();
  const blocked = (u) => (u?.blockedUserIds || []).filter((v) => typeof v === 'string').map((v) => v.trim());
  const hidden = new Set(blocked(users.find((u) => u.userId === sender)));
  const wanted = new Set(ids);
  return users.filter((u) => wanted.has(u.userId) && !hidden.has(u.userId) && !blocked(u).includes(sender));
}

async function delivery(req, ids, session, sender) {
  const db = req.db;
  const cfg = await db
    .collection('deploymentConfigurations')
    .findOne({ _id: 'deployment-configuration' }, { session, projection: { branding: 1, 'firebase.active': 1 } });
  const brand = cfg?.branding || {};
  const firebase = !req.demo && (cfg?.firebase?.active === true || firebaseEnabled());
  const huawei = !req.demo && !!huaweiCredentials();
  const enabled = firebase || huawei;
  const profiles =
    sender || enabled ? await deliveryUsers(db, ids, sender, enabled, session) : ids.map((userId) => ({ userId }));
  const spaces = new Set(profiles.map(u => text(u, 'workspaceGroupId')).filter(Boolean));
  const accounts = new Set(profiles.map((u) => text(u, 'accountUserId') || u.userId));
  const snapshot = Object.fromEntries([...accounts].map((id) => [id, {}]));
  if (enabled) {
    const missing = new Set(accounts);
    const add = (u) => {
      if (!missing.delete(u.userId)) return;
      snapshot[u.userId] = deliveryDevices(u, firebase, huawei);
    };
    profiles.forEach(add);
    if (missing.size) (await deliveryUsers(db, [...missing], sender, true, session)).forEach(add);
  }
  return { brand, snapshot, firebase, huawei, space: spaces.size === 1 ? [...spaces][0] : '' };
}

export async function notifyAccess(req, session, row, actor, peer) {
  const ids = [text(peer, 'accountUserId') || peer.userId];
  const settings = await delivery(req, ids, session);
  const { brand } = settings,
    logo = brand.logoUrl || '';
  const type = 'contact-chat-' + (row.status === 'pending' ? 'requested' : row.status);
  const key = 'notification.kind.' + type;
  const previous = row.version === 0 ? 'null' : String(row.version - 1);
  const token = 'contact-access:' + digest(row._id + '@' + previous);
  const space = text(peer, 'workspaceGroupId');
  const operation = 'operation:' + digest(space ? space + ':' + token : token);
  const payload = {
    type,
    entityType: 'contact',
    entityId: row._id,
    recipientScope: 'users',
    notification_title_key: key + '.title',
    notification_message_key: key + '.message',
    senderUserId: actor,
    contactUserId: actor,
    requestVersion: String(row.version),
    ...notificationBrand(brand),
    title: brand.productName || 'MyScoutee',
    body: key + '.message',
    url: '/game',
    icon: logo,
    badge: logo,
    tag: type + '-' + row._id,
    ...(space ? { workspaceGroupId: space } : {}),
  };
  await store(
    req.db,
    settings,
    ids,
    actor,
    row._id,
    row.decidedAtIso || row.requestedAtIso,
    payload,
    session,
    operation,
  );
}

async function mergePending(rows, collapseKey, threshold, ids, snapshot, sender, now) {
  const window = parameter('COLLAPSE_WINDOW_SECONDS', 300, 0, 86400);
  const old = await rows.findOne(
    { collapseKey, status: 'pending', createdDate: { $gte: new Date(Date.parse(now) - window * 1000).toISOString() } },
    { sort: { createdDate: 1 } },
  );
  if (!old) return null;
  const fields = {
    updatedDate: now, updatedUser: { $literal: sender }, nextRetryAt: old.nextRetryAt || now,
    pendingCounterTracked: true,
    recipientUserIds: { $setUnion: [{ $ifNull: ['$recipientUserIds', []] }, { $literal: ids }] },
  };
  if (old.firebaseDeliveryRequested != null) {
    // An empty saved device selection must survive later registrations.
    const extra = { ...snapshot };
    for (const id of old.recipientUserIds || []) delete extra[id];
    fields.firebaseDevices = { $mergeObjects: [{ $literal: extra }, { $ifNull: ['$firebaseDevices', {}] }] };
  }
  const stages = [{ $set: fields }];
  if (old.deliveryStrategy !== 'topic') stages.push({ $set: {
    deliveryStrategy: { $cond: [{ $gte: [{ $size: '$recipientUserIds' }, threshold] }, 'multicast', 'direct'] },
  } });
  return rows.findOneAndUpdate({ _id: old._id, status: 'pending' }, stages, { returnDocument: 'after' });
}

async function store(db, { snapshot, firebase, huawei }, ids, sender, cid, ts, payload, session, operation) {
  if (payload.workspaceGroupId) {
    const query = queryString({ workspaceGroupId: payload.workspaceGroupId });
    payload.url += (payload.url.includes('?') ? '&' : '?') + query;
  }
  const { title, body, url, icon, badge: logo, entityType = 'chat' } = payload;
  const hash = digest(
    Object.keys(payload)
      .sort()
      .map((k) => k + '=' + payload[k])
      .join('\n'),
  );
  const common = { payload, title, createdDate: ts, updatedDate: ts, createdUser: sender, updatedUser: sender };
  const rows = db.collection('notificationOutbox');
  const threshold = parameter('MULTICAST_THRESHOLD', 3, 1, 1000);
  const collapseKey = operation || 'chat-message:chat:' + cid + ':chat-members:' + hash;
  const merged = operation ? null : await mergePending(rows, collapseKey, threshold, ids, snapshot, sender, ts);
  const _id = merged?._id ?? operation ?? new ObjectId();
  const syncKey = merged ? merged.syncKey || String(_id) : operation || randomUUID();
  if (!merged) {
    await rows.insertOne({
      ...common,
      _id,
      syncKey,
      notificationType: payload.type,
      entityType,
      entityId: cid,
      recipientScope: payload.recipientScope || 'chat-members',
      recipientUserIds: ids,
      deliveryStrategy: ids.length >= threshold ? 'multicast' : 'direct',
      firebaseDevices: snapshot,
      firebaseDeliveryRequested: firebase || huawei,
      body,
      clickUrl: url,
      iconUrl: icon,
      badgeUrl: logo,
      tag: payload.tag,
      payloadHash: hash,
      collapseKey,
      status: 'pending',
      pendingCounterTracked: true,
      retryCount: 0,
      nextRetryAt: ts,
      tokenSuccessCount: 0,
      tokenFailureCount: 0,
    }, { session });
  }
  const result = await db.collection('userNotifications').bulkWrite(
    ids.map((uid) => ({
      updateOne: {
        filter: { syncKey: syncKey + ':' + uid },
        update: {
          $setOnInsert: {
            ...common,
            outboxId: String(_id),
            recipientUserId: uid,
            kind: payload.type,
            category: 'chat',
            message: body,
            sourceType: entityType,
            sourceId: cid,
            actionPath: url,
            senderUserId: sender,
            revision: 1,
            occurrenceCount: 1,
          },
        },
        upsert: true,
      },
    })),
    { session, ordered: false },
  );
  const added = merged ? Object.keys(result.upsertedIds).map(index => ids[index]) : ids;
  if (added.length) await db
    .collection('users')
    .updateMany({ userId: { $in: added } }, { $inc: { 'activities.notifications': 1 } }, { session });
}
