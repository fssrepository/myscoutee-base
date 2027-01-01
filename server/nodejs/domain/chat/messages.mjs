import { messagePreview, order } from './preview.mjs';
import { accessFields, blockedIds, increments, messageTime, ownerKey, profileStrings } from './access.mjs';
import { mergeVotes, mapVotes, voters } from './polls.mjs';
import { notify } from '../notifications/chat.mjs';
import { authorize, chatActions } from '../access/policy.mjs';
import { nameUUID } from '../../common/bootstrap.mjs';
import { MongoError } from 'mongodb';
import { randomUUID } from 'node:crypto';
import { fail, text, strings } from '../../common/bootstrap.mjs';
import { hiddenPreview, redactReplies } from '../accounts/purge.mjs';
import { identify } from '../accounts/session.mjs';
import { unread } from '../notifications/inbox.mjs';
import { accessRead, approvedPair, avatar, bounds, chatInitials, fetch, messageInstant, readCursor, profiles, requireChat, visibility } from './chats.mjs';

export { messagePreview };
export const stream = 'activities:chat:messages';
export async function activityRecipients(db, copies, sender) {
  const owners = new Set(copies.map(c => c.ownerUserId).filter(Boolean));
  const first = copies[0];
  if (first && !(first.channelType === 'contact' && !first.contactGroup && copies.length <= 2)) {
    const filter = { $or: [{ userId: sender }, { userId: { $in: [...owners] }, blockedUserIds: sender }] };
    try {
      for await (const user of db.collection('users').find(filter, { projection: { userId: 1, blockedUserIds: 1 } })) {
        if (user.userId === sender) {
          for (const id of blockedIds(user)) owners.delete(id);
        } else owners.delete(user.userId);
      }
    } catch (error) {
      if (error instanceof MongoError) return {};
      throw error;
    }
  }
  return Object.fromEntries([...owners].map(id => [id, true]));
}

export async function publish(req, event, copies) {
  if (copies) {
    event.recipientIds = await activityRecipients(req.db, copies, event.senderId);
    if (!Object.keys(event.recipientIds).length) return;
  }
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
  ]).catch(() => req.log.warn('Unable to publish chat stream event'));
}
function missing(user) {
  return !user || text(user, 'status').toLowerCase() === 'd' || text(user, 'profileStatus').toLowerCase() === 'deleted';
}
export function gender(value) {
  const normalized = value.toLowerCase();
  if (normalized === 'system' || normalized === 'deleted') return normalized;
  return /^[wf]/.test(normalized) ? 'woman' : 'man';
}
function icon(a, people) {
  const id = text(a, 'id'), user = people.get(id);
  const deleted = id && missing(user);
  const kind = deleted ? 'deleted' : gender(text(a, 'gender'));
  return {
    id,
    initials: deleted ? 'DU' : text(a, 'initials'),
    gender: kind,
    imageUrl: kind === 'deleted' ? '' : profileStrings(user?.images)[0] || '',
  };
}

function reactionView(row, people) {
  const reaction = strings(row, 'emoji userId userName userInitials userGender reactedAtIso');
  if (reaction.userId && missing(people.get(reaction.userId))) {
    reaction.userName = 'Deleted user';
    reaction.userInitials = 'DU';
    reaction.userGender = 'deleted';
  } else {
    reaction.userGender = gender(reaction.userGender);
  }
  return reaction;
}

export function pollView(item, people, hidden) {
  return mapVotes(item, hidden, id => {
    const user = people.get(id);
    if (missing(user)) return { name: 'Deleted user', initials: 'DU', gender: 'deleted', imageUrl: '' };
    if (hidden) return null;
    const name = text(user, 'name') || id;
    const { initials, gender, imageUrl } = icon({ id, initials: chatInitials(user, name), gender: user.gender }, people);
    return { name, initials, gender, imageUrl };
  });
}
export async function preparePolls(db, attachments) {
  const people = await profiles(db, voters(attachments));
  return attachments.map(item => pollView(item, people));
}
function messageProfiles(rows) {
  return profileStrings(rows.flatMap(r => [
    r.subjectUserId, r.replyTo?.subjectUserId, r.replyTo?.senderId, ...voters(r.attachments || []),
    r.senderAvatar?.id, r.pinnedByUserId, r.deletedByUserId, ...(r.readBy || []).map(a => a?.id),
    ...(r.reactions || []).map(a => a?.userId), ...(r.attachments || []).map(a => a?.ownerUserId),
  ]));
}

