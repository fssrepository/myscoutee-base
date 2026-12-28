import { Injectable, inject } from '@platform/runtime';
import { AppUtils } from '../../../../base/app-utils';
import { LocalMemoryDb } from '../../../../common/app.db';
import type { AppMemorySchema, LocalDatabase } from '../../../common/memory.schema';
import { CONTACTS_TABLE_NAME, type ContactChatAccessRecord, type ContactsMemorySchema } from '../../entity/accounts/profile.entity';
import type { ChatRequestDetails, ContactChatAccessSnapshot, ContactChatAccess, ContactChatAccessAction, StoredContact } from '../../../../contracts/accounts/contact.interface';
import { CHAT_REQUEST_MESSAGE_MAX_LENGTH, contactBucket } from '../../../../contracts/accounts/contact.interface';
import { USERS_TABLE_NAME, personalBlockBetween, type UsersMemorySchema, type UserRecord } from '../../entity/accounts/user.entity';
import { LocalChatMessageMapper } from '../../mappers/chat/chat-message.mapper';
import { CHAT_MESSAGES_TABLE_NAME, CHATS_TABLE_NAME, type ChatsMemorySchema } from '../../entity/chat/chat.entity';
import { LocalChatThreadMapper } from '../../mappers/chat/chat-thread.mapper';
import { LocalNotificationsRepository } from '../notifications/notifications.repository';

export abstract class ContactChatAccessRepository<State extends ContactsMemorySchema & UsersMemorySchema & ChatsMemorySchema> {
  protected abstract readonly memoryDb: LocalDatabase<State>;
  protected abstract readonly notifications: Pick<LocalNotificationsRepository, 'append' | 'refreshCounts'>;

  refreshNotificationCounts(actor: string, target: string): void {
    this.notifications.refreshCounts(actor, target);
  }

  async flushToIndexedDb(): Promise<void> {
    await this.memoryDb.flushToIndexedDb();
  }

  private availablePeer(owner: UserRecord, peer: UserRecord): boolean {
    return !!owner && !!peer && owner.id !== peer.id && !peer.deletedAtIso && peer.profileStatus !== 'deleted'
      && (owner.workspaceGroupId ?? '') === (peer.workspaceGroupId ?? '') && !personalBlockBetween(owner, peer);
  }

  queryChatAccess(actor: string): ContactChatAccess[] {
    const state = this.memoryDb.read();
    const owner = state[USERS_TABLE_NAME].byId[actor];
    const now = Date.now();
    return Object.values(state[CONTACTS_TABLE_NAME].chatAccessById ?? {})
      .filter(value => !value.eventId || (value.status === 'pending' && value.rightUserId === actor
        && (!value.expiresAtIso || Date.parse(value.expiresAtIso) > now)))
      .filter(value => value.status !== 'archived' && (value.leftUserId === actor || value.rightUserId === actor))
      .filter(value => {
        const peer = state[USERS_TABLE_NAME].byId[value.leftUserId === actor ? value.rightUserId : value.leftUserId];
        return this.availablePeer(owner, peer);
      })
      .map(value => this.chatAccessDto(value, actor))
      .sort((a, b) => b.requestedAtIso.localeCompare(a.requestedAtIso) || a.id.localeCompare(b.id));
  }

  inviteChatMembers(actor: string, room: string, userIds: readonly string[], message?: string) {
    const ids = [...new Set(userIds.map(id => id.trim()).filter(Boolean))];
    if (!room || ids.length < 2) throw new Error('Contact unavailable.');
    const groupChatId = `c-group-${actor}-${room}`;
    this.requestRoomMembers(actor, groupChatId, ids, message);
    const row = this.memoryDb.read()[CHATS_TABLE_NAME].byId[LocalChatThreadMapper.buildRecordKey(actor, groupChatId)];
    return { invitedUserIds: ids, chat: LocalChatThreadMapper.toDto(row) };
  }

  requestRoomMembers(actor: string, groupChatId: string, ids: readonly string[], message?: string): void {
    const state = this.memoryDb.read();
    const users = state[USERS_TABLE_NAME].byId;
    const room = state[CHATS_TABLE_NAME].byId[LocalChatThreadMapper.buildRecordKey(actor, groupChatId)];
    const members = [...(room?.memberIds ?? []), ...ids];
    if (ids.length > 100 || ids.some(id => !this.availablePeer(users[actor], users[id])
        || members.some(member => users[member] && personalBlockBetween(users[member], users[id])))) {
      throw new Error('Contact unavailable.');
    }
    for (const id of ids) this.changeChatAccess(actor, id, 'request', undefined, { groupChatId, message });
  }

