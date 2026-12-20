package com.raxim.myscoutee.domain.administration.api;

import java.util.LinkedHashMap;
import java.util.Map;

public record AdminTelemetryEvent(
        String eventKey,
        String domain,
        String entityId,
        String actorUserId,
        Long amount,
        String occurredAtIso,
        Map<String, String> tags) {

    public static Map<String, String> scopedTags(Map<String, String> tags, String groupId) {
        var scoped = new LinkedHashMap<String, String>();
        if (tags != null) {
            tags.forEach((key, value) -> {
                if (key != null && value != null && !key.trim().isBlank() && !value.trim().isBlank()) {
                    scoped.put(key.trim(), value.trim());
                }
            });
        }
        scoped.put("baseGroupId", groupId == null ? "global" : groupId);
        return scoped;
    }
}
