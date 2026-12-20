import { randomUUID } from 'node:crypto';
import { fail, text } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import { claim, demoRealm, digest, endpoint, issue, mode, realm, redirect, scope, secret, valid } from './settings.mjs';

const grantTypes = ['authorization_code', 'refresh_token'];
async function register(req, reply) {
  const data = req.body || {},
    name = text(data, 'client_name'),
    urls = data.redirect_uris,
    grants = data.grant_types ?? ['authorization_code'];
  if (
    !name ||
    name.length > 80 ||
    !Array.isArray(urls) ||
    !urls.length ||
    urls.length > 5 ||
    (data.scope ?? scope) !== scope ||
    (data.token_endpoint_auth_method ?? 'none') !== 'none' ||
    JSON.stringify(data.response_types ?? ['code']) !== '["code"]' ||
    !Array.isArray(grants) ||
    !grants.includes('authorization_code') ||
    grants.some((g) => !grantTypes.includes(g))
  )
    return reply.code(400).send({ error: 'invalid_client_metadata' });
  if (!urls.every(redirect)) return reply.code(400).send({ error: 'invalid_request' });
  const rows = realm(req).collection('mcpOAuthClients');
  if (
    (await rows.countDocuments({ createdAt: { $gt: new Date(Date.now() - 60000) } }, { limit: 60 })) >= 60 ||
    (await rows.countDocuments({}, { limit: 10000 })) >= 10000
  )
    return reply.code(429).send({ error: 'temporarily_unavailable' });
  const id = 'mcp_' + randomUUID(),
    redirectUris = [...new Set(urls)];
  await rows.insertOne({
    _id: id,
    name,
    redirectUris,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 90 * 86400000),
  });
  reply.code(201).header('cache-control', 'no-store');
  return {
    client_id: id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: 'none',
    grant_types: grantTypes,
    response_types: ['code'],
    scope,
  };
}
function client(db, id) {
  return id.startsWith('mcp_')
    ? db.collection('mcpOAuthClients').findOne({ _id: id, expiresAt: { $gt: new Date() } })
    : db
        .collection('integrationTokens')
        .findOne({ _id: id, scope: 'mcp', oauthClientId: { $in: ['', null] }, ...valid() });
}
async function authorize(req, reply) {
  const user = await identify(req),
    uid = user.userId;
  if (req.demo !== demoRealm) fail(403);
  const consent = req.routeOptions.url.endsWith('/consent'),
    data = req.body;
  const auth = consent ? data?.authorization : data;
  const { origin } = await endpoint(req.db),
    resource = origin + '/mcp/private';
  const clientId = text(auth, 'clientId'),
    uri = text(auth, 'redirectUri'),
    challenge = text(auth, 'codeChallenge'),
    state = auth?.state;
  const entry = await client(req.db, clientId);
  if (
    !entry ||
    auth?.responseType !== 'code' ||
    auth?.codeChallengeMethod !== 'S256' ||
    !/^[a-zA-Z0-9_-]{43}$/.test(challenge) ||
    auth.scope !== scope ||
    auth.resource !== resource ||
    (state != null && (typeof state !== 'string' || state.length > 1024)) ||
    !redirect(uri) ||
    !(entry.redirectUris || [entry.redirectUri]).includes(uri)
  )
    fail(400);
  if ((entry.ownerUserId && entry.ownerUserId !== uid) || (consent && data.profileId && data.profileId !== uid))
    fail(403);
  const dynamic = clientId.startsWith('mcp_');
  if (!consent) {
    const token = dynamic
      ? await req.db
          .collection('integrationTokens')
          .findOne({ oauthClientId: clientId, ownerUserId: uid, scope: 'mcp', ...valid() })
      : entry;
    return {
      clientName: entry.name,
      profileName: user.name,
      groupName: null,
      redirectUri: uri,
      profileId: uid,
      accessMode: mode(user, token?._id || '', true),
    };
  }
  const params = new URLSearchParams();
  if (data.approve === true) {
    if (mode(user) === 'blocked') fail(400);
    const token = dynamic ? (await issue(req.db, user, 'mcp', entry, uri, clientId)).token : entry;
    const code = secret('mcc_');
    await req.db.collection('mcpAuthorizations').insertOne({
      _id: digest(code),
      kind: 'code',
      clientId,
      tokenId: token._id,
      ownerUserId: uid,
      resource,
      redirectUri: uri,
      challenge,
      expiresAt: new Date(Date.now() + 300000),
      revoked: false,
    });
    params.set('code', code);
  } else params.set('error', 'access_denied');
  params.set('iss', origin);
  if (state != null) params.set('state', state);
  reply.header('cache-control', 'no-store');
  return { url: uri + (uri.includes('?') ? '&' : '?') + params };
}

