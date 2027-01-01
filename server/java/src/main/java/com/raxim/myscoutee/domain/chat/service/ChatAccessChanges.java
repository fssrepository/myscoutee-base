package com.raxim.myscoutee.domain.chat.service;

import static com.raxim.myscoutee.domain.chat.service.ChatRecordValues.blockedIds;

import static com.raxim.myscoutee.domain.chat.service.ChatAccessService.*;
import static org.springframework.http.HttpStatus.*;

import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import org.bson.Document;
import org.springframework.web.server.ResponseStatusException;
import java.util.function.Function;
import org.springframework.data.mongodb.MongoDatabaseUtils;
import org.springframework.data.mongodb.MongoTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import com.mongodb.MongoException;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.FindOneAndUpdateOptions;
import com.mongodb.client.model.ReturnDocument;
import com.mongodb.client.model.UpdateOptions;
import com.raxim.myscoutee.common.util.TextValues;
import com.raxim.myscoutee.domain.chat.document.ChatMessage;
import com.raxim.myscoutee.domain.chat.document.ContactChatAccess;

final class ChatAccessChanges {
    record Result(String groupChatId, Integer pendingCount) {}
    private final ChatService chats;

    ChatAccessChanges(ChatService chats) {
        this.chats = chats;
    }

    Result change(String actor, String target, Command command) {
        return transaction(db -> write(db, actor, target, command));
    }

    <T> T transaction(Function<MongoDatabase, T> action) {
        var factory = chats.mongoTemplate.getMongoDatabaseFactory();
        var tx = new TransactionTemplate(new MongoTransactionManager(factory));
        try {
            // Bind the outbox, inbox and chat repositories to the same MongoDB session.
            return tx.execute(status -> action.apply(MongoDatabaseUtils.getDatabase(factory)));
        } catch (MongoException e) {
            boolean conflict = e.getCode() == 11000 || e.hasErrorLabel("TransientTransactionError");
            throw new ResponseStatusException(conflict ? CONFLICT : SERVICE_UNAVAILABLE, null, e);
        } catch (org.springframework.transaction.TransactionException e) {
            throw new ResponseStatusException(SERVICE_UNAVAILABLE, null, e);
        }
    }

    static Document decision(Document row, String actor, Command command, String group) {
        String action = Objects.toString(command.action(), "").trim();
        if ("request".equals(action) && !group.isEmpty()) throw new ResponseStatusException(BAD_REQUEST);
        if (row != null && !text(row, "eventId").isEmpty()) throw new ResponseStatusException(CONFLICT);
        if ("request".equals(action)) {
            if (row != null && !List.of("rejected", "archived").contains(text(row, "status"))) return null;
            String message = Objects.toString(command.message(), "").trim();
            if (message.length() > 160) throw new ResponseStatusException(BAD_REQUEST);
            var draft = new Document("status", "pending").append("requestedBy", actor)
                    .append("requestedAtIso", Instant.now().toString());
            if (!message.isEmpty()) draft.put("message", message);
            return draft;
        }
        if (!"approve".equals(action) && !"reject".equals(action)) throw new ResponseStatusException(BAD_REQUEST);
        if (row == null || actor.equals(row.get("requestedBy")) || !group.equals(text(row, "groupChatId")))
            throw new ResponseStatusException(FORBIDDEN);
        String status = "approve".equals(action) ? "approved" : "rejected";
        if (status.equals(row.get("status"))) return null;
        if (!"pending".equals(row.get("status")) || !(row.get("version") instanceof Number current)
                || !Objects.equals(command.version(), current.longValue())) throw new ResponseStatusException(CONFLICT);
        return new Document(row).append("status", status).append("decidedAtIso", Instant.now().toString());
    }

    static int pending(MongoDatabase db, String id, int delta) {
        var previous = new Document("$ifNull", List.of("$contactRequestsPending", 0));
        var next = new Document("$max", List.of(0, new Document("$add", List.of(previous, delta))));
        var updated = db.getCollection("users").findOneAndUpdate(new Document("userId", id),
                List.of(new Document("$set", new Document("contactRequestsPending", next))),
                new FindOneAndUpdateOptions().returnDocument(ReturnDocument.AFTER)
                    .projection(new Document("_id", 0).append("contactRequestsPending", 1)));
        if (updated == null) throw new ResponseStatusException(SERVICE_UNAVAILABLE);
        return ((Number) updated.get("contactRequestsPending")).intValue();
    }

