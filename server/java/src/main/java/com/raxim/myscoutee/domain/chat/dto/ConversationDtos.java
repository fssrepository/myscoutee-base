package com.raxim.myscoutee.domain.chat.dto;

import java.util.List;
import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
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
        @JsonCreator
        static ChatPostMessageRequestDto read(
                @JsonProperty("text") Object text, @JsonProperty("pinned") Object pinned,
                @JsonProperty("emoji") Object emoji, @JsonProperty("replyTo") ChatMessageReplyDto replyTo,
                @JsonProperty("attachments") List<ChatMessageAttachmentDto> attachments) {
            validateMessageFields(text, pinned, emoji);
            return new ChatPostMessageRequestDto((String) text, replyTo, attachments);
        }
    }

    private static void validateMessageFields(Object text, Object pinned, Object emoji) {
        if ((text != null && !(text instanceof String)) || (pinned != null && !(pinned instanceof Boolean))
                || (emoji != null && !(emoji instanceof String))) {
            throw new IllegalArgumentException("Invalid message field type");
        }
    }

    public record ChatMessageMutationRequestDto(
            String text,
            Boolean pinned,
            String emoji,
            List<ChatMessageAttachmentDto> attachments) {
        @JsonCreator
        static ChatMessageMutationRequestDto read(
                @JsonProperty("text") Object text, @JsonProperty("pinned") Object pinned,
                @JsonProperty("emoji") Object emoji, @JsonProperty("attachments") List<ChatMessageAttachmentDto> attachments) {
            validateMessageFields(text, pinned, emoji);
            return new ChatMessageMutationRequestDto((String) text, (Boolean) pinned, (String) emoji, attachments);
        }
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
