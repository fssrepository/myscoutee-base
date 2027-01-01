import { text } from '../../common/bootstrap.mjs';

export const order = { sentAtIso: -1, id: -1 };

const attachmentSummaries = new Map([
  ['image', 'Sent an image'],
  ['event', 'Shared an event'],
  ['asset', 'Shared an asset'],
  ['voice', 'Sent a voice clip'],
  ['poll', 'Created a poll'],
  ['link', 'Shared a link'],
]);

function messageSummary(latest) {
  const body = text(latest, 'text');
  const first = latest.attachments?.[0];
  if (body || !first) return body;
  return attachmentSummaries.get(text(first, 'type').toLowerCase()) || text(first, 'title') || 'Shared an attachment';
}

export function messagePreview(latest) {
  const deleted = text(latest, 'deletedAtIso');
  return {
    lastMessageId: text(latest, 'id'),
    lastMessage: deleted ? 'Deleted a message' : messageSummary(latest),
    lastSubjectUserId: deleted ? null : text(latest, 'subjectUserId') || null,
    lastSenderId: text(latest.senderAvatar, 'id'),
    dateIso: latest.sentAtIso,
  };
}

export function chatDate(value, requireZone) {
  const match = /^(\d{4}-\d\d-\d\d)(?:T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)?)?)?$/.exec(value);
  if (!match || (requireZone && !match[4])) return null;
  const time = Date.parse(match[4] || !match[2] ? value : value + 'Z');
  if (!Number.isFinite(time) || (!time && !match[4]) || new Date(match[1]).toISOString().slice(0, 10) !== match[1])
    return null;
  return { time, fraction: match[3] || '' };
}
