package com.raxim.myscoutee.domain.notifications.api;

import java.util.List;

public interface ChatNotifications extends NotificationReads {
    int markChatMessagesRead(String recipientUserId, String chatId, List<String> messageIds);
    int markChatRead(String recipientUserId, String chatId);
}
