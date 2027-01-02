import { readFileSync } from 'node:fs';
import { firebaseEnabled } from '../platform/credentials.mjs';
import { text } from '../../common/bootstrap.mjs';
import { deliveryDevices, huaweiCredentials, notificationBrand } from './chat.mjs';
import { load } from '../localization/bundle.mjs';
import { enqueue } from '../integrations/events.mjs';
import { demoRealm } from '../integrations/settings.mjs';
const fields = JSON.parse(
  readFileSync(new URL('../../../resources/platform/release-notification.json', import.meta.url)),
);
const emails = [process.env.OPERATOR_USER, process.env.OPERATOR_BOOTSTRAP_EMAIL]
  .join(' ')
  .toLowerCase()
  .split(/[,;\s]+/)
  .filter(Boolean);
export async function notify(app, db, tag) {
  if (!emails.length || !tag?.trim()) return;
  const where = { email: { $in: emails }, operator: true, status: { $ne: 'D' } };
  let labels;
  for await (const user of db
    .collection('users')
    .find(where, { projection: { userId: 1, workspaceGroupId: 1, devices: 1, locationCoordinates: 1, integrationAccess: 1 } })) {
    const uid = text(user, 'userId');
    if (!uid || text(user, 'workspaceGroupId')) continue;
    const key = 'role:release-available:' + tag + ':' + uid,
      rows = db.collection('notificationOutbox');
    if (await rows.findOne({ _id: key }, { projection: { _id: 1 } })) continue;
    labels ??= (await load(db, 'en')).data;
    const title = labels[fields.notification_title_key],
      body = labels[fields.notification_message_key].replaceAll('{releaseVersion}', tag);
    const ts = new Date().toISOString();
    const cfg = await db
      .collection('deploymentConfigurations')
      .findOne({ _id: 'deployment-configuration' }, { projection: { 'firebase.active': 1, branding: 1 } });
    const payload = {
      ...fields, ...notificationBrand(cfg?.branding || {}), releaseVersion: tag, title, body,
      tag: 'release-available-' + tag, entityType: 'operator', entityId: tag, recipientScope: 'app-admin:operator',
    };
    if (payload.productLogoUrl) payload.icon = payload.badge = payload.productLogoUrl;
    const firebase = db === app.realDB && (cfg?.firebase?.active === true || firebaseEnabled());
    const huawei = db === app.realDB && !!huaweiCredentials();
    const snapshot = deliveryDevices(user, firebase, huawei);
    const common = {
      title,
      payload,
      createdDate: ts,
      updatedDate: ts,
      createdUser: 'operator',
      updatedUser: 'operator',
    };
    const item = {
      ...common,
      syncKey: key,
      notificationType: fields.type,
      entityType: 'operator',
      entityId: tag,
      recipientScope: 'app-admin:operator',
      recipientUserIds: [uid],
      deliveryStrategy: 'direct',
      firebaseDevices: { [uid]: snapshot },
      firebaseDeliveryRequested: Boolean(firebase || huawei),
      body,
      clickUrl: fields.url,
      tag: payload.tag,
      collapseKey: key,
      status: 'pending',
      pendingCounterTracked: true,
      retryCount: 0,
      nextRetryAt: ts,
      tokenSuccessCount: 0,
      tokenFailureCount: 0,
    };
    if (!(await rows.updateOne({ _id: key }, { $setOnInsert: item }, { upsert: true })).upsertedCount) continue;
    const inbox = {
      ...common,
      outboxId: key,
      recipientUserId: uid,
      kind: fields.type,
      category: 'app-admin',
      message: body,
      sourceType: 'operator',
      sourceId: tag,
      actionPath: fields.url,
      revision: 1,
      occurrenceCount: 1,
    };
    if (
      (
        await db
          .collection('userNotifications')
          .updateOne({ syncKey: key + ':' + uid }, { $setOnInsert: inbox }, { upsert: true })
      ).upsertedCount
    )
      await db.collection('users').updateOne({ userId: uid }, { $inc: { 'activities.notifications': 1 } });
    if (db === (demoRealm ? app.demoDB : app.realDB)) await enqueue(db, user, key);
  }
}
