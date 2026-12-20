import { advertise } from './mobile.mjs';
import { createHash } from 'node:crypto';
import cluster from 'node:cluster';
import { availableParallelism } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import multipart from '@fastify/multipart';
import { MongoClient } from 'mongodb';
import { createClient } from 'redis';

const env = process.env;
export const prod = env.SPRING_PROFILES_ACTIVE === 'prod';
export const text = (obj, key) => (typeof obj?.[key] === 'string' ? obj[key].trim() : '');
export const strings = (obj, fields) => Object.fromEntries(fields.split(' ').map((key) => [key, text(obj, key)]));
export function fail(statusCode) {
  throw Object.assign(new Error('Request rejected'), { statusCode });
}
export function integer(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string' || !/^[+-]?\d+$/.test(value.trim()) || +value < -2147483648 || +value > 2147483647)
    fail(400);
  return +value;
}

function database(name, uri) {
  if (!uri) {
    const user = encodeURIComponent(env.MONGODB_USERNAME || env.MONGO_APP_USERNAME || 'guest');
    const password = encodeURIComponent(env.MONGODB_PASSWORD || env.MONGO_APP_PASSWORD || 'guest');
    const host = env.MONGODB_HOST || (prod ? 'mongodb' : 'localhost');
    uri = 'mongodb://' + user + ':' + password + '@' + host + ':' + (env.MONGODB_PORT || 27017) + '/' + name;
    if (env.MONGODB_REPLICA_SET) uri += '?replicaSet=' + encodeURIComponent(env.MONGODB_REPLICA_SET);
  }
  return new MongoClient(uri, { maxPoolSize: 32, serverSelectionTimeoutMS: 5000 }).db(name);
}

const headers = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'geolocation=(), microphone=(), camera=()',
  'cache-control': 'no-cache, no-store, max-age=0, must-revalidate',
};
function concurrency() {
  let n = availableParallelism();
  const file = '/sys/fs/cgroup/cpu.max';
  if (existsSync(file)) {
    const [quota, period] = readFileSync(file, 'utf8').trim().split(' ');
    if (quota !== 'max') n = Math.min(n, Math.ceil(Number(quota) / Number(period)));
  }
  return Number(env.WEB_CONCURRENCY || n);
}

export async function serve(register) {
  const count = concurrency();
  const management =
    env.MYSCOUTEE_ASSEMBLY && env.MYSCOUTEE_ASSEMBLY !== 'monolith' ? await import('./management.mjs') : null;
  if (cluster.isPrimary && count > 1) {
    management?.collect();
    const slots = new Map();
    function start(i) {
      slots.set(cluster.fork({ MYSCOUTEE_WORKER_SLOT: String(i) }).id, i);
    }
    for (let i = 0; i < count; i++) start(i);
    let stopping = false;
    cluster.on('exit', (worker) => {
      const slot = slots.get(worker.id);
      slots.delete(worker.id);
      if (!stopping) start(slot);
    });
    const close = () => {
      stopping = true;
      for (const worker of Object.values(cluster.workers)) worker.process.kill('SIGTERM');
    };
    process.on('SIGTERM', close);
    process.on('SIGINT', close);
    return;
  }
  const name = env.MONGODB_DATABASE || (prod ? 'production_db' : 'demo_db');
  const real = database(name, env.SPRING_MONGODB_URI);
  const demoName = env.MONGODB_DEMO_DATABASE || name;
  const demo =
    demoName === name && env.MONGODB_DEMO_URI === env.SPRING_MONGODB_URI
      ? real
      : database(demoName, env.MONGODB_DEMO_URI);
  const redis = createClient({
    socket: {
      host: env.SPRING_DATA_REDIS_HOST || (prod ? 'redis' : 'localhost'),
      port: Number(env.SPRING_DATA_REDIS_PORT || 6379),
    },
  });
  redis.on('error', (err) => console.error('Redis', err.code));
  await redis.connect();
  const app = Fastify({ routerOptions: { maxParamLength: 1024 }, requestTimeout: 15000, keepAliveTimeout: 60000 });
  app.decorate('realDB', real).decorate('demoDB', demo).decorate('redis', redis);
  app.decorateRequest('demo', false).decorateRequest('db', null);
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_, s, done) =>
    done(null, Object.fromEntries(new URLSearchParams(s))),
  );
  await app.register(websocket);
  await app.register(multipart);
  app.addHook('onRequest', async (req, reply) => {
    reply.headers(headers);
    const agent = req.headers['user-agent'];
    if (agent?.includes('MyScouteeBuild/')) await advertise(reply, agent);
    req.demo =
      text(req.headers, 'x-app-session-kind').toLowerCase() === 'demo' ||
      text(req.query, 'sessionKind').toLowerCase() === 'demo';
    req.db = req.demo ? demo : real;
  });
  app.setErrorHandler((err, req, reply) => {
    if (!err.statusCode) console.error(req.routeOptions.url, err.name, err.code, err.stack?.split('\n')[1]);
    reply.code(err.statusCode || 500).send();
  });
  const healthy = async () => {
    try {
      await real.command({ ping: 1 }, { timeoutMS: 3000 });
      if (!redis.isReady) return false;
      await redis.ping();
      return true;
    } catch {
      return false;
    }
  };
  const health = async (_, reply) => ((await healthy()) ? { status: 'UP' } : reply.code(503).send({ status: 'DOWN' }));
  if (!management) {
    const { status } = await import('./runtime.mjs');
    status(app, healthy);
  }
  app.get('/health', health);
  if (management) await management.management(app, health);
  app.addHook('onClose', async () => {
    await real.client.close();
    if (demo !== real) await demo.client.close();
    redis.destroy();
  });
  await register(app);
  await app.listen({ host: env.SERVER_ADDRESS || '0.0.0.0', port: Number(env.SERVER_PORT || 8080) });
  const stop = async () => {
    await app.close();
    process.disconnect?.();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

// Java's nameUUIDFromBytes gives retransmitted socket messages a stable identity.
export function nameUUID(name) {
  const bytes = createHash('md5').update(name).digest();
  bytes[6] = (bytes[6] & 15) | 48;
  bytes[8] = (bytes[8] & 63) | 128;
  const s = bytes.toString('hex');
  return [s.slice(0, 8), s.slice(8, 12), s.slice(12, 16), s.slice(16, 20), s.slice(20)].join('-');
}
