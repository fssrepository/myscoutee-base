package com.raxim.myscoutee.domain.chat.service;

import com.raxim.myscoutee.domain.accounts.service.HomeUserProfileService;
import com.raxim.myscoutee.domain.administration.api.AdministratorClassification;
import com.raxim.myscoutee.domain.administration.service.AdminTelemetryService;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import com.raxim.myscoutee.domain.accounts.api.ChatCounters;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageReplyDto;
import static org.mockito.Mockito.mockConstruction;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.ArrayList;
import java.util.concurrent.atomic.AtomicReference;

import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import org.bson.Document;
import com.raxim.myscoutee.domain.chat.controller.ChatAccessController;
import com.raxim.myscoutee.domain.chat.dto.ChatDtos.InvitationChat;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageAttachmentDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import com.raxim.myscoutee.domain.accounts.dto.ProfileSummaryDto;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.data.domain.Pageable;
import org.springframework.data.mongodb.core.BulkOperations;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.aggregation.Aggregation;
import org.springframework.data.mongodb.core.aggregation.AggregationResults;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.aggregation.AggregationUpdate;
import org.springframework.data.mongodb.core.query.Update;
import com.mongodb.client.FindIterable;
import com.mongodb.client.MongoCollection;
import com.mongodb.client.MongoCursor;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.FindOneAndUpdateOptions;
import com.mongodb.client.result.UpdateResult;

import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.chat.document.ContactChatAccess;
import com.raxim.myscoutee.domain.chat.document.ChatMessage;
import com.raxim.myscoutee.domain.accounts.document.Users;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatAvatarRecord;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatReadAvatarRecord;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserChatCountersDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserMenuCountersDto;
import com.raxim.myscoutee.domain.chat.repository.ChatMessagesRepository;
import com.raxim.myscoutee.domain.chat.repository.ChatsRepository;
import com.raxim.myscoutee.domain.accounts.repository.UsersRepository;
import com.raxim.myscoutee.domain.access.security.AccessControlService;
import com.raxim.myscoutee.domain.access.api.AccessPolicyKeys;
import com.raxim.myscoutee.domain.chat.mapper.ChatMapper;
import com.raxim.myscoutee.domain.chat.mapper.ChatMessageMapper;
import com.raxim.myscoutee.domain.chat.controller.ChatsController;
import com.raxim.myscoutee.domain.chat.controller.ChatsController.ContactChatRequest;
import com.raxim.myscoutee.domain.notifications.service.UserNotificationService;

@ExtendWith(MockitoExtension.class)
@org.junit.jupiter.api.Tag("standard")
class ChatServiceTest {
    @Mock
    private ChatsRepository chatsRepository;
    @Mock
    private ChatMessagesRepository chatMessagesRepository;
    @Mock
    private MongoTemplate mongoTemplate;
    @Mock
    private BulkOperations bulkOperations;
    @Mock
    private BulkOperations userCounterBulkOperations;
    @Mock
    private UsersRepository usersRepository;
    @Mock
    private HomeUserProfileService homeUserProfileService;
    @Mock
    private com.raxim.myscoutee.domain.accounts.api.SelectedProfile selectedProfile;
    @Mock
    private ChatStreamPublisher chatStreamPublisher;
    @Mock
    private ChatPushNotificationService chatPushNotificationService;
    @Mock
    private UserNotificationService userNotificationService;
    @Mock
    private AdminTelemetryService adminTelemetryService;
    @Mock
    private AdministratorClassification adminMenuCounterService;
    @Mock
    private AccessControlService accessControlService;

    @Mock
    private com.raxim.myscoutee.domain.accounts.api.AccountDevices devices;
    private ChatService service;

    @BeforeEach
    void setUp() {
        org.mockito.Mockito.lenient().when(accessControlService.resolveChatActorUserId(any(), any()))
                .thenAnswer(call -> call.getArgument(1));
        service = new ChatService(chatsRepository, chatMessagesRepository, mongoTemplate,
                profileDirectory(), homeUserProfileService,
                chatStreamPublisher, chatPushNotificationService, userNotificationService,
                adminTelemetryService, adminMenuCounterService, accessControlService,
                new ChatMapper(), new ChatMessageMapper(profileDirectory(), java.util.Optional.empty()), devices, null, null);
        org.springframework.test.util.ReflectionTestUtils.setField(service, "chatCounters",
                new com.raxim.myscoutee.domain.accounts.service.AccountChatCounterService(mongoTemplate));
        org.springframework.test.util.ReflectionTestUtils.setField(service, "selectedProfile", selectedProfile);
    }

    @AfterEach
    void tearDown() { service.shutdownChatWriteExecutor(); }

    @Mock
    private ContactPermissionService contactPermissions;

    private static ContactChatAccess eventRequest(String key, String peer, String status, String expires) {
        return new ContactChatAccess(key, peer, "b", peer, status, "2026-02-01", null, 2L,
                "e", expires, null, null);
    }

