import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { open, constants } from 'node:fs/promises';
import { fail } from '../../common/bootstrap.mjs';

export function firebaseEnabled() {
  const value = process.env.FIREBASE_ENABLED;
  return value == null ? process.env.SPRING_PROFILES_ACTIVE === 'prod' : value.toLowerCase() === 'true';
}

export function firebaseAccountPath() {
  return process.env.FIREBASE_SERVICE_ACCOUNT_PATH ??
    (process.env.SPRING_PROFILES_ACTIVE === 'prod' ? '/run/secrets/firebase-service-account.json' : '../../secrets/firebase-service-account.json');
}

async function master() {
  const path =
    process.env.OPERATOR_CONFIGURATION_MASTER_KEY_PATH || '/etc/myscoutee/configuration/deployment-master-key';
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) fail(503);
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead > 4096) fail(503);
    const raw = buffer.subarray(0, bytesRead),
      s = raw.toString().trim();
    const key = /^[\da-f]{64}$/i.test(s)
      ? Buffer.from(s, 'hex')
      : /^[a-zA-Z0-9/+]+={0,2}$/.test(s)
        ? Buffer.from(s, 'base64')
        : raw;
    if (key.length !== 32) fail(503);
    return { key, keyId: 'sha256:' + createHash('sha256').update(key).digest('hex') };
  } catch {
    fail(503);
  } finally {
    await file?.close();
  }
}
const aad = (purpose) => Buffer.from('myscoutee/deployment-configuration/v1/' + purpose);
export async function seal(purpose, value) {
  const { key, keyId } = await master(),
    nonce = randomBytes(12);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(purpose));
    const ciphertext = Buffer.concat([cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64');
    return { keyId, algorithm: 'AES-256-GCM', nonce: nonce.toString('base64'), ciphertext };
  } finally {
    key.fill(0);
  }
}
export async function unseal(purpose, envelope) {
  const { key, keyId } = await master();
  try {
    if (envelope?.algorithm !== 'AES-256-GCM' || keyId !== envelope.keyId) fail(503);
    const nonce = Buffer.from(envelope.nonce, 'base64'),
      data = Buffer.from(envelope.ciphertext, 'base64');
    if (nonce.length !== 12 || data.length < 16) fail(503);
    const cipher = createDecipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(purpose));
    cipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]).toString();
  } catch {
    fail(503);
  } finally {
    key.fill(0);
  }
}
