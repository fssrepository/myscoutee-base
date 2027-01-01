package com.raxim.myscoutee.domain.chat.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.mongodb.client.FindIterable;
import com.mongodb.client.MongoCollection;
import com.mongodb.client.MongoCursor;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.FindOneAndUpdateOptions;
import com.mongodb.client.result.UpdateResult;
import java.util.List;
import java.util.Map;
import org.bson.Document;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

@Tag("standard")
class ChatBlockTest {
    private final MongoDatabase db = mock(MongoDatabase.class);
    private final ChatMembership membership = new ChatMembership(db, "me");
    private final Document me = new Document("userId", "me");
    private final Document peer = new Document("userId", "peer");
    private final Map<String, Document> people = Map.of("me", me, "peer", peer);
    private final UpdateResult matched = UpdateResult.acknowledged(1, 0L, null);
    private final UpdateResult absent = UpdateResult.acknowledged(0, 0L, null);

    @SuppressWarnings("unchecked")
    private MongoCollection<Document> collection(String name) {
        MongoCollection<Document> rows = mock(MongoCollection.class);
        when(db.getCollection(name)).thenReturn(rows);
        return rows;
    }

    @SuppressWarnings("unchecked")
    private void returns(MongoCollection<Document> rows, Document... values) {
        FindIterable<Document> results = mock(FindIterable.class);
        when(rows.find(any(Document.class))).thenReturn(results);
        when(results.projection(any(Document.class))).thenReturn(results);
        when(results.iterator()).thenAnswer(call -> {
            var stream = List.of(values).iterator();
            MongoCursor<Document> cursor = mock(MongoCursor.class);
            when(cursor.hasNext()).thenAnswer(ignored -> stream.hasNext());
            when(cursor.next()).thenAnswer(ignored -> stream.next());
            return cursor;
        });
    }

    @Test
    void blockArchivesOnlyDirectCopyAndRecountsAlreadyHiddenNotifications() {
        var access = collection("chatAccess");
        var rooms = collection("chats");
        var users = collection("users");
        var inbox = collection("userNotifications");
        me.put("accountUserId", " owner ");
        peer.put("accountUserId", " other ");
        var direct = new Document("_id", "direct").append("leftUserId", "me").append("rightUserId", "peer")
                .append("version", 3).append("status", "approved");
        var group = new Document(direct).append("_id", "existing").append("groupChatId", "group");
        var invite = new Document(group).append("_id", "invite").append("status", "pending").append("requestedBy", "peer");
        returns(access, group, direct, invite);
        returns(rooms, new Document("_id", "mine"));
        when(rooms.findOneAndUpdate(any(Document.class), any(Document.class), any(FindOneAndUpdateOptions.class)))
                .thenReturn(new Document("unread", 0));
        when(access.updateOne(any(Document.class), any(Document.class))).thenReturn(matched);
        when(users.updateOne(any(Document.class), any(Document.class))).thenReturn(matched);
        when(users.findOneAndUpdate(eq(new Document("userId", "me")), anyList(), any(FindOneAndUpdateOptions.class)))
                .thenReturn(new Document("contactRequestsPending", 2));
        when(inbox.updateMany(any(Document.class), any(Document.class))).thenReturn(matched, absent);
        when(inbox.countDocuments(new Document("recipientUserId", "owner").append("readAtIso", null)
                .append("hiddenByBlock", new Document("$ne", true)))).thenReturn(4L);
        var result = membership.block(people, "peer", true);
        assertThat(result.pendingCount()).isEqualTo(2);
        var keys = ArgumentCaptor.forClass(Document.class);
        verify(access, org.mockito.Mockito.times(2)).updateOne(keys.capture(), any(Document.class));
        assertThat(keys.getAllValues()).extracting(row -> row.get("_id")).containsExactly("direct", "invite");
        var query = ArgumentCaptor.forClass(Document.class);
        verify(rooms).find(query.capture());
        assertThat(query.getValue()).containsEntry("ownerUserId", "me").containsEntry("contactGroup", new Document("$ne", true));
        verify(rooms).findOneAndUpdate(eq(new Document("_id", "mine").append("ownerUserId", "me").append("archivedAtIso", null)),
                any(Document.class), any(FindOneAndUpdateOptions.class));
        verify(rooms).updateMany(any(Document.class), eq(new Document("$pull", new Document("pendingMemberIds", "me"))));
        verify(users).updateOne(new Document("userId", "me"), new Document("$addToSet", new Document("blockedUserIds", "peer")));
        var hide = new Document("$set", new Document("hiddenByBlock", true));
        verify(inbox).updateMany(new Document("recipientUserId", "owner").append("senderUserId", "peer"), hide);
        verify(inbox).updateMany(new Document("recipientUserId", "other").append("senderUserId", "me"), hide);
        verify(users).updateOne(new Document("userId", "owner"), new Document("$set", new Document("activities.notifications", 4L)));
    }

