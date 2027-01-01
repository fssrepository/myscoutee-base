package com.raxim.myscoutee.microservices.transport.chat;

import com.raxim.myscoutee.microservices.transport.common.ProtocolFields;

public final class ChatPrivacyProtocol {
    public static final String PURGE_USER_CHAT_ACTIVITY = "/_internal/v1/chat/chat-privacy/purge-user-chat-activity";
    public static final int MAX_REQUEST_BYTES = 2 * 1024 * 1024, MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
    private ChatPrivacyProtocol() {}
    public static String[] paths() { return new String[]{PURGE_USER_CHAT_ACTIVITY}; }
    public static boolean valid(ProtocolFields.UserCommand value) { return ProtocolFields.validUserCommand(value); }
}
