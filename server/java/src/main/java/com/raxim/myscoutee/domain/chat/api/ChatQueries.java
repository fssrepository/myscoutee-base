package com.raxim.myscoutee.domain.chat.api;

public interface ChatQueries<Detail, Page, Messages> {
    Detail queryChatById(String chatId, String requestedUserId);
    Page queryChatPage(
            String requestedUserId,
            String contextFilterValue,
            String sortValue,
            String sortDirectionValue,
            String secondaryFilterValue,
            String cursor,
            Integer limitValue,
            String rangeStartIso,
            String rangeEndIso,
            Boolean adminServiceOnly,
            String supportCaseFilterValue);
    Messages queryMessagesPage(
            String chatId,
            String requestedUserId,
            Integer limit,
            String cursor);
    Messages queryMessagesPage(
            String chatId, String requestedUserId, Integer limit, String cursor,
            String targetMessageId);
    Messages queryMessagesPage(
            String chatId, String requestedUserId, Integer limit, String cursor,
            String targetMessageId, boolean markViewed);
}
