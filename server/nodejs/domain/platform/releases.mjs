import { createPublicKey, verify, createHash } from 'node:crypto';
import { readFileSync, constants } from 'node:fs';
import { open, lstat, readdir } from 'node:fs/promises';
import { join, dirname, isAbsolute } from 'node:path';
import { get } from 'node:https';
import { fail } from '../../common/bootstrap.mjs';

export const spec = JSON.parse(readFileSync(new URL('../../../resources/platform/update.json', import.meta.url)));
export const config = (name, fallback = '') => process.env['OPERATOR_UPDATE_' + name] ?? fallback;
export const flag = (name) => config(name).toLowerCase() === 'true';
export const root = config('STATE_DIR', '/var/lib/' + spec.package + '/update');
export const current = process.env.MYSCOUTEE_VERSION || '1.6.0';
export const jobId = /^upd_[0-9a-f]{32}$/;
export function version(v) {
  if (typeof v !== 'string' || v.length > 128 || !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}(-qa\.[1-9]\d*)?$/.test(v))
    fail(502);
  const [core, qa] = v.split('-qa.');
  return [...core.split('.'), qa ?? '9'.repeat(129)].map((s) => s.padStart(129, '0')).join('');
}
export async function directory(path) {
  if (!isAbsolute(path)) fail(500);
  try {
    if (!(await lstat(path)).isDirectory()) fail(500);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}
async function read(path, limit = 65536) {
  if (!(await directory(dirname(path)))) return;
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const meta = await file.stat();
    if (!meta.isFile()) return;
    if (meta.size > limit) fail(500);
    const body = await file.readFile();
    if (body.length > limit) fail(500);
    return body;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  } finally {
    await file?.close();
  }
}
function decode(data, id) {
  const v = JSON.parse(data);
  if (
    v.schemaVersion !== 1 ||
    v.jobId !== id ||
    !v.phase?.trim() ||
    !Number.isInteger(v.percent) ||
    v.percent < 0 ||
    v.percent > 100
  )
    fail(500);
  return Object.fromEntries(spec.statusFields.map((k) => [k, v[k] ?? null]));
}
export async function status(area, id) {
  if (!(await directory(join(root, area)))) return;
  const data = await read(join(root, area, id, 'status.json'));
  return data && decode(data, id);
}
export async function recovery() {
  try {
    const {
      jobId: id,
      fromVersion,
      targetVersion,
      artifactSha256,
    } = JSON.parse(await read(join(root, 'runtime/recovery.json'), 4096));
    if (
      jobId.test(id) &&
      current === fromVersion &&
      version(targetVersion) &&
      /^sha256:[a-f0-9]{64}$/.test(artifactSha256)
    )
      return { jobId: id, fromVersion, targetVersion, artifactSha256 };
  } catch {}
  return null;
}
export async function jobs(area) {
  const path = join(root, area);
  if (!(await directory(path))) return [];
  const entries = await readdir(path, { withFileTypes: true });
  if (entries.length > 10000) fail(500);
  return entries.filter((e) => e.isDirectory() && jobId.test(e.name)).map((e) => e.name);
}
export async function overview(demo) {
  const result = { enabled: !demo && flag('ENABLED'), currentVersion: current, latestJob: null, rollback: null };
  if (demo || !(await directory(root))) return result;
  const rows = new Map();
  for (const area of ['staging', 'jobs'])
    for (const id of await jobs(area)) {
      try {
        const row = await status(area, id);
        if (!row) continue;
        const updated = Date.parse(row.updatedAt),
          requested = Date.parse(row.requestedAt);
        if (Number.isFinite(updated) && Number.isFinite(requested))
          rows.set(id, { updated, requested, worker: area === 'jobs', row });
      } catch {}
    }
  result.latestJob =
    [...rows.values()].sort(
      (a, b) =>
        b.updated - a.updated ||
        b.requested - a.requested ||
        b.worker - a.worker ||
        b.row.jobId.localeCompare(a.row.jobId),
    )[0]?.row ?? null;
  result.rollback = await recovery();
  return result;
}
export async function job(id, events, query) {
  if (!jobId.test(id)) fail(400);
  const after = Number(query.after ?? 0),
    limit = Number(query.limit ?? 50);
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail(400);
  if (!(await directory(root))) fail(404);
  let row = await status('jobs', id);
  if (!row) {
    row = await status('staging', id);
    const rejected = join(root, 'requests/rejected');
    if (
      (await directory(dirname(rejected))) &&
      (await directory(rejected)) &&
      (await readdir(rejected)).some((f) => f.endsWith('-' + id + '.json'))
    )
      row = {
        ...row,
        schemaVersion: 1,
        jobId: id,
        phase: 'REJECTED',
        percent: 100,
        message: spec.messages.REJECTED,
        updatedAt: new Date().toISOString(),
        monitorToken: null,
        backupPath: null,
      };
  }
  if (!row) fail(404);
  if (!events) return row;
  let count = 0,
    last;
  const items = [];
  function add(status) {
    last = status;
    if (++count > after && items.length < limit) items.push({ sequence: count, status });
  }
  for (const area of ['staging', 'jobs']) {
    if (!(await directory(join(root, area)))) continue;
    const data = await read(join(root, area, id, 'events.ndjson'), 16 << 20);
    if (!data) continue;
    const lines = data.toString().trimEnd().split('\n');
    if (lines.length > 10000) fail(500);
    for (const line of lines)
      if (line.trim())
        try {
          add(decode(line, id));
        } catch {
          break;
        }
  }
  if (['phase', 'percent', 'updatedAt'].some((k) => last?.[k] !== row[k])) add(row);
  return { items, nextAfter: Math.min(count, after + items.length), terminal: spec.terminal.includes(row.phase) };
}

