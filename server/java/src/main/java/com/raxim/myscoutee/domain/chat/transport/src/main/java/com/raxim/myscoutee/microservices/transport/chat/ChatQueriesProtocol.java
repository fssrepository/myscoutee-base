package com.raxim.myscoutee.microservices.transport.chat;

import static com.raxim.myscoutee.microservices.transport.common.ProtocolFields.text;
import com.raxim.myscoutee.microservices.transport.common.ProtocolFields;

public final class ChatQueriesProtocol {
    public record Result<T>(Boolean resolved, T value) {}

    public static final String QUERYCHATBYID_1 = "/_internal/v1/chat/chat-queries/querychatbyid_1";
    public static final String QUERYCHATPAGE_1 = "/_internal/v1/chat/chat-queries/querychatpage_1";
    public static final String QUERYMESSAGESPAGE_1 = "/_internal/v1/chat/chat-queries/querymessagespage_1";
    public static final String QUERYMESSAGESPAGE_2 = "/_internal/v1/chat/chat-queries/querymessagespage_2";
    public static final String QUERYMESSAGESPAGE_3 = "/_internal/v1/chat/chat-queries/querymessagespage_3";
    public static final int MAX_REQUEST_BYTES = 2 * 1024 * 1024, MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
    public static final String AUDIENCE = "chat:chat-queries";
    private static final java.util.List<String> PATHS = java.util.List.of(
            QUERYCHATBYID_1, QUERYCHATPAGE_1, QUERYMESSAGESPAGE_1, QUERYMESSAGESPAGE_2, QUERYMESSAGESPAGE_3);
    public static boolean delegated(String path) { return PATHS.contains(path); }
    private ChatQueriesProtocol() {}
    public static String[] paths() { return PATHS.toArray(String[]::new); }
    public record Error(String code) {}
    public record Scope(Boolean active, String groupId) {
        public static Scope current() { return new Scope(com.raxim.myscoutee.domain.platform.api.JobGroupContext.isActive(), com.raxim.myscoutee.domain.platform.api.JobGroupContext.groupId()); }
    }
    private static boolean bounded(Scope scope, String... values) {
        if (scope == null || !ProtocolFields.boundedJobScope(new ProtocolFields.JobScope(scope.active(), scope.groupId()))) {
            return false;
        }
        for (String value : values) {
            if (!text(value, 8192)) return false;
        }
        return true;
    }
    public record Receipt(Boolean completed) {}
    public record QueryChatById1(Scope scope, String chatId, String requestedUserId) {}
    public static boolean valid(QueryChatById1 q) {
        return q != null && bounded(q.scope(), q.chatId(), q.requestedUserId());
    }
    public record QueryChatPage1(Scope scope, String requestedUserId, String contextFilterValue, String sortValue, String sortDirectionValue, String secondaryFilterValue, String cursor, Integer limitValue, String rangeStartIso, String rangeEndIso, Boolean adminServiceOnly, String supportCaseFilterValue) {}
    public static boolean valid(QueryChatPage1 q) {
        return q != null && bounded(q.scope(), q.requestedUserId(), q.contextFilterValue(), q.sortValue(),
                q.sortDirectionValue(), q.secondaryFilterValue(), q.cursor(), q.rangeStartIso(),
                q.rangeEndIso(), q.supportCaseFilterValue());
    }
    public record QueryMessagesPage1(Scope scope, String chatId, String requestedUserId, Integer limit, String cursor) {}
    public static boolean valid(QueryMessagesPage1 q) {
        return q != null && bounded(q.scope(), q.chatId(), q.requestedUserId(), q.cursor());
    }
    public record QueryMessagesPage2(Scope scope, String chatId, String requestedUserId, Integer limit, String cursor, String targetMessageId) {}
    public static boolean valid(QueryMessagesPage2 q) {
        return q != null && bounded(q.scope(), q.chatId(), q.requestedUserId(), q.cursor(), q.targetMessageId());
    }
    public record QueryMessagesPage3(Scope scope, String chatId, String requestedUserId, Integer limit, String cursor, String targetMessageId, @com.fasterxml.jackson.annotation.JsonProperty(required = true) @com.fasterxml.jackson.annotation.JsonSetter(nulls = com.fasterxml.jackson.annotation.Nulls.FAIL) boolean markViewed) {}
    public static boolean valid(QueryMessagesPage3 q) {
        return q != null && bounded(q.scope(), q.chatId(), q.requestedUserId(), q.cursor(), q.targetMessageId());
    }
}
