package com.raxim.myscoutee.domain.chat.service;

import static com.raxim.myscoutee.domain.chat.service.ChatMongo.documents;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.mongodb.ClientSessionOptions;
import com.mongodb.client.ClientSession;
import com.mongodb.client.MongoCollection;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.FindOneAndUpdateOptions;
import com.mongodb.client.model.UpdateOptions;
import com.mongodb.client.result.UpdateResult;
import com.raxim.myscoutee.domain.chat.service.ChatAccessService.Command;
import java.util.List;
import org.bson.Document;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.MongoDatabaseFactory;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.server.ResponseStatusException;

@Tag("standard")
class ChatInvitationTest {
    private final MongoDatabase db = mock(MongoDatabase.class);
    private final ClientSession session = mock(ClientSession.class);
    private final ChatPushNotificationService push = mock(ChatPushNotificationService.class);
    private final MongoCollection<Document> rooms = collection("chats");
    private final MongoCollection<Document> users = collection("users");
    private final MongoCollection<Document> access = collection("chatAccess");
    private final Document a = new Document("userId", "a").append("name", "Alice");
    private final Document b = new Document("userId", "b").append("name", "Bob");
    private final Document pending = new Document("status", "pending").append("requestedBy", "a")
            .append("requestedAtIso", "2026-01-03T08:00:00Z").append("version", 1L);
    private final Document room = new Document("memberIds", List.of("a", "b")).append("lastMessage", "Third").append("lastSubjectUserId", "c");
    private final UpdateResult matched = UpdateResult.acknowledged(1, 0L, null);
    private final ChatAccessChanges changes;

    @SuppressWarnings("unchecked")
    private MongoCollection<Document> collection(String name) {
        MongoCollection<Document> rows = mock(MongoCollection.class);
        when(db.getCollection(name)).thenReturn(rows);
        return rows;
    }

    ChatInvitationTest() {
        var template = mock(MongoTemplate.class);
        var factory = mock(MongoDatabaseFactory.class);
        when(template.getMongoDatabaseFactory()).thenReturn(factory);
        when(factory.getSession(any(ClientSessionOptions.class))).thenReturn(session);
        when(factory.withSession(session)).thenReturn(factory);
        when(factory.getMongoDatabase()).thenReturn(db);
        var chats = mock(ChatService.class, CALLS_REAL_METHODS);
        ReflectionTestUtils.setField(chats, "mongoTemplate", template);
        ReflectionTestUtils.setField(chats, "chatPushNotificationService", push);
        changes = new ChatAccessChanges(chats);
        var pair = documents(a, b);
        when(users.find(any(Document.class))).thenReturn(pair);
        when(users.findOneAndUpdate(any(Document.class), anyList(), any(FindOneAndUpdateOptions.class)))
                .thenReturn(new Document("contactRequestsPending", 3));
        var found = documents();
        when(access.find(any(Document.class))).thenReturn(found);
        when(found.first()).thenReturn(pending);
        when(access.replaceOne(any(Document.class), any(Document.class))).thenReturn(matched);
        when(rooms.findOneAndUpdate(any(Document.class), any(Document.class), any(FindOneAndUpdateOptions.class)))
                .thenReturn(room);
    }

