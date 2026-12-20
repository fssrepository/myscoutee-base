import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ObjectId } from 'mongodb';
import { load } from '../localization/bundle.mjs';
import { text } from '../../common/bootstrap.mjs';
const lua = readFileSync(new URL('../../../resources/chat/presence.lua', import.meta.url), 'utf8');
const digest = (s) => createHash('sha256').update(s).digest('hex');
export function presence(req, cid, command, ...args) {
  return req.server.redis.eval(lua, {
    keys: ['activities:chat:presence:' + (req.demo ? 'demo:' : 'real:') + cid],
    arguments: [command, ...args],
  });
}
export function* devices(user) {
  const loc = user.locationCoordinates;
  if (!Number.isFinite(loc?.latitude) || !Number.isFinite(loc?.longitude)) return;
  for (const d of user.devices || []) {
    if (d.notificationsEnabled !== true) continue;
    let token = text(d, 'firebaseToken');
    if (text(d, 'huaweiToken')) token = 'hms:' + text(d, 'huaweiToken');
    else if (token && d.platform === 'ios-native') token = 'ios:' + token;
    if (token) yield [text(d, 'deviceId'), token];
  }
}
export async function notify(req, cid, copies, v) {
  const sender = v.senderId,
    members = new Set(copies.flatMap((c) => [c.ownerUserId, ...(c.memberIds || [])]).filter((u) => u && u !== sender));
  if (!members.size || v.senderGender === 'system') return;
  const ids = await presence(req, cid, 'offline', ...members);
  if (!ids.length) return;
  const db = req.db;
  const cfg = await db
    .collection('deploymentConfigurations')
    .findOne({ _id: 'deployment-configuration' }, { projection: { branding: 1, 'firebase.active': 1 } });
  const brand = cfg?.branding || {};
  const firebase = !req.demo && (cfg?.firebase?.active === true || process.env.FIREBASE_ENABLED === 'true');
  const huawei =
    !req.demo && /^\d+$/.test(process.env.HUAWEI_PUSH_CLIENT_ID) && !!process.env.HUAWEI_PUSH_CLIENT_SECRET;
  const snapshot = Object.fromEntries(ids.map((id) => [id, {}]));
  if (firebase || huawei) {
    for await (const u of db
      .collection('users')
      .find({ userId: { $in: ids } }, { projection: { userId: 1, devices: 1, locationCoordinates: 1 } })) {
      snapshot[u.userId] = Object.fromEntries(
        [...devices(u)]
          .filter(([, token]) => (token.startsWith('hms:') ? huawei : firebase))
          .map(([id, t]) => [id, digest(t)]),
      );
    }
  }
  const name = v.senderName,
    mid = v.id,
    ts = v.sentAtIso;
  let title = text(copies[0], 'title') || name,
    content = v.text;
  if (!title || !content) {
    const { data } = await load(db, 'en');
    title ||= data['notification.source.chat'];
    content ||= data['chat.message'];
  }
  const body =
    (name ? name + ': ' : '') + (content.length > 140 ? content.slice(0, 137).toWellFormed() + '...' : content);
  const url = '/game?' + new URLSearchParams({ chatId: cid, messageId: mid }),
    logo = brand.logoUrl || '',
    icon = v.senderImageUrl || logo;
  const payload = {
    chatId: cid,
    messageId: mid,
    senderId: sender,
    senderName: name,
    chatTitle: title,
    text: v.text,
    timestampMillis: String(Date.parse(ts)),
    notification_title_key: 'notification.kind.chat-message.title',
    notification_message_key: 'notification.kind.chat-message.message',
    productName: brand.productName || '',
    productLogoUrl: logo,
    productBrandingRevision: String(brand.revision || 0),
    type: 'chat-message',
    title,
    body,
    url,
    tag: 'chat-' + cid,
    icon,
    badge: logo,
  };
  const hash = digest(
    Object.keys(payload)
      .sort()
      .map((k) => k + '=' + payload[k])
      .join('\n'),
  );
  const common = { payload, title, createdDate: ts, updatedDate: ts, createdUser: sender, updatedUser: sender },
    _id = new ObjectId(),
    syncKey = randomUUID();
  await db.collection('notificationOutbox').insertOne({
    ...common,
    _id,
    syncKey,
    notificationType: 'chat-message',
    entityType: 'chat',
    entityId: cid,
    recipientScope: 'chat-members',
    recipientUserIds: ids,
    deliveryStrategy: ids.length >= 3 ? 'multicast' : 'direct',
    firebaseDevices: snapshot,
    firebaseDeliveryRequested: firebase || huawei,
    body,
    clickUrl: url,
    iconUrl: icon,
    badgeUrl: logo,
    tag: 'chat-' + cid,
    payloadHash: hash,
    collapseKey: 'chat-message:chat:' + cid + ':chat-members:' + hash,
    status: 'pending',
    pendingCounterTracked: true,
    retryCount: 0,
    nextRetryAt: ts,
    tokenSuccessCount: 0,
    tokenFailureCount: 0,
  });
  await db.collection('userNotifications').bulkWrite(
    ids.map((uid) => ({
      updateOne: {
        filter: { syncKey: syncKey + ':' + uid },
        update: {
          $setOnInsert: {
            ...common,
            outboxId: String(_id),
            recipientUserId: uid,
            kind: 'chat-message',
            category: 'chat',
            message: body,
            sourceType: 'chat',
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
    { ordered: false },
  );
  await db.collection('users').updateMany({ userId: { $in: ids } }, { $inc: { 'activities.notifications': 1 } });
}
