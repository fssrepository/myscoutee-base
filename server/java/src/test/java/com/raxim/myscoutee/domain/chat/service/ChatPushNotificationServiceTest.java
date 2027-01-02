package com.raxim.myscoutee.domain.chat.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.util.Arrays;
import java.util.List;
import java.util.Map;
import com.raxim.myscoutee.domain.accounts.api.ProfileSummary;
import com.raxim.myscoutee.domain.notifications.api.NotificationDelivery;
import java.util.Optional;

import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.accounts.repository.UsersRepository;
import com.raxim.myscoutee.domain.notifications.service.NotificationOutboxService;
import com.raxim.myscoutee.domain.notifications.api.NotificationDelivery.NotificationIntent;

@org.junit.jupiter.api.Tag("standard")
class ChatPushNotificationServiceTest {
    private final ProfileSummary.Lookup profiles = mock(ProfileSummary.Lookup.class);
    private final NotificationDelivery outbox = mock(NotificationDelivery.class);
    private final ChatWebSocketSessionRegistry sockets = mock(ChatWebSocketSessionRegistry.class);
    private final ChatPushNotificationService notifications = new ChatPushNotificationService(profiles, outbox, sockets);

    private ChatStreamEvent message(String name, String text, String instant) {
        return ChatStreamEvent.message("room +~*", "m 1", "c", "sender", name, "", "", "", text, instant,
                List.of(), null, null, null, null, null, null, null, List.of(), List.of());
    }

    @Test
    void ignoresMissingEventsAndSelfOnlyRooms() {
        var event = message("Ada", "hello", "");
        var chat = new Chat();
        chat.setOwnerUserId(" sender ");
        chat.setMemberIds(Arrays.asList(" ", "sender", null));
        notifications.notifyRecipients(List.of(chat), null);
        notifications.notifyRecipients(null, event);
        notifications.notifyRecipients(List.of(), event);
        notifications.notifyRecipients(List.of(chat), ChatStreamEvent.typing("room", "x", "X", "X", "man", true));
        notifications.notifyRecipients(List.of(chat), event);
        verifyNoInteractions(outbox, sockets);
    }

    @Test
    void previewsUseUtf16UnitsAndNeverTruncateThePayload() {
        var chat = new Chat();
        chat.setOwnerUserId(" offline ");
        chat.setMemberIds(List.of("offline", "sender"));
        var profile = mock(ProfileSummary.class);
        doReturn(Optional.of(profile)).when(profiles).findByUserId("sender");
        when(profile.getImages()).thenReturn(Arrays.asList(null, " ", " icon "));
        String split = "x".repeat(136) + "😀abc";
        for (String text : List.of("x".repeat(140), "x".repeat(141), split)) {
            notifications.notifyRecipients(List.of(chat), message(" Ada ", text, "2026-01-01T01:00:00+01:00"));
        }
        var capture = ArgumentCaptor.forClass(NotificationIntent.class);
        verify(outbox, times(3)).enqueue(capture.capture());
        var all = capture.getAllValues();
        assertThat(all).extracting(NotificationIntent::body).containsExactly("Ada: " + "x".repeat(140),
                "Ada: " + "x".repeat(137) + "...", "Ada: " + "x".repeat(136) + "\uFFFD...");
        var last = all.getLast();
        assertThat(last.payload()).containsEntry("text", split).containsEntry("timestampMillis", "1767225600000");
        assertThat(last.clickUrl()).isEqualTo("/game?chatId=room+%2B~%2A&messageId=m+1");
        assertThat(last.iconUrl()).isEqualTo("icon");
        assertThat(last.title()).isEqualTo("Ada");
        assertThat(last.recipientUserIds()).containsExactly("offline");
    }

    @Test
    void incompleteMessagesUseTheSameFallbacksAsTheChatStream() throws Exception {
        var chat = new Chat();
        chat.setMemberIds(null);
        chat.setOwnerUserId("offline");
        var legacy = mock(Chat.class);
        when(legacy.getMemberIds()).thenReturn(null);
        var rooms = Arrays.asList(null, chat, legacy);
        var profile = mock(ProfileSummary.class);
        doReturn(Optional.of(profile)).when(profiles).findByUserId("sender");
        when(profile.getImages()).thenReturn(null).thenReturn(List.of());
        notifications.notifyRecipients(rooms, message("Ada", "", "invalid"));
        notifications.notifyRecipients(rooms, message("", "hello", ""));
        notifications.notifyRecipients(rooms, message(null, null, "1970-01-01T00:00:00Z"));
        chat.setTitle(" Room ");
        var event = new tools.jackson.databind.ObjectMapper().readValue("""
                {"type":"message","senderId":"sender","senderImageUrl":" stored ","text":"ok"}
                """, ChatStreamEvent.class);
        notifications.notifyRecipients(List.of(chat), event);
        var capture = ArgumentCaptor.forClass(NotificationIntent.class);
        verify(outbox, times(4)).enqueue(capture.capture());
        var all = capture.getAllValues();
        assertThat(all).extracting(NotificationIntent::body).containsExactly("Ada sent a message.", "hello", "New chat message", "ok");
        assertThat(all).extracting(NotificationIntent::title).containsExactly("Ada", "Chat", "Chat", "Room");
        assertThat(all).allSatisfy(intent -> assertThat(intent.payload()).doesNotContainKey("timestampMillis"));
        assertThat(all.getLast().clickUrl()).isEqualTo("/game");
        assertThat(all.getLast().iconUrl()).isEqualTo("stored");
        assertThat(all.getLast().tag()).isEqualTo("chat");
    }

