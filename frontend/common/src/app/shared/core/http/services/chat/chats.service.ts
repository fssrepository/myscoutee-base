import { configuredApiBaseUrl } from '../../../../../../environments/api-base-url';
import { chatCounters } from '../../../common/chat-counters';
import { requestWithAbort } from '../../request-lifecycle';
import { UiDateUtils, type ListQuery } from '@fssrepository/myscoutee-components';
import {
  HttpClient,
  HttpParams
} from '@platform/http';
import {
  Injectable,
  inject
} from '@platform/runtime';

import {
  environment
} from '../../../../../../environments/environment';
import type * as ContractTypes from '../../../contracts';
import {
  AppUtils
} from '../../../base/app-utils';
import type {
  ActivitiesChatPageResultDTO,
  ChatDTO,
  ChatHeaderSyncResponseDTO,
  ChatMemberSummaryDto,
  ChatMessagesPageResultDTO,
} from '../../../contracts/chat/chat.interface';
import { RANDOM_ROOM_WELCOME_MESSAGE } from '../../../contracts/chat/chat.interface';
import type { ChatCallEvent, ChatCallRequest } from '../../../contracts/chat/chat-call.interface';

import type { ChatFeedFilters } from '../../../contracts';
import {
  SessionService
} from '../../../base/services/accounts/session.service';


import { ACTIVE_PROFILE } from '../../../base/application-services';

export interface HttpChatDto {
  id: string;
  avatar: string;
  title: string;
  lastMessage: string;
  lastSenderId: string;
  memberIds: string[];
  members?: ChatMemberSummaryDto[] | null;
  unread: number;
  dateIso?: string;
  contextStartAtIso?: string | null;
  contextEndAtIso?: string | null;
  channelType?: ContractTypes.ChatChannelType;
  contactGroup?: boolean;
  invitedByUserId?: string;
  serviceContext?: 'event' | 'asset' | 'notification' | 'campaign' | 'case';
  caseOfferId?: string | null;
  ownerId?: string;
  eventId?: string;
  subEventId?: string;
  groupId?: string;
  ownerStatus?: ('A' | 'DR' | 'T' | 'UR' | 'B' | 'D' | 'I') | null;
  revision?: number | null;
  distanceKm?: number;
  distanceMetersExact?: number;
  supportCase?: {
    status?: ContractTypes.SupportCaseStatus | string | null;
    assignee?: {
      userId?: string | null;
      name?: string | null;
      initials?: string | null;
    } | null;
    updatedAtIso?: string | null;
  } | null;
}

interface HttpChatSenderAvatarDto {
  id?: string | null;
  initials?: string | null;
  gender?: string | null;
  imageUrl?: string | null;
  avatarUrl?: string | null;
  url?: string | null;
}

export interface HttpChatMessageDto {
  id?: string | null;
  clientId?: string | null;
  senderHidden?: boolean;
  senderId?: string | null;
  senderName?: string | null;
  senderInitials?: string | null;
  senderGender?: string | null;
  senderImageUrl?: string | null;
  sender?: string | null;
  senderAvatar?: HttpChatSenderAvatarDto | null;
  text?: string | null;
  time?: string | null;
  sentAtIso?: string | null;
  mine?: boolean;
  readBy?: Array<{
    id: string;
    initials: string;
    gender: ContractTypes.ChatUserGender;
    imageUrl?: string | null;
  }>;
  deletedAtIso?: string | null;
  deletedByUserId?: string | null;
  deletedByName?: string | null;
  editedAtIso?: string | null;
  pinnedAtIso?: string | null;
  pinnedByUserId?: string | null;
  replyTo?: HttpChatMessageReplyDto | null;
  reactions?: HttpChatMessageReactionDto[] | null;
  attachments?: HttpChatMessageAttachmentDto[] | null;
}

interface HttpChatMessageReplyDto {
  id: string;
  sender: string;
  text: string;
}

interface HttpChatMessageReactionDto {
  emoji: string;
  userId: string;
  userName: string;
  userInitials: string;
  userGender: ContractTypes.ChatUserGender;
  reactedAtIso: string;
}

export interface HttpChatMessageAttachmentDto {
  id: string;
  type: ContractTypes.ChatMessageAttachmentType;
  title: string;
  entityId?: string | null;
  ownerUserId?: string | null;
  status?: ContractTypes.ChatMessageAttachment['status'];
  unavailableReason?: string | null;
  subtitle?: string | null;
  description?: string | null;
  url?: string | null;
  previewUrl?: string | null;
  mimeType?: string | null;
  sizeBytes?: number | null;
}

interface HttpChatSocketRequestDto {
  type: 'message' | 'typing' | 'read' | 'edit' | 'delete' | 'pin' | 'reaction' | 'attachments';
  messageId?: string;
  clientId?: string;
  text?: string;
  attachments?: HttpChatMessageAttachmentDto[];
  replyTo?: HttpChatMessageReplyDto | null;
  pinned?: boolean;
  emoji?: string;
  typing?: boolean;
  messageIds?: string[];
}

interface HttpChatTypingDto {
  userId: string;
  userName: string;
  userInitials: string;
  userGender: ContractTypes.ChatUserGender;
  typing: boolean;
}

interface HttpChatReadReceiptDto {
  userId: string;
  userInitials: string;
  userGender: ContractTypes.ChatUserGender;
  userImageUrl?: string | null;
  messageIds: string[];
  readAtIso: string;
  unread?: number | null;
}

interface HttpChatMessagesPageResponseDto {
  items?: HttpChatMessageDto[] | null;
  total?: number | null;
  nextCursor?: string | null;
  read?: HttpChatReadReceiptDto | null;
  notificationUnread?: number | null;
}

interface HttpChatSocketEventDto {
  type: 'message' | 'ack' | 'typing' | 'read' | 'error' | 'call';
  chatId: string;
  message?: HttpChatMessageDto | null;
  typing?: HttpChatTypingDto | null;
  read?: HttpChatReadReceiptDto | null;
  messageId?: string | null;
  clientId?: string | null;
  error?: string | null;
  kind?: ChatCallEvent['kind'];
}

@Injectable({
  providedIn: 'root'
})
export class HttpChatsService {
  private static readonly SOCKET_RECONNECT_BASE_DELAY_MS = 750;
  private static readonly SOCKET_RECONNECT_MAX_DELAY_MS = 8000;
  private static readonly SOCKET_MESSAGE_ACK_TIMEOUT_MS = 3000;