    private Result write(MongoDatabase db, String actor, String target, Command command) {
        var users = db.getCollection("users");
        var people = new HashMap<String, Document>();
        var fields = new Document();
        for (String name : List.of("userId", "name", "initials", "gender", "blockedUserIds", "workspaceGroupId",
                "deletedAtIso", "profileStatus", "accountUserId")) fields.put(name, 1);
        for (var user : users.find(new Document("userId", new Document("$in", List.of(actor, target)))).projection(fields))
            people.put(user.getString("userId"), user);
        String action = Objects.toString(command.action(), "").trim();
        if ("block".equals(command.action()) || "unblock".equals(command.action()))
            return new ChatMembership(db, actor).block(people, target, "block".equals(action));
        if (!people.containsKey(actor) || !available(people.get(actor), people.get(target), new HashSet<>(blockedIds(people.get(actor)))))
            throw new ResponseStatusException(NOT_FOUND);

        var access = db.getCollection("chatAccess");
        String group = Objects.toString(command.groupChatId(), "");
        String pair = (group.isEmpty() ? "" : group + ":") + ContactChatAccess.pairId(actor, target);
        String left = actor.compareTo(target) < 0 ? actor : target;
        String right = actor.equals(left) ? target : actor;
        var key = new Document("_id", pair);
        var row = access.find(key).first();
        var draft = decision(row, actor, command, group);
        Integer count = null;
        if (draft != null) {
            if (row != null && (!(row.get("version") instanceof Number v) || v.longValue() == Long.MAX_VALUE))
                throw new ResponseStatusException(CONFLICT);
            long version = row == null ? 0L : ((Number) row.get("version")).longValue() + 1;
            draft.append("_id", pair).append("leftUserId", left).append("rightUserId", right).append("version", version);
            if (row == null) access.insertOne(draft);
            else if (access.replaceOne(key.append("version", row.get("version")), draft).getMatchedCount() != 1)
                throw new ResponseStatusException(CONFLICT);
            row = draft;
            boolean pending = "pending".equals(row.get("status"));
            String room = group.isEmpty() ? ChatService.requestRoomId(left, right, version, pending) : group;
            applyInvitation(db, row, people, room);
            int updated = pending(db, pending ? target : actor, pending ? 1 : -1);
            if (!pending) count = updated;
            chats.chatPushNotificationService.notifyAccess(actor, target, pair, version, text(row, "status"));
        }
        return new Result("reject".equals(action) ? null : group, count);
    }