    @Test
    @SuppressWarnings("unchecked")
    void chatSnapshotFiltersInvisibleRequestsAndPeers() {
        when(selectedProfile.resolveSelectedUserId(null)).thenReturn("b");
        when(contactPermissions.findForUser("b")).thenReturn(List.of(
                eventRequest("expired", "a", "pending", "2000-01-01T00:00:00Z"),
                eventRequest("closed", "a", "approved", null),
                new ContactChatAccess("outgoing", "b", "a", "b", "pending", "2026-01-01", null, 1L, "e", null, null, null),
                eventRequest("archived", "a", "archived", null),
                new ContactChatAccess("group", "b", "a", "b", "approved", "2026-01-01", "2026-01-02", 3L, null, null, "Hello", "g"),
                eventRequest("active", "a", "pending", "2999-01-01T00:00:00Z"),
                eventRequest("missing", "x", "pending", null),
                eventRequest("deleted", "deleted", "pending", null),
                eventRequest("old", "old", "pending", null),
                eventRequest("hidden", "z", "pending", null),
                eventRequest("blocked", "blocked", "pending", null),
                eventRequest("foreign", "foreign", "pending", null)));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users"))).thenReturn(List.of(
                new Document("userId", "b").append("blockedUserIds", List.of(" z ", 1, "")).append("contactRequestsPending", 1),
                new Document("userId", "a").append("gender", " woman ").append("images", List.of(new Document("private", true))),
                new Document("userId", "deleted").append("profileStatus", "DELETED"),
                new Document("userId", "old").append("deletedAtIso", "yesterday"), new Document("userId", "z"),
                new Document("userId", "blocked").append("blockedUserIds", List.of(" b ")),
                new Document("userId", "foreign").append("workspaceGroupId", "other")));
        var controller = new ChatAccessController(new ChatAccessService(service, contactPermissions));
        var result = controller.snapshot();
        assertThat(result).containsEntry("contacts", List.of()).containsEntry("pendingCount", 1)
                .containsEntry("blockedCount", 1).doesNotContainKey("chat");
        var records = (List<Map<String, Object>>) result.get("records");
        assertThat(records).extracting(r -> r.get("id")).containsExactly("active", "group");
        assertThat(records.getFirst()).containsEntry("eventId", "e");
        assertThat((Map<String, Object>) records.getFirst().get("contact"))
                .containsEntry("name", "Contact").containsEntry("gender", "woman")
                .containsEntry("avatarUrl", "").containsEntry("updatedAtIso", "2026-02-01");
        assertThat(records.getLast()).containsEntry("message", "Hello").containsEntry("groupChatId", "g");
        assertThat((Map<String, Object>) records.getLast().get("contact")).containsEntry("updatedAtIso", "2026-01-02");
    }

    @Test
    void chatSnapshotOnlyShowsStillVisibleRoomAfterCommit() {
        when(selectedProfile.resolveSelectedUserId(null)).thenReturn("b");
        var controller = new ChatAccessController(new ChatAccessService(service, contactPermissions));
        var request = new ChatAccessService.Command("request", null, null, null);
        var approve = new ChatAccessService.Command("approve", null, null, 3L);
        var group = new ChatAccessService.Command("approve", null, "g", 3L);
        var reject = new ChatAccessService.Command("reject", null, "g", 3L);
        var owner = new Document("userId", "b");
        var peer = new Document("userId", "a").append("images", List.of());
        var pending = new ContactChatAccess("pair", "a", "b", "b", "pending", "2026-01-01", null, 3L);
        var approved = new ContactChatAccess("pair", "a", "b", "a", "approved", "2026-01-01", null, 4L);
        var grouped = new ContactChatAccess("g", "a", "b", "a", "approved", "2026-01-01", null, 4L, null, null, null, "g");
        var hidden = new ContactChatAccess("other", "other", "b", "b", "approved", "2026-01-01", null, 3L);
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users")))
                .thenReturn(List.of(owner, peer, new Document("userId", "other").append("blockedUserIds", List.of("b"))));
        when(contactPermissions.findForUser("b")).thenReturn(List.of(
                new ContactChatAccess("incoming", "a", "b", "a", "pending", "2026-01-01", null, 3L),
                new ContactChatAccess("rejected", "a", "b", "a", "rejected", "2026-01-01", null, 3L),
                hidden,
                eventRequest("event", "a", "pending", null), grouped))
                .thenReturn(List.of(pending)).thenReturn(List.of(pending)).thenReturn(List.of(approved))
                .thenReturn(List.of(approved)).thenReturn(List.of(grouped, hidden));
        try (var changes = mockConstruction(ChatAccessChanges.class, (change, context) ->
                when(change.change(eq("b"), eq("a"), any())).thenAnswer(call -> {
                    ChatAccessService.Command command = call.getArgument(2);
                    return new ChatAccessChanges.Result("reject".equals(command.action()) ? null :
                            java.util.Objects.toString(command.groupChatId(), ""), 2);
                }))) {
            assertThat(controller.change(" a ", request)).doesNotContainKey("chat");
            peer.put("blockedUserIds", List.of("b"));
            assertThat(controller.change("a", request)).doesNotContainKey("chat");
            verify(chatsRepository, never()).findByOwnerUserIdAndChatId(anyString(), anyString());
            verify(mongoTemplate, never()).find(any(Query.class), eq(Chat.class));
            peer.remove("blockedUserIds");
            var converter = mock(org.springframework.data.mongodb.core.convert.MongoConverter.class);
            when(mongoTemplate.getConverter()).thenReturn(converter);
            when(converter.read(eq(ProfileSummaryDto.class), any(Document.class))).thenAnswer(call -> {
                Document user = call.getArgument(1);
                return new ProfileSummaryDto(user.getString("userId"), null, null, null, null, null, null,
                        null, "Name", null, null, null, null, null, "N", null, List.of());
            });
            var room = chat("c-contact-YQpi.4", "b", 0);
            room.setMemberIds(List.of("a", "b", "missing"));
            when(chatsRepository.findByOwnerUserIdAndChatId("b", room.getChatId())).thenReturn(Optional.of(room));
            var result = controller.change("a", request);
            assertThat(result).containsEntry("pendingCount", 2);
            assertThat(((InvitationChat) result.get("chat")).chat().id()).isEqualTo(room.getChatId());
            when(mongoTemplate.find(any(Query.class), eq(Chat.class))).thenReturn(List.of(room))
                    .thenReturn(List.of(room, chat(room.getChatId(), "a", 0)));
            assertThat(controller.change("a", approve)).doesNotContainKey("chat");
            assertThat(controller.change("a", approve)).containsKey("chat");
            var shared = chat("g", "b", 0);
            shared.setMemberIds(List.of("a", "b", "other"));
            shared.setChannelType("contact");
            shared.setContactGroup(true);
            shared.setLastSenderId("other");
            when(chatsRepository.findByOwnerUserIdAndChatId("b", "g")).thenReturn(Optional.of(shared));
            var visible = ((InvitationChat) controller.change("a", group).get("chat")).chat();
            assertThat(visible.id()).isEqualTo("g");
            assertThat(visible.memberIds()).containsExactly("a", "b");
            assertThat(visible.title()).isEmpty();
            assertThat(visible.lastSenderId()).isEmpty();
            assertThat(controller.change("a", reject)).doesNotContainKey("chat");
            verify(chatsRepository).findByOwnerUserIdAndChatId("b", "g");
        }
    }

    @Test
    void chatSnapshotRejectsInvalidTargetsAndHandlesMissingOwner() {
        when(selectedProfile.resolveSelectedUserId(null)).thenReturn("b");
        var controller = new ChatAccessController(new ChatAccessService(service, contactPermissions));
        for (String target : List.of(" ", "b")) {
            assertThatThrownBy(() -> controller.change(target, new ChatAccessService.Command("request", null, null, null)))
                    .isInstanceOf(org.springframework.web.server.ResponseStatusException.class)
                    .hasMessageContaining("404");
        }
        assertThat(ChatAccessService.available(null, new Document("userId", "a"), java.util.Set.of())).isFalse();
        assertThat(controller.snapshot()).containsEntry("records", List.of()).containsEntry("pendingCount", 0)
                .containsEntry("blockedCount", 0).doesNotContainKey("chat");
    }

    @Test
    @SuppressWarnings("unchecked")
    void chatLeaveUsesTheAuthenticatedAccountAndOnlyRelatedPermissions() {
        var db = mock(MongoDatabase.class);
        MongoCollection<Document> rooms = mock(MongoCollection.class);
        MongoCollection<Document> access = mock(MongoCollection.class);
        MongoCollection<Document> users = mock(MongoCollection.class);
        when(db.getCollection("chats")).thenReturn(rooms);
        when(db.getCollection("chatAccess")).thenReturn(access);
        when(db.getCollection("users")).thenReturn(users);
        var profile = mock(Users.class);
        when(profile.getAccountUserId()).thenReturn("me");
        when(usersRepository.findByUserId("profile")).thenReturn(Optional.of(profile));
        when(selectedProfile.resolveSelectedUserId(null)).thenReturn("profile");
        var room = new Document("_id", "mine").append("id", "room").append("ownerUserId", "me")
                .append("memberIds", List.of("me", "peer")).append("contactGroup", true)
                .append("pendingMemberIds", List.of("other"));
        FindIterable<Document> copies = mock(FindIterable.class);
        when(rooms.find(new Document("id", "room").append("ownerUserId", "me").append("channelType", "contact")
                .append("memberIds", "me"))).thenReturn(copies);
        when(copies.first()).thenReturn(room).thenReturn(new Document(room).append("archivedAtIso", "2026-03-09"));
        FindIterable<Document> records = mock(FindIterable.class);
        MongoCursor<Document> cursor = mock(MongoCursor.class);
        when(access.find(any(Document.class))).thenReturn(records);
        when(records.iterator()).thenReturn(cursor);
        when(cursor.hasNext()).thenReturn(true, true, true, false);
        when(cursor.next()).thenReturn(
                new Document("_id", "direct").append("leftUserId", "me").append("rightUserId", "peer").append("status", "approved"),
                new Document("_id", "incoming").append("groupChatId", "room").append("requestedBy", "other").append("status", "pending"),
                new Document("_id", "current").append("groupChatId", "room").append("status", "approved").append("version", 1));
        when(access.updateOne(any(Document.class), any(Document.class))).thenReturn(UpdateResult.acknowledged(1, 1L, null));
        when(rooms.findOneAndUpdate(any(Document.class), any(Document.class), any(FindOneAndUpdateOptions.class)))
                .thenReturn(new Document("unread", 2));
        var counters = new UserChatCountersDto(3, 1, null, 2);
        when(homeUserProfileService.queryMenuCounters("me")).thenReturn(new UserMenuCountersDto(3, counters, 0));
        var controller = new ChatAccessController(new ChatAccessService(service, contactPermissions));
        try (var changes = mockConstruction(ChatAccessChanges.class, (change, context) ->
                when(change.transaction(any())).thenAnswer(call -> {
                    java.util.function.Function<MongoDatabase, ?> write = call.getArgument(0);
                    return write.apply(db);
                }))) {
            for (int attempt = 0; attempt < 2; attempt++)
                assertThat(controller.leave("room")).containsEntry("chats", 3).containsEntry("chatCounters", counters);
        }
        var filter = ArgumentCaptor.forClass(Document.class);
        verify(access).find(filter.capture());
        assertThat(filter.getValue().get("_id", Document.class).getList("$in", String.class))
                .containsExactlyInAnyOrder("2:mepeer", "room:2:mepeer", "2:meother", "room:2:meother");
        var change = ArgumentCaptor.forClass(Document.class);
        verify(access).updateOne(eq(new Document("_id", "current").append("version", 1).append("status", "approved")), change.capture());
        assertThat(change.getValue().get("$set", Document.class)).containsEntry("status", "archived").containsEntry("version", 2L);
        verify(rooms).updateMany(eq(new Document("id", "room").append("ownerUserId", new Document("$ne", "me"))
                .append("memberIds", "me").append("archivedAtIso", null)), eq(new Document("$pull", new Document("memberIds", "me"))
                .append("$inc", new Document("revision", 1))));
        verify(rooms).findOneAndUpdate(any(Document.class), any(Document.class), any(FindOneAndUpdateOptions.class));
        verify(users).updateOne(new Document("userId", "me"), new Document("$inc", new Document("activities.chats", -2)
                .append("activities.chat.all", -2).append("activities.chat.contacts", -2)));
    }

    @Test
    @SuppressWarnings("unchecked")
    void chatLeaveLinksOnlyMatchingLegacyPreviewsAtDeparture() {
        var db = mock(MongoDatabase.class);
        MongoCollection<Document> rooms = mock(MongoCollection.class);
        MongoCollection<Document> messages = mock(MongoCollection.class);
        when(db.getCollection("chats")).thenReturn(rooms);
        when(db.getCollection("chatMessages")).thenReturn(messages);
        var room = new Document("_id", "mine").append("id", "room").append("memberIds", List.of("me"))
                .append("lastMessage", "Sent an image");
        FindIterable<Document> copies = mock(FindIterable.class);
        when(rooms.find(any(Document.class))).thenReturn(copies);
        when(copies.first()).thenReturn(room);
        FindIterable<Document> latest = mock(FindIterable.class);
        when(messages.find(any(Document.class))).thenReturn(latest);
        when(latest.sort(new Document("sentAtIso", -1).append("id", -1))).thenReturn(latest);
        var image = new Document("id", "m").append("attachments", List.of(new Document("type", "image")));
        when(latest.first()).thenReturn(image, new Document("text", "other"), null);
        var membership = new ChatMembership(db, "me");
        for (int i = 0; i < 3; i++) membership.leave("room");
        room.append("lastMessageId", "known");
        membership.leave("room");
        var query = ArgumentCaptor.forClass(Document.class);
        verify(messages, times(3)).find(query.capture());
        var updates = ArgumentCaptor.forClass(Document.class);
        verify(rooms, times(4)).findOneAndUpdate(any(Document.class), updates.capture(), any(FindOneAndUpdateOptions.class));
        for (int i = 0; i < 4; i++) {
            var fields = updates.getAllValues().get(i).get("$set", Document.class);
            if (i == 0) assertThat(fields).containsEntry("lastMessageId", "m");
            else assertThat(fields).doesNotContainKey("lastMessageId");
            if (i < 3) assertThat(query.getAllValues().get(i)).isEqualTo(new Document("chatId", "room")
                    .append("sentAtIso", new Document("$lte", fields.get("archivedAtIso"))));
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void chatLeaveMissingRoomAndLastMember() {
        var db = mock(MongoDatabase.class);
        MongoCollection<Document> rooms = mock(MongoCollection.class);
        when(db.getCollection("chats")).thenReturn(rooms);
        FindIterable<Document> copies = mock(FindIterable.class);
        when(rooms.find(any(Document.class))).thenReturn(copies);
        when(copies.first()).thenReturn(null).thenReturn(new Document("_id", "mine").append("memberIds", List.of("me")));
        var membership = new ChatMembership(db, "me");
        assertThatThrownBy(() -> membership.leave("room")).hasMessageContaining("404");
        membership.leave("room");
        verify(db, never()).getCollection("chatAccess");
        verify(db, never()).getCollection("users");
        verify(rooms).updateMany(any(Document.class), any(Document.class));
    }

    @Test
    @SuppressWarnings("unchecked")
    void chatLeaveWithdrawsOnlyTheOutgoingDirectRequest() {
        var db = mock(MongoDatabase.class);
        MongoCollection<Document> rooms = mock(MongoCollection.class);
        MongoCollection<Document> access = mock(MongoCollection.class);
        MongoCollection<Document> users = mock(MongoCollection.class);
        when(db.getCollection("chats")).thenReturn(rooms);
        when(db.getCollection("chatAccess")).thenReturn(access);
        when(db.getCollection("users")).thenReturn(users);
        FindIterable<Document> copies = mock(FindIterable.class);
        when(rooms.find(any(Document.class))).thenReturn(copies);
        when(copies.first()).thenReturn(new Document("_id", "mine").append("memberIds", List.of("me", "peer")));
        FindIterable<Document> records = mock(FindIterable.class);
        MongoCursor<Document> cursor = mock(MongoCursor.class);
        when(access.find(any(Document.class))).thenReturn(records);
        when(records.iterator()).thenReturn(cursor);
        when(cursor.hasNext()).thenReturn(true, false);
        when(cursor.next()).thenReturn(new Document("_id", "direct").append("leftUserId", "me").append("rightUserId", "peer")
                .append("status", "pending").append("requestedBy", "me").append("version", 1));
        when(access.updateOne(any(Document.class), any(Document.class))).thenReturn(UpdateResult.acknowledged(1, 1L, null));
        when(users.findOneAndUpdate(eq(new Document("userId", "peer")), anyList(), any(FindOneAndUpdateOptions.class)))
                .thenReturn(new Document("contactRequestsPending", 0));
        new ChatMembership(db, "me").leave(ChatService.requestRoomId("me", "peer", 1L, true));
        verify(access).updateOne(eq(new Document("_id", "direct").append("version", 1).append("status", "pending")),
                any(Document.class));
        verify(rooms).updateMany(any(Document.class), any(Document.class));
    }

    @Test
    void chatLeaveDoesNotReturnStaleCountersOnStorageFailure() throws Exception {
        when(selectedProfile.resolveSelectedUserId(null)).thenReturn("anonymousUser", "me");
        var mvc = MockMvcBuilders.standaloneSetup(new ChatAccessController(new ChatAccessService(service, contactPermissions))).build();
        var leave = org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post("/activities/chats/room/leave");
        mvc.perform(leave).andExpect(status().isUnauthorized());
        try (var changes = mockConstruction(ChatAccessChanges.class, (change, context) ->
                when(change.transaction(any())).thenThrow(new DataAccessResourceFailureException("storage")))) {
            mvc.perform(leave).andExpect(status().isServiceUnavailable());
        }
        verify(homeUserProfileService, never()).queryMenuCounters(anyString());
    }

    @Test
    void chatSnapshotBlockedPageKeepsOrderAndMissingProfiles() {
        when(selectedProfile.resolveSelectedUserId(null)).thenReturn("b");
        var owner = new Document("userId", "b").append("blockedUserIds", List.of("missing", " a ", "c"));
        var peer = new Document("userId", "a").append("name", " A ").append("initials", "A")
                .append("city", "Paris").append("images", List.of("first", "second"));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users")))
                .thenReturn(List.of(owner)).thenReturn(List.of(peer)).thenReturn(List.of(owner));
        var controller = new ChatAccessController(new ChatAccessService(service, contactPermissions));
        assertThat(controller.blocked(null, 2)).containsEntry("total", 3).containsEntry("nextCursor", "2")
                .containsEntry("items", List.of(Map.of("id", "missing"),
                        Map.of("id", "a", "name", "A", "initials", "A", "city", "Paris", "avatarUrl", "first")));
        assertThat(controller.blocked("3", 2)).containsEntry("items", List.of()).containsEntry("nextCursor", null);
        verify(mongoTemplate, times(3)).find(any(Query.class), eq(Document.class), eq("users"));
    }

    @Test
    void chatSnapshotRejectsAnonymousActorsAndUnavailableStorage() throws Exception {
        var controller = new ChatAccessController(new ChatAccessService(service, contactPermissions));
        var mvc = MockMvcBuilders.standaloneSetup(controller).build();
        when(selectedProfile.resolveSelectedUserId(null)).thenReturn("", "anonymousUser", "b");
        String path = "/navigator/chat-access";
        mvc.perform(get(path)).andExpect(status().isUnauthorized());
        mvc.perform(get(path)).andExpect(status().isUnauthorized());
        verify(contactPermissions, never()).findForUser(any());
        when(contactPermissions.findForUser("b")).thenThrow(new DataAccessResourceFailureException("access"))
                .thenReturn(List.of(eventRequest("active", "a", "pending", null)));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users")))
                .thenThrow(new DataAccessResourceFailureException("profiles"));
        mvc.perform(get(path)).andExpect(status().isServiceUnavailable());
        mvc.perform(get(path)).andExpect(status().isServiceUnavailable());
        mvc.perform(get("/navigator/contacts/blocked")).andExpect(status().isServiceUnavailable());
    }

    @Test
    void retriedShareReturnsThePersistedMessageWithoutAnotherUnreadIncrement() {
        mapOwnerCopies();
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(accessControlService.canCurrentActorCreateChatMessage("viewer", "chat-1")).thenReturn(true);
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", "viewer", 0)));
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(user("viewer", "Viewer", "V")));
        var original = message("persisted", "viewer", "Viewer", "2026-09-25T10:00:00Z");
        when(chatMessagesRepository.insert(any(ChatMessage.class)))
                .thenThrow(new org.springframework.dao.DuplicateKeyException("same client command"))
                .thenThrow(new org.springframework.dao.DuplicateKeyException("missing"))
                .thenThrow(new org.springframework.dao.DuplicateKeyException("unavailable"))
                .thenThrow(new DataAccessResourceFailureException("insert"));
        String stable = java.util.UUID.nameUUIDFromBytes("viewer\nshare:stable-command".getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString();
        when(chatMessagesRepository.findByChatIdAndMessageId("chat-1", stable)).thenReturn(Optional.of(original))
                .thenReturn(Optional.empty()).thenThrow(new DataAccessResourceFailureException("read"));
        var response = service.sendMessage("chat-1", "viewer", "shared message", "share:stable-command");
        assertThat(response.id()).isEqualTo("persisted");
        assertThat(response.text()).isEqualTo("hello");
        for (int i = 0; i < 3; i++) {
            assertThatThrownBy(() -> service.sendMessage("chat-1", "viewer", "retry", " share:stable-command "))
                    .hasMessageContaining("503");
        }
        var attempt = ArgumentCaptor.forClass(ChatMessage.class);
        verify(chatMessagesRepository, times(4)).insert(attempt.capture());
        var inserted = attempt.getValue();
        assertThat(inserted.getTime()).isEqualTo(java.time.format.DateTimeFormatter.ofPattern("h:mm a", java.util.Locale.US)
                .withZone(java.time.ZoneId.systemDefault()).format(java.time.Instant.parse(inserted.getSentAtIso())));
        verify(chatMessagesRepository, times(3)).findByChatIdAndMessageId("chat-1", stable);
        verify(chatStreamPublisher, never()).publish(any());
        verify(chatMessagesRepository, never()).save(any(ChatMessage.class));
        verify(chatPushNotificationService, never()).notifyRecipients(anyList(), any());
        verify(mongoTemplate, never()).updateFirst(any(Query.class), any(Update.class), eq(Users.class));
    }

    @Test
    void archivedHistoryValidatesTheRoomBeforeLookingForAnAccountCopy() throws Exception {
        var controller = new ChatsController(service);
        assertThatThrownBy(() -> controller.queryMessagesPage(" ", "child", null, 10, null)).hasMessageContaining("404");
        org.mockito.Mockito.verifyNoInteractions(selectedProfile, accessControlService, chatsRepository, mongoTemplate);
        when(selectedProfile.resolveSelectedIdentity("child")).thenReturn(null,
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("child", "parent", null));
        when(accessControlService.resolveChatActorUserId("room", "child")).thenReturn(null);
        for (int i = 0; i < 2; i++)
            assertThatThrownBy(() -> controller.queryMessagesPage(" room ", "child", null, 10, null)).hasMessageContaining("401");
        verify(accessControlService).resolveChatActorUserId("room", "child");
        org.mockito.Mockito.verifyNoInteractions(chatsRepository, chatMessagesRepository, mongoTemplate);
    }

    @Test
    void messageRoutesRejectCoercedFieldsAndForwardTypedMutations() throws Exception {
        var rooms = mock(ChatService.class);
        var controller = new ChatsController(rooms);
        var mvc = MockMvcBuilders.standaloneSetup(controller).build();
        var path = "/activities/chats/room/messages";
        var type = "application/json";
        for (var raw : List.of("", "[]", "{\"pinned\":\"false\"}", "{\"pinned\":1}", "{\"text\":7}", "{\"emoji\":false}")) {
            mvc.perform(post(path + "/m/pin").contentType(type).content(raw)).andExpect(status().isBadRequest());
            mvc.perform(post(path).contentType(type).content(raw)).andExpect(status().isBadRequest());
        }
        assertThat(controller.sendMessage("room", null, "b")).isNull();
        org.mockito.Mockito.verifyNoInteractions(rooms);
        mvc.perform(post(path).param("userId", "b").contentType(type).content("{\"text\":\"hello\"}")).andExpect(status().isOk());
        verify(rooms).sendMessage("room", "b", "hello", null, null, null);
        for (var raw : List.of("true", "false", "null"))
            mvc.perform(post(path + "/m/pin").contentType(type).content("{\"pinned\":" + raw + "}")).andExpect(status().isOk());
        verify(rooms).pinMessage("room", null, "m", true);
        verify(rooms, times(2)).pinMessage("room", null, "m", false);
        mvc.perform(post(path + "/m/edit").contentType(type).content("{\"text\":\"new\"}")).andExpect(status().isOk());
        mvc.perform(post(path + "/m/reaction").contentType(type).content("{\"emoji\":\"🙂\"}")).andExpect(status().isOk());
        mvc.perform(post(path + "/m/attachments").contentType(type).content("{\"attachments\":[]}")).andExpect(status().isOk());
        mvc.perform(post(path + "/m/delete").contentType(type).content("{")).andExpect(status().isOk());
        verify(rooms).editMessage("room", null, "m", "new");
        verify(rooms).reactToMessage("room", null, "m", "🙂");
        verify(rooms).updateMessageAttachments("room", null, "m", List.of());
        verify(rooms).deleteMessage("room", null, "m");
        controller.editMessage("room", "m", null, "b");
        controller.reactToMessage("room", "m", null, "b");
        controller.pinMessage("room", "m", null, "b");
        controller.updateMessageAttachments("room", "m", null, "b");
        verify(rooms).editMessage("room", "b", "m", "");
        verify(rooms).reactToMessage("room", "b", "m", "");
        verify(rooms).pinMessage("room", "b", "m", false);
        verify(rooms).updateMessageAttachments("room", "b", "m", null);
    }

    @Test
    void archivedHistoryResolvesAccountOnlyForPrivateContacts() {
        when(selectedProfile.resolveSelectedIdentity("child")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("child", " viewer ", null));
        var contact = chat("chat-1", "viewer", 7);
        contact.setChannelType("contact");
        contact.setArchivedAtIso("2026-01-03T08:00:00Z");
        when(mongoTemplate.findOne(any(Query.class), eq(Chat.class))).thenAnswer(invocation -> {
            Query query = invocation.getArgument(0);
            assertThat(query.getQueryObject()).containsEntry("chatId", "chat-1")
                    .containsEntry("ownerUserId", "viewer").containsEntry("channelType", "contact")
                    .containsEntry("archivedAtIso", new Document("$ne", null));
            return contact;
        });
        assertThatThrownBy(() -> service.queryMessagesPage("chat-1", "child", 10, null))
                .hasMessageContaining("401");
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(user("viewer", "Viewer", "V")));
        var page = new ChatsController(service).queryMessagesPage("chat-1", "child", null, 10, null);
        assertThat(page.read()).isNull();
        assertThat(contact.getMemberIds()).isEmpty();
        verify(userNotificationService).currentUnreadCount("viewer");
        verify(chatsRepository, never()).findByChatId(anyString());
        contact.setChannelType("event");
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", "child", 0)));
        assertThat(service.queryMessagesPage("chat-1", "child", 10, null).total()).isZero();
        verify(chatMessagesRepository).countByChatId("chat-1");
    }

    @Test
    void archivedHistoryRejectsMissingForeignAndUndatedRooms() {
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        var room = chat("chat-1", "sender", 0);
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of());
        when(mongoTemplate.findOne(any(Query.class), eq(Chat.class))).thenReturn(null, room);
        for (String stamp : List.of("", "2026-01-03T08:00:00Z", " ", "2026-01-03T08:00:00")) {
            room.setArchivedAtIso(stamp);
            assertThatThrownBy(() -> service.queryMessagesPage("chat-1", "viewer", 10, null))
                    .hasMessageContaining("404");
            if (!stamp.isEmpty()) room.setOwnerUserId("viewer");
        }
        verify(mongoTemplate, never()).count(any(Query.class), eq(ChatMessage.class));
    }

    @Test
    void archivedHistoryChecksTheTargetAndHidesEditsWithoutAnOlderVersion() {
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        String cutoff = "2026-01-03T08:00:00Z";
        var room = chat("chat-1", "viewer", 7);
        room.setArchivedAtIso(cutoff);
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of());
        when(mongoTemplate.findOne(any(Query.class), eq(Chat.class))).thenReturn(room);
        var target = message("m", "sender", "sender", cutoff);
        when(chatMessagesRepository.findByChatIdAndMessageId("chat-1", "gone")).thenReturn(Optional.empty());
        when(chatMessagesRepository.findByChatIdAndMessageId("chat-1", "m")).thenReturn(Optional.of(target));
        assertThatThrownBy(() -> service.queryMessagesPage("chat-1", "viewer", 3, null, "gone"))
                .hasMessageContaining("404");
        for (String invalid : List.of("bad", "2026-01-03T08:00:00.000000001Z")) {
            target.setSentAtIso(invalid);
            assertThatThrownBy(() -> service.queryMessagesPage("chat-1", "viewer", 3, null, "m"))
                    .hasMessageContaining("404");
        }
        verify(mongoTemplate, never()).count(any(Query.class), eq(ChatMessage.class));
        target.setSentAtIso(cutoff);
        target.setText("after departure");
        target.setEditedAtIso("bad");
        target.setPreviousText(null);
        var deleted = message("gone", "sender", "sender", cutoff);
        deleted.setDeletedAtIso(cutoff);
        deleted.setEditedAtIso("bad");
        when(mongoTemplate.count(any(Query.class), eq(ChatMessage.class))).thenReturn(3L, 6L);
        when(mongoTemplate.find(any(Query.class), eq(ChatMessage.class))).thenReturn(List.of(
                target, deleted, message("a", "sender", "sender", cutoff)));
        var page = service.queryMessagesPage("chat-1", "viewer", 3, null, " m ");
        assertThat(page.items()).extracting(item -> item.text()).containsExactly("Message unavailable", "", "hello");
        assertThat(page.items().getFirst().editedAtIso()).isEmpty();
        assertThat(page.total()).isEqualTo(6);
        assertThat(page.read()).isNull();
        assertThat(page.nextCursor()).contains(cutoff);
        var queries = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate, times(2)).count(queries.capture(), eq(ChatMessage.class));
        assertThat(queries.getAllValues().getFirst().getQueryObject().getList("$and", Document.class))
                .contains(queries.getValue().getQueryObject());
        verify(userNotificationService, never()).markChatRead(anyString(), anyString());
        verify(mongoTemplate, never()).updateMulti(any(Query.class), any(), eq(ChatMessage.class));
    }

    @Test
    void archivedHistoryTreatsAnEmptyCutoffAsLiveAndRejectsAnInvalidOne() {
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        var room = chat("chat-1", "viewer", 0);
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(room));
        room.setArchivedAtIso("invalid");
        assertThatThrownBy(() -> service.queryMessagesPage("chat-1", "viewer", 10, null))
                .hasMessageContaining("404");
        room.setArchivedAtIso("");
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(1L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(eq("chat-1"), any(Pageable.class)))
                .thenReturn(List.of(message("m", "viewer", "viewer", "2026-01-03T08:00:00Z")));
        var page = service.queryMessagesPage("chat-1", "viewer", 10, null);
        assertThat(page.items().getFirst().text()).isEqualTo("hello");
        verify(userNotificationService).markChatRead("viewer", "chat-1");
        verify(mongoTemplate, never()).count(any(Query.class), eq(ChatMessage.class));
    }

    @Test
    void archivedHistoryAlsoHonorsAdditionalRoomRestrictionsAndDoesNotMaskAccessFailures() {
        var restricted = org.mockito.Mockito.spy(service);
        var room = chat("chat-1", "viewer", 1);
        room.setArchivedAtIso("2026-03-04T12:15:00Z");
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of())
                .thenThrow(new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.FORBIDDEN));
        when(mongoTemplate.findOne(any(Query.class), eq(Chat.class))).thenReturn(room);
        org.mockito.Mockito.doReturn(false).when(restricted).hasChatAccess(room, "viewer");
        assertThatThrownBy(() -> restricted.queryMessagesPage("chat-1", "viewer", 10, null))
                .hasMessageContaining("404");
        assertThatThrownBy(() -> restricted.queryMessagesPage("chat-1", "viewer", 10, null))
                .hasMessageContaining("403");
        verify(mongoTemplate).findOne(any(Query.class), eq(Chat.class));
        org.mockito.Mockito.verifyNoInteractions(chatMessagesRepository, userNotificationService);
    }

    @Test
    void archivedHistoryOnlyShowsTextAtDepartureWithoutMarkingRead() {
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        String sent = "2026-01-03T08:00:00Z";
        String first = "2026-01-03T08:00:01.100000001Z";
        String last = "2026-01-03T08:00:01.100000002Z";
        var room = chat("chat-1", "viewer", 7);
        room.setChannelType("contact");
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of());
        when(mongoTemplate.findOne(any(Query.class), eq(Chat.class))).thenReturn(room);
        when(mongoTemplate.count(any(Query.class), eq(ChatMessage.class))).thenReturn(1L);
        when(mongoTemplate.find(any(Query.class), eq(ChatMessage.class))).thenAnswer(invocation -> {
            Query query = invocation.getArgument(0);
            assertThat(query.getQueryObject()).containsEntry("chatId", "chat-1")
                    .containsEntry("sentAtIso", new Document("$lte", room.getArchivedAtIso()));
            var item = message("m1", "sender", "sender", sent);
            item.setText("last");
            item.setEditedAtIso(last);
            item.setPreviousText(java.util.Arrays.asList(new ChatMessage.TextVersion("original", null),
                    new ChatMessage.TextVersion("first", first), new ChatMessage.TextVersion("invalid", "bad"), null));
            return List.of(item);
        });
        for (var entry : java.util.Map.of(sent, "original", first, "first",
                "2026-01-03T10:00:01.1+02:00", "original", last, "last").entrySet()) {
            room.setArchivedAtIso(entry.getKey());
            var page = service.queryMessagesPage("chat-1", "viewer", 10, null);
            assertThat(page.items().getFirst().text()).isEqualTo(entry.getValue());
            assertThat(room.getMemberIds()).isEmpty();
            assertThat(page.read()).isNull();
        }
        verify(userNotificationService, never()).markChatRead(anyString(), anyString());
        verify(mongoTemplate, never()).updateMulti(any(Query.class), any(), eq(ChatMessage.class));
    }

    @Test
    void queryMessagesPageOnlyFallsBackToDemoAdminsInDemoMode() {
        var admin = "admin-demo-one";
        try {
            MongoSessionModeContext.set(MongoSessionMode.REAL);
            assertThatThrownBy(() -> service.queryMessagesPage("chat-1", admin, 10, null))
                    .hasMessageContaining("401");
            MongoSessionModeContext.set(MongoSessionMode.DEMO);
            assertThatThrownBy(() -> service.queryMessagesPage("chat-1", "viewer", 10, null))
                    .hasMessageContaining("401");
            org.mockito.Mockito.verifyNoInteractions(chatsRepository);
            when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", admin, 0)));
            assertThat(service.queryMessagesPage("chat-1", " " + admin + " ", 10, null).items()).isEmpty();
            verify(userNotificationService).currentUnreadCount(admin);
        } finally {
            MongoSessionModeContext.clear();
        }
    }

    @Test
    void queryMessagesPageHidesBlockedVotersReadersAndReactionsEvenWithLegacyListEntries() {
        var item = message("a", "sender", "sender", "2026-03-04T12:15:00Z");
        var poll = new ChatMessage.ChatMessageAttachmentRecord();
        poll.setId("poll");
        poll.setType("poll");
        poll.setTitle("Choose");
        poll.setDescription("{options:[{id:'one',votes:[{userId:'voter',name:'Private'}]}]}");
        var reaction = new ChatMessage.ChatMessageReactionRecord();
        reaction.setUserId("reactor");
        reaction.setEmoji("yes");
        item.setReadBy(java.util.Arrays.asList(null, readAvatar("reader", "R")));
        item.setReactions(java.util.Arrays.asList(null, reaction));
        item.setAttachments(java.util.Arrays.asList(null, poll));
        var empty = message("b", "viewer", "viewer", "2026-03-04T12:14:00Z");
        empty.setReadBy(null);
        empty.setReactions(null);
        empty.setAttachments(null);
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", "", null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", "viewer", 0)));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(2L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(eq("chat-1"), any(Pageable.class)))
                .thenReturn(List.of(item, empty));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users"))).thenAnswer(call -> {
            Query query = call.getArgument(0);
            var peers = query.getQueryObject().getList("$or", Document.class).getLast();
            assertThat(peers.get("userId", Document.class).get("$in"))
                    .isEqualTo(java.util.Set.of("sender", "reader", "reactor", "voter"));
            return List.of(new Document("userId", "viewer").append("blockedUserIds", List.of("reader", "reactor")),
                    new Document("userId", "voter").append("blockedUserIds", List.of("viewer")));
        });
        var page = service.queryMessagesPage("chat-1", "viewer", 10, null, null, false);
        var visible = page.items().getFirst();
        assertThat(visible.readBy()).isEmpty();
        assertThat(visible.reactions()).isEmpty();
        assertThat(visible.attachments().getFirst().description()).doesNotContain("Private", "voter");
        assertThat(page.items().getLast().attachments()).isEmpty();
        assertThat(page.read()).isNull();
        verify(userNotificationService, never()).markChatRead(anyString(), anyString());
    }

    @Test
    void readDeltaClearsStaleAccountCountsWithoutPublishingAnEmptyReceipt() {
        when(selectedProfile.resolveSelectedIdentity("child")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("child", "parent", null));
        when(accessControlService.resolveChatActorUserId("chat-1", "child")).thenReturn("parent");
        var room = chat("chat-1", "parent", 2);
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(room));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(1L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(eq("chat-1"), any(Pageable.class)))
                .thenReturn(List.of());
        when(mongoTemplate.updateMulti(any(Query.class), any(Update.class), eq(ChatMessage.class)))
                .thenReturn(UpdateResult.acknowledged(0, 0L, null));
        when(mongoTemplate.findAndModify(any(Query.class), any(AggregationUpdate.class), eq(Chat.class)))
                .thenReturn(service.copyChat(room));
        var page = service.queryMessagesPage("chat-1", "child", 10, "{\"id\":\"no-date\"}");
        assertThat(page.nextCursor()).isNull();
        assertThat(page.read().unread()).isZero();
        assertThat(page.read().messageIds()).isEmpty();
        verify(userNotificationService).markChatRead("parent", "chat-1");
        verify(userNotificationService).currentUnreadCount("parent");
        org.mockito.Mockito.verifyNoInteractions(chatStreamPublisher);
    }

    @Test
    void readDeltaCursorMarksOnlyTheLoadedPage() {
        String sent = "2026-01-03T08:00:00Z";
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", "viewer", 3)));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(3L);
        when(mongoTemplate.find(any(Query.class), eq(ChatMessage.class))).thenReturn(List.of(
                message("b", "sender", "sender", sent), message("a", "sender", "sender", sent)));
        when(mongoTemplate.updateFirst(any(Query.class), any(Update.class), eq(ChatMessage.class)))
                .thenReturn(UpdateResult.acknowledged(1, 1L, null));
        when(mongoTemplate.findAndModify(any(Query.class), any(AggregationUpdate.class), eq(Chat.class)))
                .thenReturn(chat("chat-1", "viewer", 3));
        var page = service.queryMessagesPage("chat-1", "viewer", 1, new ChatCursor("c", sent, null).encode());
        assertThat(page.nextCursor()).isEqualTo(new ChatCursor("b", sent, null).encode());
        assertThat(page.read().messageIds()).containsExactly("b");
        assertThat(page.read().unread()).isEqualTo(2);
        verify(userNotificationService).markChatMessagesRead("viewer", "chat-1", List.of("b"));
        verify(userNotificationService, never()).markChatRead(anyString(), anyString());
    }

    @Test
    void readDeltaSocketPublishesADetachedListAndAcceptsLegacyReceiptsWithoutIds() {
        var ids = new java.util.ArrayList<>(List.of("a", "b"));
        var at = "2026-03-04T12:15:00Z";
        var event = ChatStreamEvent.read("room", "viewer", "AV", "woman", "image", ids, at, 3);
        var frame = event.toSocketEvent("sender");
        ids.clear();
        assertThat(frame.type()).isEqualTo("read");
        assertThat(frame.chatId()).isEqualTo("room");
        assertThat(frame.message()).isNull();
        assertThat(frame.read().messageIds()).containsExactly("a", "b");
        assertThat(frame.read().userId()).isEqualTo("viewer");
        assertThat(frame.read().readAtIso()).isEqualTo(at);
        assertThat(frame.read().unread()).isEqualTo(3);
        var legacy = ChatStreamEvent.read("room", "viewer", "AV", "woman", null, null, at, 0);
        assertThat(legacy.toSocketEvent("sender").read().messageIds()).isEmpty();
    }

    @Test
    void readDeltaWholeChannelOnlyPublishesAfterWinningTheConcurrentReadWithoutAnOwnerCopy() {
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", "sender", 3)));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(2L);
        var sent = "2026-03-04T12:15:00Z";
        var incoming = message("incoming", "sender", "sender", sent);
        incoming.setSenderAvatar(null);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(eq("chat-1"), any(Pageable.class)))
                .thenReturn(List.of(incoming, message("own", "viewer", "sender", sent)));
        when(mongoTemplate.updateMulti(any(Query.class), any(Update.class), eq(ChatMessage.class)))
                .thenReturn(UpdateResult.acknowledged(1, 0L, null), UpdateResult.acknowledged(1, 1L, null));
        assertThat(service.queryMessagesPage("chat-1", "viewer", 10, null).read()).isNull();
        org.mockito.Mockito.verifyNoInteractions(chatStreamPublisher);
        var read = service.queryMessagesPage("chat-1", "viewer", 10, null).read();
        assertThat(read.messageIds()).containsExactly("incoming");
        assertThat(read.unread()).isZero();
        var event = ArgumentCaptor.forClass(ChatStreamEvent.class);
        verify(chatStreamPublisher).publish(event.capture());
        assertThat(event.getValue().recipientIds()).containsOnlyKeys("sender");
        verify(mongoTemplate, never()).findAndModify(any(Query.class), any(AggregationUpdate.class), eq(Chat.class));
    }

    @Test
    void queryMessagesPageReusesUserLookupCacheForRepeatedParticipants() {
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(user("sender", "Sender User", "SU"), user("viewer", "Viewer User", "VU")));
        Chat viewerChat = chat("chat-1", "viewer", 0);
        Chat senderChat = chat("chat-1", "sender", 0);
        List<ChatMessage> messages = List.of(
                message("m1", "sender", "viewer", "2026-05-26T08:00:01Z"),
                message("m2", "sender", "viewer", "2026-05-26T08:00:02Z"),
                message("m3", "sender", "viewer", "2026-05-26T08:00:03Z"));

        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(viewerChat, senderChat));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(3L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(anyString(), any(Pageable.class))).thenReturn(messages);



        var result = service.queryMessagesPage("chat-1", "viewer", 10, null);

        assertThat(result.items()).hasSize(3);
        assertThat(result.total()).isEqualTo(3);
        assertThat(result.read()).isNull();
        verify(usersRepository).findByUserIdIn(argThat(ids -> ids.size() == 2 && ids.containsAll(List.of("sender", "viewer"))));
        verify(usersRepository, never()).findByUserId(anyString());
        verify(chatMessagesRepository, never()).saveAll(anyList());
        verify(chatsRepository, never()).save(any(Chat.class));
    }

    @Test
    void queryChatPageHidesBlockedGroupMembersLabelsAndSendersInBothDirections() {
        var room = chat("r", "viewer", 0, "when", "contact");
        room.setContactGroup(true);
        room.setMemberIds(List.of("viewer", "bob", "c"));
        room.setTitle("Bob");
        room.setAvatar("B");
        room.setLastSenderId("bob");
        room.setInvitedByUserId("bob");
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        stubEmptyMenuCounters("viewer");
        when(chatsRepository.findByChatId("r")).thenReturn(List.of(room));
        when(chatsRepository.findByOwnerUserIdAndChatId("viewer", "r")).thenReturn(Optional.of(room));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(
                user("viewer", "Me", "M"), user("bob", "Bob", "B"), user("c", "C", "C")));
        when(mongoTemplate.find(any(Query.class), eq(Chat.class))).thenReturn(List.of(room));
        var viewer = new Document("userId", "viewer");
        var bob = new Document("userId", "bob");
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users"))).thenAnswer(call -> {
            Query query = call.getArgument(0);
            if (!query.getQueryObject().containsKey("$or")) return List.of(viewer, bob);
            return bob.containsKey("blockedUserIds") ? List.of(viewer, bob) : List.of(viewer);
        });
        var controller = new ChatsController(service);
        for (var blocker : List.of(viewer, bob)) {
            blocker.put("blockedUserIds", List.of(blocker == bob ? " viewer " : " bob "));
            var item = controller.queryChats("viewer").getFirst();
            assertThat(item.memberIds()).containsExactly("viewer", "c");
            assertThat(item.members()).hasSize(2);
            assertThat(item.title()).isEmpty();
            assertThat(item.avatar()).isEmpty();
            assertThat(item.lastSenderId()).isEmpty();
            assertThat(item.lastMessage()).isEqualTo("hello");
            assertThat(item.invitedByUserId()).isNull();
            assertThat(controller.queryChatById("r", "viewer")).isEqualTo(item);
            var header = controller.syncChatHeader("r", "viewer", null);
            assertThat(header.lastSenderId()).isNull();
            assertThat(header.lastMessage()).isEqualTo("hello");
            blocker.remove("blockedUserIds");
        }
        room.setChannelType("event");
        var visible = controller.queryChatById("r", "viewer");
        assertThat(visible.title()).isEqualTo("Bob");
        assertThat(visible.invitedByUserId()).isEqualTo("bob");
        assertThat(controller.syncChatHeader("r", "viewer", null).lastSenderId()).isEqualTo("bob");
        room.setOwnerUserId("c");
        assertThat(controller.queryChatById("r", "viewer").invitedByUserId()).isNull();
    }

    @Test
    void messageAttachmentsRequireDisplayContentAndNormalizeClientMetadata() {
        assertThat(service.normalizeAttachments(null)).isEmpty();
        assertThat(service.normalizeAttachments(List.of())).isEmpty();
        var missing = new ChatMessageAttachmentDto(null, " ", "Photo", null, null, null, null, null, null, null, null, null, null, null);
        var empty = new ChatMessageAttachmentDto(null, "image", " ", "file", null, null, null, null, null, null, "", null, null, null);
        var photo = new ChatMessageAttachmentDto(" ", " IMAGE ", " Photo ", " file ", " asset ", " v ", null, null,
                " sub ", " desc ", null, null, " image/png ", -5L);
        var thumb = new ChatMessageAttachmentDto(" thumb ", "image", "", "file", null, null, " unavailable ", " old ",
                null, null, null, " link ", null, null);
        var link = new ChatMessageAttachmentDto(null, "event", null, null, null, null, null, null, null, null, " event ", null, null, 2L);
        var saved = service.normalizeAttachments(java.util.Arrays.asList(null, missing, empty, photo, thumb, link));
        assertThat(saved).hasSize(3);
        assertThat(saved.get(0).getId()).matches("[0-9a-f-]{36}");
        assertThat(saved.get(0).getTitle()).isEqualTo("Photo");
        assertThat(saved.get(0).getStatus()).isEqualTo("available");
        assertThat(saved.get(0).getSizeBytes()).isZero();
        assertThat(saved.get(1).getId()).isEqualTo("thumb");
        assertThat(saved.get(1).getPreviewUrl()).isEqualTo("link");
        assertThat(saved.get(1).getStatus()).isEqualTo("unavailable");
        assertThat(saved.get(1).getSizeBytes()).isNull();
        assertThat(saved.get(2).getUrl()).isEqualTo("event");
        assertThat(saved.get(2).getSizeBytes()).isEqualTo(2L);
    }

    @Test
    void messageSearchFieldsAreDistinctAndNeverKeepRemovedReferences() {
        assertThat(ChatMessage.buildMongoId(" room ", " msg ")).isEqualTo("chat-message:room:msg");
        assertThat(ChatMessage.buildMongoId(" room ", " ")).startsWith("chat-message:room:")
                .isNotEqualTo(ChatMessage.buildMongoId("room", null));
        assertThat(ChatMessage.messageAttachmentKey(" ", "id")).isEmpty();
        assertThat(ChatMessage.messageAttachmentKey("image", " ")).isEmpty();
        var msg = message("msg", " owner ", " reader ", "2026-01-01T12:00:00Z");
        var other = new ChatMessage.ChatMessageReactionRecord();
        other.setUserId(" other ");
        msg.setReactions(java.util.Arrays.asList(other, null, other));
        msg.setReadBy(java.util.Arrays.asList(readAvatar(" reader ", "R"), null, readAvatar("reader", "R")));
        var image = new ChatMessage.ChatMessageAttachmentRecord();
        image.setType(" IMAGE ");
        image.setEntityId(" file ");
        var malformed = new ChatMessage.ChatMessageAttachmentRecord();
        malformed.setType("poll");
        malformed.setDescription("{");
        var poll = new ChatMessage.ChatMessageAttachmentRecord();
        poll.setType(" Poll ");
        poll.setEntityId(" vote ");
        poll.setDescription("""
                {"options":[null,{},{"votes":[null,{},{"userId":"voter"},{"userId":" voter "},{"userId":1}]}]}
                """);
        msg.setAttachments(java.util.Arrays.asList(image, null, image, malformed, poll));
        msg.refreshMessageSearchFields();
        assertThat(msg.getMessageSenderUserIds()).containsExactly("owner");
        assertThat(msg.getMessageReadByUserIds()).containsExactly("reader");
        assertThat(msg.getMessageReactionUserIds()).containsExactly("other");
        assertThat(msg.getMessageAttachmentKeys()).containsExactly("image:file", "poll:vote");
        assertThat(msg.getPollVoterUserIds()).containsExactly("voter", "1");
        msg.setSenderAvatar(null);
        msg.setReadBy(null);
        msg.setReactions(null);
        msg.setAttachments(null);
        msg.refreshMessageSearchFields();
        assertThat(msg.getMessageSenderUserIds()).isEmpty();
        assertThat(msg.getMessageReadByUserIds()).isEmpty();
        assertThat(msg.getMessageReactionUserIds()).isEmpty();
        assertThat(msg.getMessageAttachmentKeys()).isEmpty();
        assertThat(msg.getPollVoterUserIds()).isEmpty();
    }

    @Test
    void messageChangeRefreshesOnlyActivePreviewsAndNeverReplacesConcurrentUnreadCounts() {
        var notice = message("other", "sender", "viewer", "2026-02-01T10:00:00Z");
        notice.setSubjectUserId("guest");
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(eq("chat-1"), any(Pageable.class)))
                .thenReturn(List.of(notice)).thenReturn(List.of())
                .thenThrow(new DataAccessResourceFailureException("read"));
        service.refreshChatSummaries("chat-1");
        service.refreshChatSummaries("chat-1");
        assertThatThrownBy(() -> service.refreshChatSummaries("chat-1")).hasMessageContaining("503");
        var query = ArgumentCaptor.forClass(Query.class);
        var update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).updateMulti(query.capture(), update.capture(), eq(Chat.class));
        assertThat(query.getValue().getQueryObject()).isEqualTo(new Document("chatId", "chat-1").append("archivedAtIso", null));
        var change = update.getValue().getUpdateObject();
        assertThat(change.get("$set", Document.class)).isEqualTo(new Document("lastMessageId", "other")
                .append("lastMessage", "hello").append("lastSenderId", "sender")
                .append("dateIso", notice.getSentAtIso()).append("lastSubjectUserId", "guest"));
        assertThat(change.get("$inc")).isEqualTo(new Document("revision", 1L));
        verify(chatsRepository, never()).saveAll(anyList());
    }

    @Test
    void messageChangePreservesOtherReactionsAndUpdatesSearchFieldsUntilDeletion() {
        var viewer = user("viewer", "Viewer Alex", "VA");
        var stored = message("m", "viewer", "viewer", "2026-02-01T10:00:00Z");
        var peer = new ChatMessage.ChatMessageReactionRecord();
        peer.setUserId("peer");
        peer.setEmoji("yes");
        stored.setReactions(List.of(peer));
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(accessControlService.canCurrentActorEditChatMessage("viewer", "chat-1")).thenReturn(true);
        when(accessControlService.canCurrentActorDeleteChatMessage("viewer", "chat-1")).thenReturn(true);
        when(accessControlService.canCurrentActorPinChatMessage("viewer", "chat-1")).thenReturn(true);
        when(accessControlService.canCurrentActorManageChatReaction("viewer", "chat-1")).thenReturn(true);
        when(accessControlService.canCurrentActorAddChatAttachment("viewer", "chat-1")).thenReturn(true);
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", "viewer", 4)));
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(viewer));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(viewer, user("peer", "Peer", "P")));
        when(chatMessagesRepository.findByChatIdAndMessageId("chat-1", "m")).thenReturn(Optional.of(stored));
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(eq("chat-1"), any(Pageable.class)))
                .thenReturn(List.of(stored));
        when(mongoTemplate.replace(any(Query.class), eq(stored))).thenReturn(UpdateResult.acknowledged(1L, 1L, null));

        stored.setPreviousText(null);
        stored.setText(" old ");
        var edited = service.editMessage("chat-1", "viewer", " m ", " updated ");
        assertThat(edited.text()).isEqualTo("updated");
        assertThat(stored.getPreviousText()).hasSize(1);
        assertThat(stored.getPreviousText().getFirst().text()).isEqualTo(" old ");
        assertThat(stored.getEditedAtIso()).isNotBlank();
        service.pinMessage("chat-1", "viewer", "m", true);
        assertThat(stored.getPinnedByUserId()).isEqualTo("viewer");
        assertThat(stored.getPinnedAtIso()).isNotBlank();
        service.pinMessage("chat-1", "viewer", "m", false);
        assertThat(stored.getPinnedByUserId()).isNull();
        assertThat(stored.getPinnedAtIso()).isNull();
        service.reactToMessage("chat-1", "viewer", "m", " yes ");
        assertThat(stored.getMessageReactionUserIds()).containsExactly("peer", "viewer");
        assertThat(stored.getReactions().getLast().getEmoji()).isEqualTo("yes");
        assertThat(stored.getReactions().getLast().getUserName()).isEqualTo("Viewer Alex");
        service.reactToMessage("chat-1", "viewer", "m", " ");
        assertThat(stored.getMessageReactionUserIds()).containsExactly("peer");
        var file = new ChatMessageAttachmentDto("id", "image", "Photo", "file", null, null, null, null,
                null, null, null, null, null, null);
        service.updateMessageAttachments("chat-1", "viewer", "m", List.of(file));
        assertThat(stored.getMessageAttachmentKeys()).containsExactly("image:file");
        service.deleteMessage("chat-1", "viewer", "m");
        assertThat(stored.getDeletedAtIso()).isNotBlank();
        assertThat(stored.getDeletedByUserId()).isEqualTo("viewer");
        assertThat(stored.getPreviousText()).isEmpty();
        assertThat(stored.getMessageReadByUserIds()).isEmpty();
        assertThat(stored.getMessageReactionUserIds()).isEmpty();
        assertThat(stored.getMessageAttachmentKeys()).isEmpty();
        assertThatThrownBy(() -> service.updateMessageAttachments("chat-1", "viewer", "m", List.of(file)))
                .hasMessageContaining("400");
        verify(chatStreamPublisher, times(7)).publish(any());
        verify(chatsRepository, never()).saveAll(anyList());
        var changes = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate, times(8)).updateMulti(any(Query.class), changes.capture(), eq(Chat.class));
        assertThat(changes.getValue().getUpdateObject().get("$set", Document.class))
                .containsEntry("lastMessage", "Deleted a message").doesNotContainKey("unread");
        assertThat(changes.getValue().getUpdateObject().get("$unset", Document.class)).containsKey("lastSubjectUserId");
    }

    @Test
    void messageChangeSkipsAnUnchangedEditOnlyForTheCurrentOwner() {
        var viewer = user("viewer", "Viewer", "V");
        var stored = message("m", "viewer", "viewer", "2026-02-01T10:00:00Z");
        stored.setEditedAtIso("2026-02-01T11:00:00Z");
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(accessControlService.canCurrentActorEditChatMessage("viewer", "chat-1")).thenReturn(true);
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", "viewer", 0)));
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(viewer));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(viewer));
        when(chatMessagesRepository.findByChatIdAndMessageId("chat-1", "m")).thenReturn(Optional.of(stored));
        var result = service.editMessage("chat-1", "viewer", " m ", " hello ");
        assertThat(result.text()).isEqualTo("hello");
        assertThat(result.editedAtIso()).isEqualTo(stored.getEditedAtIso());
        assertThat(stored.getPreviousText()).isEmpty();
        stored.setDeletedAtIso("2026-02-01T12:00:00Z");
        assertThatThrownBy(() -> service.editMessage("chat-1", "viewer", "m", "hello"))
                .hasMessageContaining("Deleted messages");
        stored.setSenderAvatar(null);
        assertThatThrownBy(() -> service.editMessage("chat-1", "viewer", "m", "hello"))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class).hasMessageContaining("403");
        verify(mongoTemplate, never()).replace(any(Query.class), any(ChatMessage.class));
        verify(chatStreamPublisher, never()).publish(any());
    }

    @Test
    void messageChangeRequiresTheOriginalVersionAndUnredactedQuote() {
        var message = new ChatMessage();
        message.setMongoId("key");
        message.setId("original");
        message.setChatId("room");
        message.setDeletedAtIso("");
        var blank = new Document("$in", java.util.Arrays.asList(null, ""));
        var key = new Document("_id", "key").append("chatId", "room");
        assertThat(ChatOperations.messageVersion(message).getQueryObject())
                .isEqualTo(new Document(key).append("editedAtIso", blank).append("deletedAtIso", blank));

        var quote = new ChatMessage.ChatMessageReplyRecord();
        quote.setText(" quote ");
        message.setReplyTo(quote);
        message.setEditedAtIso("then");
        message.setDeletedAtIso("now");
        Query version = ChatOperations.messageVersion(message);
        message.setReplyTo(null);
        message.setEditedAtIso(null);
        message.setDeletedAtIso("later");
        assertThat(version.getQueryObject()).isEqualTo(new Document(key)
                .append("editedAtIso", "then").append("deletedAtIso", "now").append("replyTo.text", " quote "));
        when(mongoTemplate.replace(version, message))
                .thenReturn(UpdateResult.acknowledged(0L, 0L, null))
                .thenThrow(new DataAccessResourceFailureException("write"))
                .thenReturn(UpdateResult.acknowledged(1L, 0L, null));
        assertThatThrownBy(() -> service.saveChange(version, message, true)).hasMessageContaining("409");
        assertThatThrownBy(() -> service.saveChange(version, message, true)).hasMessageContaining("503");
        service.saveChange(version, message, false);
        verify(chatMessagesRepository, never()).redactReplies(any(), any(), any(), any());
        service.saveChange(version, message, true);
        verify(chatMessagesRepository).redactReplies("room", List.of("original"), "Deleted user", "Message unavailable");
        var archived = ArgumentCaptor.forClass(Query.class);
        var hidden = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).updateMulti(archived.capture(), hidden.capture(), eq(Chat.class));
        assertThat(archived.getValue().getQueryObject()).isEqualTo(new Document("chatId", "room")
                .append("archivedAtIso", new Document("$ne", null)).append("lastMessageId", "original"));
        var change = hidden.getValue().getUpdateObject();
        assertThat(change.get("$set")).isEqualTo(new Document("lastMessage", "Message unavailable").append("lastSenderId", ""));
        assertThat(change.get("$unset", Document.class)).containsKey("lastSubjectUserId");
        verify(chatMessagesRepository, never()).save(any(ChatMessage.class));
    }

    @Test
    void deviceRequestsUseTheSelectedProfileAndValidateBothProviders() throws Exception {
        var mvc = MockMvcBuilders.standaloneSetup(new ChatsController(service)).build();
        var path = "/activities/chats/devices";
        var type = "application/json";
        String limit = "😀".repeat(4094);
        String ios = "{\"platform\":\"ios-native\",\"firebaseToken\":\"";
        String huawei = "{\"platform\":\"huawei-native\",\"huaweiToken\":\"";
        when(selectedProfile.resolveSelectedUserId(null)).thenReturn("b");
        for (String invalid : List.of("", "{} {}", "[]", "1", "{\"deviceId\":7}", "{\"notificationsEnabled\":\"false\"}",
                "{\"firebaseToken\":\"one\",\"huaweiToken\":\"two\"}", "{\"firebaseToken\":\"hms:x\"}",
                "{\"firebaseToken\":\"ios:x\"}", "{\"huaweiToken\":\"two\"}",
                "{\"platform\":\"huawei-native\",\"firebaseToken\":\"one\"}", ios + limit + "x\"}", huawei + limit + "x\"}"))
            mvc.perform(post(path).contentType(type).content(invalid)).andExpect(status().isBadRequest());
        for (String empty : List.of("{}", "null", "{\"deviceId\":null,\"notificationsEnabled\":null}"))
            mvc.perform(post(path).contentType(type).content(empty)).andExpect(status().isOk());
        mvc.perform(delete(path).param("huaweiToken", "two")).andExpect(status().isOk());
        mvc.perform(delete(path).param("deviceId", "phone").contentType(type).content("null")).andExpect(status().isOk());
        mvc.perform(delete(path).contentType(type).content("{\"notificationsEnabled\":1}")).andExpect(status().isBadRequest());
        service.deleteDevice(null);
        org.mockito.Mockito.verifyNoInteractions(devices);
        mvc.perform(post(path).contentType(type).content(ios + limit + "\"}")).andExpect(status().isOk());
        verify(devices).register("b", "", limit, "ios-native", null);
        mvc.perform(post(path).param("userId", "forged").contentType(type).content("""
                {"userId":"forged","deviceId":" phone ","firebaseToken":" fresh ",
                 "platform":" ios-native ","notificationsEnabled":false}
                """)).andExpect(status().isOk());
        verify(devices).register("b", "phone", "fresh", "ios-native", false);
        mvc.perform(post(path).contentType(type).content(huawei + " two \"}")).andExpect(status().isOk());
        verify(devices).register("b", "", "two", "huawei-native", null);
        mvc.perform(delete(path).param("deviceId", "phone").param("firebaseToken", "one")).andExpect(status().isOk());
        verify(devices).remove("b", "phone", "one");
        mvc.perform(delete(path).param("deviceId", "phone").contentType(type).content("{\"huaweiToken\":\"two\"}"))
                .andExpect(status().isOk());
        verify(devices).remove("b", "", "hms:two");
        org.mockito.Mockito.doThrow(new DataAccessResourceFailureException("storage")).when(devices).remove("b", "phone", "");
        mvc.perform(delete(path).param("deviceId", "phone")).andExpect(status().isServiceUnavailable());
    }

    @Test
    void deviceTypedCallersStillResolveTheRequestedWorkspace() {
        var controller = new ChatsController(service);
        when(selectedProfile.resolveSelectedUserId("workspace")).thenReturn("b");
        controller.upsertDevice(new com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatDeviceUpsertRequestDto(
                "workspace", "phone", "android", "one", null, true), "fallback");
        controller.deleteDevice(new com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatDeviceDeleteRequestDto(
                "workspace", "phone", "one", null), "fallback", null, null);
        verify(devices).register("b", "phone", "one", "android", true);
        verify(devices).remove("b", "phone", "one");
    }

    @Test
    void deviceMissingProfileCannotBeReplacedByRequestData() throws Exception {
        var mvc = MockMvcBuilders.standaloneSetup(new ChatsController(service)).build();
        var path = "/activities/chats/devices";
        mvc.perform(post(path).param("userId", "forged").contentType("application/json")
                .content("{\"userId\":\"forged\",\"deviceId\":\"phone\"}")).andExpect(status().isOk());
        mvc.perform(delete(path).param("userId", "forged").param("deviceId", "phone")).andExpect(status().isOk());
        mvc.perform(delete(path).contentType("application/json")
                .content("{\"firebaseToken\":\"ios:x\"}")).andExpect(status().isBadRequest());
        verify(selectedProfile, times(2)).resolveSelectedUserId(null);
        org.mockito.Mockito.verifyNoInteractions(devices);
    }

    @Test
    void chatPageParameterValidationMatchesGoBeforeLookingUpRooms() throws Exception {
        var rooms = mock(ChatService.class);
        var access = mock(ChatAccessService.class);
        var mvc = MockMvcBuilders.standaloneSetup(new ChatsController(rooms), new ChatAccessController(access)).build();
        var page = "/activities/chats/page";
        var members = "/activities/chats/room/members/page";
        var blocked = "/navigator/contacts/blocked";
        var header = "/activities/chats/room/header-sync";
        for (String path : List.of(page, members, blocked)) {
            for (String param : List.of("pendingOnly", "adminServiceOnly"))
                mvc.perform(get(path).param("userId", "b").param(param, "yes")).andExpect(status().isBadRequest());
            mvc.perform(get(path).param("userId", "b").param("limit", "1.5")).andExpect(status().isBadRequest());
        }
        mvc.perform(get("/activities/chats/room/messages").param("userId", "b").param("limit", "2147483648"))
                .andExpect(status().isBadRequest());
        for (String value : List.of("fail", "9223372036854775808", "-9223372036854775809"))
            mvc.perform(get(header).param("userId", "b").param("knownRevision", value)).andExpect(status().isBadRequest());
        org.mockito.Mockito.verifyNoInteractions(rooms, access);
        for (String raw : List.of("1", "true", "T", "t", "True", "TRUE"))
            mvc.perform(get(members).param("userId", "b").param("pendingOnly", raw)).andExpect(status().isOk());
        verify(rooms, times(6)).queryMembersPage("room", "b", null, null, true);
        for (String raw : List.of("0", "false", "F", "f", "False", "FALSE"))
            mvc.perform(get(page).param("userId", "b").param("adminServiceOnly", raw)).andExpect(status().isOk());
        verify(rooms, times(6)).queryChatPage("b", null, null, null, null, null, null, null, null, false, null);
        mvc.perform(get(blocked).param("pendingOnly", "")).andExpect(status().isOk());
        verify(access).blocked(null, null);
        for (long value : new long[] {Long.MAX_VALUE, Long.MIN_VALUE}) {
            mvc.perform(get(header).param("userId", "b").param("knownRevision", Long.toString(value))).andExpect(status().isOk());
            verify(rooms).syncChatHeader("room", "b", value);
        }
    }

    @Test
    void previousChatMessageConstructorKeepsTheOriginalWireFields() throws Exception {
        var message = new ChatMessageDto("m", "client", "p", "Peer", "PE", "man", "picture",
                "content", "sent", false, List.of(), "deleted", "who", "name", "edited", "pinned",
                "actor", null, List.of(), List.of());
        assertThat(message.senderHidden()).isNull();
        assertThat(message.pinnedByUserId()).isEqualTo("actor");
        assertThat(message.deletedByUserId()).isEqualTo("who");
        var mapper = new tools.jackson.databind.ObjectMapper();
        String json = mapper.writeValueAsString(message);
        assertThat(json).doesNotContain("senderHidden");
        assertThat(mapper.readValue(json, ChatMessageDto.class)).isEqualTo(message);
    }

    @Test
    void pendingReplyKeepsOnlyTheReferenceUntilTheSourceIsVerified() {
        var message = new ChatMessage();
        assertThat(ChatPrivacyService.stageReply(message)).isNull();
        ChatPrivacyService.finishReply(chatMessagesRepository, message, null);
        var blank = new ChatMessage.ChatMessageReplyRecord();
        blank.setId("  ");
        message.setReplyTo(blank);
        assertThat(ChatPrivacyService.stageReply(message)).isNull();
        assertThat(message.getReplyTo()).isNull();

        for (String kind : List.of("regular", "notice", "missing", "deleted", "concurrent")) {
            message.setChatId("room");
            message.setId("next");
            var input = new ChatMessage.ChatMessageReplyRecord();
            input.setId(" " + kind + " ");
            input.setSenderId("untrusted");
            input.setSubjectUserId("untrusted");
            input.setSender("untrusted");
            input.setText("excerpt");
            message.setReplyTo(input);
            var quote = ChatPrivacyService.stageReply(message);
            var pending = message.getReplyTo();
            assertThat(pending.getId()).isEqualTo(kind);
            assertThat(pending.getSender()).isEmpty();
            assertThat(pending.getText()).isEmpty();
            assertThat(pending.getSubjectUserId()).isNull();
            assertThat(pending.getSenderId()).isNull();

            var source = new ChatMessage();
            source.setSender("Alex");
            source.setText("joined.");
            boolean notice = kind.equals("notice") || kind.equals("concurrent");
            if (notice) source.setSubjectUserId("b");
            else source.setSenderAvatar(avatar("a", "A"));
            if (kind.equals("deleted")) source.setDeletedAtIso("now");
            when(chatMessagesRepository.findByChatIdAndMessageId("room", kind))
                    .thenReturn(kind.equals("missing") ? Optional.empty() : Optional.of(source));
            boolean unavailable = kind.equals("missing") || kind.equals("deleted");
            var sender = unavailable ? "Deleted user" : notice ? "System" : "Alex";
            var text = unavailable ? "Message unavailable" : notice ? "joined." : "excerpt";
            String author = unavailable || notice ? null : "a";
            String subject = notice ? "b" : null;
            when(chatMessagesRepository.fillPendingReply("room", "next", kind, sender, text, author, subject))
                    .thenReturn(kind.equals("concurrent") ? 0L : 1L);
            ChatPrivacyService.finishReply(chatMessagesRepository, message, quote);
            verify(chatMessagesRepository).fillPendingReply("room", "next", kind, sender, text, author, subject);
            var saved = service.copyReplyRecord(message.getReplyTo());
            boolean redacted = unavailable || kind.equals("concurrent");
            assertThat(saved.getSender()).isEqualTo(redacted ? "Deleted user" : sender);
            assertThat(saved.getText()).isEqualTo(redacted ? "Message unavailable" : text);
            assertThat(saved.getSenderId()).isEqualTo(author);
            assertThat(saved.getSubjectUserId()).isEqualTo(redacted ? null : subject);
        }
    }

    @Test
    void pollVotesUseOneProfileLookupAndPreserveUnusableLegacyVotes() {
        var alex = user("a", " 🌍 Alex Smith ", null);
        alex.setGender(" Female ");
        alex.setImages(java.util.Arrays.asList(null, " photo "));
        var system = user("b", null, " SYS ");
        system.setGender("system");
        var deleted = user("d", "Old", "OLD");
        deleted.setStatus("d");
        var removed = user("e", "Gone", "OLD");
        removed.setProfileStatus("DELETED");
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(
                java.util.Arrays.asList(alex, null, system, user("c", "Carol", ""), deleted, removed));
        var raw = new ChatMessageAttachmentDto("vote", "poll", "Choose", null, null, null, null, null, null, """
                {"options":[null,{},{"votes":[null,{},{"userId":1},{"userId":"a","name":"fake","imageUrl":"fake"},
                {"userId":"b"},{"userId":"c"}]},{"votes":[{"userId":"d"},{"userId":"e"},{"userId":"f"}]}]}
                """, null, null, null, null);
        var saved = service.normalizeAttachments(List.of(raw, raw));
        verify(usersRepository).findByUserIdIn(argThat(ids -> ids.size() == 6 &&
                ids.containsAll(List.of("a", "b", "c", "d", "e", "f"))));
        assertThat(saved.getFirst().getDescription()).isEqualTo(saved.getLast().getDescription());
        var options = Document.parse(saved.getFirst().getDescription()).getList("options", Document.class);
        var yes = options.get(2).getList("votes", Document.class);
        assertThat(yes.get(2)).isEqualTo(new Document("userId", 1));
        assertThat(yes.get(3)).isEqualTo(new Document("userId", "a").append("name", "🌍 Alex Smith")
                .append("initials", "🌍S").append("gender", "woman").append("imageUrl", "photo"));
        assertThat(yes.get(4)).containsEntry("name", "b").containsEntry("initials", "SYS").containsEntry("gender", "system");
        assertThat(yes.get(5)).containsEntry("name", "Carol").containsEntry("initials", "CA").containsEntry("gender", "man");
        assertThat(options.get(3).getList("votes", Document.class)).allSatisfy(vote ->
                assertThat(vote).containsEntry("name", "Deleted user").containsEntry("initials", "DU")
                        .containsEntry("gender", "deleted").containsEntry("imageUrl", ""));
        var copy = service.copyAttachmentRecords(saved);
        assertThat(copy).usingRecursiveComparison().isEqualTo(saved);
        copy.getFirst().setTitle("changed");
        assertThat(saved.getFirst().getTitle()).isEqualTo("Choose");
    }

    @Test
    void pollVotesIgnoreMalformedAndNonStringVotersWithoutProfileReads() {
        var item = new ChatMessage.ChatMessageAttachmentRecord();
        item.setType(" POLL ");
        for (String raw : List.of(" ", "broken", "{}", "{options:[1,{}, {votes:[null,{}, {userId:1}]}]}")) {
            item.setDescription(raw);
            service.canonicalizePollVotePresentations(java.util.Arrays.asList(null, item));
            assertThat(item.getDescription()).isEqualTo(raw);
        }
        var message = new ChatMessage();
        message.setAttachments(List.of(item));
        message.refreshMessageSearchFields();
        assertThat(message.getPollVoterUserIds()).containsExactly("1");
        verify(usersRepository, never()).findByUserIdIn(anyCollection());
    }

    @Test
    void pollVoteOnlyChangesActorAndNeverDropsInvisibleVotersOrUnrelatedAttachments() {
        var poll = new ChatMessage.ChatMessageAttachmentRecord();
        poll.setId("vote");
        poll.setType("poll");
        poll.setTitle("Choose");
        poll.setDescription("{options:[null,{id:'yes',votes:[{userId:'a',name:'Alex'},{userId:'c'}]},"
                + "{id:'no',votes:[{userId:'b'}]},{id:'maybe'}]}");
        var second = new ChatMessage.ChatMessageAttachmentRecord();
        second.setId("other-poll");
        second.setType("poll");
        second.setDescription("{options:[]}");
        var image = new ChatMessage.ChatMessageAttachmentRecord();
        image.setType("image");
        image.setUrl("photo");
        var message = new ChatMessage();
        message.setAttachments(List.of(image, second, poll));
        var incoming = new ChatMessage.ChatMessageAttachmentRecord();
        incoming.setId("vote");
        incoming.setType("poll");
        incoming.setTitle("Replaced");
        incoming.setDescription("{options:[null,{id:'yes',votes:[{userId:'b'},{userId:'forged'}]},{id:'maybe'}]}");
        service.mergePollVotes(message, List.of(image, incoming), "b");
        message.refreshMessageSearchFields();
        assertThat(message.getAttachments()).containsExactly(image, second, poll);
        assertThat(poll.getTitle()).isEqualTo("Choose");
        assertThat(message.getPollVoterUserIds()).containsExactly("a", "c", "b");
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(
                user("a", "Alex", "A"), user("b", "Bea", "B"), user("c", "Chris", "C")));
        var mapper = new ChatMessageMapper(profileDirectory(), Optional.empty());
        var visible = mapper.toDtos(List.of(message), "b", List.of(), java.util.Set.of("a")).getFirst();
        assertThat(visible.attachments().get(2).description()).doesNotContain("Alex");
        assertThat(mapper.toDtos(List.of(message), "c").getFirst().attachments().get(2).description()).contains("Alex");
        incoming.setDescription("{options:[]}");
        service.mergePollVotes(message, List.of(incoming), "b");
        message.refreshMessageSearchFields();
        assertThat(message.getPollVoterUserIds()).containsExactly("a", "c");
        service.mergePollVotes(message, List.of(image), "b");
        assertThat(message.getAttachments()).containsExactly(image);
        service.mergePollVotes(message, List.of(incoming), "b");
        assertThat(message.getAttachments()).containsExactly(incoming);
    }

    @Test
    void pollVoteWithdrawsOnlyTheActorWhenNoOptionsAreSubmitted() {
        var poll = new ChatMessage.ChatMessageAttachmentRecord();
        poll.setId("vote");
        poll.setType("poll");
        poll.setDescription("{options:[{id:'one',votes:[{userId:'a'},{userId:'b'}]}]}");
        var message = new ChatMessage();
        message.setAttachments(java.util.Arrays.asList(null, poll));
        var incoming = new ChatMessage.ChatMessageAttachmentRecord();
        incoming.setId("vote");
        incoming.setType("poll");
        String original = poll.getDescription();
        for (String input : List.of("{}", "{", "null")) {
            poll.setDescription(original);
            incoming.setDescription(input);
            service.mergePollVotes(message, List.of(incoming), "a");
            message.refreshMessageSearchFields();
            assertThat(message.getPollVoterUserIds()).containsExactly("b");
        }
    }

    @Test
    void pollVotePreservesMalformedAndUnchangedDescriptions() {
        for (String raw : List.of("{", "null", "{}", "{options:{}}", "{options:[1,[],{votes:[null,{}]}]}")) {
            var poll = new ChatMessage.ChatMessageAttachmentRecord();
            poll.setId("vote");
            poll.setType("poll");
            poll.setDescription(raw);
            var message = new ChatMessage();
            message.setAttachments(List.of(poll));
            service.mergePollVotes(message, List.of(poll), "x");
            assertThat(poll.getDescription()).isEqualTo(raw);
        }
    }

    @Test
    void chatActivityOnlyTargetsActiveNamedOwnersForBothMessagesAndTyping() {
        var active = chat("room", "sender", 0);
        active.setChannelType("contact");
        var archived = chat("room", "viewer", 0);
        archived.setArchivedAtIso("2026-02-01T10:00:00Z");
        var rooms = java.util.Arrays.asList(null, active, archived, chat("room", " ", 0));
        var event = service.messageEvent("room", message("m", "sender", "sender", "2026-01-03T08:00:00Z"), rooms);
        assertThat(event.recipientIds()).containsOnlyKeys("sender");
        service.publishActivity(new ChatOperations.ChatDocumentsSnapshot("room", active, rooms),
                ChatStreamEvent.typing("room", "sender", "Sender", "S", "man", true));
        verify(chatStreamPublisher).publish(argThat(frame -> frame.recipientIds().keySet().equals(java.util.Set.of("sender"))));
    }

    @Test
    void chatActivitySkipsBothBlockDirectionsAndFailedLookups() {
        var rooms = List.of("s", "a", "b", "c").stream().map(owner ->
                chat("room", owner, 0, "2026-01-03T08:00:00Z", "contact")).toList();
        var viewer = rooms.getFirst();
        var typing = ChatStreamEvent.typing("room", "s", "Sender", "S", "man", true);
        var pair = new ChatOperations.ChatDocumentsSnapshot("room", viewer, rooms.subList(0, 2));
        service.publishActivity(pair, typing);
        verify(mongoTemplate, never()).find(any(Query.class), eq(Document.class), eq("users"));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users")))
                .thenReturn(List.of(new Document("userId", "s").append("blockedUserIds", List.of("a")),
                        new Document("userId", "b")))
                .thenReturn(List.of(new Document("userId", "s").append("blockedUserIds", List.of("a"))))
                .thenThrow(new DataAccessResourceFailureException("read"));
        var group = new ChatOperations.ChatDocumentsSnapshot("room", viewer, rooms);
        service.publishActivity(group, typing);
        viewer.setContactGroup(true);
        service.publishActivity(pair, typing);
        viewer.setChannelType("event");
        service.publishActivity(group, typing);
        service.publishActivity(new ChatOperations.ChatDocumentsSnapshot("room", viewer, List.of()), typing);
        var capture = ArgumentCaptor.forClass(ChatStreamEvent.class);
        verify(chatStreamPublisher, times(3)).publish(capture.capture());
        var events = capture.getAllValues();
        assertThat(events.get(0).recipientIds()).containsOnlyKeys("s", "a");
        assertThat(events.get(1).recipientIds()).containsOnlyKeys("s", "c");
        assertThat(events.get(2).recipientIds()).containsOnlyKeys("s");
    }

    @Test
    void messageDeliveryIsolatesBothBlockDirectionsAndLimitsContactRecipients() {
        var sent = "2026-01-03T08:00:00Z";
        var rooms = List.of("a", "b", "c").stream().map(owner -> {
            var copy = chat("chat-1", owner, 0, sent, "contact");
            copy.setMemberIds(List.of("other"));
            return copy;
        }).toList();
        var message = message("m", "s", "s", sent);
        message.setClientId("private");
        message.setSender("Alex");
        var alex = user("s", "Alex", "A");
        when(usersRepository.findByUserId("s")).thenReturn(Optional.of(alex));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(alex));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users"))).thenReturn(List.of(
                new Document("userId", "s").append("blockedUserIds", List.of("c", "outside")),
                new Document("userId", "a").append("blockedUserIds", List.of("s")),
                new Document("userId", "other").append("blockedUserIds", List.of("b"))));
        var event = service.messageEvent("chat-1", message, rooms);
        assertThat(event.recipientIds()).containsOnlyKeys("a", "b", "c");
        assertThat(event.viewerMessages()).containsOnlyKeys("a", "c");
        assertThat(event.toSocketEvent("b").message().senderName()).isEqualTo("Alex");
        for (String id : List.of("a", "c")) {
            var view = event.toSocketEvent(id).message();
            assertThat(view.senderHidden()).isTrue();
            assertThat(view.clientId()).isEmpty();
            assertThat(view.readBy()).isEmpty();
            assertThat(view.text()).isEqualTo("hello");
        }
        var ordinary = service.messageEvent("chat-1", message, List.of());
        assertThat(ordinary.viewerMessages()).isNull();
        assertThat(ordinary.recipientIds()).isNull();
        verify(mongoTemplate).find(any(Query.class), eq(Document.class), eq("users"));
        verify(usersRepository).findByUserIdIn(anyCollection());
    }

    @Test
    void personalBlockKeepsTextAndOnlyDisplaysTheProfileWhileBothMembersRemain() {
        var sent = "2026-01-03T08:00:00Z";
        var room = chat("chat-1", "viewer", 0, sent, "event");
        var blocked = message("s", "a", "a", sent);
        blocked.setClientId("private");
        blocked.setPinnedByUserId("a");
        blocked.setReadBy(List.of(readAvatar("a", "A"), readAvatar("c", "C")));
        var first = new ChatMessage.ChatMessageReactionRecord();
        first.setUserId("a");
        var second = new ChatMessage.ChatMessageReactionRecord();
        second.setUserId("c");
        second.setUserName(" Chris ");
        second.setUserGender(" Female ");
        var removed = new ChatMessage.ChatMessageReactionRecord();
        removed.setUserId("gone");
        removed.setUserName("Old");
        removed.setUserInitials("O");
        removed.setReactedAtIso(" then ");
        blocked.setReactions(List.of(first, second, removed));
        var privateFile = new ChatMessage.ChatMessageAttachmentRecord();
        privateFile.setOwnerUserId("a");
        var visibleFile = new ChatMessage.ChatMessageAttachmentRecord();
        visibleFile.setOwnerUserId("c");
        visibleFile.setTitle(" Photo ");
        visibleFile.setLifecycleRevision(7L);
        visibleFile.setStatus(" unavailable ");
        visibleFile.setSizeBytes(123L);
        blocked.setAttachments(List.of(privateFile, visibleFile));
        var other = message("v", "c", "c", sent);
        other.setAttachments(blocked.getAttachments());
        var deleted = message("d", "c", "c", sent);
        deleted.setDeletedAtIso(sent);
        deleted.setDeletedByUserId("a");
        deleted.setDeletedByName("Alex");
        var alex = user("a", "Alex", "A");
        alex.setImages(List.of("photo"));
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(room));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(3L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(eq("chat-1"), any(Pageable.class)))
                .thenReturn(List.of(blocked, other, deleted));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users")))
                .thenReturn(List.of(new Document("userId", "a").append("blockedUserIds", List.of("viewer"))));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(alex, user("c", "Chris", "C")));
        for (var members : List.of(List.of("a", "viewer"), List.of("viewer"), List.of("a"))) {
            room.setMemberIds(members);
            var items = service.queryMessagesPage("chat-1", "viewer", 10, null, null, false).items();
            var view = items.getFirst();
            boolean visible = members.size() == 2;
            assertThat(view.text()).isEqualTo("hello");
            assertThat(view.senderId()).isEmpty();
            assertThat(view.clientId()).isEmpty();
            assertThat(view.senderHidden()).isEqualTo(visible ? null : Boolean.TRUE);
            assertThat(view.senderName()).isEqualTo(visible ? "Sender User" : "");
            assertThat(view.senderImageUrl()).isEqualTo(visible ? "photo" : "");
            assertThat(view.pinnedByUserId()).isEmpty();
            assertThat(view.readBy()).extracting("id").containsExactly("c");
            assertThat(view.reactions()).extracting("userId").containsExactly("c", "gone");
            assertThat(view.reactions()).extracting("userName").containsExactly("Chris", "Deleted user");
            assertThat(view.reactions()).extracting("userGender").containsExactly("woman", "deleted");
            assertThat(view.reactions().getLast().userInitials()).isEqualTo("DU");
            assertThat(view.reactions().getLast().reactedAtIso()).isEqualTo("then");
            assertThat(view.attachments()).isEmpty();
            assertThat(items.get(1).attachments()).extracting("ownerUserId").containsExactly("c");
            var file = items.get(1).attachments().getFirst();
            assertThat(file.title()).isEqualTo("Photo");
            assertThat(file.status()).isEqualTo("unavailable");
            assertThat(file.sizeBytes()).isEqualTo(123L);
            assertThat(file.getClass().getRecordComponents()).extracting("name").doesNotContain("lifecycleRevision");
            assertThat(items.get(1).senderId()).isEqualTo("c");
            assertThat(items.get(2).deletedByUserId()).isEmpty();
            assertThat(items.get(2).deletedByName()).isEmpty();
        }
    }

    @Test
    void memberNoticeBodiesAndQuotedRepliesMatchPreviewVisibility() {
        var room = chat("room", "viewer", 0, "2026-01-03T08:00:00Z", "event");
        var notice = new ChatMessage();
        notice.setId("m");
        notice.setSubjectUserId("a");
        notice.setSender("System");
        notice.setText("joined.");
        var response = new ChatMessage();
        var reply = new ChatMessage.ChatMessageReplyRecord();
        reply.setId("m");
        reply.setSubjectUserId("a");
        reply.setSender("System");
        reply.setText("joined.");
        response.setId("n");
        response.setReplyTo(reply);
        var ordinary = new ChatMessage();
        ordinary.setId("p");
        var quote = new ChatMessage.ChatMessageReplyRecord();
        quote.setId("t");
        quote.setSenderId("a");
        quote.setSender("Alex");
        quote.setText("Hello");
        ordinary.setReplyTo(quote);
        var removed = new ChatMessage();
        removed.setId("q");
        removed.setDeletedAtIso("now");
        removed.setSubjectUserId("a");
        removed.setReplyTo(reply);

        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room));
        when(chatMessagesRepository.countByChatId("room")).thenReturn(4L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(eq("room"), any(Pageable.class)))
                .thenReturn(List.of(notice, response, ordinary, removed));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users")))
                .thenReturn(List.of(new Document("userId", "a").append("blockedUserIds", List.of("viewer"))));
        when(usersRepository.findByUserIdIn(anyCollection())).thenAnswer(call -> {
            assertThat((java.util.Collection<String>) call.getArgument(0)).containsExactly("a");
            return List.of(user("a", " Alex ", "A"));
        });
        for (var members : List.of(List.of("a", "viewer"), List.of("viewer"), List.of("a"))) {
            room.setMemberIds(members);
            var items = service.queryMessagesPage("room", "viewer", 10, null, null, false).items();
            var expected = members.size() == 2 ? "Alex joined." : "A member joined.";
            assertThat(items.get(0).text()).isEqualTo(expected);
            assertThat(items.get(1).replyTo().text()).isEqualTo(expected);
            assertThat(items.get(1).replyTo().sender()).isEqualTo("System");
            assertThat(items.get(2).replyTo().sender()).isEqualTo(members.size() == 2 ? "Alex" : "");
            assertThat(items.get(3).text()).isEmpty();
            assertThat(items.get(3).replyTo()).isNull();
        }
    }

    @Test
    void memberNoticePreviewsUseOriginalMembershipInListsDetailsAndHeaders() {
        var room = chat("r", "viewer", 0, "2026-01-03T08:00:00Z", "event");
        room.setLastMessage("joined.");
        room.setLastSubjectUserId("a");
        var person = user("a", " Alex ", "A");
        var viewer = new Document("userId", "viewer").append("blockedUserIds", List.of("a"));
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        stubEmptyMenuCounters("viewer");
        when(chatsRepository.findByChatId("r")).thenReturn(List.of(room));
        when(chatsRepository.findByOwnerUserIdAndChatId("viewer", "r")).thenReturn(Optional.of(room));
        when(mongoTemplate.find(any(Query.class), eq(Chat.class))).thenReturn(List.of(room));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users"))).thenReturn(List.of(viewer));
        when(usersRepository.findByUserIdIn(anyCollection())).thenAnswer(call -> {
            assertThat((java.util.Collection<String>) call.getArgument(0)).contains("a");
            return List.of(person);
        });
        when(usersRepository.findByUserId("a")).thenReturn(Optional.of(person));
        var controller = new ChatsController(service);
        java.util.function.Consumer<String> check = expected -> {
            assertThat(controller.queryChats("viewer").getFirst().lastMessage()).isEqualTo(expected);
            assertThat(controller.queryChatById("r", "viewer").lastMessage()).isEqualTo(expected);
            assertThat(controller.syncChatHeader("r", "viewer", null).lastMessage()).isEqualTo(expected);
        };
        room.setMemberIds(List.of("a", "viewer"));
        check.accept("Alex joined.");
        room.setMemberIds(List.of("viewer"));
        check.accept("A member joined.");
        room.setMemberIds(List.of("a"));
        check.accept("A member joined.");
        viewer.remove("blockedUserIds");
        check.accept("Alex joined.");
        person.setStatus("d");
        check.accept("A member joined.");
        person.setStatus("A");
        person.setProfileStatus("DELETED");
        check.accept("A member joined.");
        org.mockito.Mockito.doReturn(List.of()).when(usersRepository).findByUserIdIn(anyCollection());
        when(usersRepository.findByUserId("a")).thenReturn(Optional.empty());
        check.accept("A member joined.");
    }

    @Test
    void syncChatHeaderResolvesTheTrimmedRoomBeforeLoadingTheAccountCopy() throws Exception {
        var controller = new ChatsController(service);
        assertThatThrownBy(() -> controller.syncChatHeader(" ", "child", null)).hasMessageContaining("400");
        org.mockito.Mockito.verifyNoInteractions(selectedProfile, accessControlService, chatsRepository);
        when(selectedProfile.resolveSelectedUserId("child")).thenReturn("child");
        when(accessControlService.resolveChatActorUserId("room", "child")).thenReturn("", "parent");
        assertThatThrownBy(() -> controller.syncChatHeader(" room ", "child", null)).hasMessageContaining("401");
        org.mockito.Mockito.verifyNoInteractions(chatsRepository);
        var room = chat("room", "parent", 2);
        when(chatsRepository.findByOwnerUserIdAndChatId("parent", "room"))
                .thenReturn(Optional.empty(), Optional.of(room)).thenThrow(new DataAccessResourceFailureException("room"));
        stubEmptyMenuCounters("parent");
        assertThatThrownBy(() -> controller.syncChatHeader(" room ", "child", null)).hasMessageContaining("404");
        assertThat(controller.syncChatHeader(" room ", "child", null).unread()).isEqualTo(2);
        var mvc = MockMvcBuilders.standaloneSetup(controller).build();
        mvc.perform(get("/activities/chats/room/header-sync").param("userId", "child"))
                .andExpect(status().isServiceUnavailable());
    }

    @Test
    void syncChatHeaderDoesNotAssumeTwoParticipantsInIncompleteContactRooms() {
        var room = chat("r", "viewer", 0);
        room.setChannelType("contact");
        room.setMemberIds(List.of("viewer"));
        room.setLastSenderId("former");
        room.setDateIso(" ");
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        stubEmptyMenuCounters("viewer");
        when(chatsRepository.findByOwnerUserIdAndChatId("viewer", "r")).thenReturn(Optional.of(room));
        var header = service.syncChatHeader("r", "viewer", null);
        assertThat(header.dateIso()).isNull();
        assertThat(header.lastSenderId()).isNull();
    }

    @Test
    void syncChatHeaderHidesMissingGroupSendersAndAvoidsSelfLookups() {
        var room = chat("r", "viewer", 0);
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        stubEmptyMenuCounters("viewer");
        when(chatsRepository.findByOwnerUserIdAndChatId("viewer", "r")).thenReturn(Optional.of(room));
        assertThat(service.syncChatHeader("r", "viewer", null).lastSenderId()).isNull();
        room.setLastSenderId("viewer");
        assertThat(service.syncChatHeader("r", "viewer", null).lastSenderId()).isEqualTo("viewer");
        org.mockito.Mockito.verifyNoInteractions(mongoTemplate);
        room.setLastSenderId("missing");
        assertThat(service.syncChatHeader("r", "viewer", null).lastSenderId()).isNull();
        verify(mongoTemplate).find(any(Query.class), eq(Document.class), eq("users"));
    }

    @Test
    void syncChatHeaderReturnsTheCurrentPersistedListRowState() {
        Chat viewerChat = chat("chat-1", "viewer", 3, "2026-08-30T05:15:00Z", "contact");
        viewerChat.setRevision(42L);
        viewerChat.setOwnerStatus("A");
        viewerChat.setLastMessage("Latest group message");
        viewerChat.setLastSenderId("sender");
        viewerChat.setContextStartAtIso("2026-08-30T06:00:00Z");
        viewerChat.setContextEndAtIso("2026-08-30T07:30:00Z");

        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(homeUserProfileService.queryMenuCounters("viewer")).thenReturn(new UserMenuCountersDto(3, new UserChatCountersDto(3, 0, null, 3), 0));
        when(chatsRepository.findByOwnerUserIdAndChatId("viewer", "chat-1"))
                .thenReturn(Optional.of(viewerChat));

        var unchanged = service.syncChatHeader("chat-1", "viewer", 42L);
        var changed = service.syncChatHeader("chat-1", "viewer", 41L);

        assertThat(unchanged.changed()).isFalse();
        assertThat(changed.changed()).isTrue();
        assertThat(changed.revision()).isEqualTo(42L);
        assertThat(changed.ownerStatus()).isEqualTo("A");
        assertThat(changed.unread()).isEqualTo(3);
        assertThat(changed.lastMessage()).isEqualTo("Latest group message");
        assertThat(changed.lastSenderId()).isEqualTo("sender");
        assertThat(changed.dateIso()).isEqualTo("2026-08-30T05:15:00Z");
        assertThat(changed.contextStartAtIso()).isEqualTo("2026-08-30T06:00:00Z");
        assertThat(changed.contextEndAtIso()).isEqualTo("2026-08-30T07:30:00Z");
        assertThat(changed.chats()).isEqualTo(3);
        assertThat(changed.chatCounters().contacts()).isEqualTo(3);
    }

    @Test
    void attachmentSummaryUsesTheFirstItemAndClearsDeletedNotices() {
        var room = new Chat();
        var latest = new ChatMessage();
        latest.setId("m");
        latest.setSubjectUserId("b");
        var attachment = new ChatMessage.ChatMessageAttachmentRecord();
        latest.setAttachments(List.of(attachment, new ChatMessage.ChatMessageAttachmentRecord()));
        Map.of(
                " IMAGE ", "Sent an image",
                "event", "Shared an event",
                "asset", "Shared an asset",
                "voice", "Sent a voice clip",
                "poll", "Created a poll",
                "link", "Shared a link",
                "doc", "Notes",
                "file", "Shared an attachment"
        ).forEach((kind, expected) -> {
            attachment.setType(kind);
            attachment.setTitle(kind.equals("doc") ? " Notes " : " ");
            ChatMessageMapper.applyPreview(room, latest);
            assertThat(room.getLastMessageId()).isEqualTo("m");
            assertThat(room.getLastMessage()).isEqualTo(expected);
            assertThat(room.getLastSubjectUserId()).isEqualTo("b");
        });
        latest.setText(" hi ");
        ChatMessageMapper.applyPreview(room, latest);
        assertThat(room.getLastMessage()).isEqualTo("hi");
        latest.setDeletedAtIso("now");
        ChatMessageMapper.applyPreview(room, latest);
        assertThat(room.getLastMessage()).isEqualTo("Deleted a message");
        assertThat(room.getLastSubjectUserId()).isNull();
        ChatMessageMapper.applyPreview(room, null);
        assertThat(room.getLastMessageId()).isNull();
        assertThat(room.getLastMessage()).isEmpty();
    }

    @Test
    void unreadLimitStillUpdatesThePreviewWithoutCreditingTheAccount() {
        var room = chat("chat-1", "viewer", Integer.MAX_VALUE);
        var msg = message("next", "sender", "viewer", "2026-01-03T08:00:00Z");
        when(mongoTemplate.bulkOps(BulkOperations.BulkMode.UNORDERED, Chat.class)).thenReturn(bulkOperations);
        var updated = service.updateChatSummaries(List.of(room), msg, "sender", true);
        assertThat(updated.getFirst().getUnread()).isEqualTo(Integer.MAX_VALUE);
        var change = ArgumentCaptor.forClass(Update.class);
        verify(bulkOperations).updateOne(any(Query.class), change.capture());
        verify(bulkOperations).execute();
        assertThat(change.getValue().getUpdateObject().get("$set", Document.class))
                .containsEntry("lastMessageId", "next").containsEntry("unread", Integer.MAX_VALUE);
        verify(mongoTemplate, never()).bulkOps(BulkOperations.BulkMode.UNORDERED, Users.class);
    }

    @Test
    void systemMessagesSkipMissingInputsAndNeverWriteAnUnknownRoom() {
        for (String id : List.of(" ", "missing")) {
            assertThat(service.postSystemMessage(id, "notice", null)).isNull();
            assertThat(service.ensureInitialSystemMessage(id, "welcome", null)).isNull();
        }
        assertThat(service.postSystemMessage("room", " ", null)).isNull();
        assertThat(service.ensureInitialSystemMessage("room", null, null)).isNull();
        verify(chatsRepository, times(2)).findByChatId("missing");
        org.mockito.Mockito.verifyNoMoreInteractions(chatsRepository);
        org.mockito.Mockito.verifyNoInteractions(chatMessagesRepository, chatStreamPublisher, chatPushNotificationService);
    }

    @Test
    void systemMessageStoresTheSameIdAsThePreviewAndPublishesOneNotice() {
        var room = chat("room", "viewer", 2, "2026-01-03T08:00:00Z", "supportCase");
        room.setMemberIds(List.of("viewer"));
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room));
        when(mongoTemplate.bulkOps(BulkOperations.BulkMode.UNORDERED, Chat.class)).thenReturn(bulkOperations);
        when(mongoTemplate.bulkOps(BulkOperations.BulkMode.UNORDERED, Users.class)).thenReturn(userCounterBulkOperations);
        var result = service.postSystemMessage(" room ", " Notice ", " ");
        var saved = ArgumentCaptor.forClass(ChatMessage.class);
        verify(chatMessagesRepository).save(saved.capture());
        var message = saved.getValue();
        assertThat(message.getId()).isEqualTo(result.id());
        assertThat(message.getMongoId()).isEqualTo(ChatMessage.buildMongoId("room", result.id()));
        assertThat(message.getChatId()).isEqualTo("room");
        assertThat(result.text()).isEqualTo("Notice");
        assertThat(result.clientId()).isEqualTo("system");
        assertThat(result.senderGender()).isEqualTo("system");
        assertThat(result.senderId()).isEmpty();
        var preview = ArgumentCaptor.forClass(Update.class);
        verify(bulkOperations).updateOne(any(Query.class), preview.capture());
        assertThat(preview.getValue().getUpdateObject().get("$set", Document.class))
                .containsEntry("lastMessageId", result.id()).containsEntry("unread", 3);
        verify(userCounterBulkOperations).execute();
        var stream = ArgumentCaptor.forClass(ChatStreamEvent.class);
        verify(chatStreamPublisher).publishAsync(stream.capture(), any());
        assertThat(stream.getValue().id()).isEqualTo(result.id());
        verify(chatPushNotificationService).notifyRecipients(any(), eq(stream.getValue()));
        verify(adminTelemetryService).record("chat.message.system", "chats", "room", "system");
    }

    @Test
    void initialSystemMessageRaceOnlyReplaysTheCommittedWinner() {
        var room = chat("room", "viewer", 0);
        room.setMemberIds(List.of("viewer"));
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room));
        var winner = service.buildSystemMessage("original", "welcome");
        winner.setId("system:welcome");
        when(chatMessagesRepository.findByChatIdAndMessageId("room", "system:welcome"))
                .thenReturn(Optional.empty()).thenReturn(Optional.of(winner)).thenReturn(Optional.empty());
        var collision = new org.springframework.dao.DuplicateKeyException("already inserted");
        when(chatMessagesRepository.insert(any(ChatMessage.class))).thenThrow(collision);
        assertThat(service.ensureInitialSystemMessage("room", "duplicate", null).text()).isEqualTo("original");
        assertThatThrownBy(() -> service.ensureInitialSystemMessage("room", "missing", null)).isSameAs(collision);
        verify(chatMessagesRepository, times(4)).findByChatIdAndMessageId("room", "system:welcome");
        org.mockito.Mockito.verifyNoInteractions(mongoTemplate, chatStreamPublisher, chatPushNotificationService, adminTelemetryService);
    }

    @Test
    void typingAndCallModerationRequireLiveRoomAccessAndResolvedIdentity() {
        var user = user("viewer", " Viewer Alex ", "");
        user.setGender("Female");
        assertThat(service.hasChatAccess(" ", "viewer")).isFalse();
        assertThat(service.hasChatAccess("room", " ")).isFalse();
        assertThat(service.canModerateCall("missing", "viewer")).isFalse();
        assertThatThrownBy(() -> service.sendTypingSignal("room", "viewer", true)).hasMessageContaining("401");
        when(selectedProfile.resolveSelectedUserId("child")).thenReturn(" viewer ");
        assertThatThrownBy(() -> service.sendTypingSignal(" ", "child", true)).hasMessageContaining("404");
        var room = chat("room", "sender", 0);
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room));
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(user));
        when(adminMenuCounterService.isAdminUser(user)).thenReturn(false, true);
        assertThat(service.canModerateCall("room", "viewer")).isFalse();
        assertThat(service.canModerateCall("room", "viewer")).isTrue();
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users")))
                .thenReturn(List.of()).thenReturn(List.of())
                .thenReturn(List.of(new Document("userId", "viewer").append("blockedUserIds", List.of("sender"))))
                .thenThrow(new DataAccessResourceFailureException("offline"));
        service.sendTypingSignal("room", "child", true);
        service.sendTypingSignal("room", "child", null);
        service.sendTypingSignal("room", "child", true);
        service.sendTypingSignal("room", "child", true);
        var published = ArgumentCaptor.forClass(ChatStreamEvent.class);
        verify(chatStreamPublisher, times(2)).publish(published.capture());
        assertThat(published.getAllValues()).extracting(ChatStreamEvent::typing).containsExactly(true, false);
        assertThat(published.getAllValues()).allSatisfy(event -> {
            assertThat(event.senderId()).isEqualTo("viewer");
            assertThat(event.senderName()).isEqualTo("Viewer Alex");
            assertThat(event.senderInitials()).isEqualTo("VA");
            assertThat(event.senderGender()).isEqualTo("woman");
            assertThat(event.recipientIds()).containsOnlyKeys("sender");
        });
        verify(chatsRepository, never()).save(any());
    }

    @Test
    void initialSystemMessageIsStoredOnceAndIncrementsEveryParticipantChatCounterOnce() {
        Chat first = chat("random-room-1", "user-1", 0, "2026-05-26T08:00:00Z", "contact");
        Chat second = chat("random-room-1", "user-2", 0, "2026-05-26T08:00:00Z", "contact");
        first.setMemberIds(List.of("user-1", "user-2"));
        first.setLastSubjectUserId("user-2");
        second.setMemberIds(List.of("user-1", "user-2"));
        AtomicReference<ChatMessage> inserted = new AtomicReference<>();

        when(chatsRepository.findByChatId("random-room-1")).thenReturn(List.of(first, second));
        when(chatMessagesRepository.findByChatIdAndMessageId(
                "random-room-1",
                "system:random-room-welcome"))
                .thenAnswer(invocation -> Optional.ofNullable(inserted.get()));
        when(chatMessagesRepository.insert(any(ChatMessage.class))).thenAnswer(invocation -> {
            ChatMessage message = invocation.getArgument(0);
            inserted.set(message);
            return message;
        });
        when(mongoTemplate.bulkOps(BulkOperations.BulkMode.UNORDERED, Chat.class))
                .thenReturn(bulkOperations);
        when(mongoTemplate.bulkOps(BulkOperations.BulkMode.UNORDERED, Users.class))
                .thenReturn(userCounterBulkOperations);

        var firstResult = service.ensureInitialSystemMessage(
                "random-room-1",
                "Welcome to this automatically generated room.",
                "random-room-welcome");
        var repeatedResult = service.ensureInitialSystemMessage(
                "random-room-1",
                "Welcome to this automatically generated room.",
                "random-room-welcome");

        assertThat(firstResult).isNotNull();
        assertThat(repeatedResult).isNotNull();
        assertThat(inserted.get()).satisfies(message -> {
            assertThat(message.getId()).isEqualTo("system:random-room-welcome");
            assertThat(message.getSender()).isEqualTo("Templates System");
            assertThat(message.getText()).contains("automatically generated room");
        });
        verify(chatMessagesRepository, times(1)).insert(any(ChatMessage.class));
        ArgumentCaptor<Update> chatUpdates = ArgumentCaptor.forClass(Update.class);
        verify(bulkOperations, times(2)).updateOne(any(Query.class), chatUpdates.capture());
        assertThat(chatUpdates.getAllValues()).allSatisfy(update -> {
            assertThat(update.getUpdateObject().get("$set", Document.class))
                    .containsEntry("lastSubjectUserId", null).containsEntry("lastMessageId", "system:random-room-welcome");
            Document increments = update.getUpdateObject().get("$inc", Document.class);
            assertThat(((Number) increments.get("revision")).longValue()).isEqualTo(1L);
        });
        ArgumentCaptor<Update> counterUpdates = ArgumentCaptor.forClass(Update.class);
        verify(userCounterBulkOperations, times(2)).updateOne(
                any(Query.class),
                counterUpdates.capture());
        verify(userCounterBulkOperations).execute();
        assertThat(counterUpdates.getAllValues()).allSatisfy(update -> {
            Document increments = update.getUpdateObject().get("$inc", Document.class);
            assertThat(((Number) increments.get("activities.chats")).intValue()).isEqualTo(1);
            assertThat(((Number) increments.get("activities.chat.all")).intValue()).isEqualTo(1);
            assertThat(((Number) increments.get("activities.chat.contacts")).intValue()).isEqualTo(1);
        });
    }

    @Test
    void readDeltaRepositoryFallbackPersistsOnlyTheChangedOwnerAndAppliesExactDeltas() {
        var counters = mock(ChatCounters.class);
        var shared = new ChatOperations<com.raxim.myscoutee.domain.accounts.api.ProfileSummaries,
                com.raxim.myscoutee.domain.access.api.AccessPermissions, UserChatCountersDto>(
                chatsRepository, chatMessagesRepository, mongoTemplate, profileDirectory(), accessControlService,
                service.chatMessageMapper, selectedProfile, chatStreamPublisher, chatPushNotificationService,
                adminTelemetryService, devices, counters, userNotificationService, homeUserProfileService) {
            @Override boolean hasChatAccess(Chat chat, String viewer) { return service.hasChatAccess(chat, viewer); }
            @Override String chatCounterContextField(String channel) { return service.chatCounterContextField(channel); }
            @Override List<Chat> updateChatSummaries(List<Chat> rooms, ChatMessage message, String sender, boolean clear) {
                return service.updateChatSummaries(rooms, message, sender, clear);
            }
        };
        try {
            var room = chat("room", "viewer", 4, "2026-05-26T08:00:00Z", "contact");
            room.setRevision(5L);
            assertThat(shared.reduceUnread(null, "viewer", 1, true)).isNull();
            assertThat(shared.reduceUnread(room, "other", 1, false)).isNull();
            assertThat(shared.reduceUnread(room, "viewer", 0, false)).isSameAs(room);
            verify(chatsRepository, never()).save(any(Chat.class));
            when(chatsRepository.save(any(Chat.class))).thenAnswer(call -> call.getArgument(0));
            var reduced = shared.reduceUnread(room, "viewer", 1, false);
            assertThat(reduced.getUnread()).isEqualTo(3);
            assertThat(reduced.getRevision()).isEqualTo(6);
            assertThat(room.getUnread()).isEqualTo(4);
            var cleared = shared.reduceUnread(reduced, "viewer", 0, true);
            assertThat(cleared.getUnread()).isZero();
            verify(counters).increment(new ChatCounters.Change("viewer", "contacts", -1));
            verify(counters).increment(new ChatCounters.Change("viewer", "contacts", -3));
            shared.persistNewOwnerCopies(List.of(room));
            verify(chatsRepository).saveAll(List.of(room));
        } finally {
            shared.shutdownChatWriteExecutor();
        }
    }

    @Test
    void systemMessageSkipsInvalidCopiesAndInvalidCounterChanges() {
        var invalid = chat("room", " ", 0);
        invalid.setMongoId(" ");
        var notice = message("m", "sender", "viewer", "2026-01-03T08:00:00Z");
        assertThat(service.updateChatSummaries(null, notice, "", false)).isEmpty();
        assertThat(service.updateChatSummaries(List.of(), notice, "", false)).isEmpty();
        assertThat(service.updateChatSummaries(List.of(invalid), null, "", false)).isEmpty();
        when(mongoTemplate.bulkOps(BulkOperations.BulkMode.UNORDERED, Chat.class)).thenReturn(bulkOperations);
        assertThat(service.updateChatSummaries(java.util.Arrays.asList(null, invalid), notice, "", false)).isEmpty();
        org.mockito.Mockito.verifyNoInteractions(bulkOperations);
        service.incrementStoredChatCounters(null, 1);
        service.incrementStoredChatCounters(invalid, 1);
        service.incrementStoredChatCounters(chat("room", "viewer", 4), 0);
        service.incrementStoredChatCounters(null);
        service.incrementStoredChatCounters(java.util.Arrays.asList(null,
                new ChatOperations.ChatCounterChange(null, 1),
                new ChatOperations.ChatCounterChange(invalid, 1),
                new ChatOperations.ChatCounterChange(chat("room", "viewer", 4), 0)));
        verify(mongoTemplate, never()).bulkOps(any(), eq(Users.class));
        assertThat(service.chatCounterContextField("appSupport")).isEqualTo("appSupport");
        var menu = new UserMenuCountersDto(1, new UserChatCountersDto(1, 0, null, 1), 0);
        when(homeUserProfileService.queryMenuCounters("viewer")).thenReturn(menu);
        assertThat(service.menu("viewer")).isSameAs(menu);
    }

    @Test
    void messageWriteRechecksMissingSnapshotsAndBuildsOnlyNonemptyQuoteReferences() {
        assertThatThrownBy(() -> service.chatDocumentsForMutation(null, "viewer")).hasMessageContaining("403");
        var room = chat("room", "viewer", 1);
        room.setMemberIds(List.of("viewer"));
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room));
        for (var missing : java.util.Arrays.<List<Chat>>asList(null, List.of())) {
            var snapshot = new ChatOperations.ChatDocumentsSnapshot("room", null, missing);
            assertThat(service.chatDocumentsForMutation(snapshot, "viewer")).containsExactly(room);
        }
        assertThat(service.normalizeReply(new ChatMessageReplyDto(" ", "sender", "stale"))).isNull();
        var reply = service.normalizeReply(new ChatMessageReplyDto(" m ", " sender ", " text "));
        assertThat(reply.getId()).isEqualTo("m");
        assertThat(reply.getSender()).isEqualTo("sender");
        assertThat(reply.getText()).isEqualTo("text");
        assertThat(service.ensureOwnerCopies(null)).isEmpty();
        assertThat(service.ensureOwnerCopies(java.util.Arrays.asList(null, chat(" ", "viewer", 0)))).isEmpty();
    }

    @Test
    void directRoomSkipsIncompleteOwnersAndKeepsTheNoticeSubjectWhenLoadingProfiles() {
        var room = chat("room", " ", 0);
        room.setMemberIds(java.util.Arrays.asList(" viewer ", " ", null, "viewer"));
        room.setLastSubjectUserId(" former ");
        var viewer = user("viewer", " ", "");
        var former = user("former", "Former member", "FM");
        when(chatsRepository.findByChatId("room")).thenReturn(java.util.Arrays.asList(null, room, chat("room", "viewer", 0)));
        assertThat(service.ensureOwnerCopies(List.of(room))).containsExactly(room);
        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), anyString());
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(
                java.util.Arrays.asList(null, user(" ", "", ""), viewer, former));
        assertThat(service.chatMemberUsers(null)).isEmpty();
        assertThat(service.chatMemberUsers(java.util.Arrays.asList(null, room)))
                .containsOnlyKeys("viewer", "former");
        verify(usersRepository).findByUserIdIn(java.util.Set.of("viewer", "former"));
        assertThat(service.resolveUserName(null, " viewer ")).isEqualTo("viewer");
        assertThat(service.resolveUserName(viewer, " viewer ")).isEqualTo("viewer");
        assertThat(service.resolveUserName(viewer, " ")).isEqualTo("User");
        assertThat(service.resolveUserInitials(viewer, "Ada Lee")).isEqualTo("AL");
        assertThatThrownBy(() -> service.requireOwnMessage(null, "viewer")).hasMessageContaining("403");
    }

    @Test
    void directRoomCreatesASeparateSupportOwnerOnlyForAnAuthorizedAdmin() {
        var room = chat("case", "member", 4, "2026-01-03T08:00:00Z", "supportCase");
        room.setSupportBaseGroupId("base");
        room.setMemberIds(List.of("member"));
        var admin = user("admin", "Admin", "A");
        admin.setWorkspaceGroupId("base");
        when(usersRepository.findByUserId("admin")).thenReturn(Optional.of(admin));
        when(adminMenuCounterService.isAdminUser(admin)).thenReturn(true);
        when(chatsRepository.findByChatId("case")).thenReturn(List.of(room));
        when(mongoTemplate.count(any(Query.class), eq(ChatMessage.class))).thenReturn(2L);
        mapOwnerCopies();
        var result = service.requireChatAccessForSend("case", "admin");
        assertThat(result.viewerChat().getOwnerUserId()).isEqualTo("admin");
        assertThat(result.viewerChat().getUnread()).isEqualTo(2);
        assertThat(result.chatDocuments()).containsExactly(room, result.viewerChat());
        verify(mongoTemplate).upsert(any(Query.class), any(Update.class), eq("chats"));
        assertThat(room.getUnread()).isEqualTo(4);
    }

    @Test
    void readDeltaSocketSkipsEmptyIdsAndPublishesOnlyNewlyCommittedReceipts() {
        var viewer = user("viewer", "Ada", "A");
        viewer.setAccountUserId("parent");
        var room = chat("room", "viewer", 4);
        var peer = chat("room", "sender", 0);
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room, peer));
        service.markMessagesRead("room", "viewer", null);
        service.markMessagesRead("room", "viewer", java.util.Arrays.asList(null, " "));
        org.mockito.Mockito.verifyNoInteractions(chatMessagesRepository, chatStreamPublisher, userNotificationService);
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(viewer));
        var at = "2026-03-04T12:15:00Z";
        var first = message("a", "sender", "sender", at);
        first.setSenderAvatar(null);
        var second = message("b", "sender", "sender", at);
        var deleted = message("gone", "sender", "sender", at);
        deleted.setDeletedAtIso(at);
        var requested = List.of(" a ", "b", "a", "gone", "own", "read", "race", "lost");
        var keys = new java.util.LinkedHashSet<>(List.of("a", "b", "gone", "own", "read", "race", "lost"));
        when(chatMessagesRepository.findByChatIdAndMessageIds("room", keys)).thenReturn(java.util.Arrays.asList(
                null, first, second, deleted, message("own", "viewer", "sender", at),
                message("read", "sender", "viewer", at), message("unrelated", "sender", "sender", at),
                message("race", "sender", "sender", at), message("lost", "sender", "sender", at)));
        when(mongoTemplate.updateFirst(any(Query.class), any(Update.class), eq(ChatMessage.class)))
                .thenReturn(UpdateResult.acknowledged(1, 1L, null), UpdateResult.acknowledged(1, 1L, null),
                        UpdateResult.acknowledged(1, 0L, null), null);
        when(mongoTemplate.findAndModify(any(Query.class), any(AggregationUpdate.class), eq(Chat.class)))
                .thenReturn(chat("room", "viewer", 4));
        service.markMessagesRead("room", "viewer", requested);
        verify(userNotificationService).markChatMessagesRead("parent", "room", List.of("a", "b"));
        verify(mongoTemplate, times(4)).updateFirst(any(Query.class), any(Update.class), eq(ChatMessage.class));
        assertThat(first.getMessageReadByUserIds()).contains("viewer");
        var sent = ArgumentCaptor.forClass(ChatStreamEvent.class);
        verify(chatStreamPublisher).publish(sent.capture());
        var event = sent.getValue();
        assertThat(event.type()).isEqualTo("read");
        assertThat(event.senderId()).isEqualTo("viewer");
        assertThat(event.messageIds()).containsExactly("a", "b");
        assertThat(event.unread()).isEqualTo(2);
        assertThat(event.recipientIds()).containsOnlyKeys("viewer", "sender");
    }

    @Test
    void readDeltaSocketReportsZeroForMemberWithoutACopyAndUsesProfileWhenAccountIsMissing() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(chat("room", "sender", 3)));
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.empty(), Optional.of(user("viewer", "Ada", "A")));
        when(chatMessagesRepository.findByChatIdAndMessageIds(eq("room"), anyCollection())).thenAnswer(call -> {
            String id = ((java.util.Collection<String>) call.getArgument(1)).iterator().next();
            return List.of(message(id, "sender", "sender", "2026-03-04T12:15:00Z"));
        });
        when(mongoTemplate.updateFirst(any(Query.class), any(Update.class), eq(ChatMessage.class)))
                .thenReturn(UpdateResult.acknowledged(1, 1L, null));
        for (String id : List.of("a", "b")) {
            service.markMessagesRead("room", "viewer", List.of(id));
            verify(userNotificationService).markChatMessagesRead("viewer", "room", List.of(id));
        }
        verify(chatStreamPublisher, times(2)).publish(argThat(event -> event.unread() == 0));
        verify(chatsRepository, never()).save(any());
    }

    @Test
    void queryChatPageUsesConsistentBoundsAndSortTiesForLegacyRows() {
        var legacy = chat("old", "viewer", 0);
        legacy.setMessages(null);
        assertThat(legacy.getMessages()).isEmpty();
        assertThat(ChatRecordValues.countValue(null)).isZero();
        assertThat(ChatRecordValues.countValue(-1)).isZero();
        assertThat(ChatRecordValues.countValue(4)).isEqualTo(4);
        assertThat(ChatRecordValues.firstNonBlank((String[]) null)).isEmpty();
        assertThat(ChatRecordValues.firstNonBlank(null, " ")).isEmpty();
        assertThat(service.aggregationNumber("stale")).isZero();
        assertThat(service.normalizeChatRevision(0L)).isOne();
        assertThat(service.nextChatRevision(null)).isEqualTo(2L);
        assertThat(service.normalizeChatPageLimit(null)).isEqualTo(10);
        assertThat(service.normalizeChatPageLimit(0)).isEqualTo(10);
        assertThat(service.normalizeChatPageLimit(101)).isEqualTo(100);
        assertThat(service.normalizeChatMessagesPageSize(null)).isEqualTo(20);
        for (boolean ascending : List.of(true, false)) {
            int order = ascending ? 1 : -1;
            var dateSort = service.chatPageSort("date", ascending);
            assertThat(dateSort.getOrderFor("dateIso").isAscending()).isEqualTo(ascending);
            assertThat(dateSort.getOrderFor("chatId").isAscending()).isTrue();
            assertThat(service.chatPageSortDocument("date", ascending))
                    .isEqualTo(new Document("dateIso", order).append("id", 1));
            assertThat(service.chatPageSortDocument("relevance", ascending))
                    .isEqualTo(new Document("unread", order).append("dateIso", -1).append("id", 1));
        }
        assertThat(service.sortableDate(" ")).isZero();
        assertThat(service.sortableDate("2026-01-03T08:00+02:00")).isEqualTo(service.sortableDate("2026-01-03T06:00:00Z"));
        assertThat(service.findUser(" ")).isNull();
        assertThat(ChatService.requestRoomId("a", "b", null, false)).isEqualTo("c-contact-YQpi");
        assertThat(ChatService.requestRoomId("a", "b", 1L, true)).isEqualTo("c-contact-YQpi.2");
    }

    @Test
    void readDeltaUsesStoredUnreadAndOnlyUpdatesTheActiveOwner() {
        var indexed = message("m", "sender", "someone-else", "2026-05-26T08:00:01Z");
        indexed.setMessageReadByUserIds(List.of("viewer"));
        assertThat(service.hasReader(indexed, "viewer")).isTrue();
        var stale = chat("room", "viewer", 10);
        var persisted = chat("room", "viewer", 3);
        var next = chat("room", "viewer", 1);
        when(mongoTemplate.findAndModify(any(Query.class), any(AggregationUpdate.class), eq(Chat.class)))
                .thenReturn(persisted, next, null);
        assertThat(service.reduceUnread(null, "viewer", 2, false)).isNull();
        assertThat(service.reduceUnread(stale, "other", 2, false)).isNull();
        assertThat(service.reduceUnread(stale, "viewer", 2, false).getUnread()).isEqualTo(1);
        assertThat(service.reduceUnread(stale, "viewer", 2, false).getUnread()).isZero();
        assertThat(service.reduceUnread(stale, "viewer", 2, true)).isNull();
        var queries = ArgumentCaptor.forClass(Query.class);
        var changes = ArgumentCaptor.forClass(AggregationUpdate.class);
        verify(mongoTemplate, times(3)).findAndModify(queries.capture(), changes.capture(), eq(Chat.class));
        assertThat(queries.getValue().getQueryObject()).containsEntry("chatId", "room")
                .containsEntry("ownerUserId", "viewer").containsEntry("archivedAtIso", null)
                .containsEntry("unread", new Document("$gt", 0));
        assertThat(changes.getAllValues().getFirst().getUpdateObject().toJson()).contains("$subtract", "$unread", "$revision");
        assertThat(changes.getValue().getUpdateObject().toJson()).doesNotContain("$subtract");
        verify(chatsRepository, never()).save(any(Chat.class));
    }

    @Test
    void openingFirstMessagePageClearsTheWholePersistedUnreadCount() {
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(user("sender", "Sender User", "SU")));
        Chat viewerChat = chat("chat-1", "viewer", 4, "2026-05-26T08:00:00Z", "contact");
        Chat senderChat = chat("chat-1", "sender", 0);
        ChatMessage unreadMessage = message("m1", "sender", "someone-else", "2026-05-26T08:00:01Z");

        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(viewerChat, senderChat));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(1L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(anyString(), any(Pageable.class)))
                .thenReturn(List.of(unreadMessage));

        Users viewer = user("viewer", "Viewer User", "VU");
        viewer.setImages(List.of("/images/profiles/viewer/small.webp"));
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(viewer));
        when(mongoTemplate.updateMulti(any(Query.class), any(), eq(ChatMessage.class)))
                .thenReturn(UpdateResult.acknowledged(4L, 4L, null));
        when(mongoTemplate.findAndModify(any(Query.class), any(AggregationUpdate.class), eq(Chat.class)))
                .thenReturn(service.copyChat(viewerChat));

        var result = service.queryMessagesPage("chat-1", "viewer", 10, null);

        assertThat(result.read()).isNotNull();
        assertThat(result.read().unread()).isZero();
        assertThat(result.read().messageIds()).containsExactly("m1");
        assertThat(result.read().userImageUrl()).isEqualTo("/images/profiles/viewer/small.webp");
        verify(chatStreamPublisher).publish(org.mockito.ArgumentMatchers.argThat(event ->
                event != null
                        && "read".equals(event.type())
                        && "chat-1".equals(event.chatId())
                        && "viewer".equals(event.senderId())
                        && event.messageIds().equals(List.of("m1"))));
        verify(chatsRepository, never()).save(any(Chat.class));
        verify(mongoTemplate).findAndModify(any(Query.class), any(AggregationUpdate.class), eq(Chat.class));
        verify(mongoTemplate).updateMulti(any(Query.class), any(), eq(ChatMessage.class));
    }

    @Test
    void notificationTargetSeeksByTimeAndIdBeforeContinuingWithoutMarkingRead() {
        String sent = "2026-01-03T08:00:00Z";
        ChatMessage target = message("m", "sender", "someone-else", sent);
        ChatMessage last = message("b", "sender", "someone-else", sent);
        ChatMessage older = message("a", "sender", "someone-else", sent);
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", "viewer", 2)));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(user("sender", "Sender", "SU")));
        when(chatMessagesRepository.findByChatIdAndMessageId("chat-1", "m")).thenReturn(Optional.of(target));
        when(chatMessagesRepository.countNewerMessages("chat-1", sent, "m")).thenReturn(14001L);
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(14005L, 14006L, 1L);
        when(mongoTemplate.findOne(any(Query.class), eq(ChatMessage.class)))
                .thenReturn(message("z", "sender", "someone-else", sent));
        when(mongoTemplate.find(any(Query.class), eq(ChatMessage.class)))
                .thenReturn(List.of(target, last, older), List.of(older));
        when(userNotificationService.currentUnreadCount("viewer")).thenReturn(2);
        var page = service.queryMessagesPage("chat-1", "viewer", 2, "  ", " m ", false);
        assertThat(page.total()).isEqualTo(14005);
        assertThat(page.items()).hasSize(2);
        assertThat(page.read()).isNull();
        assertThat(page.notificationUnread()).isEqualTo(2);
        assertThat(page.nextCursor()).isEqualTo(new ChatCursor("b", sent, null).encode());
        var next = service.queryMessagesPage("chat-1", "viewer", 2, page.nextCursor(), "m", false);
        assertThat(next.nextCursor()).isNull();
        assertThat(next.items()).hasSize(1);
        var tail = service.queryMessagesPage("chat-1", "viewer", 2, "1", "m", true);
        assertThat(tail.items()).isEmpty();
        assertThat(tail.read()).isNull();
        var boundary = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate).findOne(boundary.capture(), eq(ChatMessage.class));
        assertThat(boundary.getValue().getSkip()).isEqualTo(1);
        assertThat(boundary.getValue().getFieldsObject()).isEqualTo(
                new Document("_id", 0).append("id", 1).append("sentAtIso", 1));
        assertThat(boundary.getValue().getSortObject()).isEqualTo(new Document("sentAtIso", 1).append("id", 1));
        var windows = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate, times(2)).find(windows.capture(), eq(ChatMessage.class));
        assertThat(windows.getAllValues().getFirst().getLimit()).isEqualTo(3);
        assertThat(windows.getAllValues().getFirst().getQueryObject().toJson()).contains("$lt", "\"z\"");
        assertThat(windows.getValue().getQueryObject().toJson()).contains("$lt", "\"b\"");
        verify(chatMessagesRepository).countNewerMessages("chat-1", sent, "m");
        verify(userNotificationService, never()).markChatRead(anyString(), anyString());
    }

    @Test
    void notificationTargetReadsOnlyItsMessageAndKeepsOtherNotificationsUnread() {
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(user("sender", "Sender User", "SU"), user("viewer", "Viewer User", "VU")));
        Chat viewerChat = chat("chat-1", "viewer", 2, "2026-05-26T08:00:00Z", "contact");
        Chat senderChat = chat("chat-1", "sender", 0);
        ChatMessage target = message("target", "sender", "someone-else", "2026-05-26T08:00:02Z");
        ChatMessage previous = message("previous", "sender", "someone-else", "2026-05-26T08:00:01Z");
        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(viewerChat, senderChat));
        when(chatMessagesRepository.findByChatIdAndMessageId("chat-1", "target")).thenReturn(Optional.of(target));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(2L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(anyString(), any(Pageable.class)))
                .thenReturn(List.of(target, previous));


        when(mongoTemplate.updateFirst(any(Query.class), any(Update.class), eq(ChatMessage.class)))
                .thenReturn(UpdateResult.acknowledged(1L, 1L, null));
        when(mongoTemplate.findAndModify(any(Query.class), any(AggregationUpdate.class), eq(Chat.class)))
                .thenReturn(service.copyChat(viewerChat));

        var result = service.queryMessagesPage("chat-1", "viewer", 15, null, "target");

        assertThat(result.read().messageIds()).containsExactly("target");
        assertThat(result.read().unread()).isEqualTo(1);
        verify(userNotificationService).markChatMessagesRead("viewer", "chat-1", List.of("target"));
        verify(userNotificationService, never()).markChatRead(anyString(), anyString());
        verify(mongoTemplate, never()).updateMulti(any(Query.class), any(Update.class), eq(ChatMessage.class));
    }

    @Test
    void openingOlderMessagePageAddsReaderWithAtomicMongoUpdate() {
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(user("sender", "Sender User", "SU"), user("viewer", "Viewer User", "VU")));
        Chat viewerChat = chat("chat-1", "viewer", 1, "2026-05-26T08:00:00Z", "contact");
        Chat senderChat = chat("chat-1", "sender", 0);
        ChatMessage unreadMessage = message("m1", "sender", "someone-else", "2026-05-26T08:00:01Z");

        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(viewerChat, senderChat));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(16L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(anyString(), any(Pageable.class)))
                .thenReturn(List.of(unreadMessage));


        when(mongoTemplate.updateFirst(any(Query.class), any(Update.class), eq(ChatMessage.class)))
                .thenReturn(UpdateResult.acknowledged(1L, 1L, null));
        when(mongoTemplate.findAndModify(any(Query.class), any(AggregationUpdate.class), eq(Chat.class)))
                .thenReturn(service.copyChat(viewerChat));

        var result = service.queryMessagesPage("chat-1", "viewer", 10, "15");

        verify(chatMessagesRepository).findByChatIdOrderBySentAtIsoDesc(eq("chat-1"),
                argThat(page -> page.getOffset() == 15 && page.getPageSize() == 10));
        assertThat(result.nextCursor()).isNull();

        assertThat(result.read()).isNotNull();
        assertThat(result.read().messageIds()).containsExactly("m1");
        assertThat(result.items().getFirst().readBy())
                .extracting(reader -> reader.id())
                .contains("viewer", "someone-else");
        verify(mongoTemplate).updateFirst(any(Query.class), any(Update.class), eq(ChatMessage.class));
        verify(chatMessagesRepository, never()).saveAll(anyList());
    }

    @Test
    void reopeningDeletedMessageDoesNotRecreateReadReceipts() {
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(user("sender", "Sender User", "SU")));
        Chat viewerChat = chat("chat-1", "viewer", 0, "2026-05-26T08:00:00Z", "contact");
        Chat senderChat = chat("chat-1", "sender", 0);
        ChatMessage deletedMessage = message("m1", "sender", "someone-else", "2026-05-26T08:00:01Z");
        deletedMessage.setDeletedAtIso("2026-05-26T08:01:00Z");
        deletedMessage.setReadBy(List.of());
        deletedMessage.refreshMessageSearchFields();

        when(selectedProfile.resolveSelectedIdentity("viewer")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("viewer", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(viewerChat, senderChat));
        when(chatMessagesRepository.countByChatId("chat-1")).thenReturn(1L);
        when(chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(anyString(), any(Pageable.class)))
                .thenReturn(List.of(deletedMessage));


        var result = service.queryMessagesPage("chat-1", "viewer", 10, null);

        assertThat(result.read()).isNull();
        assertThat(result.items().getFirst().readBy()).isEmpty();
        verify(mongoTemplate, never()).updateMulti(any(Query.class), any(Update.class), eq(ChatMessage.class));
        verify(mongoTemplate, never()).updateFirst(any(Query.class), any(Update.class), eq(ChatMessage.class));
        verify(chatMessagesRepository, never()).saveAll(anyList());
    }

    @Test
    void queryMembersPageKeepsVisibilityOnTheWholeRosterAcrossContinuations() {
        var room = chat("r", "viewer", 0);
        room.setMemberIds(List.of(" viewer ", "b", "b", "", "c", "incoming", "outgoing"));
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(chatsRepository.findByChatId("r")).thenReturn(List.of(room));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users"))).thenReturn(List.of(
                new Document("userId", "viewer").append("blockedUserIds", List.of(" outgoing ")),
                new Document("userId", "incoming")));
        var b = user("b", " 🌍 Bob Jones ", "");
        b.setGender(" WOMAN ");
        b.setImages(List.of(" ", " image "));
        when(mongoTemplate.find(any(Query.class), eq(Users.class))).thenReturn(List.of(b, user("c", "", "")));
        when(mongoTemplate.count(any(Query.class), eq(Users.class))).thenReturn(3L);
        var page = new ChatsController(service).queryMembersPage("r", "viewer", new ChatCursor("a", null, null).encode(), 1, false);
        assertThat(page.total()).isEqualTo(3);
        assertThat(page.nextCursor()).isEqualTo(new ChatCursor("b", null, null).encode());
        assertThat(page.items()).hasSize(1);
        var item = page.items().getFirst();
        assertThat(item.initials()).isEqualTo("🌍B");
        assertThat(item.gender()).isEqualTo("woman");
        assertThat(item.imageUrl()).isEqualTo("image");
        var query = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate).find(query.capture(), eq(Users.class));
        assertThat(query.getValue().getLimit()).isEqualTo(2);
        verify(mongoTemplate).count(query.capture(), eq(Users.class));
        assertThat(query.getValue().getQueryObject()).isEqualTo(new Document("userId",
                new Document("$in", List.of("viewer", "b", "c"))));
    }

    @Test
    void queryMembersPageSkipsEmptyAndPendingRosters() {
        var room = chat("r", "viewer", 0);
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(chatsRepository.findByChatId("r")).thenReturn(List.of(room));
        assertThat(service.queryMembersPage("r", "viewer", 1, null, true).items()).isEmpty();
        room.setMemberIds(List.of(" "));
        assertThat(service.queryMembersPage("r", "viewer", 1, null, false).items()).isEmpty();
        verify(mongoTemplate, never()).find(any(Query.class), eq(Users.class));
    }

    @Test
    void queryChatPageReportsUnavailableReadsAcrossRoomRoutes() throws Exception {
        var mvc = MockMvcBuilders.standaloneSetup(new ChatsController(service)).build();
        when(selectedProfile.resolveSelectedUserId("viewer")).thenThrow(new DataAccessResourceFailureException("offline"));
        for (String path : List.of("", "/page", "/by-id/r", "/r/members/page", "/r/header-sync")) {
            mvc.perform(get("/activities/chats" + path).param("userId", "viewer")).andExpect(status().isServiceUnavailable());
        }
    }

    @Test
    void queryMembersPageUsesLogicalChatIdAndPaginatesTheMongoUsersQuery() {
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users")))
                .thenReturn(List.of(new Document("userId", "viewer").append("blockedUserIds", List.of())));
        Chat viewerChat = chat("chat-1", "viewer", 0);
        Chat otherOwnerChat = chat("chat-1", "sender", 0);

        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(otherOwnerChat, viewerChat));
        when(mongoTemplate.count(any(Query.class), eq(Users.class))).thenReturn(2L);
        when(mongoTemplate.find(any(Query.class), eq(Users.class)))
                .thenReturn(List.of(user("viewer", "Viewer User", "VU")));

        var result = service.queryMembersPage("chat-1", "viewer", 1, null, false);

        assertThat(result.items())
                .extracting(member -> member.id())
                .containsExactly("viewer");
        assertThat(result.total()).isEqualTo(2);
        assertThat(result.nextCursor()).isEqualTo("{\"id\":\"viewer\"}");
        verify(mongoTemplate).count(any(Query.class), eq(Users.class));
        verify(mongoTemplate).find(any(Query.class), eq(Users.class));
        verify(chatsRepository).findByChatId("chat-1");
        verify(usersRepository, never()).findAll();
    }

    @Test
    void queryChatsReadsOwnerCopiesWithoutRepairingMemberCopies() {
        Chat viewerChat = chat("chat-1", "viewer", 0);

        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        stubEmptyMenuCounters("viewer");
        when(mongoTemplate.find(any(Query.class), eq(Chat.class))).thenReturn(List.of(viewerChat));

        assertThat(service.queryChats("viewer")).hasSize(1);
        assertThat(service.queryChats("viewer")).hasSize(1);

        verify(mongoTemplate, times(2)).find(any(Query.class), eq(Chat.class));
        verify(chatsRepository, never()).findByMemberIdsContaining("viewer");
        verify(chatsRepository, never()).findByChatId(anyString());
        verify(chatsRepository, never()).findByOwnerUserIdAndChatId(anyString(), anyString());
        verify(chatsRepository, never()).saveAll(anyList());
    }

    @Test
    void queryChatPageContinuesDatedTiesAndCountsEmptyOffsetPages() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(selectedProfile.resolveSelectedUserId("missing")).thenReturn("");
        stubEmptyMenuCounters("");
        stubEmptyMenuCounters("viewer");
        var first = chat("a", "viewer", 3, "2026-03-01");
        var last = chat("b", "viewer", 3, "2026-03-01");
        when(mongoTemplate.find(any(Query.class), eq(Chat.class)))
                .thenReturn(List.of(first)).thenReturn(List.of(last)).thenReturn(List.of()).thenReturn(List.of());
        when(mongoTemplate.count(any(Query.class), eq(Chat.class))).thenReturn(2L);
        assertThat(service.queryChatPage("missing", null, null, null, null, null, null, null, null, null, null).total()).isZero();
        var page = service.queryChatPage("viewer", "contacts", "relevance", null, null,
                new ChatCursor("z", null, null).encode(), 1, "2026-03-01", null, true, null);
        assertThat(page.nextCursor()).isEqualTo(new ChatCursor("a", "2026-03-01", 3).encode());
        var next = service.queryChatPage("viewer", "contacts", "relevance", null, null, page.nextCursor(), 1,
                null, "2026-04-01", false, null);
        assertThat(next.nextCursor()).isNull();
        assertThat(next.items().getFirst().id()).isEqualTo("b");
        var empty = service.queryChatPage("viewer", "contacts", null, null, null, "7", 10,
                null, "1970-01-01T00:00:00Z", false, null);
        assertThat(empty.total()).isEqualTo(2);
        assertThat(empty.nextCursor()).isNull();
        assertThat(service.queryChats("viewer")).isEmpty();
        var calls = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate, times(4)).find(calls.capture(), eq(Chat.class));
        assertThat(calls.getAllValues().get(1).getLimit()).isEqualTo(2);
        assertThat(calls.getAllValues().get(2).getSkip()).isEqualTo(7);
        assertThat(calls.getValue().getLimit()).isEqualTo(100);
        verify(mongoTemplate, times(3)).count(any(Query.class), eq(Chat.class));
    }

    @Test
    void queryMembersPageUsesVisibleMemberCopyAndCountsBeyondTheEnd() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        var room = chat("r", "sender", 0);
        when(chatsRepository.findByChatId("r")).thenReturn(List.of(room));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users"))).thenReturn(List.of());
        var member = user("viewer", "", "");
        when(mongoTemplate.find(any(Query.class), eq(Users.class)))
                .thenReturn(List.of(member)).thenReturn(List.of(member)).thenReturn(List.of())
                .thenReturn(List.of(member)).thenReturn(List.of());
        when(mongoTemplate.count(any(Query.class), eq(Users.class))).thenReturn(2L, 2L, 9L);
        var page = service.queryMembersPage("r", "viewer", 3, null, false);
        assertThat(page.total()).isEqualTo(1);
        assertThat(page.items().getFirst().initials()).isEqualTo("V");
        assertThat(service.queryMembersPage("r", "viewer", 3, "1", false).total()).isEqualTo(2);
        assertThat(service.queryMembersPage("r", "viewer", 3, "8", false).total()).isEqualTo(2);
        var cursor = new ChatCursor("sender", null, null).encode();
        var tail = service.queryMembersPage("r", "viewer", 1, cursor, false);
        assertThat(tail.total()).isEqualTo(2);
        assertThat(tail.nextCursor()).isNull();
        var empty = service.queryMembersPage("r", "viewer", 2, "3", false);
        assertThat(empty.total()).isEqualTo(9);
        assertThat(empty.nextCursor()).isNull();
        verify(mongoTemplate, times(3)).count(any(Query.class), eq(Users.class));
    }

    @Test
    void queryChatPageSelectsTheWorkspaceAndViewerCopyBeforeStatusAndDate() {
        var admin = user("viewer", "Admin", "A");
        admin.setWorkspaceGroupId("team");
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(admin));
        when(adminMenuCounterService.isAdminUser(admin)).thenReturn(false, true);
        stubEmptyMenuCounters("viewer");
        var controller = new ChatsController(service);
        assertThat(controller.queryChatPage("viewer", "service", null, null, null, null, 1,
                "2026-04-02", "2026-04-01T10:00", true, null).total()).isZero();
        assertThatThrownBy(() -> controller.queryChatPage("viewer", "service", null, null, null,
                null, 1, null, null, true, null)).hasMessageContaining("403");
        var row = new Document("id", "case");
        var facet = new Document("metadata", List.of(new Document("total", 5L))).append("items", List.of(row));
        var converter = mock(org.springframework.data.mongodb.core.convert.MongoConverter.class);
        when(mongoTemplate.getConverter()).thenReturn(converter);
        when(converter.read(Chat.class, row)).thenReturn(chat("case", "viewer", 0));
        when(mongoTemplate.aggregate(any(Aggregation.class), eq("chats"), eq(Document.class)))
                .thenReturn(new AggregationResults<>(List.of(facet), new Document()))
                .thenReturn(new AggregationResults<>(List.of(), new Document()))
                .thenReturn(new AggregationResults<>(List.of(new Document("metadata", List.of(new Document("total", 3)))), new Document()));
        var page = controller.queryChatPage("viewer", "service", null, "ASC", "relevant", "0", 1,
                "2026-03-01", "2026-04-01T01:00:00.123456+01:00", true, " Solved ");
        assertThat(page.nextCursor()).isEqualTo("1");
        assertThat(page.items().getFirst().id()).isEqualTo("case");
        assertThat(page.total()).isEqualTo(5);
        var capture = ArgumentCaptor.forClass(Aggregation.class);
        verify(mongoTemplate).aggregate(capture.capture(), eq("chats"), eq(Document.class));
        var stages = capture.getValue().toPipeline(Aggregation.DEFAULT_CONTEXT);
        assertThat(stages.get(1)).isEqualTo(new Document("$match", new Document("supportBaseGroupId", "team")));
        assertThat(stages.get(4).get("$group", Document.class).getString("_id")).isEqualTo("$id");
        assertThat(stages.get(6).get("$match", Document.class).getList("$and", Document.class)).containsExactly(
                new Document("supportCase.status", "solved"),
                new Document("dateIso", new Document("$gte", "2026-03-01T00:00:00Z").append("$lte", "2026-04-01T00:00:00.123Z")));
        assertThat(controller.queryChatPage("viewer", "service", null, null, null, null, 1,
                "bad", null, true, "bad").total()).isZero();
        assertThat(controller.queryChatPage("viewer", "service", null, null, null, null, 1,
                "1970-01-01T00:00:00Z", null, true, null).nextCursor()).isNull();
    }

    @Test
    void queryChatPageCombinesContextsAndKeepsOwnerAndDateFilters() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        stubEmptyMenuCounters("viewer");
        when(mongoTemplate.find(any(Query.class), eq(Chat.class))).thenReturn(List.of(chat("a", "viewer", 0)));
        var result = service.queryChatPage("viewer", " contacts,appSupport,unknown ", "relevance", "ASC",
                null, " 2 ", 110, " 2026-03-01 ", "2026-04-01", false, null);
        assertThat(result.total()).isEqualTo(3);
        assertThat(result.nextCursor()).isNull();
        var query = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate).find(query.capture(), eq(Chat.class));
        var page = query.getValue();
        assertThat(page.getLimit()).isEqualTo(100);
        assertThat(page.getSkip()).isEqualTo(2);
        assertThat(page.getSortObject()).isEqualTo(new Document("unread", 1).append("dateIso", -1).append("chatId", 1));
        assertThat(page.getQueryObject().getList("$and", Document.class)).containsExactly(
                new Document("ownerUserId", "viewer").append("archivedAtIso", null),
                new Document("channelType", new Document("$in", List.of("contact", "appSupport", "supportCase"))),
                new Document("dateIso", new Document("$gte", "2026-03-01").append("$lte", "2026-04-01")));
        verify(mongoTemplate, never()).count(any(Query.class), eq(Chat.class));
    }

    @Test
    void queryChatPageFallsBackToOffsetOnlyForUndatedFirstPage() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        stubEmptyMenuCounters("viewer");
        var room = chat("a", "viewer", 3, "");
        when(mongoTemplate.find(any(Query.class), eq(Chat.class))).thenReturn(List.of(room), List.of(room, room));
        when(mongoTemplate.count(any(Query.class), eq(Chat.class))).thenReturn(Long.MAX_VALUE);
        var first = service.queryChatPage("viewer", "contacts", null, null, null, "2147483648", 1, null, null, false, null);
        assertThat(first.total()).isEqualTo(Integer.MAX_VALUE);
        assertThat(first.nextCursor()).isEqualTo("1");
        var last = service.queryChatPage("viewer", "service", null, null, null, new ChatCursor("z", "date", 3).encode(),
                1, null, null, false, null);
        assertThat(last.items()).hasSize(1);
        assertThat(last.nextCursor()).isNull();
    }

    @Test
    void queryChatPageSortsLocalIsoSeedDatesByRequestedDateOrder() {
        Chat oldChat = chat("zz-old", "viewer", 0, "2026-03-01T07:48:00");
        Chat newChat = chat("aa-new", "viewer", 0, "2026-03-01T14:03:00");
        Chat midChat = chat("mm-mid", "viewer", 0, "2026-02-28T17:48:00");

        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        stubEmptyMenuCounters("viewer");
        when(mongoTemplate.find(any(Query.class), eq(Chat.class))).thenReturn(List.of(newChat, oldChat, midChat));

        var result = service.queryChatPage(
                "viewer",
                "all",
                "date",
                "desc",
                null,
                null,
                10,
                null,
                null,
                false,
                null);

        assertThat(result.items())
                .extracting(item -> item.id())
                .containsExactly("aa-new", "zz-old", "mm-mid");
        assertThat(result.total()).isEqualTo(3);
        verify(mongoTemplate, never()).count(any(Query.class), eq(Chat.class));
    }

    @Test
    void messageWriteRejectsInvalidInputBeforeLookingUpTheActor() {
        assertThatThrownBy(() -> service.sendMessage("chat-1", "viewer", " ")).hasMessageContaining("400");
        assertThatThrownBy(() -> service.editMessage("chat-1", "viewer", "m", " ")).hasMessageContaining("400");
        assertThatThrownBy(() -> service.pinMessage("chat-1", "viewer", " ", true)).hasMessageContaining("400");
        assertThatThrownBy(() -> service.sendMessage(" ", "viewer", "text")).hasMessageContaining("404");
        assertThatThrownBy(() -> service.deleteMessage(" ", "viewer", "m")).hasMessageContaining("404");
        verify(accessControlService, never()).resolveChatActorUserId(any(), any());
        verify(chatsRepository, never()).findByChatId(anyString());
    }

    @Test
    void messageWriteSeparatesRoomDenialFromMissingMessagesAndStorageOutages() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(accessControlService.canCurrentActorEditChatMessage("viewer", "chat-1")).thenReturn(true);
        when(accessControlService.canCurrentActorCreateChatMessage("viewer", "chat-1")).thenReturn(true);
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of()).thenReturn(List.of())
                .thenThrow(new DataAccessResourceFailureException("chat")).thenReturn(List.of(chat("chat-1", "viewer", 0)));
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(user("viewer", "Viewer", "V")));
        when(chatMessagesRepository.findByChatIdAndMessageId("chat-1", "m")).thenReturn(Optional.empty())
                .thenThrow(new DataAccessResourceFailureException("message"));
        assertThatThrownBy(() -> service.sendMessage(" chat-1 ", "viewer", "test")).hasMessageContaining("403");
        for (String code : List.of("403", "503", "404", "503")) {
            assertThatThrownBy(() -> service.editMessage(" chat-1 ", "viewer", " m ", "updated")).hasMessageContaining(code);
        }
        verify(accessControlService, times(5)).resolveChatActorUserId("chat-1", "viewer");
        verify(chatStreamPublisher, never()).publish(any());
    }

    @Test
    void messageWriteHandlesMissingEventsAndFailedRedisWritesWithoutTrimming() {
        var redis = mock(org.springframework.data.redis.core.StringRedisTemplate.class);
        var retention = mock(com.raxim.myscoutee.common.redis.RedisStreamRetentionService.class);
        var publisher = new ChatStreamPublisher(redis, new tools.jackson.databind.ObjectMapper(), retention);
        var absent = publisher.publishAsync(null, Runnable::run);
        service.observeChatEventPublish(absent, null);
        assertThat(absent.join()).isFalse();
        org.mockito.Mockito.verifyNoInteractions(redis);
        when(redis.opsForStream()).thenThrow(new DataAccessResourceFailureException("offline"));
        var event = ChatStreamEvent.typing("room", "viewer", "Ada", "A", "woman", true);
        var failed = publisher.publishAsync(event, Runnable::run);
        service.observeChatEventPublish(failed, event);
        assertThat(failed.join()).isFalse();
        verify(redis).opsForStream();
        org.mockito.Mockito.verifyNoInteractions(retention);
    }

    @Test
    void messageWriteKeepsTheAcknowledgementWhenPublicationFails() {
        var viewer = user("viewer", "Viewer Alex", "VA");
        var room = chat("chat-1", "viewer", 0);
        room.setMemberIds(List.of("viewer"));
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(accessControlService.canCurrentActorCreateChatMessage("viewer", "chat-1")).thenReturn(true);
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(room));
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(viewer));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(viewer));
        when(mongoTemplate.bulkOps(BulkOperations.BulkMode.UNORDERED, Chat.class)).thenReturn(bulkOperations);
        when(chatStreamPublisher.publishAsync(any(), any()))
                .thenReturn(java.util.concurrent.CompletableFuture.failedFuture(new IllegalStateException("offline")))
                .thenReturn(java.util.concurrent.CompletableFuture.completedFuture(false))
                .thenReturn(java.util.concurrent.CompletableFuture.completedFuture(true));
        for (String text : List.of("first", "second", "third")) {
            var sent = "first".equals(text)
                    ? service.sendMessage(" chat-1 ", "viewer", " first ", " retry-key ")
                    : service.sendMessage(" chat-1 ", "viewer", " " + text + " ");
            assertThat(sent.text()).isEqualTo(text);
            assertThat(sent.id()).isNotBlank();
        }
        verify(chatMessagesRepository).insert(any(ChatMessage.class));
        verify(chatMessagesRepository, times(2)).save(any(ChatMessage.class));
        verify(chatStreamPublisher, times(3)).publishAsync(any(), any());
        verify(chatPushNotificationService, times(3)).notifyRecipients(anyList(), any());
        verify(bulkOperations, times(3)).execute();
        verify(mongoTemplate, never()).bulkOps(BulkOperations.BulkMode.UNORDERED, Users.class);
    }

    @Test
    void sendMessageRejectsDeniedChatBeforeWrite() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(accessControlService.canCurrentActorCreateChatMessage("viewer", "chat-1")).thenReturn(false);

        assertThatThrownBy(() -> service.sendMessage("chat-1", "viewer", "hello"))
                .hasMessageContaining("post in this chat");
        var photo = new ChatMessageAttachmentDto("id", "image", "Photo", "file", null, null, null, null,
                null, null, null, null, null, null);
        assertThatThrownBy(() -> service.sendMessage("chat-1", "viewer", "", null, null, List.of(photo)))
                .hasMessageContaining("post in this chat");

        verify(chatMessagesRepository, never()).save(any(ChatMessage.class));
        verify(chatsRepository, never()).findByChatId(anyString());
    }


    @Test
    void editMessageRejectsDeniedChatBeforeLoadingMessage() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(accessControlService.canCurrentActorEditChatMessage("viewer", "chat-1")).thenReturn(false);

        assertThatThrownBy(() -> service.editMessage("chat-1", "viewer", "m1", "updated"))
                .hasMessageContaining("change messages");

        verify(chatMessagesRepository, never()).findByChatIdAndMessageId(anyString(), anyString());
        verify(chatMessagesRepository, never()).save(any(ChatMessage.class));
    }


    @Test
    void directChatRequiresAnApprovedPairBeforeWriting() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(user("viewer", "Viewer", "V")));
        assertThatThrownBy(() -> service.ensureContactChat("viewer", "sender"))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class)
                .hasMessageContaining("403");
        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), eq(Chat.class));
        verify(usersRepository, never()).findByUserIdIn(anyCollection());
    }

    @Test
    void approvedPairDoesNotBypassTheStoredWorkspaceBoundary() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        Users viewer = user("viewer", "Viewer", "V");
        Users target = user("sender", "Sender", "S"); target.setWorkspaceGroupId("another-workspace");
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(viewer));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(viewer, target));
        when(mongoTemplate.findById(ContactChatAccess.pairId("viewer", "sender"), ContactChatAccess.class))
                .thenReturn(new ContactChatAccess(ContactChatAccess.pairId("viewer", "sender"), "sender", "viewer",
                        "viewer", "approved", "2026-10-11T00:00:00Z", "2026-10-11T00:00:00Z", 1L));
        assertThatThrownBy(() -> service.ensureContactChat("viewer", "sender"))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class)
                .hasMessageContaining("404");
        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), eq(Chat.class));
    }

    @Test
    void approvedPersonalChatReopensWithoutReplacingMessagesOrUnreadState() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        Users viewer = user("viewer", "Viewer", "V"); Users sender = user("sender", "Sender", "S");
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(viewer));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(viewer, sender));
        when(mongoTemplate.findById(ContactChatAccess.pairId("viewer", "sender"), ContactChatAccess.class))
                .thenReturn(new ContactChatAccess(ContactChatAccess.pairId("viewer", "sender"), "sender", "viewer",
                        "viewer", "approved", "2026-10-11T00:00:00Z", "2026-10-11T00:00:00Z", 1L));
        String chatId = "c-contact-" + java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString("sender\nviewer".getBytes(java.nio.charset.StandardCharsets.UTF_8)) + ".1";
        Chat existing = chat(chatId, "viewer", 7, "2026-10-11T00:00:00Z", "contact");
        when(chatsRepository.findByChatId(chatId)).thenReturn(List.of(existing));
        assertThat(service.ensureContactChat("viewer", "sender").unread()).isEqualTo(7);
        var updates = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate, times(2)).upsert(any(Query.class), updates.capture(), eq(Chat.class));
        assertThat(updates.getAllValues()).allSatisfy(update ->
                assertThat(update.getUpdateObject().keySet()).containsExactly("$setOnInsert"));
        verify(usersRepository, times(2)).findByUserIdIn(anyCollection());
        verify(usersRepository).findByUserId("viewer");
        verify(mongoTemplate).findById(ContactChatAccess.pairId("viewer", "sender"), ContactChatAccess.class);
        org.mockito.Mockito.verifyNoInteractions(chatMessagesRepository);
    }

    @Test
    void directRoomReopensMatchingOwnerCopiesWithCurrentCounters() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        var viewer = user("viewer", "Viewer", "V");
        var sender = user("sender", "Sender", "S");
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(viewer));
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(viewer, sender));
        var pair = ContactChatAccess.pairId("viewer", "sender");
        when(mongoTemplate.findById(pair, ContactChatAccess.class)).thenReturn(
                new ContactChatAccess(pair, "sender", "viewer", "viewer", "approved", "earlier", "later", 3L));
        var mine = chat("existing", "viewer", 1, "earlier", "contact");
        var other = chat("existing", "sender", 0, "earlier", "contact");
        when(mongoTemplate.find(any(Query.class), eq(Chat.class))).thenReturn(
                List.of(other, chat("stale", "viewer", 0), mine));
        when(chatsRepository.findByChatId("existing")).thenReturn(List.of(chat("existing", "viewer", 7, "now", "contact")));
        var controller = new ChatsController(service);
        assertThat(controller.ensureContactChat(new ContactChatRequest(" sender "), "viewer").unread()).isEqualTo(7);
        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), eq(Chat.class));
    }

    @Test
    void directRoomRequiresVisibleProfilesBeforeAnyWrite() {
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        var viewer = user("viewer", "Viewer", "V");
        var sender = user("sender", "Sender", "S");
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(viewer));
        var pair = ContactChatAccess.pairId("viewer", "sender");
        when(mongoTemplate.findById(pair, ContactChatAccess.class)).thenReturn(
                new ContactChatAccess(pair, "sender", "viewer", "viewer", "approved", "earlier", "later", 3L));
        var deleted = user("sender", "Removed", "R");
        deleted.setDeletedAtIso("2026-01-03T08:00:00Z");
        var inactive = user("sender", "Deleted", "D");
        inactive.setProfileStatus("DELETED");
        when(usersRepository.findByUserIdIn(anyCollection())).thenReturn(List.of(sender))
                .thenReturn(List.of(viewer, deleted)).thenReturn(List.of(viewer, inactive)).thenReturn(List.of(viewer, sender));
        when(mongoTemplate.exists(any(Query.class), eq("users"))).thenReturn(false, false, false, true);
        for (int i = 0; i < 4; i++) {
            assertThatThrownBy(() -> service.ensureContactChat("viewer", "sender")).hasMessageContaining("404");
        }
        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), eq(Chat.class));
    }

    @Test
    void directRoomInvalidTargetAndUnavailableStorage() {
        var controller = new ChatsController(service);
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        when(usersRepository.findByUserId("viewer")).thenReturn(Optional.of(user("viewer", "Viewer", "V")));
        assertThatThrownBy(() -> controller.ensureContactChat(null, "viewer")).hasMessageContaining("400");
        assertThatThrownBy(() -> controller.ensureContactChat(new ContactChatRequest(" viewer "), "viewer"))
                .hasMessageContaining("400");
        when(mongoTemplate.findById(anyString(), eq(ContactChatAccess.class)))
                .thenThrow(new org.springframework.dao.DataAccessResourceFailureException("permission"));
        assertThatThrownBy(() -> controller.ensureContactChat(new ContactChatRequest("sender"), "viewer"))
                .hasMessageContaining("503");
    }

    @Test
    void directRoomInitialsPreserveUnicodeCodePoints() {
        assertThat(ChatMessageMapper.buildInitials("🌍b")).isEqualTo("🌍B");
        assertThat(ChatMessageMapper.buildInitials("🌍anna Test")).isEqualTo("🌍T");
        assertThat(ChatMessageMapper.buildInitials(" á ")).isEqualTo("Á");
        assertThat(ChatMessageMapper.buildInitials(" ")).isEqualTo("CH");
    }

    private void mapOwnerCopies() {
        var mapping = new org.springframework.data.mongodb.core.mapping.MongoMappingContext();
        mapping.afterPropertiesSet();
        var converter = new org.springframework.data.mongodb.core.convert.MappingMongoConverter(
                org.springframework.data.mongodb.core.convert.NoOpDbRefResolver.INSTANCE, mapping);
        converter.afterPropertiesSet();
        when(mongoTemplate.getConverter()).thenReturn(converter);
    }

    @Test
    void directRoomChecksApprovalBeforeRepairingMissingCopies() {
        var room = chat("room", "viewer", 7, "2026-01-03T08:00:00Z", "contact");
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room));
        var pair = ContactChatAccess.pairId("viewer", "sender");
        var approved = new ContactChatAccess(pair, "sender", "viewer", "sender", "approved", "2026-01-01", null, 2L);
        var pending = new ContactChatAccess(pair, "sender", "viewer", "sender", "pending", "2026-01-01", null, 1L);
        when(mongoTemplate.findById(pair, ContactChatAccess.class))
                .thenThrow(new DataAccessResourceFailureException("permission")).thenReturn(null, pending, approved);
        for (String status : List.of("503", "403", "403")) {
            assertThatThrownBy(() -> service.requireChatAccessForSend("room", "viewer")).hasMessageContaining(status);
        }
        verify(mongoTemplate, never()).count(any(Query.class), eq(ChatMessage.class));
        verify(chatsRepository, never()).saveAll(anyList());
        when(mongoTemplate.count(any(Query.class), eq(ChatMessage.class)))
                .thenThrow(new DataAccessResourceFailureException("count")).thenReturn(3L);
        assertThatThrownBy(() -> service.requireChatAccessForSend("room", "viewer")).hasMessageContaining("503");
        verify(chatsRepository, never()).saveAll(anyList());
        mapOwnerCopies();
        when(mongoTemplate.upsert(any(Query.class), any(Update.class), eq("chats")))
                .thenThrow(new DataAccessResourceFailureException("copy")).thenReturn(null);
        assertThatThrownBy(() -> service.requireChatAccessForSend("room", "viewer")).hasMessageContaining("503");
        var snapshot = service.requireChatAccessForSend("room", "viewer");
        assertThat(snapshot.chatDocuments()).hasSize(2);
        assertThat(snapshot.chatDocuments().getLast().getUnread()).isEqualTo(3);
        room.setMemberIds(List.of("viewer"));
        assertThat(service.requireChatAccessForSend("room", "viewer").chatDocuments()).containsExactly(room);
        room.setContactGroup(true);
        assertThat(service.requireChatAccessForSend("room", "viewer").chatDocuments()).containsExactly(room);
        verify(mongoTemplate, times(6)).findById(pair, ContactChatAccess.class);
    }

    @Test
    void directRoomRepairsOnlyTheMissingPeerCopyWithItsOwnUnreadCount() {
        var room = chat("room", "viewer", 7);
        room.setMemberIds(java.util.Arrays.asList("viewer", " sender ", "sender", null, ""));
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room));
        when(mongoTemplate.count(any(Query.class), eq(ChatMessage.class))).thenReturn(3L);
        mapOwnerCopies();
        var copies = service.ensureOwnerCopies(List.of(room));
        assertThat(copies).hasSize(2);
        var repaired = copies.get(1);
        assertThat(repaired.getMongoId()).isEqualTo(service.buildMongoId("sender", "room"));
        assertThat(repaired.getOwnerUserId()).isEqualTo("sender");
        assertThat(repaired.getUnread()).isEqualTo(3);
        assertThat(room.getUnread()).isEqualTo(7);
        var key = ArgumentCaptor.forClass(Query.class);
        var insert = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).upsert(key.capture(), insert.capture(), eq("chats"));
        assertThat(key.getValue().getQueryObject()).isEqualTo(new Document("_id", repaired.getMongoId()));
        var update = insert.getValue().getUpdateObject();
        assertThat(update).containsOnlyKeys("$setOnInsert");
        assertThat(update.get("$setOnInsert", Document.class)).containsEntry("id", "room")
                .containsEntry("ownerUserId", "sender").containsEntry("unread", 3).doesNotContainKey("_id");
        var query = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate).count(query.capture(), eq(ChatMessage.class));
        assertThat(query.getValue().getQueryObject()).isEqualTo(new Document("chatId", "room")
                .append("senderAvatar.id", new Document("$ne", "sender"))
                .append("readBy.id", new Document("$ne", "sender")));
        assertThat(service.ensureOwnerCopies(copies)).hasSize(2);
        verify(mongoTemplate, times(1)).upsert(any(Query.class), any(Update.class), eq("chats"));
        verify(chatsRepository, never()).saveAll(anyList());
    }

    @Test
    void directRoomRepairRetainsGroupMembershipInvitationAndCaseMetadata() {
        mapOwnerCopies();
        var source = chat("room", "sender", 0);
        source.setChannelType("contact");
        source.setContactGroup(true);
        source.setInvitedByUserId("sender");
        source.setCaseOfferId("offer");
        source.setRevision(null);
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(source));
        when(mongoTemplate.count(any(Query.class), eq(ChatMessage.class))).thenReturn(Long.MAX_VALUE);
        var snapshot = service.requireChatAccessForSend("room", "viewer");
        assertThat(snapshot.viewerChat().getUnread()).isEqualTo(Integer.MAX_VALUE);
        var update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).upsert(any(Query.class), update.capture(), eq("chats"));
        assertThat(update.getValue().getUpdateObject().get("$setOnInsert", Document.class))
                .containsEntry("contactGroup", true).containsEntry("invitedByUserId", "sender")
                .containsEntry("caseOfferId", "offer").containsEntry("revision", 1L)
                .containsEntry("ownerUserId", "viewer").containsEntry("unread", Integer.MAX_VALUE);
        verify(mongoTemplate, never()).findById(any(), eq(ContactChatAccess.class));
        snapshot.viewerChat().getMemberIds().clear();
        assertThat(source.getMemberIds()).containsExactly("viewer", "sender");
    }

    @Test
    void directRoomSelectionPrefersNewerCopiesThenTheLongestHistory() {
        var older = chat("room", " viewer ", 0, "2026-01-03T08:00:00Z");
        var newer = chat("room", "viewer", 0, "2026-01-03T09:00:00Z");
        var longer = chat("room", "viewer", 0, "2026-01-03T10:00:00+01:00");
        longer.setMessages(List.of(new ChatMessage(), new ChatMessage()));
        when(chatMessagesRepository.countByChatId("room")).thenReturn(1L);
        var all = java.util.Arrays.asList(null, older, newer, older, longer, newer, chat("room", "other", 0));
        assertThat(service.findOwnerChat(all, " viewer ")).isSameAs(longer);
        assertThat(service.findOwnerChat(all, "missing")).isNull();
        verify(chatMessagesRepository, times(2)).countByChatId("room");
        assertThat(service.messageCount(null)).isZero();
        assertThat(service.messageCount(new Chat())).isZero();
        assertThat(service.countUnreadMessages(" ", "viewer")).isZero();
        assertThat(service.countUnreadMessages("room", null)).isZero();
        assertThat(service.ensureOwnerCopies(null)).isEmpty();
        assertThat(service.ensureOwnerCopies(java.util.Arrays.asList(null, new Chat()))).isEmpty();
        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), eq("chats"));
    }

    @Test
    void directRoomCopiesKeepSupportStateIndependent() {
        var source = chat("support", "viewer", 2);
        source.setSupportBaseGroupId("office");
        assertThat(service.supportStatus(null)).isEmpty();
        assertThat(service.supportStatus(source)).isEmpty();
        var record = new Chat.SupportCaseRecord();
        source.setSupportCase(record);
        record.setStatus(" Picked ");
        record.setUpdatedAtIso("now");
        assertThat(service.copyChat(source).getSupportCase().getAssignee()).isNull();
        var agent = new Chat.SupportCaseAssigneeRecord();
        agent.setUserId("a");
        agent.setName("Ada");
        agent.setInitials("A");
        record.setAssignee(agent);
        var copy = service.copyChat(source);
        assertThat(copy.getSupportBaseGroupId()).isEqualTo("office");
        assertThat(copy.getSupportCase()).usingRecursiveComparison().isEqualTo(record);
        copy.getSupportCase().getAssignee().setName("new");
        assertThat(agent.getName()).isEqualTo("Ada");
        assertThat(service.normalizeSupportCaseStatus(service.supportStatus(copy))).isEqualTo("picked");
        assertThat(service.normalizeSupportCaseStatus("unknown")).isEqualTo("pending");
        for (String status : List.of("pending", "warned", "picked", "blocked", "solved")) {
            assertThat(service.normalizeSupportCaseStatus(status)).isEqualTo(status);
            assertThat(service.normalizeSupportCaseFilter(status)).isEqualTo(status);
        }
    }

    @Test
    void readDeltaSkipsDamagedReaderEntriesAndKeepsAvatarSnapshotsIndependent() {
        var message = new ChatMessage();
        message.setReadBy(java.util.Arrays.asList(null, readAvatar(" other ", "O")));
        var reader = readAvatar("viewer", "V");
        assertThat(service.hasReader(null, "viewer")).isFalse();
        assertThat(service.hasReader(message, " ")).isFalse();
        assertThat(service.hasReader(message, "other")).isTrue();
        assertThat(service.hasReader(message, "viewer")).isFalse();
        assertThat(service.addReader(null, reader)).isFalse();
        assertThat(service.addReader(message, null)).isFalse();
        assertThat(service.addReader(message, readAvatar(" ", "V"))).isFalse();
        assertThat(service.addReader(message, reader)).isTrue();
        assertThat(service.addReader(message, reader)).isFalse();
        reader.setInitials("changed");
        assertThat(message.getReadBy().getLast().getInitials()).isEqualTo("V");
        message.refreshMessageSearchFields();
        assertThat(service.hasReader(message, " viewer ")).isTrue();
        assertThat(service.copyReadAvatarRecord(null)).isNull();
        assertThat(service.copySenderAvatarRecord(null)).isNull();
        var sender = avatar("sender", "S");
        var snapshot = service.copySenderAvatarRecord(sender);
        assertThat(snapshot).isNotSameAs(sender).usingRecursiveComparison().isEqualTo(sender);
    }

    @Test
    void directRoomSocketActorMatchesTheOwnerOnlyWhileAccessIsAllowed() {
        var room = chat("room", "viewer", 7, "2026-01-03T08:00:00Z", "contact");
        when(accessControlService.resolveChatActorUserId("room", "child")).thenReturn("viewer");
        when(chatsRepository.findByOwnerUserIdAndChatId("viewer", "room"))
                .thenReturn(Optional.of(room)).thenReturn(Optional.empty());
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room), List.of());
        var viewer = new Document("userId", "viewer");
        var sender = new Document("userId", "sender");
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users"))).thenReturn(List.of(viewer, sender));
        assertThat(service.authorizedSocketActor(" room ", " child ")).isEqualTo("viewer");
        assertThat(service.authorizedSocketActor("room", "child")).isEqualTo("viewer");
        assertThat(service.authorizedSocketActor("room", "child")).isNull();
        when(chatsRepository.findByOwnerUserIdAndChatId("viewer", "room")).thenReturn(Optional.of(room));
        sender.put("blockedUserIds", List.of("viewer"));
        assertThat(service.authorizedSocketActor("room", "child")).isNull();
    }

    @Test
    void directRoomRechecksBlocksBeforeReadsHeaderAndCopyRepair() {
        var room = chat("room", "viewer", 7, "2026-01-03T08:00:00Z", "contact");
        var other = chat("room", "sender", 0, "2026-01-03T08:00:00Z", "contact");
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(other, room));
        when(chatsRepository.findByOwnerUserIdAndChatId("viewer", "room")).thenReturn(Optional.of(room));
        when(selectedProfile.resolveSelectedUserId("viewer")).thenReturn("viewer");
        var viewer = new Document("userId", "viewer");
        var sender = new Document("userId", "sender");
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users"))).thenReturn(List.of(viewer, sender));
        assertThat(service.hasChatAccess("room", "viewer")).isTrue();
        assertThat(service.hasChatAccess(other, "viewer")).isTrue();
        for (var blocker : List.of(viewer, sender)) {
            blocker.put("blockedUserIds", List.of(blocker == viewer ? " sender " : " viewer "));
            assertThat(service.hasChatAccess("room", "viewer")).isFalse();
            assertThat(service.hasChatAccess(other, "viewer")).isFalse();
            assertThatThrownBy(() -> service.queryChatById("room", "viewer")).hasMessageContaining("404");
            assertThatThrownBy(() -> service.syncChatHeader("room", "viewer", null)).hasMessageContaining("404");
            assertThatThrownBy(() -> service.requireChatAccessForSend("room", "viewer")).hasMessageContaining("403");
            blocker.remove("blockedUserIds");
        }
        verify(chatsRepository, never()).save(any(Chat.class));
        verify(chatsRepository, never()).saveAll(anyList());
    }

    @Test
    void directRoomBlocksDoNotHideGroupsOrOtherChannels() {
        var room = chat("room", "viewer", 7, "2026-01-03T08:00:00Z", "contact");
        room.setContactGroup(true);
        assertThat(service.hasChatAccess(room, "viewer")).isTrue();
        room.setContactGroup(false);
        room.setMemberIds(List.of("viewer"));
        assertThat(service.hasChatAccess(room, "viewer")).isTrue();
        room.setChannelType("event");
        room.setMemberIds(List.of("viewer", "sender"));
        assertThat(service.hasChatAccess(room, "sender")).isTrue();
        assertThat(service.hasChatAccess(room, "other")).isFalse();
        org.mockito.Mockito.verifyNoInteractions(mongoTemplate);
    }

    @Test
    void directRoomAccessRejectsInvalidIdentitiesAndKeepsSupportScoped() {
        var room = chat("room", "owner", 0, "2026-01-03T08:00:00Z", "supportCase");
        assertThat(service.hasChatAccess((Chat) null, "viewer")).isFalse();
        assertThat(service.hasChatAccess(room, " ")).isFalse();
        room.setMemberIds(null);
        assertThat(service.hasChatAccess(room, "unknown")).isFalse();
        var profile = user("admin", "Admin", "A");
        profile.setWorkspaceGroupId("g");
        when(usersRepository.findByUserId("admin")).thenReturn(Optional.of(profile));
        when(adminMenuCounterService.isAdminUser(any())).thenReturn(false, true, true);
        room.setSupportBaseGroupId("g");
        assertThat(service.hasChatAccess(room, "admin")).isFalse();
        assertThat(service.hasChatAccess(room, "admin")).isTrue();
        room.setMemberIds(List.of("admin"));
        room.setSupportBaseGroupId("other");
        assertThat(service.hasChatAccess(room, "admin")).isFalse();
        room.setChannelType("event");
        room.setSupportCase(new Chat.SupportCaseRecord());
        assertThat(service.hasChatAccess(room, "admin")).isFalse();
        room.setSupportCase(null);
        room.setChatId("c-support-admin-42");
        assertThat(service.hasChatAccess(room, "admin")).isFalse();
        room.setChatId(null);
        assertThat(service.hasChatAccess(room, "admin")).isTrue();
    }

    @Test
    void directRoomFailsClosedOnProfileLookupFailure() {
        var room = chat("room", "viewer", 7, "2026-01-03T08:00:00Z", "contact");
        when(chatsRepository.findByChatId("room")).thenReturn(List.of(room));
        when(mongoTemplate.find(any(Query.class), eq(Document.class), eq("users")))
                .thenThrow(new org.springframework.dao.DataAccessResourceFailureException("read"));
        assertThatThrownBy(() -> service.requireChat("room", "viewer")).hasMessageContaining("503");
    }

    @Test
    void anUnrelatedMemberCannotReadTheConversation() {
        when(selectedProfile.resolveSelectedIdentity("outsider")).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("outsider", null, null));
        when(chatsRepository.findByChatId("chat-1")).thenReturn(List.of(chat("chat-1", "viewer", 0)));
        assertThatThrownBy(() -> service.queryMessagesPage("chat-1", "outsider", 20, null))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class)
                .hasMessageContaining("404");
        org.mockito.Mockito.verifyNoInteractions(chatMessagesRepository);
    }


    private Chat chat(String chatId, String ownerUserId, int unread) {
        return chat(chatId, ownerUserId, unread, "2026-05-26T08:00:00Z");
    }

    private void stubEmptyMenuCounters(String userId) {
        when(homeUserProfileService.queryMenuCounters(userId)).thenReturn(new UserMenuCountersDto(0, new UserChatCountersDto(0, 0, null, 0), 0));
    }

    private Chat chat(String chatId, String ownerUserId, int unread, String dateIso) {
        return chat(chatId, ownerUserId, unread, dateIso, null);
    }

    private Chat chat(String chatId, String ownerUserId, int unread, String dateIso, String channelType) {
        Chat chat = new Chat();
        chat.setMongoId("chat-owner-copy:" + ownerUserId + ":" + chatId);
        chat.setChatId(chatId);
        chat.setOwnerUserId(ownerUserId);
        chat.setTitle("Test chat");
        chat.setLastMessage("hello");
        chat.setDateIso(dateIso);
        chat.setMemberIds(List.of("viewer", "sender"));
        chat.setUnread(unread);
        chat.setChannelType(channelType);
        return chat;
    }

    private ChatMessage message(String messageId, String senderUserId, String readerUserId, String sentAtIso) {
        ChatMessage message = new ChatMessage();
        message.setMongoId("chat-message:chat-1:" + messageId);
        message.setChatId("chat-1");
        message.setId(messageId);
        message.setSender("Sender User");
        message.setSenderAvatar(avatar(senderUserId, "SU"));
        message.setText("hello");
        message.setSentAtIso(sentAtIso);
        message.setReadBy(List.of(readAvatar(readerUserId, "VU")));
        message.refreshMessageSearchFields();
        return message;
    }

    private ChatAvatarRecord avatar(String userId, String initials) {
        ChatAvatarRecord avatar = new ChatAvatarRecord();
        avatar.setId(userId);
        avatar.setInitials(initials);
        avatar.setGender("man");
        return avatar;
    }

    private ChatReadAvatarRecord readAvatar(String userId, String initials) {
        ChatReadAvatarRecord reader = new ChatReadAvatarRecord();
        reader.setId(userId);
        reader.setInitials(initials);
        reader.setGender("man");
        return reader;
    }

    private Users user(String userId, String name, String initials) {
        Users user = new Users();
        user.setId(userId);
        user.setName(name);
        user.setInitials(initials);
        user.setGender("man");
        user.setStatus("A");
        user.setProfileStatus("public");
        return user;
    }

    private com.raxim.myscoutee.domain.accounts.service.ProfileDirectoryService profileDirectory() {
        var owner = new com.raxim.myscoutee.domain.accounts.service.ProfileDirectoryService(usersRepository, null);
        org.springframework.test.util.ReflectionTestUtils.setField(owner, "mongo", mongoTemplate);
        return owner;
    }

}
