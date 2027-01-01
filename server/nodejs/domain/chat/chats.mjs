import { chatDate } from './preview.mjs';
import { MongoError } from 'mongodb';
import { ownerKey, leave, accessFields, available, blockedIds, profileStrings, card, changeAccess, invitationId, requestRoomId, pairId } from './access.mjs';
import { integer, text, strings, fail } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import { menu } from '../accounts/profile.mjs';

const projection = { _id: 0, userId: 1, name: 1, initials: 1, gender: 1, images: 1, status: 1, profileStatus: 1 };
function pageFlags(q) {
  function flag(raw = '') {
    if (['', '0', 'f', 'F', 'false', 'False', 'FALSE'].includes(raw)) return false;
    if (['1', 't', 'T', 'true', 'True', 'TRUE'].includes(raw)) return true;
    fail(400);
  }
  return { admin: flag(q.adminServiceOnly), pending: flag(q.pendingOnly) };
}

function knownRevision(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^[+-]?\d+$/.test(value)) fail(400);
  const number = BigInt(value);
  if (BigInt.asIntN(64, number) !== number) fail(400);
  return number;
}

export function bounds(q, defaultSize = 10) {
  const offset = /^\+?\d+$/.test(String(q.cursor).trim()) ? Number(q.cursor) : 0;
  const size = integer(String(q.limit ?? ''), defaultSize);
  return [offset <= 2147483647 ? offset : 0, Math.min(100, size > 0 ? size : defaultSize)];
}
export function page(items, offset, total) {
  const end = offset + items.length;
  return { items, total: Math.min(total, 2147483647), nextCursor: items.length && end < total ? String(end) : null };
}
export function readCursor(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('{')) return null;
  try {
    // JSON.parse normally turns 1.0 and 1e0 into indistinguishable integer values.
    const { id, at, unread } = JSON.parse(raw, (key, value, context) =>
      key === 'unread' && typeof value === 'number' && /[.eE]/.test(context.source) ? NaN : value,
    );
    if (!id || typeof id !== 'string' || (at != null && typeof at !== 'string')) return null;
    if (unread != null && (!Number.isInteger(unread) || unread < -2147483648 || unread > 2147483647)) return null;
    return { id, at, unread: unread ?? null };
  } catch {
    return null;
  }
}

function after(sort, anchor) {
  if (!anchor) return null;
  const { id, at, unread } = anchor;
  if (sort.userId) return { userId: { $gt: id } };
  if (!at) return null;
  if (sort.sentAtIso) return { $or: [{ sentAtIso: { $lt: at } }, { sentAtIso: at, id: { $lt: id } }] };
  if (!sort.unread)
    return { $or: [{ dateIso: { [sort.dateIso === 1 ? '$gt' : '$lt']: at } }, { dateIso: at, id: { $gt: id } }] };
  const rows = [
    { unread, dateIso: { $lt: at } },
    { unread, dateIso: at, id: { $gt: id } },
  ];
  if (unread !== null) {
    rows.push({ unread: { [sort.unread === 1 ? '$gt' : '$lt']: unread } });
    if (sort.unread === -1) rows.push({ unread: null });
  } else if (sort.unread === 1) rows.push({ unread: { $ne: null } });
  return { $or: rows };
}

export async function fetch(rows, match, sort, skip, limit, anchor, projection) {
  const next = after(sort, anchor);
  const items = await rows
    .find(next ? { $and: [match, next] } : match, { sort, skip, limit: next ? limit + 1 : limit, projection })
    .toArray();
  const total =
    !next && items.length < limit && (items.length || skip === 0)
      ? skip + items.length
      : await rows.countDocuments(match);
  const more = next ? items.length > limit : items.length && skip + items.length < total;
  if (items.length > limit) items.pop();
  let nextCursor = null;
  if (more) {
    const last = items.at(-1);
    if (sort.dateIso && !last.dateIso) return { items, total, nextCursor: next ? null : String(skip + items.length) };
    nextCursor = JSON.stringify(
      sort.userId
        ? { id: last.userId }
        : sort.sentAtIso
          ? { id: last.id, at: last.sentAtIso || undefined }
          : { id: last.id, at: last.dateIso, unread: last.unread ?? undefined },
    );
  }
  return { items, total, nextCursor };
}
function isSupportCase(row) {
  return text(row, 'channelType').toLowerCase() === 'supportcase' || row.supportCase != null ||
    text(row, 'id').startsWith('c-support-admin-');
}

