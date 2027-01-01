import { messagePreview, order } from './preview.mjs';
import { notifyAccess } from '../notifications/chat.mjs';
import { hideSender } from '../notifications/inbox.mjs';
import { menu } from '../accounts/profile.mjs';
import { fail, strings, text, nameUUID } from '../../common/bootstrap.mjs';

export const accessFields = { deletedAtIso: 1, workspaceGroupId: 1, blockedUserIds: 1, city: 1 };
export function profileStrings(values) {
  if (!Array.isArray(values)) return [];
  return values.flatMap((id) => (typeof id === 'string' && id.trim() ? [id.trim()] : []));
}

export const blockedIds = user => profileStrings(user.blockedUserIds);

export function available(owner, peer, hidden) {
  return (
    !!owner &&
    !!peer &&
    !text(peer, 'deletedAtIso') &&
    text(peer, 'profileStatus').toLowerCase() !== 'deleted' &&
    (owner.workspaceGroupId ?? null) === (peer.workspaceGroupId ?? null) &&
    !(hidden ? hidden.has(peer.userId) : blockedIds(owner).includes(peer.userId)) &&
    !blockedIds(peer).includes(owner.userId)
  );
}

export function card(user) {
  return {
    id: user.userId,
    name: text(user, 'name') || 'Contact',
    ...strings(user, 'initials city'),
    avatarUrl: Array.isArray(user.images) && typeof user.images[0] === 'string' ? user.images[0] : '',
  };
}

export function requestRoomId(ids, version, pending = false) {
  const id = 'c-contact-' + Buffer.from(ids.join('\n')).toString('base64url');
  return version == null ? id : id + '.' + (version + Number(pending));
}

