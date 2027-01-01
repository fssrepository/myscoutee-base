package com.raxim.myscoutee.domain.chat.dto;

import java.util.List;

import com.fasterxml.jackson.annotation.JsonInclude;

public final class ChatMessageDtos {
    private ChatMessageDtos() {
    }

    public record ChatReadAvatarDto(
            String id,
            String initials,
            String gender,
            String imageUrl) {
    }

    public record ChatMessageDto(
            String id,
            String clientId,
            String senderId,
            String senderName,
            String senderInitials,
            String senderGender,
            String senderImageUrl,
            String text,
            String sentAtIso,
            Boolean mine,
            List<ChatReadAvatarDto> readBy,
            String deletedAtIso,
            String deletedByUserId,
            String deletedByName,
            String editedAtIso,
            String pinnedAtIso,
            String pinnedByUserId,
            ChatMessageReplyDto replyTo,
            List<ChatMessageReactionDto> reactions,
            List<ChatMessageAttachmentDto> attachments,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean senderHidden) {
        public ChatMessageDto(String id, String clientId, String senderId, String senderName,
                String senderInitials, String senderGender, String senderImageUrl, String text,
                String sentAtIso, Boolean mine, List<ChatReadAvatarDto> readBy, String deletedAtIso,
                String deletedByUserId, String deletedByName, String editedAtIso, String pinnedAtIso,
                String pinnedByUserId, ChatMessageReplyDto replyTo, List<ChatMessageReactionDto> reactions,
                List<ChatMessageAttachmentDto> attachments) {
            this(id, clientId, senderId, senderName, senderInitials, senderGender, senderImageUrl, text,
                    sentAtIso, mine, readBy, deletedAtIso, deletedByUserId, deletedByName, editedAtIso,
                    pinnedAtIso, pinnedByUserId, replyTo, reactions, attachments, null);
        }
    }

    public record ChatMessageReplyDto(
            String id,
            String sender,
            String text) {
    }

    public record ChatMessageReactionDto(
            String emoji,
            String userId,
            String userName,
            String userInitials,
            String userGender,
            String reactedAtIso) {
    }

    public record ChatMessageAttachmentDto(
            String id,
            String type,
            String title,
            String entityId,
            String assetType,
            String ownerUserId,
            String status,
            String unavailableReason,
            String subtitle,
            String description,
            String url,
            String previewUrl,
            String mimeType,
            Long sizeBytes) {
    }

    public record ChatTypingDto(
            String userId,
            String userName,
            String userInitials,
            String userGender,
            Boolean typing) {
    }

    public record ChatReadReceiptDto(
            String userId,
            String userInitials,
            String userGender,
            String userImageUrl,
            List<String> messageIds,
            String readAtIso,
            Integer unread) {
    }

    public record ChatSocketEventDto(
            String type,
            String chatId,
            ChatMessageDto message,
            ChatTypingDto typing,
            ChatReadReceiptDto read,
            String messageId,
            String clientId,
            String error) {
    }

    public record ChatSocketRequestDto(
            String type,
            String messageId,
            String clientId,
            String text,
            ChatMessageReplyDto replyTo,
            List<ChatMessageAttachmentDto> attachments,
            Boolean pinned,
            String emoji,
            Boolean typing,
            List<String> messageIds) {
    }
}
