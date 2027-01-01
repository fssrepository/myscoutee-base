package com.raxim.myscoutee.domain.chat.api;

import java.util.List;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageAttachmentDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageReplyDto;

/** Application-owned chat rules used by the shared WebSocket and call handlers. */
public interface ChatSocketActions {
    boolean hasChatAccess(String chatId, String userId);
    default String authorizedSocketActor(String chatId, String profileId) {
        return hasChatAccess(chatId, profileId) ? profileId : null;
    }
    boolean canModerateCall(String chatId, String userId);
    void sendTypingSignal(String chatId, String userId, Boolean typing);
    void markMessagesRead(String chatId, String userId, List<String> messageIds);
    ChatMessageDto sendMessage(String chatId, String userId, String text, String clientId,
            ChatMessageReplyDto replyTo, List<ChatMessageAttachmentDto> attachments);
    ChatMessageDto editMessage(String chatId, String userId, String messageId, String text);
    ChatMessageDto deleteMessage(String chatId, String userId, String messageId);
    ChatMessageDto pinMessage(String chatId, String userId, String messageId, Boolean pinned);
    ChatMessageDto reactToMessage(String chatId, String userId, String messageId, String emoji);
    ChatMessageDto updateMessageAttachments(String chatId, String userId, String messageId,
            List<ChatMessageAttachmentDto> attachments);
}