export const pairId = (ids) => ids[0].length + ':' + ids.join('');
export const messageTime = sentAtIso => new Date(sentAtIso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
export const ownerKey = (owner, id) => 'chat-owner-copy:' + nameUUID(owner + '|' + id);

export function decision(current, actor, command, groupChatId, now) {
  const action = text(command, 'action');
  if (action === 'request' && groupChatId) fail(400);
  if (current?.eventId) fail(409);
  if (action === 'request') {
    if (current && !['rejected', 'archived'].includes(current.status)) return;
    const message = text(command, 'message');
    if (message.length > 160) fail(400);
    return { requestedBy: actor, status: 'pending', requestedAtIso: now, ...(message && { message }) };
  }
  if (action !== 'approve' && action !== 'reject') fail(400);
  if (!current || current.requestedBy === actor || (current.groupChatId || '') !== groupChatId) fail(403);
  const status = action === 'approve' ? 'approved' : 'rejected';
  if (current.status === status) return;
  if (current.status !== 'pending' || current.version == null || command.version !== current.version) fail(409);
  return { ...current, status, decidedAtIso: now };
}

async function applyInvitation(db, session, row, users) {
  const creator = row.requestedBy,
    peer = row.leftUserId === creator ? row.rightUserId : row.leftUserId;
  const pending = row.status === 'pending';
  const id = row.groupChatId || requestRoomId([row.leftUserId, row.rightUserId], row.version, pending);
  const rooms = db.collection('chats');
  const sentAtIso = row.requestedAtIso;
  const base = {
    id,
    channelType: 'contact',
    unread: 0,
    revision: 1,
    dateIso: sentAtIso,
    lastMessage: '',
    lastSenderId: '',
  };
  if (pending) {
    const person = users.get(peer);
    const fields = {
      ...base,
      contactGroup: false,
      ownerUserId: creator,
      memberIds: [creator],
      createdBy: creator,
      createdAtIso: sentAtIso,
      title: text(person, 'name'),
      avatar: text(person, 'initials'),
    };
    if (row.message) {
      const sender = users.get(creator),
        key = id + '-request';
      const msg = {
        chatId: id,
        id: key,
        clientId: '',
        sender: text(sender, 'name') || creator,
        senderAvatar: { id: creator, ...strings(sender, 'initials gender') },
        text: row.message,
        sentAtIso,
        time: messageTime(sentAtIso),
        mine: false,
        reactions: [],
        readBy: [],
        attachments: [],
        messageSenderUserIds: [creator],
        messageReadByUserIds: [],
      };
      await db
        .collection('chatMessages')
        .updateOne({ _id: 'chat-message:' + id + ':' + key }, { $setOnInsert: msg }, { session, upsert: true });
      Object.assign(fields, { lastMessageId: key, lastSenderId: creator, lastMessage: row.message });
    }
    await rooms.updateOne(
      { _id: ownerKey(creator, id) },
      { $setOnInsert: fields, $addToSet: { pendingMemberIds: peer } },
      { session, upsert: true },
    );
    return;
  }
  if (row.status === 'rejected') {
    await rooms.updateMany(
      { id, archivedAtIso: null, pendingMemberIds: peer },
      { $pull: { pendingMemberIds: peer } },
      { session },
    );
    return;
  }
  const key = { _id: ownerKey(creator, id), archivedAtIso: null, channelType: 'contact' };
  const room = await rooms.findOneAndUpdate(
    key,
    { $addToSet: { memberIds: peer }, $pull: { pendingMemberIds: peer }, $inc: { revision: 1 } },
    { session, returnDocument: 'after' },
  );
  if (!room) fail(409);
  const group = !!(row.groupChatId || room.contactGroup);
  const active = { id, archivedAtIso: null };
  if (group) {
    const copies = await rooms.find(active, { session, projection: { memberIds: 1 } }).toArray();
    const ids = [...room.memberIds, ...copies.flatMap(copy => copy.memberIds || [])];
    room.memberIds = [...new Set(ids.map(id => id.trim()).filter(Boolean))];
  }
  if (group || room.memberIds.length > 2) {
    const members = await db
      .collection('users')
      .find({ userId: { $in: room.memberIds } }, { session, projection: { userId: 1, blockedUserIds: 1 } })
      .toArray();
    if (members.some((m) => blockedIds(m).includes(peer) || blockedIds(users.get(peer)).includes(m.userId))) fail(409);
    if (group && !room.contactGroup) {
      const creation = { contactGroup: true, groupCreatedBy: creator, groupCreatedAtIso: row.decidedAtIso };
      await rooms.updateMany({ ...active, contactGroup: { $ne: true } }, { $set: creation }, { session });
      Object.assign(room, creation);
    }
  }
  const person = users.get(creator);
  const state = {
    memberIds: room.memberIds,
    lastMessageId: room.lastMessageId || '',
    lastMessage: room.lastMessage || '',
    lastSubjectUserId: room.lastSubjectUserId || '',
    lastSenderId: room.lastSenderId || '',
    dateIso: text(room, 'dateIso'),
    invitedByUserId: creator,
    invitedAtIso: sentAtIso,
  };
  if (group) state.pendingMemberIds = room.pendingMemberIds || [];
  const fields = {
    ...base,
    ...state,
    contactGroup: group,
    ownerUserId: peer,
    title: text(person, 'name'),
    avatar: text(person, 'initials'),
  };
  for (const field of ['createdBy', 'createdAtIso', 'groupCreatedBy', 'groupCreatedAtIso'])
    if (room[field]) fields[field] = room[field];
  const target = { _id: ownerKey(peer, id) };
  const saved = await rooms.updateOne(target, { $setOnInsert: fields }, { session, upsert: true });
  if (group) {
    if (saved.matchedCount) {
      await rooms.updateOne(
        { ...target, archivedAtIso: { $ne: null } },
        { $set: state, $unset: { archivedAtIso: '' }, $inc: { revision: 1 } },
        { session },
      );
    }
    await rooms.updateMany(
      { ...active, memberIds: { $not: { $all: room.memberIds } } },
      { $set: { contactGroup: true }, $addToSet: { memberIds: { $each: room.memberIds } }, $inc: { revision: 1 } },
      { session },
    );
    await rooms.updateMany(
      { id, archivedAtIso: null, pendingMemberIds: peer },
      { $pull: { pendingMemberIds: peer } },
      { session },
    );
  }
}

export async function changeAccess(req, actor, target) {
  if (!actor || actor === 'anonymousUser') fail(401);
  if (!target || target === actor) fail(404);
  const command = req.body;
  if (
    !command ||
    ['action', 'message', 'groupChatId'].some((k) => command[k] != null && typeof command[k] !== 'string') ||
    (command.version != null && !Number.isSafeInteger(command.version))
  )
    fail(400);
  const db = req.db,
    ids = [actor, target].sort(),
    groupChatId = command.groupChatId || '';
  const _id = (groupChatId ? groupChatId + ':' : '') + pairId(ids);
  try {
    return await db.client.withSession((session) =>
      session.withTransaction(async () => {
        const people = await db
          .collection('users')
          .find(
            { userId: { $in: ids } },
            {
              session,
              projection: {
                ...accessFields,
                userId: 1,
                profileStatus: 1,
                name: 1,
                initials: 1,
                gender: 1,
                accountUserId: 1,
              },
            },
          )
          .toArray();
        const users = new Map(people.map((u) => [u.userId, u]));
        const action = command.action;
        if (action === 'block' || action === 'unblock')
          return personalBlock(db, session, users, actor, target, action === 'block');
        if (!available(users.get(actor), users.get(target))) fail(404);
        const access = db.collection('chatAccess');
        const current = await access.findOne({ _id }, { session });
        const draft = decision(current, actor, command, groupChatId, new Date().toISOString());
        let row = current;
        let pendingCount;
        if (draft) {
          const version = (current?.version ?? -1) + 1;
          if (!Number.isSafeInteger(version)) fail(409);
          row = { ...draft, _id, leftUserId: ids[0], rightUserId: ids[1], version };
          if (current) {
            if (
              current.version == null ||
              !(await access.replaceOne({ _id, version: current.version }, row, { session })).matchedCount
            )
              fail(409);
          } else await access.insertOne(row, { session });
          await applyInvitation(db, session, row, users);
          await notifyAccess(req, session, row, actor, users.get(target));
          const pending = row.status === 'pending';
          const count = await pendingCounter(db, session, pending ? target : actor, pending ? 1 : -1);
          if (!pending) pendingCount = count;
        }
        return { group: text(command, 'action') === 'reject' ? undefined : groupChatId, pendingCount };
      }),
    );
  } catch (e) {
    if (e.statusCode) throw e;
    fail(e.code === 11000 ? 409 : 503);
  }
}

async function pendingCounter(db, session, userId, delta) {
  const update = [
    { $set: { contactRequestsPending: { $max: [0, { $add: [{ $ifNull: ['$contactRequestsPending', 0] }, delta] }] } } },
  ];
  const saved = await db.collection('users').findOneAndUpdate({ userId }, update, {
    session,
    returnDocument: 'after',
    projection: { _id: 0, contactRequestsPending: 1 },
  });
  if (!saved) fail(503);
  return saved.contactRequestsPending;
}

export function invitationId(row) {
  return row.groupChatId || requestRoomId([row.leftUserId, row.rightUserId], row.version, row.status === 'pending');
}

async function retire(db, session, row, actor, now) {
  const version = (row.version ?? -1) + 1;
  if (!Number.isSafeInteger(version)) fail(409);
  const saved = await db
    .collection('chatAccess')
    .updateOne(
      { _id: row._id, version: row.version ?? null, status: row.status },
      { $set: { status: 'archived', decidedAtIso: now, version }, $unset: { message: '' } },
      { session },
    );
  if (!saved.matchedCount) fail(409);
  if (row.status !== 'pending') return;
  const peer = row.requestedBy === row.leftUserId ? row.rightUserId : row.leftUserId;
  if (row.groupChatId)
    await db
      .collection('chats')
      .updateMany(
        { id: row.groupChatId, archivedAtIso: null, pendingMemberIds: peer },
        { $pull: { pendingMemberIds: peer } },
        { session },
      );
  const count = await pendingCounter(db, session, peer, -1);
  if (peer === actor) return count;
}

async function archive(db, session, room, now) {
  const fields = { unread: 0, archivedAtIso: now };
  if (!text(room, 'lastMessageId') && text(room, 'lastMessage')) {
    const latest = await db.collection('chatMessages').findOne(
      { chatId: room.id, sentAtIso: { $lte: now } }, { sort: order, session },
    );
    if (latest && messagePreview(latest).lastMessage === room.lastMessage) fields.lastMessageId = latest.id;
  }
  const old = await db
    .collection('chats')
    .findOneAndUpdate(
      { _id: room._id, ownerUserId: room.ownerUserId, archivedAtIso: null },
      { $set: fields, $inc: { revision: 1 } },
      { session, projection: { unread: 1 } },
    );
  const delta = -Math.max(0, old?.unread || 0);
  if (delta)
    await db
      .collection('users')
      .updateOne({ userId: room.ownerUserId }, { $inc: increments(room, delta) }, { session });
}

export function increments(chat, delta) {
  const inc = { 'activities.chats': delta, 'activities.chat.all': delta };
  if (chat.channelType === 'contact') inc['activities.chat.contacts'] = delta;
  else if (['appSupport', 'supportCase'].includes(chat.channelType)) inc['activities.chat.appSupport'] = delta;
  return inc;
}

async function personalBlock(db, session, users, actor, target, block) {
  const owner = users.get(actor),
    peer = users.get(target);
  if (!owner) fail(404);
  const existing = blockedIds(owner).includes(target);
  if (!existing && block && (!peer || (owner.workspaceGroupId ?? null) !== (peer.workspaceGroupId ?? null))) fail(404);
  const ids = [actor, target].sort(),
    now = new Date().toISOString();
  let pendingCount;
  if (existing || block) {
    const records = await db
      .collection('chatAccess')
      .find(
        {
          leftUserId: ids[0],
          rightUserId: ids[1],
          eventId: { $exists: false },
          status: { $in: ['pending', 'approved'] },
        },
        { session },
      )
      .toArray();
    for (const row of records) {
      if (row.groupChatId && row.status === 'approved') continue;
      if (!row.groupChatId) {
        const filter = {
          channelType: 'contact',
          contactGroup: { $ne: true },
          archivedAtIso: null,
          $or: [{ id: invitationId(row) }, { memberIds: { $all: ids, $size: 2 } }],
        };
        const rooms = db.collection('chats');
        const mine = await rooms
          .find({ ...filter, ownerUserId: actor }, { session, projection: { ownerUserId: 1, channelType: 1, id: 1, lastMessage: 1, lastMessageId: 1 } })
          .toArray();
        await rooms.updateMany(
          { ...filter, ownerUserId: target, memberIds: actor },
          { $pull: { memberIds: actor }, $set: { title: '', avatar: '', lastSenderId: '' }, $inc: { revision: 1 } },
          { session },
        );
        for (const room of mine) await archive(db, session, room, now);
      }
      pendingCount = (await retire(db, session, row, actor, now)) ?? pendingCount;
    }
  }
  let blockedUserIds = owner.blockedUserIds || [];
  if (existing !== block) {
    const op = block
      ? { $addToSet: { blockedUserIds: target } }
      : {
          $pull: {
            blockedUserIds: { $in: blockedUserIds.filter((v) => typeof v === 'string' && v.trim() === target) },
          },
        };
    const updated = await db
      .collection('users')
      .findOneAndUpdate({ userId: actor }, op, { session, returnDocument: 'after', projection: { blockedUserIds: 1 } });
    if (!updated) fail(503);
    blockedUserIds = updated.blockedUserIds || [];
  }
  const hide = block || (peer && blockedIds(peer).includes(actor));
  await hideSender(db, session, text(owner, 'accountUserId') || actor, target, hide);
  await hideSender(db, session, text(peer, 'accountUserId') || target, actor, hide);
  return { pendingCount, blockedUserIds };
}

export async function leave(db, user, id) {
  const actor = text(user, 'accountUserId') || text(user, 'userId');
  if (!actor || actor === 'anonymousUser') fail(401);
  try {
    return await db.client.withSession((session) =>
      session.withTransaction(async () => {
        const rooms = db.collection('chats');
        const room = await rooms.findOne({ id, ownerUserId: actor, channelType: 'contact' }, { session });
        if (!room?.memberIds?.includes(actor)) fail(404);
        if (!room.archivedAtIso) {
          const now = new Date().toISOString(),
            keys = [];
          for (const peer of [...room.memberIds, ...(room.pendingMemberIds || [])]) {
            if (peer === actor) continue;
            const pair = pairId([actor, peer].sort());
            keys.push(pair);
            if (room.contactGroup) keys.push(id + ':' + pair);
          }
          if (keys.length) {
            const records = await db
              .collection('chatAccess')
              .find({ _id: { $in: keys }, status: { $in: ['approved', 'pending'] } }, { session })
              .toArray();
            for (const row of records) {
              if (invitationId(row) !== id || (row.status === 'pending' && row.requestedBy !== actor)) continue;
              await retire(db, session, row, actor, now);
            }
          }
          await rooms.updateMany(
            { id, ownerUserId: { $ne: actor }, archivedAtIso: null, memberIds: actor },
            { $pull: { memberIds: actor }, $inc: { revision: 1 } },
            { session },
          );
          await archive(db, session, room, now);
        }
        const updated = await db
          .collection('users')
          .findOne({ userId: actor }, { session, projection: { activities: 1 } });
        if (!updated) fail(503);
        const counts = menu(updated);
        return { chats: counts.chats, chatCounters: counts.chat };
      }),
    );
  } catch (e) {
    if (e.statusCode) throw e;
    fail(503);
  }
}