function supportCaseView(row) {
  if (!isSupportCase(row)) return null;
  const record = row.supportCase;
  const status = text(record, 'status').toLowerCase();
  const assignee = record?.assignee;
  return {
    status: ['warned', 'picked', 'solved', 'blocked'].includes(status) ? status : 'pending',
    assignee: text(assignee, 'userId') ? strings(assignee, 'userId name initials') : null,
    updatedAtIso: text(record, 'updatedAtIso'),
  };
}

function canViewCopy(row, user) {
  if ((isSupportCase(row) && (user.admin || isChatAdmin(user))) || (text(row, 'channelType') === 'appSupport' && user.admin))
    return text(user, 'workspaceGroupId') === text(row, 'supportBaseGroupId');
  return profileStrings(row.memberIds).includes(user.userId);
}

export async function requireChat(db, user, id, history = false, missingStatus = 404) {
  id = id.trim();
  if (!id) fail(missingStatus);
  const parent = text(user, 'accountUserId');
  if (parent && parent !== user.userId) {
    const room = await db.collection('chats').findOne({ ownerUserId: parent, id, channelType: 'contact' });
    if (room?.channelType === 'contact') {
      user = await db.collection('users').findOne({ userId: parent });
      if (user?.userId !== parent) fail(401);
    }
  }
  if (!user.userId) fail(401);
  const copies = await db.collection('chats').find({ id, archivedAtIso: null }).toArray();
  const viewer =
    copies.find((c) => c.ownerUserId === user.userId) ||
    copies.find((c) => canViewCopy(c, user));
  if (!viewer && history) {
    const archived = await db
      .collection('chats')
      .findOne({ id, ownerUserId: user.userId, archivedAtIso: { $ne: null } });
    if (archived?.ownerUserId === user.userId &&
        messageInstant(archived.archivedAtIso))
      return { viewer: { ...archived, memberIds: [] }, copies: [], actor: user };
  }
  if (!viewer) fail(missingStatus);
  if (viewer.channelType !== 'contact' || viewer.contactGroup || viewer.memberIds?.length !== 2)
    return { viewer, copies, actor: user };
  const [a, b] = viewer.memberIds;
  let peers;
  try {
    peers = await profiles(db, [a, b], accessFields);
  } catch (error) {
    if (error instanceof MongoError) fail(503);
    throw error;
  }
  if (blockedIds(peers.get(a) || {}).includes(b) || blockedIds(peers.get(b) || {}).includes(a)) fail(missingStatus);
  return { viewer, copies, peers, actor: user };
}

export async function profiles(db, ids, extra = {}) {
  const people = new Map(),
    values = [...new Set(ids.filter(Boolean))];
  if (values.length)
    for await (const u of db
      .collection('users')
      .find({ userId: { $in: values } }, { projection: { ...projection, ...extra } }))
      people.set(u.userId, u);
  return people;
}
export function chatInitials(person, name) {
  const initials = text(person, 'initials');
  if (initials) return initials;
  const parts = name.trim().split(/\s+/).map(part => [...part]);
  if (!parts[0].length) return 'CH';
  return (parts.length === 1 ? parts[0].slice(0, 2).join('') : parts[0][0] + parts.at(-1)[0]).toUpperCase();
}
export const avatar = (u) => ({ id: u.userId, ...strings(u, 'initials gender') });
function member(user) {
  const id = text(user, 'userId');
  const name = text(user, 'name') || id;
  const initials = text(user, 'initials') || name.split(/\s+/, 2).map(word => [...word][0]).join('').toUpperCase();
  const gender = text(user, 'gender').toLowerCase() === 'woman' ? 'woman' : 'man';
  return { id, name, initials, gender, imageUrl: profileStrings(user.images)[0] ?? null, status: 'accepted' };
}
function roomProfiles(row) {
  return [...profileStrings(row.memberIds), text(row, 'lastSenderId'), text(row, 'lastSubjectUserId')].filter(Boolean);
}

