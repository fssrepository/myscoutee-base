import { language } from '../help/documents.mjs';

const catalogs = new WeakMap();
function cached(db, key, load) {
  const cache = catalogs.get(db);
  if (!cache.has(key))
    cache.set(
      key,
      load().catch((error) => {
        cache.delete(key);
        throw error;
      }),
    );
  return cache.get(key);
}
export function setSettings(db, snapshot) {
  catalogs.get(db).set('settings', Promise.resolve(snapshot));
}
export function settings(db) {
  return cached(db, 'settings', () => db.collection('appSettings').findOne({}));
}
export function load(db, lang) {
  return cached(db, lang, async () => {
    const meta = await db.collection('i18n_bundles').findOne({ lang });
    const rows = db.collection('i18n_messages').find({ lang }, { projection: { _id: 0, key: 1, value: 1 } });
    const data = Object.create(null);
    for await (const row of rows) data[row.key] = row.value;
    return { lang, version: meta?.version || '', data };
  });
}
export async function message(req, key) {
  return (await load(req.db, language(req))).data[key] || (await load(req.db, 'en')).data[key] || null;
}
export function localization(app, publish = true) {
  for (const db of new Set([app.realDB, app.demoDB])) {
    const cache = new Map();
    catalogs.set(db, cache);
    if (process.env.MONGODB_REPLICA_SET) {
      const changes = db.watch([{ $match: { 'ns.coll': { $in: ['i18n_bundles', 'i18n_messages', 'appSettings'] } } }]);
      changes.on('change', () => cache.clear());
      changes.on('error', () => cache.clear());
      app.addHook('onClose', async () => changes.close());
    }
  }
  if (!publish) return;
  app.get('/i18n/bundle', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const result = await load(req.db, language(req));
    return req.query.version === result.version ? { ...result, data: null } : result;
  });
}