async function project(db, rows, user, room) {
  const people = await profiles(db, messageProfiles(rows), accessFields);
  return renderMessages(rows, user, room, people);
}

export async function messageDelivery(db, message, user, copies) {
  const ids = new Set(messageProfiles([message]));
  const owners = copies.map(room => room.ownerUserId).filter(Boolean);
  const members = new Set([...owners, ...copies.flatMap(room => profileStrings(room.memberIds))]);
  const people = await profiles(db, [...ids, ...members, user.userId], accessFields);
  const room = { memberIds: [...members] };
  const render = viewer => renderMessages([message], viewer, room, people)[0];
  const affected = new Set();
  for (const [id, person] of people) {
    for (const peer of blockedIds(person)) {
      if (ids.has(peer)) affected.add(id);
      if (ids.has(id)) affected.add(peer);
    }
  }
  const event = { ...render({ userId: '' }), type: 'message', chatId: message.chatId };
  delete event.mine;
  const views = [...affected].filter(id => members.has(id) && people.has(id));
  if (views.length) event.viewerMessages = Object.fromEntries(views.map(id => [id, render(people.get(id))]));
  if (copies[0]?.channelType === 'contact') event.recipientIds = Object.fromEntries(owners.map(id => [id, true]));
  return { view: render(user), event };
}

function renderMessages(rows, user, room, people) {
  const { notice, shared, hidden: blocked } = visibility(people, user, room);
  const hidden = id => Boolean(id && id !== user.userId && blocked(id));
  return rows.map((r) => {
    const sender = icon(r.senderAvatar, people),
      content = r.deletedAtIso ? {} : r;
    const quote = content.replyTo;
    const reply = text(quote, 'id') ? strings(quote, 'id sender text') : null;
    if (reply) {
      reply.text = notice(reply.text, text(quote, 'subjectUserId'));
      const author = text(quote, 'senderId');
      if (hidden(author) && !shared(author)) reply.sender = '';
    }
    const restricted = hidden(sender.id);
    const view = {
      ...strings(r, 'id clientId sentAtIso deletedAtIso deletedByUserId deletedByName'),
      ...strings(content, 'editedAtIso pinnedAtIso pinnedByUserId'),
      text: notice(text(content, 'text'), text(content, 'subjectUserId')),
      senderId: sender.id,
      senderName: sender.gender === 'deleted' ? 'Deleted user' : text(r, 'sender'),
      senderInitials: sender.initials,
      senderGender: sender.gender,
      senderImageUrl: sender.imageUrl,
      mine: sender.id === user.userId,
      readBy: (content.readBy || []).filter(a => !hidden(text(a, 'id'))).map(a => icon(a, people)),
      replyTo: reply,
      reactions: (content.reactions || []).filter(a => !hidden(text(a, 'userId'))).map(a => reactionView(a, people)),
      attachments: restricted ? [] : (content.attachments || [])
        .filter(a => a && !hidden(text(a, 'ownerUserId')))
        .map(a => pollView({ ...attachmentText(a), sizeBytes: a.sizeBytes ?? null }, people, hidden)),
    };
    if (hidden(view.pinnedByUserId)) view.pinnedByUserId = '';
    if (hidden(view.deletedByUserId)) view.deletedByUserId = view.deletedByName = '';
    if (restricted) {
      view.clientId = view.senderId = '';
      if (!shared(sender.id)) {
        view.senderHidden = true;
        view.senderName = view.senderInitials = view.senderGender = view.senderImageUrl = '';
      }
    }
    return view;
  });
}

