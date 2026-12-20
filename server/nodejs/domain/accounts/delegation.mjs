import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createPrivateKey, createPublicKey, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { text, fail } from '../../common/bootstrap.mjs';

import { viewer, mediaProfile } from '../media/session.mjs';
import { identify } from './session.mjs';

const spec = JSON.parse(readFileSync(new URL('../../../resources/accounts/delegation.json', import.meta.url)));
const prefix = 'x-myscoutee-authorization-';
const env = (k) => process.env['MYSCOUTEE_DELEGATION_' + k] || '';
const digest = (nonce) => createHash('sha256').update(nonce).digest('hex');
const isPublic = (path, method) =>
  spec.publicActions.includes(path) || (['GET', 'HEAD'].includes(method) && spec.publicReads.includes(path));
const mediaDemo = (req) => /(?:^|;\s*)myscoutee_media_session=demo\./.test(req.headers.cookie || '');
const checkToken = (a, b) =>
  a && b && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
function target(req) {
  const uri = req.raw.url;
  if (uri.length > 4096 || !uri.startsWith('/') || uri.startsWith('//') || /[\x00-\x20\\#\x7f]/.test(uri)) fail(400);
  return uri;
}

function issuer(app, key) {
  const signer = createPrivateKey({ key: Buffer.from(env('PRIVATE_KEY'), 'base64'), format: 'der', type: 'pkcs8' });
  if (!createPublicKey(signer).equals(key)) throw new Error('Mismatched delegation key');
  const clients = JSON.parse(env('CLIENTS_JSON'));
  app.addHook('onRequest', async (req, reply) => {
    if (!Object.keys(req.headers).some((k) => k.startsWith(prefix))) return;
    const [client, nonce, method, peer, token] = ['client', 'nonce', 'method', 'peer', 'token'].map(
      (k) => req.headers[prefix + k],
    );
    const policy = clients[client],
      audience = 'assembly:public:' + client;
    const uri = target(req),
      path = uri.split('?')[0];
    if (
      req.method !== 'POST' ||
      !checkToken(token, policy?.token) ||
      !policy.audiences.includes(audience) ||
      !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method) ||
      !isIP(peer || '') ||
      !/^[A-Za-z0-9_-]{43}$/.test(nonce) ||
      !spec.services[client]?.some((s) => s === path || path.startsWith(s + '/'))
    )
      fail(401);
    let mode = req.demo ? 'DEMO' : 'REAL',
      actor = null,
      mediaUserId = null;
    if (path === '/media/private') {
      mediaUserId = (await viewer(req)).user.userId;
      mode = mediaDemo(req) ? 'DEMO' : 'REAL';
    } else if (!isPublic(path, method)) {
      const u = await identify(req),
        now = Math.floor(Date.now() / 1000);
      actor = await new SignJWT({
        iss: spec.issuer,
        sub: u.userId,
        aud: [audience],
        iat: now,
        nbf: now,
        exp: now + 30,
        jti: randomBytes(16).toString('base64url'),
        account: text(u, 'accountUserId'),
        workspace: text(u, 'workspaceGroupId'),
        account_present: typeof u.accountUserId === 'string',
        workspace_present: typeof u.workspaceGroupId === 'string',
        authority_version: 1,
        email: text(u, 'email'),
        authorities: [...(u.admin ? ['A'] : []), ...(u.operator ? ['O'] : [])],
        mode,
        method,
        path: uri,
        body_sha256: digest(nonce),
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
        .sign(signer);
    }
    return reply.header('Cache-Control', 'no-store').send({ mode, actor, mediaUserId });
  });
}

export function delegation(app, assembly) {
  const key = createPublicKey({ key: Buffer.from(env('PUBLIC_KEY'), 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048)
    throw new Error('Invalid delegation key');
  if (assembly === 'identity') return issuer(app, key);
  const origin = new URL(env('URL'));
  if (
    !(origin.protocol === 'https:' || (origin.protocol === 'http:' && env('ALLOW_INSECURE_HTTP') === 'true')) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== '/' ||
    !env('CLIENT_TOKEN')
  )
    throw new Error('Invalid delegation service');
  const audience = 'assembly:public:' + assembly;
  app.decorateRequest('delegated', null).decorateRequest('mediaActor', null);
  app.addHook('onRequest', async (req) => {
    const path = req.raw.url.split('?')[0];
    if (path === '/health' || path.startsWith('/_internal/')) return;
    const uri = target(req),
      method = req.method,
      nonce = randomBytes(32).toString('base64url');
    const headers = Object.fromEntries(spec.headers.filter((k) => req.headers[k]).map((k) => [k, req.headers[k]]));
    if (req.headers.upgrade?.toLowerCase() === 'websocket') {
      for (const [k, q] of [
        ['x-app-session-id', 'sessionId'],
        ['x-demo-user-id', 'userId'],
        ['authorization', 'token'],
      ])
        if (req.query[q] && !headers[k]) headers[k] = (k === 'authorization' ? 'Bearer ' : '') + req.query[q];
    }
    if (Object.entries(headers).reduce((n, [k, v]) => n + k.length + v.length, 0) > 32768) fail(400);
    for (const [k, v] of Object.entries({
      client: assembly,
      nonce,
      method,
      peer: req.raw.socket.remoteAddress,
      token: env('CLIENT_TOKEN'),
    }))
      headers[prefix + k] = v;
    const res = await fetch(origin.origin + uri, {
      headers,
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    }).catch(() => fail(503));
    if (res.status !== 200) fail([401, 403].includes(res.status) ? res.status : 503);
    const { mode, actor, mediaUserId } = await res.json().catch(() => fail(503));
    if (path === '/media/private') {
      const demo = mediaDemo(req),
        db = demo ? app.demoDB : app.realDB;
      if (!mediaUserId || mode !== (demo ? 'DEMO' : 'REAL')) fail(401);
      req.mediaActor = await mediaProfile(db, mediaUserId);
      return;
    }
    if (mode !== (req.demo ? 'DEMO' : 'REAL')) fail(403);
    if (isPublic(path, method)) return;
    const { payload: c } = await jwtVerify(actor, key, {
      issuer: spec.issuer,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'nbf', 'jti', 'sub'],
    }).catch(() => fail(503));
    if (
      !Array.isArray(c.aud) ||
      c.aud.length !== 1 ||
      c.mode !== mode ||
      c.method !== method ||
      c.path !== uri ||
      c.body_sha256 !== digest(nonce) ||
      c.authority_version !== 1 ||
      c.exp - c.iat > 30 ||
      c.iat > Date.now() / 1000 + 2
    )
      fail(503);
    const user = { userId: c.sub, email: c.email };
    if (c.account_present) user.accountUserId = c.account;
    if (c.workspace_present) user.workspaceGroupId = c.workspace;
    const field =
      path === '/activities/chats/devices'
        ? 'devices'
        : path.startsWith('/activities/chats')
          ? 'chats'
          : ['/notifications', '/notifications/sync'].includes(path)
            ? 'notifications'
            : null;
    if (field) {
      const profile = await req.db
        .collection('users')
        .findOne({ userId: c.sub }, { projection: spec.profileFields[field] });
      if (!profile) fail(401);
      Object.assign(user, profile);
    }
    req.delegated = { ...user, admin: c.authorities.includes('A'), operator: c.authorities.includes('O') };
  });
}
