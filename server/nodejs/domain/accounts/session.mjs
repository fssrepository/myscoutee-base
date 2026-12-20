import { createHash } from 'node:crypto';
import { fail, text } from '../../common/bootstrap.mjs';
import { settings, message } from '../localization/bundle.mjs';
import { proof, issueSession } from './identity.mjs';
import { issue } from '../media/session.mjs';
import { profile } from './profile.mjs';

const limit = Number(process.env.AUTH_MAX_ACTIVE_SESSIONS || -1);
if (!Number.isInteger(limit) || (limit !== -1 && limit < 1)) throw new Error('Invalid AUTH_MAX_ACTIVE_SESSIONS');
const opaque = /^[A-Za-z0-9._:-]{1,128}$/;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const socket = (req) => req.headers.upgrade?.toLowerCase() === 'websocket';
const session = (req) => text(req.headers, 'x-app-session-id') || (socket(req) ? text(req.query, 'sessionId') : '');

export async function identify(req, login = false) {
  if (!login && req.delegated) return req.delegated;
  const states = req.db.collection('userSessionStates');
  let sessionId = session(req),
    userId;
  const auth = text(req.headers, 'authorization');
  let user;
  const member =
    process.env.SPRING_PROFILES_ACTIVE === 'dev' &&
    process.env.FIREBASE_ENABLED === 'false' &&
    text(process.env, 'MEMBER_USER').toLowerCase();
  if (req.demo) {
    if (/^bearer /i.test(auth) || (socket(req) && 'token' in req.query)) fail(401);
    userId = text(req.headers, 'x-demo-user-id') || (socket(req) ? text(req.query, 'userId') : '');
    if (!userId) fail(401);
    if (!login) {
      const row = await states.findOne({ _id: userId }, { projection: { 'activeSessions.sessionId': 1 } });
      if (row && (!opaque.test(sessionId) || !row.activeSessions.some((s) => s.sessionId === sessionId))) fail(401);
    }
  } else if (member && !auth && !login && !(socket(req) && 'token' in req.query)) {
    user = await req.db.collection('users').findOne({ email: member });
    if (!user) fail(401);
    userId = user.userId;
    const row = await states.findOne({ _id: userId }, { projection: { 'activeSessions.sessionId': 1 } });
    if (row && (!opaque.test(sessionId) || !row.activeSessions.some((s) => s.sessionId === sessionId))) fail(401);
  } else {
    if (login) fail(401);
    const token = /^bearer /i.test(auth) ? auth.substring(7).trim() : socket(req) ? text(req.query, 'token') : '';
    const parts = token.split('.');
    if (token.length > 1024 || parts.length !== 3 || !/^[a-f0-9]{64}$/.test(parts[2])) fail(401);
    userId = Buffer.from(parts[0], 'base64url').toString();
    const id = Buffer.from(parts[1], 'base64url').toString();
    if (!userId || !opaque.test(id) || (sessionId && sessionId !== id)) fail(401);
    sessionId = id;
    const match = { sessionId, accessTokenHash: digest(token), accessTokenExpiresAt: { $gt: new Date() } };
    if (!(await states.findOne({ _id: userId, activeSessions: { $elemMatch: match } }, { projection: { _id: 1 } })))
      fail(401);
  }
  user ??= await req.db.collection('users').findOne({ userId });
  if (!user) fail(401);
  const cfg = await settings(req.db),
    email = text(user, 'email').toLowerCase();
  user.admin = !!(email && cfg?.adminAccessEnabled && cfg.adminEmails?.includes(email));
  user.operator =
    user.operator === true || !!(!req.demo && email && email === process.env.OPERATOR_USER?.toLowerCase());
  user.sessionId = sessionId;
  return user;
}

