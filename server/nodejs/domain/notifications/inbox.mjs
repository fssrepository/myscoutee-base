import { MongoError, ObjectId } from 'mongodb';
import { fail, integer, strings, text } from '../../common/bootstrap.mjs';
import { chatDate } from '../chat/preview.mjs';
import { identify } from '../accounts/session.mjs';
const key = (value) => (ObjectId.isValid(value) ? new ObjectId(value) : value);
export const unread = (db, recipientUserId, session) =>
  db
    .collection('userNotifications')
    .countDocuments({ recipientUserId, readAtIso: null, hiddenByBlock: { $ne: true } }, { session });
async function records(db, rows) {
  const ids = [...new Set(rows.map(r => text(r, 'senderUserId')).filter(Boolean))];
  const senders = new Map();
  if (ids.length)
    for await (const u of db
      .collection('users')
      .find({ userId: { $in: ids } }, { projection: { userId: 1, name: 1, images: 1 } }))
      senders.set(u.userId, u);
  return rows.map((r) => {
    const senderUserId = text(r, 'senderUserId');
    const sender = senders.get(senderUserId),
      payload = r.payload || {};
    return {
      ...strings(r, 'recipientUserId kind category title message actionPath sourceType sourceId'),
      id: String(r._id),
      createdAtIso: text(r, 'createdDate'),
      readAtIso: text(r, 'readAtIso') || null,
      senderUserId: senderUserId || null,
      senderName: text(sender, 'name') || text(payload, 'senderName') || null,
      senderAvatarUrl: sender?.images?.find(image => typeof image === 'string' && image.trim())?.trim() || text(payload, 'senderAvatarUrl') || null,
      payload,
      occurrenceCount: Math.max(1, r.occurrenceCount || 0),
      revision: Math.max(1, r.revision || 0),
    };
  });
}
function notificationBucket(value) {
  const name = value.trim().toLowerCase() || 'new';
  if (!['new', 'all'].includes(name)) fail(400);
  return name;
}

export async function page(db, user, q, sync = false) {
  const recipientUserId = user.userId,
    bucket = notificationBucket(text(q, 'bucket')),
    workspace = text(q, 'workspace');
  const rows = db.collection('userNotifications');
  const limit = Math.min(50, Math.max(1, integer(String(q?.limit ?? ''), 20)));
  const query = { recipientUserId, hiddenByBlock: { $ne: true } };
  if (bucket === 'new') query.readAtIso = null;
  if (workspace && workspace !== 'all') query['payload.workspaceGroupId'] = workspace === 'main' ? null : workspace;
  const known = sync ? q?.knownItems || [] : [];
  if (!Array.isArray(known) || known.length > 500) fail(400);
  let tail = sync ? q?.loadedTail : null;
  const token = sync ? '' : text(q, 'cursor');
  if (token) {
    const cursor = token.replace(/=+$/, '');
    if (!/^[\w-]+$/.test(cursor) || cursor.length % 4 === 1) fail(400);
    const parts = Buffer.from(cursor, 'base64url').toString().split('\n');
    if (parts.length !== 3 || notificationBucket(parts[0]) !== bucket || !chatDate(parts[1], true) || !parts[2].trim()) fail(400);
    tail = { id: parts[2].trim(), createdAtIso: parts[1] };
  }
  const total = await rows.countDocuments(query);
  const unreadCount =
    bucket === 'new' && !('payload.workspaceGroupId' in query) ? total : await unread(db, recipientUserId);
  const summary = { total, unreadCount: Math.min(2147483647, unreadCount), muted: user.notificationPreferences?.muted === true };
  const match = { ...query };
  const date = text(tail, 'createdAtIso'),
    last = text(tail, 'id');
  if (date && last)
    match.$or = [
      { createdDate: { [sync ? '$gt' : '$lt']: date } },
      { createdDate: date, _id: { [sync ? '$gte' : '$lt']: key(last) } },
    ];
  const loaded = await rows
    .find(match, { sort: { createdDate: -1, _id: -1 }, limit: sync ? Math.min(500, known.length + limit) : limit + 1 })
    .toArray();
  if (sync) {
    const revisions = new Map(known.filter((k) => text(k, 'id')).map((k) => [k.id, Math.max(1, k.revision || 0)]));
    const cached = new Map();
    if (revisions.size)
      for await (const row of rows.find({ ...query, _id: { $in: [...revisions.keys()].map(key) } }))
        cached.set(String(row._id), row);
    const removedIds = [...revisions.keys()].filter((id) => !cached.has(id));
    for (const row of loaded) cached.set(String(row._id), row);
    const changed = [...cached.values()].filter((r) => revisions.get(String(r._id)) !== Math.max(1, r.revision || 0));
    return { ...summary, removedIds, upserts: await records(db, changed) };
  }
  let nextCursor = null;
  if (loaded.length > limit) {
    loaded.pop();
    const edge = loaded.at(-1);
    nextCursor = Buffer.from([bucket, edge.createdDate, edge._id].join('\n')).toString('base64url');
  }
  return { ...summary, nextCursor, records: await records(db, loaded) };
}
function authenticated(handle) {
  return async req => {
    try {
      const user = await identify(req);
      if (!text(user, 'userId')) fail(401);
      return await handle(req, user);
    } catch (error) {
      if (error instanceof MongoError) fail(503);
      throw error;
    }
  };
}

export function inbox(app) {
  app.get('/notifications', authenticated((req, user) => page(req.db, user, req.query)));
  app.post('/notifications/sync', authenticated((req, user) => page(req.db, user, req.body, true)));
  app.post('/notifications/:id/read', authenticated(async (req, { userId }) => {
    const id = text(req.params, 'id');
    if (!id) fail(400);
    const rows = req.db.collection('userNotifications');
    const query = { recipientUserId: userId, hiddenByBlock: { $ne: true }, _id: key(id) },
      ts = new Date().toISOString();
    const update = [
      {
        $set: {
          updatedUser: { $literal: userId },
          readAtIso: ts,
          updatedDate: ts,
          revision: { $add: [{ $ifNull: ['$revision', 1] }, 1] },
        },
      },
    ];
    let row = await rows.findOneAndUpdate({ ...query, readAtIso: null }, update, { returnDocument: 'after' });
    if (row) await req.db.collection('users').updateOne({ userId }, { $inc: { 'activities.notifications': -1 } });
    else row = await rows.findOne(query);
    if (!row) fail(404);
    const unreadCount = Math.min(2147483647, await unread(req.db, userId));
    return { notification: (await records(req.db, [row]))[0], unreadCount };
  }));
  app.put('/notifications/preferences', authenticated(async (req, { userId }) => {
    const muted = req.body?.muted;
    if (typeof muted !== 'boolean') fail(400);
    await req.db.collection('users').updateOne({ userId }, { $set: { 'notificationPreferences.muted': muted } });
    return { muted };
  }));
}

export async function hideSender(db, session, recipientUserId, senderUserId, hidden) {
  const update = hidden ? { $set: { hiddenByBlock: true } } : { $unset: { hiddenByBlock: '' } };
  const changed = await db
    .collection('userNotifications')
    .updateMany({ recipientUserId, senderUserId }, update, { session });
  if (changed.matchedCount) {
    const count = await unread(db, recipientUserId, session);
    await db
      .collection('users')
      .updateOne({ userId: recipientUserId }, { $set: { 'activities.notifications': count } }, { session });
  }
}
