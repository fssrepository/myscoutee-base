package com.raxim.myscoutee.domain.chat.dto;

import java.util.List;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonUnwrapped;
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
            Long revision,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean contactGroup,
            @JsonInclude(JsonInclude.Include.NON_NULL) String invitedByUserId) implements ConversationDtos.OwnedChat {
    }

    public record InvitationChat(
            @JsonUnwrapped ChatDto chat,
            String eventId, String subEventId, String groupId,
            String caseOfferId, Object metrics, Object navigationContext) {}

    public record ChatPageResponseDto(
            List<ChatDto> items,
            Integer total,
            String nextCursor,
            Integer chats,
            UserChatCountersDto chatCounters) {
    }
}