export async function mark(req, user, chat, rows, whole, target = '', copies = [chat]) {
  const db = req.db,
    userId = user.userId,
    chatId = chat.id,
    reader = icon({ ...avatar(user), initials: chatInitials(user, text(user, 'name') || userId) }, new Map([[userId, user]])),
    ts = new Date().toISOString();
  const { imageUrl: image, ...stored } = reader;
  const messageIds = [];
  const match = {
    chatId,
    'senderAvatar.id': { $ne: userId },
    messageReadByUserIds: { $ne: userId },
    deletedAtIso: { $in: [null, ''] },
  };
  const recipient = text(user, 'accountUserId') || userId;
  const alerts = {
    recipientUserId: recipient,
    hiddenByBlock: { $ne: true },
    kind: 'chat-message',
    sourceType: 'chat',
    sourceId: chatId,
    readAtIso: null,
  };
  const update = { $addToSet: { readBy: stored, messageReadByUserIds: userId } };
  const messages = db.collection('chatMessages');
  for (const row of rows) {
    const id = text(row, 'id');
    if (!id || (target && target !== id) || text(row, 'deletedAtIso') || text(row.senderAvatar, 'id') === userId ||
        row.messageReadByUserIds?.includes(userId) || row.readBy?.some(a => text(a, 'id') === userId)) continue;
    if (!whole) {
      const result = await messages.updateOne({ ...match, id }, update);
      if (!result.modifiedCount) continue;
      (row.readBy ??= []).push(stored);
      (row.messageReadByUserIds ??= []).push(userId);
    }
    messageIds.push(id);
  }
  if (!whole) {
    if (!messageIds.length) return null;
    alerts['payload.messageId'] = { $in: messageIds };
  }
  const changed = await db.collection('userNotifications').updateMany(alerts, [
    {
      $set: {
        readAtIso: ts,
        updatedDate: ts,
        updatedUser: { $literal: recipient },
        revision: { $add: [{ $ifNull: ['$revision', 1] }, 1] },
      },
    },
  ]);
  if (changed.modifiedCount) await db.collection('users').updateOne(
    { userId: recipient }, { $inc: { 'activities.notifications': -changed.modifiedCount } },
  );
  const owner = chat.ownerUserId === userId;
  if (whole) {
    const previous = owner && chat.unread > 0;
    if (!previous && !messageIds.length) return null;
    const seen = await messages.updateMany(match, update);
    if (!previous && !seen.modifiedCount) return null;
  }
  let left = 0;
  if (owner) {
    const remaining = whole ? 0 : { $max: [0, { $subtract: ['$unread', messageIds.length] }] };
    const prev = await db.collection('chats')
      .findOneAndUpdate({ ownerUserId: userId, id: chatId, archivedAtIso: null, unread: { $gt: 0 } }, [
        { $set: { unread: remaining, revision: { $add: [{ $max: [1, '$revision'] }, 1] } } },
      ]);
    if (prev) {
      left = whole ? 0 : Math.max(0, prev.unread - messageIds.length);
      await db.collection('users').updateOne({ userId }, { $inc: increments(prev, left - prev.unread) });
    }
  }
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
    }, copies);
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
function archivedText(row, cutoff) {
  const visible = (value) => {
    const at = messageInstant(value);
    return at && at <= cutoff;
  };
  if (row.deletedAtIso || !row.editedAtIso || visible(row.editedAtIso)) return;
  const previous = row.previousText?.findLast((v) => v && visible(v.editedAtIso || row.sentAtIso));
  row.text = previous?.text ?? 'Message unavailable';
  row.editedAtIso = previous?.editedAtIso || '';
}

