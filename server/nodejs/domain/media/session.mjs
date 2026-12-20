import { createHash, randomBytes } from 'node:crypto';
import { fail, text } from '../../common/bootstrap.mjs';
import { settings } from '../localization/bundle.mjs';

const cookie = 'myscoutee_media_session';
const digest = (value) => createHash('sha256').update(value).digest('hex');
function current(req) {
  return (
    req.headers.cookie
      ?.split(';')
      .map((pair) => pair.trim())
      .find((pair) => pair.startsWith(cookie + '='))
      ?.slice(cookie.length + 1) || ''
  );
}
export async function issue(req, user, reply) {
  const sessionId = text(req.headers, 'x-app-session-id');
  if (!sessionId) return;
  const uid = user.userId,
    states = req.db.collection('userSessionStates'),
    old = current(req);
  if (
    old &&
    old.length <= 512 &&
    old.startsWith('demo.') === req.demo &&
    (await states.findOne(
      { _id: uid, activeSessions: { $elemMatch: { sessionId, mediaTokenHash: digest(old) } } },
      { projection: { _id: 1 } },
    ))
  )
    return;
  const value =
    (req.demo ? 'demo.' : '') + Buffer.from(uid).toString('base64url') + '.' + randomBytes(32).toString('hex');
  if (
    (
      await states.updateOne(
        { _id: uid, 'activeSessions.sessionId': sessionId },
        { $set: { 'activeSessions.$.mediaTokenHash': digest(value) } },
      )
    ).matchedCount
  )
    reply.header(
      'set-cookie',
      cookie + '=' + value + '; Path=/; HttpOnly; SameSite=Strict' + (req.protocol === 'https' ? '; Secure' : ''),
    );
}
export async function viewer(req) {
  if (req.mediaActor) return req.mediaActor;
  const value = current(req),
    match = /^(demo\.)?([a-zA-Z0-9_-]+)\.[0-9a-f]{64}$/.exec(value);
  if (!match || value.length > 512) fail(401);
  const uid = Buffer.from(match[2], 'base64url').toString(),
    db = match[1] ? req.server.demoDB : req.server.realDB;
  const criteria = { mediaTokenHash: digest(value) };
  if (!match[1]) criteria.accessTokenExpiresAt = { $gt: new Date() };
  if (
    !(await db
      .collection('userSessionStates')
      .findOne({ _id: uid, activeSessions: { $elemMatch: criteria } }, { projection: { _id: 1 } }))
  )
    fail(401);
  return mediaProfile(db, uid);
}
export async function mediaProfile(db, uid) {
  const user = await db
    .collection('users')
    .findOne({ userId: uid }, { projection: { userId: 1, email: 1, workspaceGroupId: 1 } });
  if (!user) fail(403);
  const cfg = await settings(db);
  user.admin = !!(cfg?.adminAccessEnabled && cfg.adminEmails?.includes(text(user, 'email').toLowerCase()));
  return { db, user };
}
