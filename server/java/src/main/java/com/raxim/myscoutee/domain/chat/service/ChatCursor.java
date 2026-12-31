package com.raxim.myscoutee.domain.chat.service;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import org.springframework.data.mongodb.core.query.Criteria;
import tools.jackson.databind.json.JsonMapper;
import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.chat.document.ChatMessage;

record ChatCursor(String id, String at, Integer unread) {
    private static final JsonMapper JSON = JsonMapper.builder().build();

    static ChatCursor read(String raw) {
        if (raw == null || !raw.startsWith("{")) return null;
        try {
            var node = JSON.readTree(raw);
            var id = node.path("id");
            var at = node.get("at");
            var unread = node.get("unread");
            if (!id.isString() || id.asString().isEmpty()) return null;
            if (at != null && !at.isNull() && !at.isString()) return null;
            if (unread != null && !unread.isNull() && (!unread.isIntegralNumber() || !unread.canConvertToInt())) return null;
            return new ChatCursor(id.asString(), at == null || at.isNull() ? "" : at.asString(),
                    unread == null || unread.isNull() ? null : unread.intValue());
        } catch (tools.jackson.core.JacksonException invalid) {
            return null;
        }
    }

    static ChatCursor of(Chat room) {
        return new ChatCursor(room.getChatId(), room.getDateIso(), room.getUnread());
    }

    static ChatCursor of(ChatMessage message) {
        return new ChatCursor(message.getId(), message.getSentAtIso(), null);
    }

    String encode() {
        var fields = new LinkedHashMap<String, Object>();
        fields.put("id", id);
        if (at != null && !at.isEmpty()) fields.put("at", at);
        if (unread != null) fields.put("unread", unread);
        return JSON.writeValueAsString(fields);
    }

    Criteria rooms(boolean relevance, boolean ascending) {
        var tie = Criteria.where("dateIso").is(at).and("chatId").gt(id);
        var date = Criteria.where("dateIso");
        if (!relevance) return new Criteria().orOperator(ascending ? date.gt(at) : date.lt(at), tie);
        var choices = new ArrayList<Criteria>();
        choices.add(date.lt(at).and("unread").is(unread));
        choices.add(tie.and("unread").is(unread));
        var n = Criteria.where("unread");
        if (unread != null) {
            choices.add(ascending ? n.gt(unread) : n.lt(unread));
            if (!ascending) choices.add(Criteria.where("unread").is(null));
        } else if (ascending) {
            choices.add(n.ne(null));
        }
        return new Criteria().orOperator(choices);
    }

    Criteria messages(boolean newer) {
        var date = Criteria.where("sentAtIso");
        var tie = Criteria.where("sentAtIso").is(at).and("id");
        return new Criteria().orOperator(newer ? date.gt(at) : date.lt(at), newer ? tie.gt(id) : tie.lt(id));
    }
}
