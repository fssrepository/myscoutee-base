import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { segment, validate } from '../media/assets.mjs';
import { messagePreview, order } from '../chat/preview.mjs';
import { removeVotes } from '../chat/polls.mjs';
import { adjustPending } from './lifecycle.mjs';
const policy = JSON.parse(readFileSync(new URL('../../../resources/accounts/erasure.json', import.meta.url)));
export function retention() {
  const days = Number(process.env.USERS_ACCOUNT_PURGE_WINDOW_DAYS ?? 30);
  return Number.isInteger(days) ? Math.max(1, Math.min(365, days)) : 30;
}
const stamp = (ms) => new Date(ms).toISOString();
const matches = (fields, user) => ({ $or: fields.map((k) => ({ [k]: user })) });
async function enqueue(db, uid, refs, at) {
  const owner = segment(uid),
    keys = new Set();
  if (!owner) return;
  for (const ref of refs) {
    if (typeof ref !== 'string' || !URL.canParse(ref, 'http://localhost')) continue;
    const url = new URL(ref, 'http://localhost');
    if (!/\/media\/(private|public)$/.test(url.pathname)) continue;
    const key = url.searchParams.get('key') || '';
    const parts = key.replace(/^(public\/demo|private)\//, '').split('/');
    if (parts.length < 3 || parts[1] !== owner || !['images', 'audio', 'voice', 'documents'].includes(parts[0]))
      continue;
    validate(key);
    if (parts[0] === 'images' && policy.variants.includes(parts.at(-1))) {
      for (const v of policy.variants) keys.add(key.slice(0, key.lastIndexOf('/') + 1) + v);
    } else keys.add(key);
  }
  if (keys.size)
    await db.collection('mediaDeletions').bulkWrite(
      [...keys].map((key) => ({
        updateOne: {
          filter: {
            _id: createHash('md5')
              .update('null\n' + key)
              .digest('hex'),
          },
          update: {
            $setOnInsert: { key, baseGroupId: null, status: 'pending', attempts: 0, createdAt: at, nextAttemptAt: at },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
}
export async function redactReplies(rows, msg) {
  if (msg.id) await rows.updateMany(
    { chatId: msg.chatId, 'replyTo.id': msg.id },
    { $set: policy.deletedQuote, $unset: { 'replyTo.senderId': '', 'replyTo.subjectUserId': '' } },
  );
}

export const hiddenPreview = {
  $set: { lastMessage: 'Message unavailable', lastSenderId: '' },
  $unset: { lastSubjectUserId: '' },
};

export async function chats(db, uid, at) {
  uid = uid.trim();
  if (!uid) return;
  const rows = db.collection('chatMessages'), rooms = db.collection('chats');
  const owned = await rooms.distinct('id', matches(['ownerUserId', 'memberIds', 'lastSenderId', 'lastSubjectUserId'], uid));
  const activity = await rows.distinct('chatId', matches(
    ['messageSenderUserIds', 'messageReadByUserIds', 'messageReactionUserIds', 'pollVoterUserIds'], uid,
  ));
  const ids = new Set([...owned, ...activity].filter(id => typeof id === 'string').map(id => id.trim()).filter(Boolean));
  for await (const msg of rows.find(
    { 'senderAvatar.id': uid },
    { projection: { attachments: 1, id: 1, chatId: 1, deletedAtIso: 1 } },
  )) {
    await enqueue(
      db,
      uid,
      (msg.attachments || []).flatMap((a) => [a.url, a.previewUrl]),
      at,
    );
    const deleted = { ...policy.deletedMessage };
    if (!msg.deletedAtIso) Object.assign(deleted, { deletedAtIso: stamp(at), deletedByUserId: uid });
    await rows.updateOne({ _id: msg._id, 'senderAvatar.id': uid }, { $set: deleted });
    // Hide the source before redacting existing references, including pending replies.
    await redactReplies(rows, msg);
  }
  for await (const msg of rows.find({ pollVoterUserIds: uid }, { projection: { attachments: 1 } })) {
    const attachments = (msg.attachments || []).map(item => removeVotes(item, id => id === uid));
    const r = await rows.updateOne(
      { _id: msg._id, attachments: msg.attachments },
      { $set: { attachments }, $pull: { pollVoterUserIds: uid } },
    );
    if (!r.matchedCount) throw Error('poll changed');
  }
  await rows.updateMany(
    matches(['messageReadByUserIds', 'messageReactionUserIds', 'readBy.id', 'reactions.userId'], uid),
    {
      $pull: {
        messageReadByUserIds: uid,
        messageReactionUserIds: uid,
        readBy: { id: uid },
        reactions: { userId: uid },
      },
    },
  );
  await rows.updateMany({ pinnedByUserId: uid }, { $set: { pinnedByUserId: '', pinnedAtIso: '' } });
  await rows.updateMany({ deletedByUserId: uid }, { $set: { deletedByName: policy.deletedMessage.deletedByName } });
  await rooms.updateMany({ memberIds: uid }, { $pull: { memberIds: uid } });
  for (const id of ids) {
    const latest = await rows.findOne({ chatId: id }, { sort: order });
    const fields = messagePreview(latest || {});
    delete fields.dateIso;
    await rooms.updateMany({ id, archivedAtIso: null }, { $set: fields });
    await rooms.updateMany(
      { id, archivedAtIso: { $ne: null }, ...matches(['lastSenderId', 'lastSubjectUserId'], uid) },
      hiddenPreview,
    );
  }
}
async function clean(db, user, at) {
  const uid = user.userId;
  await enqueue(db, uid, user.images || [], at);
  await chats(db, uid, at);
  for (const [name, fields] of Object.entries(policy.remove))
    await db.collection(name).deleteMany(matches(fields, uid));
  for (const [name, fields] of Object.entries(policy.anonymize)) {
    for (const field of fields)
      await db.collection(name).updateMany({ [field]: uid }, { $set: { [field]: 'deleted-user' } });
  }
  await db
    .collection('userNotifications')
    .updateMany(matches(policy.senderFields, uid), { $set: policy.redactedNotification });
}
export async function purge(db, demo, at) {
  const ts = stamp(at),
    jobs = db.collection('accountPurgeJobs'),
    users = db.collection('users');
  let count = 0;
  const due = {
    baseGroupId: null,
    $or: [
      { status: 'pending' },
      { status: 'failed', nextRetryAtIso: { $lte: ts } },
      { status: 'running', lockedUntilIso: { $lte: ts } },
    ],
  };
  const scope = {
    profileStatus: { $in: ['deleted', 'onboarding'] },
    deletedAtIso: { $gt: '', $lte: stamp(+at - retention() * 86400000) },
  };
  for await (const { userId } of users.find(scope, { projection: { userId: 1 } })) {
    if (!userId) continue;
    await jobs.updateOne(
      { userId },
      {
        $setOnInsert: {
          baseGroupId: null,
          userHash: createHash('sha256')
            .update('account-purge:' + userId)
            .digest('hex'),
          status: 'pending',
          stage: 'queued',
          retryCount: 0,
          createdDate: ts,
          updatedDate: ts,
        },
      },
      { upsert: true },
    );
  }
  for await (const p of jobs.find(due)) {
    const { userId, _id } = p;
    if (!userId || p.ownedEventIds?.length || p.ownedAssetIds?.length) continue;
    const owner = { _id, userId, status: 'running', lockedUntilIso: stamp(Date.now() + 1800000) };
    const job = await jobs.findOneAndUpdate(
      { ...due, _id, userId },
      {
        $set: {
          status: 'running',
          lockedUntilIso: owner.lockedUntilIso,
          startedAtIso: p.startedAtIso || ts,
          stage: 'start',
          updatedDate: ts,
        },
        $unset: { nextRetryAtIso: '', lastError: '' },
      },
      { returnDocument: 'after' },
    );
    if (!job) continue;
    try {
      const u = await users.findOne(
        { userId },
        {
          projection: { userId: 1, images: 1, deletedAtIso: 1, profileStatus: 1, accountPurgePendingCounterTracked: 1 },
        },
      );
      if (u) {
        const match = { _id: u._id, userId, profileStatus: u.profileStatus, deletedAtIso: u.deletedAtIso };
        if (!(await users.findOne({ $and: [scope, match] }, { projection: { _id: 1 } }))) {
          await jobs.updateOne(owner, { $set: { status: 'pending', stage: 'queued' }, $unset: { lockedUntilIso: '' } });
          continue;
        }
        await clean(db, u, at);
        if (!(await users.deleteOne(match)).deletedCount) throw Error('account changed');
        if (u.accountPurgePendingCounterTracked) await adjustPending(db, -1, ts);
        count++;
      }
      const finish = stamp(Date.now());
      await jobs.updateOne(owner, {
        $set: {
          status: 'completed',
          stage: 'completed',
          ownedEventIds: [],
          ownedAssetIds: [],
          completedAtIso: finish,
          updatedDate: finish,
        },
        $unset: { userId: '', lockedUntilIso: '', nextRetryAtIso: '', lastError: '' },
      });
    } catch (e) {
      const retry = (job.retryCount || 0) + 1;
      await jobs.updateOne(owner, {
        $set: {
          status: 'failed',
          retryCount: retry,
          nextRetryAtIso: stamp(Date.now() + Math.min(1440, 15 << Math.min(retry - 1, 7)) * 60000),
          lastError: e.name,
          updatedDate: stamp(Date.now()),
        },
        $unset: { lockedUntilIso: '' },
      });
    }
  }
  return count;
}
