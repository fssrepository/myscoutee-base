import { createHash, timingSafeEqual, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { fail, text, nameUUID } from '../../common/bootstrap.mjs';
import { settings } from '../localization/bundle.mjs';
import { unseal } from '../platform/credentials.mjs';

const env = process.env,
  prod = env.SPRING_PROFILES_ACTIVE === 'prod';
const flag = (name, fallback) => String(env[name] ?? fallback).toLowerCase() === 'true';
const keys = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'),
);
const sha = (value) => createHash('sha256').update(value).digest('hex');
async function password(req, email, raw) {
  if (
    !flag('OPERATOR_BOOTSTRAP_ALLOW_INSECURE', !prod) &&
    req.protocol !== 'https' &&
    req.headers['x-forwarded-proto']?.split(',')[0].trim().toLowerCase() !== 'https'
  )
    fail(426);
  const expected = env.OPERATOR_BOOTSTRAP_PASSWORD_SHA256 || '';
  if (
    email !== env.OPERATOR_USER?.trim().toLowerCase() ||
    email !== env.OPERATOR_BOOTSTRAP_EMAIL?.trim().toLowerCase() ||
    !/^operator-[a-f0-9]{24}@deployment\.invalid$/.test(email) ||
    !/^[a-f0-9]{64}$/.test(expected)
  )
    fail(404);
  if (!raw.trim()) fail(401);
  const redis = req.server.redis,
    key = 'login:bootstrap:' + sha(email + ':' + expected);
  if (Number(await redis.get(key)) >= 5) fail(429);
  if (!timingSafeEqual(Buffer.from(sha(raw), 'hex'), Buffer.from(expected, 'hex'))) {
    await redis.eval("local n=redis.call('incr',KEYS[1]); if n==1 then redis.call('expire',KEYS[1],60) end; return n", {
      keys: [key],
    });
    fail(401);
  }
  await redis.del(key);
}
async function verify(req) {
  const header = text(req.headers, 'authorization');
  if (!/^bearer /i.test(header) || header.length > 16384) fail(401);
  const row = await req.db
    .collection('deploymentConfigurations')
    .findOne({ _id: 'deployment-configuration' }, { projection: { firebase: 1 } });
  const f = row?.firebase || {};
  let project;
  try {
    if (f.active === true) {
      const c = JSON.parse(await unseal('firebase-authentication-credential', f.authenticationCredentialEnvelope));
      project = text(f, 'projectId');
      if (c.project_id !== project) fail(401);
    } else if (flag('FIREBASE_ENABLED', prod)) {
      const path =
        env.FIREBASE_SERVICE_ACCOUNT_PATH ||
        (prod ? '/run/secrets/firebase-service-account.json' : '../../secrets/firebase-service-account.json');
      project = text(JSON.parse(await readFile(path, 'utf8')), 'project_id');
    }
    if (!project) fail(401);
    const { payload: c, protectedHeader } = await jwtVerify(header.slice(7).trim(), keys, {
      algorithms: ['RS256'],
      audience: project,
      issuer: 'https://securetoken.google.com/' + project,
      requiredClaims: ['sub', 'iat', 'exp'],
    });
    const now = Date.now() / 1000;
    if (
      !protectedHeader.kid ||
      !text(c, 'sub') ||
      c.sub.length > 128 ||
      c.aud !== project ||
      c.iat <= 0 ||
      c.iat > now ||
      c.auth_time > now
    )
      fail(401);
    return c;
  } catch {
    fail(401);
  }
}
function initials(name) {
  const parts = name.split('@')[0].match(/[a-zA-Z0-9]+/g) || [];
  return (!parts.length ? 'U' : parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts[1][0]).toUpperCase();
}
function account(userId, email, name, operator) {
  const zeros = (fields) => Object.fromEntries(fields.split(' ').map((k) => [k, 0]));
  const activities = zeros(
    'game chats invitations events hosting cars accommodation supplies tickets contacts feedback adminJobs adminMetrics notifications',
  );
  activities.chat = zeros('all event subEvent group service appSupport groupSupport contacts campaign cases');
  activities.chat.supportCases = zeros('pending warned picked solved blocked all');
  activities.event = zeros('all active pending invitations hosting drafts trash watchlist');
  activities.asset = zeros('cars accommodation supplies tickets carsPending accommodationPending suppliesPending');
  activities.feedbackCounts = zeros('ownEvents pending feedbacked removed');
  const row = {
    syncKey: randomUUID(),
    userId,
    email,
    name,
    initials: initials(name || email),
    gender: '',
    status: 'A',
    profileFormVersion: 0,
    completion: 0,
    operator,
    activities,
  };
  return operator
    ? {
        ...row,
        name: name || 'Operator',
        profileStatus: 'public',
        hostTier: 'Operator',
        statusText: 'Operator workspace',
      }
    : { ...row, profileStatus: 'onboarding', deletedAtIso: new Date().toISOString() };
}

