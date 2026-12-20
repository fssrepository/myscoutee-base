import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
const option = (name, fallback = '') => (process.env['MYSCOUTEE_RUNTIME_STATUS_' + name] ?? fallback).trim();

export function status(app, healthy) {
  if (
    option('ENABLED').toLowerCase() !== 'true' ||
    (process.env.MYSCOUTEE_WORKER_SLOT && process.env.MYSCOUTEE_WORKER_SLOT !== '0')
  )
    return;
  const instance = randomUUID(),
    service = option('SERVICE', 'profilemanagement'),
    url = new URL(option('URL'));
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(service)
  )
    throw new Error('Invalid runtime-status destination');
  const stop = new AbortController();
  async function send(ready) {
    try {
      const token = option('TOKEN') || (await readFile(option('TOKEN_FILE'), 'utf8')).trim();
      if (token.length < 32) return false;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
          'X-MyScoutee-Service': service,
        },
        body: JSON.stringify({ instance, ready }),
        redirect: 'error',
        signal: AbortSignal.timeout(1000),
      });
      await res.body?.cancel();
      return res.status === 204;
    } catch {
      return false;
    }
  }
  let task;
  app.addHook('onListen', async () => {
    task = (async () => {
      let available = true;
      while (!stop.signal.aborted) {
        const ready = await healthy();
        if (stop.signal.aborted) break;
        const accepted = await send(ready);
        if (available !== accepted) console.warn('Runtime status accepted', accepted);
        available = accepted;
        await delay(5000, undefined, { signal: stop.signal }).catch(() => {});
      }
      await send(false);
    })();
  });
  app.addHook('preClose', async () => {
    stop.abort();
    await task;
  });
}
