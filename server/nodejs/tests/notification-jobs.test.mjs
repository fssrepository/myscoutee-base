import assert from 'node:assert/strict';
import test from 'node:test';
import { demoRealm } from '../domain/integrations/settings.mjs';
import { schedule, tick } from '../domain/notifications/jobs.mjs';
import { scheduledDue } from '../domain/notifications/schedule.mjs';

test('calendar intervals open exactly on their boundary', () => {
  for (const [timezone, intervalUnit, lastRunAtIso, next] of [
    ['UTC', 'seconds', '2026-01-01T23:59:59Z', '2026-01-02T00:00:00Z'],
    ['UTC', 'hours', '2026-01-01T23:05:07Z', '2026-01-02T00:05:07Z'],
    ['UTC', 'weeks', '2026-01-31T08:05:00Z', '2026-02-07T08:05:00Z'],
    ['UTC', 'years', '2024-02-29T08:05:00Z', '2025-02-28T08:05:00Z'],
    ['UTC', 'minutes', '2026-09-02T06:49:51.458Z', '2026-09-02T06:50:00Z'],
    ['Europe/Budapest', 'days', '2026-03-28T08:00:00Z', '2026-03-29T07:00:00Z'],
    ['Europe/Budapest', 'days', '2026-03-28T01:30:00Z', '2026-03-29T01:30:00Z'],
    ['Europe/Budapest', 'days', '2026-10-24T00:30:00Z', '2026-10-25T00:30:00Z'],
    ['UTC', 'months', '2026-01-31T02:00:00Z', '2026-02-28T02:00:00Z'],
  ]) {
    const timing = { mode: 'interval', time: '00:00', timezone, intervalUnit, intervalAmount: 1, intervalSeconds: 13 };
    const rule = { timing, runState: { lastRunAtIso } };
    assert.equal(scheduledDue(rule, Date.parse(next) - 1), false, intervalUnit);
    assert.equal(scheduledDue(rule, Date.parse(next)), true, intervalUnit);
  }
});

test('legacy intervals, invalid clocks, manual and yearly rules', () => {
  const at = Date.parse('2026-09-02T06:50:00Z');
  assert.ok(scheduledDue({ timing: { mode: 'interval', timezone: 'Europe/London', time: '00:00' } },
    Date.parse('2026-01-01T00:00:00Z')));
  const overlap = { timing: { mode: 'interval', intervalAmount: 52, intervalUnit: 'weeks',
    time: '00:00', timezone: 'Europe/Bratislava' }, runState: { lastRunAtIso: '2025-10-26T01:30:00Z' } };
  assert.ok(!scheduledDue(overlap, Date.parse('2026-10-25T00:30:00Z')));
  assert.ok(scheduledDue(overlap, Date.parse('2026-10-25T01:30:00Z')));
  const runState = { lastRunAtIso: '2026-09-02T06:49:51Z' };
  const due = (options) => scheduledDue({ timing: { mode: 'interval', ...options }, runState }, at);
  assert.ok(due({ time: '06:50', intervalSeconds: 60 }));
  assert.ok(due({ time: '00:00', intervalMinutes: 1 }));
  assert.ok(due({ time: '00:00', intervalUnit: 'bad', intervalAmount: 1, intervalSeconds: 9 }));
  assert.ok(!due({ time: '00:00' }));
  assert.ok(!due({ time: '00:00', timezone: 'Bad/Zone' }));
  assert.ok(!due({ time: '25:00' }));
  assert.ok(!due({ intervalSeconds: 1 }));
  assert.ok(!due({ time: '00:00', intervalSeconds: 3.5 }));
  assert.ok(!due({ time: '00:00', intervalUnit: 'years', intervalAmount: 999999 }));
  assert.ok(scheduledDue({ timing: { mode: 'interval', timezone: 'Europe/London', time: '00:00' } }, at));
  assert.ok(!scheduledDue({ timing: { mode: 'manual' } }, at));
  assert.ok(scheduledDue({ timing: { mode: 'yearly', month: 2, dayOfMonth: 29 } }, at));
  assert.ok(!scheduledDue({ timing: { mode: 'yearly' }, runState }, at));
});

test('a bare GMT offset means UTC on runtimes without a numeric zero suffix', (t) => {
  t.mock.method(Intl, 'DateTimeFormat', function () {
    return { formatToParts: () => [{ type: 'timeZoneName', value: 'GMT' }] };
  });
  const timing = { mode: 'interval', timezone: 'Europe/London', time: '02:00' };
  const at = Date.parse('2026-01-01T02:00:00Z');
  assert.ok(!scheduledDue({ timing }, at - 1));
  assert.ok(scheduledDue({ timing }, at));
});

test('weekly schedules do not replay slots before import, completion or reactivation', () => {
  const at = Date.parse('2026-12-30T03:00:00Z'), day = 86400000;
  const state = { scheduleStartsAtIso: '' };
  const slot = { frequency: 'weekly', dayOfWeek: 3, time: '03:00' };
  const rule = { scheduleSlots: [null, { enabled: false }, { time: '99:99' }, slot], runState: state };
  assert.ok(!scheduledDue(rule, at));
  state.scheduleStartsAtIso = '2026-12-29T03:00:00Z';
  assert.ok(!scheduledDue(rule, at - 1));
  assert.ok(scheduledDue(rule, at));
  state.lastRunAtIso = new Date(at).toISOString();
  assert.ok(!scheduledDue(rule, at + 3600000));
  assert.ok(scheduledDue(rule, at + 7 * day));
  state.scheduleStartsAtIso = '2027-01-07T03:00:00Z';
  assert.ok(!scheduledDue(rule, at + 9 * day));
});

