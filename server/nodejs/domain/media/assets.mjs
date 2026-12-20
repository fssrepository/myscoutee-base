import { authorize } from '../access/policy.mjs';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { fail, text } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import { requireChat } from '../chat/chats.mjs';
import { viewer } from './session.mjs';
import { convert, download } from './images.mjs';

const prefixes = [
  'public/demo/',
  'public/branding/',
  'images/demo-profiles/',
  'images/demo-assets/',
  'images/demo-events/',
  'images/system/',
  'payment-cards/',
  'seeded-help/',
];
const allowed = {
  images: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  documents: [
    'application/pdf',
    'text/plain',
    'text/csv',
    'application/msword',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.spreadsheet',
  ],
  audio: ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/webm', 'audio/wav', 'audio/x-wav'],
};
const env = process.env,
  prod = env.SPRING_PROFILES_ACTIVE === 'prod';
const Bucket = env.MEDIA_BUCKET || 'myscoutee-media',
  maxBytes = 10 << 20;
let client;
function storage() {
  if (client) return client;
  const fallback = prod ? '' : 'minioadmin';
  const accessKeyId = env.MEDIA_OBJECT_STORE_ACCESS_KEY || env.MINIO_ROOT_USER || fallback;
  const secretAccessKey = env.MEDIA_OBJECT_STORE_SECRET_KEY || env.MINIO_ROOT_PASSWORD || fallback;
  if (!accessKeyId || !secretAccessKey || env.MEDIA_ENABLED?.toLowerCase() === 'false') fail(503);
  return (client = new S3Client({
    endpoint: env.MEDIA_OBJECT_STORE_ENDPOINT || (prod ? 'http://minio:9000' : 'http://localhost:9000'),
    region: env.MEDIA_OBJECT_STORE_REGION || 'eu-central-1',
    forcePathStyle: env.MEDIA_OBJECT_STORE_PATH_STYLE?.toLowerCase() !== 'false',
    credentials: { accessKeyId, secretAccessKey },
  }));
}
const segment = (s) =>
  s
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
const isPublic = (key) => prefixes.some((prefix) => key.startsWith(prefix));
const encode = (key) => key.split('/').map(encodeURIComponent).join('/');
const url = (key) => (isPublic(key) ? '/media/public?key=' : '/api/media/private?key=') + encode(key);
function validate(key) {
  if (
    !key.trim() ||
    key.length > 2048 ||
    /[\x00-\x1f\x7f\\]/.test(key) ||
    key.split('/').some((v) => ['', '.', '..'].includes(v))
  )
    fail(400);
}

