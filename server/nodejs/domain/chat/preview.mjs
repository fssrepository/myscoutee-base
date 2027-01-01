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
