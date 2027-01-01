package com.raxim.myscoutee.domain.chat.service;

import static com.raxim.myscoutee.domain.chat.service.ChatAccessChanges.decision;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.raxim.myscoutee.domain.chat.service.ChatAccessService.Command;
import java.util.List;
import java.util.Map;
import org.bson.Document;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.springframework.web.server.ResponseStatusException;

@Tag("standard")
class ChatAccessChangesTest {
    private static Document pending() {
        return new Document("status", "pending").append("requestedBy", "peer")
                .append("version", 3L).append("message", "Hello").append("requestedAtIso", "earlier");
    }

    private static void rejected(int code, Document row, Command command) {
        assertThatThrownBy(() -> decision(row, "me", command, command.groupChatId()))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        error -> assertThat(error.getStatusCode().value()).isEqualTo(code));
    }

    @Test void limitsDirectMessagesAndAllowsRetriesAfterRejectionOrArchival() {
        for (String message : List.of("á".repeat(160), "🌍".repeat(80))) {
            var request = new Command(" request ", " " + message + " ", "", null);
            var draft = decision(null, "me", request, "");
            assertThat(draft).containsEntry("status", "pending").containsEntry("requestedBy", "me")
                    .containsEntry("message", message).containsKey("requestedAtIso");
            rejected(400, null, new Command("request", message + "a", "", null));
        }
        var request = new Command("request", null, "", null);
        for (String status : List.of("rejected", "archived")) {
            assertThat(decision(new Document("status", status), "me", request, ""))
                    .containsEntry("status", "pending").doesNotContainKey("message");
        }
        for (String status : List.of("pending", "approved")) {
            assertThat(decision(new Document("status", status), "me", request, "")).isNull();
        }
    }

    @Test void preservesRequestAndIgnoresDuplicateDecisions() {
        Map.of("approve", "approved", "reject", "rejected").forEach((action, status) -> {
            var row = pending().append("groupChatId", "room");
            var command = new Command(action, null, "room", 3L);
            var decided = decision(row, "me", command, "room");
            assertThat(decided).containsAllEntriesOf(new Document(row).append("status", status))
                    .containsKey("decidedAtIso");
            assertThat(row.getString("status")).isEqualTo("pending");
            assertThat(decision(decided, "me", command, "room")).isNull();
        });
    }

    @Test void rejectsInvalidTargetsAndOutdatedDecisions() {
        var approve = new Command("approve", null, "", 3L);
        var event = pending().append("eventId", "event");
        rejected(400, event, new Command("request", null, "room", null));
        rejected(409, event, approve);
        rejected(400, null, new Command(null, null, "", null));
        rejected(403, null, approve);
        rejected(403, pending().append("requestedBy", "me"), approve);
        rejected(403, pending(), new Command("approve", null, "room", 3L));
        rejected(409, pending().append("status", "archived"), approve);
        rejected(409, pending().append("version", null), approve);
        rejected(409, pending(), new Command("reject", null, "", null));
        rejected(409, pending(), new Command("approve", null, "", 2L));
    }
}