  protected readonly http = inject(HttpClient);
  private readonly userProfileStore = inject(ACTIVE_PROFILE);
  private readonly sessionService = inject(SessionService);
  protected readonly apiBaseUrl = configuredApiBaseUrl(environment.apiBaseUrl);
  private socket: WebSocket | null = null;
  private socketChatId: string | null = null;
  private socketPromise: Promise<WebSocket | null> | null = null;
  private readonly socketListeners = new Set<(event: ContractTypes.ChatLiveEvent) => void>();
  private socketGeneration = 0;
  private readonly pendingSocketMessageIds = new Set<string>();
  private readonly pendingSocketMessageTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingSocketAckResolvers = new Map<
    string,
    {
      resolve: (message: ContractTypes.ChatMessageDto | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly pendingSocketUpdateResolvers = new Map<
    string,
    {
      resolve: (message: ContractTypes.ChatMessageDto | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly pendingSocketReadResolvers = new Map<
    string,
    {
      chatId: string;
      messageIds: ReadonlySet<string>;
      resolve: (read: ContractTypes.ChatReadReceipt | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private socketReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private socketReconnectAttempt = 0;
  private shouldEmitReconnectEvent = false;
  private socketMessageSequence = 0;

  async ensureContactChat(targetUserId: string): Promise<ChatDTO> {
    return this.contactChatCommand('contact', { targetUserId });
  }

  async addContactChatMembers(chatId: string, userIds: readonly string[]): Promise<ChatDTO> {
    return this.contactChatCommand(`${encodeURIComponent(chatId)}/members`, { userIds });
  }

  private async contactChatCommand(path: string, body: object): Promise<ChatDTO> {
    const userId = this.activeUserId();
    const response = await this.http.post<HttpChatDto>(`${this.apiBaseUrl}/activities/chats/${path}`, body,
      { params: this.withUserId(new HttpParams(), userId) }).toPromise();
    if (!response) throw new Error('Chat unavailable');
    return this.cloneChatDTO(this.mapChatDTO(response, userId));
  }

  async leaveChat(chatId: string) {
    const response = await this.http.post<Pick<ChatHeaderSyncResponseDTO, 'chats' | 'chatCounters'>>(
      `${this.apiBaseUrl}/activities/chats/${encodeURIComponent(chatId)}/leave`, {},
      { params: this.withUserId(new HttpParams(), this.activeUserId()) }
    ).toPromise();
    if (!response) throw new Error('Chat unavailable');
    return { chats: response.chats, chatCounters: this.normalizeChatCounters(response.chatCounters) };
  }

  async queryChatById(chatId: string): Promise<ChatDTO | null> {
    const normalizedChatId = this.normalizeHttpText(chatId);
    const userId = this.activeUserId();
    if (!normalizedChatId || !userId) {
      return null;
    }
    const response = await this.http
      .get<HttpChatDto | null>(
        `${this.apiBaseUrl}/activities/chats/by-id/${encodeURIComponent(normalizedChatId)}`,
        { params: this.withUserId(new HttpParams(), userId) }
      )
      .toPromise();
    return response ? this.cloneChatDTO(this.mapChatDTO(response, userId)) : null;
  }

  async queryActivitiesChatPage(
    userId: string,
    query: ListQuery<ChatFeedFilters>,
    signal?: AbortSignal
  ): Promise<ActivitiesChatPageResultDTO> {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) {
      return {
        items: [],
        total: 0,
        nextCursor: null
      };
    }

    let params = new HttpParams()
      .set('userId', normalizedUserId)
      .set('limit', String(Math.max(1, Math.trunc(query.pageSize || 10))))
      .set('sort', query.sort ?? 'date');
    if (query.direction) {
      params = params.set('sortDirection', query.direction);
    }
    params = params.set('secondaryFilter', this.activitiesSecondaryFilter(query));
    const chatContextFilter = this.activitiesChatContextFilter(query);
    if (chatContextFilter !== 'all') {
      params = params.set('contextFilter', chatContextFilter);
    }
    if (query.cursor) {
      params = params.set('cursor', query.cursor);
    }
    if (query.rangeStart) {
      params = params.set('rangeStartIso', query.rangeStart);
    }
    if (query.rangeEnd) {
      params = params.set('rangeEndIso', query.rangeEnd);
    }
    if (query.filters?.adminServiceOnly === true) {
      params = params.set('adminServiceOnly', 'true');
    }
    const supportCaseFilter = this.activitiesSupportCaseFilter(query);
    if (supportCaseFilter !== 'all') {
      params = params.set('supportCaseFilter', supportCaseFilter);
    }

    try {
      const response = await requestWithAbort(
        this.http.get<{
          items?: HttpChatDto[] | null;
          total?: number | null;
          nextCursor?: string | null;
          chats?: number | null;
          chatCounters?: ContractTypes.UserChatCountersDto | null;
        } | null>(`${this.apiBaseUrl}/activities/chats/page`, { params }),
        signal
      );

      const page = {
        items: this.deduplicateChatDTOs(
          Array.isArray(response?.items)
            ? response.items.map(item => this.mapChatDTO(item, normalizedUserId))
            : []
        ),
        total: Number.isFinite(response?.total) ? Math.max(0, Math.trunc(Number(response?.total))) : 0,
        nextCursor: typeof response?.nextCursor === 'string' && response.nextCursor.trim().length > 0
          ? response.nextCursor.trim()
          : null,
        chats: Math.max(0, Math.trunc(Number(response?.chats) || 0)),
        chatCounters: this.normalizeChatCounters(response?.chatCounters)
      };
      return this.toActivitiesChatPageDTO(page);
    } catch (error) {
      if (this.isAbortError(error)) {
        throw error;
      }
      return { items: [], total: 0, nextCursor: null };
    }
  }

  async syncChatHeader(
    chatId: string,
    knownRevision: number,
    signal?: AbortSignal
  ): Promise<ChatHeaderSyncResponseDTO> {
    const normalizedChatId = this.normalizeHttpText(chatId);
    if (!normalizedChatId) {
      return {
        revision: 1,
        changed: false,
        ownerStatus: null,
        unread: 0,
        lastMessage: '',
        lastSenderId: null,
        dateIso: null,
        chats: 0,
        chatCounters: this.normalizeChatCounters(null)
      };
    }
    const params = this.activeUserParams().set(
      'knownRevision',
      `${Math.max(1, Math.trunc(Number(knownRevision) || 1))}`
    );
    const response = await requestWithAbort(
      this.http.get<ChatHeaderSyncResponseDTO>(
        `${this.apiBaseUrl}/activities/chats/${encodeURIComponent(normalizedChatId)}/header-sync`,
        { params }
      ),
      signal
    );
    return {
      revision: Math.max(1, Math.trunc(Number(response?.revision) || 1)),
      changed: response?.changed === true,
      ownerStatus: response?.ownerStatus ?? null,
      unread: Math.max(0, Math.trunc(Number(response?.unread) || 0)),
      lastMessage: `${response?.lastMessage ?? ''}`,
      lastSenderId: this.normalizeHttpText(response?.lastSenderId) || null,
      dateIso: this.normalizeHttpText(response?.dateIso) || null,
      chats: Math.max(0, Math.trunc(Number(response?.chats) || 0)),
      chatCounters: this.normalizeChatCounters(response?.chatCounters)
    };
  }

  async queryChatMessagesPage(
    chat: ChatDTO,
    query: ListQuery
  ): Promise<ChatMessagesPageResultDTO> {
    const pageSize = Math.max(1, Math.trunc(Number(query.pageSize) || 10));
    let params = this.activeUserParams()
      .set('limit', String(pageSize));
    if (query.cursor) {
      params = params.set('cursor', query.cursor);
    }
    const targetMessageId = `${(query.filters as { targetMessageId?: string } | undefined)?.targetMessageId ?? ''}`.trim();
    if (targetMessageId) params = params.set('targetMessageId', targetMessageId);

    const response = await this.http
      .get<HttpChatMessagesPageResponseDto | HttpChatMessageDto[] | null>(
        `${this.apiBaseUrl}/activities/chats/${encodeURIComponent(chat.id)}/messages`,
        { params }
      )
      .toPromise();

    if (Array.isArray(response)) {
      const messages = response.map((message, index) => this.mapChatMessage(message, chat.id, index));
      return this.buildChatMessagesPage(
        messages,
        query
      );
    }

    const messages = Array.isArray(response?.items)
      ? response.items.map((message, index) => this.mapChatMessage(message, chat.id, index))
      : [];
    const readReceipt = this.mapChatReadReceipt(response?.read ?? null);
    return {
      items: this.sortChatMessagesForThread(messages),
      total: Number.isFinite(response?.total)
        ? Math.max(0, Math.trunc(Number(response?.total)))
        : messages.length,
      nextCursor: typeof response?.nextCursor === 'string' && response.nextCursor.trim().length > 0
        ? response.nextCursor.trim()
        : null,
      readReceipt,
      notificationUnread: Number.isFinite(response?.notificationUnread)
        ? Math.max(0, Math.trunc(Number(response?.notificationUnread)))
        : null
    };
  }

  async sendChatMessage(chat: ChatDTO, text: string, clientId?: string): Promise<ContractTypes.ChatMessageDto | null> {
    return this.sendChatMessageWithAttachments(chat, text, [], clientId);
  }

  async sendChatMessageWithAttachments(
    chat: ChatDTO,
    text: string,
    attachments: readonly ContractTypes.ChatMessageAttachment[] = [],
    clientId?: string,
    replyTo?: ContractTypes.ChatMessageDto['replyTo']
  ): Promise<ContractTypes.ChatMessageDto | null> {
    const trimmedText = AppUtils.convertAsciiEmojis(text.trim());
    if (!trimmedText && attachments.length === 0) {
      return null;
    }

    const normalizedChatId = this.normalizeHttpText(chat.id);
    if (!normalizedChatId) {
      return null;
    }

    const outboundClientId = this.normalizeHttpText(clientId) || this.buildSocketClientMessageId(normalizedChatId);
    this.trackPendingSocketMessage(outboundClientId);

    try {
      const socket = await this.ensureSocket(chat);
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        this.clearPendingSocketMessage(outboundClientId);
        this.closeSocketIfIdle();
        return null;
      }

      const payload: HttpChatSocketRequestDto = {
        type: 'message',
        clientId: outboundClientId,
        text: trimmedText,
        attachments: attachments.map(attachment => this.toHttpChatAttachment(attachment)),
        replyTo: this.toHttpChatReply(replyTo)
      };
      socket.send(JSON.stringify(payload));
      return this.waitForSocketMessageAck(outboundClientId);
    } catch {
      this.clearPendingSocketMessage(outboundClientId);
      this.resolvePendingSocketAck(outboundClientId, null);
      this.closeSocketIfIdle();
      return null;
    }
  }

  async sendChatTyping(chat: ChatDTO, typing: boolean): Promise<void> {
    const socket = await this.ensureSocket(chat);
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return;
    }
    const payload: HttpChatSocketRequestDto = {
      type: 'typing',
      typing
    };
    socket.send(JSON.stringify(payload));
  }

  async markChatRead(chat: ChatDTO, messageIds: readonly string[]): Promise<ContractTypes.ChatReadReceipt | null> {
    const normalizedIds = messageIds
      .map(messageId => this.normalizeHttpText(messageId))
      .filter(messageId => messageId.length > 0);
    if (normalizedIds.length === 0) {
      return null;
    }
    const socket = await this.ensureSocket(chat);
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return null;
    }
    const payload: HttpChatSocketRequestDto = {
      type: 'read',
      messageIds: normalizedIds
    };
    const pendingRead = this.waitForSocketRead(chat.id, normalizedIds);
    socket.send(JSON.stringify(payload));
    return pendingRead;
  }

  async updateChatMessage(
    chat: ChatDTO,
    messageId: string,
    mutation: ContractTypes.ChatMessageMutation
  ): Promise<ContractTypes.ChatMessageDto | null> {
    const normalizedChatId = this.normalizeHttpText(chat.id);
    const normalizedMessageId = this.normalizeHttpText(messageId);
    if (!normalizedChatId || !normalizedMessageId) {
      return null;
    }
    let action = '';
    const payload: HttpChatSocketRequestDto = {
      type: 'message',
      messageId: normalizedMessageId
    };
    if (typeof mutation.text === 'string') {
      action = 'edit';
      payload.text = AppUtils.convertAsciiEmojis(mutation.text.trim());
    } else if (mutation.deleted === true) {
      action = 'delete';
    } else if (typeof mutation.pinned === 'boolean') {
      action = 'pin';
      payload.pinned = mutation.pinned;
    } else if (Object.prototype.hasOwnProperty.call(mutation, 'reactionEmoji')) {
      action = 'reaction';
      payload.emoji = mutation.reactionEmoji ?? '';
    } else if (mutation.attachments) {
      action = 'attachments';
      payload.attachments = mutation.attachments.map(attachment => this.toHttpChatAttachment(attachment));
    }
    if (!action) {
      return null;
    }
    payload.type = action as HttpChatSocketRequestDto['type'];

    try {
      const socket = await this.ensureSocket(chat);
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        return null;
      }
      const pendingUpdate = this.waitForSocketMessageUpdate(normalizedMessageId);
      socket.send(JSON.stringify(payload));
      const updatedMessage = await pendingUpdate;
      return updatedMessage;
    } catch {
      this.resolvePendingSocketUpdate(normalizedMessageId, null);
      return null;
    }
  }

  async watchChatEvents(
    chat: ChatDTO,
    onEvent: (event: ContractTypes.ChatLiveEvent) => void
  ): Promise<() => void> {
    const normalizedChatId = this.normalizeHttpText(chat.id);
    if (!normalizedChatId) {
      return () => {};
    }

    this.socketListeners.add(onEvent);
    const socket = await this.ensureSocket(chat);
    if (!socket && this.socketListeners.has(onEvent) && this.socketChatId === normalizedChatId) {
      this.scheduleSocketReconnect(normalizedChatId);
    }

    return () => {
      this.socketListeners.delete(onEvent);
      if (this.socketListeners.size === 0) {
        this.closeSocketIfIdle();
      }
    };
  }

  async watchChatMessages(
    chat: ChatDTO,
    onMessage: (message: ContractTypes.ChatMessageDto) => void
  ): Promise<() => void> {
    return this.watchChatEvents(chat, event => {
      if (event.type === 'message') {
        onMessage(event.message);
      }
    });
  }

  async sendChatCall(chat: ChatDTO, call: ChatCallRequest): Promise<void> {
    const socket = await this.ensureSocket(chat);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Chat call signaling is unavailable.');
    socket.send(JSON.stringify({ type: 'call', call }));
  }

  protected mapChatDTO(item: HttpChatDto, ownerUserId: string): ChatDTO {
    const distanceKm = Number.isFinite(Number(item.distanceKm))
      ? Math.max(0, Number(item.distanceKm))
      : undefined;
    const distanceMetersExact = Number.isFinite(Number(item.distanceMetersExact))
      ? Math.max(0, Math.trunc(Number(item.distanceMetersExact)))
      : Number.isFinite(distanceKm)
        ? Math.max(0, Math.round(Number(distanceKm) * 1000))
        : undefined;
    return {
      id: this.normalizeHttpText(item.id),
      avatar: this.normalizeHttpText(item.avatar),
      title: this.normalizeHttpText(item.title),
      lastMessage: this.normalizeHttpText(item.lastMessage),
      lastSenderId: this.normalizeHttpText(item.lastSenderId),
      memberIds: this.cloneMemberIds(item.memberIds),
      members: this.resolveChatMembers(item.members, item.memberIds),
      unread: Math.max(0, Math.trunc(Number(item.unread) || 0)),
      dateIso: item.dateIso,
      contextStartAtIso: this.normalizeHttpText(item.contextStartAtIso) || null,
      contextEndAtIso: this.normalizeHttpText(item.contextEndAtIso) || null,
      channelType: item.channelType,
      contactGroup: item.contactGroup,
      invitedByUserId: item.invitedByUserId,
      serviceContext: item.serviceContext,
      ownerId: this.normalizeHttpText(item.ownerId) || undefined,
      caseOfferId: this.normalizeHttpText(item.caseOfferId) || undefined,
      eventId: this.normalizeHttpText(item.eventId) || undefined,
      subEventId: this.normalizeHttpText(item.subEventId) || undefined,
      groupId: this.normalizeHttpText(item.groupId) || undefined,
      ownerStatus: item.ownerStatus ?? null,
      revision: Math.max(1, Math.trunc(Number(item.revision) || 1)),
      distanceKm,
      distanceMetersExact,
      supportCase: this.mapSupportCase(item.supportCase),
      ownerUserId,
    };
  }

  protected cloneChatDTO(item: ChatDTO): ChatDTO {
    return {
      ...item,
      memberIds: this.cloneMemberIds(item.memberIds),
      members: this.cloneChatMembers(item.members),
      supportCase: this.cloneSupportCase(item.supportCase),
    };
  }

  private mapSupportCase(supportCase: HttpChatDto['supportCase']): ContractTypes.ChatSupportCase | null {
    const status = this.normalizeSupportCaseStatus(supportCase?.status);
    if (!status) {
      return null;
    }
    const assigneeUserId = this.normalizeHttpText(supportCase?.assignee?.userId);
    return {
      status,
      assignee: assigneeUserId
        ? {
            userId: assigneeUserId,
            name: this.normalizeHttpText(supportCase?.assignee?.name),
            initials: this.normalizeHttpText(supportCase?.assignee?.initials)
          }
        : null,
      updatedAtIso: this.normalizeHttpText(supportCase?.updatedAtIso) || null
    };
  }

  private cloneSupportCase<T extends ContractTypes.ChatSupportCase | null | undefined>(supportCase: T): T {
    return supportCase
      ? {
          ...supportCase,
          assignee: supportCase.assignee ? { ...supportCase.assignee } : supportCase.assignee
        } as T
      : supportCase;
  }

  private deduplicateChatDTOs(items: readonly ChatDTO[]): ChatDTO[] {
    const uniqueById = new Map<string, ChatDTO>();
    for (const item of items) {
      const chatId = this.normalizeHttpText(item?.id);
      if (!chatId) {
        continue;
      }
      if (!uniqueById.has(chatId)) {
        uniqueById.set(chatId, item);
      }
    }
    return [...uniqueById.values()];
  }

  private buildChatMessagesPage(
    messages: readonly ContractTypes.ChatMessageDto[],
    query: ListQuery
  ): ChatMessagesPageResultDTO {
    const sorted = this.sortChatMessagesForThread(messages);
    const pageSize = Math.max(1, Math.trunc(Number(query.pageSize) || 10));
    const startIndex = this.resolveChatMessagesPageStartIndex(query, pageSize);
    const endIndex = Math.min(sorted.length, startIndex + pageSize);
    return {
      items: sorted.slice(startIndex, endIndex),
      total: sorted.length,
      nextCursor: endIndex < sorted.length ? String(endIndex) : null
    };
  }

  private resolveChatMessagesPageStartIndex(query: ListQuery, pageSize: number): number {
    const cursorIndex = Number(query.cursor);
    if (Number.isFinite(cursorIndex)) {
      return Math.max(0, Math.trunc(cursorIndex));
    }
    return Math.max(0, Math.trunc(Number(query.page) || 0)) * pageSize;
  }

  private sortChatMessagesForThread(
    messages: readonly ContractTypes.ChatMessageDto[]
  ): ContractTypes.ChatMessageDto[] {
    return [...messages].sort((left, right) =>
      UiDateUtils.toSortableDate(right.sentAtIso) - UiDateUtils.toSortableDate(left.sentAtIso)
      || right.id.localeCompare(left.id)
    );
  }

  private toActivitiesChatPageDTO(page: {
    items: readonly ChatDTO[];
    total: number;
    nextCursor?: string | null;
    chats: number;
    chatCounters: ContractTypes.UserChatCountersDto;
  }): ActivitiesChatPageResultDTO {
    return {
      items: page.items.map(item => this.cloneChatDTO(item)),
      total: Math.max(0, Math.trunc(Number(page.total) || 0)),
      nextCursor: page.nextCursor ?? null,
      ...(Number.isFinite(page.chats) ? { chats: Math.max(0, Math.trunc(Number(page.chats))) } : {}),
      chatCounters: page.chatCounters
    };
  }

  protected normalizeChatCounters(
    counters: ContractTypes.UserChatCountersDto | null | undefined
  ): ContractTypes.UserChatCountersDto {
    return chatCounters(counters);
  }

  private resolveChatMembers(
    members: readonly ChatMemberSummaryDto[] | null | undefined,
    memberIds: readonly string[] | null | undefined
  ): ChatMemberSummaryDto[] {
    const explicitMembers = this.cloneChatMembers(members);
    if (explicitMembers.length > 0) {
      return explicitMembers;
    }
    return (memberIds ?? [])
      .map(memberId => this.normalizeHttpText(memberId))
      .filter((memberId, index, source) => memberId.length > 0 && source.indexOf(memberId) === index)
      .flatMap(memberId => {
        const user = this.userProfileStore.getUserProfile(memberId);
        if (!user || user.id !== memberId) {
          return [];
        }
        const label = this.normalizeHttpText(user.name) || memberId;
        return [{
          id: memberId,
          name: label,
          initials: this.normalizeHttpText(user.initials) || AppUtils.initialsFromText(label),
          gender: this.normalizeHttpGender(user.gender),
          imageUrl: AppUtils.firstImageUrl(user.images)
        }];
      });
  }

  private cloneMemberIds(ids: readonly string[] | null | undefined): string[] {
    return [...(ids ?? [])];
  }

  private cloneChatMembers(members: readonly ChatMemberSummaryDto[] | null | undefined): ChatMemberSummaryDto[] {
    return (members ?? []).map(member => ({
      ...member,
      name: this.normalizeHttpText(member.name) || null,
      imageUrl: this.normalizeHttpText(member.imageUrl) || null
    }));
  }

  private activitiesChatContextFilter(query: ListQuery<ChatFeedFilters>): string {
    const value = query.filters?.chatContextFilter;
    if (Array.isArray(value)) return value.join(',');
    return value === 'event' || value === 'subEvent' || value === 'group' || value === 'service' || value === 'appSupport' || value === 'contacts' || value === 'groupSupport' || value === 'campaign' || value === 'cases'
      ? value
      : 'all';
  }

  private activitiesSecondaryFilter(query: ListQuery<ChatFeedFilters>): ContractTypes.ActivitiesSecondaryFilter {
    const value = query.filters?.secondaryFilter;
    return value === 'relevant' || value === 'past' ? value : 'recent';
  }

  private activitiesSupportCaseFilter(query: ListQuery<ChatFeedFilters>): ContractTypes.SupportCaseFilter {
    const value = query.filters?.supportCaseFilter;
    return value === 'pending' || value === 'warned' || value === 'picked' || value === 'solved' || value === 'blocked' ? value : 'all';
  }

  protected mapChatMessage(
    message: HttpChatMessageDto,
    chatId = '',
    _fallbackIndex: number | null = null
  ): ContractTypes.ChatMessageDto {
    const senderAvatar = message.senderAvatar ?? null;
    const systemRandomRoomWelcome = this.isRandomRoomWelcomeMessage(message);
    const systemTournamentRoomWelcome = this.isTournamentRoomWelcomeMessage(message);
    const systemRoomWelcome = systemRandomRoomWelcome || systemTournamentRoomWelcome;
    const senderId = this.normalizeHttpText(message.senderId) || this.normalizeHttpText(senderAvatar?.id);
    const senderName = systemRoomWelcome
      ? 'MyScoutee System'
      : this.normalizeHttpText(message.senderName) || this.normalizeHttpText(message.sender) || senderId || 'User';
    const senderInitials = this.normalizeHttpText(message.senderInitials)
      || this.normalizeHttpText(senderAvatar?.initials)
      || AppUtils.initialsFromText(senderName);
    const senderGender = systemRoomWelcome
      ? 'system'
      : this.normalizeHttpGender(message.senderGender ?? senderAvatar?.gender);
    const senderImageUrl = systemRoomWelcome
      ? null
      : this.normalizeHttpMediaUrl(message.senderImageUrl, 'small')
        ?? this.resolveHttpChatAvatarImageUrl(senderId, senderAvatar);
    const text = systemRandomRoomWelcome
      ? RANDOM_ROOM_WELCOME_MESSAGE
      : this.normalizeHttpText(message.text);
    const sentAtIso = this.normalizeHttpText(message.sentAtIso) || new Date().toISOString();
    const sentAt = new Date(sentAtIso);
    const activeUserId = this.activeUserId();
    const deleted = typeof message.deletedAtIso === 'string' && message.deletedAtIso.trim().length > 0;
    const id = this.resolveHttpChatMessageId(message, {
      chatId,
      senderId,
      sentAtIso,
      text
    });
    return {
      id,
      clientId: this.normalizeHttpText(message.clientId) || undefined,
      sender: message.senderHidden ? '' : senderName,
      senderAvatar: message.senderHidden ? { id: '', initials: '', gender: 'deleted' } : {
        id: senderId,
        initials: senderInitials,
        gender: senderGender,
        imageUrl: senderImageUrl
      },
      text: deleted ? '' : text,
      time: Number.isNaN(sentAt.getTime())
        ? this.normalizeHttpText(message.time)
        : sentAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
      sentAtIso,
      mine: message.mine === true || (!!activeUserId && senderId === activeUserId),
      readBy: deleted ? [] : (message.readBy ?? [])
        .filter(reader => this.normalizeHttpText(reader.id) !== senderId)
        .map(reader => ({
          id: this.normalizeHttpText(reader.id),
          initials: this.normalizeHttpText(reader.initials),
          gender: this.normalizeHttpGender(reader.gender),
          imageUrl: this.normalizeHttpMediaUrl(reader.imageUrl, 'small')
            ?? this.resolveHttpChatAvatarImageUrl(this.normalizeHttpText(reader.id), null)
        })),
      deletedAtIso: message.deletedAtIso ?? null,
      deletedByUserId: message.deletedByUserId ?? null,
      deletedByName: message.deletedByName ?? null,
      editedAtIso: deleted ? null : message.editedAtIso ?? null,
      pinnedAtIso: deleted ? null : message.pinnedAtIso ?? null,
      pinnedByUserId: deleted ? null : message.pinnedByUserId ?? null,
      replyTo: deleted ? null : message.replyTo ? { ...message.replyTo } : null,
      reactions: deleted ? [] : (message.reactions ?? []).map(reaction => ({
        ...reaction,
        userGender: this.normalizeHttpGender(reaction.userGender)
      })),
      attachments: deleted ? [] : (message.attachments ?? []).map(attachment => this.mapChatAttachment(attachment))
    } satisfies ContractTypes.ChatMessageDto;
  }

  private resolveHttpChatMessageId(
    message: HttpChatMessageDto,
    context: {
      chatId: string;
      senderId: string;
      sentAtIso: string;
      text: string;
    }
  ): string {
    const id = this.normalizeHttpText(message.id);
    if (id) {
      return id;
    }
    const clientId = this.normalizeHttpText(message.clientId);
    if (clientId) {
      return `client:${clientId}`;
    }
    const attachmentKey = (message.attachments ?? [])
      .map(attachment => [
        this.normalizeHttpText(attachment.id),
        this.normalizeHttpText(attachment.type),
        this.normalizeHttpText(attachment.title)
      ].join(':'))
      .join(',');
    const seed = [
      this.normalizeHttpText(context.chatId),
      context.senderId,
      context.sentAtIso,
      context.text,
      attachmentKey
    ].join('|');
    return `http-message:${AppUtils.hashText(seed)}`;
  }

  protected normalizeHttpText(value: unknown): string {
    return `${value ?? ''}`.trim();
  }

  private normalizeHttpGender(value: unknown): ContractTypes.ChatUserGender {
    const normalized = this.normalizeHttpText(value).toLowerCase();
    if (normalized === 'system') {
      return 'system';
    }
    if (normalized === 'deleted' || normalized === 'du') {
      return 'deleted';
    }
    return normalized === 'woman' || normalized.startsWith('w') || normalized.startsWith('f')
      ? 'woman'
      : 'man';
  }

  private isRandomRoomWelcomeMessage(message: HttpChatMessageDto): boolean {
    return this.normalizeHttpText(message.id) === 'system:random-room-welcome'
      || this.normalizeHttpText(message.clientId) === 'random-room-welcome';
  }

  private isTournamentRoomWelcomeMessage(message: HttpChatMessageDto): boolean {
    return this.normalizeHttpText(message.id) === 'system:tournament-room-welcome'
      || this.normalizeHttpText(message.clientId) === 'tournament-room-welcome';
  }

  private normalizeSupportCaseStatus(value: unknown): ContractTypes.SupportCaseStatus | null {
    const normalized = this.normalizeHttpText(value).toLowerCase();
    return normalized === 'pending' || normalized === 'warned' || normalized === 'picked' || normalized === 'solved' || normalized === 'blocked'
      ? normalized
      : null;
  }

  private resolveHttpChatAvatarImageUrl(
    userId: string,
    avatar: HttpChatSenderAvatarDto | null
  ): string | null {
    void userId;
    return this.normalizeHttpMediaUrl(avatar?.imageUrl ?? avatar?.avatarUrl ?? avatar?.url, 'small');
  }

  protected normalizeHttpMediaUrl(value: unknown, variant?: 'small' | 'medium' | 'large'): string | null {
    const url = this.normalizeHttpText(value);
    if (!url) {
      return null;
    }
    let resolvedUrl: string;
    if (/^(?:https?:|data:|blob:|indexeddb:)/i.test(url) || url.startsWith('/api/')) {
      resolvedUrl = url;
    } else {
      const baseUrl = AppUtils.trimEndCharacters(this.apiBaseUrl, "/");
      if (url.startsWith('/media/')) {
        resolvedUrl = `${baseUrl}${url}`;
      } else if (url.startsWith('media/')) {
        resolvedUrl = `${baseUrl}/${url}`;
      } else {
        resolvedUrl = url;
      }
    }
    return variant ? AppUtils.mediaImageVariantUrl(resolvedUrl, variant) : resolvedUrl;
  }

  private toHttpChatReply(replyTo: ContractTypes.ChatMessageDto['replyTo']): HttpChatMessageReplyDto | null {
    if (!replyTo) {
      return null;
    }
    const id = this.normalizeHttpText(replyTo.id);
    if (!id) {
      return null;
    }
    return {
      id,
      sender: this.normalizeHttpText(replyTo.sender),
      text: this.normalizeHttpText(replyTo.text)
    };
  }

  protected mapChatAttachment(attachment: HttpChatMessageAttachmentDto): ContractTypes.ChatMessageAttachment {
    return {
      id: this.normalizeHttpText(attachment.id),
      type: attachment.type,
      title: this.normalizeHttpText(attachment.title),
      entityId: typeof attachment.entityId === 'string' ? attachment.entityId.trim() : null,
      ownerUserId: typeof attachment.ownerUserId === 'string' ? attachment.ownerUserId.trim() : null,
      status: this.normalizeAttachmentStatus(attachment.status),
      unavailableReason: typeof attachment.unavailableReason === 'string' ? attachment.unavailableReason.trim() : null,
      subtitle: typeof attachment.subtitle === 'string' ? attachment.subtitle.trim() : null,
      description: typeof attachment.description === 'string' ? attachment.description.trim() : null,
      url: this.normalizeHttpMediaUrl(attachment.url),
      previewUrl: this.normalizeHttpMediaUrl(attachment.previewUrl, 'medium'),
      mimeType: typeof attachment.mimeType === 'string' ? attachment.mimeType.trim() : null,
      sizeBytes: Number.isFinite(Number(attachment.sizeBytes)) ? Math.max(0, Math.trunc(Number(attachment.sizeBytes))) : null
    };
  }

  private mapChatReadReceipt(read: HttpChatReadReceiptDto | null | undefined): ContractTypes.ChatReadReceipt | null {
    const userId = this.normalizeHttpText(read?.userId);
    if (!userId) {
      return null;
    }
    return {
      userId,
      userInitials: this.normalizeHttpText(read?.userInitials),
      userGender: this.normalizeHttpGender(read?.userGender),
      userImageUrl: this.normalizeHttpMediaUrl(read?.userImageUrl, 'small'),
      messageIds: (read?.messageIds ?? [])
        .map(messageId => this.normalizeHttpText(messageId))
        .filter(Boolean),
      readAtIso: this.normalizeHttpText(read?.readAtIso) || UiDateUtils.toIsoDateTime(new Date()),
      unread: read?.unread === undefined || read.unread === null
        ? null
        : Math.max(0, Math.trunc(Number(read.unread) || 0))
    };
  }

  protected toHttpChatAttachment(attachment: ContractTypes.ChatMessageAttachment): HttpChatMessageAttachmentDto {
    return {
      id: this.normalizeHttpText(attachment.id),
      type: attachment.type,
      title: this.normalizeHttpText(attachment.title),
      entityId: attachment.entityId ?? null,
      ownerUserId: attachment.ownerUserId ?? null,
      status: attachment.status ?? null,
      unavailableReason: attachment.unavailableReason ?? null,
      subtitle: attachment.subtitle ?? null,
      description: attachment.description ?? null,
      url: attachment.url ?? null,
      previewUrl: attachment.previewUrl ?? null,
      mimeType: attachment.mimeType ?? null,
      sizeBytes: Number.isFinite(Number(attachment.sizeBytes)) ? Math.max(0, Math.trunc(Number(attachment.sizeBytes))) : null
    };
  }

  private normalizeAttachmentStatus(value: unknown): ContractTypes.ChatMessageAttachment['status'] {
    const normalized = this.normalizeHttpText(value).toLowerCase();
    if (normalized === 'available' || normalized === 'unavailable') {
      return normalized;
    }
    return null;
  }

  private mapSocketEvent(
    payload: HttpChatMessageDto | HttpChatSocketEventDto,
    fallbackChatId: string
  ): ContractTypes.ChatLiveEvent | null {
    if (this.isHttpChatMessagePayload(payload)) {
      return {
        type: 'message',
        chatId: fallbackChatId,
        message: this.mapChatMessage(payload, fallbackChatId)
      };
    }

    const type = payload.type ?? 'message';
    const chatId = `${payload.chatId ?? fallbackChatId}`.trim() || fallbackChatId;
    if (type === 'call' && payload.kind) {
      return { type: 'call', chatId, call: payload as unknown as ChatCallEvent };
    }
    if (type === 'ack') {
      return {
        type: 'ack',
        chatId,
        message: payload.message ? this.mapChatMessage(payload.message, chatId) : undefined,
        messageId: `${payload.messageId ?? payload.message?.id ?? ''}`.trim() || undefined,
        clientId: `${payload.clientId ?? payload.message?.clientId ?? ''}`.trim() || undefined
      };
    }
    if (type === 'typing' && payload.typing) {
      return {
        type: 'typing',
        chatId,
        typing: {
          userId: this.normalizeHttpText(payload.typing.userId),
          userName: this.normalizeHttpText(payload.typing.userName),
          userInitials: this.normalizeHttpText(payload.typing.userInitials),
          userGender: this.normalizeHttpGender(payload.typing.userGender),
          typing: payload.typing.typing === true
        }
      };
    }
    if (type === 'read' && payload.read) {
      return {
        type: 'read',
        chatId,
        read: {
          userId: this.normalizeHttpText(payload.read.userId),
          userInitials: this.normalizeHttpText(payload.read.userInitials),
          userGender: this.normalizeHttpGender(payload.read.userGender),
          userImageUrl: this.normalizeHttpMediaUrl(payload.read.userImageUrl, 'small'),
          messageIds: (payload.read.messageIds ?? []).map((messageId: unknown) => this.normalizeHttpText(messageId)).filter(Boolean),
          readAtIso: this.normalizeHttpText(payload.read.readAtIso),
          unread: payload.read.unread === null || payload.read.unread === undefined
            ? null
            : Math.max(0, Math.trunc(Number(payload.read.unread) || 0))
        }
      };
    }
    if (type === 'error') {
      return {
        type: 'error',
        chatId,
        messageId: this.normalizeHttpText(payload.messageId) || undefined,
        clientId: this.normalizeHttpText(payload.clientId) || undefined,
        error: this.normalizeHttpText(payload.error) || undefined
      };
    }
    if (payload.message) {
      return {
        type: 'message',
        chatId,
        message: this.mapChatMessage(payload.message, chatId)
      };
    }
    return null;
  }

  private isHttpChatMessagePayload(
    payload: HttpChatMessageDto | HttpChatSocketEventDto
  ): payload is HttpChatMessageDto {
    return !Object.prototype.hasOwnProperty.call(payload, 'type')
      || Object.prototype.hasOwnProperty.call(payload, 'senderId')
      || Object.prototype.hasOwnProperty.call(payload, 'senderName')
      || Object.prototype.hasOwnProperty.call(payload, 'senderAvatar')
      || Object.prototype.hasOwnProperty.call(payload, 'sentAtIso');
  }

  private async ensureSocket(chat: ChatDTO): Promise<WebSocket | null> {
    const normalizedChatId = this.normalizeHttpText(chat.id);
    if (!normalizedChatId || typeof WebSocket === 'undefined' || typeof window === 'undefined') {
      return null;
    }
    if (this.socketChatId === normalizedChatId) {
      if (this.socket?.readyState === WebSocket.OPEN) {
        return this.socket;
      }
      if (this.socketPromise) {
        return this.socketPromise;
      }
    }

    this.closeSocket(false, false);
    this.socketChatId = normalizedChatId;
    return this.connectSocket(normalizedChatId);
  }

  private async connectSocket(chatId: string): Promise<WebSocket | null> {
    // The same room can be reopened while an earlier token lookup is pending.
    const generation = ++this.socketGeneration;
    this.socketPromise = this.createSocket(chatId, generation);
    try {
      return await this.socketPromise;
    } finally {
      if (generation === this.socketGeneration) {
        this.socketPromise = null;
      }
    }
  }

  private async createSocket(chatId: string, generation: number): Promise<WebSocket | null> {
    const socketUrl = await this.buildSocketUrl(chatId);
    if (!socketUrl || generation !== this.socketGeneration) {
      return null;
    }

    return new Promise<WebSocket | null>(resolve => {
      const socket = new WebSocket(socketUrl);
      this.socket = socket;
      socket.onopen = () => {
        if (this.socket !== socket) {
          resolve(null);
          return;
        }
        const emitReconnect = this.shouldEmitReconnectEvent;
        this.clearSocketReconnectTimer();
        this.socketReconnectAttempt = 0;
        this.shouldEmitReconnectEvent = false;
        resolve(socket);
        if (emitReconnect) {
          this.emitSocketEvent({
            type: 'reconnected',
            chatId
          });
        }
      };
      socket.onmessage = event => {
        if (this.socket !== socket) {
          return;
        }
        try {
          const raw = `${event.data ?? ''}`;
          const parsed = JSON.parse(raw) as HttpChatMessageDto | HttpChatSocketEventDto;
          const liveEvent = this.mapSocketEvent(parsed, chatId);
          if (!liveEvent) {
            return;
          }
          this.emitSocketEvent(liveEvent);
        } catch {
          // Ignore malformed live chat payloads and keep the socket open.
        }
      };
      socket.onerror = () => {
        if (this.socket === socket) {
          this.handleUnexpectedSocketDisconnect(chatId);
        }
        resolve(null);
      };
      socket.onclose = event => {
        // A policy rejection may follow an error that already scheduled a retry.
        if (generation === this.socketGeneration && this.isNonRetryableSocketClose(event.code)) {
          this.handleRejectedSocketDisconnect(chatId);
        } else if (this.socket === socket) {
          this.handleUnexpectedSocketDisconnect(chatId);
        }
        resolve(null);
      };
    });
  }

  private isNonRetryableSocketClose(code: number): boolean {
    return code === 1003 || code === 1008;
  }

  private handleRejectedSocketDisconnect(chatId: string): void {
    const notify = this.socket !== null;
    this.clearSocketReconnectTimer();
    this.clearPendingSocketMessages();
    this.socket = null;
    this.socketPromise = null;
    this.socketChatId = null;
    this.socketReconnectAttempt = 0;
    this.shouldEmitReconnectEvent = false;
    if (notify) {
      this.emitSocketEvent({ type: 'disconnected', chatId });
    }
  }

  private async buildSocketUrl(chatId: string): Promise<string | null> {
    if (typeof window === 'undefined') {
      return null;
    }
    const baseUrl = new URL(`${AppUtils.trimEndCharacters(this.apiBaseUrl, "/")}/activities/chats/ws`, window.location.origin);
    baseUrl.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    baseUrl.searchParams.set('chatId', chatId);
    const activeUserId = this.activeUserId();
    if (activeUserId) {
      baseUrl.searchParams.set('userId', activeUserId);
    }
    const session = this.sessionService.currentSession();
    if (session?.kind === 'demo') {
      baseUrl.searchParams.set('sessionKind', 'demo');
      if (session.sessionId) {
        baseUrl.searchParams.set('sessionId', session.sessionId);
      }
    }
    if (session?.kind === 'authenticated') {
      const token = await this.sessionService.getAccessToken();
      if (!token) {
        return null;
      }
      baseUrl.searchParams.set('token', token);
      baseUrl.searchParams.set(
        'sessionId',
        this.sessionService.currentSessionId()
      );
    }
    return baseUrl.toString();
  }

  protected activeUserId(): string {
    return this.userProfileStore.activeUserId().trim();
  }

  protected activeUserParams(): HttpParams {
    return this.withUserId(new HttpParams(), this.activeUserId());
  }

  private isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
  }

