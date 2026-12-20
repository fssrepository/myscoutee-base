import { notify } from '../notifications/chat.mjs';
import { authorize, chatActions } from '../access/policy.mjs';
import { nameUUID } from '../../common/bootstrap.mjs';
import { randomUUID } from 'node:crypto';
import { fail, text, strings } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import { unread } from '../notifications/inbox.mjs';
import { approvedPair, avatar, bounds, fetch, page, profiles, requireChat } from './chats.mjs';

export const stream = 'activities:chat:messages';
const order = { sentAtIso: -1, id: -1 };
export async function publish(req, event) {
  await req.server.redis.sendCommand([
    'XADD',
    stream,
    'MINID',
    '~',
    String(Date.now() - 2592000000) + '-0',
    '*',
    'payload',
    JSON.stringify(event),
    'demo',
    String(req.demo),
  ]);
}
function icon(a, people) {
  const id = text(a, 'id'),
    user = people.get(id);
  const deleted = id && (!user || user.status === 'D' || user.profileStatus === 'deleted');
  return {
    id,
    initials: deleted ? 'DU' : text(a, 'initials'),
    gender: deleted ? 'deleted' : text(a, 'gender') || 'man',
    imageUrl: deleted ? '' : user?.images?.[0] || '',
  };
}
async function project(db, rows, uid) {
  const people = await profiles(
    db,
    rows.flatMap((r) => [r.senderAvatar, ...(r.readBy || [])].map((a) => a?.id)),
  );
  return rows.map((r) => {
    const sender = icon(r.senderAvatar, people),
      content = r.deletedAtIso ? {} : r;
    return {
      ...strings(r, 'id clientId sentAtIso deletedAtIso deletedByUserId deletedByName'),
      ...strings(content, 'text editedAtIso pinnedAtIso pinnedByUserId'),
      senderId: sender.id,
      senderName: sender.gender === 'deleted' ? 'Deleted user' : text(r, 'sender'),
      senderInitials: sender.initials,
      senderGender: sender.gender,
      senderImageUrl: sender.imageUrl,
      mine: sender.id === uid,
      readBy: (content.readBy || []).map((a) => icon(a, people)),
      replyTo: content.replyTo || null,
      reactions: content.reactions || [],
      attachments: content.attachments || [],
    };
  });
}
function increments(chat, delta) {
  const inc = { 'activities.chats': delta, 'activities.chat.all': delta };
  if (chat.channelType === 'contact') inc['activities.chat.contacts'] = delta;
  else if (['appSupport', 'supportCase'].includes(chat.channelType)) inc['activities.chat.appSupport'] = delta;
  return inc;
}
export async function mark(req, user, chat, rows, whole, target = '') {
  const db = req.db,
    userId = user.userId,
    chatId = chat.id,
    reader = avatar(user),
    ts = new Date().toISOString();
  const messageIds = rows
    .filter(
      (r) =>
        (!target || target === r.id) &&
        !r.deletedAtIso &&
        r.senderAvatar?.id !== userId &&
        !r.messageReadByUserIds?.includes(userId),
    )
    .map((r) => r.id);
  if (!messageIds.length && !whole) return null;
  const match = {
    chatId,
    'senderAvatar.id': { $ne: userId },
    messageReadByUserIds: { $ne: userId },
    deletedAtIso: { $in: [null, ''] },
  };
  const alerts = {
    recipientUserId: userId,
    kind: 'chat-message',
    sourceType: 'chat',
    sourceId: chatId,
    readAtIso: null,
  };
  if (!whole) match.id = alerts['payload.messageId'] = { $in: messageIds };
  const seen = await db
    .collection('chatMessages')
    .updateMany(match, { $addToSet: { readBy: reader, messageReadByUserIds: userId } });
  const changed = await db.collection('userNotifications').updateMany(alerts, [
    {
      $set: {
        readAtIso: ts,
        updatedDate: ts,
        updatedUser: { $literal: userId },
        revision: { $add: [{ $ifNull: ['$revision', 1] }, 1] },
      },
    },
  ]);
  const counts = changed.modifiedCount ? { 'activities.notifications': -changed.modifiedCount } : {};
  const remaining = whole ? 0 : { $max: [0, { $subtract: ['$unread', seen.modifiedCount] }] };
  const prev = await db
    .collection('chats')
    .findOneAndUpdate({ ownerUserId: userId, id: chatId, unread: { $gt: 0 } }, [
      { $set: { unread: remaining, revision: { $add: [{ $max: [1, '$revision'] }, 1] } } },
    ]);
  const left = !prev || whole ? 0 : Math.max(0, prev.unread - seen.modifiedCount);
  if (prev) Object.assign(counts, increments(chat, left - prev.unread));
  if (Object.keys(counts).length) await db.collection('users').updateOne({ userId }, { $inc: counts });
  if (!seen.modifiedCount && !prev) return null;
  const selected = new Set(messageIds);
  for (const r of rows) if (selected.has(r.id)) (r.readBy ??= []).push(reader);
  const image = user.images?.[0] || '';
  if (messageIds.length)
    await publish(req, {
      type: 'read',
      chatId,
      senderId: userId,
      senderInitials: reader.initials,
      senderGender: reader.gender,
      senderImageUrl: image,
      messageIds,
      readAtIso: ts,
      unread: left,
    });
  return {
    userId,
    userInitials: reader.initials,
    userGender: reader.gender,
    userImageUrl: image,
    messageIds,
    readAtIso: ts,
    unread: left,
  };
}
export async function history(req, user, chatId, q, reading = false) {
  const { viewer } = await requireChat(req.db, user, chatId);
  const [offset, size] = bounds(q, 20);
  let start = offset;
  const target = text(q, 'targetMessageId'),
    collection = req.db.collection('chatMessages');
  if (target) {
    const row = await collection.findOne({ chatId, id: target }, { projection: { sentAtIso: 1 } });
    if (!row) fail(404);
    if (!q.cursor) {
      const newer = await collection.countDocuments({
        chatId,
        $or: [{ sentAtIso: { $gt: row.sentAtIso } }, { sentAtIso: row.sentAtIso, id: { $gt: target } }],
      });
      start = Math.floor(newer / size) * size;
    }
  }
  const { items, total } = await fetch(collection, { chatId }, order, start, size);
  const read = items.length && reading ? await mark(req, user, viewer, items, start === 0 && !target, target) : null;
  return {
    ...page(await project(req.db, items, user.userId), start, total),
    read,
    notificationUnread: await unread(req.db, user.userId),
  };
}

