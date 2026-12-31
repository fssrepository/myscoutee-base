import { chatCounters } from '../../../../common/chat-counters';
import type { ChatCallRequest } from '../../../../contracts/chat/chat-call.interface';
import { Injectable, inject } from '@platform/runtime';
import { UiDateUtils, type ListQuery } from '@fssrepository/myscoutee-components';
import { AppUtils } from '../../../../base/app-utils';
import { LocalChatsRepository } from '../../repositories/chat/chats.repository';
import { LocalUsersRepository } from '../../repositories/accounts/users.repository';
import { LocalNotificationsRepository } from '../../repositories/notifications/notifications.repository';
import { LocalChatThreadMapper } from '../../mappers/chat/chat-thread.mapper';
import { UserProfileStore } from '../../../../../ui/context/stores/profile/user-profile.store';
import type { ChatThreadRecord } from '../../entity/chat/chat.entity';
import type {
  ChatDTO,
  ChatMemberSummaryDto,
  ChatMessageDto,
  ChatMessageAttachment,
  ChatMessageMutation,
  ChatLiveEvent,
  ChatFeedFilters,
  ChatReadReceipt
} from '../../../../contracts';
import { LocalRouteDelayService } from '../platform/route-delay.service';
import type { UserDto } from '../../../../contracts/accounts/user.interface';

export abstract class LocalConversation extends LocalRouteDelayService {
  protected abstract readonly chatsRepository: Pick<LocalChatsRepository,
    'markChatRead' | 'updateChatMessage' | 'flushToIndexedDb'>;
  protected abstract readonly notifications: Pick<LocalNotificationsRepository, 'markUnreadBySource'>;

  abstract sendChatMessageWithAttachments(
    chat: ChatDTO, text: string, attachments: readonly ChatMessageAttachment[],
    clientId?: string, replyTo?: ChatMessageDto['replyTo']
  ): Promise<ChatMessageDto | null>;

  protected populateChatMembers(
    chat: ChatDTO, users: Pick<LocalUsersRepository, 'queryUserById'>
  ): void {
    const seen = new Set<string>();
    const members: ChatMemberSummaryDto[] = [];
    for (const memberId of chat.memberIds) {
      const id = memberId?.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const user = users.queryUserById(id);
      if (!user) continue;
      const name = user.name?.trim() || id;
      const gender = user.gender?.trim().toLowerCase();
      members.push({
        id, name, initials: user.initials?.trim() || AppUtils.initialsFromText(name),
        gender: gender === 'woman' || gender === 'system' ? gender : 'man',
        imageUrl: AppUtils.firstImageUrl(user.images)
      });
    }
    chat.members = members;
  }

  protected outgoingMessage(
    user: Pick<UserDto, 'name' | 'initials' | 'gender' | 'images'>, actor: string, text: string,
    attachments: readonly ChatMessageAttachment[], clientId?: string, replyTo?: ChatMessageDto['replyTo']
  ): ChatMessageDto {
    const sentAt = new Date();
    return {
      id: clientId ?? crypto.randomUUID(), clientId, sender: user.name,
      senderAvatar: { id: actor, initials: user.initials, gender: user.gender, imageUrl: user.images?.[0] ?? null },
      text, time: sentAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
      sentAtIso: UiDateUtils.toIsoDateTime(sentAt), mine: true, readBy: [],
      attachments: attachments.map(attachment => ({ ...attachment })), replyTo: replyTo ? { ...replyTo } : null
    };
  }

  protected normalizeMutation(mutation: ChatMessageMutation): ChatMessageMutation {
    return typeof mutation.text === 'string'
      ? { ...mutation, text: AppUtils.convertAsciiEmojis(mutation.text.trim()) }
      : mutation;
  }

  protected async saveMutation(record: ChatThreadRecord, messageId: string, mutation: ChatMessageMutation) {
    const saved = this.chatsRepository.updateChatMessage(record, messageId, mutation);
    await this.chatsRepository.flushToIndexedDb();
    return saved;
  }

  protected async markReadInRepository(
    chat: ChatDTO, ownerUserId: string, messageIds: readonly string[], wholeChannel = false, chatId = chat.id
  ): Promise<ChatReadReceipt | null> {
    const update = this.chatsRepository.markChatRead(chat, ownerUserId, messageIds, wholeChannel);
    if (!update) {
      return null;
    }
    this.notifications.markUnreadBySource(ownerUserId, 'chat-message', 'chat', chatId, wholeChannel ? undefined : update.messageIds);
    await this.chatsRepository.flushToIndexedDb();
    return {
      userId: update.reader.id,
      userInitials: update.reader.initials,
      userGender: update.reader.gender,
      userImageUrl: update.reader.imageUrl ?? null,
      messageIds: update.messageIds,
      readAtIso: update.readAtIso,
      unread: update.unread
    };
  }

