package com.raxim.myscoutee.domain.chat.service;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.chat.repository.SharedChatsRepository;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.bson.Document;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.aggregation.Aggregation;
import org.springframework.data.mongodb.core.aggregation.AggregationResults;
import org.springframework.data.mongodb.core.query.Query;

class ChatDirectoryServiceTest {
    private final MongoTemplate mongo = mock(MongoTemplate.class);
    private final SharedChatsRepository rooms = mock(SharedChatsRepository.class);
    private final ChatDirectoryService directory = new ChatDirectoryService(rooms, mongo);

    @Test void ownerLookupUsesTheSelectedCopyAndRoomLookupKeepsAllCopies() {
        var mine = new Chat();
        var other = new Chat();
        when(rooms.findByOwnerUserIdAndChatId("me", "room")).thenReturn(Optional.of(mine));
        when(rooms.findByChatId("room")).thenReturn(List.of(mine, other));
        assertThat(directory.findByOwnerUserIdAndChatId("me", "room")).containsSame(mine);
        assertThat(directory.findByOwnerUserIdAndChatId("absent", "room")).isEmpty();
        assertThat(directory.findByChatId("room")).containsExactly(mine, other);
    }

    @Test void unreadVersionUsesOnlyTheNewestIncomingUnreadDate() {
        when(mongo.findOne(any(Query.class), eq(Document.class), eq("chats"))).thenAnswer(call -> {
            Query query = call.getArgument(0);
            assertThat(query.getQueryObject()).isEqualTo(new Document("ownerUserId", "me")
                    .append("unread", new Document("$gt", 0)).append("lastSenderId", new Document("$ne", "me")));
            assertThat(query.getFieldsObject()).isEqualTo(new Document("dateIso", 1));
            assertThat(query.getSortObject()).isEqualTo(new Document("dateIso", -1));
            assertThat(query.getLimit()).isOne();
            return new Document("dateIso", "recent");
        }).thenReturn(null, new Document(), new Document("dateIso", 42))
                .thenThrow(new DataAccessResourceFailureException("offline"));
        assertThat(directory.unreadVersion("me")).isEqualTo("recent");
        assertThat(directory.unreadVersion("me")).isEmpty();
        assertThat(directory.unreadVersion("me")).isEmpty();
        assertThatThrownBy(() -> directory.unreadVersion("me")).isInstanceOf(ClassCastException.class);
        assertThatThrownBy(() -> directory.unreadVersion("me")).isInstanceOf(DataAccessResourceFailureException.class);
    }

    @Test void supportCountsGroupRoomsBeforeCountingStatusesInTheSelectedWorkspace() {
        when(mongo.aggregate(any(Aggregation.class), eq(Chat.class), eq(Document.class)))
                .thenAnswer(call -> {
                    Aggregation query = call.getArgument(0);
                    var pipeline = query.toPipeline(Aggregation.DEFAULT_CONTEXT);
                    assertThat(pipeline.get(0).get("$match", Document.class)).containsEntry("supportBaseGroupId", "office")
                            .containsEntry("id", new Document("$type", "string").append("$ne", ""));
                    assertThat(pipeline.get(1).get("$group", Document.class)).containsEntry("_id", "$id")
                            .containsEntry("status", new Document("$first", "$supportCase.status"));
                    assertThat(pipeline.get(2).get("$group", Document.class)).containsEntry("_id", "$status")
                            .containsEntry("count", new Document("$sum", 1));
                    return new AggregationResults<>(List.of(new Document("_id", " picked ").append("count", 2),
                            new Document("_id", "blocked").append("count", -1)), new Document());
                }).thenAnswer(call -> {
                    Aggregation query = call.getArgument(0);
                    var match = query.toPipeline(Aggregation.DEFAULT_CONTEXT).getFirst().get("$match", Document.class);
                    assertThat(match).containsEntry("supportBaseGroupId", null);
                    return new AggregationResults<Document>(List.of(), new Document());
                }).thenReturn(new AggregationResults<>(List.of(new Document("_id", "picked").append("count", "bad")), new Document()))
                .thenThrow(new DataAccessResourceFailureException("offline"));
        assertThat(directory.supportCaseCounts("office")).isEqualTo(Map.of("picked", 2, "blocked", 0));
        assertThat(directory.supportCaseCounts("")).isEmpty();
        assertThatThrownBy(() -> directory.supportCaseCounts(null)).isInstanceOf(ClassCastException.class);
        assertThatThrownBy(() -> directory.supportCaseCounts("office")).isInstanceOf(DataAccessResourceFailureException.class);
    }
}
