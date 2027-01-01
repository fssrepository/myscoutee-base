import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fail, prod, text } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';

const modes = ['blocked', 'write', 'read', 'full'];
const env = process.env;
export const demoRealm =
  (env.CONFIG_MCP_DEMO_ENABLED ?? String(!prod)).toLowerCase() === 'true' &&
  (env.FIREBASE_ENABLED ?? String(prod)).toLowerCase() !== 'true';
export const realm = (req) => (demoRealm ? req.server.demoDB : req.server.realDB);
export const scope = 'myscoutee:api';
export const digest = (value) => createHash('sha256').update(value).digest('base64url');
export const secret = (prefix) => prefix + randomBytes(32).toString('base64url');
export const active = (u) =>
  u &&
  !u.deletedAtIso &&
  !['D', 'B', 'I'].includes(u.status) &&
  !['blocked', 'deleted', 'inactive'].includes(text(u, 'profileStatus').toLowerCase());
export const admin = (u) =>
  active(u) &&
  (text(u, 'hostTier').toLowerCase() === 'admin' ||
    text(u, 'statusText').toLowerCase() === 'admin workspace' ||
    ['admin-demo-ava', 'admin-demo-noel'].includes(u.userId));
export const valid = () => ({ revokedAtIso: { $in: [null, ''] }, expiresAtIso: { $gt: new Date().toISOString() } });
export const tokens = (db, ownerUserId) =>
  db
    .collection('integrationTokens')
    .find({ ownerUserId, ...valid() }, { sort: { createdAtIso: -1 } })
    .toArray();
