package com.raxim.myscoutee.domain.chat.service;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Set;
import com.raxim.myscoutee.domain.accounts.api.ProfileSummary;
import com.raxim.myscoutee.domain.accounts.dto.ProfileSummaryDto;
import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.chat.dto.ChatDtos.InvitationChat;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.bson.Document;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.common.util.TimeValues;
import com.raxim.myscoutee.domain.chat.document.ContactChatAccess;

@Service
public class ChatAccessService {
    private final ChatService chats;
    private final ContactPermissionService permissions;

    public ChatAccessService(ChatService chats, ContactPermissionService permissions) {
        this.chats = chats;
        this.permissions = permissions;
    }

    private String currentUser() {
        String id = chats.requireResolvedUserId(null);
        if ("anonymousUser".equals(id)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        return id;
    }

    private Map<String, Document> profiles(Collection<String> ids) {
        if (ids.isEmpty()) return Map.of();
        var query = Query.query(Criteria.where("userId").in(ids));
        query.fields().include("userId", "name", "initials", "city", "gender", "blockedUserIds",
                "workspaceGroupId", "profileStatus", "deletedAtIso", "contactRequestsPending").slice("images", 1);
        var users = new HashMap<String, Document>();
        for (var user : chats.mongoTemplate.find(query, Document.class, "users")) {
            users.put(user.getString("userId"), user);
        }
        return users;
    }

    static String text(Document user, String field) {
        return user.get(field) instanceof String value ? value.trim() : "";
    }

    static List<String> blockedIds(Document user) {
        if (!(user.get("blockedUserIds") instanceof List<?> ids)) return List.of();
        return ids.stream().filter(String.class::isInstance).map(String.class::cast)
                .map(String::trim).filter(id -> !id.isEmpty()).toList();
    }

    private static Map<String, Object> card(Document user) {
        var card = new HashMap<String, Object>();
        card.put("id", user.getString("userId"));
        String name = text(user, "name");
        card.put("name", name.isEmpty() ? "Contact" : name);
        card.put("initials", text(user, "initials"));
        card.put("city", text(user, "city"));
        card.put("avatarUrl", user.get("images") instanceof List<?> images && !images.isEmpty()
                && images.getFirst() instanceof String url ? url : "");
        return card;
    }

    public Map<String, Object> blocked(String cursor, Integer limit) {
        String id = currentUser();
        var owner = profiles(List.of(id)).getOrDefault(id, new Document());
        var ids = blockedIds(owner);
        int start = Math.min(chats.parseChatCursorOffset(cursor), ids.size());
        int end = start + Math.min(chats.normalizeChatPageLimit(limit), ids.size() - start);
        var selected = ids.subList(start, end);
        var users = profiles(selected);
        var items = selected.stream().map(key -> users.containsKey(key) ? card(users.get(key)) : Map.of("id", key)).toList();
        var page = new HashMap<String, Object>();
        page.put("items", items);
        page.put("total", ids.size());
        page.put("nextCursor", end < ids.size() ? Integer.toString(end) : null);
        return page;
    }

    private static boolean visible(ContactChatAccess row, String id, long now) {
        if ("archived".equals(row.status())) return false;
        return !StringUtils.hasLength(row.eventId()) || id.equals(row.rightUserId()) && "pending".equals(row.status())
                && (!StringUtils.hasLength(row.expiresAtIso()) || TimeValues.sortableDate(row.expiresAtIso()) > now);
    }

    private static String peerId(ContactChatAccess row, String id) {
        return id.equals(row.leftUserId()) ? row.rightUserId() : row.leftUserId();
    }

    private static Map<String, Object> record(ContactChatAccess row, Document peer) {
        var contact = card(peer);
        contact.put("userId", peer.getString("userId"));
        contact.put("gender", "woman".equals(text(peer, "gender")) ? "woman" : "man");
        contact.put("headline", "");
        contact.put("methods", List.of());
        String created = Objects.toString(row.requestedAtIso(), "");
        contact.put("createdAtIso", created);
        contact.put("updatedAtIso", Objects.toString(row.decidedAtIso(), created));
        var result = new HashMap<String, Object>();
        result.put("id", row.id());
        result.put("requestedBy", Objects.toString(row.requestedBy(), ""));
        result.put("status", Objects.toString(row.status(), ""));
        result.put("requestedAtIso", created);
        result.put("decidedAtIso", row.decidedAtIso());
        result.put("version", row.version());
        result.put("contact", contact);
        if (StringUtils.hasLength(row.eventId())) result.put("eventId", row.eventId());
        if (StringUtils.hasLength(row.message())) result.put("message", row.message());
        if (StringUtils.hasLength(row.groupChatId())) result.put("groupChatId", row.groupChatId());
        return result;
    }

    public Map<String, Object> leave(String id) {
        String actor = chats.accountUserId(currentUser());
        new ChatAccessChanges(chats).transaction(db -> {
            new ChatMembership(db, actor).leave(id);
            return null;
        });
        var counters = chats.menu(actor);
        return Map.of("chats", counters.chats(), "chatCounters", counters.chat());
    }

    public record Command(String action, String message, String groupChatId, Long version) {}

    public Map<String, Object> change(String target, Command command) {
        String actor = currentUser();
        if (target.isEmpty() || target.equals(actor)) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        var decision = new ChatAccessChanges(chats).change(actor, target, command);
        return snapshot(actor, target, decision.groupChatId(), decision.pendingCount());
    }

    static boolean available(Document owner, Document peer, Set<String> blocked) {
        return owner != null && peer != null && text(peer, "deletedAtIso").isEmpty()
                && !"deleted".equalsIgnoreCase(text(peer, "profileStatus"))
                && Objects.equals(owner.get("workspaceGroupId"), peer.get("workspaceGroupId"))
                && !blocked.contains(peer.getString("userId")) && !blockedIds(peer).contains(owner.getString("userId"));
    }

    public Map<String, Object> snapshot() {
        return snapshot(currentUser(), null, null, null);
    }

    private Map<String, Object> snapshot(String id, String target, String group, Integer updatedCount) {
        Chat room = null;
        long now = System.currentTimeMillis();
        var rows = permissions.findForUser(id).stream().filter(row -> visible(row, id, now))
                .sorted(Comparator.comparing(ContactChatAccess::requestedAtIso, Comparator.nullsLast(Comparator.reverseOrder())))
                .toList();
        var ids = new HashSet<String>();
        ids.add(id);
        rows.forEach(row -> ids.add(peerId(row, id)));
        var users = profiles(ids);
        var owner = users.get(id);
        if (owner == null) return Map.of("records", List.of(), "contacts", List.of(), "pendingCount", 0, "blockedCount", 0);
        var blocked = blockedIds(owner);
        var excluded = new HashSet<>(blocked);
        var records = new ArrayList<Map<String, Object>>();
        for (var row : rows) {
            var peer = users.get(peerId(row, id));
            if (!available(owner, peer, excluded)) continue;
            if (!StringUtils.hasLength(row.eventId()) && peer.getString("userId").equals(target)
                    && Objects.toString(row.groupChatId(), "").equals(group)) {
                boolean pending = "pending".equals(row.status()) && id.equals(row.requestedBy());
                if (pending || "approved".equals(row.status())) {
                    if (!pending && group.isEmpty()) {
                        room = chats.directChat(id, target);
                    } else {
                        String roomId = group.isEmpty()
                                ? ChatService.requestRoomId(row.leftUserId(), row.rightUserId(), row.version(), true)
                                : group;
                        room = chats.chatsRepository.findByOwnerUserIdAndChatId(id, roomId).orElse(null);
                    }
                }
            }
            records.add(record(row, peer));
        }
        int count = owner.get("contactRequestsPending") instanceof Number n ? Math.max(0, n.intValue()) : 0;
        var result = new HashMap<String, Object>();
        result.put("records", records);
        result.put("contacts", List.of());
        result.put("pendingCount", updatedCount == null ? count : updatedCount);
        result.put("blockedCount", blocked.size());
        if (room != null) {
            Map<String, ProfileSummary> members = new HashMap<>();
            for (String uid : room.getMemberIds()) {
                var user = users.get(uid);
                if (user != null) members.put(uid, chats.mongoTemplate.getConverter().read(ProfileSummaryDto.class, user));
            }
            result.put("chat", new InvitationChat(chats.toChatDto(room, members), Objects.toString(room.getEventId(), ""),
                    Objects.toString(room.getSubEventId(), ""), Objects.toString(room.getGroupId(), ""),
                    room.getCaseOfferId(), null, null));
        }
        return result;
    }
}
