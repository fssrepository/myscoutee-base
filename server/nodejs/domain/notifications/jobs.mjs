import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
const iso = (ms) => new Date(ms).toISOString();
async function tick(db, demo, handlers) {
  const jobs = db.collection('notificationRuleConfigs');
  const where = {
    enabled: true,
    baseGroupId: null,
    ruleKey: { $in: Object.keys(handlers) },
    triggerKind: { $in: ['timed', 'scheduled_process'] },
  };
  for await (const rule of jobs.find(where, { projection: { ruleKey: 1, timing: 1, 'runState.lastRunAtIso': 1 } })) {
    const key = rule.ruleKey,
      timing = rule.timing || {},
      seconds = timing.intervalSeconds || 60,
      now = Date.now(),
      last = rule.runState?.lastRunAtIso;
    if (timing.mode !== 'interval' || seconds < 1 || (last && Date.parse(last) + seconds * 1000 > now)) continue;
    if (
      timing.time &&
      timing.time !== '00:00' &&
      new Date(now).toLocaleTimeString('en-GB', {
        timeZone: timing.timezone || 'UTC',
        hour: '2-digit',
        minute: '2-digit',
      }) < timing.time
    )
      continue;
    if (
      key === 'integration-webhooks' &&
      !(await db
        .collection('integrationWebhookDeliveries')
        .findOne({ status: { $in: ['PENDING', 'RETRY', 'SENDING'] } }, { projection: { _id: 1 } }))
    )
      continue;
    if (
      key === 'notification-outbox' &&
      !(await db
        .collection('notificationOutbox')
        .findOne(
          { baseGroupId: null, $or: [{ status: 'pending' }, { status: 'running', lockedUntil: { $lte: iso(now) } }] },
          { projection: { _id: 1 } },
        ))
    )
      continue;
    const start = iso(now),
      match = {
        _id: rule._id,
        enabled: true,
        'runState.lastRunAtIso': last || { $in: [null, ''] },
        $or: [
          { 'runState.currentStatus': { $ne: 'running' } },
          { 'runState.startedAtIso': null },
          { 'runState.startedAtIso': { $lte: iso(now - 7200000) } },
        ],
      };
    const claim = await jobs.updateOne(match, {
      $set: {
        'runState.currentStatus': 'running',
        'runState.startedAtIso': start,
        'runState.finishedAtIso': '',
        'runState.durationMillis': 0,
        'runState.progressPercent': 0,
        'runState.progressDetail': key,
        updatedDate: start,
        updatedUser: key,
      },
    });
    if (!claim.matchedCount) continue;
    let count = 0,
      status = 'completed';
    try {
      count = await handlers[key](db, demo, new Date(now));
    } catch (e) {
      console.error('Job failed', key, e.name);
      status = 'failed';
    }
    const end = Date.now(),
      finish = iso(end),
      elapsed = Math.max(0, end - now),
      detail = key + '.' + status;
    const entry = {
      id: randomUUID(),
      runnerUser: key,
      trigger: 'scheduled',
      startedAtIso: start,
      finishedAtIso: finish,
      status,
      processedCount: count,
      durationMillis: elapsed,
      detail,
    };
    const fields = {
      'runState.currentStatus': status,
      'runState.progressPercent': 100,
      'runState.progressDetail': detail,
      'runState.lastRunAtIso': finish,
      'runState.lastRunCount': count,
      'runState.lastRunStatus': status,
      'runState.lastRunDetail': detail,
      'runState.lastRunUser': key,
      'runState.durationMillis': elapsed,
      'runState.finishedAtIso': finish,
      updatedDate: finish,
      updatedUser: key,
    };
    if (status === 'completed') fields['runState.pendingClaimedCount'] = 0;
    await jobs.updateOne(
      { _id: rule._id, 'runState.startedAtIso': start, 'runState.currentStatus': 'running' },
      { $set: fields, $push: { runHistory: { $each: [entry], $position: 0, $slice: 12 } } },
    );
  }
}
import { demoRealm } from '../integrations/settings.mjs';
export function schedule(app, handlers, checkReleases) {
  const realm = demoRealm ? app.demoDB : app.realDB;
  const other = { ...handlers };
  delete other['integration-webhooks'];
  let nextCheck = Date.now() + 120000;
  if ((process.env.MYSCOUTEE_WORKER_SLOT && process.env.MYSCOUTEE_WORKER_SLOT !== '0') || !Object.keys(handlers).length)
    return;
  const stop = new AbortController();
  const run = async () => {
    while (!stop.signal.aborted) {
      if (handlers['integration-webhooks'] && Date.now() >= nextCheck) {
        try {
          await checkReleases(app);
        } catch (e) {
          console.error('Release check failed', e.name);
        }
        nextCheck = Date.now() + 21600000;
      }
      for (const db of new Set([app.realDB, app.demoDB])) {
        try {
          await tick(db, db !== app.realDB, db === realm ? handlers : other);
        } catch (e) {
          console.error('Scheduler unavailable', e.name);
        }
      }
      await delay(handlers['integration-webhooks'] ? 1000 : 10000, null, { signal: stop.signal }).catch(() => {});
    }
  };
  const loop = run();
  app.addHook('preClose', async () => {
    stop.abort();
    await loop;
  });
}