export function visibility(people, viewer, row) {
  const excluded = new Set(blockedIds(viewer));
  const hidden = id => excluded.has(id) || blockedIds(people.get(id) ?? {}).includes(viewer.userId);
  const ids = profileStrings(row.memberIds);
  const shared = id => ids.includes(id) && ids.includes(viewer.userId);
  function notice(action, subject) {
    if (!subject) return action;
    const person = people.get(subject);
    const name = text(person, 'name');
    const anonymous = !name || text(person, 'status').toLowerCase() === 'd' ||
      text(person, 'profileStatus').toLowerCase() === 'deleted' || (!shared(subject) && hidden(subject));
    return (anonymous ? 'A member' : name) + ' ' + action;
  }
  return { ids, hidden, shared, notice };
}

function chat(row, people, viewer, extended = false) {
  const { ids, hidden, notice } = visibility(people, viewer, row);
  const memberIds = ids.filter(id => !hidden(id));
  const summary = strings(row, 'id avatar title lastMessage lastSenderId');
  summary.lastMessage = notice(summary.lastMessage, text(row, 'lastSubjectUserId'));
  if (hidden(summary.lastSenderId)) summary.lastSenderId = '';
  if (row.channelType === 'contact' && memberIds.length !== ids.length) summary.title = summary.avatar = '';
  return {
    ...summary,
    ...(row.contactGroup && { contactGroup: true }),
    ...(row.invitedByUserId && row.ownerUserId === viewer.userId &&
      row.invitedByUserId !== row.ownerUserId &&
      memberIds.includes(row.invitedByUserId) && { invitedByUserId: row.invitedByUserId }),
    ...(extended && {
      ...strings(row, 'eventId subEventId groupId'),
      caseOfferId: row.caseOfferId || null,
      metrics: null,
      navigationContext: null,
    }),
    memberIds,
    members: memberIds
      .map((id) => people.get(id))
      .filter(Boolean)
      .map(member),
    dateIso: row.dateIso || null,
    contextStartAtIso: row.contextStartAtIso || null,
    contextEndAtIso: row.contextEndAtIso || null,
    channelType: row.channelType || null,
    ownerId: row.ownerId || null,
    ownerStatus: row.ownerStatus || null,
    distanceKm: row.distanceKm ?? null,
    distanceMetersExact: row.distanceMetersExact ?? null,
    supportCase: supportCaseView(row),
    unread: Math.max(0, row.unread || 0),
    revision: Math.max(1, row.revision || 0),
  };
}

export function isChatAdmin(user) {
  return (
    text(user, 'hostTier').toLowerCase() === 'admin' ||
    text(user, 'statusText').toLowerCase() === 'admin workspace' ||
    ['admin-demo-ava', 'admin-demo-noel'].includes(user.userId)
  );
}

export function messageInstant(value) {
  const parsed = chatDate(value, true);
  // Date alone would treat a later edit within the same millisecond as visible.
  return parsed && new Date(parsed.time).toISOString().slice(0, 19) + '.' + parsed.fraction.padEnd(9, '0');
}

function pageInstants(date) {
  const instants = {};
  for (const [op, value] of Object.entries(date)) {
    const parsed = chatDate(value, false);
    if (parsed) instants[op] = parsed.time;
  }
  return instants;
}

