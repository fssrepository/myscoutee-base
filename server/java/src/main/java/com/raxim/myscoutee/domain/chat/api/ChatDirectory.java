package com.raxim.myscoutee.domain.chat.api;

import java.util.List;
import java.util.Optional;

public interface ChatDirectory {
    String unreadVersion(String owner);
    Optional<? extends Chat> findByOwnerUserIdAndChatId(String ownerId, String chatId);
    List<? extends Chat> findByChatId(String chatId);
    static boolean isSupportCase(Chat chat) {
        return chat != null && ("supportCase".equalsIgnoreCase(java.util.Objects.toString(chat.getChannelType(), "").trim())
                || chat.getSupportCase() != null
                || java.util.Objects.toString(chat.getChatId(), "").trim().startsWith("c-support-admin-"));
    }
    interface Chat {
        Integer getUnread(); String getTitle();
        String getChatId(); String getOwnerId(); String getOwnerUserId(); String getChannelType();
        String getSupportBaseGroupId(); List<String> getMemberIds(); SupportCase getSupportCase();
    }
    interface SupportCase { String getStatus(); }
    java.util.Map<String, Integer> supportCaseCounts(String baseGroupId);
}
