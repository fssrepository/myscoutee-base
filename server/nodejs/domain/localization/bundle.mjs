import { language } from '../help/documents.mjs';

import { timingSafeEqual } from 'node:crypto';

const path = '/_internal/v1/localization/bundle';
const remote = new WeakMap();
const credential = () => {
  const token = process.env.MYSCOUTEE_REMOTE_LOCALIZATION_READ_TOKEN;
  if (!/^[a-zA-Z0-9_-]{43,128}$/.test(token ?? '')) throw new Error('Invalid localization credential');
  return 'Bearer ' + token;
};
async function read(db, lang) {
  const url = new URL(process.env.MYSCOUTEE_REMOTE_LOCALIZATION_URL);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && process.env.MYSCOUTEE_REMOTE_LOCALIZATION_ALLOW_INSECURE_HTTP === 'true')))
    throw new Error('Invalid localization origin');
  const previous = catalogs.get(db).get(lang);
  url.pathname = path;
  url.search = new URLSearchParams({lang, version: previous?.version ?? ''});
  const response = await fetch(url, {
    headers: {authorization: credential(), 'X-MyScoutee-Session-Mode': remote.get(db)},
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Localization unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 2 ** 21) throw new Error('Oversized translation bundle');
    chunks.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString());
  if (result.lang !== lang || typeof result.version !== 'string') throw new Error('Invalid translation bundle');
  if (result.data === null && previous?.version === result.version) return previous;
  if (!result.data || typeof result.data !== 'object' || Array.isArray(result.data)) throw new Error('Invalid translations');
  catalogs.get(db).set(lang, result);
  return result;
}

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
  if (remote.has(db)) return read(db, lang);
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
    if (!publish) remote.set(db, db === app.realDB ? 'REAL' : 'DEMO');
    const cache = new Map();
    catalogs.set(db, cache);
    if (process.env.MONGODB_REPLICA_SET) {
      const changes = db.watch([{ $match: { 'ns.coll': { $in: publish ? ['i18n_bundles', 'i18n_messages', 'appSettings'] : ['appSettings'] } } }]);
      changes.on('change', () => cache.clear());
      changes.on('error', () => cache.clear());
      app.addHook('onClose', async () => changes.close());
    }
  }
  if (!publish) return;
  if (process.env.MYSCOUTEE_ASSEMBLY === 'communication') {
    const expected = Buffer.from(credential());
    app.get(path, async (req, reply) => {
      const provided = Buffer.from(req.headers.authorization ?? '');
      if (provided.length !== expected.length || !timingSafeEqual(expected, provided)) return reply.code(401).send({code:'UNAUTHORIZED'});
      const mode = req.headers['x-myscoutee-session-mode'];
      if (!['DEMO','REAL'].includes(mode)) return reply.code(400).send({code:'INVALID_REQUEST'});
      const lang = language({query:req.query,headers:{'accept-language':req.query.acceptLanguage ?? ''}});
      const bundle = await load(mode === 'DEMO' ? app.demoDB : app.realDB,lang);
      return req.query.version && req.query.version === bundle.version ? {...bundle,data:null} : bundle;
    });
  }
  app.get('/i18n/bundle', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const result = await load(req.db, language(req));
    return req.query.version === result.version ? { ...result, data: null } : result;
  });
}