async function supportCases(rows, user, q, instants, order, skip, limit) {
  if (!isChatAdmin(user)) fail(403);
  const selected = {};
  for (const [op, time] of Object.entries(instants)) {
    selected.dateIso ??= {};
    selected.dateIso[op] = new Date(time).toISOString().replace(/\.000Z$/, 'Z');
  }
  const status = text(q, 'supportCaseFilter').toLowerCase();
  if (['pending', 'warned', 'picked', 'solved', 'blocked'].includes(status)) selected['supportCase.status'] = status;
  // Other copies can be newer or have a different status. Select the viewer's copy first.
  const pipeline = [
    {
      $match: {
        channelType: { $in: ['appSupport', 'supportCase'] },
        supportBaseGroupId: user.workspaceGroupId ?? null,
        'supportCase.status': { $exists: true },
        id: { $type: 'string', $ne: '' },
      },
    },
    { $addFields: { _viewer: { $eq: ['$ownerUserId', { $literal: user.userId }] } } },
    { $sort: { _viewer: -1, dateIso: -1, _id: 1 } },
    { $group: { _id: '$id', selected: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$selected' } },
  ];
  if (Object.keys(selected).length) pipeline.push({ $match: selected });
  pipeline.push({
    $facet: {
      metadata: [{ $count: 'total' }],
      items: [{ $sort: order }, { $skip: skip }, { $limit: limit }],
    },
  });
  const result = await rows.aggregate(pipeline).next();
  return { items: result?.items ?? [], total: result?.metadata[0]?.total ?? 0 };
}

export async function listing(db, user, q, simple = false) {
  if (simple) q = { limit: 100 };
  const { admin } = pageFlags(q);
  const [skip, limit] = bounds(q);
  const filter = text(q, 'contextFilter');
  const match = { ownerUserId: user.userId, archivedAtIso: null };
  const channels = [];
  for (const key of filter.split(',')) {
    if (key === 'contacts') channels.push('contact');
    if (key === 'appSupport' || key === 'service') channels.push('appSupport', 'supportCase');
  }
  if (channels.length) match.channelType = channels.length === 1 ? channels[0] : { $in: channels };
  const date = {};
  if (text(q, 'rangeStartIso')) date.$gte = text(q, 'rangeStartIso');
  if (text(q, 'rangeEndIso')) date.$lte = text(q, 'rangeEndIso');
  if (Object.keys(date).length) match.dateIso = date;
  const dir = text(q, 'sortDirection').toLowerCase() === 'asc' ? 1 : -1;
  const order =
    text(q, 'sort').toLowerCase() === 'relevance' || text(q, 'secondaryFilter').toLowerCase() === 'relevant'
      ? { unread: dir, dateIso: -1, id: 1 }
      : { dateIso: dir, id: 1 };
  const counts = menu(user);
  const instants = pageInstants(date);
  if (!text(user, 'userId') || (instants.$gte && instants.$lte && instants.$gte > instants.$lte))
    return { ...page([], skip, 0), chats: counts.chats, chatCounters: counts.chat };
  const rows = db.collection('chats');
  const { items, total, nextCursor } =
    filter === 'service' && admin
      ? await supportCases(rows, user, q, instants, order, skip, limit)
      : await fetch(rows, match, order, skip, limit, readCursor(q.cursor));
  const people = await profiles(db, items.flatMap(roomProfiles), accessFields);
  return {
    ...page(
      items.map((r) => chat(r, people, user)),
      skip,
      total,
    ),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    chats: counts.chats,
    chatCounters: counts.chat,
  };
}
export async function byId(db, user, id) {
  const { viewer, peers, actor } = await requireChat(db, user, id);
  return chat(viewer, peers || await profiles(db, roomProfiles(viewer), accessFields), actor);
}

export async function approvedPair(db, members) {
  const ids = [...members].sort();
  const pair = pairId(ids);
  const permission = await db
    .collection('chatAccess')
    .findOne({ _id: pair, status: 'approved' }, { projection: { version: 1 } });
  if (!permission) fail(403);
  return { ids, version: permission.version };
}

async function directChat(db, actor, target) {
  const ids = [actor, target];
  const rows = await db
    .collection('chats')
    .find({
      channelType: 'contact',
      contactGroup: { $ne: true },
      archivedAtIso: null,
      ownerUserId: { $in: ids },
      memberIds: { $all: ids, $size: 2 },
    })
    .toArray();
  const shared = new Set(rows.filter((r) => r.ownerUserId === target).map((r) => r.id));
  return rows.find((r) => r.ownerUserId === actor && shared.has(r.id));
}

async function contact(req) {
  const user = await identify(req);
  const actor = text(user, 'accountUserId') || text(user, 'userId'),
    target = text(req.body, 'targetUserId');
  if (!actor) fail(401);
  if (!target || target === actor) fail(400);
  const db = req.db,
    { ids, version } = await approvedPair(db, [actor, target]);
  const users = await profiles(db, ids, accessFields);
  if (!available(users.get(actor), users.get(target)) || !available(users.get(target), users.get(actor))) fail(404);
  const current = await directChat(db, actor, target);
  if (current) return byId(db, { userId: actor }, current.id);
  const id = requestRoomId(ids, version),
    dateIso = new Date().toISOString();
  const rows = db.collection('chats');
  // Reopening never overwrites the last message or either owner's unread count.
  for (const [index, ownerUserId] of ids.entries()) {
    const peer = ids[1 - index];
    const person = users.get(peer),
      title = text(person, 'name');
    const avatar = chatInitials(person, title || peer);
    const key = { _id: ownerKey(ownerUserId, id) };
    const update = {
      $setOnInsert: {
        id,
        ownerUserId,
        channelType: 'contact',
        memberIds: ids,
        title,
        avatar,
        lastMessage: '',
        lastSenderId: '',
        unread: 0,
        revision: 1,
        dateIso,
      },
    };
    await rows.updateOne(key, update, { upsert: true });
  }
  return byId(db, { userId: actor }, id);
}
async function snapshot(db, owner, target, group) {
  let room;
  const id = text(owner, 'userId');
  if (!id || id === 'anonymousUser') fail(401);
  const now = Date.now(),
    rows = [];
  for await (const r of db.collection('chatAccess').find({ $or: [{ leftUserId: id }, { rightUserId: id }] })) {
    if (r.status === 'archived') continue;
    if (
      r.eventId &&
      (r.rightUserId !== id || r.status !== 'pending' || (r.expiresAtIso && !(Date.parse(r.expiresAtIso) > now)))
    )
      continue;
    rows.push(r);
  }
  const peerId = (r) => (r.leftUserId === id ? r.rightUserId : r.leftUserId);
  const hidden = blockedIds(owner);
  const excluded = new Set(hidden);
  const users = await profiles(db, rows.map(peerId), accessFields);
  users.set(id, owner);
  const records = [];
  for (const r of rows) {
    const peer = users.get(peerId(r));
    if (!available(owner, peer, excluded)) continue;
    if (!r.eventId && peer.userId === target && (r.groupChatId || '') === group) {
      const pending = r.status === 'pending' && r.requestedBy === id;
      if (pending || r.status === 'approved') {
        room = group || pending
          ? await db.collection('chats').findOne({ id: invitationId(r), ownerUserId: id, archivedAtIso: null })
          : await directChat(db, id, target);
      }
    }
    const record = {
      id: String(r._id),
      ...strings(r, 'requestedBy status requestedAtIso'),
      decidedAtIso: r.decidedAtIso ?? null,
      version: r.version ?? null,
      contact: {
        ...card(peer),
        userId: peer.userId,
        gender: text(peer, 'gender') === 'woman' ? 'woman' : 'man',
        headline: '',
        createdAtIso: r.requestedAtIso ?? '',
        updatedAtIso: r.decidedAtIso ?? r.requestedAtIso ?? '',
        methods: [],
      },
    };
    for (const key of ['eventId', 'message', 'groupChatId']) if (r[key]) record[key] = r[key];
    records.push(record);
  }
  records.sort((a, b) => b.requestedAtIso.localeCompare(a.requestedAtIso));
  return {
    records,
    contacts: [],
    pendingCount: Math.max(0, owner.contactRequestsPending || 0),
    blockedCount: hidden.length,
    ...(room && { chat: chat(room, users, owner, true) }),
  };
}

export function accessRead(handler) {
  return async (req) => {
    try {
      return await handler(req);
    } catch (error) {
      if (error instanceof MongoError) fail(503);
      throw error;
    }
  };
}

export function chats(app) {
  const root = '/activities/chats';
  const actor = async (req) => {
    const u = await identify(req);
    if (!('userId' in req.query)) fail(400);
    return u;
  };
  app.get('/navigator/chat-access', accessRead(async (req) => snapshot(req.db, await identify(req))));
  app.put('/navigator/chat-access/:userId', accessRead(async (req) => {
    const owner = await identify(req);
    const target = req.params.userId.trim();
    const { group, pendingCount, blockedUserIds } = await changeAccess(req, owner.userId, target);
    if (blockedUserIds) owner.blockedUserIds = blockedUserIds;
    if (pendingCount != null) owner.contactRequestsPending = pendingCount;
    return snapshot(req.db, owner, target, group);
  }));
  app.get('/navigator/contacts/blocked', accessRead(async (req) => {
    const ids = blockedIds(await identify(req));
    pageFlags(req.query);
    const [offset, size] = bounds(req.query);
    const selected = ids.slice(offset, offset + size);
    const users = await profiles(req.db, selected, { city: 1 });
    return page(
      selected.map((id) => (users.has(id) ? card(users.get(id)) : { id })),
      offset,
      ids.length,
    );
  }));
  app.post(root + '/contact', accessRead(contact));
  app.post(root + '/:id/leave', async (req) => leave(req.db, await identify(req), req.params.id));
  app.get(root, accessRead(async (req) => (await listing(req.db, await actor(req), req.query, true)).items));
  app.get(root + '/page', accessRead(async (req) => listing(req.db, await actor(req), req.query)));
  app.get(root + '/by-id/:id', accessRead(async (req) => byId(req.db, await actor(req), req.params.id)));
  app.get(root + '/:id/members/page', accessRead(async (req) => {
    const owner = await actor(req);
    const { pending } = pageFlags(req.query);
    const [offset, size] = bounds(req.query);
    const { viewer, actor: user } = await requireChat(req.db, owner, req.params.id);
    const ids = [...new Set(profileStrings(viewer.memberIds))];
    if (!ids.length || pending) return page([], offset, 0);
    const { items, total, nextCursor } = await fetch(
      req.db.collection('users'),
      { userId: { $in: ids, $nin: blockedIds(user) }, blockedUserIds: { $ne: user.userId } },
      { userId: 1 },
      offset,
      size,
      readCursor(req.query.cursor),
      projection,
    );
    return { items: items.map(member), total: Math.min(total, 2147483647), nextCursor };
  }));
  app.get(root + '/:id/header-sync', accessRead(async (req) => {
    const owner = await actor(req);
    const known = knownRevision(req.query.knownRevision);
    if (!req.params.id.trim()) fail(400);
    const { viewer, peers, actor: user } = await requireChat(req.db, owner, req.params.id),
      counts = menu(user);
    if (viewer.ownerUserId !== user.userId) fail(404);
    const { revision, ownerStatus, unread, lastMessage, dateIso, contextStartAtIso, contextEndAtIso } =
      chat(viewer, peers || await profiles(req.db, [text(viewer, 'lastSubjectUserId')], accessFields), user);
    let lastSenderId = text(viewer, 'lastSenderId') || null;
    if (!peers && lastSenderId && lastSenderId !== user.userId) {
      const match = { userId: lastSenderId, blockedUserIds: { $ne: user.userId } };
      if (blockedIds(user).includes(lastSenderId) || !await req.db.collection('users').findOne(match, { projection: { _id: 1 } }))
        lastSenderId = null;
    }
    return {
      revision,
      ownerStatus,
      unread,
      lastMessage,
      lastSenderId,
      dateIso,
      contextStartAtIso,
      contextEndAtIso,
      changed: BigInt(revision) !== known,
      chats: counts.chats,
      chatCounters: counts.chat,
    };
  }));
}
