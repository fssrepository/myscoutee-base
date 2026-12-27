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

export class LocalChatMessageMapper {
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
