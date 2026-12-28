import { Injectable, inject } from '@platform/runtime';
import { UiDateUtils, type ListQuery } from '@fssrepository/myscoutee-components';
import { LocalMemoryDb } from '../../../../common/app.db';
import type { AppMemorySchema } from '../../../common/memory.schema';
import { AppUtils } from '../../../../base/app-utils';
import type * as ContractTypes from '../../../../contracts';
import type { ChatFeedFilters } from '../../../../contracts/chat/chat.interface';
import {
  CHAT_MESSAGES_TABLE_NAME,
  CHATS_TABLE_NAME,
  type ChatRecord,
  type ChatThreadRecord,
  type ChatMessageRecord
} from '../../entity/chat/chat.entity';
import { USERS_TABLE_NAME, personalBlockBetween } from '../../entity/accounts/user.entity';
import { LocalChatThreadMapper } from '../../mappers/chat/chat-thread.mapper';
import { LocalChatMessageMapper, normalizeChatField } from '../../mappers/chat/chat-message.mapper';
import { CONTACTS_TABLE_NAME, type ContactsMemorySchema, type ContactChatAccessRecord } from '../../entity/accounts/profile.entity';
import { LocalContactsRepository } from '../accounts/contacts.repository';
import type { LocalDatabase } from '../../../common/memory.schema';
import type { ChatsMemorySchema } from '../../entity/chat/chat.entity';
import type { UsersMemorySchema } from '../../entity/accounts/user.entity';
import type { UserChatCountersDto } from '../../../../contracts/accounts/user.interface';

export abstract class ChatHistory<State extends ChatsMemorySchema & UsersMemorySchema & ContactsMemorySchema> {
  protected abstract readonly memoryDb: LocalDatabase<State>;
  protected abstract readonly contacts: Pick<LocalContactsRepository, 'isChatApproved' | 'refreshNotificationCounts'>;
  abstract queryChatItemById(userId: string, chatId: string, includeArchived?: boolean): ChatThreadRecord | null;
  protected abstract resolveChatRecord(chat: ChatRecord, options?: { createServiceChat?: boolean }): ChatThreadRecord | null;
  protected abstract isSetupRequiredDemoProfile(userId: string): boolean;
  protected abstract isDemoAdminUser(userId: string): boolean;
  protected abstract resolveDemoAdminActor(ownerUserId: string): { id: string; name: string; initials: string };

  protected get messageMapper(): typeof LocalChatMessageMapper { return LocalChatMessageMapper; }

  protected supportGroupId(_userId: string): string | null { return null; }

  protected channelCounters(current: UserChatCountersDto, key: string | null, delta: number): UserChatCountersDto {
    return {
      appSupport: this.normalizeCounter((current.appSupport ?? 0) + (key === 'appSupport' ? delta : 0)),
      contacts: this.normalizeCounter((current.contacts ?? 0) + (key === 'contacts' ? delta : 0))
    };
  }

  async flushToIndexedDb(): Promise<void> {
    await this.memoryDb.flushToIndexedDb();
  }

  protected isHiddenChat(record: ChatRecord, includeArchived = false): boolean {
    if (record.archivedAtIso) return !includeArchived;
    if (record.channelType !== 'contact' || record.contactGroup || record.memberIds.length !== 2) return false;
    return this.isHiddenPeer(record.memberIds[0], record.memberIds[1]);
  }

  isHiddenPeer(viewerId: string, peerId: string): boolean {
    const users = this.memoryDb.read()[USERS_TABLE_NAME].byId;
    return !!users[viewerId] && !!users[peerId] && personalBlockBetween(users[viewerId], users[peerId]);
  }

  private noticeText(record: ChatThreadRecord, subject: string, action: string): string {
    const user = this.memoryDb.read()[USERS_TABLE_NAME].byId[subject];
    const shared = !record.archivedAtIso && record.memberIds.includes(record.ownerUserId) && record.memberIds.includes(subject);
    const name = !user || user.profileStatus === 'deleted' || (!shared && this.isHiddenPeer(record.ownerUserId, subject))
      ? 'A member' : user.name.trim() || 'A member';
    return name + ' ' + action;
  }

  protected archivedNotice(text: string): string { return text; }

  protected visibleChat(record: ChatThreadRecord): ChatThreadRecord {
    const chat = LocalChatThreadMapper.cloneRecord(record);
    if (record.lastSubjectUserId) {
      chat.lastMessage = this.noticeText(record, record.lastSubjectUserId, record.lastMessage);
      delete chat.lastSubjectUserId;
    } else if (record.archivedAtIso && record.lastSenderId === 'system') {
      chat.lastMessage = this.archivedNotice(record.lastMessage);
    }
    const visible = (id: string) => !this.isHiddenPeer(record.ownerUserId, id);
    chat.memberIds = chat.memberIds.filter(visible);
    chat.members = chat.members?.filter(member => visible(member.id));
    if (!visible(chat.lastSenderId)) chat.lastSenderId = '';
    if (chat.channelType === 'contact' && chat.memberIds.length !== record.memberIds.length) {
      chat.title = chat.avatar = '';
    }
    return chat;
  }

  private retireAccess(
    row: ContactChatAccessRecord, access: Record<string, ContactChatAccessRecord>,
    chats: State[typeof CHATS_TABLE_NAME], users: State[typeof USERS_TABLE_NAME], now: string
  ) {
    if (row.status === 'pending') {
      const recipient = row.requestedBy === row.leftUserId ? row.rightUserId : row.leftUserId;
      if (row.groupChatId) chats = LocalChatThreadMapper.updatePendingMember(chats, row.groupChatId, recipient, false);
      const user = users.byId[recipient];
      users.byId[recipient] = { ...user, activities: { ...user.activities,
        contactRequestsPending: this.normalizeCounter((user.activities.contactRequestsPending ?? 0) - 1) } };
    }
    access[row.id] = { ...row, status: 'archived', decidedAtIso: now, version: row.version + 1 };
    return chats;
  }