export async function history(req, profile, chatId, q, reading = false) {
  const [offset, size] = bounds(q, 20);
  const { viewer, copies, actor: user } = await requireChat(req.db, profile, chatId, true);
  const start = offset;
  let anchor = readCursor(q.cursor?.trim());
  const target = text(q, 'targetMessageId'),
    collection = req.db.collection('chatMessages');
  const match = { chatId: viewer.id };
  if (viewer.archivedAtIso) match.sentAtIso = { $lte: viewer.archivedAtIso };
  if (target) {
    const row = await collection.findOne({ ...match, id: target }, { projection: { sentAtIso: 1 } });
    if (!row) fail(404);
    if (!text(q, 'cursor')) {
      const matchNewer = {
        ...match,
        $or: [{ sentAtIso: { $gt: row.sentAtIso } }, { sentAtIso: row.sentAtIso, id: { $gt: target } }],
      };
      const newer = await collection.countDocuments(matchNewer);
      if (newer >= size) {
        const boundary = await collection.findOne(matchNewer, {
          projection: { _id: 0, id: 1, sentAtIso: 1 },
          sort: { sentAtIso: 1, id: 1 },
          skip: newer % size,
        });
        if (boundary) anchor = { id: boundary.id, at: boundary.sentAtIso };
      }
    }
  }
  const { items, total, nextCursor } = await fetch(collection, match, order, start, size, anchor);
  if (viewer.archivedAtIso) {
    const cutoff = messageInstant(viewer.archivedAtIso);
    for (const row of items) archivedText(row, cutoff);
  }
  const read =
    items.length && reading && !viewer.archivedAtIso
      ? await mark(req, user, viewer, items, start === 0 && !target && !anchor?.at, target, copies)
      : null;
  return {
    items: await project(req.db, items, user, viewer),
    total,
    nextCursor,
    read,
    notificationUnread: await unread(req.db, text(user, 'accountUserId') || user.userId),
  };
}

// The reference must be visible to purge before copying any quoted content.
export function pendingReply(input) {
  const id = text(input, 'id');
  return id ? { id, sender: '', text: '' } : null;
}

export async function finishReply(rows, message, input) {
  const { id } = message.replyTo;
  const source = await rows.findOne({ chatId: message.chatId, id }, {
    projection: { senderAvatar: 1, sender: 1, deletedAtIso: 1, subjectUserId: 1, text: 1 },
  });
  const unavailable = { id, sender: 'Deleted user', text: 'Message unavailable' };
  let reply = unavailable;
  if (source && !text(source, 'deletedAtIso')) {
    const subject = text(source, 'subjectUserId');
    reply = subject
      ? { id, subjectUserId: subject, sender: 'System', text: text(source, 'text') }
      : { id, sender: text(source, 'sender'), text: text(input, 'text') };
    const author = text(source.senderAvatar, 'id');
    if (author) reply.senderId = author;
  }
  const filter = { _id: message._id, 'replyTo.id': id, 'replyTo.sender': '', 'replyTo.text': '' };
  const result = await rows.updateOne(filter, { $set: { replyTo: reply } });
  return result.matchedCount ? reply : unavailable;
}

export async function saveChange(db, message, change) {
  const rows = db.collection('chatMessages');
  const match = { _id: message._id, chatId: message.chatId };
  for (const field of ['editedAtIso', 'deletedAtIso']) match[field] = message[field] || { $in: [null, ''] };
  if (message.replyTo) match['replyTo.text'] = message.replyTo.text ?? null;
  try {
    if (change.deletedAtIso) Object.assign(change, {
      readBy: [], messageReadByUserIds: [], reactions: [], messageReactionUserIds: [],
    });
    const result = await rows.updateOne(match, { $set: change });
    if (!result.matchedCount) fail(409);
    if (change.deletedAtIso) {
      await redactReplies(rows, message);
      await db.collection('chats').updateMany(
        { id: message.chatId, archivedAtIso: { $ne: null }, lastMessageId: message.id },
        hiddenPreview,
      );
    }
  } catch (error) {
    if (error instanceof MongoError) fail(503);
    throw error;
  }
  Object.assign(message, change);
}

function attachmentText(value) {
  const item = strings(value, 'id type title entityId assetType ownerUserId status unavailableReason subtitle description url previewUrl mimeType');
  if (item.status !== 'unavailable') item.status = 'available';
  return item;
}