  changeChatAccess(actor: string, target: string, action: Exclude<ContactChatAccessAction, 'block' | 'unblock'>, version?: number,
                   details?: ChatRequestDetails): ContactChatAccess & Pick<ContactChatAccessSnapshot, 'chat'> {
    const state = this.memoryDb.read();
    const owner = state[USERS_TABLE_NAME].byId[actor], peer = state[USERS_TABLE_NAME].byId[target];
    if (!this.availablePeer(owner, peer)) throw new Error('Contact unavailable.');
    const groupChatId = details?.groupChatId;
    const pair = this.pairId(actor, target);
    const id = groupChatId ? `${groupChatId}:${pair}` : pair;
    const current = state[CONTACTS_TABLE_NAME].chatAccessById?.[id];
    const now = new Date().toISOString();
    let next: ContactChatAccessRecord;
    if (action === 'request') {
      if (current && current.status !== 'rejected' && current.status !== 'archived') return this.chatAccessResult(current, actor);
      const [leftUserId, rightUserId] = [actor, target].sort(AppUtils.compareCodeUnits);
      const message = details?.message?.trim();
      if (message && message.length > CHAT_REQUEST_MESSAGE_MAX_LENGTH) throw new Error('Message too long.');
      next = { id, leftUserId, rightUserId, groupChatId, message: message || undefined, requestedBy: actor, status: 'pending', requestedAtIso: now, decidedAtIso: null,
        version: (current?.version ?? -1) + 1 };
    } else {
      if (!current || current.requestedBy === actor) throw new Error('Only the recipient can decide.');
      const status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : null;
      if (!status) throw new Error('Unknown chat access action.');
      if (current.status === status) return this.chatAccessResult(current, actor);
      if (current.status !== 'pending' || current.version !== version) throw new Error('The request has changed.');
      if (status === 'approved') {
        const key = LocalChatThreadMapper.buildRecordKey(current.requestedBy, LocalChatThreadMapper.contactRoomId(current));
        const room = state[CHATS_TABLE_NAME].byId[key];
        const users = state[USERS_TABLE_NAME].byId;
        if (room?.memberIds.some(id => users[id] && personalBlockBetween(owner, users[id]))) {
          throw new Error('Contact unavailable.');
        }
      }
      next = { ...current, status, decidedAtIso: now, version: current.version + 1 };
    }
    const counterOwner = next.requestedBy === actor ? target : actor;
    const pendingDelta = Number(contactBucket(next, counterOwner) === 'requests')
      - Number(contactBucket(current, counterOwner) === 'requests');
    let chat: ContactChatAccessSnapshot['chat'];
    this.memoryDb.write(snapshot => {
      const recipient = snapshot[USERS_TABLE_NAME].byId[counterOwner];
      let chats = snapshot[CHATS_TABLE_NAME];
      let messages = snapshot[CHAT_MESSAGES_TABLE_NAME];
      if (contactBucket(next, actor) === 'chats') {
        const room = LocalChatThreadMapper.ensureContactChat(chats, snapshot[USERS_TABLE_NAME], next);
        const firstRequest = next.status === 'pending' && room.table !== chats;
        chats = room.table;
        chat = LocalChatThreadMapper.toDto(chats.byId[LocalChatThreadMapper.buildRecordKey(actor, room.id)]);
        if (firstRequest && next.message) {
          const sender = snapshot[USERS_TABLE_NAME].byId[actor];
          const opening = LocalChatMessageMapper.toRecord(actor, room.id, {
            id: room.id + '-request', sender: sender.name, senderAvatar: { id: actor, initials: sender.initials, gender: sender.gender },
            text: next.message, time: now.slice(11, 16), sentAtIso: now, mine: true, readBy: []
          });
          messages = LocalChatMessageMapper.upsertMessageRecord(messages, opening);
        } else if (next.status === 'approved') {
          messages = LocalChatMessageMapper.copyHistory(messages, next.requestedBy, actor, room.id);
        }
      }
      if (next.status !== 'approved') {
        chats = LocalChatThreadMapper.updatePendingMember(chats, LocalChatThreadMapper.contactRoomId(next), counterOwner, next.status === 'pending');
      }
      return { ...snapshot,
        [CHATS_TABLE_NAME]: chats,
        [CHAT_MESSAGES_TABLE_NAME]: messages,
        [CONTACTS_TABLE_NAME]: { ...snapshot[CONTACTS_TABLE_NAME],
          chatAccessById: { ...snapshot[CONTACTS_TABLE_NAME].chatAccessById, [id]: next } },
        [USERS_TABLE_NAME]: { ...snapshot[USERS_TABLE_NAME], byId: { ...snapshot[USERS_TABLE_NAME].byId,
          [counterOwner]: { ...recipient, activities: { ...recipient.activities,
            contactRequestsPending: Math.max(0, (recipient.activities.contactRequestsPending ?? 0) + pendingDelta) } } } }
      };
    });
    const kind = 'contact-chat-' + (next.status === 'pending' ? 'requested' : next.status);
    this.notifications.append([{ id: `${kind}:${id}:${next.version}`, recipientUserId: target, kind, category: 'chat',
      title: 'MyScoutee', message: `notification.kind.${kind}.message`, createdAtIso: now, senderUserId: actor,
      senderName: owner.name, senderAvatarUrl: AppUtils.firstImageUrl(owner.images), sourceType: 'contact', sourceId: id,
      actionPath: '/game', payload: { notification_message_key: `notification.kind.${kind}.message`, contactUserId: actor }, revision: 1 }]);
    return { ...this.chatAccessDto(next, actor), chat };
  }

