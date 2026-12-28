import { UiDateUtils } from '@fssrepository/myscoutee-components';
import type {
  ChatMessageAttachment,
  ChatMessageDto,
  ChatMessageReaction,
  ChatReadAvatar
} from '../../../../contracts/chat/chat.interface';
import type {
  ChatMessageAttachmentRecord,
  ChatMessageAvatarRecord,
  ChatMessageReactionRecord,
  ChatMessageRecord,
  ChatMessageRecordCollection
} from '../../entity/chat/chat.entity';

// Preserve user-authored whitespace in bodies. Only metadata and identifiers are trimmed.
function chatText(value: string | null | undefined): string {
  return `${value ?? ''}`;
}

export function normalizeChatField(value: string | null | undefined): string {
  return chatText(value).trim();
}

interface PollOption {
  id: string;
  votes: { userId: string }[];
}

function readPoll(attachment: ChatMessageAttachment): { options: PollOption[] } | null {
  if (attachment.type !== 'poll' || !attachment.description) return null;
  try {
    const poll = JSON.parse(attachment.description);
    return Array.isArray(poll?.options) && poll.options.every((option: PollOption) => Array.isArray(option?.votes))
      ? poll : null;
  } catch {
    return null;
  }
}

export class LocalChatMessageMapper {
  static copyHistory(table: ChatMessageRecordCollection, from: string, to: string, chatId: string): ChatMessageRecordCollection {
    const history = table.idsByChatKey[this.chatKey(from, chatId)] ?? [];
    for (const key of history) {
      const original = table.byId[key];
      if (!original) continue;
      const message = this.toDto(original);
      const copy = this.toRecord(to, chatId, { ...message, mine: message.senderAvatar.id === to });
      if (original.subjectUserId) copy.subjectUserId = original.subjectUserId;
      table = this.upsertMessageRecord(table, copy);
    }
    return table;
  }

  static visibleAttachments(attachments: readonly ChatMessageAttachment[], hidden: (id: string) => boolean): ChatMessageAttachment[] {
    return attachments.filter(item => !hidden(item.ownerUserId ?? '')).map(item => {
      const poll = readPoll(item);
      if (!poll) return item;
      for (const option of poll.options) {
        option.votes = option.votes.filter(vote => !hidden(vote.userId));
      }
      return { ...item, description: JSON.stringify(poll) };
    });
  }

  static updateAttachments(stored: readonly ChatMessageAttachment[], submitted: readonly ChatMessageAttachment[], actor: string): ChatMessageAttachment[] {
    const polls = submitted.filter(item => item.type === 'poll');
    if (!polls.length) return submitted.map(item => ({ ...item }));
    return stored.map(item => {
      const change = polls.find(poll => poll.id === item.id);
      if (!change) return item;
      const poll = readPoll(item);
      const selection = readPoll(change);
      if (!poll || !selection) return item;
      for (const option of poll.options) {
        option.votes = option.votes.filter(vote => vote.userId !== actor);
        const selected = selection.options.find(next => next.id === option.id)?.votes.find(vote => vote.userId === actor);
        if (selected) option.votes.push(selected);
      }
      return { ...item, description: JSON.stringify(poll) };
    });
  }

  static attachmentSummary(message: ChatMessageDto): string {
    const firstAttachment = message.attachments?.[0];
    if (!firstAttachment) {
      return '';
    }
    if (firstAttachment.type === 'image') {
      return 'Sent an image';
    }
    if (firstAttachment.type === 'event') {
      return 'Shared an event';
    }
    if (firstAttachment.type === 'asset') {
      return 'Shared an asset';
    }
    return firstAttachment.title || 'Shared an attachment';
  }

  static upsertMessageRecord(table: ChatMessageRecordCollection, message: ChatMessageRecord): ChatMessageRecordCollection {
    if (!message.recordId) {
      return table;
    }
    const chatKey = this.chatKey(message.ownerUserId, message.chatId);
    const nextById = {
      ...table.byId,
      [message.recordId]: message
    };
    const nextIds = table.ids.includes(message.recordId)
      ? [...table.ids]
      : [...table.ids, message.recordId];
    const nextChatIds = table.idsByChatKey[chatKey]?.includes(message.recordId)
      ? [...table.idsByChatKey[chatKey]]
      : [...(table.idsByChatKey[chatKey] ?? []), message.recordId];
    nextChatIds.sort((leftId, rightId) => {
      const left = nextById[leftId];
      const right = nextById[rightId];
      return left && right ? this.compareMessageRecordsAsc(left, right) : left ? -1 : right ? 1 : 0;
    });
    return {
      byId: nextById,
      ids: nextIds,
      idsByChatKey: {
        ...table.idsByChatKey,
        [chatKey]: nextChatIds
      }
    };
  }

  static compareMessageRecordsAsc(left: ChatMessageRecord, right: ChatMessageRecord): number {
    return UiDateUtils.toSortableDate(left.sentAtIso) - UiDateUtils.toSortableDate(right.sentAtIso)
      || chatText(left.messageId).localeCompare(chatText(right.messageId));
  }

