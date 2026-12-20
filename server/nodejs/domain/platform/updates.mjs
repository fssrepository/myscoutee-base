import { createHash, randomBytes } from 'node:crypto';
import { notify } from '../notifications/releases.mjs';
import { lstat, open, mkdir, link, rename, unlink, readdir, statfs } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, dirname } from 'node:path';
import { fail } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import {
  spec,
  root,
  flag,
  config,
  version,
  current,
  jobId,
  directory,
  recovery,
  overview,
  job,
  status,
  jobs,
  releases,
  load,
} from './releases.mjs';
const base = '/operator/updates';
const hex = (n) => randomBytes(n).toString('hex');
const now = () => new Date().toISOString();
const lock = 'operator:updates:staging';
async function sync(path) {
  const handle = await open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function record(path, data, replace = false) {
  const tmp = join(dirname(path), '.' + hex(16) + '.tmp');
  const handle = await open(tmp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(data));
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (replace) await rename(tmp, path);
  else {
    await link(tmp, path);
    await unlink(tmp);
  }
  await sync(dirname(path));
}
async function progress(path, row, phase, percent) {
  Object.assign(row, { phase, percent, message: spec.messages[phase], updatedAt: now() });
  await record(join(path, 'status.json'), row, true);
  const f = await open(
    join(path, 'events.ndjson'),
    constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await f.writeFile(JSON.stringify(row) + '\n');
    await f.sync();
  } finally {
    await f.close();
  }
}
async function stage(path, row, m, prior) {
  const partial = join(path, '.artifact.part');
  let published = false;
  try {
    await progress(path, row, 'DOWNLOADING', 10);
    const handle = await open(partial, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      const total = await load(m.artifactUrl, m.artifactSizeBytes, async (buf, count) => {
        await handle.writeFile(buf);
        hash.update(buf);
        const percent = 10 + Math.floor((50 * count) / m.artifactSizeBytes);
        if (percent >= row.percent + 5) await progress(path, row, 'DOWNLOADING', percent);
      });
      if (total !== m.artifactSizeBytes || 'sha256:' + hash.digest('hex') !== m.artifactSha256) return;
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(partial, join(path, 'myscoutee.deb'));
    await progress(path, row, 'STAGING', 65);
    await record(join(root, 'requests', row.jobId + '.json'), {
      schema_version: 1,
      job_id: row.jobId,
      requested_at: row.requestedAt,
      requested_by: row.requestedBy,
      manifest_hash: row.manifestHash,
      release_version: m.releaseVersion,
      channel: m.channel,
      artifact_name: 'myscoutee.deb',
      artifact_size_bytes: m.artifactSizeBytes,
      artifact_sha256: m.artifactSha256,
      package_signing_key_id: m.packageSigningKeyId,
      package_signature: m.packageSignature,
      rollback_job_id: prior || null,
    });
    published = true;
    await progress(path, row, 'AWAITING_HOST', 70);
  } finally {
    if (!published) {
      await unlink(partial).catch(() => {});
      await progress(path, row, 'FAILED', 100);
    }
  }
}
async function approve(redis, actor, announcement, prior) {
  if (!actor || actor.length > 160 || /[\r\n]/.test(actor)) fail(400);
  let item;
  if (prior) {
    if (!jobId.test(prior)) fail(400);
    const point = (await directory(root)) && (await recovery());
    if (point?.jobId !== prior) fail(409);
    item = await releases(point.targetVersion);
    if (item.updateManifest.artifactSha256 !== point.artifactSha256) fail(409);
  } else {
    if (typeof announcement !== 'string' || !/^ann_[0-9a-f]{32}$/.test(announcement)) fail(400);
    item = (await releases()).items[0];
    if (item?.announcementId !== announcement) fail(409);
  }
  const m = item.updateManifest;
  if (
    !prior &&
    (version(current) < version(m.minimumCompatibleVersion) ||
      version(current) > version(m.maximumCompatibleVersion) ||
      version(m.releaseVersion) <= version(current))
  )
    fail(409);
  const id = 'upd_' + hex(16);
  if (!(await redis.set(lock, id, { NX: true, EX: 3600 }))) fail(409);
  const release = () =>
    redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0", {
      keys: [lock],
      arguments: [id],
    });
  try {
    for (const area of ['', 'jobs', 'staging', 'requests']) {
      const dir = join(root, area);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await directory(dir);
    }
    if ((await readdir(join(root, 'requests'))).some((f) => /^upd_.*\.json$/.test(f))) fail(409);
    for (const key of await jobs('jobs')) {
      const old = await status('jobs', key);
      if (old && !spec.terminal.includes(old.phase)) fail(409);
    }
    const info = await statfs(join(root, 'staging')),
      reserve = Number(config('STAGING_SAFETY_RESERVE_BYTES', '536870912'));
    if (!Number.isSafeInteger(reserve) || reserve < 0 || info.bsize * info.bavail < m.artifactSizeBytes + reserve)
      fail(507);
    const path = join(root, 'staging', id);
    await mkdir(path, { mode: 0o700 });
    await sync(dirname(path));
    const row = {
      schemaVersion: 1,
      jobId: id,
      requestedAt: now(),
      requestedBy: actor,
      currentVersion: current,
      targetVersion: m.releaseVersion,
      manifestHash: item.updateManifestHash,
      channel: m.channel,
      artifactSha256: m.artifactSha256,
      monitorToken: null,
      backupPath: null,
    };
    await progress(path, row, 'CHECKING', 5);
    const response = { ...row };
    if (flag('MONITOR_ENABLED')) {
      const token = hex(32);
      await record(join(path, 'monitor.json'), {
        jobId: id,
        tokenSha256: createHash('sha256').update(token).digest('hex'),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      response.monitorToken = token;
    }
    void stage(path, row, m, prior)
      .finally(release)
      .catch((e) => console.error('Update staging failed', e.name));
    return response;
  } catch (e) {
    await release();
    throw e;
  }
}
async function handle(req, reply) {
  const user = await identify(req);
  if (!user.operator) fail(403);
  const { id, version: tag } = req.params;
  const path = req.routeOptions.url;
  if (req.method === 'POST') {
    if (!id && (!req.body || typeof req.body !== 'object')) fail(400);
    if (req.demo || !flag('ENABLED')) fail(409);
    const row = await approve(req.server.redis, user.userId, req.body?.announcementId, id);
    reply.code(202);
    return row;
  }
  if (path.startsWith(base + '/releases')) {
    const page = await releases(tag);
    if (!tag) await publish(req.server, [req.db], page);
    return page;
  }
  if (!id) return overview(req.demo);
  if (req.demo) fail(409);
  return job(id, path.endsWith('/events'), req.query);
}
async function publish(app, databases, page) {
  for (const item of page.items) {
    const tag = item.updateManifest.releaseVersion;
    if (version(tag) > version(current)) for (const db of databases) await notify(app, db, tag);
  }
}
export async function checkReleases(app) {
  const key = config('RELEASE_PUBLIC_KEY_PATH', '/etc/' + spec.package + '/update/release-public-key.pem');
  if ((await lstat(key).catch(() => null))?.isFile())
    await publish(app, new Set([app.realDB, app.demoDB]), await releases());
}
export function updates(app) {
  for (const path of ['', '/jobs/:id', '/jobs/:id/events', '/releases', '/releases/:version'])
    app.get(base + path, handle);
  app.post(base, { bodyLimit: 65536 }, handle);
  app.post(base + '/jobs/:id/rollback', handle);
}