  protected withUserId(params: HttpParams, userId: string): HttpParams {
    const normalizedUserId = userId.trim();
    return normalizedUserId ? params.set('userId', normalizedUserId) : params;
  }

  private closeSocket(clearListeners = true, clearPending = true): void {
    this.clearSocketReconnectTimer();
    if (clearPending) {
      this.clearPendingSocketMessages();
    }
    const currentSocket = this.socket;
    ++this.socketGeneration;
    this.socket = null;
    this.socketChatId = null;
    this.socketPromise = null;
    this.socketReconnectAttempt = 0;
    this.shouldEmitReconnectEvent = false;
    if (clearListeners) {
      this.socketListeners.clear();
    }
    if (currentSocket && (currentSocket.readyState === WebSocket.OPEN || currentSocket.readyState === WebSocket.CONNECTING)) {
      currentSocket.close();
    }
  }

  private emitSocketEvent(event: ContractTypes.ChatLiveEvent): void {
    if (event.type === 'message') {
      const normalizedClientId = this.normalizeHttpText(event.message.clientId);
      const normalizedMessageId = this.normalizeHttpText(event.message.id);
      this.clearPendingSocketMessage(normalizedClientId);
      this.resolvePendingSocketAck(normalizedClientId, event.message);
      this.resolvePendingSocketUpdate(normalizedMessageId, event.message);
    }
    if (event.type === 'ack') {
      const normalizedClientId = `${event.clientId ?? event.message?.clientId ?? ''}`.trim();
      const normalizedMessageId = `${event.messageId ?? event.message?.id ?? ''}`.trim();
      this.clearPendingSocketMessage(normalizedClientId);
      this.resolvePendingSocketAck(normalizedClientId, event.message ?? null);
      this.resolvePendingSocketUpdate(normalizedMessageId, event.message ?? null);
    }
    if (event.type === 'read') {
      this.resolvePendingSocketReads(event.chatId, event.read);
    }
    if (event.type === 'error') {
      const normalizedClientId = this.normalizeHttpText(event.clientId);
      const normalizedMessageId = this.normalizeHttpText(event.messageId);
      this.clearPendingSocketMessage(normalizedClientId);
      this.resolvePendingSocketAck(normalizedClientId, null);
      this.resolvePendingSocketUpdate(normalizedMessageId, null);
    }
    // A listener can open another room synchronously during dispatch.
    const generation = this.socketGeneration;
    for (const listener of this.socketListeners) {
      listener(event);
      if (generation !== this.socketGeneration) {
        break;
      }
    }
    this.closeSocketIfIdle();
  }

