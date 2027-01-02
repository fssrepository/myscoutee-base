import { chatDate } from '../chat/preview.mjs';

const day = 86400000;
const units = new Map([
  ['years', 31536000], ['months', 2592000], ['weeks', 604800], ['days', 86400],
  ['hours', 3600], ['minutes', 60], ['seconds', 1],
]);
const instant = (text) => chatDate(text?.trim(), true)?.time;
const midnight = (ms) => Math.floor(ms / day) * day;
const weekday = (ms) => new Date(ms).getUTCDay() || 7;

function clock(timing) {
  const text = timing.time?.trim();
  const [hours, minutes] = /^\d{2}:\d{2}$/.test(text) ? text.split(':').map(Number) : [9, 0];
  if (hours > 23 || minutes > 59) return null;
  const zone = timing.timezone?.trim() || 'UTC';
  const time = (hours * 60 + minutes) * 60000;
  if (zone === 'UTC') return { time, offset: () => 0 };
  try {
    const formatter = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'longOffset' });
    const offset = (ms) => {
      const label = formatter.formatToParts(ms).find((part) => part.type === 'timeZoneName').value;
      if (label === 'GMT') return 0;
      const [h, m] = label.slice(4).split(':').map(Number);
      return (label[3] === '-' ? -1 : 1) * (h * 60 + m) * 60000;
    };
    return { time, offset };
  } catch {
    return null;
  }
}

// Pick the earlier offset on overlaps unless the previous offset still fits. Move gaps forward.
function resolve(wall, offset, preferred) {
  const before = offset(wall - 1.5 * day);
  const after = offset(wall + 1.5 * day);
  if (before !== after && offset(wall - after) === after && (offset(wall - before) !== before || preferred === after))
    return wall - after;
  return wall - before;
}

function shift(date, months, wanted) {
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months + 1, 0);
  return Math.min(end, start + (Math.max(1, wanted) - 1) * day);
}

function interval(timing) {
  const unit = timing.intervalUnit?.trim();
  if (timing.intervalAmount > 0 && units.has(unit)) return [timing.intervalAmount, unit];
  const seconds = Math.max(1, timing.intervalSeconds ?? Math.max(1, timing.intervalMinutes ?? 60) * 60);
  for (const [name, size] of units) {
    if (seconds % size === 0) return [seconds / size, name];
  }
  return [NaN, 'seconds'];
}

function nextInterval(timing, last, offset) {
  const [amount, unit] = interval(timing);
  if (unit === 'minutes') return (Math.floor(last / 60000) + amount) * 60000;
  if (unit === 'hours' || unit === 'seconds') return last + amount * units.get(unit) * 1000;
  const previous = offset(last);
  const wall = last + previous;
  const date = new Date(wall);
  const next = unit === 'days' || unit === 'weeks'
    ? wall + amount * units.get(unit) * 1000
    : shift(date, amount * (unit === 'years' ? 12 : 1), date.getUTCDate()) + wall - midnight(wall);
  return Number.isFinite(next) && Math.abs(next) < 8.64e15 - 2 * day ? resolve(next, offset, previous) : NaN;
}

function occurrence(slot, now) {
  const zone = clock(slot);
  if (!zone) return NaN;
  const { offset, time } = zone;
  const at = (date) => resolve(date + time, offset);
  const today = midnight(now + offset(now));
  const frequency = slot.frequency?.trim().toLowerCase();
  const raw = slot.date?.trim();
  const anchor = /^\d{4}-\d\d-\d\d$/.test(raw) ? instant(raw + 'T00:00:00Z') : undefined;
  if (frequency === 'one-time') return anchor == null ? NaN : at(anchor);
  if (frequency === 'weekly' || frequency === 'bi-weekly') {
    const target = Math.min(7, Math.max(1, slot.dayOfWeek ?? 1));
    const onDay = (date) => date + (target - weekday(date)) * day;
    let date = onDay(today);
    if (at(date) > now) date -= 7 * day;
    if (frequency === 'bi-weekly' && (date - onDay(anchor ?? Date.UTC(2026, 0, 5))) % (14 * day)) date -= 7 * day;
    return at(date);
  }
  if (frequency === 'monthly' || frequency === 'yearly') {
    const yearly = frequency === 'yearly';
    const date = new Date(today), source = new Date(anchor ?? 0);
    const months = yearly ? source.getUTCMonth() - date.getUTCMonth() : 0;
    const current = at(shift(date, months, source.getUTCDate()));
    return current <= now ? current : at(shift(date, months - (yearly ? 12 : 1), source.getUTCDate()));
  }
  const current = at(today);
  return current <= now ? current : at(today - day);
}

// The jobs query already selects enabled, scheduled rules.
export function scheduledDue(rule, now) {
  const last = instant(rule.runState?.lastRunAtIso);
  const timing = rule.timing ?? {};
  const mode = timing.mode?.trim().toLowerCase();
  const due = (at) => at <= now && (last == null || last < at);
  const slots = (rule.scheduleSlots ?? []).filter(Boolean);
  if (!slots.length && !['manual', 'interval', 'yearly'].includes(mode))
    slots.push({ time: timing.time, timezone: timing.timezone });
  if (slots.length) {
    const marker = rule.runState?.scheduleStartsAtIso;
    const start = instant(marker);
    return slots.some((slot) => {
      if (slot.enabled === false) return false;
      const at = occurrence(slot, now);
      return due(at) && (marker == null || start <= at);
    });
  }
  if (mode === 'manual') return false;
  const zone = clock(timing);
  if (!zone) return false;
  const { offset, time } = zone;
  const local = now + offset(now);
  if (mode === 'interval')
    return local - midnight(local) >= time && (last == null || nextInterval(timing, last, offset) <= now);
  const date = new Date(local);
  const month = Math.min(12, Math.max(1, timing.month ?? 1));
  return due(resolve(shift(date, month - 1 - date.getUTCMonth(), timing.dayOfMonth ?? 1) + time, offset));
}