  private chatAccessResult(value: ContactChatAccessRecord, actor: string) {
    const id = LocalChatThreadMapper.contactRoomId(value);
    const row = this.memoryDb.read()[CHATS_TABLE_NAME].byId[LocalChatThreadMapper.buildRecordKey(actor, id)];
    return { ...this.chatAccessDto(value, actor), chat: row ? LocalChatThreadMapper.toDto(row) : undefined };
  }

  private chatAccessDto(value: ContactChatAccessRecord, actor: string): ContactChatAccess {
    const peerId = value.leftUserId === actor ? value.rightUserId : value.leftUserId;
    const peer = this.memoryDb.read()[USERS_TABLE_NAME].byId[peerId];
    return { id: value.id, ...(value.eventId ? { eventId: value.eventId } : {}), groupChatId: value.groupChatId, message: value.message, requestedBy: value.requestedBy, status: value.status,
      requestedAtIso: value.requestedAtIso, decidedAtIso: value.decidedAtIso, version: value.version,
      contact: { id: peerId, userId: peerId, name: peer.name, initials: peer.initials, gender: peer.gender,
        city: peer.city, avatarUrl: AppUtils.firstImageUrl(peer.images), headline: '', methods: [],
        createdAtIso: value.requestedAtIso, updatedAtIso: value.decidedAtIso ?? value.requestedAtIso } };
  }

  ensureApprovedChat(first: string, second: string): string {
    const state = this.memoryDb.read();
    const access = state[CONTACTS_TABLE_NAME].chatAccessById?.[this.pairId(first, second)];
    if (access?.status !== 'approved' || !this.availablePeer(state[USERS_TABLE_NAME].byId[first], state[USERS_TABLE_NAME].byId[second])) throw new Error('Direct chat access requires approval.');
    const { table, id } = LocalChatThreadMapper.ensureContactChat(state[CHATS_TABLE_NAME], state[USERS_TABLE_NAME], access);
    if (table !== state[CHATS_TABLE_NAME]) this.memoryDb.write(snapshot => ({ ...snapshot, [CHATS_TABLE_NAME]: table }));
    return id;
  }

  isChatApproved(first: string, second: string): boolean {
    const state = this.memoryDb.read();
    const record = state[CONTACTS_TABLE_NAME].chatAccessById?.[this.pairId(first, second)];
    return record?.status === 'approved' && this.availablePeer(state[USERS_TABLE_NAME].byId[first], state[USERS_TABLE_NAME].byId[second]);
  }

  protected pairId(first: string, second: string): string {
    const [left, right] = [first, second].sort(AppUtils.compareCodeUnits);
    return `${left.length}:${left}${right}`;
  }
}

@Injectable({ providedIn: 'root' })
export class LocalContactsRepository extends ContactChatAccessRepository<AppMemorySchema> {
  protected readonly memoryDb = inject(LocalMemoryDb);
  protected readonly notifications = inject(LocalNotificationsRepository);

  queryContactRecordsByUser(_userId: string): StoredContact[] {
    return [];
  }
}
