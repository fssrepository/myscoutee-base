import { Injectable, inject } from '@platform/runtime';
import { AppUtils } from '../../../../base/app-utils';
import { LocalMemoryDb } from '../../../../common/app.db';
import type { ChatMessageDto } from '../../../../contracts/chat/chat.interface';
import type { ContactChatAccessRecord } from '../../../source/entity/accounts/profile.entity';
import { LocalChatThreadMapper } from '../../../source/mappers/chat/chat-thread.mapper';
import { LocalChatMessageMapper } from '../../../source/mappers/chat/chat-message.mapper';
import chats from '../../data/chats.json';
import messages from '../../data/chatMessages.json';
import access from '../../data/contactChatAccess.json';
import { storedPortraitUrl } from '../accounts/seed-users';

@Injectable({ providedIn: 'root' })
export class SeedChatsRepository {
  private readonly db = inject(LocalMemoryDb);

  seedDefaults(): void {
    const state = this.db.read();
    const next = {
      ...state,
      chats: structuredClone(state.chats),
      chatMessages: structuredClone(state.chatMessages),
      contacts: structuredClone(state.contacts)
    };
    const migrateAvatar = (avatar: { imageUrl?: string | null }) => {
      if (avatar.imageUrl) avatar.imageUrl = storedPortraitUrl(avatar.imageUrl);
    };
    for (const chat of Object.values(next.chats.byId)) chat.members?.forEach(migrateAvatar);
    for (const message of Object.values(next.chatMessages.byId)) {
      migrateAvatar(message.senderAvatar);
      message.readBy?.forEach(migrateAvatar);
    }
    const avatar = (item: typeof messages[number]['senderAvatar']) => {
      const user = state.users.byId[item.id];
      return { ...item, gender: user.gender, imageUrl: AppUtils.firstImageUrl(user.images) };
    };
    for (const { _id, ...chat } of chats) {
      const key = LocalChatThreadMapper.buildRecordKey(chat.ownerUserId, chat.id);
      if (next.chats.byId[key]) continue;
      next.chats.byId[key] = { ...chat, channelType: 'contact' };
      next.chats.ids.push(key);
      for (const message of messages.filter(message => message.chatId === chat.id)) {
        const dto: ChatMessageDto = {
          ...message,
          mine: message.senderAvatar.id === chat.ownerUserId,
          senderAvatar: avatar(message.senderAvatar),
          readBy: message.readBy.map(avatar)
        };
        const record = LocalChatMessageMapper.toRecord(chat.ownerUserId, chat.id, dto);
        next.chatMessages = LocalChatMessageMapper.upsertMessageRecord(next.chatMessages, record);
      }
    }
    for (const { _id, ...record } of access) {
      if (!next.contacts.chatAccessById?.[_id]) {
        (next.contacts.chatAccessById ??= {})[_id] = { ...record, id: _id } as ContactChatAccessRecord;
      }
    }
    this.db.write(() => next);
  }
}