  private handleUnexpectedSocketDisconnect(chatId: string): void {
    this.clearPendingSocketMessages();
    this.socket = null;
    this.socketPromise = null;
    this.shouldEmitReconnectEvent = this.socketListeners.size > 0;
    this.scheduleSocketReconnect(chatId);
    this.emitSocketEvent({ type: 'disconnected', chatId });
  }

  private scheduleSocketReconnect(chatId: string): void {
    if (!chatId || this.socketListeners.size === 0 || this.socketReconnectTimer || this.socketChatId !== chatId) {
      return;
    }
    this.socketReconnectAttempt += 1;
    const delayMs = Math.min(
      HttpChatsService.SOCKET_RECONNECT_MAX_DELAY_MS,
      HttpChatsService.SOCKET_RECONNECT_BASE_DELAY_MS * Math.pow(2, Math.max(0, this.socketReconnectAttempt - 1))
    );
    this.socketReconnectTimer = setTimeout(() => {
      this.socketReconnectTimer = null;
      void this.reconnectSocket(chatId);
    }, delayMs);
  }

  private async reconnectSocket(chatId: string): Promise<void> {
    if (this.socketListeners.size === 0 || this.socketChatId !== chatId || this.socket || this.socketPromise) {
      return;
    }
    const socket = await this.connectSocket(chatId);
    if (!socket && this.socketListeners.size > 0 && this.socketChatId === chatId) {
      this.scheduleSocketReconnect(chatId);
    }
  }

