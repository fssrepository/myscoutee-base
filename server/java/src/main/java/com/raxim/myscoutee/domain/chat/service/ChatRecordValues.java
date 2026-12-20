package com.raxim.myscoutee.domain.chat.service;

import org.springframework.util.StringUtils;

final class ChatRecordValues {
    private ChatRecordValues() {}

    static final String CHAT_CHANNEL_APP_SUPPORT = "appSupport";

    static final String CHAT_CHANNEL_SUPPORT_CASE = "supportCase";

    static final String MEMBER_STATUS_ACCEPTED = "accepted";

    static final String MEMBER_STATUS_PENDING = "pending";

    static int normalizeCount(Integer value) {
        return Math.max(0, value == null ? 0 : value);
    }

    static String normalizeId(String value) {
        return value == null ? "" : value.trim();
    }

    static String safeText(String value) {
        return value == null ? "" : value.trim();
    }

    static String firstNonBlank(String... values) {
        for (String value : values == null ? new String[0] : values) {
            String normalized = safeText(value);
            if (StringUtils.hasText(normalized)) {
                return normalized;
            }
        }
        return "";
    }

    static int countValue(Integer value) {
        return normalizeCount(value);
    }

    static int safePageTotal(long total) {
        return total >= Integer.MAX_VALUE ? Integer.MAX_VALUE : Math.max(0, (int) total);
    }
}