  leaveChat(actor: string, chatId: string) {
    const key = LocalChatThreadMapper.buildRecordKey(actor, chatId);
    this.memoryDb.write(state => {
      let chats = state[CHATS_TABLE_NAME];
      const room = chats.byId[key];
      if (room?.channelType !== 'contact' || !room.memberIds.includes(actor)) throw new Error('Chat unavailable');
      if (room.archivedAtIso) return state;
      const now = new Date().toISOString();
      const table = state[USERS_TABLE_NAME];
      const users = { ...table, byId: { ...table.byId } };
      const access = { ...state[CONTACTS_TABLE_NAME].chatAccessById };
      for (const row of Object.values(access)) {
        if (row.eventId) continue;
        if (row.leftUserId !== actor && row.rightUserId !== actor) continue;
        if (row.status !== 'approved' && !(row.status === 'pending' && row.requestedBy === actor)) continue;
        if (LocalChatThreadMapper.contactRoomId(row) !== chatId) continue;
        chats = this.retireAccess(row, access, chats, users, now);
      }
      return {
        ...state,
        [USERS_TABLE_NAME]: this.applyStoredChatCounterDelta(users, actor, 'contacts', -room.unread),
        [CHATS_TABLE_NAME]: this.departMember(chats, room, now),
        [CONTACTS_TABLE_NAME]: { ...state[CONTACTS_TABLE_NAME], chatAccessById: access }
      };
    });
    return this.memoryDb.read()[USERS_TABLE_NAME].byId[actor].activities;
  }

  protected departMember(chats: State[typeof CHATS_TABLE_NAME], room: ChatThreadRecord, now: string) {
    const { ownerUserId: actor, id: chatId } = room;
    const key = LocalChatThreadMapper.buildRecordKey(actor, chatId);
    const byId = { ...chats.byId };
    for (const owner of room.memberIds) {
      const ownerKey = LocalChatThreadMapper.buildRecordKey(owner, chatId);
      const row = byId[ownerKey];
      if (!row || row.archivedAtIso || owner === actor) continue;
      byId[ownerKey] = {
        ...row, memberIds: row.memberIds.filter(id => id !== actor),
        members: row.members?.filter(member => member.id !== actor), revision: this.nextChatRevision(row.revision)
      };
    }
    byId[key] = this.archiveMember(room, now);
    return { ...chats, byId };
  }

  protected archiveMember(row: ChatThreadRecord, now: string): ChatThreadRecord {
    return { ...row, archivedAtIso: now, unread: 0, revision: this.nextChatRevision(row.revision) };
  }

  setPersonalBlock(actor: string, target: string, block: boolean): void {
    this.memoryDb.write(state => {
      const table = state[USERS_TABLE_NAME];
      const owner = table.byId[actor], peer = table.byId[target];
      if (!owner || !target || actor === target) throw new Error('Contact unavailable.');
      const ids = new Set(owner.blockedUserIds);
      if (ids.has(target) === block) return state;
      if (block && (!peer || owner.workspaceGroupId !== peer.workspaceGroupId)) throw new Error('Contact unavailable.');
      if (block) ids.add(target);
      else ids.delete(target);
      let users = { ...table, byId: { ...table.byId, [actor]: { ...owner, blockedUserIds: [...ids] } } };
      if (!block) return { ...state, [USERS_TABLE_NAME]: users };

      const now = new Date().toISOString();
      let chats = state[CHATS_TABLE_NAME];
      const access = { ...state[CONTACTS_TABLE_NAME].chatAccessById };
      const directRooms = new Set<string>();
      for (const row of Object.values(access)) {
        if (row.eventId) continue;
        if (!(row.leftUserId === actor && row.rightUserId === target || row.leftUserId === target && row.rightUserId === actor)) continue;
        if (row.status !== 'pending' && (row.status !== 'approved' || row.groupChatId)) continue;
        if (!row.groupChatId) directRooms.add(LocalChatThreadMapper.contactRoomId(row));
        chats = this.retireAccess(row, access, chats, users, now);
      }

      const byId = { ...chats.byId };
      for (const key of chats.ids) {
        const row = byId[key];
        if (row.channelType !== 'contact' || row.contactGroup || row.archivedAtIso) continue;
        if (row.ownerUserId !== actor && row.ownerUserId !== target) continue;
        if (!directRooms.has(row.id) && !(row.memberIds.length === 2 && row.memberIds.includes(actor) && row.memberIds.includes(target))) continue;
        if (row.ownerUserId === target) {
          byId[key] = { ...row, memberIds: [target], members: row.members?.filter(member => member.id === target),
            title: '', avatar: '', lastSenderId: row.lastSenderId === actor ? '' : row.lastSenderId,
            revision: this.nextChatRevision(row.revision) };
          continue;
        }
        users = this.applyStoredChatCounterDelta(users, row.ownerUserId, 'contacts', -row.unread);
        byId[key] = this.archiveMember(row, now);
      }
      return { ...state, [USERS_TABLE_NAME]: users, [CHATS_TABLE_NAME]: { ...chats, byId },
        [CONTACTS_TABLE_NAME]: { ...state[CONTACTS_TABLE_NAME], chatAccessById: access } };
    });
    this.contacts.refreshNotificationCounts(actor, target);
  }

  requireDirectChatConsent(actor: string, peer: string): void {
    if (!this.contacts.isChatApproved(actor, peer)) throw new Error('Direct chat access requires approval.');
  }

  queryActivitiesChatPage(
    userId: string,
    query: ListQuery<ChatFeedFilters>
  ): { items: ChatThreadRecord[]; total: number; nextCursor: string | null } {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId || this.isSetupRequiredDemoProfile(normalizedUserId)) {
      return {
        items: [],
        total: 0,
        nextCursor: null
      };
    }