  private clearSocketReconnectTimer(): void {
    if (!this.socketReconnectTimer) {
      return;
    }
    clearTimeout(this.socketReconnectTimer);
    this.socketReconnectTimer = null;
  }

  private closeSocketIfIdle(): void {
    if (
      this.socketListeners.size > 0
      || this.pendingSocketMessageIds.size > 0
      || this.pendingSocketUpdateResolvers.size > 0
      || this.pendingSocketReadResolvers.size > 0
    ) {
      return;
    }
    this.closeSocket();
  }

  private buildSocketClientMessageId(chatId: string): string {
    const activeUserId = this.activeUserId() || 'self';
    this.socketMessageSequence += 1;
    return `ws:${chatId}:${activeUserId}:${Date.now()}:${this.socketMessageSequence}`;
  }

  private trackPendingSocketMessage(clientId: string): void {
    this.clearPendingSocketMessage(clientId);
    this.pendingSocketMessageIds.add(clientId);
    this.pendingSocketMessageTimers.set(clientId, setTimeout(() => {
      this.clearPendingSocketMessage(clientId);
      this.closeSocketIfIdle();
    }, HttpChatsService.SOCKET_MESSAGE_ACK_TIMEOUT_MS));
  }

  private clearPendingSocketMessage(clientId: string): void {
    const normalizedClientId = this.normalizeHttpText(clientId);
    if (!normalizedClientId) {
      return;
    }
    const timer = this.pendingSocketMessageTimers.get(normalizedClientId);
    if (timer) {
      clearTimeout(timer);
      this.pendingSocketMessageTimers.delete(normalizedClientId);
    }
    this.pendingSocketMessageIds.delete(normalizedClientId);
  }