export async function proof(req) {
  const data = req.body;
  if (text(data, 'provider').length > 32) fail(400);
  const byPassword = data.email != null || data.password != null;
  if (req.demo) {
    if (byPassword) fail(400);
    return null;
  }
  let email,
    provider,
    verified = false,
    name = '';
  const fields = {};
  if (byPassword) {
    email = text(data, 'email').toLowerCase();
    const raw = data.password ?? '';
    if (
      typeof raw !== 'string' ||
      raw.length > 512 ||
      email.length > 254 ||
      (email && !/^[^\s@]+@[^\s@]+$/.test(email))
    )
      fail(400);
    await password(req, email, raw);
    provider = 'password';
  } else {
    const c = await verify(req);
    email = (text(c, 'email') || c.sub + '@firebase.local').toLowerCase();
    name = text(c, 'name');
    verified = c.email_verified === true;
    for (const k of ['facebook', 'google']) {
      const value = c.firebase?.identities?.[k + '.com']?.[0];
      if (typeof value === 'string' && value) fields[k + 'Id'] = value;
    }
    fields.firebaseUid = c.sub;
    provider = fields.googleId ? 'google' : fields.facebookId ? 'facebook' : 'firebase';
  }
  const id = nameUUID(email),
    cfg = await settings(req.db);
  const operator = (env.OPERATOR_USER || '')
    .toLowerCase()
    .split(',')
    .some((v) => v.trim() === email);
  const admin = cfg?.adminAccessEnabled && cfg.adminEmails?.includes(email);
  if ((admin || operator) && !byPassword && !verified) fail(401);
  const match = [{ email }, { userId: id }, ...Object.entries(fields).map(([k, v]) => ({ [k]: v }))];
  if (admin) match.push({ userId: email });
  const users = req.db.collection('users');
  const matches = await users.find({ $or: match }).limit(2).toArray();
  if (matches.length > 1) fail(401);
  let user = matches[0];
  if (!user) {
    user = { ...account(id, email, name, operator), ...fields };
    try {
      await users.insertOne(user);
    } catch (e) {
      if (e.code !== 11000) throw e;
      user = await users.findOne({ userId: id, email });
      if (!user) fail(401);
    }
  }
  if (byPassword)
    Object.assign(fields, {
      operator: true,
      hostTier: 'Operator',
      statusText: 'Operator workspace',
      status: 'A',
      profileStatus: 'public',
      name: text(user, 'name') || 'Operator',
      initials: text(user, 'initials') || initials(email),
    });
  else fields.email = email;
  const values = Object.fromEntries(Object.entries(fields).filter(([k, v]) => user[k] !== v)),
    update = {};
  if (Object.keys(values).length) update.$set = values;
  if (byPassword && user.deletedAtIso) update.$unset = { deletedAtIso: '' };
  if (Object.keys(update).length)
    user = await users.findOneAndUpdate({ _id: user._id }, update, { returnDocument: 'after' });
  return { user, provider, verified };
}
export async function issueSession(states, proof, sessionId) {
  const { user, verified } = proof,
    uid = user.userId;
  const accessToken =
    Buffer.from(uid).toString('base64url') +
    '.' +
    Buffer.from(sessionId).toString('base64url') +
    '.' +
    randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 8 * 3600000);
  const $set = {
    'activeSessions.$.accessTokenHash': sha(accessToken),
    'activeSessions.$.accessTokenExpiresAt': expiresAt,
    'activeSessions.$.emailVerified': verified,
  };
  if (!(await states.updateOne({ _id: uid, 'activeSessions.sessionId': sessionId }, { $set })).matchedCount) fail(401);
  const email = text(user, 'email'),
    name = text(user, 'name') || email || uid;
  return {
    accessToken,
    sessionId,
    expiresAt,
    profile: {
      id: uid,
      email,
      name,
      initials: text(user, 'initials') || name[0].toUpperCase(),
      imageUrl: user.images?.find((v) => typeof v === 'string' && v.trim()) || null,
    },
  };
}
