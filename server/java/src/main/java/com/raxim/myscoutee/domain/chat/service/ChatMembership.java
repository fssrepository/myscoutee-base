package com.raxim.myscoutee.domain.chat.service;

import static com.raxim.myscoutee.domain.chat.service.ChatRecordValues.blockedIds;

import static com.raxim.myscoutee.domain.chat.service.ChatAccessService.*;
import static org.springframework.http.HttpStatus.*;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.bson.Document;
import org.springframework.web.server.ResponseStatusException;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.FindOneAndUpdateOptions;
import com.raxim.myscoutee.domain.chat.document.ContactChatAccess;
import com.raxim.myscoutee.domain.chat.mapper.ChatMessageMapper;

record ChatMembership(MongoDatabase db, String actor) {
    private static Document active() {
        return new Document("status", new Document("$in", List.of("pending", "approved")));
    }

    private static String roomId(Document row) {
        String group = text(row, "groupChatId");
        return group.isEmpty() ? ChatService.requestRoomId(text(row, "leftUserId"), text(row, "rightUserId"),
                row.get("version") instanceof Number v ? v.longValue() : null, "pending".equals(row.get("status"))) : group;
    }

    private Integer retire(Document row, String stamp) {
        long version = row.get("version") instanceof Number v ? v.longValue() : -1;
        if (version == Long.MAX_VALUE) throw new ResponseStatusException(CONFLICT);
        var key = new Document("_id", row.get("_id")).append("version", row.get("version")).append("status", row.get("status"));
        var fields = new Document("status", "archived").append("decidedAtIso", stamp).append("version", version + 1);
        var update = new Document("$set", fields).append("$unset", new Document("message", ""));
        if (db.getCollection("chatAccess").updateOne(key, update).getMatchedCount() == 0)
            throw new ResponseStatusException(CONFLICT);
        if (!"pending".equals(row.get("status"))) return null;
        String peer = text(row, Objects.equals(row.get("requestedBy"), row.get("leftUserId")) ? "rightUserId" : "leftUserId");
        if (!text(row, "groupChatId").isEmpty())
            db.getCollection("chats").updateMany(new Document("id", row.get("groupChatId"))
                    .append("archivedAtIso", null).append("pendingMemberIds", peer), new Document("$pull", new Document("pendingMemberIds", peer)));
        int count = ChatAccessChanges.pending(db, peer, -1);
        return actor.equals(peer) ? count : null;
    }

    private void archive(Document room, String stamp) {
        var key = new Document("_id", room.get("_id")).append("ownerUserId", actor).append("archivedAtIso", null);
        var fields = new Document("unread", 0).append("archivedAtIso", stamp);
        if (text(room, "lastMessageId").isEmpty() && !text(room, "lastMessage").isEmpty()) {
            var latest = db.getCollection("chatMessages")
                    .find(new Document("chatId", room.get("id")).append("sentAtIso", new Document("$lte", stamp)))
                    .sort(new Document("sentAtIso", -1).append("id", -1)).first();
            if (latest != null) {
                var files = latest.getList("attachments", Document.class, List.of());
                var first = files.isEmpty() ? null : files.getFirst();
                var summary = ChatMessageMapper.previewText(text(latest, "deletedAtIso"), text(latest, "text"),
                        first == null ? null : text(first, "type"), first == null ? null : text(first, "title"));
                if (summary.equals(room.get("lastMessage"))) fields.append("lastMessageId", latest.get("id"));
            }
        }
        var update = new Document("$set", fields)
                .append("$inc", new Document("revision", 1));
        var old = db.getCollection("chats").findOneAndUpdate(key, update,
                new FindOneAndUpdateOptions().projection(new Document("unread", 1)));
        if (old != null && old.get("unread") instanceof Number n && n.intValue() > 0) {
            int delta = -n.intValue();
            var changes = new Document("activities.chats", delta).append("activities.chat.all", delta)
                    .append("activities.chat.contacts", delta);
            db.getCollection("users").updateOne(new Document("userId", actor), new Document("$inc", changes));
        }
    }

    private Document removeMember() {
        return new Document("$pull", new Document("memberIds", actor)).append("$inc", new Document("revision", 1));
    }