export async function connection(db, grant) {
  if (!grant) return null;
  const token = await db
    .collection('integrationTokens')
    .findOne({ _id: grant.tokenId, ownerUserId: grant.ownerUserId, scope: 'mcp', ...valid() });
  return token && (token.oauthClientId || token._id) === grant.clientId ? token : null;
}

async function exchange(req, reply) {
  reply.headers({ 'cache-control': 'no-store', pragma: 'no-cache' });
  const error = (error = 'invalid_grant') => reply.code(400).send({ error });
  if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) return error('invalid_request');
  const data = req.body || {},
    db = realm(req);
  let clientId = text(data, 'client_id'),
    password = data.client_secret;
  const auth = req.headers.authorization;
  if (auth) {
    if (!/^Basic /i.test(auth) || password != null) return error('invalid_request');
    const raw = Buffer.from(auth.slice(6), 'base64').toString(),
      i = raw.indexOf(':');
    if (i < 0) return error('invalid_client');
    try {
      clientId = decodeURIComponent(raw.slice(0, i));
      password = decodeURIComponent(raw.slice(i + 1));
    } catch {
      return error('invalid_client');
    }
  }
  if (!(await client(db, clientId))) return error('invalid_client');
  if (clientId.startsWith('mcp_')) {
    if (password != null) return error('unauthorized_client');
  } else if (!password || (await claim(req, db, password, clientId, 'mcp'))?._id !== clientId)
    return error('unauthorized_client');
  const { origin } = await endpoint(db),
    resource = origin + '/mcp/private';
  if (data.resource !== resource) return error('invalid_target');
  if ((data.scope ?? scope) !== scope) return error('invalid_scope');
  const rows = db.collection('mcpAuthorizations'),
    ts = new Date();
  const match = { clientId, resource, revoked: { $ne: true }, expiresAt: { $gt: ts } };
  const access = secret('mca_'),
    refresh = secret('mcr_');
  const fields = {
    accessHash: digest(access),
    refreshHash: digest(refresh),
    accessExpiresAt: new Date(Date.now() + 3600000),
  };
  let expiresAt;
  if (data.grant_type === 'authorization_code') {
    const verifier = text(data, 'code_verifier');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return error();
    const code = await rows.findOneAndDelete({
      ...match,
      _id: digest(text(data, 'code')),
      kind: 'code',
      challenge: digest(verifier),
      redirectUri: text(data, 'redirect_uri'),
    });
    const token = await connection(db, code);
    if (!token) return error();
    expiresAt = new Date(token.expiresAtIso);
    await rows.insertOne({
      _id: randomUUID(),
      kind: 'grant',
      clientId,
      resource,
      revoked: false,
      tokenId: token._id,
      ownerUserId: token.ownerUserId,
      expiresAt,
      usedRefreshHashes: [],
      ...fields,
    });
  } else if (data.grant_type === 'refresh_token') {
    const old = digest(text(data, 'refresh_token'));
    const grant = await rows.findOneAndUpdate(
      { ...match, kind: 'grant', refreshHash: old },
      { $set: fields, $push: { usedRefreshHashes: old } },
    );
    if (!grant) {
      await rows.updateMany({ clientId, kind: 'grant', usedRefreshHashes: old }, { $set: { revoked: true } });
      return error();
    }
    if (!(await connection(db, grant))) return error();
    expiresAt = grant.expiresAt;
  } else return error('unsupported_grant_type');
  return {
    access_token: access,
    refresh_token: refresh,
    token_type: 'Bearer',
    scope,
    expires_in: Math.min(3600, Math.max(0, Math.floor((expiresAt - ts) / 1000))),
  };
}
export function oauth(app) {
  app.post('/integrations/mcp/authorization', authorize);
  app.post('/integrations/mcp/consent', authorize);
  app.post('/mcp/oauth/register', register);
  app.post('/mcp/oauth/token', exchange);
  app.get('/mcp/oauth/resource', async (req) => {
    const { origin } = await endpoint(realm(req));
    return {
      resource: origin + '/mcp/private',
      authorization_servers: [origin],
      scopes_supported: [scope],
      bearer_methods_supported: ['header'],
    };
  });
  app.get('/mcp/oauth/metadata', async (req) => {
    const { origin } = await endpoint(realm(req));
    return {
      issuer: origin,
      authorization_endpoint: origin + '/mcp/authorize',
      token_endpoint: origin + '/api/mcp/oauth/token',
      registration_endpoint: origin + '/api/mcp/oauth/register',
      response_types_supported: ['code'],
      grant_types_supported: grantTypes,
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: [scope],
      authorization_response_iss_parameter_supported: true,
    };
  });
}
