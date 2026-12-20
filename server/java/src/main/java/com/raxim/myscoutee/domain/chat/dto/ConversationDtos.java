package com.raxim.myscoutee.domain.chat.dto;

import java.util.List;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageAttachmentDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageReplyDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatReadReceiptDto;

public final class ConversationDtos {
    private ConversationDtos() {}

    public record ChatMemberDto(
            String id,
            String name,
            String initials,
            String gender,
            String imageUrl,
            String status) {
    }

    public record ChatSupportCaseDto(
            String status,
            ChatSupportCaseAssigneeDto assignee,
            String updatedAtIso) {
    }

    public record ChatSupportCaseAssigneeDto(
            String userId,
            String name,
            String initials) {
    }

    public record ChatMembersPageResponseDto(
            List<ChatMemberDto> items,
            Integer total,
            String nextCursor) {
    }

    public record ChatMessagesPageResponseDto(
            List<ChatMessageDto> items,
            Integer total,
            String nextCursor,
            ChatReadReceiptDto read,
            Integer notificationUnread) {
    }

    public record ChatPostMessageRequestDto(
            String text,
            ChatMessageReplyDto replyTo,
            List<ChatMessageAttachmentDto> attachments) {
    }

    public record ChatMessageMutationRequestDto(
            String text,
            Boolean pinned,
            String emoji,
            List<ChatMessageAttachmentDto> attachments) {
    }

    public record ChatDeviceUpsertRequestDto(
            String userId,
            String deviceId,
            String platform,
            String firebaseToken,
            String huaweiToken,
            Boolean notificationsEnabled) {
    }

    public record ChatDeviceDeleteRequestDto(
            String userId,
            String deviceId,
            String firebaseToken,
            String huaweiToken) {
    }

    public interface OwnedChat {
        String ownerId();
    }

    public record ChatHeaderSyncResponseDto<T>(
            Long revision,
            boolean changed,
            String ownerStatus,
            Integer unread,
            String lastMessage,
            String lastSenderId,
            String dateIso,
            String contextStartAtIso,
            String contextEndAtIso,
            Integer chats,
            T chatCounters) {
    }
}
