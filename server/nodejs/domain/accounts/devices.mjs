import { fail, text, nameUUID } from '../../common/bootstrap.mjs';
import { identify } from './session.mjs';
async function update(req, reply) {
  let user = await identify(req);
  const remove = req.method === 'DELETE',
    data = req.body ?? (remove ? req.query : null);
  if (!data) fail(400);
  const device = text(data, 'deviceId'),
    platform = text(data, 'platform'),
    firebase = text(data, 'firebaseToken'),
    huawei = text(data, 'huaweiToken');
  if ((firebase && huawei) || /^(ios|hms):/.test(firebase) || huawei.length > 8188) fail(400);
  if (!device && !firebase && !huawei) return reply.send();
  if (!remove && ((platform === 'huawei-native') !== !!huawei || (platform === 'ios-native' && firebase.length > 8188)))
    fail(400);
  const key = huawei ? 'huaweiToken' : 'firebaseToken',
    token = huawei || firebase,
    ts = new Date().toISOString();
  const record = {
    deviceId: device || nameUUID(huawei ? 'hms:' + huawei : firebase),
    platform,
    [key]: token,
    notificationsEnabled: data.notificationsEnabled !== false,
    lastRegisteredAtIso: ts,
    lastSeenAtIso: ts,
  };
  const users = req.db.collection('users'),
    lookup = { userId: user.userId };
  for (let attempt = 0; attempt < 5; attempt++) {
    const old = user.devices ?? null;
    let rows = [...(old || [])];
    if (remove) {
      rows = rows.filter((row) => (device && row.deviceId !== device) || (token && row[key] !== token));
      if (rows.length === (old?.length || 0)) return reply.send();
    } else {
      const i = rows.findIndex((row) => (device && row.deviceId === device) || (token && row[key] === token));
      rows[i < 0 ? rows.length : i] = record;
    }
    if ((await users.updateOne({ ...lookup, devices: old }, { $set: { devices: rows } })).matchedCount)
      return reply.send();
    user = await users.findOne(lookup, { projection: { devices: 1 } });
    if (!user) fail(401);
  }
  fail(409);
}
export function devices(app) {
  app.post('/activities/chats/devices', update);
  app.delete('/activities/chats/devices', update);
}