    const rangeStartMs = this.parseRangeDateMs(query.rangeStart, Number.NEGATIVE_INFINITY);
    const rangeEndMs = this.parseRangeDateMs(query.rangeEnd, Number.POSITIVE_INFINITY);
    if (rangeStartMs > rangeEndMs) {
      return {
        items: [],
        total: 0,
        nextCursor: null
      };
    }

    const source = (query.filters?.adminServiceOnly === true && this.activitiesChatContextFilter(query) === 'service'
      ? this.querySupportCaseRecordsForAdmin(normalizedUserId, this.activitiesSupportCaseFilter(query))
      : this.queryUserRecordsForPage(normalizedUserId, query))
      .filter(record => !this.isHiddenChat(record) && this.matchesDateRange(record, rangeStartMs, rangeEndMs));
    const sorted = this.sortChatPageRecords(source, query);
    const pageSize = Math.max(1, Math.trunc(Number(query.pageSize) || 10));
    const startIndex = this.resolvePageStartIndex(query, pageSize);
    const endIndex = Math.min(sorted.length, startIndex + pageSize);
    return {
      items: sorted
        .slice(startIndex, endIndex)
        .map(record => this.visibleChat(record)),
      total: sorted.length,
      nextCursor: endIndex < sorted.length ? String(endIndex) : null
    };
  }

  protected querySupportCaseRecordsForAdmin(
    normalizedUserId: string,
    filter: ContractTypes.SupportCaseFilter = 'all'
  ): ChatThreadRecord[] {
    if (!this.isDemoAdminUser(normalizedUserId)) {
      return [];
    }
    const normalizedFilter = this.normalizeSupportCaseFilter(filter);
    const table = this.memoryDb.read()[CHATS_TABLE_NAME];
    const byChatId = new Map<string, ChatThreadRecord>();
    for (const id of table.ids) {
      const record = table.byId[id];
      if (!record || !this.isSupportCaseRecord(record)
          || (record.supportBaseGroupId ?? null) !== this.supportGroupId(normalizedUserId)) {
        continue;
      }
      const chatId = normalizeChatField(record.id);
      if (!chatId) {
        continue;
      }
      const current = byChatId.get(chatId);
      if (!current || record.ownerUserId === normalizedUserId) {
        byChatId.set(chatId, record);
      }
    }
    return [...byChatId.values()]
      .filter(record => normalizedFilter === 'all' || record.supportCase?.status === normalizedFilter)
      .map(record => ({
        ...record,
        supportCase: this.cloneSupportCase(record.supportCase),
        ownerUserId: normalizedUserId
      }));
  }

  queryChatMessagesPage(
    chat: ChatRecord,
    query: ListQuery
  ): { items: ContractTypes.ChatMessageDto[]; total: number; nextCursor: string | null } {
    const owner = (chat as Partial<ChatThreadRecord>).ownerUserId;
    const record = owner && chat.archivedAtIso
      ? this.queryChatItemById(owner, chat.id, true)
      : this.resolveChatRecord(chat, { createServiceChat: false });
    if (!record) {
      return { items: [], total: 0, nextCursor: null };
    }
    const snapshot = this.memoryDb.read()[CHAT_MESSAGES_TABLE_NAME];
    const chatKey = this.messageMapper.chatKey(record.ownerUserId, record.id);
    const orderedIds = snapshot.idsByChatKey[chatKey] ?? [];
    const pageSize = Math.max(1, Math.trunc(Number(query.pageSize) || 10));
    let startIndex = this.resolveMessagePageStartIndex(query, pageSize);
    const targetMessageId = `${(query.filters as { targetMessageId?: string } | undefined)?.targetMessageId ?? ''}`.trim();
    if (targetMessageId && !query.cursor) {
      let targetIndex = 0;
      while (targetIndex < orderedIds.length
        && snapshot.byId[orderedIds[orderedIds.length - 1 - targetIndex]]?.messageId !== targetMessageId) {
        targetIndex++;
      }
      if (targetIndex === orderedIds.length) return { items: [], total: 0, nextCursor: null };
      startIndex = Math.floor(targetIndex / pageSize) * pageSize;
    }
    const endIndex = Math.min(orderedIds.length, startIndex + pageSize);
    // Stored oldest first. The upward list requests offsets from the newest message.
    const pageRecords = orderedIds
      .slice(orderedIds.length - endIndex, Math.max(0, orderedIds.length - startIndex))
      .reverse()
      .map(id => snapshot.byId[id])
      .filter((message): message is ChatMessageRecord => Boolean(message));
    const messages = this.messageMapper.toDtoList(pageRecords).map((message, index) => this.visibleMessage(record, message, pageRecords[index].subjectUserId));
    return {
      items: messages,
      total: orderedIds.length,
      nextCursor: endIndex < orderedIds.length ? String(endIndex) : null
    };
  }

  private visibleMessage(record: ChatThreadRecord, message: ContractTypes.ChatMessageDto, subject?: string): ContractTypes.ChatMessageDto {
    if (subject && !message.deletedAtIso) message.text = this.noticeText(record, subject, message.text);
    const hidden = (id: string) => this.isHiddenPeer(record.ownerUserId, id);
    const shared = (id: string) => !record.archivedAtIso && record.memberIds.includes(record.ownerUserId) && record.memberIds.includes(id);
    const sender = normalizeChatField(message.senderAvatar.id);
    if (record.archivedAtIso && !subject && sender === 'system' && message.senderAvatar.gender === 'system') {
      message.text = this.archivedNotice(message.text);
    }
    message.readBy = message.readBy.filter(reader => normalizeChatField(reader.id) !== sender && !hidden(reader.id));
    message.reactions = message.reactions?.filter(reaction => !hidden(reaction.userId));
    if (hidden(sender)) {
      message.clientId = undefined;
      message.attachments = [];
      if (shared(sender)) {
        message.senderAvatar = { ...message.senderAvatar, id: '' };
      } else {
        message.sender = '';
        message.senderAvatar = { id: '', initials: '', gender: 'deleted' };
      }
    } else if (message.attachments?.length) {
      message.attachments = this.messageMapper.visibleAttachments(message.attachments, hidden);
    }
    if (message.replyTo) {
      const key = this.messageMapper.recordKey(record.ownerUserId, record.id, message.replyTo.id);
      const source = this.memoryDb.read()[CHAT_MESSAGES_TABLE_NAME].byId[key];
      const author = source?.senderAvatar?.userId ?? '';
      if (source?.subjectUserId && !source.deletedAtIso) {
        message.replyTo.text = this.noticeText(record, source.subjectUserId, source.bodyText);
      } else if (record.archivedAtIso && author === 'system') {
        message.replyTo.text = this.archivedNotice(message.replyTo.text);
      }
      if (hidden(author) && !shared(author)) message.replyTo.sender = '';
    }
    if (hidden(message.pinnedByUserId ?? '')) message.pinnedByUserId = null;
    if (hidden(message.deletedByUserId ?? '')) message.deletedByUserId = message.deletedByName = null;
    return message;
  }

  appendChatMessage(chat: ChatRecord, message: ContractTypes.ChatMessageDto): ContractTypes.ChatMessageDto | null {
    const record = this.resolveChatRecord(chat, { createServiceChat: false });
    if (!record) return null;
    if (record.channelType === 'contact' && !record.contactGroup && record.memberIds.length === 2) {
      for (const peer of record.memberIds) if (peer !== record.ownerUserId) this.requireDirectChatConsent(record.ownerUserId, peer);
    }
    let saved: ContractTypes.ChatMessageDto | null = null;
    this.memoryDb.write(state => {
      const table = state[CHATS_TABLE_NAME];
      let messages = state[CHAT_MESSAGES_TABLE_NAME];
      const previous = this.findMessageRecord(messages, record, message.id);
      if (previous) { saved = this.messageMapper.toDto(previous); return state; }
      const stored = this.withAppendTimeline(message, record, messages);
      const byId = { ...table.byId };
      let users = state[USERS_TABLE_NAME];
      for (const key of table.ids) {
        const owner = table.byId[key];
        if (owner.archivedAtIso || owner.id !== record.id) continue;
        const mine = owner.ownerUserId === record.ownerUserId;
        const copy = { ...stored, mine };
        if (copy.replyTo) {
          const source = this.findMessageRecord(messages, owner, copy.replyTo.id);
          if (source?.deletedAtIso) copy.replyTo = { id: copy.replyTo.id, sender: 'Deleted user', text: 'Message unavailable' };
          else if (source) copy.replyTo = {
            ...copy.replyTo, sender: source.senderName, text: source.subjectUserId ? source.bodyText : copy.replyTo.text
          };
        }
        messages = this.messageMapper.upsertMessageRecord(messages, this.messageMapper.toRecord(owner.ownerUserId, owner.id, copy));
        byId[key] = { ...owner, lastMessage: stored.text || LocalChatMessageMapper.attachmentSummary(stored),
          lastSubjectUserId: undefined, lastSenderId: stored.senderAvatar.id, dateIso: stored.sentAtIso,
          unread: this.normalizeCounter(owner.unread) + (mine ? 0 : 1), revision: this.nextChatRevision(owner.revision) };
        const context = LocalChatThreadMapper.counterKey(owner.channelType);
        if (!mine && context) users = this.applyStoredChatCounterDelta(users, owner.ownerUserId, context, 1);
      }
      saved = stored;
      return { ...state, [CHATS_TABLE_NAME]: { ...table, byId }, [CHAT_MESSAGES_TABLE_NAME]: messages, [USERS_TABLE_NAME]: users };
    });
    return saved;
  }

  updateChatMessage(
    chat: ChatRecord,
    messageId: string,
    mutation: ContractTypes.ChatMessageMutation
  ): ContractTypes.ChatMessageDto | null {
    const record = this.resolveChatRecord(chat, { createServiceChat: false });
    const normalizedMessageId = normalizeChatField(messageId);
    if (!record || !normalizedMessageId) {
      return null;
    }
    const actor = this.memoryDb.read()[USERS_TABLE_NAME].byId[record.ownerUserId];
    const actorId = record.ownerUserId;
    const actorName = actor?.name ?? actorId;
    const actorInitials = actor?.initials ?? AppUtils.initialsFromText(actorName);
    const actorGender: 'woman' | 'man' = actor?.gender === 'woman' ? 'woman' : 'man';
    const nowIso = new Date().toISOString();
    let updatedMessage: ContractTypes.ChatMessageDto | null = null;
    let subjectUserId: string | undefined;
    const recordKey = LocalChatThreadMapper.buildRecordKey(record.ownerUserId, record.id);
    this.memoryDb.write(currentState => {
      const currentTable = currentState[CHATS_TABLE_NAME];
      const currentMessagesTable = currentState[CHAT_MESSAGES_TABLE_NAME];
      const existingRecord = currentTable.byId[recordKey];
      if (!existingRecord) {
        return currentState;
      }
      const existingMessageRecord = this.findMessageRecord(currentMessagesTable, existingRecord, normalizedMessageId);
      if (!existingMessageRecord) {
        return currentState;
      }
      if ((mutation.deleted || typeof mutation.text === 'string')
          && !existingMessageRecord.mine && existingMessageRecord.senderAvatar.userId !== actorId) throw new Error('Forbidden');
      const nextMessage = this.applyMessageMutation(this.messageMapper.toDto(existingMessageRecord), mutation, {
        actorId,
        actorName,
        actorInitials,
        actorGender,
        nowIso
      });
      updatedMessage = nextMessage;
      subjectUserId = existingMessageRecord.subjectUserId;
      let nextMessagesTable = currentMessagesTable;
      const byId = { ...currentTable.byId };
      for (const key of currentTable.ids) {
        const owner = currentTable.byId[key];
        if (owner.id !== existingRecord.id || (owner.archivedAtIso && !mutation.deleted)) continue;
        const previous = this.findMessageRecord(currentMessagesTable, owner, normalizedMessageId);
        if (!previous) continue;
        const copy = { ...nextMessage, mine: previous.mine };
        const next = this.messageMapper.toRecord(owner.ownerUserId, owner.id, copy);
        if (previous.subjectUserId) next.subjectUserId = previous.subjectUserId;
        nextMessagesTable = this.messageMapper.upsertMessageRecord(nextMessagesTable, next);
        const latestRecord = this.latestChatMessageRecord(nextMessagesTable, owner);
        if (mutation.deleted) {
          const chatKey = this.messageMapper.chatKey(owner.ownerUserId, owner.id);
          for (const id of nextMessagesTable.idsByChatKey[chatKey] ?? []) {
            const row = nextMessagesTable.byId[id];
            if (row?.replyTo?.messageId !== normalizedMessageId) continue;
            nextMessagesTable.byId[id] = { ...row, replyTo: {
              messageId: normalizedMessageId, senderName: 'Deleted user', bodyText: 'Message unavailable'
            } };
          }
        }
        if (owner.archivedAtIso) {
          if (latestRecord?.messageId === normalizedMessageId) {
            byId[key] = { ...owner, lastMessage: 'Message unavailable', lastSenderId: '', lastSubjectUserId: undefined };
          }
          continue;
        }
        const latest = latestRecord ? this.messageMapper.toDto(latestRecord) : null;
        byId[key] = { ...owner,
          lastMessage: latest ? (latest.text || LocalChatMessageMapper.attachmentSummary(latest) || this.deletedMessageSummary(latest)) : owner.lastMessage,
          lastSubjectUserId: latestRecord?.subjectUserId, lastSenderId: latest?.senderAvatar.id ?? owner.lastSenderId,
          dateIso: latest?.sentAtIso ?? owner.dateIso, revision: this.nextChatRevision(owner.revision) };
      }
      return { ...currentState, [CHATS_TABLE_NAME]: { ...currentTable, byId }, [CHAT_MESSAGES_TABLE_NAME]: nextMessagesTable };
    });
    return updatedMessage ? this.visibleMessage(record, updatedMessage, subjectUserId) : null;
  }

  markChatRead(
    chat: ChatRecord,
    ownerUserId: string,
    messageIds: readonly string[],
    wholeChannel = false
  ): { messageIds: string[]; unread: number; reader: ContractTypes.ChatReadAvatar; readAtIso: string } | null {
    const normalizedOwnerUserId = normalizeChatField(ownerUserId);
    const targetIds = [...new Set(
      (messageIds ?? [])
        .map(normalizeChatField)
        .filter(Boolean)
    )];
    const sourceId = normalizeChatField(chat.id);
    const channelOwnerId = normalizeChatField(chat.ownerId);
    const channelType = normalizeChatField(chat.channelType);
    if (!normalizedOwnerUserId || (!sourceId && !channelOwnerId)) {
      return null;
    }
    const recordsTable = this.memoryDb.read()[CHATS_TABLE_NAME];
    const recordKey = this.findChatRecordKey(recordsTable, normalizedOwnerUserId, sourceId, channelOwnerId, channelType);
    if (!recordKey || !recordsTable.byId[recordKey]) {
      return null;
    }
    const record = recordsTable.byId[recordKey];

    if (wholeChannel) {
      const messagesTable = this.memoryDb.read()[CHAT_MESSAGES_TABLE_NAME];
      const chatKey = this.messageMapper.chatKey(record.ownerUserId, record.id);
      targetIds.splice(
        0,
        targetIds.length,
        ...(messagesTable.idsByChatKey[chatKey] ?? [])
          .map(recordId => messagesTable.byId[recordId]?.messageId ?? '')
          .filter(Boolean)
      );
    }
    if (targetIds.length === 0 && !wholeChannel) {
      return null;
    }

    const reader = this.readAvatarForUser(normalizedOwnerUserId);
    const readAtIso = new Date().toISOString();
    const changedIds: string[] = [];
    const previousUnread = Math.max(0, Math.trunc(Number(record.unread) || 0));
    let unread = previousUnread;
    let changed = false;
    this.memoryDb.write(currentState => {
      const currentTable = currentState[CHATS_TABLE_NAME];
      const currentMessagesTable = currentState[CHAT_MESSAGES_TABLE_NAME];
      const existingRecord = currentTable.byId[recordKey];
      if (!existingRecord) {
        return currentState;
      }
      let ownerCopies: ChatThreadRecord[] | null = null;
      let nextMessageRecords: typeof currentMessagesTable.byId | null = null;
      for (const messageId of targetIds) {
        const messageRecord = this.findMessageRecord(currentMessagesTable, existingRecord, messageId);
        if (
          !messageRecord
          || messageRecord.mine
          || (messageRecord.readBy ?? []).some(existingReader => existingReader.userId === normalizedOwnerUserId)
        ) {
          continue;
        }
        changedIds.push(messageRecord.messageId);
        ownerCopies ??= currentTable.ids
          .map(id => currentTable.byId[id])
          .filter(owner => owner?.id === existingRecord.id && !owner.archivedAtIso);
        nextMessageRecords ??= { ...currentMessagesTable.byId };
        for (const owner of ownerCopies) {
          const copyId = this.messageMapper.recordKey(owner.ownerUserId, owner.id, messageRecord.messageId);
          const copy = nextMessageRecords[copyId];
          if (!copy || (copy.readBy ?? []).some(existingReader => existingReader.userId === reader.id)) continue;
          nextMessageRecords[copyId] = {
            ...copy,
            readBy: [...(copy.readBy ?? []), {
              userId: reader.id,
              initials: reader.initials,
              gender: reader.gender,
              imageUrl: reader.imageUrl ?? null
            }]
          };
        }
      }
      // Receipt changes preserve message identity/order; no per-message upsert or sort is needed.
      const nextMessagesTable = nextMessageRecords
        ? { ...currentMessagesTable, byId: nextMessageRecords } : currentMessagesTable;
      const clearWholeChannel = wholeChannel && previousUnread > 0;
      if (changedIds.length === 0 && !clearWholeChannel) {
        return currentState;
      }
      changed = true;
      unread = wholeChannel ? 0 : this.normalizeCounter(previousUnread - changedIds.length);
      const unreadDelta = unread - previousUnread;
      const currentUsersTable = currentState[USERS_TABLE_NAME];
      const currentUser = currentUsersTable.byId[normalizedOwnerUserId] ?? null;
      const chatCounterKey = LocalChatThreadMapper.counterKey(existingRecord.channelType);
      const currentChatCounters = currentUser?.activities?.chat ?? {};
      const nextChatCounters = {
        all: this.normalizeCounter((currentChatCounters.all ?? currentUser?.activities?.chats ?? 0) + unreadDelta),
        ...this.channelCounters(currentChatCounters, chatCounterKey, unreadDelta)
      };
      const nextUsersTable = currentUser && unreadDelta !== 0
        ? {
            ...currentUsersTable,
            byId: {
              ...currentUsersTable.byId,
              [normalizedOwnerUserId]: {
                ...currentUser,
                activities: {
                  ...currentUser.activities,
                  chats: this.normalizeCounter((currentUser.activities?.chats ?? 0) + unreadDelta),
                  chat: nextChatCounters
                }
              }
            }
          }
        : currentUsersTable;
      return {
        ...currentState,
        [CHATS_TABLE_NAME]: {
          ...currentTable,
          byId: {
            ...currentTable.byId,
            [recordKey]: {
              ...existingRecord,
              unread,
              revision: this.nextChatRevision(existingRecord.revision)
            }
          }
        },
        [CHAT_MESSAGES_TABLE_NAME]: nextMessagesTable,
        [USERS_TABLE_NAME]: nextUsersTable
      };
    });
    return changed
      ? {
          messageIds: changedIds,
          unread,
          reader,
          readAtIso
        }
      : null;
  }

  protected applyStoredChatCounterDelta(
    table: State[typeof USERS_TABLE_NAME],
    userId: string,
    context: 'event' | 'subEvent' | 'group' | 'service' | 'appSupport' | 'contacts' | 'groupSupport' | 'campaign' | 'cases',
    delta: number
  ): State[typeof USERS_TABLE_NAME] {
    const currentUser = table.byId[userId] ?? null;
    if (!currentUser || delta === 0) {
      return table;
    }
    const currentChat = currentUser.activities?.chat ?? {};
    return {
      ...table,
      byId: {
        ...table.byId,
        [userId]: {
          ...currentUser,
          activities: {
            ...currentUser.activities,
            chats: this.normalizeCounter((currentUser.activities?.chats ?? 0) + delta),
            chat: {
              ...currentChat,
              all: this.normalizeCounter((currentChat.all ?? currentUser.activities?.chats ?? 0) + delta),
              ...this.channelCounters(currentChat, context, delta)
            }
          }
        }
      }
    };
  }

  protected queryUserRecordsForPage(
    userId: string,
    query: ListQuery<ChatFeedFilters>
  ): ChatThreadRecord[] {
    const table = this.memoryDb.read()[CHATS_TABLE_NAME];
    const filter = this.activitiesChatContextFilter(query);
    return table.ids
      .map(id => table.byId[id])
      .filter((record): record is ChatThreadRecord => Boolean(record))
      .filter(record => record.ownerUserId === userId)
      .filter(record => this.matchesChatContextFilter(record, filter))
      .filter(record => this.matchesSupportCaseFilter(record, this.activitiesSupportCaseFilter(query)));
  }

  protected matchesChatContextFilter(
    record: ChatRecord,
    filter: NonNullable<ChatFeedFilters['chatContextFilter']>
  ): boolean {
    if (filter === 'all') return true;
    const context = this.activityChatContextFilterKey(record);
    return Array.isArray(filter) ? filter.includes(context) : context === filter;
  }

  protected activityChatContextFilterKey(
    record: Pick<ChatRecord, 'channelType' | 'serviceContext'>
  ): ContractTypes.ActivitiesChatContextFilter {
    if (record.channelType === 'campaign') return 'campaign';
    if (record.channelType === 'case') return 'cases';
    if (record.channelType === 'contact') return 'contacts';
    if (record.channelType === 'groupSupport') return 'groupSupport';
    if (record.channelType === 'appSupport' || record.channelType === 'supportCase') {
      return 'appSupport';
    }
    if (record.channelType === 'serviceEvent' || record.serviceContext) {
      return 'service';
    }
    if (record.channelType === 'groupSubEvent') {
      return 'group';
    }
    if (record.channelType === 'optionalSubEvent') {
      return 'subEvent';
    }
    if (record.channelType === 'mainEvent') {
      return 'event';
    }
    return 'all';
  }

  protected activitiesSecondaryFilter(query: ListQuery<ChatFeedFilters>): ContractTypes.ActivitiesSecondaryFilter {
    const value = query.filters?.secondaryFilter;
    return value === 'relevant' || value === 'past' ? value : 'recent';
  }

  protected activitiesChatContextFilter(query: ListQuery<ChatFeedFilters>): NonNullable<ChatFeedFilters['chatContextFilter']> {
    const value = query.filters?.chatContextFilter;
    if (Array.isArray(value)) return value;
    return value === 'event' || value === 'subEvent' || value === 'group' || value === 'service' || value === 'appSupport' || value === 'contacts' || value === 'groupSupport' || value === 'campaign' || value === 'cases'
      ? value
      : 'all';
  }

  protected activitiesSupportCaseFilter(query: ListQuery<ChatFeedFilters>): ContractTypes.SupportCaseFilter {
    const value = query.filters?.supportCaseFilter;
    return value === 'pending' || value === 'warned' || value === 'picked' || value === 'solved' || value === 'blocked' ? value : 'all';
  }

  protected matchesSupportCaseFilter(record: ChatRecord, filter: ContractTypes.SupportCaseFilter | undefined): boolean {
    const normalizedFilter = this.normalizeSupportCaseFilter(filter ?? 'all');
    return normalizedFilter === 'all' || record.supportCase?.status === normalizedFilter;
  }

  protected sortChatPageRecords(
    records: readonly ChatThreadRecord[],
    query: ListQuery<ChatFeedFilters>
  ): ChatThreadRecord[] {
    const direction = query.direction === 'asc' ? 1 : -1;
    const sorted = [...records];
    if (this.activitiesSecondaryFilter(query) === 'relevant') {
      return sorted.sort((left, right) =>
        this.chatMetricScore(right) - this.chatMetricScore(left)
        || direction * (
          UiDateUtils.toSortableDate(left.dateIso ?? '') - UiDateUtils.toSortableDate(right.dateIso ?? '')
        )
      );
    }
    return sorted.sort((left, right) =>
      direction * (UiDateUtils.toSortableDate(left.dateIso ?? '') - UiDateUtils.toSortableDate(right.dateIso ?? ''))
    );
  }

  protected chatMetricScore(record: Pick<ChatRecord, 'unread' | 'memberIds'>): number {
    const unread = Math.max(0, Math.trunc(Number(record.unread) || 0));
    const memberCount = new Set(
      (record.memberIds ?? [])
        .map(normalizeChatField)
        .filter(Boolean)
    ).size;
    return unread * 10 + memberCount;
  }

  protected normalizeCounter(value: unknown): number {
    const count = Number(value);
    return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  }

  protected nextChatRevision(value: unknown): number {
    const current = Math.max(1, Math.trunc(Number(value) || 1));
    return Math.max(Date.now(), current + 1);
  }

  protected withAppendTimeline(
    message: ContractTypes.ChatMessageDto,
    chat: ChatThreadRecord,
    messagesTable: State[typeof CHAT_MESSAGES_TABLE_NAME]
  ): ContractTypes.ChatMessageDto {
    const latestRecord = this.latestChatMessageRecord(messagesTable, chat);
    const latestMs = latestRecord ? UiDateUtils.toSortableDate(latestRecord.sentAtIso) : Number.NaN;
    const messageMs = UiDateUtils.toSortableDate(message.sentAtIso ?? '');
    if (!Number.isFinite(latestMs) || (Number.isFinite(messageMs) && messageMs > latestMs)) {
      return message;
    }

    const sentAt = new Date(latestMs + 60 * 1000);
    return {
      ...message,
      sentAtIso: UiDateUtils.toIsoDateTime(sentAt),
      time: sentAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    };
  }

  protected findChatRecordKey(
    table: State[typeof CHATS_TABLE_NAME],
    ownerUserId: string,
    chatId: string,
    ownerId: string,
    channelType: string
  ): string | null {
    const normalizedOwnerUserId = normalizeChatField(ownerUserId);
    const normalizedChatId = normalizeChatField(chatId);
    const normalizedOwnerId = normalizeChatField(ownerId);
    const normalizedChannelType = normalizeChatField(channelType);
    if (normalizedOwnerUserId && normalizedOwnerId) {
      const ownerMatch = table.ids.find(id => {
        const record = table.byId[id];
        return record?.ownerUserId === normalizedOwnerUserId
          && normalizeChatField(record.ownerId) === normalizedOwnerId
          && (!normalizedChannelType || normalizeChatField(record.channelType) === normalizedChannelType);
      });
      if (ownerMatch) {
        return ownerMatch;
      }
    }
    if (normalizedOwnerUserId && normalizedChatId) {
      const key = LocalChatThreadMapper.buildRecordKey(normalizedOwnerUserId, normalizedChatId);
      if (table.byId[key]) {
        return key;
      }
    }
    return null;
  }

  protected readAvatarForUser(userId: string): ContractTypes.ChatReadAvatar {
    const normalizedUserId = normalizeChatField(userId);
    const user = normalizedUserId ? this.memoryDb.read()[USERS_TABLE_NAME].byId[normalizedUserId] ?? null : null;
    const label = user?.name?.trim() || normalizedUserId || 'You';
    return {
      id: normalizedUserId,
      initials: user?.initials?.trim() || AppUtils.initialsFromText(label),
      gender: user?.gender ?? 'man',
      imageUrl: AppUtils.firstImageUrl(user?.images)
    };
  }

  protected resolvePageStartIndex(query: ListQuery<ChatFeedFilters>, pageSize: number): number {
    const cursorIndex = Number(query.cursor);
    if (Number.isFinite(cursorIndex)) {
      return Math.max(0, Math.trunc(cursorIndex));
    }
    return Math.max(0, Math.trunc(Number(query.page) || 0)) * pageSize;
  }

  protected resolveMessagePageStartIndex(query: ListQuery, pageSize: number): number {
    const cursorIndex = Number(query.cursor);
    if (Number.isFinite(cursorIndex)) {
      return Math.max(0, Math.trunc(cursorIndex));
    }
    return Math.max(0, Math.trunc(Number(query.page) || 0)) * pageSize;
  }

  protected findMessageRecord(
    table: State[typeof CHAT_MESSAGES_TABLE_NAME],
    chat: ChatThreadRecord,
    messageId: string
  ): ChatMessageRecord | null {
    const recordId = this.messageMapper.recordKey(chat.ownerUserId, chat.id, messageId);
    return table.byId[recordId] ?? null;
  }

  protected latestChatMessageRecord(
    table: State[typeof CHAT_MESSAGES_TABLE_NAME],
    chat: ChatThreadRecord
  ): ChatMessageRecord | null {
    const chatKey = this.messageMapper.chatKey(chat.ownerUserId, chat.id);
    const ids = table.idsByChatKey[chatKey] ?? [];
    const latestId = ids[ids.length - 1] ?? '';
    return latestId ? table.byId[latestId] ?? null : null;
  }

  protected matchesDateRange(record: ChatRecord, rangeStartMs: number, rangeEndMs: number): boolean {
    const dateMs = UiDateUtils.toSortableDate(record.dateIso ?? '');
    return dateMs >= rangeStartMs && dateMs <= rangeEndMs;
  }

  protected parseRangeDateMs(value: string | null | undefined, fallback: number): number {
    const text = normalizeChatField(value);
    if (!text) {
      return fallback;
    }
    const dateMs = UiDateUtils.toSortableDate(text);
    return Number.isFinite(dateMs) ? dateMs : fallback;
  }

  protected isSupportCaseRecord(record: ChatRecord): boolean {
    return record.channelType === 'supportCase'
      || normalizeChatField(record.id).startsWith('c-support-admin-')
      || Boolean(record.supportCase);
  }

  protected cloneSupportCase<T extends ContractTypes.ChatSupportCase | null | undefined>(supportCase: T): T {
    return supportCase
      ? {
          ...supportCase,
          assignee: supportCase.assignee ? { ...supportCase.assignee } : supportCase.assignee
        } as T
      : supportCase;
  }

  protected normalizeSupportCaseFilter(filter: ContractTypes.SupportCaseFilter): ContractTypes.SupportCaseFilter {
    return filter === 'pending' || filter === 'warned' || filter === 'picked' || filter === 'solved' || filter === 'blocked'
      ? filter
      : 'all';
  }


  protected applyMessageMutation(
    message: ContractTypes.ChatMessageDto,
    mutation: ContractTypes.ChatMessageMutation,
    actor: {
      actorId: string;
      actorName: string;
      actorInitials: string;
      actorGender: 'woman' | 'man';
      nowIso: string;
    }
  ): ContractTypes.ChatMessageDto {
    if (mutation.deleted === true) {
      return {
        ...message,
        text: '',
        deletedAtIso: actor.nowIso,
        deletedByUserId: actor.actorId,
        deletedByName: actor.actorName,
        editedAtIso: null,
        pinnedAtIso: null,
        pinnedByUserId: null,
        replyTo: null,
        attachments: [],
        reactions: [],
        readBy: []
      };
    }
    if (typeof mutation.text === 'string') {
      const nextText = mutation.text.trim();
      if (nextText && message.mine && !message.deletedAtIso) {
        return {
          ...message,
          text: nextText,
          editedAtIso: actor.nowIso
        };
      }
    }
    if (typeof mutation.pinned === 'boolean') {
      return {
        ...message,
        pinnedAtIso: mutation.pinned ? actor.nowIso : null,
        pinnedByUserId: mutation.pinned ? actor.actorId : null
      };
    }
    if (Object.prototype.hasOwnProperty.call(mutation, 'reactionEmoji')) {
      const emoji = normalizeChatField(mutation.reactionEmoji);
      const withoutMine = (message.reactions ?? []).filter(reaction => reaction.userId !== actor.actorId);
      return {
        ...message,
        reactions: emoji
          ? [
              ...withoutMine,
              {
                emoji,
                userId: actor.actorId,
                userName: actor.actorName,
                userInitials: actor.actorInitials,
                userGender: actor.actorGender,
                reactedAtIso: actor.nowIso
              }
            ]
          : withoutMine
      };
    }
    if (mutation.attachments) {
      return {
        ...message,
        attachments: this.messageMapper.updateAttachments(message.attachments ?? [], mutation.attachments, actor.actorId)
      };
    }
    return message;
  }

  protected deletedMessageSummary(message: ContractTypes.ChatMessageDto): string {
    return message.deletedAtIso ? `${message.deletedByName || message.sender} deleted a message` : '';
  }

}