  static toDto(record: ChatMessageRecord): ChatMessageDto {
    return {
      id: record.messageId,
      clientId: record.clientId ?? undefined,
      sender: record.senderName,
      senderAvatar: this.avatarToDto(record.senderAvatar),
      text: record.bodyText,
      time: record.timeLabel,
      sentAtIso: record.sentAtIso,
      mine: record.mine,
      readBy: (record.readBy ?? []).map(reader => this.avatarToDto(reader)),
      deliveryState: record.deliveryState ?? undefined,
      deletedAtIso: record.deletedAtIso,
      deletedByUserId: record.deletedByUserId,
      deletedByName: record.deletedByName,
      editedAtIso: record.editedAtIso,
      pinnedAtIso: record.pinnedAtIso,
      pinnedByUserId: record.pinnedByUserId,
      replyTo: record.replyTo ? {
        id: record.replyTo.messageId,
        sender: record.replyTo.senderName,
        text: record.replyTo.bodyText
      } : record.replyTo,
      reactions: (record.reactions ?? []).map(reaction => this.reactionToDto(reaction)),
      attachments: (record.attachments ?? []).map(attachment => this.attachmentToDto(attachment))
    };
  }

  static toRecord(ownerUserId: string, chatId: string, dto: ChatMessageDto): ChatMessageRecord {
    const normalizedOwnerUserId = normalizeChatField(ownerUserId);
    const normalizedChatId = normalizeChatField(chatId);
    const messageId = normalizeChatField(dto.id);
    return {
      recordId: this.recordKey(normalizedOwnerUserId, normalizedChatId, messageId),
      ownerUserId: normalizedOwnerUserId,
      chatId: normalizedChatId,
      messageId,
      clientId: dto.clientId ?? null,
      senderName: normalizeChatField(dto.sender),
      senderAvatar: this.avatarToRecord(dto.senderAvatar),
      bodyText: chatText(dto.text),
      timeLabel: normalizeChatField(dto.time),
      sentAtIso: normalizeChatField(dto.sentAtIso),
      mine: dto.mine === true,
      readBy: (dto.readBy ?? []).map(reader => this.avatarToRecord(reader)),
      deliveryState: dto.deliveryState ?? null,
      deletedAtIso: dto.deletedAtIso ?? null,
      deletedByUserId: dto.deletedByUserId ?? null,
      deletedByName: dto.deletedByName ?? null,
      editedAtIso: dto.editedAtIso ?? null,
      pinnedAtIso: dto.pinnedAtIso ?? null,
      pinnedByUserId: dto.pinnedByUserId ?? null,
      replyTo: dto.replyTo ? {
        messageId: normalizeChatField(dto.replyTo.id),
        senderName: normalizeChatField(dto.replyTo.sender),
        bodyText: chatText(dto.replyTo.text)
      } : dto.replyTo,
      reactions: (dto.reactions ?? []).map(reaction => this.reactionToRecord(reaction)),
      attachments: (dto.attachments ?? []).map(attachment => this.attachmentToRecord(attachment))
    };
  }

  static toDtoList(records: readonly ChatMessageRecord[]): ChatMessageDto[] {
    return records.map(record => this.toDto(record));
  }

  static recordKey(ownerUserId: string, chatId: string, messageId: string): string {
    return `${ownerUserId.trim()}:${chatId.trim()}:${messageId.trim()}`;
  }

  static chatKey(ownerUserId: string, chatId: string): string {
    return `${ownerUserId.trim()}:${chatId.trim()}`;
  }

  private static avatarToDto(record: ChatMessageAvatarRecord): ChatReadAvatar {
    return {
      id: record.userId,
      initials: record.initials,
      gender: record.gender,
      imageUrl: record.imageUrl
    };
  }

  private static avatarToRecord(dto: ChatReadAvatar): ChatMessageAvatarRecord {
    return {
      userId: normalizeChatField(dto.id),
      initials: normalizeChatField(dto.initials),
      gender: dto.gender,
      imageUrl: dto.imageUrl ?? null
    };
  }

  private static reactionToDto(record: ChatMessageReactionRecord): ChatMessageReaction {
    return {
      emoji: record.emoji,
      userId: record.userId,
      userName: record.userName,
      userInitials: record.userInitials,
      userGender: record.userGender,
      reactedAtIso: record.reactedAtIso
    };
  }

  private static reactionToRecord(dto: ChatMessageReaction): ChatMessageReactionRecord {
    return {
      emoji: normalizeChatField(dto.emoji),
      userId: normalizeChatField(dto.userId),
      userName: normalizeChatField(dto.userName),
      userInitials: normalizeChatField(dto.userInitials),
      userGender: dto.userGender,
      reactedAtIso: normalizeChatField(dto.reactedAtIso)
    };
  }

  protected static attachmentToDto(record: ChatMessageAttachmentRecord): ChatMessageAttachment {
    return {
      id: record.attachmentId,
      type: record.type,
      title: record.title,
      entityId: record.entityId,
      ownerUserId: record.ownerUserId,
      status: record.status,
      unavailableReason: record.unavailableReason,
      subtitle: record.subtitle,
      description: record.description,
      url: record.url,
      previewUrl: record.previewUrl,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes
    };
  }

  protected static attachmentToRecord(dto: ChatMessageAttachment): ChatMessageAttachmentRecord {
    return {
      attachmentId: normalizeChatField(dto.id),
      type: dto.type,
      title: normalizeChatField(dto.title),
      entityId: dto.entityId ?? null,
      ownerUserId: dto.ownerUserId ?? null,
      status: dto.status ?? null,
      unavailableReason: dto.unavailableReason ?? null,
      subtitle: dto.subtitle ?? null,
      description: dto.description ?? null,
      url: dto.url ?? null,
      previewUrl: dto.previewUrl ?? null,
      mimeType: dto.mimeType ?? null,
      sizeBytes: dto.sizeBytes ?? null
    };
  }
}
