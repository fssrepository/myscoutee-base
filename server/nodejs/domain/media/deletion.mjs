import { randomUUID } from 'node:crypto';
import { DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { Bucket, storage, validate } from './assets.mjs';
const permanent = new Set(
  'AccessDenied InvalidAccessKeyId SignatureDoesNotMatch InvalidArgument InvalidRequest InvalidBucketName NoSuchBucket MethodNotAllowed HTTP_400 HTTP_401 HTTP_403 HTTP_404 HTTP_405'.split(
    ' ',
  ),
);
export async function deleteBatch(db, demo, now) {
  const rows = db.collection('mediaDeletions');
  await rows.updateMany(
    { baseGroupId: null, status: 'processing', attempts: { $gte: 3 }, nextAttemptAt: { $lte: now } },
    { $set: { status: 'failed', lastError: 'OutcomeUnknown' }, $unset: { nextAttemptAt: '', claim: '' } },
  );
  const due = {
    baseGroupId: null,
    status: { $in: ['pending', 'retry', 'processing'] },
    attempts: { $lt: 3 },
    nextAttemptAt: { $lte: now },
  };
  const ids = await rows
    .find(due, { projection: { _id: 1 } })
    .sort({ nextAttemptAt: 1, _id: 1 })
    .limit(100)
    .map((row) => row._id)
    .toArray();
  if (!ids.length) return 0;
  const claim = randomUUID();
  due._id = { $in: ids };
  await rows.updateMany(due, {
    $set: { claim, status: 'processing', nextAttemptAt: new Date(+now + 120000) },
    $inc: { attempts: 1 },
  });
  const items = await rows.find({ _id: due._id, claim }).toArray();
  if (!items.length) return 0;
  const keys = [...new Set(items.map((row) => row.key))],
    failures = new Map();
  try {
    keys.forEach((key) => validate(key));
    const result = await storage().send(
      new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }),
    );
    for (const error of result.Errors || []) failures.set(error.Key, error.Code || 'Unknown');
  } catch {
    for (const key of keys) failures.set(key, 'OutcomeUnknown');
  }
  const ok = [],
    changes = [];
  for (const row of items) {
    const code = failures.get(row.key);
    if (!code) {
      ok.push(row._id);
      continue;
    }
    const final = row.attempts >= 3 || permanent.has(code),
      update = { $set: { status: final ? 'failed' : 'retry', lastError: code }, $unset: { claim: '' } };
    if (final) update.$unset.nextAttemptAt = '';
    else update.$set.nextAttemptAt = new Date(+now + 60000);
    changes.push({ updateOne: { filter: { _id: row._id, claim }, update } });
  }
  if (ok.length) changes.push({ deleteMany: { filter: { _id: { $in: ok }, claim } } });
  await rows.bulkWrite(changes, { ordered: false });
  return ok.length;
}