function normalizeAttachments(values) {
  if (!Array.isArray(values)) fail(400);
  const items = [];
  for (const value of values) {
    const item = attachmentText(value);
    if (!item.type || !(item.title || item.url || item.previewUrl)) continue;
    item.id ||= randomUUID();
    if (Number.isSafeInteger(value.sizeBytes)) item.sizeBytes = Math.max(0, value.sizeBytes);
    items.push(item);
  }
  return items;
}

function attachmentFields(attachments) {
  const keys = new Set();
  for (const item of attachments) {
    const kind = text(item, 'type').toLowerCase(), id = text(item, 'entityId');
    if (kind && id) keys.add(kind + ':' + id);
  }
  return { attachments, messageAttachmentKeys: [...keys], pollVoterUserIds: voters(attachments, { forIndex: true }) };
}

export async function write(req, profile, chatId, data, action = 'send', id = '', clientId = '') {
  try {
    return await writeMessage(req, profile, chatId, data, action, id.trim(), clientId.trim());
  } catch (error) {
    if (error instanceof MongoError) fail(503);
    throw error;
  }
}

async function ensureOwners(db, copies, actor, chatId) {
  const members = new Set([actor, ...copies.flatMap(c => profileStrings(c.memberIds))]);
  for (const copy of copies) members.delete(copy.ownerUserId);
  for (const ownerUserId of members) {
    const count = await db.collection('chatMessages').countDocuments({
      chatId, 'senderAvatar.id': { $ne: ownerUserId }, 'readBy.id': { $ne: ownerUserId },
    });
    const _id = ownerKey(ownerUserId, chatId);
    const copy = { ...copies[0], _id, ownerUserId, unread: Math.min(count, 2147483647) };
    await db.collection('chats').updateOne({ _id }, { $setOnInsert: copy }, { upsert: true });
    copies.push(copy);
  }
}

