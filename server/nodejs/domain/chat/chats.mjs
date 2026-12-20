import { nameUUID, integer, text, strings, fail } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import { menu } from '../accounts/profile.mjs';

const projection = { _id: 0, userId: 1, name: 1, initials: 1, gender: 1, images: 1, status: 1, profileStatus: 1 };
export function bounds(q, defaultSize = 10) {
  const offset = Number(q.cursor);
  const size = integer(String(q.limit ?? ''), defaultSize);
  return [Number.isSafeInteger(offset) && offset > 0 ? offset : 0, Math.min(100, size > 0 ? size : defaultSize)];
}
export function page(items, offset, total) {
  const end = offset + items.length;
  return { items, total, nextCursor: items.length && end < total ? String(end) : null };
}
export async function fetch(rows, match, sort, skip, limit, projection) {
  const items = await rows.find(match, { sort, skip, limit, projection }).toArray();
  const total =
    items.length < limit && (items.length || skip === 0) ? skip + items.length : await rows.countDocuments(match);
  return { items, total };
}
export async function requireChat(db, user, id) {
  const copies = await db.collection('chats').find({ id }).toArray();
  const viewer =
    copies.find((c) => c.ownerUserId === user.userId) ||
    copies.find(
      (c) =>
        c.memberIds?.includes(user.userId) ||
        (user.admin &&
          ['appSupport', 'supportCase'].includes(c.channelType) &&
          (user.workspaceGroupId ?? null) === (c.supportBaseGroupId ?? null)),
    );
  if (!viewer) fail(404);
  return { viewer, copies };
}