export async function write(req, user, chatId, data, action = 'send', id = '', clientId = '') {
  const db = req.db,
    uid = user.userId;
  const { viewer, copies } = await requireChat(db, user, chatId);
  await authorize(db, chatActions[action], uid, uid, chatId, { actorCanAccessChat: true });
  if (req.query.userId && req.query.userId !== uid) fail(403);
  const ts = new Date().toISOString(),
    content = text(data, 'text'),
    attachments = data?.attachments || [];
  if (!Array.isArray(attachments) || (!content && (action === 'edit' || (action === 'send' && !attachments.length))))
    fail(400);
  const rows = db.collection('chatMessages');
  let msg;
  if (action === 'send') {
    if (viewer.channelType === 'contact' && viewer.memberIds?.length === 2) {
      await approvedPair(db, viewer.memberIds);
    }
    id = clientId ? nameUUID(uid + '\n' + clientId) : randomUUID();
    msg = {
      _id: 'chat-message:' + chatId + ':' + id,
      chatId,
      id,
      clientId,
      sender: user.name,
      senderAvatar: avatar(user),
      text: content,
      sentAtIso: ts,
      mine: false,
      replyTo: data.replyTo || null,
      reactions: [],
      readBy: [],
      attachments,
      messageSenderUserIds: [uid],
      messageReadByUserIds: [],
    };
    try {
      await rows.insertOne(msg);
    } catch (e) {
      if (e.code !== 11000) throw e;
      const saved = await rows.findOne({ _id: msg._id, 'senderAvatar.id': uid });
      if (!saved) fail(409);
      return (await project(db, [saved], uid))[0];
    }
  } else {
    msg = await rows.findOne({ chatId, id });
    if (!msg) fail(404);
    if (['edit', 'delete'].includes(action) && msg.senderAvatar?.id !== uid) fail(403);
    if (msg.deletedAtIso && ['edit', 'attachments'].includes(action)) fail(400);
    let change;
    switch (action) {
      case 'edit':
        change = { text: content, editedAtIso: ts };
        break;
      case 'delete':
        change = {
          text: '',
          deletedAtIso: ts,
          deletedByUserId: uid,
          deletedByName: user.name,
          attachments: [],
          replyTo: null,
          editedAtIso: '',
          pinnedAtIso: '',
          pinnedByUserId: '',
        };
        break;
      case 'pin':
        change = { pinnedAtIso: data?.pinned ? ts : '', pinnedByUserId: data?.pinned ? uid : '' };
        break;
      case 'attachments':
        change = { attachments };
        break;
      case 'reaction': {
        const reactions = (msg.reactions || []).filter((r) => r.userId !== uid);
        if (text(data, 'emoji'))
          reactions.push({
            userId: uid,
            userName: user.name,
            userInitials: user.initials,
            userGender: user.gender,
            emoji: text(data, 'emoji'),
            reactedAtIso: ts,
          });
        change = { reactions };
        break;
      }
      default:
        fail(404);
    }
    await rows.updateOne({ _id: msg._id }, { $set: change });
    Object.assign(msg, change);
  }
  const latest = action === 'send' ? msg : await rows.findOne({ chatId }, { sort: order });
  const summary = {
    lastMessage: text(latest, 'text'),
    lastSenderId: latest.senderAvatar?.id,
    dateIso: latest.sentAtIso,
  };
  const updates = [],
    counters = [];
  for (const copy of copies) {
    const sender = copy.ownerUserId === uid;
    const update = { $set: { ...summary }, $inc: { revision: 1 } };
    if (action === 'send') {
      if (sender) update.$set.unread = 0;
      else update.$inc.unread = 1;
      const delta = sender ? -(copy.unread || 0) : 1;
      if (delta)
        counters.push({
          updateOne: { filter: { userId: copy.ownerUserId }, update: { $inc: increments(copy, delta) } },
        });
    }
    updates.push({ updateOne: { filter: { _id: copy._id }, update } });
  }
  if (updates.length) await db.collection('chats').bulkWrite(updates, { ordered: false });
  if (counters.length) await db.collection('users').bulkWrite(counters, { ordered: false });
  const view = (await project(db, [msg], uid))[0];
  if (action === 'send') await notify(req, chatId, copies, view);
  await publish(req, { ...view, type: 'message', chatId });
  return view;
}
export function messages(app) {
  const path = '/activities/chats/:id/messages';
  app.get(path, async (req) => {
    const user = await identify(req);
    if (!('userId' in req.query)) fail(400);
    return history(req, user, req.params.id, req.query, true);
  });
  app.post(path, async (req) => write(req, await identify(req), req.params.id, req.body));
  app.post(path + '/:message/:action', async (req) =>
    write(req, await identify(req), req.params.id, req.body, req.params.action, req.params.message),
  );
}