export function messageChange(msg, action, data, attachments, actor, ts) {
  const { uid, name, initials, kind } = actor;
  if (['edit', 'delete'].includes(action) && text(msg.senderAvatar, 'id') !== uid) fail(403);
  if (text(msg, 'deletedAtIso') && ['edit', 'attachments'].includes(action)) fail(400);
  let change;
  switch (action) {
    case 'edit': {
      const content = text(data, 'text');
      if (msg.text === content) return null;
      change = {
        text: content,
        editedAtIso: ts,
        previousText: [...(msg.previousText || []), { text: msg.text ?? '', editedAtIso: msg.editedAtIso || '' }],
      };
      break;
    }
    case 'delete':
      change = {
        text: '',
        deletedAtIso: ts,
        previousText: [],
        deletedByUserId: uid,
        deletedByName: name,
        ...attachmentFields([]),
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
      change = attachmentFields(mergeVotes(msg.attachments || [], attachments, uid));
      break;
    case 'reaction': {
      const reactions = (msg.reactions || []).filter((r) => text(r, 'userId') !== uid);
      if (text(data, 'emoji'))
        reactions.push({
          userId: uid,
          userName: name,
          userInitials: initials,
          userGender: kind,
          emoji: text(data, 'emoji'),
          reactedAtIso: ts,
        });
      const ids = reactions.map(r => text(r, 'userId')).filter(Boolean);
      change = { reactions, messageReactionUserIds: [...new Set(ids)] };
      break;
    }
    default:
      fail(404);
  }
  return change;
}

async function writeMessage(req, profile, chatId, data, action, id, clientId) {
  const db = req.db;
  if (!Object.hasOwn(chatActions, action)) fail(404);
  if (action !== 'send' && !id) fail(400);
  if (action !== 'delete') {
    if (data === undefined || (data !== null && typeof data !== 'object') || Array.isArray(data)) fail(400);
    if (data?.pinned != null && typeof data.pinned !== 'boolean') fail(400);
    for (const field of ['text', 'emoji']) {
      if (data?.[field] != null && typeof data[field] !== 'string') fail(400);
    }
  }
  const content = text(data, 'text');
  let attachments = normalizeAttachments(data?.attachments ?? []);
  if (!content && (action === 'edit' || (action === 'send' && !attachments.length)))
    fail(400);
  const { viewer, copies, actor: user } = await requireChat(db, profile, chatId, false, 403);
  chatId = viewer.id;
  const uid = user.userId;
  await authorize(db, chatActions[action], uid, uid, chatId, { actorCanAccessChat: true });
  const subject = text(req.query, 'userId');
  if (subject && subject !== uid && subject !== profile.userId) fail(403);
  const ts = new Date().toISOString();
  if (action === 'send' || action === 'attachments') attachments = await preparePolls(db, attachments);
  const rows = db.collection('chatMessages');
  const name = text(user, 'name') || uid;
  const initials = chatInitials(user, name), kind = gender(text(user, 'gender'));
  let msg;
  if (action === 'send') {
    const members = new Set(profileStrings(viewer.memberIds));
    if (viewer.channelType === 'contact' && !viewer.contactGroup && members.size === 2) {
      for (const peer of members) if (peer !== uid) await approvedPair(db, [uid, peer]);
    }
    await ensureOwners(db, copies, uid, chatId);
    id = clientId ? nameUUID(uid + '\n' + clientId) : randomUUID();
    msg = {
      _id: 'chat-message:' + chatId + ':' + id,
      chatId,
      id,
      clientId,
      sender: name,
      senderAvatar: { id: uid, initials, gender: kind },
      text: content,
      sentAtIso: ts,
      time: messageTime(ts),
      mine: false,
      replyTo: pendingReply(data.replyTo),
      reactions: [],
      readBy: [],
      ...attachmentFields(attachments),
      messageReactionUserIds: [],
      messageSenderUserIds: [uid],
      messageReadByUserIds: [],
    };
    try {
      await rows.insertOne(msg);
    } catch (e) {
      if (!clientId || e.code !== 11000) throw e;
      const saved = await rows.findOne({ _id: msg._id, 'senderAvatar.id': uid });
      if (!saved) fail(503);
      return (await project(db, [saved], user, viewer))[0];
    }
    if (msg.replyTo) msg.replyTo = await finishReply(rows, msg, data.replyTo);
  } else {
    msg = await rows.findOne({ chatId, id });
    if (!msg) fail(404);
    const change = messageChange(msg, action, data, attachments, { uid, name, initials, kind }, ts);
    if (!change) return (await project(db, [msg], user, viewer))[0];
    await saveChange(db, msg, change);
  }
  const latest = action === 'send' ? msg : await rows.findOne({ chatId }, { sort: order });
  const summary = latest && messagePreview(latest);
  const updates = [],
    counters = [];
  for (const copy of summary ? copies : []) {
    const sender = copy.ownerUserId === uid;
    const update = { $set: { ...summary }, $inc: { revision: 1 } };
    if (action === 'send') {
      const previous = Math.max(0, copy.unread || 0);
      const delta = sender ? -previous : Number(previous < 2147483647);
      if (sender) update.$set.unread = 0;
      else if (delta) update.$inc.unread = 1;
      if (delta)
        counters.push({
          updateOne: { filter: { userId: copy.ownerUserId }, update: { $inc: increments(copy, delta) } },
        });
    }
    updates.push({ updateOne: { filter: { _id: copy._id, archivedAtIso: null }, update } });
  }
  if (updates.length) await db.collection('chats').bulkWrite(updates, { ordered: false });
  if (counters.length) await db.collection('users').bulkWrite(counters, { ordered: false });
  const { view, event } = await messageDelivery(db, msg, user, copies);
  await publish(req, event);
  if (action === 'send') await notify(req, chatId, copies, event);
  return view;
}
export function messages(app) {
  const path = '/activities/chats/:id/messages';
  app.get(path, accessRead(async (req) => {
    const user = await identify(req);
    if (!('userId' in req.query)) fail(400);
    return history(req, user, req.params.id, req.query, true);
  }));
  app.post(path, async (req) => write(req, await identify(req), req.params.id, req.body));
  app.post(path + '/:message/:action', {
    onRequest: async req => {
      if (req.params.action === 'send') {
        await identify(req);
        fail(404);
      }
    },
  }, async req => write(req, await identify(req), req.params.id, req.body, req.params.action, req.params.message));
}