  async sendChatTyping(_chat: ChatDTO, _typing: boolean): Promise<void> {
    return;
  }

  async sendChatCall(_chat: ChatDTO, _request: ChatCallRequest): Promise<void> {
    throw new Error('Calls require a backend-connected chat session.');
  }

  async watchChatEvents(
    _chat: ChatDTO,
    _onEvent: (event: ChatLiveEvent) => void
  ): Promise<() => void> {
    return () => {};
  }

  async sendChatMessage(chat: ChatDTO, text: string, clientId?: string): Promise<ChatMessageDto | null> {
    return this.sendChatMessageWithAttachments(chat, text, [], clientId);
  }
}

@Injectable({providedIn:'root'})
export class LocalChatsService extends LocalConversation {
 protected readonly chatsRepository=inject(LocalChatsRepository);
 private readonly users=inject(LocalUsersRepository);
 protected readonly notifications=inject(LocalNotificationsRepository);
 private readonly profiles=inject(UserProfileStore);
 private async ready():Promise<string> {
  const actor=this.profiles.activeUserId();
  await this.waitForRouteDelay('/activities/chats');
  if(!actor || actor!==this.profiles.activeUserId()) throw new Error('Chat session changed');
  return actor;
 }
 async queryActivitiesChatPage(userId:string,query:ListQuery<ChatFeedFilters>,signal?:AbortSignal) {
  const actor=await this.ready();signal?.throwIfAborted();
  if(userId!==actor) throw new Error('Chat session changed');
  const page = LocalChatThreadMapper.toDtoPage(this.chatsRepository.queryActivitiesChatPage(actor, query));
  for (const chat of page.items) this.populateChatMembers(chat, this.users);
  return page;
 }
 async leaveChat(chatId: string) {
  const actor = await this.ready();
  const activities = this.chatsRepository.leaveChat(actor, chatId);
  await this.chatsRepository.flushToIndexedDb();
  return { chats: activities.chats ?? 0, chatCounters: chatCounters(activities.chat) };
 }
 async queryChatById(chatId:string):Promise<ChatDTO|null> {
  const actor=await this.ready(), record=this.chatsRepository.queryChatItemById(actor,chatId);
  if (!record) return null;
  const chat = LocalChatThreadMapper.toDto(record);
  this.populateChatMembers(chat, this.users);
  return chat;
 }
 async queryChatMessagesPage(chat:ChatDTO,query:ListQuery) {
  const actor=await this.ready(),record=this.chatsRepository.queryChatItemById(actor,chat.id,true);
  if(!record) throw new Error('Chat unavailable');
  const page=this.chatsRepository.queryChatMessagesPage(record,query);
  if(record.archivedAtIso) return {...page,readReceipt:null,notificationUnread:this.notifications.unreadCount(actor)};
  const unread=page.items.filter(message=>!message.mine&&!message.readBy.some(reader=>reader.id===actor)).map(message=>message.id);
  const readReceipt=await this.markReadInRepository(record,actor,unread,!query.cursor&&query.page===0);
  return {...page,readReceipt,notificationUnread:this.notifications.unreadCount(actor)};
 }

 async sendChatMessageWithAttachments(chat:ChatDTO,text:string,attachments:readonly ChatMessageAttachment[],clientId?:string,replyTo?:ChatMessageDto['replyTo']):Promise<ChatMessageDto|null> {
  const actor=await this.ready(), record=this.chatsRepository.queryChatItemById(actor,chat.id), user=this.users.queryUserById(actor);
  if(!record||!user) throw new Error('Chat unavailable');
  const normalized=AppUtils.convertAsciiEmojis(text.trim());
  if(!normalized&&!attachments.length) return null;
  const saved = this.chatsRepository.appendChatMessage(record,
    this.outgoingMessage(user, actor, normalized, attachments, clientId, replyTo));
  await this.chatsRepository.flushToIndexedDb();return saved;
 }
 async updateChatMessage(chat:ChatDTO,messageId:string,mutation:ChatMessageMutation):Promise<ChatMessageDto|null> {
  const actor=await this.ready(),record=this.chatsRepository.queryChatItemById(actor,chat.id);
  if(!record) throw new Error('Chat unavailable');
  return this.saveMutation(record, messageId, this.normalizeMutation(mutation));
 }
 async markChatRead(chat:ChatDTO,messageIds:readonly string[]):Promise<ChatReadReceipt|null> {
  const actor=await this.ready(),record=this.chatsRepository.queryChatItemById(actor,chat.id);
  if(!record) throw new Error('Chat unavailable');
  return this.markReadInRepository(record,actor,messageIds);
 }
}