  private clearPendingSocketMessages(): void {
    for (const timer of this.pendingSocketMessageTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingSocketMessageTimers.clear();
    this.pendingSocketMessageIds.clear();
    for (const [clientId, pending] of this.pendingSocketAckResolvers.entries()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
      this.pendingSocketAckResolvers.delete(clientId);
    }
    for (const [messageId, pending] of this.pendingSocketUpdateResolvers.entries()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
      this.pendingSocketUpdateResolvers.delete(messageId);
    }
    for (const [key, pending] of this.pendingSocketReadResolvers.entries()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
      this.pendingSocketReadResolvers.delete(key);
    }
  }

  private waitForSocketMessageAck(clientId: string): Promise<ContractTypes.ChatMessageDto | null> {
    const existingPending = this.pendingSocketAckResolvers.get(clientId);
    if (existingPending) {
      clearTimeout(existingPending.timer);
      this.pendingSocketAckResolvers.delete(clientId);
      existingPending.resolve(null);
    }
    return new Promise<ContractTypes.ChatMessageDto | null>(resolve => {
      const timer = setTimeout(() => {
        this.pendingSocketAckResolvers.delete(clientId);
        this.clearPendingSocketMessage(clientId);
        resolve(null);
        this.closeSocketIfIdle();
      }, HttpChatsService.SOCKET_MESSAGE_ACK_TIMEOUT_MS);
      this.pendingSocketAckResolvers.set(clientId, { resolve, timer });
    });
  }

  private resolvePendingSocketAck(
    clientId: string,
    message: ContractTypes.ChatMessageDto | null
  ): void {
    const normalizedClientId = this.normalizeHttpText(clientId);
    if (!normalizedClientId) {
      return;
    }
    const pending = this.pendingSocketAckResolvers.get(normalizedClientId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingSocketAckResolvers.delete(normalizedClientId);
    pending.resolve(message);
  }

  private waitForSocketMessageUpdate(messageId: string): Promise<ContractTypes.ChatMessageDto | null> {
    const existingPending = this.pendingSocketUpdateResolvers.get(messageId);
    if (existingPending) {
      clearTimeout(existingPending.timer);
      this.pendingSocketUpdateResolvers.delete(messageId);
      existingPending.resolve(null);
    }
    return new Promise<ContractTypes.ChatMessageDto | null>(resolve => {
      const timer = setTimeout(() => {
        this.pendingSocketUpdateResolvers.delete(messageId);
        resolve(null);
        this.closeSocketIfIdle();
      }, HttpChatsService.SOCKET_MESSAGE_ACK_TIMEOUT_MS);
      this.pendingSocketUpdateResolvers.set(messageId, { resolve, timer });
    });
  }

  private resolvePendingSocketUpdate(
    messageId: string,
    message: ContractTypes.ChatMessageDto | null
  ): void {
    const normalizedMessageId = this.normalizeHttpText(messageId);
    if (!normalizedMessageId) {
      return;
    }
    const pending = this.pendingSocketUpdateResolvers.get(normalizedMessageId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingSocketUpdateResolvers.delete(normalizedMessageId);
    pending.resolve(message);
  }

  private waitForSocketRead(
    chatId: string,
    messageIds: readonly string[]
  ): Promise<ContractTypes.ChatReadReceipt | null> {
    const normalizedChatId = this.normalizeHttpText(chatId);
    const normalizedMessageIds = new Set(messageIds);
    if (!normalizedChatId) {
      return Promise.resolve(null);
    }
    const key = `read:${normalizedChatId}:${Date.now()}:${++this.socketMessageSequence}`;
    return new Promise<ContractTypes.ChatReadReceipt | null>(resolve => {
      const timer = setTimeout(() => {
        this.pendingSocketReadResolvers.delete(key);
        resolve(null);
        this.closeSocketIfIdle();
      }, HttpChatsService.SOCKET_MESSAGE_ACK_TIMEOUT_MS);
      this.pendingSocketReadResolvers.set(key, {
        chatId: normalizedChatId,
        messageIds: normalizedMessageIds,
        resolve,
        timer
      });
    });
  }

  private resolvePendingSocketReads(
    chatId: string,
    read: ContractTypes.ChatReadReceipt
  ): void {
    const normalizedChatId = this.normalizeHttpText(chatId);
    if (!normalizedChatId || read.userId !== this.activeUserId()) {
      return;
    }
    // mapSocketEvent normalizes missing and blank message IDs before dispatch.
    const readMessageIds = new Set(read.messageIds);
    for (const [key, pending] of this.pendingSocketReadResolvers.entries()) {
      if (pending.chatId !== normalizedChatId || !this.pendingSocketReadMatches(pending.messageIds, readMessageIds)) {
        continue;
      }
      clearTimeout(pending.timer);
      this.pendingSocketReadResolvers.delete(key);
      pending.resolve(read);
    }
  }

  private pendingSocketReadMatches(
    pendingMessageIds: ReadonlySet<string>,
    readMessageIds: ReadonlySet<string>
  ): boolean {
    if (pendingMessageIds.size === 0 || readMessageIds.size === 0) {
      return false;
    }
    for (const messageId of pendingMessageIds) {
      if (readMessageIds.has(messageId)) {
        return true;
      }
    }
    return false;
  }
}
