package com.raxim.myscoutee.domain.chat.dto;

import java.util.List;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserChatCountersDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatMemberDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatSupportCaseDto;

public final class ChatDtos {
    private ChatDtos() {}

    public record ChatDto(
            String id,
            String avatar,
            String title,
            String lastMessage,
            String lastSenderId,
            List<String> memberIds,
            List<ChatMemberDto> members,
            Integer unread,
            String dateIso,
            String contextStartAtIso,
            String contextEndAtIso,
            String channelType,
            String ownerId,
            Double distanceKm,
            Integer distanceMetersExact,
            ChatSupportCaseDto supportCase,
            String ownerStatus,
            Long revision) implements ConversationDtos.OwnedChat {
    }

    public record ChatPageResponseDto(
            List<ChatDto> items,
            Integer total,
            String nextCursor,
            Integer chats,
            UserChatCountersDto chatCounters) {
    }
}