const digest = (data) => createHash('sha256').update(data).digest('hex');
function canonical(prefix, m, fields) {
  const arr = [prefix, ...fields.map((k) => m[k] ?? '')];
  if (arr.some((v) => typeof v === 'object' || /[\r\n]/.test(String(v)))) fail(502);
  return Buffer.from(arr.join('\n') + '\n');
}
function bytes(s) {
  const buf = Buffer.from(s, 'base64');
  if (!buf.length || buf.toString('base64') !== s) fail(502);
  return buf;
}
async function validate(envelope) {
  if (Object.keys(envelope).length !== 3 || envelope.schemaVersion !== 1) fail(502);
  const key = await read(
    config('RELEASE_PUBLIC_KEY_PATH', '/etc/' + spec.package + '/update/release-public-key.pem'),
    4096,
  );
  if (!key) fail(428);
  const publicKey = createPublicKey({
    key,
    format: key.toString().trim().startsWith('-----BEGIN PUBLIC KEY-----') ? 'pem' : 'der',
    type: 'spki',
  });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const raw = bytes(envelope.manifestBase64);
  if (
    publicKey.asymmetricKeyType !== 'ed25519' ||
    !verify(
      null,
      Buffer.concat([Buffer.from('myscoutee-update-catalog-v1\n'), raw]),
      publicKey,
      bytes(envelope.signature),
    )
  )
    fail(502);
  const m = JSON.parse(raw);
  if (
    m.manifest_version !== '1' ||
    m.status !== 'AVAILABLE' ||
    m.backup_required !== false ||
    m.package_signing_key_id !== 'pkey_' + digest(spki).slice(0, 32) ||
    !Number.isSafeInteger(m.artifact_size_bytes) ||
    m.artifact_size_bytes < 1 ||
    !(m.artifact_size_bytes <= Number(config('MAX_ARTIFACT_BYTES', '4294967296'))) ||
    !Number.isSafeInteger(m.expected_downtime_seconds) ||
    m.expected_downtime_seconds < 0 ||
    !/^[a-z][a-z0-9._-]{0,31}$/.test(m.channel) ||
    !/^sha256:[a-f0-9]{64}$/.test(m.artifact_sha256) ||
    version(m.minimum_compatible_version) > version(m.maximum_compatible_version) ||
    !m.published_at.endsWith('Z') ||
    !Number.isFinite(Date.parse(m.published_at)) ||
    !verify(
      null,
      canonical('myscoutee-release-package-v1', m, spec.packageFields),
      publicKey,
      bytes(m.package_signature),
    )
  )
    fail(502);
  const hash = digest(canonical('myscoutee-registry-update-manifest-v1', m, spec.manifestFields));
  const view = Object.fromEntries(
    spec.manifestFields.map((k) => [k.replace(/_([a-z])/g, (_, s) => s.toUpperCase()), m[k] ?? '']),
  );
  return {
    sequence: 1,
    announcementId: 'ann_' + hash.slice(0, 32),
    kind: 'UPDATE',
    severity: 'NOTICE',
    publishedAt: m.published_at,
    expiresAt: null,
    titleKey: null,
    bodyKey: null,
    localizations: [],
    links: [],
    announcementHash: 'sha256:' + hash,
    updateManifestHash: 'sha256:' + hash,
    updateManifest: {
      ...view,
      packageSigningKeyConfigured: true,
      packageSigningKeyMatches: true,
      packageSignatureVerified: true,
    },
  };
}
const api = config('RELEASE_API_ORIGIN', 'https://api.github.com').replace(/\/$/, '');
const download = config('RELEASE_DOWNLOAD_ORIGIN', 'https://github.com').replace(/\/$/, '');
const repo = config('GITHUB_REPOSITORY', 'fssrepository/' + spec.package);
export async function load(url, limit, write) {
  if (![api, download].every((v) => /^https:\/\/[a-zA-Z0-9.-]+(:[1-9]\d*)?$/.test(v))) fail(502);
  const allowed = new Set(write ? [download] : [api, download]);
  if (download === 'https://github.com')
    for (const v of ['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com'])
      allowed.add(v);
  const ca = config('TLS_CA_CERTIFICATE');
  const options = {
    ca: ca ? await read(ca, 1 << 20) : undefined,
    headers: { 'User-Agent': 'MyScoutee', Accept: 'application/octet-stream, application/vnd.github+json' },
    signal: AbortSignal.timeout(write ? 1800000 : 30000),
  };
  if (ca && !options.ca) fail(502);
  for (let i = 0; i < 6; i++) {
    const u = new URL(url);
    if (!allowed.has(u.origin) || u.username || u.password || u.hash) fail(502);
    const res = await new Promise((ok, err) => get(u, options, ok).once('error', err));
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.destroy();
      url = new URL(res.headers.location, u);
      continue;
    }
    if (res.statusCode !== 200) {
      res.destroy();
      fail(502);
    }
    let count = 0;
    const chunks = [];
    for await (const buf of res) {
      count += buf.length;
      if (count > limit) fail(502);
      if (write) await write(buf, count);
      else chunks.push(buf);
    }
    return write ? count : JSON.parse(Buffer.concat(chunks).toString());
  }
  fail(502);
}
function matches(name, v) {
  const prefix = spec.package + '_' + v + '-nodejs_';
  return name.startsWith(prefix) && /^[a-z0-9][a-z0-9-]{0,31}\.deb$/.test(name.slice(prefix.length));
}
export async function releases(exact) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(503);
  if (exact)
    try {
      version(exact);
    } catch {
      fail(400);
    }
  try {
    const rows = await load(api + '/repos/' + repo + '/releases?per_page=100', 2 << 20);
    let best,
      latest = '';
    for (const row of rows) {
      const v = row.tag_name.replace(/^v/, '');
      if (
        row.draft ||
        (row.prerelease && !flag('INCLUDE_PRERELEASES')) ||
        (exact && v !== exact) ||
        !row.assets.some((a) => matches(a.name, v))
      )
        continue;
      const rank = version(v);
      if (rank > latest) {
        latest = rank;
        best = row;
      }
    }
    if (!best && exact) fail(409);
    const page = { checkedAt: new Date().toISOString(), items: [] };
    if (!best) return page;
    const pre = download + '/' + repo + '/releases/download/' + best.tag_name + '/',
      file = 'myscoutee-update-nodejs.json';
    const metadata = best.assets.filter((a) => a.name === file);
    if (!metadata.length) fail(412);
    if (metadata.length !== 1 || metadata[0].browser_download_url !== pre + file) fail(502);
    const item = await validate(await load(pre + file, 256 << 10)),
      m = item.updateManifest;
    if (
      m.releaseVersion !== best.tag_name.replace(/^v/, '') ||
      !best.assets.some(
        (a) =>
          a.browser_download_url === m.artifactUrl &&
          a.size === m.artifactSizeBytes &&
          pre + a.name === m.artifactUrl &&
          matches(a.name, m.releaseVersion),
      )
    )
      fail(502);
    page.items.push(item);
    return exact ? item : page;
  } catch (e) {
    if ([409, 412, 428].includes(e.statusCode)) throw e;
    fail(502);
  }
}