    @Test
    void unblockRemovesAllSpellingsAndPreservesReverseBlock() {
        var access = collection("chatAccess");
        var users = collection("users");
        var inbox = collection("userNotifications");
        returns(access);
        me.put("blockedUserIds", List.of(" peer ", 5, "peer", "keep"));
        peer.put("blockedUserIds", List.of(" me "));
        when(users.updateOne(any(Document.class), any(Document.class))).thenReturn(matched);
        when(inbox.updateMany(any(Document.class), any(Document.class))).thenReturn(absent);
        membership.block(people, "peer", false);
        verify(users).updateOne(new Document("userId", "me"), new Document("$pull",
                new Document("blockedUserIds", new Document("$in", List.of(" peer ", "peer")))));
        verify(inbox).updateMany(new Document("recipientUserId", "peer").append("senderUserId", "me"),
                new Document("$set", new Document("hiddenByBlock", true)));
        me.remove("blockedUserIds");
        membership.block(Map.of("me", me), "peer", false);
        verify(inbox).updateMany(new Document("recipientUserId", "peer").append("senderUserId", "me"),
                new Document("$unset", new Document("hiddenByBlock", "")));
    }

    @Test
    void missingOrForeignPeerAndFailedSaveDoNotRefreshTheInbox() {
        for (var profiles : List.of(Map.of("peer", peer), Map.of("me", me),
                Map.of("me", me, "peer", new Document(peer).append("workspaceGroupId", "foreign")))) {
            assertThatThrownBy(() -> membership.block(profiles, "peer", true)).hasMessageContaining("404");
        }
        var access = collection("chatAccess");
        var users = collection("users");
        returns(access);
        when(users.updateOne(any(Document.class), any(Document.class))).thenReturn(absent);
        assertThatThrownBy(() -> membership.block(people, "peer", true)).hasMessageContaining("503");
        verify(db, never()).getCollection("userNotifications");
    }

    @Test
    void reverseOrderAndLegacyCopiesWithoutUnreadCounts() {
        var access = collection("chatAccess");
        var rooms = collection("chats");
        var users = collection("users");
        var inbox = collection("userNotifications");
        var row = new Document("_id", "pair").append("status", "pending").append("requestedBy", "me")
                .append("leftUserId", "me").append("rightUserId", "peer");
        returns(access, row);
        returns(rooms, new Document("_id", "first"), new Document("_id", "second"));
        when(rooms.findOneAndUpdate(any(Document.class), any(Document.class), any(FindOneAndUpdateOptions.class)))
                .thenReturn(new Document()).thenReturn(new Document("unread", 1));
        when(access.updateOne(any(Document.class), any(Document.class))).thenReturn(matched);
        when(users.updateOne(any(Document.class), any(Document.class))).thenReturn(matched);
        when(users.findOneAndUpdate(eq(new Document("userId", "peer")), anyList(), any(FindOneAndUpdateOptions.class)))
                .thenReturn(new Document("contactRequestsPending", 1));
        when(inbox.updateMany(any(Document.class), any(Document.class))).thenReturn(absent);
        peer.put("blockedUserIds", List.of("me"));
        assertThat(new ChatMembership(db, "peer").block(people, "me", false).pendingCount()).isEqualTo(1);
        var query = ArgumentCaptor.forClass(Document.class);
        verify(access).find(query.capture());
        assertThat(query.getValue()).containsEntry("leftUserId", "me").containsEntry("rightUserId", "peer");
        verify(users).updateOne(new Document("userId", "peer"), new Document("$inc", new Document("activities.chats", -1)
                .append("activities.chat.all", -1).append("activities.chat.contacts", -1)));
        verify(inbox).updateMany(new Document("recipientUserId", "me").append("senderUserId", "peer"),
                new Document("$unset", new Document("hiddenByBlock", "")));
    }

    @Test
    void repeatedBlockRetiresPendingRequestWithoutRewritingList() {
        var access = collection("chatAccess");
        var rooms = collection("chats");
        var users = collection("users");
        var inbox = collection("userNotifications");
        me.put("blockedUserIds", List.of("peer"));
        var pending = new Document("_id", "pending").append("status", "pending").append("requestedBy", "me")
                .append("leftUserId", "peer").append("rightUserId", "me");
        returns(access, pending);
        returns(rooms);
        when(access.updateOne(any(Document.class), any(Document.class))).thenReturn(matched, absent);
        when(users.findOneAndUpdate(eq(new Document("userId", "peer")), anyList(), any(FindOneAndUpdateOptions.class)))
                .thenReturn(new Document("contactRequestsPending", 0));
        when(inbox.updateMany(any(Document.class), any(Document.class))).thenReturn(absent);
        assertThat(membership.block(people, "peer", true).pendingCount()).isNull();
        verify(users, never()).updateOne(any(Document.class), any(Document.class));
        assertThatThrownBy(() -> membership.block(people, "peer", true)).hasMessageContaining("409");
        pending.put("version", Long.MAX_VALUE);
        assertThatThrownBy(() -> membership.block(people, "peer", true)).hasMessageContaining("409");
    }
}
