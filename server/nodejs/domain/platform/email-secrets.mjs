import { timingSafeEqual } from 'node:crypto';
import { fail } from '../../common/bootstrap.mjs';
import { seal, unseal } from './credentials.mjs';
const role = process.env.MYSCOUTEE_ASSEMBLY || 'monolith';
const token = process.env.MYSCOUTEE_REMOTE_EMAIL_SECRETS_COMMAND_TOKEN;
const root = '/_internal/v1/platform/email-secrets/';
const purposes = new Map([
  ['PROVIDER', 'operator-email-provider'],
  ['UNSUBSCRIBE', 'email-unsubscribe-v1'],
]);

function apply(operation, data) {
  const purpose = purposes.get(data?.purpose);
  if (!purpose) fail(400);
  if (operation === 'encrypt') {
    if (typeof data.plaintext !== 'string' || !data.plaintext.trim() || data.plaintext.length > 65536) fail(400);
    return seal(purpose, data.plaintext);
  }
  if (!data.envelope || typeof data.envelope !== 'object') fail(400);
  return unseal(purpose, data.envelope);
}

export function emailSecrets(app) {
  if (role !== 'identity') return;
  for (const operation of ['encrypt', 'decrypt'])
    app.post(root + operation, { bodyLimit: 1 << 20 }, async (req, reply) => {
      const raw = Buffer.from(req.headers.authorization || ''),
        expected = Buffer.from('Bearer ' + token);
      if (!token || raw.length !== expected.length || !timingSafeEqual(raw, expected)) fail(401);
      if (!['REAL', 'DEMO'].includes(req.headers['x-myscoutee-session-mode'])) fail(400);
      reply.header('Cache-Control', 'no-store');
      return { resolved: true, value: await apply(operation, req.body) };
    });
}
export async function secret(req, operation, purpose, payload) {
  const data = { purpose, ...payload };
  if (role === 'monolith') return apply(operation, data);
  try {
    const url = new URL(process.env.MYSCOUTEE_REMOTE_EMAIL_SECRETS_URL);
    if (
      !token ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      !(
        url.protocol === 'https:' ||
        (url.protocol === 'http:' && process.env.MYSCOUTEE_REMOTE_EMAIL_SECRETS_ALLOW_INSECURE_HTTP === 'true')
      )
    )
      fail(503);
    const r = await fetch(url.origin + root + operation, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
        'X-MyScoutee-Session-Mode': req.demo ? 'DEMO' : 'REAL',
      },
      body: JSON.stringify(data),
    });
    if (r.ok) {
      const bytes = await r.bytes();
      if (bytes.length > 1 << 20) fail(503);
      const result = JSON.parse(Buffer.from(bytes).toString());
      if (
        result.resolved === true &&
        result.value &&
        typeof result.value === (operation === 'encrypt' ? 'object' : 'string')
      )
        return result.value;
    }
  } catch {
    fail(503);
  }
  fail(503);
}
