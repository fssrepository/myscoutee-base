import { MongoError } from 'mongodb';
import { activityCount } from '../accounts/profile.mjs';
import { fail, text, integer } from '../../common/bootstrap.mjs';
import { settings } from '../localization/bundle.mjs';
import { listing, byId } from '../chat/chats.mjs';
import { history } from '../chat/messages.mjs';
import { page } from '../notifications/inbox.mjs';
import { integrationSettings, active, admin, mode, claim, realm, endpoint, digest } from './settings.mjs';
import { events } from './events.mjs';
import { oauth, connection } from './oauth.mjs';

async function access(req) {
  const header = text(req.headers, 'authorization');
  if (!/^bearer /i.test(header)) fail(401);
  const value = header.slice(7).trim();
  const adminPath = req.routeOptions.url.startsWith('/admin-client/');
  const mcp = value.startsWith('mca_');
  let token, grant;
  if (mcp) {
    if (adminPath) fail(401);
    req.db = realm(req);
    const { origin } = await endpoint(req.db),
      ts = new Date();
    grant = await req.db.collection('mcpAuthorizations').findOne({
      kind: 'grant',
      resource: origin + '/mcp/private',
      accessHash: digest(value),
      accessExpiresAt: { $gt: ts },
      expiresAt: { $gt: ts },
      revoked: { $ne: true },
    });
    token = await connection(req.db, grant);
  } else
    token = await claim(
      req,
      req.db,
      value,
      text(req.headers, 'x-myscoutee-client-id'),
      adminPath ? 'admin-client' : 'integration',
    );
  if (!token) fail(401);
  const user = await req.db.collection('users').findOne({ userId: token.ownerUserId });
  if (adminPath && !admin(user)) fail(403);
  if (!active(user)) fail(401);
  if (!adminPath && text(user, 'workspaceGroupId')) fail(403);
  const accessMode = mode(user, token._id, mcp);
  if (accessMode === 'blocked') fail(403);
  const config = adminPath || text(user, 'accountUserId') ? null : await settings(req.db);
  user.admin =
    adminPath || !!(config?.adminAccessEnabled && config.adminEmails?.includes(text(user, 'email').toLowerCase()));
  return { user, accessMode, grant };
}
async function api(req) {
  const { user, accessMode, grant } = await access(req),
    uid = user.userId;
  const path = req.routeOptions.url;
  const read = ['read', 'full'].includes(accessMode),
    personal = !user.admin && !user.operator;
  if (path.endsWith('/connect')) {
    const operations = !read
      ? []
      : user.admin
        ? ['adminOverview']
        : personal
          ? ['listChats', 'chatDetails', 'chatMessages', 'listNotifications']
          : [];
    return {
      connected: true,
      maxBatchSize: 1000,
      profileId: uid,
      profileName: user.name,
      groupId: null,
      groupName: null,
      operations,
      inviteGroups: [],
      accessMode,
    };
  }
  if (path.includes('/mcp/events')) return events(req, user, accessMode, grant);
  if (path.endsWith('/overview')) {
    if (!user.admin || !admin(user) || (!read && !path.startsWith('/admin-client/'))) fail(403);
    let row;
    try {
      row = await req.db.collection('chats').findOne(
        { ownerUserId: uid, unread: { $gt: 0 }, lastSenderId: { $ne: uid } },
        { projection: { dateIso: 1 }, sort: { dateIso: -1 } },
      );
    } catch (error) {
      if (error instanceof MongoError) fail(503);
      throw error;
    }
    const unreadVersion = row?.dateIso ?? '';
    if (typeof unreadVersion !== 'string') fail(503);
    return {
      attention: {
        unreadMessages: activityCount(user.activities?.chat?.all),
        unreadVersion,
        failedJobs: activityCount(user.activities?.adminJobs),
      },
    };
  }
  if (!read) fail(403);
  if (!personal) fail(403);
  const q = req.query,
    limit = integer(q.limit, 20);
  if (limit < 1 || limit > 100) fail(400);
  if (path.endsWith('/notifications')) return page(req.db, user, q);
  if (!req.params.id) return listing(req.db, user, { contextFilter: q.context, cursor: q.cursor, limit });
  if (path.endsWith('/messages')) return history(req, user, req.params.id, q, false);
  return byId(req.db, user, req.params.id);
}
export function clients(app) {
  integrationSettings(app);
  oauth(app);
  for (const action of ['subscribe', 'unsubscribe'])
    app.post('/integrations/v1/mcp/events/' + action, { bodyLimit: 65536 }, api);
  app.post('/integrations/v1/connect', api);
  app.get('/admin-client/v1/overview', api);
  for (const path of [
    'chats',
    'chats/:id',
    'chats/:id/messages',
    'notifications',
    'query/admin/overview',
    'mcp/events',
  ])
    app.get('/integrations/v1/' + path, api);
}