export async function profiles(db, ids) {
  const people = new Map(),
    values = [...new Set(ids.filter(Boolean))];
  if (values.length)
    for await (const u of db.collection('users').find({ userId: { $in: values } }, { projection }))
      people.set(u.userId, u);
  return people;
}
export const avatar = (u) => ({ id: u.userId, ...strings(u, 'initials gender') });
const member = (u) => ({ ...avatar(u), name: text(u, 'name'), imageUrl: u.images?.[0] || '', status: 'accepted' });
function chat(row, people) {
  const memberIds = row.memberIds || [];
  return {
    ...strings(row, 'id avatar title lastMessage lastSenderId'),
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
    supportCase: row.supportCase || null,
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

async function supportCases(rows, user, q, date, order, skip, limit) {
  const instants = {};
  for (const [op, value] of Object.entries(date)) {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(Z|[+-]\d\d:\d\d)$/i.test(value)) continue;
    const time = Date.parse(value);
    if (Number.isFinite(time)) instants[op] = time;
  }
  if (instants.$gte > instants.$lte) return { items: [], total: 0 };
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
  const { items, metadata } = await rows.aggregate(pipeline).next();
  return { items, total: metadata[0]?.total ?? 0 };
}

export async function listing(db, user, q, simple = false) {
  const [skip, limit] = simple ? [0, 100] : bounds(q);
  const filter = text(q, 'contextFilter');
  const match = { ownerUserId: user.userId };
  if (filter === 'contacts') match.channelType = 'contact';
  if (['appSupport', 'service'].includes(filter)) match.channelType = { $in: ['appSupport', 'supportCase'] };
  const date = {};
  if (text(q, 'rangeStartIso')) date.$gte = q.rangeStartIso;
  if (text(q, 'rangeEndIso')) date.$lte = q.rangeEndIso;
  if (Object.keys(date).length) match.dateIso = date;
  const dir = text(q, 'sortDirection').toLowerCase() === 'asc' ? 1 : -1;
  const order =
    text(q, 'sort').toLowerCase() === 'relevance' || text(q, 'secondaryFilter').toLowerCase() === 'relevant'
      ? { unread: dir, dateIso: -1, id: 1 }
      : { dateIso: dir, id: 1 };
  const rows = db.collection('chats');
  const { items, total } =
    !simple && filter === 'service' && text(q, 'adminServiceOnly').toLowerCase() === 'true'
      ? await supportCases(rows, user, q, date, order, skip, limit)
      : await fetch(rows, match, order, skip, limit);
  const people = await profiles(
      db,
      items.flatMap((r) => r.memberIds || []),
    ),
    counts = menu(user);
  return {
    ...page(
      items.map((r) => chat(r, people)),
      skip,
      total,
    ),
    chats: counts.chats,
    chatCounters: counts.chat,
  };
}
export async function byId(db, user, id) {
  const { viewer } = await requireChat(db, user, id);
  return chat(viewer, await profiles(db, viewer.memberIds || []));
}

export async function approvedPair(db, members) {
  const [a, b] = [...members].sort();
  if (
    !(await db
      .collection('contactChatAccess')
      .findOne({ _id: a.length + ':' + a + b, status: 'approved' }, { projection: { _id: 1 } }))
  )
    fail(403);
  return [a, b];
}
async function contact(req) {
  const user = await identify(req);
  const actor = text(user, 'accountUserId') || user.userId,
    target = text(req.body, 'targetUserId');
  if (!target || target === actor) fail(400);
  const db = req.db,
    ids = await approvedPair(db, [actor, target]);
  const users = new Map();
  for await (const u of db
    .collection('users')
    .find({ userId: { $in: ids } }, { projection: { ...projection, deletedAtIso: 1, workspaceGroupId: 1 } })) {
    if (!text(u, 'deletedAtIso') && text(u, 'profileStatus').toLowerCase() !== 'deleted') users.set(u.userId, u);
  }
  if (users.size !== 2 || (users.get(actor).workspaceGroupId ?? null) !== (users.get(target).workspaceGroupId ?? null))
    fail(404);
  const id = 'c-contact-' + Buffer.from(ids.join('\n')).toString('base64url'),
    dateIso = new Date().toISOString();
  const rows = db.collection('chats');
  // Reopening never overwrites the last message or either owner's unread count.
  for (const [ownerUserId, peer] of [
    [target, actor],
    [actor, target],
  ]) {
    const person = users.get(peer),
      title = text(person, 'name'),
      parts = (title || peer).split(/\s+/);
    const avatar =
      text(person, 'initials') ||
      (parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts.at(-1)[0]).toUpperCase();
    const key = { _id: 'chat-owner-copy:' + nameUUID(ownerUserId + '|' + id) };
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
    if (ownerUserId === actor)
      return chat(await rows.findOneAndUpdate(key, update, { upsert: true, returnDocument: 'after' }), users);
    await rows.updateOne(key, update, { upsert: true });
  }
}
export function chats(app) {
  const root = '/activities/chats';
  const actor = async (req) => {
    const u = await identify(req);
    if (!('userId' in req.query)) fail(400);
    return u;
  };
  app.post(root + '/contact', contact);
  app.get(root, async (req) => (await listing(req.db, await actor(req), req.query, true)).items);
  app.get(root + '/page', async (req) => listing(req.db, await actor(req), req.query));
  app.get(root + '/by-id/:id', async (req) => byId(req.db, await actor(req), req.params.id));
  app.get(root + '/:id/members/page', async (req) => {
    const { viewer } = await requireChat(req.db, await actor(req), req.params.id);
    const [offset, size] = bounds(req.query);
    if (req.query.pendingOnly === 'true') return page([], offset, 0);
    const { items, total } = await fetch(
      req.db.collection('users'),
      { userId: { $in: viewer.memberIds || [] } },
      { userId: 1 },
      offset,
      size,
      projection,
    );
    return page(items.map(member), offset, total);
  });
  app.get(root + '/:id/header-sync', async (req) => {
    const user = await actor(req),
      { viewer } = await requireChat(req.db, user, req.params.id),
      counts = menu(user);
    const { revision, ownerStatus, unread, lastMessage, lastSenderId, dateIso, contextStartAtIso, contextEndAtIso } =
      chat(viewer, new Map());
    return {
      revision,
      ownerStatus,
      unread,
      lastMessage,
      lastSenderId,
      dateIso,
      contextStartAtIso,
      contextEndAtIso,
      changed: revision !== Number(req.query.knownRevision),
      chats: counts.chats,
      chatCounters: counts.chat,
    };
  });
}
