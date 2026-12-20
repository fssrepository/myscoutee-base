import https from 'node:https';
import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { createHmac } from 'node:crypto';
import { blocked } from '../media/images.mjs';

export function address(raw) {
  if (
    typeof raw !== 'string' ||
    raw.length > 2048 ||
    !/^https:\/\/[^/@?#]+(?:[/?]|$)/i.test(raw) ||
    /[\s\\#\x00-\x1f]/.test(raw)
  )
    throw Error();
  const u = new URL(raw),
    host = u.hostname.replace(/^\[|\]$/g, '');
  if (u.protocol !== 'https:' || u.port || u.username || u.password || !host || (isIP(host) && !external(host)))
    throw Error();
  return u;
}
function external(ip) {
  if (isIP(ip) === 4)
    return !blocked.check(ip) && !/^(192\.0\.|192\.88\.99\.|198\.(18|19)\.|198\.51\.100\.|203\.0\.113\.)/.test(ip);
  if (isIP(ip) !== 6 || blocked.check(ip, 'ipv6')) return false;
  const s = new URL('https://[' + ip + ']/').hostname.slice(1, -1);
  const [x, y] = s.split(':').map((part) => parseInt(part || '0', 16));
  return (
    x >= 0x2000 &&
    x < 0x4000 &&
    x !== 0x2002 &&
    !(x === 0x2001 && (y < 0x200 || y === 0xdb8)) &&
    !(x === 0x3fff && y < 0x1000)
  );
}
export function secretKey(value) {
  if (
    typeof value !== 'string' ||
    value.length > 96 ||
    !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value) ||
    value.slice(6).replace(/=/g, '').length % 4 === 1
  )
    throw Error();
  const key = Buffer.from(value.slice(6), 'base64');
  if (key.length < 24 || key.length > 64) throw Error();
  return key;
}
export async function send(url, sub, mid, keys, body) {
  const uri = address(url),
    ts = String(Math.floor(Date.now() / 1000));
  if (Buffer.byteLength(body) > 262144) throw Error();
  const hosts = await lookup(uri.hostname.replace(/^\[|\]$/g, ''), { all: true });
  if (!hosts.length || hosts.some((h) => !external(h.address))) throw Error();
  const signature = keys
    .map(
      (k) =>
        'v1,' +
        createHmac('sha256', secretKey(k))
          .update(mid + '.' + ts + '.' + body)
          .digest('base64'),
    )
    .join(' ');
  const headers = {
    'webhook-id': mid,
    'webhook-timestamp': ts,
    'webhook-signature': signature,
    'X-MCP-Subscription-Id': sub,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  };
  return new Promise((resolve, reject) => {
    const req = https.request(
      uri,
      {
        method: 'POST',
        agent: false,
        autoSelectFamily: false,
        headers,
        signal: AbortSignal.timeout(5000),
        lookup: (_, opts, done) => done(null, hosts[0].address, hosts[0].family),
      },
      (res) => {
        let count = 0;
        const chunks = [];
        res.on('data', (part) => {
          count += part.length;
          if (count > 65536) res.destroy(Error());
          else chunks.push(part);
        });
        res.on('error', reject);
        res.on('end', () => resolve([res.statusCode, Buffer.concat(chunks).toString()]));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