    @Test
    void accessNotificationFailsBeforeEnqueuingIfTheDigestProviderIsUnavailable() {
        try (var provider = org.mockito.Mockito.mockStatic(java.security.MessageDigest.class)) {
            provider.when(() -> java.security.MessageDigest.getInstance("SHA-256"))
                    .thenThrow(new java.security.NoSuchAlgorithmException("unavailable"));
            org.assertj.core.api.Assertions.assertThatThrownBy(() ->
                    notifications.notifyAccess("a", "b", "pair", 0, "pending"))
                    .isInstanceOf(IllegalStateException.class)
                    .hasCauseInstanceOf(java.security.NoSuchAlgorithmException.class);
        }
        verifyNoInteractions(outbox);
    }

    @Test
    void accessNotificationsAreIdempotentForEachPreviousVersion() throws Exception {
        for (int version = 0; version < 2; version++) {
            notifications.notifyAccess("a", "b", "pair", version, version == 0 ? "pending" : "approved");
        }
        var keys = ArgumentCaptor.forClass(String.class);
        var intents = ArgumentCaptor.forClass(NotificationIntent.class);
        verify(outbox, times(2)).enqueueOnce(keys.capture(), intents.capture());
        for (int i = 0; i < 2; i++) {
            var input = i == 0 ? "pair@null" : "pair@0";
            var hash = java.security.MessageDigest.getInstance("SHA-256").digest(input.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            assertThat(keys.getAllValues().get(i)).isEqualTo("contact-access:" + java.util.HexFormat.of().formatHex(hash));
            var intent = intents.getAllValues().get(i);
            assertThat(intent.type()).isEqualTo(i == 0 ? "contact-chat-requested" : "contact-chat-approved");
            assertThat(intent.recipientUserIds()).containsExactly("b");
            assertThat(intent.payload()).containsAllEntriesOf(Map.of("senderUserId", "a", "contactUserId", "a", "requestVersion", Integer.toString(i)));
        }
    }

    @Test
    void enqueueExcludesARecipientActivelyReadingTheChat() {
        UsersRepository usersRepository = org.mockito.Mockito.mock(UsersRepository.class);
        NotificationOutboxService notificationOutboxService = org.mockito.Mockito.mock(NotificationOutboxService.class);
        ChatWebSocketSessionRegistry sessionRegistry = org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class);
        when(usersRepository.findByUserId("sender")).thenReturn(Optional.empty());
        when(sessionRegistry.isUserConnected("chat-1", "connected-viewer")).thenReturn(true);
        ChatPushNotificationService service = new ChatPushNotificationService(
                new com.raxim.myscoutee.domain.accounts.service.ProfileDirectoryService(usersRepository, null),
                notificationOutboxService,
                sessionRegistry);
        Chat chat = new Chat();
        chat.setChatId("chat-1");
        chat.setOwnerUserId("connected-viewer");
        chat.setMemberIds(List.of("sender", "connected-viewer", "offline-viewer"));
        ChatStreamEvent event = ChatStreamEvent.message(
                "chat-1",
                "message-1",
                "client-1",
                "sender",
                "Sender",
                "S",
                "",
                "",
                "Hello",
                "2026-07-27T20:00:00Z",
                List.of(),
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                List.of(),
                List.of());

        service.notifyRecipients(List.of(chat), event);

        ArgumentCaptor<NotificationIntent> intent = ArgumentCaptor.forClass(NotificationIntent.class);
        verify(notificationOutboxService).enqueue(intent.capture());
        assertThat(intent.getValue().iconUrl()).isNull();
        assertThat(intent.getValue().badgeUrl()).isNull();
        assertThat(intent.getValue().recipientUserIds())
                .containsExactly("offline-viewer")
                .doesNotContain("connected-viewer")
                .doesNotContain("sender");
    }

    @Test
    void doesNotCreateNotificationsForSystemChatMessages() {
        UsersRepository usersRepository = org.mockito.Mockito.mock(UsersRepository.class);
        NotificationOutboxService notificationOutboxService = org.mockito.Mockito.mock(NotificationOutboxService.class);
        ChatWebSocketSessionRegistry sessionRegistry = org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class);
        ChatPushNotificationService service = new ChatPushNotificationService(
                new com.raxim.myscoutee.domain.accounts.service.ProfileDirectoryService(usersRepository, null),
                notificationOutboxService,
                sessionRegistry);
        Chat chat = new Chat();
        chat.setChatId("chat-1");
        chat.setOwnerUserId("admin");
        chat.setMemberIds(List.of("admin", "accepted-member"));
        ChatStreamEvent event = ChatStreamEvent.message(
                "chat-1",
                "message-1",
                "member-joined",
                "",
                "System",
                "MS",
                "system",
                "",
                "Accepted Member joined the event.",
                "2026-08-04T19:55:00Z",
                List.of(),
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                List.of(),
                List.of());

        service.notifyRecipients(List.of(chat), event);

        verifyNoInteractions(usersRepository, notificationOutboxService);
    }
}