test('slot dates clamp at month end and select only the most recent occurrence', () => {
  const at = Date.parse('2026-03-01T02:00:00Z');
  const runState = { lastRunAtIso: '2026-02-27T23:59:59Z' };
  for (const [frequency, date, expected] of [
    ['one-time', '2026-02-30', false], ['one-time', '2026-02-28', true], ['one-time', '2026-03-02', false],
    ['bi-weekly', '2026-02-28', true], ['bi-weekly', '2026-02-21', false], ['yearly', '2024-02-29', true],
    ['yearly', '2025-03-02', false], ['monthly', '2026-01-31', true], ['monthly', '2026-01-01', false],
    ['daily', '', true],
  ]) {
    const slot = { frequency, date, dayOfWeek: 6, time: '03:00' };
    assert.equal(scheduledDue({ runState, scheduleSlots: [slot] }, at), expected, frequency);
  }
  assert.ok(scheduledDue({ runState, timing: { time: '02:00' } }, at));
  assert.ok(scheduledDue({ scheduleSlots: [{ frequency: 'bi-weekly' }] }, at));
  assert.ok(scheduledDue({ scheduleSlots: [{ frequency: 'monthly', timezone: 'America/New_York' }] }, at));
});

test('only claimed jobs run and finish under their own lease', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const rule = { _id: 1, ruleKey: 'work', timing: { mode: 'interval', time: '00:00' } };
  const writes = [];
  const jobs = {
    find(query, { projection }) {
      assert.ok(query.enabled && projection.scheduleSlots && projection['runState.scheduleStartsAtIso']);
      return [{ timing: { mode: 'manual' } }, { ...rule, ruleKey: 'integration-webhooks' },
        { ...rule, ruleKey: 'notification-outbox' }, rule, rule, rule];
    },
    findOne: async () => null,
    async updateOne(match, fields) {
      writes.push([match, fields]);
      return { matchedCount: writes.length > 1 ? 1 : 0 };
    },
  };
  let runs = 0;
  const work = async () => {
    if (++runs === 1) return 3;
    throw new Error('private');
  };
  await tick({ collection: () => jobs }, true, { work, 'integration-webhooks': work, 'notification-outbox': work });
  assert.equal(runs, 2);
  assert.deepEqual(errors.mock.calls[0].arguments, ['Job failed', 'work', 'Error']);
  for (const [i, status, count] of [[2, 'completed', 3], [4, 'failed', 0]]) {
    const [guard, update] = writes[i];
    assert.equal(guard['runState.startedAtIso'], writes[i - 1][1].$set['runState.startedAtIso']);
    assert.equal(update.$set['runState.lastRunStatus'], status);
    assert.equal(update.$set['runState.lastRunCount'], count);
  }
});

test('scheduler scopes integrations, survives outages and stops waiting on close', async (t) => {
  const saved = process.env.MYSCOUTEE_WORKER_SLOT;
  t.after(() => {
    if (saved == null) delete process.env.MYSCOUTEE_WORKER_SLOT;
    else process.env.MYSCOUTEE_WORKER_SLOT = saved;
  });
  const errors = t.mock.method(console, 'error', () => {});
  const now = t.mock.method(Date, 'now', () => 121000);
  const scopes = [];
  let close;
  const database = (name) => ({
    collection: () => ({
      find({ ruleKey }) {
        scopes.push([name, ruleKey.$in]);
        if (name === 'real') throw new Error('unavailable');
        return [];
      },
    }),
  });
  const app = {
    realDB: database('real'), demoDB: database('demo'),
    addHook(event, callback) {
      assert.equal(event, 'preClose');
      close = callback;
    },
  };
  const handlers = { 'integration-webhooks': async () => 0, work: async () => 0 };
  process.env.MYSCOUTEE_WORKER_SLOT = '1';
  schedule(app, handlers);
  delete process.env.MYSCOUTEE_WORKER_SLOT;
  schedule(app, {});
  assert.equal(close, undefined);
  now.mock.mockImplementationOnce(() => 0);
  const check = t.mock.fn(async () => { throw new Error('private'); });
  schedule(app, handlers, check);
  await close();
  assert.equal(check.mock.callCount(), 1);
  assert.deepEqual(scopes, [['real', demoRealm ? ['work'] : Object.keys(handlers)],
    ['demo', demoRealm ? Object.keys(handlers) : ['work']]]);
  assert.deepEqual(errors.mock.calls.map((c) => c.arguments),
    [['Release check failed', 'Error'], ['Scheduler unavailable', 'Error']]);
  process.env.MYSCOUTEE_WORKER_SLOT = '0';
  app.realDB = app.demoDB;
  schedule(app, { work: handlers.work }, check);
  await close();
  assert.equal(scopes.length, 3);
  assert.equal(check.mock.callCount(), 1);
});
