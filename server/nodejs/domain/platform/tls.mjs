import { randomBytes } from 'node:crypto';
import { open, lstat, rename, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, dirname, join } from 'node:path';
import { fail, text, strings } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
const root = process.env.OPERATOR_TLS_STATE_DIR || '/var/lib/myscoutee-template/tls';
const base = '/operator/configuration/tls';
const host = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
async function info(path) {
  try {
    return await lstat(path);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
async function read(path) {
  if (!(await info(path))?.isFile()) return null;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const meta = await file.stat();
    if (!meta.isFile() || meta.size > 262144) fail(503);
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}
function view(data, enabled) {
  return {
    capability: enabled ? 'AVAILABLE' : 'BACKEND_UNAVAILABLE',
    unavailableReason: enabled ? null : 'operator.configuration.tls.backend.unavailable',
    enabled: !!data?.enabled,
    mode: text(data, 'mode') || 'AUTOMATIC',
    autoRenew: data?.autoRenew ?? enabled,
    domain: text(data, 'domain').toLowerCase(),
    contactEmail: text(data, 'contactEmail').toLowerCase(),
    certificateConfigured: !!data?.certificateConfigured,
    certificateIssuer: text(data, 'certificateIssuer') || null,
    certificateExpiresAt: text(data, 'certificateExpiresAt') || null,
    updatedAt: text(data, 'updatedAt') || null,
  };
}
const queued = (jobId) => ({
  jobId,
  phase: 'QUEUED',
  percent: 0,
  message: 'operator.configuration.tls.job.queued',
  updatedAt: new Date().toISOString(),
  configuration: null,
});
async function submit(inbox, q, actor, action) {
  const config = {
    ...strings(q, 'mode domain contactEmail certificate privateKey'),
    enabled: q.enabled === true,
    autoRenew: q.autoRenew === true,
  };
  const { certificate, privateKey, contactEmail, enabled } = config,
    domain = config.domain.toLowerCase();
  if (
    !actor ||
    /[\r\n]/.test(actor) ||
    actor.length > 160 ||
    domain.length > 253 ||
    contactEmail.length > 254 ||
    Math.max(certificate.length, privateKey.length) > 131072 ||
    (action !== 'APPLY' && !enabled) ||
    (enabled && !host.test(domain))
  )
    fail(400);
  if (config.mode === 'AUTOMATIC') {
    if (enabled && !contactEmail.includes('@')) fail(400);
  } else {
    if (config.autoRenew || !!certificate !== !!privateKey) fail(400);
    if (enabled && action !== 'TEST_DOMAIN' && !certificate) {
      const old = view(await read(join(root, 'runtime/configuration.json')), true);
      if (!old.certificateConfigured || old.mode !== 'MANUAL' || old.domain !== domain) fail(400);
    }
  }
  const jobId = 'tls_' + randomBytes(16).toString('hex'),
    job = queued(jobId);
  const request = {
    schemaVersion: 1,
    jobId,
    action,
    requestedAt: job.updatedAt,
    requestedBy: actor,
    configuration: config,
  };
  const directory = await open(inbox, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const temp = join(inbox, '.' + jobId + '.tmp');
    const file = await open(temp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(request));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, join(inbox, jobId + '.json'));
      await directory.sync();
    } catch (e) {
      await unlink(temp).catch(() => {});
      throw e;
    }
  } finally {
    await directory.close();
  }
  return job;
}
async function handle(req, reply) {
  const user = await identify(req);
  if (!user.operator) fail(403);
  const enabled = !req.demo && process.env.OPERATOR_TLS_ENABLED?.toLowerCase() === 'true',
    job = req.params?.job,
    test = req.method === 'POST';
  const q = test ? req.body?.configuration : req.body;
  if (
    (test && !['DOMAIN', 'CERTIFICATE'].includes(req.body?.kind)) ||
    (req.method !== 'GET' && !['MANUAL', 'AUTOMATIC'].includes(q?.mode)) ||
    (req.method === 'PUT' && q?.contactEmail && !/^[^\s@]+@[^\s@]+(?<!\.)$/.test(q.contactEmail))
  )
    fail(400);
  if (!enabled && !job && req.method === 'GET') return view(null, false);
  if (!enabled || !isAbsolute(root) || dirname(root) === '/') fail(503);
  const inbox = join(root, 'inbox/requests');
  try {
    if (job) {
      if (!/^tls_[a-f0-9]{32}$/.test(job)) fail(400);
      const status = await read(join(root, 'runtime/jobs', job, 'status.json'));
      if (!status) {
        if ((await info(join(inbox, job + '.json')))?.isFile()) return queued(job);
        fail(404);
      }
      if (status.jobId !== job) fail(503);
      const { jobId, phase, percent, message, updatedAt, configuration } = status;
      return {
        jobId,
        phase,
        percent,
        message,
        updatedAt,
        configuration: configuration ? view(configuration, true) : null,
      };
    }
    if (req.method === 'GET') return view(await read(join(root, 'runtime/configuration.json')), true);
    const item = await submit(inbox, q, user.userId, test ? 'TEST_' + req.body.kind : 'APPLY');
    reply.code(202);
    return item;
  } catch (e) {
    if (e.statusCode) throw e;
    fail(503);
  }
}
export function tls(app) {
  app.route({ url: base, method: ['GET', 'PUT'], handler: handle });
  app.get(base + '/jobs/:job', handle);
  app.post(base + '/tests', handle);
}
