package com.raxim.myscoutee.domain.chat.service;

import java.util.List;
import java.util.Objects;
import java.util.Map;
import com.fasterxml.jackson.annotation.JsonInclude;

import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageAttachmentDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageReactionDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageReplyDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatReadAvatarDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatReadReceiptDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatSocketEventDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatTypingDto;

public record ChatStreamEvent(
        String type,
        String chatId,
        String id,
        String clientId,
        String senderId,
        String senderName,
        String senderInitials,
        String senderGender,
        String senderImageUrl,
        String text,
        String sentAtIso,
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
        Boolean typing,
        List<String> messageIds,
        String readAtIso,
        Integer unread,
        @JsonInclude(JsonInclude.Include.NON_NULL) Map<String, ChatMessageDto> viewerMessages,
        @JsonInclude(JsonInclude.Include.NON_NULL) Map<String, Boolean> recipientIds) {

    public ChatStreamEvent(String type, String chatId, String id, String clientId, String senderId, String senderName,
            String senderInitials, String senderGender, String senderImageUrl, String text, String sentAtIso,
            List<ChatReadAvatarDto> readBy, String deletedAtIso, String deletedByUserId, String deletedByName,
            String editedAtIso, String pinnedAtIso, String pinnedByUserId, ChatMessageReplyDto replyTo,
            List<ChatMessageReactionDto> reactions, List<ChatMessageAttachmentDto> attachments, Boolean typing,
            List<String> messageIds, String readAtIso, Integer unread) {
        this(type, chatId, id, clientId, senderId, senderName, senderInitials, senderGender, senderImageUrl, text,
                sentAtIso, readBy, deletedAtIso, deletedByUserId, deletedByName, editedAtIso, pinnedAtIso, pinnedByUserId,
                replyTo, reactions, attachments, typing, messageIds, readAtIso, unread, null, null);
    }

    ChatStreamEvent forRecipients(Map<String, ChatMessageDto> views, Map<String, Boolean> recipients) {
        return new ChatStreamEvent(type, chatId, id, clientId, senderId, senderName, senderInitials, senderGender,
                senderImageUrl, text, sentAtIso, readBy, deletedAtIso, deletedByUserId, deletedByName, editedAtIso,
                pinnedAtIso, pinnedByUserId, replyTo, reactions, attachments, typing, messageIds, readAtIso, unread,
                views, recipients);
    }

    public static ChatStreamEvent message(
            String chatId,
            String id,
            String clientId,
            String senderId,
            String senderName,
            String senderInitials,
            String senderGender,
            String senderImageUrl,
            String text,
            String sentAtIso,
            List<ChatReadAvatarDto> readBy,
            String deletedAtIso,
            String deletedByUserId,
            String deletedByName,
            String editedAtIso,
            String pinnedAtIso,
            String pinnedByUserId,
            ChatMessageReplyDto replyTo,
            List<ChatMessageReactionDto> reactions,
            List<ChatMessageAttachmentDto> attachments) {
        return new ChatStreamEvent(
                "message",
                chatId,
                id,
                clientId,
                senderId,
                senderName,
                senderInitials,
                senderGender,
                senderImageUrl,
                text,
                sentAtIso,
                readBy,
                deletedAtIso,
                deletedByUserId,
                deletedByName,
                editedAtIso,
                pinnedAtIso,
                pinnedByUserId,
                replyTo,
                reactions,
                attachments,
                null,
                null,
                null,
                null);
    }

    public static ChatStreamEvent typing(
            String chatId,
            String senderId,
            String senderName,
            String senderInitials,
            String senderGender,
            boolean typing) {
        return new ChatStreamEvent(
                "typing",
                chatId,
                null,
                null,
                senderId,
                senderName,
                senderInitials,
                senderGender,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                typing,
                null,
                null,
                null);
    }

    public static ChatStreamEvent read(
            String chatId,
            String senderId,
            String senderInitials,
            String senderGender,
            String senderImageUrl,
            List<String> messageIds,
            String readAtIso,
            Integer unread) {
        return new ChatStreamEvent(
                "read",
                chatId,
                null,
                null,
                senderId,
                null,
                senderInitials,
                senderGender,
                senderImageUrl,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                messageIds,
                readAtIso,
                unread);
    }

    public ChatSocketEventDto toSocketEvent(String viewerUserId) {
        if ("typing".equalsIgnoreCase(type)) {
            return new ChatSocketEventDto(
                    "typing",
                    chatId,
                    null,
                    new ChatTypingDto(
                            senderId,
                            senderName,
                            senderInitials,
                            senderGender,
                            Boolean.TRUE.equals(typing)),
                    null,
                    null,
                    null,
                    null);
        }
        if ("read".equalsIgnoreCase(type)) {
            return new ChatSocketEventDto(
                    "read",
                    chatId,
                    null,
                    null,
                    new ChatReadReceiptDto(
                            senderId,
                            senderInitials,
                            senderGender,
                            senderImageUrl,
                            messageIds == null ? List.of() : List.copyOf(messageIds),
                            readAtIso,
                            unread),
                    null,
                    null,
                    null);
        }
        ChatMessageDto custom = viewerMessages == null ? null : viewerMessages.get(viewerUserId);
        return new ChatSocketEventDto(
                "message",
                chatId,
                custom != null ? custom : new ChatMessageDto(
                        id,
                        clientId,
                        senderId,
                        senderName,
                        senderInitials,
                        senderGender,
                        senderImageUrl,
                        text,
                        sentAtIso,
                        Objects.equals(senderId, viewerUserId),
                        readBy == null ? List.of() : List.copyOf(readBy),
                        deletedAtIso,
                        deletedByUserId,
                        deletedByName,
                        editedAtIso,
                        pinnedAtIso,
                        pinnedByUserId,
                        replyTo,
                        reactions == null ? List.of() : List.copyOf(reactions),
                        attachments == null ? List.of() : List.copyOf(attachments),
                        null),
                null,
                null,
                null,
                null,
                null);
    }
}
