import { Injectable, inject } from '@platform/runtime';
import type { ListQuery } from '@fssrepository/myscoutee-components';
import type * as ContractTypes from '../../../contracts';
import type { ChatDTO, ChatFeedFilters } from '../../../contracts/chat/chat.interface';
import type { ChatCallRequest } from '../../../contracts/chat/chat-call.interface';
import type { HttpChatsService } from '../../../http/services/chat/chats.service';
import { ROUTE_ADAPTERS } from '../../application-services';
import { BaseRouteModeService } from '../platform/base-route-mode.service';
import { RouteDelayService } from '../platform/route-delay.service';

type ChatOperations = Pick<HttpChatsService,
  'leaveChat' | 'queryChatById' | 'queryChatMessagesPage' | 'sendChatMessage' | 'sendChatMessageWithAttachments' |
  'updateChatMessage' | 'watchChatEvents' | 'sendChatTyping' | 'sendChatCall' | 'markChatRead'>;

export abstract class ChatTransport extends BaseRouteModeService {
  protected static readonly CHAT_ROUTE = '/activities/chats';
  protected readonly routeDelay = inject(RouteDelayService);
  protected abstract get chatsService(): ChatOperations;

  queryChatMessagesPage(chat: ChatDTO, query: ListQuery): Promise<ContractTypes.ChatMessagesPageResultDTO> {
    return this.routeDelay.withRequestTimeout(
      ChatTransport.CHAT_ROUTE, this.chatsService.queryChatMessagesPage(chat, query)
    );
  }

  leaveChat(chatId: string) {
    return this.chatsService.leaveChat(chatId);
  }

  async queryChatById(chatId: string): Promise<ChatDTO | null> {
    return this.chatsService.queryChatById(chatId);
  }

  async sendChatMessage(chat: ChatDTO, text: string, clientId?: string): Promise<ContractTypes.ChatMessageDto | null> {
    return this.chatsService.sendChatMessage(chat, text, clientId);
  }

  async sendChatMessageWithAttachments(
    chat: ChatDTO,
    text: string,
    attachments: readonly ContractTypes.ChatMessageAttachment[],
    clientId?: string,
    replyTo?: ContractTypes.ChatMessageDto['replyTo']
  ): Promise<ContractTypes.ChatMessageDto | null> {
    return this.chatsService.sendChatMessageWithAttachments(chat, text, attachments, clientId, replyTo);
  }

  async updateChatMessage(
    chat: ChatDTO,
    messageId: string,
    mutation: ContractTypes.ChatMessageMutation
  ): Promise<ContractTypes.ChatMessageDto | null> {
    return this.chatsService.updateChatMessage(chat, messageId, mutation);
  }

  async watchChatEvents(
    chat: ChatDTO,
    onEvent: (event: ContractTypes.ChatLiveEvent) => void
  ): Promise<() => void> {
    return this.chatsService.watchChatEvents(chat, onEvent);
  }

  async sendChatTyping(chat: ChatDTO, typing: boolean): Promise<void> {
    return this.chatsService.sendChatTyping(chat, typing);
  }

  chatCallsSupported(): boolean {
    return !this.isLocalRouteEnabled(ChatTransport.CHAT_ROUTE);
  }

  async sendChatCall(chat: ChatDTO, request: ChatCallRequest): Promise<void> {
    return this.chatsService.sendChatCall(chat, request);
  }

  async markChatRead(chat: ChatDTO, messageIds: readonly string[]): Promise<ContractTypes.ChatReadReceipt | null> {
    return this.chatsService.markChatRead(chat, messageIds);
  }
}

@Injectable({ providedIn: 'root' })
export class ChatsService extends ChatTransport {
  private readonly adapters = inject(ROUTE_ADAPTERS);
  private readonly local = this.adapters.reference('LocalChatsService');
  private readonly http = this.adapters.reference('HttpChatsService');

  protected get chatsService() {
    return this.resolveRouteService(ChatsService.CHAT_ROUTE, this.local, this.http);
  }

  queryActivitiesChatPage(userId: string, query: ListQuery<ChatFeedFilters>, signal?: AbortSignal) {
    return this.chatsService.queryActivitiesChatPage(userId, query, signal);
  }
}