    private Document insertedRoom() {
        var update = ArgumentCaptor.forClass(Document.class);
        verify(rooms).updateOne(any(Document.class), update.capture(), any(UpdateOptions.class));
        return update.getValue().get("$setOnInsert", Document.class);
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void mergesActiveCopiesAndRestoresOnlyArchivedRooms(boolean existing) {
        pending.append("groupChatId", "g");
        room.append("contactGroup", existing).append("createdBy", "c");
        if (existing) room.append("groupCreatedBy", "c").append("pendingMemberIds", List.of("e"));
        var copies = documents(new Document("memberIds", List.of("c", "a")),
                new Document("memberIds", List.of(" d ", "", "c")), new Document());
        var ids = List.of("a", "b", "c", "d");
        var roster = documents(a, b, new Document("userId", "c"));
        when(rooms.find(any(Document.class))).thenReturn(copies);
        when(users.find(new Document("userId", new Document("$in", ids)))).thenReturn(roster);
        when(rooms.updateOne(any(Document.class), any(Document.class), any(UpdateOptions.class)))
                .thenReturn(existing ? matched : UpdateResult.acknowledged(0, 0L, null));

        var result = changes.change("b", "a", new Command("approve", null, "g", 1L));

        assertThat(result).isEqualTo(new ChatAccessChanges.Result("g", 3));
        verify(session).commitTransaction();
        verify(rooms).find(new Document("id", "g").append("archivedAtIso", null));
        verify(users).find(new Document("userId", new Document("$in", ids)));
        assertThat(insertedRoom()).containsEntry("memberIds", ids).containsEntry("createdBy", "c")
                .containsEntry("groupCreatedBy", existing ? "c" : "a")
                .containsEntry("pendingMemberIds", existing ? List.of("e") : List.of());
        var restore = ArgumentCaptor.forClass(Document.class);
        verify(rooms, times(existing ? 1 : 0)).updateOne(any(Document.class), restore.capture());
        if (existing) {
            assertThat(restore.getValue().get("$set", Document.class)).doesNotContainKey("unread");
            assertThat(restore.getValue().get("$unset", Document.class)).containsKey("archivedAtIso");
        }
        var update = ArgumentCaptor.forClass(Document.class);
        verify(rooms).updateMany(argThat((Document f) -> f.containsKey("memberIds")), update.capture());
        assertThat(update.getValue()).containsEntry("$addToSet", new Document("memberIds", new Document("$each", ids)));
        verify(rooms).updateMany(any(Document.class), eq(new Document("$pull", new Document("pendingMemberIds", "b"))));
        verify(push).notifyAccess(eq("b"), eq("a"), anyString(), eq(2L), eq("approved"));
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void refusesBlocksInEitherDirection(boolean group) {
        var c = new Document("userId", "c");
        if (group) {
            pending.append("groupChatId", "g");
            var copies = documents(new Document("memberIds", List.of("c")));
            when(rooms.find(any(Document.class))).thenReturn(copies);
            b.put("blockedUserIds", List.of("c"));
        } else {
            room.put("memberIds", List.of("a", "b", "c"));
            c.put("blockedUserIds", List.of("b"));
        }
        var roster = documents(c);
        when(users.find(new Document("userId", new Document("$in", List.of("a", "b", "c"))))).thenReturn(roster);
        assertThatThrownBy(() -> changes.change("b", "a", new Command("approve", null, group ? "g" : "", 1L)))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("409");
        verify(session).abortTransaction();
        verifyNoInteractions(push);
    }

    @Test
    void directRequestCreatesOpeningMessage() {
        var found = documents();
        when(access.find(any(Document.class))).thenReturn(found);
        var messages = collection("chatMessages");
        changes.change("a", "b", new Command("request", " Hello ", null, null));
        var fields = insertedRoom();
        assertThat(fields).containsEntry("title", "Bob").containsEntry("memberIds", List.of("a"))
                .containsEntry("lastMessage", "Hello");
        var message = ArgumentCaptor.forClass(Document.class);
        verify(messages).updateOne(any(Document.class), message.capture(), any(UpdateOptions.class));
        assertThat(message.getValue().get("$setOnInsert", Document.class))
                .containsEntry("sender", "Alice").containsEntry("id", fields.get("lastMessageId"));
    }

    @Test
    void directApprovalUsesOriginalRoomAndLatestPreview() {
        changes.change("b", "a", new Command("approve", null, null, 1L));
        assertThat(insertedRoom()).containsEntry("id", ChatService.requestRoomId("a", "b", 1L, true))
                .containsEntry("title", "Alice").containsEntry("lastMessage", "Third").containsEntry("lastSubjectUserId", "c");
        verify(rooms, never()).updateMany(any(Document.class), any(Document.class));
    }

    @Test
    void rejectionOnlyClearsPendingMember() {
        var result = changes.change("b", "a", new Command("reject", null, null, 1L));
        assertThat(result).isEqualTo(new ChatAccessChanges.Result(null, 3));
        verify(rooms).updateMany(any(Document.class), eq(new Document("$pull", new Document("pendingMemberIds", "b"))));
        verifyNoMoreInteractions(rooms);
    }

    private void fails(int status, String action) {
        assertThatThrownBy(() -> changes.change("b", "a", new Command(action, null, null, 1L)))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        error -> assertThat(error.getStatusCode().value()).isEqualTo(status));
        verifyNoInteractions(push);
    }

    @Test
    void rejectsMissingProfilesBeforeChangingPermissions() {
        var noActor = documents(a);
        var noPeer = documents(b);
        when(users.find(any(Document.class))).thenReturn(noActor).thenReturn(noPeer);
        fails(404, "request");
        fails(404, "request");
        var empty = documents();
        when(users.find(any(Document.class))).thenReturn(empty);
        fails(404, "block");
        fails(404, "unblock");
        verifyNoInteractions(rooms);
    }

    @Test
    void ignoresDuplicatesAndConflictsOnMissingVersionOverflowOrConcurrentReplacement() {
        assertThat(changes.change("b", "a", new Command("request", null, null, null)))
                .isEqualTo(new ChatAccessChanges.Result("", null));
        pending.put("status", "rejected");
        pending.remove("version");
        fails(409, "request");
        pending.put("version", Long.MAX_VALUE);
        fails(409, "request");
        pending.put("version", 1L);
        when(access.replaceOne(any(Document.class), any(Document.class)))
                .thenReturn(UpdateResult.acknowledged(0, 0L, null));
        fails(409, "request");
        verifyNoInteractions(rooms);
    }

    @Test
    void translatesDriverErrorsAndTransactionFailures() {
        var conflict = new com.mongodb.MongoException("write conflict");
        conflict.addLabel("TransientTransactionError");
        when(users.find(any(Document.class)))
                .thenThrow(new com.mongodb.MongoException(11000, "duplicate"))
                .thenThrow(conflict)
                .thenThrow(new com.mongodb.MongoException("storage"))
                .thenThrow(new org.springframework.transaction.TransactionSystemException("transaction"));
        fails(409, "request");
        fails(409, "request");
        fails(503, "request");
        fails(503, "request");
        verify(session, times(4)).abortTransaction();
    }

    @Test
    void conflictsOnMissingRoomAndFailsOnMissingCounter() {
        when(rooms.findOneAndUpdate(any(Document.class), any(Document.class), any(FindOneAndUpdateOptions.class)))
                .thenReturn(null);
        fails(409, "approve");
        when(users.findOneAndUpdate(any(Document.class), anyList(), any(FindOneAndUpdateOptions.class)))
                .thenReturn(null);
        fails(503, "reject");
        verify(session, times(2)).abortTransaction();
    }

    @Test
    void checksAdditionalDirectMembersWithoutConvertingTheRoom() {
        room.put("memberIds", List.of("a", "b", "c"));
        changes.change("b", "a", new Command("approve", null, null, 1L));
        assertThat(insertedRoom()).containsEntry("contactGroup", false);
        verify(users).find(new Document("userId", new Document("$in", List.of("a", "b", "c"))));
        verify(rooms, never()).updateMany(any(Document.class), any(Document.class));
    }

    @Test
    void repeatsRequestWithoutOpeningMessageAfterRejection() {
        pending.put("status", "rejected");
        changes.change("b", "a", new Command("request", null, null, null));
        assertThat(insertedRoom()).containsEntry("ownerUserId", "b").doesNotContainKey("lastMessageId");
    }

    @Test
    void missingSenderNameFallsBackToId() {
        pending.put("status", "archived");
        b.remove("name");
        var messages = collection("chatMessages");
        changes.change("b", "a", new Command("request", "Hello", null, null));
        var update = ArgumentCaptor.forClass(Document.class);
        verify(messages).updateOne(any(Document.class), update.capture(), any(UpdateOptions.class));
        assertThat(update.getValue().get("$setOnInsert", Document.class)).containsEntry("sender", "b");
    }

    @Test
    void unblockDispatchesToMembershipInsideTransaction() {
        var notices = collection("userNotifications");
        when(notices.updateMany(any(Document.class), any(Document.class)))
                .thenReturn(UpdateResult.acknowledged(0, 0L, null));
        assertThat(changes.change("b", "a", new Command("unblock", null, null, null)))
                .isEqualTo(new ChatAccessChanges.Result(null, null));
        verify(notices, times(2)).updateMany(any(Document.class), any(Document.class));
        verify(session).commitTransaction();
    }

    @Test
    void rechecksMembershipWhenOriginalRoomBecameAGroup() {
        room.put("contactGroup", true);
        var copies = documents(new Document("memberIds", List.of("c")));
        when(rooms.find(any(Document.class))).thenReturn(copies);
        when(rooms.updateOne(any(Document.class), any(Document.class), any(UpdateOptions.class))).thenReturn(matched);
        changes.change("b", "a", new Command("approve", null, null, 1L));
        assertThat(insertedRoom()).containsEntry("contactGroup", true).containsEntry("memberIds", List.of("a", "b", "c"));
    }
}
