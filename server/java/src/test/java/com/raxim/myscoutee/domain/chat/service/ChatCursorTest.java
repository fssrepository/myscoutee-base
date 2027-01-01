package com.raxim.myscoutee.domain.chat.service;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Arrays;
import java.util.List;
import org.bson.Document;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;

@Tag("standard")
class ChatCursorTest {
    @Test
    void rejectsInvalidAnchorsAndRetainsMemberIdsWithoutSortValues() {
        for (String raw : Arrays.asList(null, "123", "{", "{}", "{\"id\":1}", "{\"id\":\"\"}",
                "{\"id\":\"a\",\"at\":2}", "{\"id\":\"a\"}{}")) {
            assertThat(ChatCursor.read(raw)).as(raw).isNull();
        }
        for (String n : List.of("1.0", "1e0", "true", "\"1\"", "2147483648", "-2147483649")) {
            assertThat(ChatCursor.read("{\"id\":\"a\",\"unread\":" + n + "}")).as(n).isNull();
        }
        var missing = ChatCursor.read("{\"id\":\"0\",\"at\":null,\"unread\":null}");
        assertThat(missing).isEqualTo(new ChatCursor("0", "", null));
        assertThat(missing.encode()).isEqualTo("{\"id\":\"0\"}");
        assertThat(new ChatCursor("0", null, null).encode()).isEqualTo(missing.encode());
        assertThat(ChatCursor.read(missing.encode())).isEqualTo(missing);
        for (int count : List.of(Integer.MIN_VALUE, 0, Integer.MAX_VALUE)) {
            var anchor = new ChatCursor("a", "date", count);
            assertThat(ChatCursor.read(anchor.encode())).isEqualTo(anchor);
        }
    }

    @Test
    void roomTiesAlwaysAdvanceByIdAndMissingUnreadSortsBeforeNumbers() {
        var tie = new Document("dateIso", "date").append("chatId", new Document("$gt", "id"));
        var missing = new ChatCursor("id", "date", null);
        for (boolean ascending : List.of(false, true)) {
            String operator = ascending ? "$gt" : "$lt";
            assertThat(missing.rooms(false, ascending).getCriteriaObject().getList("$or", Document.class))
                    .containsExactly(new Document("dateIso", new Document(operator, "date")), tie);
            for (Integer count : Arrays.asList(null, 2)) {
                var anchor = new ChatCursor("id", "date", count);
                var rows = anchor.rooms(true, ascending).getCriteriaObject().getList("$or", Document.class);
                assertThat(rows.get(0)).isEqualTo(new Document("dateIso", new Document("$lt", "date")).append("unread", count));
                assertThat(rows.get(1)).isEqualTo(new Document(tie).append("unread", count));
                if (count != null) {
                    assertThat(rows.get(2)).isEqualTo(new Document("unread", new Document(operator, count)));
                    if (!ascending) assertThat(rows.getLast()).isEqualTo(new Document("unread", null));
                    assertThat(rows).hasSize(ascending ? 3 : 4);
                } else if (ascending) {
                    assertThat(rows.getLast()).isEqualTo(new Document("unread", new Document("$ne", null)));
                } else {
                    assertThat(rows).hasSize(2);
                }
            }
        }
    }
}
