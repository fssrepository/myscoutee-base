import type * as UserContracts from './user.interface';

export type ContactMethodType =
  | 'phone'
  | 'sms'
  | 'whatsapp'
  | 'email'
  | 'facebook'
  | 'instagram'
  | 'telegram'
  | 'linkedin'
  | 'website';

export interface ContactMethodDraft {
  id: string;
  type: ContactMethodType;
  value: string;
}

export interface StoredContact {
  id: string;
  userId: string;
  name: string;
  initials: string;
  gender: UserContracts.UserDto['gender'];
  city: string;
  avatarUrl: string;
  headline: string;
  createdAtIso: string;
  updatedAtIso: string;
  methods: ContactMethodDraft[];
}

export interface BlockedContact {
  id: string;
  name?: string;
  initials?: string;
  city?: string;
  avatarUrl?: string;
}

export type ContactChatAccessStatus = import('../../local/source/entity/accounts/profile.entity').ContactChatAccessRecord['status'];
export type ContactChatAccessAction = 'request' | 'approve' | 'reject' | 'block' | 'unblock';
export const CHAT_REQUEST_MESSAGE_MAX_LENGTH = 160;

export interface ChatRequestDetails {
  groupChatId?: string;
  message?: string;
}
export interface ContactChatAccess extends ChatRequestDetails {
  eventId?: string;
  id: string;
  requestedBy: string;
  status: ContactChatAccessStatus;
  requestedAtIso: string;
  decidedAtIso: string | null;
  version: number;
  contact: StoredContact;
}

export interface ContactChatAccessSnapshot {
  chat?: import('../chat/chat.interface').ChatDTO;
  records: ContactChatAccess[];
  pendingCount: number;
  blockedCount?: number;
  contacts: StoredContact[];
}

export function contactBucket(access: Pick<ContactChatAccess, 'status' | 'requestedBy'> | undefined,
                              viewer: string): 'requests' | 'chats' | null {
  if (access?.status === 'pending') {
    return access.requestedBy === viewer ? 'chats' : 'requests';
  }
  return access?.status === 'approved' ? 'chats' : null;
}