    private void applyInvitation(MongoDatabase db, Document row,
            Map<String, Document> users, String id) {
        String creator = row.getString("requestedBy");
        String peer = creator.equals(row.get("leftUserId")) ? row.getString("rightUserId") : row.getString("leftUserId");
        String sent = row.getString("requestedAtIso");
        var rooms = db.getCollection("chats");
        var key = new Document("_id", chats.buildMongoId(creator, id));
        var fields = new Document("id", id).append("channelType", "contact").append("contactGroup", false)
                .append("dateIso", sent).append("revision", 1L).append("unread", 0)
                .append("lastMessage", "").append("lastSenderId", "");
        var insert = new UpdateOptions().upsert(true);
        if ("pending".equals(row.get("status"))) {
            fields.append("ownerUserId", creator).append("memberIds", List.of(creator))
                    .append("createdBy", creator).append("createdAtIso", sent)
                    .append("title", text(users.get(peer), "name")).append("avatar", text(users.get(peer), "initials"));
            if (!text(row, "message").isEmpty()) {
                var sender = users.get(creator);
                String mid = id + "-request";
                var avatar = new Document("id", creator).append("initials", text(sender, "initials")).append("gender", text(sender, "gender"));
                var time = DateTimeFormatter.ofPattern("h:mm a", Locale.US).withZone(ZoneOffset.UTC).format(Instant.parse(sent));
                var message = new Document("chatId", id).append("id", mid).append("clientId", "")
                        .append("sender", text(sender, "name").isEmpty() ? creator : text(sender, "name")).append("senderAvatar", avatar)
                        .append("text", row.getString("message")).append("sentAtIso", sent).append("time", time).append("mine", false)
                        .append("reactions", List.of()).append("readBy", List.of()).append("attachments", List.of())
                        .append("messageSenderUserIds", List.of(creator)).append("messageReadByUserIds", List.of());
                db.getCollection("chatMessages").updateOne(new Document("_id", ChatMessage.buildMongoId(id, mid)),
                        new Document("$setOnInsert", message), insert);
                fields.append("lastMessageId", mid).append("lastMessage", row.getString("message")).append("lastSenderId", creator);
            }
            rooms.updateOne(key, new Document("$setOnInsert", fields)
                    .append("$addToSet", new Document("pendingMemberIds", peer)), insert);
            return;
        }
        var active = new Document("id", id).append("archivedAtIso", null);
        var remove = new Document("$pull", new Document("pendingMemberIds", peer));
        if ("rejected".equals(row.get("status"))) {
            rooms.updateMany(new Document(active).append("pendingMemberIds", peer), remove);
            return;
        }
        var revision = new Document("revision", 1);
        var room = rooms.findOneAndUpdate(key.append("channelType", "contact").append("archivedAtIso", null),
                new Document(remove).append("$addToSet", new Document("memberIds", peer)).append("$inc", revision),
                new FindOneAndUpdateOptions().returnDocument(ReturnDocument.AFTER));
        if (room == null) throw new ResponseStatusException(CONFLICT);
        boolean group = !text(row, "groupChatId").isEmpty() || room.getBoolean("contactGroup", false);
        var members = room.getList("memberIds", String.class, List.of());
        if (group) {
            var ids = new ArrayList<>(members);
            for (var copy : rooms.find(active).projection(new Document("memberIds", 1)))
                ids.addAll(copy.getList("memberIds", String.class, List.of()));
            members = TextValues.distinctIds(ids);
        }
        if (group || members.size() > 2) {
            var excluded = new HashSet<>(blockedIds(users.get(peer)));
            for (var member : db.getCollection("users").find(new Document("userId", new Document("$in", members)))
                    .projection(new Document("userId", 1).append("blockedUserIds", 1))) {
                if (excluded.contains(member.getString("userId")) || blockedIds(member).contains(peer))
                    throw new ResponseStatusException(CONFLICT);
            }
            if (group && !room.getBoolean("contactGroup", false)) {
                var creation = new Document("contactGroup", true).append("groupCreatedBy", creator)
                        .append("groupCreatedAtIso", row.get("decidedAtIso"));
                rooms.updateMany(new Document(active).append("contactGroup", new Document("$ne", true)),
                        new Document("$set", creation));
                room.putAll(creation);
            }
        }
        var state = new Document("memberIds", members).append("invitedByUserId", creator).append("invitedAtIso", sent);
        for (String k : List.of("dateIso", "lastMessageId", "lastMessage", "lastSenderId", "lastSubjectUserId")) state.put(k, text(room, k));
        if (group) state.put("pendingMemberIds", room.getOrDefault("pendingMemberIds", List.of()));
        fields.putAll(state);
        fields.append("contactGroup", group).append("ownerUserId", peer).append("title", text(users.get(creator), "name"))
                .append("avatar", text(users.get(creator), "initials"));
        for (String k : List.of("createdBy", "createdAtIso", "groupCreatedBy", "groupCreatedAtIso"))
            if (!text(room, k).isEmpty()) fields.put(k, room.get(k));
        var target = new Document("_id", chats.buildMongoId(peer, id));
        var saved = rooms.updateOne(target, new Document("$setOnInsert", fields), insert);
        if (group) {
            if (saved.getMatchedCount() > 0) {
                rooms.updateOne(target.append("archivedAtIso", new Document("$ne", null)),
                        new Document("$set", state).append("$unset", new Document("archivedAtIso", "")).append("$inc", revision));
            }
            var missing = new Document("$not", new Document("$all", members));
            rooms.updateMany(new Document(active).append("memberIds", missing),
                    new Document("$set", new Document("contactGroup", true))
                            .append("$addToSet", new Document("memberIds", new Document("$each", members))).append("$inc", revision));
            rooms.updateMany(new Document(active).append("pendingMemberIds", peer), remove);
        }
    }
}
