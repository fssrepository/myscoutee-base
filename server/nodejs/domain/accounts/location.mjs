import { fail, integer, text, strings } from '../../common/bootstrap.mjs';
import { message } from '../localization/bundle.mjs';

export const gate = process.env.AUTH_REGION_SECURITY_ENABLED?.toLowerCase() !== 'false';
const fields = 'name city initials gender statusText status profileStatus deletedAtIso';
const projection = {
  _id: 0,
  ...Object.fromEntries(
    (fields + ' age images userId operator hostTier locationCoordinates completion profileFormVersion')
      .split(' ')
      .map((k) => [k, 1]),
  ),
};
export function point(location) {
  const { latitude: lat, longitude: lon } = location || {};
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
    ? [lon, lat]
    : null;
}

export async function partitions(db, points) {
  const regions = new Map();
  for (let start = 0; start < points.length; start += 128) {
    const pipeline = [];
    for (let i = start; i < Math.min(points.length, start + 128); i++) {
      const geo = { type: 'Point', coordinates: points[i] };
      const branch = [
        { $match: { geometry: { $geoIntersects: { $geometry: geo } } } },
        { $sort: { specificity: -1 } },
        { $limit: 1 },
        { $project: { _id: 0, partitionKey: 1, index: { $literal: i } } },
      ];
      if (i === start) pipeline.push(...branch);
      else pipeline.push({ $unionWith: { coll: 'countryPartitions', pipeline: branch } });
    }
    for await (const row of db.collection('countryPartitions').aggregate(pipeline))
      regions.set(String(points[row.index]), text(row, 'partitionKey'));
  }
  return regions;
}

async function eligibility(req) {
  const { latitude, longitude } = req.query;
  let coords = null,
    partitionKey = null,
    error = null;
  if (latitude || longitude) {
    if (!text(req.query, 'latitude') || !text(req.query, 'longitude')) fail(400);
    coords = point({ latitude: +latitude, longitude: +longitude });
    if (!coords) fail(400);
    if (gate) {
      partitionKey = (await partitions(req.db, [coords])).get(String(coords)) || null;
      if (!partitionKey) error = await message(req, 'account.login.region.unavailable');
    }
  }
  return {
    eligible: !gate || !!partitionKey,
    partitionKey,
    message: error,
    securityGateEnabled: gate,
    locationRequired: gate && !coords,
  };
}

async function demoUsers(req) {
  const role = text(req.query, 'role').toLowerCase(),
    member = !['admin', 'operator'].includes(role);
  const limit = req.query.limit ? Math.min(500, Math.max(1, integer(req.query.limit, 1))) : 0;
  const users = [],
    points = new Map(),
    db = req.server.demoDB;
  const cursor = db
    .collection('users')
    .find(
      { workspaceGroupId: null },
      { projection, sort: { name: 1, userId: 1 }, collation: { locale: 'en', strength: 2 } },
    );
  for await (const u of cursor) {
    const id = text(u, 'userId');
    if (!id || text(u, 'profileStatus') === 'onboarding') continue;
    const admin = id.startsWith('admin-demo-') || text(u, 'hostTier').toLowerCase() === 'admin';
    if (!(role === 'admin' ? admin : role === 'operator' ? u.operator : !admin && !u.operator)) continue;
    const image = (u.images || []).find((v) => v?.trim())?.trim() || '';
    const locationCoordinates = u.locationCoordinates || null;
    if (!text(u, 'name') && u.age == null && !locationCoordinates && !image) continue;
    const coords = point(locationCoordinates);
    if (member && gate && coords) points.set(String(coords), coords);
    users.push({
      ...strings(u, fields),
      id,
      locationCoordinates,
      avatarUrl: image.replace(/\/large\.webp$/, '/small.webp'),
      completion: Math.max(0, u.completion || 0),
      profileFormVersion: Math.max(0, u.profileFormVersion || 0),
    });
    if (users.length === limit) break;
  }
  const regions = await partitions(db, [...points.values()]);
  for (const user of users) {
    const coords = point(user.locationCoordinates);
    user.locationRequired = member && (!coords || (gate && !regions.get(String(coords))));
  }
  return users;
}
export function location(app) {
  app.get('/auth/eligibility', eligibility);
  app.get('/auth/demo-users', demoUsers);
}