export function redirect(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return (
      !!url.hostname &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}
export async function endpoint(db) {
  const doc = await db
    .collection('deploymentConfigurations')
    .findOne({ _id: 'deployment-configuration' }, { projection: { 'integration.publicBaseUrl': 1 } });
  const base = (
    doc?.integration?.publicBaseUrl ||
    env.INTEGRATION_PUBLIC_BASE_URL ||
    (prod ? 'https' : 'http') + '://localhost/api/integrations/v1'
  ).replace(/\/+$/, '');
  if (!redirect(base)) fail(503);
  return { base, origin: new URL(base).origin };
}
export function mode(u, token, mcp = false) {
  const access = u.integrationAccess ?? {};
  if (typeof access !== 'object' || Array.isArray(access) ||
      (access.clients != null && (typeof access.clients !== 'object' || Array.isArray(access.clients) ||
        Object.values(access.clients).some(value => typeof value !== 'string'))) ||
      (access.mcp != null && typeof access.mcp !== 'string')) return 'blocked';
  const ceiling = Math.max(0, modes.indexOf(text(access, 'mcp').toLowerCase()));
  if (token == null) return modes[ceiling];
  const rank = Math.max(0, modes.indexOf((access.clients?.[token] ?? 'write').toLowerCase()));
  return modes[mcp ? Math.min(ceiling, rank) : rank];
}
function view(t, user) {
  return {
    id: t._id,
    name: t.name,
    prefix: t.tokenPrefix,
    createdAt: t.createdAtIso,
    expiresAt: t.expiresAtIso,
    claimedAt: t.claimedAtIso || null,
    claimedAddress: t.claimedAddress || null,
    lastUsedAt: t.lastUsedAtIso || null,
    accessMode: mode(user, t._id),
  };
}
const connection = (t, user) => ({
  clientId: t.oauthClientId || t._id,
  manual: !t.oauthClientId,
  redirectUri: t.redirectUri || '',
  token: view(t, user),
});
export async function claim(req, db, value, id, kind) {
  const client = id.toLowerCase();
  if (!value.startsWith('msc_') || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(client)) return null;
  const hash = digest(client),
    now = new Date().toISOString();
  const match = {
    ...valid(),
    scope: kind === 'integration' ? { $in: [null, '', kind] } : kind,
    tokenHash: digest(value),
    claimedClientIdHash: { $in: [null, '', hash] },
  };
  const fields = {
    claimedClientIdHash: hash,
    lastUsedAtIso: now,
    claimedAtIso: { $ifNull: ['$claimedAtIso', now] },
    claimedAddress: { $ifNull: ['$claimedAddress', { $literal: req.ip.slice(0, 64) }] },
  };
  return db.collection('integrationTokens').findOneAndUpdate(match, [{ $set: fields }], { returnDocument: 'after' });
}
export async function issue(db, user, kind, data, redirectUri = '', oauthClientId = '') {
  const owned = (await tokens(db, user.userId)).filter((t) => (t.scope || 'integration') === kind);
  const existing = oauthClientId && owned.find((t) => t.oauthClientId === oauthClientId);
  if (existing) return { token: existing };
  if (owned.length >= 3) fail(409);
  const days = data.expiresInDays ?? 90;
  if (!Number.isInteger(days) || days < 1 || days > 365) fail(400);
  const value = secret('msc_');
  const token = {
    _id: randomUUID(),
    ownerUserId: user.userId,
    scope: kind,
    name: text(data, 'name').slice(0, 80) || 'Integration key ' + (owned.length + 1),
    tokenHash: digest(value),
    tokenPrefix: value.slice(0, 12),
    createdAtIso: new Date().toISOString(),
    expiresAtIso: new Date(Date.now() + days * 86400000).toISOString(),
    redirectUri,
    oauthClientId,
  };
  await db.collection('integrationTokens').insertOne(token);
  return { token, value };
}
async function save(db, user, kind, owned, data) {
  const { accessRevision: revision, mcpAccess, clients = [] } = data || {};
  if (!Number.isSafeInteger(revision) || revision < 0 || !modes.includes(mcpAccess) || !Array.isArray(clients))
    fail(400);
  const allowed = new Set(owned.filter((t) => [kind, 'mcp'].includes(t.scope || 'integration')).map((t) => t._id));
  const values = Object.fromEntries(owned.map((t) => [t._id, mode(user, t._id).toUpperCase()]));
  const seen = new Set();
  for (const client of clients) {
    const id = text(client, 'id');
    if (!id || seen.has(id) || !modes.includes(client.accessMode)) fail(400);
    if (!allowed.has(id)) fail(409);
    values[id] = client.accessMode.toUpperCase();
    seen.add(id);
  }
  const match = { userId: user.userId };
  if (revision) match['integrationAccess.revision'] = revision;
  else match.$or = [{ integrationAccess: null }, { 'integrationAccess.revision': 0 }];
  const integrationAccess = { revision: revision + 1, mcp: mcpAccess.toUpperCase(), clients: values };
  const result = await db.collection('users').updateOne(match, { $set: { integrationAccess } });
  if (!result.matchedCount) fail(409);
  user.integrationAccess = integrationAccess;
}

export function integrationSettings(app) {
  for (const [kind, path] of Object.entries({
    integration: '/integrations',
    'admin-client': '/admin/client-api',
    mcp: '/integrations/mcp',
  })) {
    const endpointPath = path + (kind === 'mcp' ? '/clients' : '/tokens');
    async function actor(req) {
      const user = await identify(req);
      if (kind === 'admin-client' && !admin(user)) fail(403);
      return user;
    }
    async function settings(req) {
      const user = await actor(req),
        owned = await tokens(req.db, user.userId);
      if (req.method === 'PUT') await save(req.db, user, kind, owned, req.body);
      const { origin, base } = await endpoint(req.db);
      const mcp = {
        resource: origin + '/mcp/private',
        maxClients: 3,
        remoteEnabled: demoRealm === req.demo,
        accessMode: mode(user),
        clients: owned.filter((t) => t.scope === 'mcp').map((t) => connection(t, user)),
      };
      return kind === 'mcp'
        ? mcp
        : {
            baseUrl: kind === 'admin-client' ? '/api/admin-client/v1' : base,
            maxActiveTokens: 3,
            maxBatchSize: 1000,
            tokens: owned.filter((t) => (t.scope || 'integration') === kind).map((t) => view(t, user)),
            mcp,
            accessRevision: user.integrationAccess?.revision || 0,
          };
    }
    app.get(path + '/settings', settings);
    if (kind !== 'mcp') app.put(path + '/settings', settings);
    app.post(endpointPath, async (req, reply) => {
      const user = await actor(req),
        data = req.body || {};
      const uri = kind === 'mcp' ? text(data, 'redirectUri') : '';
      if (kind === 'mcp' && (!text(data, 'name') || text(data, 'name').length > 80 || (uri && !redirect(uri))))
        fail(400);
      const { token, value } = await issue(req.db, user, kind, data, uri);
      reply.header('cache-control', 'no-store');
      return kind === 'mcp' ? { client: connection(token, user), secret: value } : { token: view(token, user), value };
    });
    app.delete(endpointPath + '/:id', async (req, reply) => {
      const user = await actor(req);
      const match = { ownerUserId: user.userId, scope: kind, _id: req.params.id };
      const result = await req.db
        .collection('integrationTokens')
        .updateOne(match, { $set: { revokedAtIso: new Date().toISOString() } });
      if (!result.matchedCount) fail(404);
      if (kind === 'mcp')
        await req.db.collection('mcpAuthorizations').updateMany({ tokenId: match._id }, { $set: { revoked: true } });
      return reply.code(200).send();
    });
  }
}