function client(agent) {
  const ua = agent.toLowerCase();
  const detect = (values) => values.find(([token]) => ua.includes(token))?.[1];
  const browser =
    detect([
      ['edg/', 'Edge'],
      ['firefox/', 'Firefox'],
      ['chrome/', 'Chrome'],
      ['crios/', 'Chrome'],
      ['safari/', 'Safari'],
    ]) || 'Browser';
  const operatingSystem =
    detect([
      ['android', 'Android'],
      ['iphone', 'iOS'],
      ['ipad', 'iOS'],
      ['windows', 'Windows'],
      ['mac os', 'macOS'],
      ['macintosh', 'macOS'],
      ['linux', 'Linux'],
    ]) || 'unknown OS';
  const deviceType = /mobile|android|iphone/.test(ua) ? 'mobile' : 'desktop';
  return {
    browser,
    operatingSystem,
    deviceType,
    clientLabel: browser + ' on ' + operatingSystem + ' ' + deviceType,
    userAgentHash: digest(agent),
  };
}

async function login(req, reply) {
  const sessionId = session(req),
    attemptId = text(req.body, 'attemptId');
  if (!opaque.test(sessionId) || !opaque.test(attemptId)) fail(400);
  const real = await proof(req);
  const { userId } = real?.user ?? (await identify(req, true));
  const states = req.db.collection('userSessionStates'),
    audits = req.db.collection('userLoginAudits');
  let audit = await audits.findOne({ attemptId }),
    state;
  let existingSession = !!audit;
  const key = { _id: userId };
  if (!audit) {
    const ts = new Date().toISOString(),
      agent = client(req.headers['user-agent'] || '');
    let provider = text(req.body, 'provider').toLowerCase();
    if (!['demo', 'google', 'facebook', 'email', 'firebase'].includes(provider)) provider = 'unknown';
    if (real) provider = real.provider;
    try {
      await states.updateOne(
        key,
        { $setOnInsert: { userId, activeSessions: [], createdDate: ts, updatedDate: ts } },
        { upsert: true },
      );
    } catch (e) {
      if (e.code !== 11000) throw e;
    }
    const match = { ...key, 'activeSessions.sessionId': { $ne: sessionId } };
    if (limit > 0) match['activeSessions.' + (limit - 1)] = { $exists: false };
    const entry = {
      sessionId,
      provider,
      createdAtIso: ts,
      lastSeenAtIso: ts,
      emailVerified: real?.verified ?? false,
      clientLabel: agent.clientLabel,
    };
    state = await states.findOneAndUpdate(
      match,
      { $push: { activeSessions: entry }, $set: { updatedDate: ts } },
      { returnDocument: 'after' },
    );
    if (!state) {
      state = await states.findOneAndUpdate(
        { ...key, 'activeSessions.sessionId': sessionId },
        { $set: { 'activeSessions.$.lastSeenAtIso': ts, updatedDate: ts } },
        { returnDocument: 'after' },
      );
      existingSession = !!state;
    }
    audit = {
      ...agent,
      userId,
      attemptId,
      sessionId,
      provider,
      outcome: state ? 'ACCEPTED' : 'BLOCKED_LIMIT',
      attemptedAtIso: ts,
      sourceAddress: req.ip,
    };
    try {
      await audits.insertOne(audit);
    } catch (e) {
      if (e.code !== 11000) throw e;
      audit = await audits.findOne({ attemptId });
    }
  }
  if (audit?.userId !== userId || audit?.sessionId !== sessionId) fail(409);
  state ??= await states.findOne(key);
  const accepted = audit.outcome === 'ACCEPTED';
  reply.code(accepted ? 200 : 409).header('pragma', 'no-cache');
  return {
    accepted,
    existingSession,
    outcome: audit.outcome,
    activeSessionCount: state?.activeSessions.length || 0,
    maxActiveSessions: limit,
    message: accepted ? null : await message(req, 'account.login.session.limit'),
    session: accepted && real ? await issueSession(states, real, sessionId) : null,
  };
}

export function sessions(app) {
  app.post('/auth/session/login', { bodyLimit: 16384 }, login);
  app.post('/auth/me/logout', async (req) => {
    const { userId, sessionId } = await identify(req);
    await req.db
      .collection('userSessionStates')
      .updateOne(
        { _id: userId },
        { $pull: { activeSessions: { sessionId } }, $set: { updatedDate: new Date().toISOString() } },
      );
    return { submitted: true, message: null };
  });
  app.get('/auth/me', async (req, reply) => {
    const u = await identify(req);
    await issue(req, u, reply);
    return profile(u);
  });
}
