import Fastify from 'fastify';
import cluster from 'node:cluster';
const bounds = [1, 2, 5, 10, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 2000, 5000, 10000, 30000];

function render(workers) {
  const result = ['# TYPE http_server_requests_seconds histogram'],
    combined = new Map();
  for (const histograms of workers.values())
    for (const [status, counts] of Object.entries(histograms)) {
      const row = combined.get(status) || Array(bounds.length + 2).fill(0);
      counts.forEach((value, i) => (row[i] += value));
      combined.set(status, row);
    }
  for (const [status, row] of combined) {
    const label = 'status="' + status + '"';
    let total = 0;
    for (const [i, b] of [...bounds, Infinity].entries()) {
      total += row[i];
      result.push(
        'http_server_requests_seconds_bucket{' + label + ',le="' + (b === Infinity ? '+Inf' : b / 1000) + '"} ' + total,
      );
    }
    result.push(
      'http_server_requests_seconds_count{' + label + '} ' + total,
      'http_server_requests_seconds_sum{' + label + '} ' + row.at(-1) / 1000,
    );
  }
  return result.join('\n') + '\n';
}
export function collect() {
  const workers = new Map();
  cluster.on('message', (worker, msg) => {
    if (msg?.histograms) workers.set(worker.id, msg.histograms);
    if (msg?.scrape) worker.send({ scrape: msg.scrape, text: render(workers) });
  });
  cluster.on('exit', (worker) => workers.delete(worker.id));
}
export async function management(app, health) {
  const histograms = Object.create(null),
    pending = new Map();
  let scheduled = false,
    serial = 0;
  app.addHook('onResponse', (req, reply, done) => {
    const row = (histograms[reply.statusCode] ??= Array(bounds.length + 2).fill(0));
    const ms = reply.elapsedTime;
    let i = 0;
    while (i < bounds.length && ms > bounds[i]) i++;
    row[i]++;
    row[bounds.length + 1] += ms;
    if (process.send && !scheduled) {
      scheduled = true;
      setTimeout(() => {
        if (process.connected) process.send({ histograms });
        scheduled = false;
      }, 1000).unref();
    }
    done();
  });
  if (process.send)
    process.on('message', (msg) => {
      if (msg?.scrape) pending.get(msg.scrape)?.(msg.text);
    });
  const server = Fastify();
  server.get('/health', health);
  server.get('/metrics', async (_, reply) => {
    reply.type('text/plain; version=0.0.4; charset=utf-8');
    if (!process.send) return render(new Map([[0, histograms]]));
    const id = ++serial;
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Metrics timeout')), 2000);
        pending.set(id, (text) => {
          clearTimeout(timer);
          resolve(text);
        });
        process.send({ histograms, scrape: id });
      });
    } finally {
      pending.delete(id);
    }
  });
  await server.listen({
    host: process.env.MANAGEMENT_SERVER_ADDRESS || '0.0.0.0',
    port: Number(process.env.MANAGEMENT_SERVER_PORT || 8081),
  });
  app.addHook('onClose', async () => server.close());
}
