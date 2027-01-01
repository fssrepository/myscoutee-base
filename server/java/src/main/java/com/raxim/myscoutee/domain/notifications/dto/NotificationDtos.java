package com.raxim.myscoutee.domain.notifications.dto;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;

import java.util.List;
import java.util.Map;

public final class NotificationDtos {
    private NotificationDtos() {
    }

    public record UserNotificationDto(
            String id,
            String recipientUserId,
            String kind,
            String category,
            String title,
            String message,
            String createdAtIso,
            String readAtIso,
            String senderUserId,
            String senderName,
            String senderAvatarUrl,
            String actionPath,
            String sourceType,
            String sourceId,
            Map<String, String> payload,
            Integer occurrenceCount,
            Long revision) {
    }

    private static String optionalText(Object value) {
        if (value != null && !(value instanceof String)) {
            throw new IllegalArgumentException("Expected a text field.");
        }
        return (String) value;
    }

    public record UserNotificationSyncKnownItemDto(String id, Long revision) {
        @JsonCreator
        static UserNotificationSyncKnownItemDto read(
                @JsonProperty("id") Object id, @JsonProperty("revision") Object revision) {
            if (revision != null && !(revision instanceof Integer || revision instanceof Long)) {
                throw new IllegalArgumentException("Invalid notification revision.");
            }
            return new UserNotificationSyncKnownItemDto(optionalText(id),
                    revision == null ? null : ((Number) revision).longValue());
        }
    }

    public record UserNotificationSyncBoundaryDto(String id, String createdAtIso) {
        @JsonCreator
        static UserNotificationSyncBoundaryDto read(
                @JsonProperty("id") Object id, @JsonProperty("createdAtIso") Object date) {
            return new UserNotificationSyncBoundaryDto(optionalText(id), optionalText(date));
        }
    }

    public record UserNotificationsSyncRequestDto(
            String bucket,
            Integer limit,
            List<UserNotificationSyncKnownItemDto> knownItems,
            UserNotificationSyncBoundaryDto loadedTail, String workspace) {
        @JsonCreator
        static UserNotificationsSyncRequestDto read(
                @JsonProperty("bucket") Object bucket, @JsonProperty("limit") Object limit,
                @JsonProperty("knownItems") List<UserNotificationSyncKnownItemDto> known,
                @JsonProperty("loadedTail") UserNotificationSyncBoundaryDto tail,
                @JsonProperty("workspace") Object workspace) {
            if (limit != null && !(limit instanceof Integer)) {
                throw new IllegalArgumentException("Invalid notification limit.");
            }
            return new UserNotificationsSyncRequestDto(optionalText(bucket), (Integer) limit, known, tail, optionalText(workspace));
        }

        public UserNotificationsSyncRequestDto(String bucket, Integer limit, List<UserNotificationSyncKnownItemDto> knownItems,
                UserNotificationSyncBoundaryDto loadedTail) { this(bucket, limit, knownItems, loadedTail, null); }
    }

    public record UserNotificationsSyncResponseDto(
            List<UserNotificationDto> upserts,
            List<String> removedIds,
            Long total,
            Integer unreadCount,
            Boolean muted) {
    }

    public record UserNotificationsPageResponseDto(
            List<UserNotificationDto> records,
            Long total,
            String nextCursor,
            Integer unreadCount,
            Boolean muted) {
    }

    public record UserNotificationReadResponseDto(
            UserNotificationDto notification,
            Integer unreadCount,
            @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
            Integer communityActivityDelta) {
        public UserNotificationReadResponseDto(UserNotificationDto notification, Integer unreadCount) {
            this(notification, unreadCount, null);
        }
    }

    public record UserNotificationPreferenceRequestDto(
            Boolean muted) {
        @JsonCreator
        static UserNotificationPreferenceRequestDto read(@JsonProperty("muted") Object value) {
            if (!(value instanceof Boolean muted)) {
                throw new IllegalArgumentException("Expected a boolean muted preference.");
            }
            return new UserNotificationPreferenceRequestDto(muted);
        }
    }

    public record UserNotificationPreferenceDto(
            Boolean muted) {
    }
}