async function visible({ db, user }, key) {
  if (isPublic(key)) return true;
  const [kind, owner, entity, name] = key.replace(/^private\//, '').split('/'),
    uid = user.userId;
  if (!name || !Object.hasOwn(allowed, kind)) return false;
  if (owner === segment(uid)) return true;
  if (kind === 'images' && (entity === owner || entity === 'profile-onboarding')) {
    const row = await db.collection('users').findOne({ userId: owner }, { projection: { profileStatus: 1 } });
    const status = text(row, 'profileStatus').toLowerCase();
    if (status !== 'friends only') return status === 'public';
    const [a, b] = [owner, uid].sort();
    return !!(await db
      .collection('userFriendships')
      .findOne({ _id: a.length + ':' + a + b }, { projection: { _id: 1 } }));
  }
  const keys = new Set([key]);
  if (kind === 'images')
    for (const v of ['original', 'small.webp', 'medium.webp', 'large.webp'])
      keys.add(key.slice(0, key.lastIndexOf('/') + 1) + v);
  const refs = [...keys].flatMap((k) =>
    ['/api/media/private?key=', '/media/private?key=', '/media/public?key=', '/api/media/public?key='].map(
      (p) => p + encode(k),
    ),
  );
  const match = {
    deletedAtIso: { $in: ['', null] },
    $or: [{ 'attachments.url': { $in: refs } }, { 'attachments.previewUrl': { $in: refs } }],
  };
  const seen = new Set();
  for await (const row of db.collection('chatMessages').find(match, { projection: { chatId: 1 } })) {
    if (!row.chatId || seen.has(row.chatId)) continue;
    seen.add(row.chatId);
    try {
      await requireChat(db, user, row.chatId);
      return true;
    } catch (err) {
      if (err.statusCode !== 404) throw err;
    }
  }
  return false;
}
async function read(req, reply) {
  const secure = req.routeOptions.url.endsWith('/private'),
    actor = secure ? await viewer(req) : null;
  const key = typeof req.query.key === 'string' ? req.query.key : '';
  validate(key);
  if (!secure && !isPublic(key)) return reply.redirect(url(key), 307);
  if (secure && !(await visible(actor, key))) fail(403);
  if (secure)
    await authorize(actor.db, 'media.read', actor.user.userId, actor.user.userId, key, { actorCanReadMedia: true });
  let object;
  try {
    object = await storage().send(new GetObjectCommand({ Bucket, Key: key }));
  } catch (e) {
    fail(e.$metadata?.httpStatusCode === 404 ? 404 : 503);
  }
  reply
    .header('cache-control', secure ? 'no-store, private' : 'max-age=31536000, public')
    .type(object.ContentType || 'application/octet-stream');
  if (key.startsWith('private/documents/')) reply.header('content-disposition', 'attachment');
  return reply.send(object.Body);
}
async function put(Key, ContentType, Body) {
  await storage().send(new PutObjectCommand({ Bucket, Key, ContentType, Body }));
  return url(Key);
}
async function store(prefix, kind, { data, mime, name }) {
  if (kind !== 'images') {
    const ext = extname(name).toLowerCase();
    return { uploaded: true, url: await put(prefix + (/^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ''), mime, data) };
  }
  const images = await convert(data, mime);
  const keys = [],
    variants = {};
  try {
    for (const [label, bytes] of Object.entries({ original: data, ...images })) {
      const key = prefix + '/' + label + (label === 'original' ? '' : '.webp');
      variants[label + 'Url'] = await put(key, label === 'original' ? mime : 'image/webp', bytes);
      keys.push(key);
    }
  } catch (error) {
    for (const Key of keys) await storage().send(new DeleteObjectCommand({ Bucket, Key }));
    throw error;
  }
  return { uploaded: true, url: variants.largeUrl, imageUrl: variants.largeUrl, imageSet: variants, ...variants };
}
async function upload(req) {
  const user = await identify(req),
    imported = req.routeOptions.url.endsWith('/import');
  const kind = imported ? 'images' : req.routeOptions.url.split('/').at(-1);
  if (Number(req.headers['content-length']) > maxBytes) fail(413);
  const fields = imported ? req.body : Object.create(null);
  let file;
  if (!imported) {
    for await (const p of req.parts({ limits: { fileSize: maxBytes, files: 1, fields: 16 } })) {
      if (p.type === 'file') {
        if (p.fieldname !== kind.replace(/s$/, '')) fail(400);
        file = { data: await p.toBuffer(), name: p.filename || '', mime: p.mimetype.split(';')[0].toLowerCase() };
      } else fields[p.fieldname] = p.value;
    }
    if (!file) fail(400);
  }
  const owner = text(fields, 'ownerId'),
    entity = text(fields, 'entityId');
  if (!owner || (kind === 'documents' && !entity)) fail(400);
  if (owner !== user.userId && (kind === 'documents' || !req.demo)) fail(403);
  if (kind === 'documents' || !req.demo)
    await authorize(req.db, imported ? 'user.media.import' : 'user.media.upload', user.userId, owner, owner);
  let namespace = 'private';
  if (kind !== 'documents') {
    if (req.demo) namespace = 'public/demo';
    else if (entity === 'deployment-branding-logo' && user.operator) namespace = 'public/branding';
  }
  const prefix = [namespace, kind, segment(owner), segment(entity) || 'shared', Date.now() + '-' + randomUUID()].join(
    '/',
  );
  validate(prefix);
  if (imported) {
    file = await download(text(fields, 'imageUrl'));
    if (!file)
      return {
        uploaded: false,
        url: null,
        imageUrl: null,
        imageSet: null,
        originalUrl: null,
        smallUrl: null,
        mediumUrl: null,
        largeUrl: null,
      };
  }
  if (!file.data.length || file.data.length > maxBytes || !allowed[kind].includes(file.mime))
    fail(kind === 'documents' ? 400 : 503);
  try {
    return await store(prefix, kind, file);
  } catch {
    fail(503);
  }
}
export function assets(app) {
  for (const path of ['public', 'private']) app.get('/media/' + path, read);
  for (const path of [...Object.keys(allowed), 'images/import'])
    app.post('/media/' + path, { bodyLimit: maxBytes }, upload);
  app.addHook('onClose', async () => client?.destroy());
}
export { Bucket, storage, validate, segment };
