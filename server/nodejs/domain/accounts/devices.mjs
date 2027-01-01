import { fail, text, nameUUID } from '../../common/bootstrap.mjs';
import { MongoError } from 'mongodb';
import { identify } from './session.mjs';
export function destination(data, status) {
  const firebase = text(data, 'firebaseToken'), huawei = text(data, 'huaweiToken');
  if ((firebase && huawei) || /^(ios|hms):/.test(firebase) || huawei.length > 8188) {
    if (status) fail(status);
    return '';
  }
  return huawei ? 'hms:' + huawei : firebase;
}

async function update(req, reply) {
  const user = await identify(req);
  const remove = req.method === 'DELETE';
  const data = remove && req.body === undefined
    ? { deviceId: req.query.deviceId, firebaseToken: req.query.firebaseToken }
    : req.body === null ? {} : req.body;
  if (typeof data !== 'object' || Array.isArray(data)) fail(400);
  for (const field of ['deviceId', 'platform', 'firebaseToken', 'huaweiToken']) {
    if (data[field] != null && typeof data[field] !== 'string') fail(400);
  }
  if (data.notificationsEnabled != null && typeof data.notificationsEnabled !== 'boolean') fail(400);
  const device = text(data, 'deviceId'),
    platform = text(data, 'platform'),
    address = destination(data, 400),
    huawei = text(data, 'huaweiToken');
  if (!user.userId || (!device && !address)) return reply.send();
  if (!remove && ((platform === 'huawei-native') !== !!huawei || (platform === 'ios-native' && address.length > 8188)))
    fail(400);
  const key = huawei ? 'huaweiToken' : 'firebaseToken',
    token = huawei || address,
    ts = new Date().toISOString();
  const record = {
    deviceId: device || nameUUID(address),
    platform,
    [key]: token,
    notificationsEnabled: data.notificationsEnabled !== false,
    lastRegisteredAtIso: ts,
    lastSeenAtIso: ts,
  };
  const users = req.db.collection('users');
  try {
    for (;;) {
      const current = await users.findOne({ userId: user.userId }, { projection: { devices: 1 } });
      if (!current) return reply.send();
      const old = current.devices ?? null;
      let rows = Array.isArray(old) ? [...old] : [];
      if (remove) {
        rows = rows.filter(row => row && typeof row === 'object' &&
          ((device && text(row, 'deviceId') !== device) || (destination(row, 503) !== address && address)));
        if (rows.length === (old?.length ?? 0)) return reply.send();
      } else {
        const i = rows.findIndex(row => row && typeof row === 'object' &&
          ((device && text(row, 'deviceId') === device) || (destination(row, 503) === address && address)));
        rows[i < 0 ? rows.length : i] = record;
      }
      const match = { _id: current._id, devices: old };
      if ((await users.updateOne(match, { $set: { devices: rows } })).matchedCount) return reply.send();
    }
  } catch (error) {
    if (error instanceof MongoError) fail(503);
    throw error;
  }
}
// Match the delivery address at write time. A late rejection must not remove a replacement registration.
export async function removeRejectedDevice(users, userId, deviceId, address) {
  const match = { deviceId };
  if (address.startsWith('hms:')) {
    match.huaweiToken = address.slice(4);
    match.firebaseToken = { $in: [null, ''] };
  } else {
    const ios = address.startsWith('ios:');
    match.firebaseToken = ios ? address.slice(4) : address;
    match.huaweiToken = { $in: [null, ''] };
    match.platform = ios ? 'ios-native' : { $ne: 'ios-native' };
  }
  await users.updateOne({ userId }, { $pull: { devices: match } });
}

export function devices(app) {
  app.post('/activities/chats/devices', update);
  app.delete('/activities/chats/devices', update);
}