@Injectable({providedIn:'root'})
export class LocalChatsRepository extends ChatHistory<AppMemorySchema> {
 protected readonly memoryDb = inject(LocalMemoryDb);
 protected readonly contacts = inject(LocalContactsRepository);
 queryChatItemById(userId:string,chatId:string,includeArchived = false):ChatThreadRecord|null {
  const record = this.storedChat(userId, chatId, includeArchived);
  return record ? this.visibleChat(record) : null;
 }
 private storedChat(userId: string, chatId: string, includeArchived = false): ChatThreadRecord | null {
  const record = this.memoryDb.read().chats.byId[LocalChatThreadMapper.buildRecordKey(userId.trim(), chatId.trim())];
  return record && !this.isHiddenChat(record, includeArchived) ? record : null;
 }
 protected resolveChatRecord(chat:ChatRecord,_options:{createServiceChat?:boolean}={}):ChatThreadRecord|null {
  const owner=(chat as Partial<ChatThreadRecord>).ownerUserId?.trim();
  return owner ? this.storedChat(owner, chat.id) : null;
 }
 protected isSetupRequiredDemoProfile(userId:string):boolean { return this.memoryDb.read().users.byId[userId]?.profileStatus === 'onboarding'; }

protected isDemoAdminUser(userId: string): boolean {
    return this.memoryDb.read().users.byId[userId]?.admin === true;
  }

protected resolveDemoAdminActor(ownerUserId: string): { id: string; name: string; initials: string } {
    const profile = this.memoryDb.read().users.byId[ownerUserId];
    if (profile?.admin) return { id: profile.id, name: profile.name, initials: profile.initials };
    throw new Error('Administrator required.');
  }
}
