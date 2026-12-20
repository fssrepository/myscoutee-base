import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import http from 'node:http';
import https from 'node:https';

export const blocked = new BlockList();
for (const [ip, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 3],
])
  blocked.addSubnet(ip, prefix);
for (const [ip, prefix] of [
  ['::', 96],
  ['::ffff:0:0', 96],
  ['fe80::', 10],
  ['fc00::', 7],
  ['ff00::', 8],
])
  blocked.addSubnet(ip, prefix, 'ipv6');

export async function download(raw) {
  try {
    let url = new URL(raw);
    for (let hop = 0; hop < 4; hop++) {
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const addresses = await lookup(host, { all: true });
      if (!addresses.length || addresses.some((a) => blocked.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4')))
        return null;
      const transport = url.protocol === 'https:' ? https : http;
      const response = await new Promise((resolve, reject) => {
        const req = transport.get(
          url,
          {
            agent: false,
            signal: AbortSignal.timeout(8000),
            autoSelectFamily: false,
            headers: { accept: 'image/jpeg,image/png,image/webp,image/gif' },
            lookup: (_, opts, done) => done(null, addresses[0].address, addresses[0].family),
          },
          resolve,
        );
        req.once('error', reject);
      });
      try {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          url = new URL(response.headers.location, url);
          continue;
        }
        const mime = response.headers['content-type']?.split(';')[0].toLowerCase();
        if (response.statusCode !== 200 || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime))
          return null;
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 10 << 20) return null;
          chunks.push(chunk);
        }
        return size ? { data: Buffer.concat(chunks), mime, name: 'image' } : null;
      } finally {
        response.destroy();
      }
    }
  } catch {
    return null;
  }
  return null;
}
export async function convert(data, mime) {
  const result = {};
  for (const [label, size, quality] of [
    ['small', 128, '76'],
    ['medium', 640, '82'],
    ['large', 1280, '86'],
  ]) {
    result[label] = await new Promise((resolve, reject) => {
      const child = spawn(
        'convert',
        [
          mime.split('/')[1] + ':-[0]',
          '-auto-orient',
          '-strip',
          '-resize',
          size + 'x' + size + '>',
          '-quality',
          quality,
          'webp:-',
        ],
        { timeout: 12000, stdio: ['pipe', 'pipe', 'ignore'] },
      );
      const chunks = [];
      child.on('error', reject);
      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.on('close', (code) =>
        code === 0 && chunks.length ? resolve(Buffer.concat(chunks)) : reject(new Error('Image conversion failed')),
      );
      child.stdin.on('error', reject);
      child.stdin.end(data);
    });
  }
  return result;
}
