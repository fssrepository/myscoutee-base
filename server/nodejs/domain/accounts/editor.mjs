import { text, fail } from '../../common/bootstrap.mjs';
import { authorize } from '../access/policy.mjs';
import { identify } from './session.mjs';
import { adjustPending } from './lifecycle.mjs';
import { gate, partitions, point } from './location.mjs';
import { profile, statusOf } from './profile.mjs';
const codes = new Map(
  Object.entries({
    public: 'A',
    onboarding: 'A',
    deleted: 'D',
    blocked: 'B',
    inactive: 'I',
    'friends only': 'F',
    'host only': 'H',
  }),
);
async function edit(req, u, id) {
  if (!id || u.userId !== id) fail(403);
  if (!req.demo) await authorize(req.db, 'user.profile.edit', id, id, id);
}
function partition(u, key) {
  return (
    key ||
    text(u, 'partitionKey') ||
    ((u.images || []).some((s) => typeof s === 'string' && s.includes('randomuser.me/')) ? 'country:hu' : null)
  );
}
async function pending(req, u) {
  const { latitude, longitude } = req.query;
  if (!latitude && !longitude) return;
  const loc = latitude && longitude && point({ latitude: +latitude, longitude: +longitude });
  if (!loc) fail(400);
  await edit(req, u, u.userId);
  const users = req.db.collection('users');
  const parent = text(u, 'accountUserId'),
    account = parent ? await users.findOne({ userId: parent }) : u;
  if (!account) fail(404);
  const key = (await partitions(req.db, [loc])).get(String(loc));
  if (gate && !key) {
    if (account.locationCoordinates) return;
    fail(403);
  }
  for (const target of parent ? [account, u] : [u]) {
    const fields = {
      locationCoordinates: { latitude: loc[1], longitude: loc[0] },
      partitionKey: partition(target, key),
    };
    await users.updateOne({ userId: target.userId }, { $set: fields });
    Object.assign(target, fields);
  }
}
function state(u, data) {
  const requested = text(data, 'profileStatus'),
    status = codes.get(requested) || text(u, 'status') || 'A',
    profileStatus = statusOf({ status, profileStatus: requested });
  let previousProfileStatus = text(u, 'previousProfileStatus');
  if (requested === 'deleted') previousProfileStatus = text(data, 'previousProfileStatus') || statusOf(u);
  else if (u.status === 'D') previousProfileStatus = '';
  let deletedAtIso = null;
  if (['deleted', 'onboarding'].includes(profileStatus))
    deletedAtIso =
      text(data, 'deletedAtIso') ||
      text(u, 'deletedAtIso') ||
      (profileStatus === 'onboarding' ? new Date().toISOString() : null);
  return {
    profileStatus,
    status,
    previousProfileStatus,
    deletedAtIso,
    accountPurgePendingCounterTracked: !!deletedAtIso,
  };
}
async function changes(db, u, data) {
  const fields = state(u, data);
  for (const key of ['name', 'city', 'initials', 'gender', 'headline', 'about']) {
    if ((key === 'headline' || key === 'about') && data[key] == null) continue;
    fields[key] = typeof data[key] === 'string' ? data[key] : '';
  }
  fields.images = Array.isArray(data.images)
    ? data.images
        .filter((s) => typeof s === 'string')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  fields.operator = u.operator;
  const email = text(u, 'email').toLowerCase();
  if (email && u.workspaceGroupId == null) {
    if (await db.collection('users').findOne({ email, userId: { $ne: u.userId } }, { projection: { _id: 1 } }))
      fail(409);
    fields.email = email;
  }
  fields.locationCoordinates = null;
  let key;
  if (data.locationCoordinates != null) {
    const loc = point(data.locationCoordinates);
    if (!loc) fail(400);
    key = (await partitions(db, [loc])).get(String(loc));
    if (gate && !key && !(text(u, 'partitionKey') && String(loc) === String(point(u.locationCoordinates)))) fail(403);
    fields.locationCoordinates = { longitude: loc[0], latitude: loc[1] };
  }
  fields.partitionKey = partition(u, key);
  return fields;
}
async function save(req, reply) {
  const user = await identify(req);
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) fail(400);
  const data = req.routeOptions.url.endsWith('-ext') ? req.body.profile : req.body;
  const id = text(data || {}, 'id');
  if (!id) return reply.code(200).send();
  await edit(req, user, id);
  const fields = await changes(req.db, user, data);
  let stored;
  try {
    stored = await req.db
      .collection('users')
      .findOneAndUpdate({ userId: id }, { $set: fields }, { returnDocument: 'after' });
  } catch (error) {
    if (error.code === 11000) fail(409);
    throw error;
  }
  if (!stored) fail(404);
  const delta = Number(fields.accountPurgePendingCounterTracked) - Number(!!user.accountPurgePendingCounterTracked);
  if (delta) await adjustPending(req.db, delta, new Date().toISOString());
  stored.admin = false;
  const view = profile(stored);
  delete view.counterOverrides;
  return view;
}
export function editor(app) {
  app.patch('/auth/me/profile', async (req, reply) => {
    const user = await identify(req),
      id = text(req.body || {}, 'id'),
      mode = req.body?.interfaceMode;
    if (!id || !['lite', 'advanced'].includes(mode)) fail(400);
    await edit(req, user, id);
    await req.db.collection('users').updateOne({ userId: id }, { $set: { interfaceMode: mode } });
    return reply.code(200).send();
  });
  app.get('/auth/me/profile-ext', async (req, reply) => {
    const u = await identify(req);
    await pending(req, u);
    reply.header('Cache-Control', 'no-store');
    const view = profile(u);
    delete view.counterOverrides;
    return { profileExt: { profile: view }, counterOverrides: view.activities };
  });
  app.post('/auth/me/profile', save);
  app.post('/auth/me/profile-ext', save);
}
