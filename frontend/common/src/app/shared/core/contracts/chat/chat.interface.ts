import type { ActivitiesSecondaryFilter } from '../common/activity.interface';
import type { UserChatCountersDto } from '../accounts/user.interface';
import type { ChatCallEvent } from './chat-call.interface';

export const RANDOM_ROOM_WELCOME_MESSAGE =
  'Welcome! We matched you here by affinity and past interactions. Leave anytime. '
  + 'Set visibility to non-public in Global Settings to stop future Random Rooms.';

export type ChatUserGender = 'woman' | 'man' | 'deleted' | 'system';

export interface ChatReadAvatar {
  id: string;
  initials: string;
  gender: ChatUserGender;
  imageUrl?: string | null;
}

export interface ChatMemberSummaryDto extends ChatReadAvatar {
  name?: string | null;
}

export type ChatMessageDeliveryState = 'pending' | 'timed-out';

export interface ChatMessageDto {
  id: string;
  sender: string;
  senderAvatar: ChatReadAvatar;
  text: string;
  time: string;
  sentAtIso: string;
  mine: boolean;
  readBy: ChatReadAvatar[];
  clientId?: string;
  deliveryState?: ChatMessageDeliveryState;
  deletedAtIso?: string | null;
  deletedByUserId?: string | null;
  deletedByName?: string | null;
  editedAtIso?: string | null;
  pinnedAtIso?: string | null;
  pinnedByUserId?: string | null;
  replyTo?: {
    id: string;
    sender: string;
    text: string;
  } | null;
  reactions?: ChatMessageReaction[];
  attachments?: ChatMessageAttachment[];
}

export interface ChatMessageReplyRef {
  id: string;
  sender: string;
  text: string;
}

export interface ChatMessageMutation {
  text?: string;
  deleted?: boolean;
  pinned?: boolean;
  reactionEmoji?: string | null;
  attachments?: ChatMessageAttachment[];
}

export interface ChatMessageReaction {
  emoji: string;
  userId: string;
  userName: string;
  userInitials: string;
  userGender: ChatUserGender;
  reactedAtIso: string;
}

export type ChatMessageAttachmentType = 'image' | 'event' | 'asset' | 'link' | 'poll' | 'voice' | 'service';

export interface ChatMessageAttachment {
  id: string;
  type: ChatMessageAttachmentType;
  title: string;
  entityId?: string | null;
  ownerUserId?: string | null;
  status?: 'available' | 'unavailable' | null;
  unavailableReason?: string | null;
  subtitle?: string | null;
  description?: string | null;
  url?: string | null;
  previewUrl?: string | null;
  mimeType?: string | null;
  sizeBytes?: number | null;
}

export interface ChatTypingIndicator {
  userId: string;
  userName: string;
  userInitials: string;
  userGender: ChatUserGender;
  typing: boolean;
}

export interface ChatReadReceipt {
  userId: string;
  userInitials: string;
  userGender: ChatUserGender;
  userImageUrl?: string | null;
  messageIds: string[];
  readAtIso: string;
  unread?: number | null;
}

export type ChatLiveEvent =
  | { type: 'call'; chatId: string; call: ChatCallEvent }
  | { type: 'disconnected'; chatId: string }
  | { type: 'message'; chatId: string; message: ChatMessageDto }
  | { type: 'ack'; chatId: string; message?: ChatMessageDto; messageId?: string; clientId?: string }
  | { type: 'typing'; chatId: string; typing: ChatTypingIndicator }
  | { type: 'read'; chatId: string; read: ChatReadReceipt }
  | { type: 'error'; chatId: string; messageId?: string; clientId?: string; error?: string }
  | { type: 'reconnected'; chatId: string };

export type ChatChannelType = 'general' | 'contact' | 'mainEvent' | 'optionalSubEvent' | 'groupSubEvent' | 'serviceEvent' | 'groupSupport' | 'appSupport' | 'supportCase' | 'campaign' | 'case';
export type ActivitiesChatContextFilter = 'all' | 'contacts' | 'event' | 'subEvent' | 'group' | 'service' | 'groupSupport' | 'appSupport' | 'campaign' | 'cases';
export type SupportCaseStatus = 'pending' | 'warned' | 'picked' | 'solved' | 'blocked';
export type SupportCaseFilter = 'all' | SupportCaseStatus;
export type SupportCaseAction = 'pick' | 'unpick' | 'solve' | 'block' | 'reopen';

export interface ChatSupportCase {
  status: SupportCaseStatus;
  assignee?: {
    userId: string;
    name: string;
    initials: string;
  } | null;
  updatedAtIso?: string | null;
}

export interface ChatDTO {
  id: string;
  avatar: string;
  title: string;
  lastMessage: string;
  lastSenderId: string;
  memberIds: string[];
  members?: ChatMemberSummaryDto[];
  unread: number;
  dateIso?: string;
  contextStartAtIso?: string | null;
  contextEndAtIso?: string | null;
  distanceKm?: number;
  distanceMetersExact?: number;
  channelType?: ChatChannelType;
  contactGroup?: boolean;
  invitedByUserId?: string;
  serviceContext?: 'event' | 'asset' | 'notification' | 'campaign' | 'case';
  assetId?: string;
  ownerId?: string;
  caseOfferId?: string;
  eventId?: string;
  subEventId?: string;
  groupId?: string;
  ownerStatus?: ('A' | 'DR' | 'T' | 'UR' | 'B' | 'D' | 'I') | null;
  revision?: number;
  supportCase?: ChatSupportCase | null;
  ownerUserId?: string | null;
}

export interface ChatHeaderSyncResponseDTO {
  revision: number;
  changed: boolean;
  ownerStatus?: ('A' | 'DR' | 'T' | 'UR' | 'B' | 'D' | 'I') | null;
  unread: number;
  lastMessage: string;
  lastSenderId?: string | null;
  dateIso?: string | null;
  contextStartAtIso?: string | null;
  contextEndAtIso?: string | null;
  chats: number;
  chatCounters: UserChatCountersDto;
}

export interface ActivitiesChatPageResultDTO {
  items: ChatDTO[];
  total: number;
  nextCursor?: string | null;
  chats?: number;
  chatCounters?: UserChatCountersDto;
}

export interface ChatMessagesPageResultDTO {
  items: ChatMessageDto[];
  total: number;
  nextCursor?: string | null;
  readReceipt?: ChatReadReceipt | null;
  notificationUnread?: number | null;
}

export interface ChatVoiceClip {
  dataUrl: string;
  mimeType: string;
  durationSeconds: number;
  sizeBytes: number;
}

/** Filters shared by the local and HTTP chat feeds; wire field names stay unchanged. */
export interface ChatFeedFilters {
  secondaryFilter?: ActivitiesSecondaryFilter;
  chatContextFilter?: ActivitiesChatContextFilter | ActivitiesChatContextFilter[];
  adminServiceOnly?: boolean;
  supportCaseFilter?: SupportCaseFilter;
}