    void leave(String id) {
        var rooms = db.getCollection("chats");
        var room = rooms.find(new Document("id", id).append("ownerUserId", actor)
                .append("channelType", "contact").append("memberIds", actor)).first();
        if (room == null) throw new ResponseStatusException(NOT_FOUND);
        if (!text(room, "archivedAtIso").isEmpty()) return;
        String stamp = Instant.now().toString();
        var keys = new ArrayList<String>();
        for (String field : List.of("memberIds", "pendingMemberIds")) {
            for (String member : room.getList(field, String.class, List.of())) {
                if (actor.equals(member)) continue;
                String pair = ContactChatAccess.pairId(actor, member);
                keys.add(pair);
                if (Boolean.TRUE.equals(room.get("contactGroup"))) keys.add(id + ":" + pair);
            }
        }
        if (!keys.isEmpty()) {
            for (var row : db.getCollection("chatAccess").find(active().append("_id", new Document("$in", keys)))) {
                if (id.equals(roomId(row)) && (!"pending".equals(row.get("status")) || actor.equals(row.get("requestedBy"))))
                    retire(row, stamp);
            }
        }
        rooms.updateMany(new Document("id", id).append("ownerUserId", new Document("$ne", actor))
                .append("memberIds", actor).append("archivedAtIso", null), removeMember());
        archive(room, stamp);
    }

    ChatAccessChanges.Result block(Map<String, Document> people, String target, boolean block) {
        var owner = people.get(actor);
        var peer = people.get(target);
        if (owner == null) throw new ResponseStatusException(NOT_FOUND);
        boolean existing = blockedIds(owner).contains(target);
        if (!existing && block && (peer == null || !Objects.equals(owner.get("workspaceGroupId"), peer.get("workspaceGroupId"))))
            throw new ResponseStatusException(NOT_FOUND);
        Integer count = null;
        if (existing || block) {
            String stamp = Instant.now().toString();
            String left = actor.compareTo(target) < 0 ? actor : target;
            var query = active().append("leftUserId", left).append("rightUserId", left.equals(actor) ? target : actor)
                    .append("eventId", new Document("$exists", false));
            var rooms = db.getCollection("chats");
            for (var row : db.getCollection("chatAccess").find(query)) {
                if (!text(row, "groupChatId").isEmpty()) {
                    if ("approved".equals(row.get("status"))) continue;
                } else {
                    var pair = new Document("memberIds", new Document("$all", List.of(actor, target)).append("$size", 2));
                    var match = new Document("channelType", "contact").append("contactGroup", new Document("$ne", true))
                            .append("archivedAtIso", null).append("$or", List.of(new Document("id", roomId(row)), pair));
                    var clear = new Document("title", "").append("avatar", "").append("lastSenderId", "");
                    rooms.updateMany(new Document(match).append("ownerUserId", target).append("memberIds", actor),
                            removeMember().append("$set", clear));
                    for (var room : rooms.find(match.append("ownerUserId", actor)).projection(
                            new Document("id", 1).append("lastMessage", 1).append("lastMessageId", 1)))
                        archive(room, stamp);
                }
                Integer pending = retire(row, stamp);
                if (pending != null) count = pending;
            }
        }
        if (existing != block) {
            Document change;
            if (block) {
                change = new Document("$addToSet", new Document("blockedUserIds", target));
            } else {
                var matches = ((List<?>) owner.get("blockedUserIds")).stream().filter(String.class::isInstance)
                        .map(String.class::cast).filter(v -> target.equals(v.trim())).toList();
                change = new Document("$pull", new Document("blockedUserIds", new Document("$in", matches)));
            }
            if (db.getCollection("users").updateOne(new Document("userId", actor), change).getMatchedCount() != 1)
                throw new ResponseStatusException(SERVICE_UNAVAILABLE);
        }
        boolean hide = block || peer != null && blockedIds(peer).contains(actor);
        hideSender(text(owner, "accountUserId").isEmpty() ? actor : text(owner, "accountUserId"), target, hide);
        hideSender(peer == null || text(peer, "accountUserId").isEmpty() ? target : text(peer, "accountUserId"), actor, hide);
        return new ChatAccessChanges.Result(null, count);
    }

    private void hideSender(String recipient, String sender, boolean hide) {
        var rows = db.getCollection("userNotifications");
        var update = hide ? new Document("$set", new Document("hiddenByBlock", true)) : new Document("$unset", new Document("hiddenByBlock", ""));
        var key = new Document("recipientUserId", recipient).append("senderUserId", sender);
        if (rows.updateMany(key, update).getMatchedCount() == 0) return;
        long count = rows.countDocuments(new Document("recipientUserId", recipient).append("readAtIso", null)
                .append("hiddenByBlock", new Document("$ne", true)));
        db.getCollection("users").updateOne(new Document("userId", recipient),
                new Document("$set", new Document("activities.notifications", count)));
    }
}
