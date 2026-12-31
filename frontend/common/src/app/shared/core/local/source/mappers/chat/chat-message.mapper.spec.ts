import type { ChatMessageDto } from '../../../../contracts/chat/chat.interface';
import type { ChatMessageRecordCollection, ChatThreadRecord } from '../../entity/chat/chat.entity';
import { LocalChatMessageMapper as messages } from './chat-message.mapper';
import { LocalChatThreadMapper as threads } from './chat-thread.mapper';

const sentAtIso = '2026-03-16T08:30:00Z';
const message: ChatMessageDto = {
  id: 'm', sender: 'Alice', senderAvatar: { id: 'alice', initials: 'A', gender: 'woman', imageUrl: 'alice.jpg' },
  text: '  preserve whitespace  ', time: '08:30', sentAtIso, readBy: [], mine: true
};

describe('Local chat snapshots', () => {
  it('copies a history with a removed item without dropping the remaining subject', () => {
    const entry = { ...messages.toRecord('alice', 'room', message), subjectUserId: 'claire' };
    const table = { ids: [entry.recordId], byId: { [entry.recordId]: entry },
      idsByChatKey: { [messages.chatKey('alice', 'room')]: ['missing', entry.recordId] } };
    expect(messages.copyHistory(table, 'alice', 'bob', 'room').byId['bob:room:m'].subjectUserId).toBe('claire');
  });

  it('merges only the actor’s vote and tolerates malformed stored polls', () => {
    const poll = (userId: string) => ({ id: 'poll', title: 'Choose', type: 'poll' as const,
      description: JSON.stringify({ options: [{ id: 'yes', votes: [{ userId }] }] }) });
    const [updated] = messages.updateAttachments([poll('alice')], [poll('bob')], 'bob');
    expect(JSON.parse(updated.description!).options[0].votes).toEqual([{ userId: 'alice' }, { userId: 'bob' }]);
    const [withdrawn] = messages.updateAttachments([updated], [poll('alice')], 'bob');
    expect(JSON.parse(withdrawn.description!).options[0].votes).toEqual([{ userId: 'alice' }]);
    const malformed = { ...updated, description: JSON.stringify({ options: [{}] }) };
    expect(messages.updateAttachments([updated], [malformed], 'alice')).toEqual([updated]);
    const invalid = { ...poll('alice'), description: '{' };
    expect(messages.visibleAttachments([invalid], () => false)).toEqual([invalid]);
  });

  it('round-trips replies, sender and reader portraits, reactions, metadata and delivery state without sharing arrays', () => {
    const source: ChatMessageDto = {
      ...message, id: ' m ', clientId: 'draft', deliveryState: 'timed-out',
      readBy: [{ id: ' bob ', initials: ' B ', gender: 'man', imageUrl: 'bob.jpg' }],
      replyTo: { id: ' ref ', sender: ' Bob ', text: '  question  ' },
      reactions: [{ emoji: ' ♥ ', userId: ' bob ', userName: ' Bob ', userInitials: ' B ', userGender: 'man', reactedAtIso: sentAtIso }],
      attachments: [{
        id: 'file', title: 'Map', type: 'asset', entityId: 'map', ownerUserId: 'alice', status: 'unavailable',
        unavailableReason: 'removed', subtitle: 'Park', description: 'Trail', url: '/file', previewUrl: '/preview',
        mimeType: 'image/png', sizeBytes: 120
      }]
    };
    const stored = messages.toRecord(' alice ', ' room ', source);
    expect(stored.recordId).toBe('alice:room:m');
    const dto = messages.toDto(stored);
    expect(dto).toMatchObject({
      id: 'm', senderAvatar: message.senderAvatar, clientId: 'draft', deliveryState: 'timed-out', text: message.text,
      readBy: [{ id: 'bob', initials: 'B', imageUrl: 'bob.jpg' }], replyTo: { id: 'ref', sender: 'Bob', text: '  question  ' },
      reactions: [{ emoji: '♥', userId: 'bob', userName: 'Bob', userInitials: 'B', reactedAtIso: sentAtIso }],
      attachments: source.attachments
    });
    dto.attachments![0].title = 'Replaced';
    dto.readBy[0].initials = 'Changed';
    expect(messages.toDto(stored).attachments![0].title).toBe('Map');
    expect(messages.toDto(stored).readBy[0].initials).toBe('B');
  });

  it('keeps newlines in messages and their replies while normalizing the keys of queued attachments', () => {
    const source = {
      ...message, sender: ' Alice  ', time: '  08:30 ', sentAtIso: ' ' + sentAtIso + ' ',
      text: '\n   a   b   \n', replyTo: { id: ' earlier ', sender: ' Bob ', text: '  quoted  \n' },
      attachments: [{ id: ' pending ', type: 'image' as const, title: ' Photo ' }]
    };
    const saved = messages.toRecord(' alice ', ' room ', source);
    expect(messages.toDto(saved)).toMatchObject({
      text: source.text, sender: 'Alice', time: '08:30', sentAtIso,
      replyTo: { id: 'earlier', sender: 'Bob', text: source.replyTo.text },
      attachments: [{ id: 'pending', title: 'Photo', type: 'image' }]
    });
  });

  it('reads legacy attachment-only messages with no caption or receipt collection without mutating the stored row', () => {
    const source = { ...message, attachments: [{ id: 'photo', type: 'image' as const, title: 'Photo' }] };
    Reflect.deleteProperty(source, 'text');
    Reflect.deleteProperty(source, 'readBy');
    const stored = messages.toRecord('alice', 'room', source);
    expect(stored).toMatchObject({ bodyText: '', readBy: [] });
    Reflect.deleteProperty(stored, 'readBy');
    const restored = messages.toDto(stored);
    expect(restored.readBy).toEqual([]);
    expect(messages.attachmentSummary(restored)).toBe('Sent an image');
    expect(stored).not.toHaveProperty('readBy');
  });

  it('stores missing legacy attachment metadata as null and uses safe previews for every attachment family', () => {
    const summaries = { event: 'Shared an event', asset: 'Shared an asset', image: 'Sent an image', link: 'Reference',
      poll: 'Reference', voice: 'Reference', service: 'Reference' } as const;
    for (const type of Object.keys(summaries) as (keyof typeof summaries)[]) {
      const row = { ...message, attachments: [{ id: 'id', type, title: ' Reference ' }] };
      const stored = messages.toRecord('alice', 'room', row);
      expect(stored.attachments![0]).toMatchObject({
        title: 'Reference', ownerUserId: null, status: null, sizeBytes: null, previewUrl: null, unavailableReason: null
      });
      expect(messages.attachmentSummary(messages.toDto(stored))).toBe(summaries[type]);
    }
    expect(messages.attachmentSummary({ ...message, attachments: [{ id: 'x', title: '', type: 'link' }] }))
      .toBe('Shared an attachment');
    expect(messages.attachmentSummary(message)).toBe('');
  });

  it('isolates owner indexes, orders timestamp ties by message ID and moves edited rows without duplicating them', () => {
    const empty: ChatMessageRecordCollection = { ids: [], byId: {}, idsByChatKey: {} };
    const record = (owner: string, id: string) => messages.toRecord(owner, 'room', { ...message, id });
    const first = messages.upsertMessageRecord(empty, record('alice', 'b'));
    const second = messages.upsertMessageRecord(first, record('bob', 'a'));
    const paired = messages.upsertMessageRecord(second, record('alice', 'a'));
    expect(paired.idsByChatKey['alice:room']).toEqual(['alice:room:a', 'alice:room:b']);
    const newer = { ...record('alice', 'a'), sentAtIso: '2026-03-16T08:31:00Z' };
    const edited = messages.upsertMessageRecord(paired, newer);
    expect(edited.ids).toHaveLength(3);
    expect(edited.idsByChatKey['alice:room']).toEqual(['alice:room:b', 'alice:room:a']);
    expect(edited.idsByChatKey['bob:room']).toEqual(['bob:room:a']);
    expect(first.idsByChatKey['alice:room']).toEqual(['alice:room:b']);
    expect(messages.upsertMessageRecord(edited, { ...newer, recordId: '' })).toBe(edited);
  });

  it('starts with an empty owner index when the restored snapshot has no chat collection', () => {
    const restored = JSON.parse('{"threads":null}');
    expect(threads.toMap(restored.threads)).toEqual(new Map());
    expect(restored.threads).toBeNull();
  });

  it('normalizes counters and clones thread maps and their nested participants for presentation', () => {
    const thread: ChatThreadRecord = {
      id: 'room', ownerUserId: 'alice', memberIds: ['alice'], members: [{ ...message.senderAvatar, name: 'Alice' }],
      ownerId: ' group ', avatar: 'A', title: 'Room', lastMessage: 'Hi', lastSenderId: 'alice', unread: -2, revision: 0,
      supportCase: { status: 'picked', assignee: { userId: 'alice', name: 'Alice', initials: 'A' } }
    };
    const map = threads.toMap([thread, { ...thread, ownerId: ' ' }]);
    expect([...map.keys()]).toEqual(['group']);
    const row = map.get('group')!;
    expect(row).toMatchObject({ unread: 0, revision: 1, contextEndAtIso: null });
    row.memberIds.push('bob');
    row.members![0].name = 'Local';
    row.supportCase!.assignee!.name = 'Local';
    expect(threads.toDtoPage({ items: [thread], total: -1 })).toMatchObject({
      total: 0, nextCursor: null,
      items: [{ memberIds: ['alice'], members: [{ name: 'Alice' }], supportCase: { assignee: { name: 'Alice' } } }]
    });
  });

  it('keeps restored rows in chronological order while missing index entries are still being hydrated', () => {
    const row = (id: string) => messages.toRecord('alice', 'room', { ...message, id });
    const first = row('a'), second = row('b'), third = row('c');
    const ids = [first.recordId, second.recordId, third.recordId];
    const partial: ChatMessageRecordCollection = {
      ids: [...ids], byId: { [second.recordId]: second }, idsByChatKey: { 'alice:room': [...ids] }
    };
    const refreshing = messages.upsertMessageRecord(partial, second);
    expect(refreshing.idsByChatKey['alice:room']).toEqual([second.recordId, first.recordId, third.recordId]);
    const restored = messages.upsertMessageRecord(messages.upsertMessageRecord(refreshing, third), first);
    expect(restored.idsByChatKey['alice:room']).toEqual(ids);
    expect(restored.ids).toEqual(ids);
    expect(partial.idsByChatKey['alice:room']).toEqual(ids);
  });

  it('opens older messages without attachment and reaction collections without sharing new arrays across loads', () => {
    const record = messages.toRecord('alice', 'room', message);
    delete record.reactions;
    delete record.attachments;
    const loaded = messages.toDto(record);
    expect(loaded).toMatchObject({ text: message.text, attachments: [], reactions: [] });
    loaded.attachments!.push({ id: 'image', title: 'Preview', type: 'image' });
    expect(messages.toDto(record).attachments).toEqual([]);
    expect(record.attachments).toBeUndefined();
  });

  it('does not key a general thread by an absent owner or invent a support assignee when rendering a page', () => {
    const row: ChatThreadRecord = {
      id: 'help', ownerUserId: 'alice', memberIds: ['alice'], channelType: 'supportCase',
      avatar: '', title: 'Support', lastMessage: '', lastSenderId: '', unread: 0, supportCase: { status: 'pending' }
    };
    expect(threads.toMap([row]).size).toBe(0);
    const page = threads.toDtoPage({ items: [row], total: 1, nextCursor: 'more' });
    expect(page).toMatchObject({ items: [{ id: row.id, unread: 0, supportCase: { status: 'pending' } }], nextCursor: 'more' });
    expect(page.items[0].supportCase!.assignee).toBeUndefined();
    expect(page.items[0].supportCase).not.toBe(row.supportCase);
    expect(threads.toDtoPage({ items: [], total: 0 })).toEqual({ items: [], total: 0, nextCursor: null });
  });
});
