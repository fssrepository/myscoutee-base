package com.raxim.myscoutee.domain.notifications.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.web.server.ResponseStatusException;

import com.raxim.myscoutee.domain.notifications.document.NotificationOutboxItem;
import com.raxim.myscoutee.domain.notifications.document.UserNotification;
import com.raxim.myscoutee.domain.notifications.dto.NotificationDtos.UserNotificationDto;
import com.raxim.myscoutee.domain.notifications.dto.NotificationDtos.UserNotificationsSyncRequestDto;
import com.raxim.myscoutee.domain.notifications.dto.NotificationDtos.UserNotificationSyncBoundaryDto;
import com.raxim.myscoutee.domain.notifications.dto.NotificationDtos.UserNotificationSyncKnownItemDto;
import com.raxim.myscoutee.domain.notifications.repository.UserNotificationPageRepository;
import com.raxim.myscoutee.domain.notifications.repository.UserNotificationPageRepository.UserNotificationCursor;
import com.raxim.myscoutee.domain.notifications.repository.UserNotificationPageRepository.UserNotificationSlice;
import com.raxim.myscoutee.domain.notifications.repository.UserNotificationPageRepository.AggregatedNotificationUpsert;
import com.raxim.myscoutee.domain.notifications.repository.UserNotificationsRepository;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications;
import com.raxim.myscoutee.domain.notifications.mapper.UserNotificationMapper;

@ExtendWith(MockitoExtension.class)
@org.junit.jupiter.api.Tag("standard")
class UserNotificationServiceTest {
    @Mock
    private UserNotificationsRepository userNotificationsRepository;
    @Mock
    private UserNotificationPageRepository userNotificationPageRepository;
    @Mock
    private AccountNotifications accounts;
    @Mock
    private UserNotificationMapper userNotificationMapper;

    private UserNotificationService service;

    @BeforeEach
    void setUp() {
        service = new UserNotificationService(
                userNotificationsRepository,
                userNotificationPageRepository,
                accounts,
                userNotificationMapper);
    }

    @Test
    void materializeSkipsMissingDestinationsAndRequiresAnIdempotencyKey() {
        service.materialize(null);
        service.materialize(outbox("chat", List.of(" ")));
        var missing = outbox("chat", List.of("owner"));
        missing.setId(null);
        missing.setSyncKey(" ");
        service.materialize(missing);
        org.mockito.Mockito.verifyNoInteractions(accounts, userNotificationPageRepository);
    }

    @Test
    void materializePreservesCategoryPrecedenceAndInternalLinks() {
        String[][] cases = {
                {"case-reminder", "scheduled", "", "/game"},
                {"announcement-closed", "scheduled", "https://example.test", "/game"},
                {"event-member-approved", "event-admin", "https://example.test/events/1?a=2#seat", "/events/1?a=2#seat"},
                {"scheduled-asset", "scheduled", "///chat", "/chat"},
                {"event-scheduler", "scheduled", "https://example.test//chat", "/chat"},
                {"random-group", "scheduled", "/cards/one%20two", "/cards/one%20two"},
                {"random-room", "scheduled", "/invalid%", "/game"},
                {"app-admin", "app-admin", "cards/1", "/cards/1"},
                {"admin-param", "app-admin", "?id=a", "/game"},
                {"moderation-asset", "app-admin"}, {"chat-asset", "asset"}, {"chat-message", "chat"},
                {"event-invite", "event"}, {"event-manager", "event-admin"}, {"event-admin", "event-admin"},
                {"event-stage", "event-admin"}, {"event-tournament", "event-admin"},
                {"event-ticketing", "event-admin"}, {"event-checkout", "event-admin"}, {"profile", "user"}
        };
        for (String[] current : cases) {
            var item = outbox(current[0], List.of("owner"));
            item.setEntityType("user");
            if (current.length == 4) item.setClickUrl(current[2]);
            service.materialize(item);
        }
        var rows = ArgumentCaptor.forClass(UserNotification.class);
        verify(userNotificationPageRepository, org.mockito.Mockito.times(cases.length)).insertIfAbsent(rows.capture());
        for (int i = 0; i < cases.length; i++) {
            var row = rows.getAllValues().get(i);
            assertThat(row.getCategory()).as(cases[i][0]).isEqualTo(cases[i][1]);
            if (cases[i].length == 4) assertThat(row.getActionPath()).isEqualTo(cases[i][3]);
        }
    }

    @Test
    void materializeUsesStoredIdAndNormalizesLegacyPayloads() {
        var item = outbox("chat", List.of("owner"));
        item.setSyncKey(null);
        item.setPayload(Map.of(" ", "ignored", " actorUserId ", " actor "));
        service.materialize(item);
        org.springframework.test.util.ReflectionTestUtils.setField(item, "payload", null);
        service.materialize(item);
        var rows = ArgumentCaptor.forClass(UserNotification.class);
        verify(userNotificationPageRepository, org.mockito.Mockito.times(2)).insertIfAbsent(rows.capture());
        assertThat(rows.getAllValues().getFirst().getPayload()).isEqualTo(Map.of("actorUserId", "actor"));
        assertThat(rows.getAllValues().getFirst().getSenderUserId()).isEqualTo("actor");
        assertThat(rows.getValue().getSyncKey()).isEqualTo("outbox-1:owner");
        assertThat(rows.getValue().getPayload()).isEmpty();
    }

    @Test
    void materializeFansOutOneUnreadRecordPerRecipientAndIsSchedulerCategorized() {
        when(userNotificationPageRepository.insertIfAbsent(any(UserNotification.class))).thenReturn(true);
        NotificationOutboxItem outbox = outbox(
                "event-random-groups",
                List.of("viewer-1", "viewer-2", "viewer-1"));
        outbox.setRecipientScope("random-room-participants");

        service.materialize(outbox);

        ArgumentCaptor<UserNotification> notification = ArgumentCaptor.forClass(UserNotification.class);
        verify(userNotificationPageRepository, org.mockito.Mockito.times(2))
                .insertIfAbsent(notification.capture());
        assertThat(notification.getAllValues())
                .extracting(UserNotification::getRecipientUserId)
                .containsExactly("viewer-1", "viewer-2");
        assertThat(notification.getAllValues())
                .extracting(UserNotification::getCategory)
                .containsOnly("scheduled");
        assertThat(notification.getAllValues())
                .extracting(UserNotification::getSyncKey)
                .containsExactly("outbox-sync-1:viewer-1", "outbox-sync-1:viewer-2");
        verify(accounts).incrementUnreadCounter("viewer-1", 1);
        verify(accounts).incrementUnreadCounter("viewer-2", 1);
    }

    @Test
    void materializeCategorizesMemberApprovalAsEventAdmin() {
        when(userNotificationPageRepository.insertIfAbsent(any(UserNotification.class))).thenReturn(true);

        service.materialize(outbox("event-member-approved", List.of("member-1")));

        ArgumentCaptor<UserNotification> notification = ArgumentCaptor.forClass(UserNotification.class);
        verify(userNotificationPageRepository).insertIfAbsent(notification.capture());
        assertThat(notification.getValue().getCategory()).isEqualTo("event-admin");
        assertThat(notification.getValue().getReadAtIso()).isNull();
    }

    @Test
    void duplicateMaterializationDoesNotIncrementUnreadCounterAgain() {
        when(userNotificationPageRepository.insertIfAbsent(any(UserNotification.class))).thenReturn(false);

        service.materialize(outbox("event-invite", List.of("viewer-1")));

        verify(accounts, org.mockito.Mockito.never()).incrementUnreadCounter(any(String.class), eq(1));
    }

    @Test
    void materializeAggregatesMatchingWarningsIntoOneUnreadRow() {
        when(userNotificationPageRepository.upsertAggregated(any(UserNotification.class)))
                .thenReturn(new AggregatedNotificationUpsert(false, false));
        NotificationOutboxItem outbox = outbox("event-ticket-replay-warning", List.of("holder-1"));
        outbox.setPayload(Map.of(
                "notification_aggregation_key", "event-ticket-replay:ticket-1",
                "notification_tone", "warning",
                "actorUserId", "scanner-2"));

        service.materialize(outbox);

        ArgumentCaptor<UserNotification> notification = ArgumentCaptor.forClass(UserNotification.class);
        verify(userNotificationPageRepository).upsertAggregated(notification.capture());
        assertThat(notification.getValue().getAggregationKey())
                .isEqualTo("holder-1:event-ticket-replay:ticket-1");
        assertThat(notification.getValue().getOccurrenceCount()).isEqualTo(1);
        assertThat(notification.getValue().getSenderUserId()).isEqualTo("scanner-2");
        verify(userNotificationPageRepository, org.mockito.Mockito.never())
                .insertIfAbsent(any(UserNotification.class));
        verify(accounts, org.mockito.Mockito.never()).incrementUnreadCounter(any(String.class), eq(1));
    }

    @Test
    void newAggregatedWarningIncrementsUnreadRowsOnlyOnce() {
        when(userNotificationPageRepository.upsertAggregated(any(UserNotification.class)))
                .thenReturn(new AggregatedNotificationUpsert(true, true));
        NotificationOutboxItem outbox = outbox("event-ticket-replay-warning", List.of("holder-1"));
        outbox.setPayload(Map.of(
                "notification_aggregation_key", "event-ticket-replay:ticket-1"));

        service.materialize(outbox);

        verify(accounts).incrementUnreadCounter("holder-1", 1);
    }

    @Test
    void materializeAlwaysProvidesRenderableTitleAndMessageText() {
        when(userNotificationPageRepository.insertIfAbsent(any(UserNotification.class))).thenReturn(true);
        NotificationOutboxItem outbox = outbox("event-invite", List.of("viewer-1"));
        outbox.setTitle(null);
        outbox.setBody(null);
        outbox.setPayload(Map.of());

        service.materialize(outbox);

        ArgumentCaptor<UserNotification> notification = ArgumentCaptor.forClass(UserNotification.class);
        verify(userNotificationPageRepository).insertIfAbsent(notification.capture());
        assertThat(notification.getValue().getTitle()).isEqualTo("Notification");
        assertThat(notification.getValue().getMessage()).isEqualTo("You have a new update.");
    }

    @Test
    void materializeNormalizesAbsoluteClickUrlToInternalActionPath() {
        when(userNotificationPageRepository.insertIfAbsent(any(UserNotification.class))).thenReturn(true);
        NotificationOutboxItem outbox = outbox("scheduled-template", List.of("viewer-1"));
        outbox.setClickUrl("https://example.test/game?chatId=x");

        service.materialize(outbox);

        ArgumentCaptor<UserNotification> notification = ArgumentCaptor.forClass(UserNotification.class);
        verify(userNotificationPageRepository).insertIfAbsent(notification.capture());
        assertThat(notification.getValue().getActionPath())
                .isEqualTo("/game?chatId=x");
    }

    @Test
    void pageCursorIsOpaqueAndCannotBeReusedAcrossBuckets() {
        UserNotification record = new UserNotification();
        record.setId("notification-1");
        record.setCreatedDate("2026-07-27T19:00:00Z");
        when(userNotificationPageRepository.findPage(eq("viewer-1"), eq(true), eq(1), any(), isNull()))
                .thenReturn(new UserNotificationSlice(List.of(record), 2L, true));
        when(userNotificationMapper.toDtos(List.of(record))).thenReturn(List.of(dto(record)));
        when(userNotificationPageRepository.countUnread("viewer-1")).thenReturn(2L);

        var firstPage = service.queryPage("viewer-1", "new", 1, null);

        assertThat(firstPage.nextCursor()).isNotBlank().doesNotContain("2026-07-27");
        assertThatThrownBy(() -> service.queryPage("viewer-1", "all", 1, firstPage.nextCursor()))
                .isInstanceOf(ResponseStatusException.class)
                .hasMessageContaining("400 BAD_REQUEST");
    }

    private static String cursor(String text) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void pageRejectsInvalidCursorsBeforeStorage() {
        for (String token : List.of("%", cursor("new"), cursor("other\nnow\nn"), cursor("new\n\nn"),
                cursor("new\n2026-03-01T10:00:00Z\n "), cursor("new\nbad\nn"),
                cursor("new\n2026-03-01T10:00:00\nn"), cursor("new\n2026-03-01T10:00:00Z\nn\nmore"))) {
            assertThatThrownBy(() -> service.queryPage("owner", "new", 1, token))
                    .isInstanceOf(ResponseStatusException.class).hasMessageContaining("400 BAD_REQUEST");
        }
        org.mockito.Mockito.verifyNoInteractions(userNotificationPageRepository, accounts);
    }

    @Test
    void pageResumesAtTrimmedIdWithAnExactTimestampAndKeepsWorkspaceScope() {
        String date = "2026-03-01T10:00:00.123456789Z";
        var edge = new UserNotificationCursor("all", date, "0");
        when(userNotificationPageRepository.findPage("owner", false, 50, edge, "main"))
                .thenReturn(new UserNotificationSlice(List.of(), 0, false));
        var page = service.queryPage("owner", "ALL", 99, " " + cursor(" All \n" + date + "\n 0 ") + " ", "main");
        assertThat(page.nextCursor()).isNull();
        assertThat(page.total()).isZero();
        verify(userNotificationPageRepository).findPage("owner", false, 50, edge, "main");
    }

    private static UserNotification stored(String id, long revision, String workspace) {
        UserNotification row = new UserNotification();
        row.setId(id);
        row.setRevision(revision);
        row.setPayload(Map.of("workspaceGroupId", workspace));
        return row;
    }

    @Test
    void syncToleratesLegacyRowsAndSelectsTheLatestCachedCopy() {
        var legacy = stored("notice", 2, "");
        legacy.setRevision(null);
        org.springframework.test.util.ReflectionTestUtils.setField(legacy, "payload", null);
        var ids = List.of(new UserNotificationSyncKnownItemDto("notice", 1L));
        when(userNotificationPageRepository.findByRecipientAndIds("owner", List.of("notice")))
                .thenReturn(List.of(stored("notice", 8, "g"), legacy));
        for (String workspace : new String[] { null, " ", "all", "main" }) {
            var request = new UserNotificationsSyncRequestDto("new", null, ids, null, workspace);
            var result = service.sync("owner", request);
            assertThat(result.removedIds()).isEmpty();
            assertThat(result.upserts()).isEmpty();
        }
        verify(userNotificationMapper, org.mockito.Mockito.times(4)).toDtos(List.of());
        service.sync("owner", new UserNotificationsSyncRequestDto(null, null, null, null));
        verify(userNotificationPageRepository).findByRecipientAndIds("owner", List.of());
    }

    @Test
    void syncPreservesOrderAndReplacesChangedRecordsWhileRemovingMissingItems() {
        var known = new java.util.ArrayList<UserNotificationSyncKnownItemDto>();
        for (String id : List.of(" edited ", "later", "0", "other", "read", "edited", " ")) {
            known.add(new UserNotificationSyncKnownItemDto(id, null));
        }
        known.add(null);
        known.add(new UserNotificationSyncKnownItemDto("same", 4000000000L));
        var later = stored("later", 3, "g");
        var read = stored("read", 1, "g");
        read.setReadAtIso("date");
        var updated = stored("edited", 4, "g");
        var fresh = stored("new", 1, "g");
        when(userNotificationPageRepository.findByRecipientAndIds("owner",
                List.of("edited", "later", "0", "other", "read", "same"))).thenReturn(List.of(
                        later, stored("same", 4000000000L, "g"), stored("other", 2, "h"), read, stored("edited", 2, "g")));
        when(userNotificationPageRepository.findLoadedWindow("owner", true, "date", "0", 27, "g"))
                .thenReturn(List.of(fresh, updated, stored("same", 4000000000L, "g")));
        when(userNotificationPageRepository.countVisible("owner", true, "g")).thenReturn(3L);
        var request = new UserNotificationsSyncRequestDto("new", null, known,
                new UserNotificationSyncBoundaryDto("0", "date"), "g");
        var result = service.sync("owner", request);
        assertThat(result.removedIds()).containsExactly("0", "other", "read");
        assertThat(result.total()).isEqualTo(3L);
        verify(userNotificationPageRepository, org.mockito.Mockito.never()).findPage(
                eq("owner"), eq(true), org.mockito.ArgumentMatchers.anyInt(), any(), eq("g"));
        verify(userNotificationMapper).toDtos(List.of(updated, later, fresh));
    }

    @Test
    void syncRejectsTooManyNonblankIdsButSkipsEmptySlots() {
        var known = new java.util.ArrayList<>(java.util.Collections.nCopies(501, new UserNotificationSyncKnownItemDto("0", 0L)));
        var request = new UserNotificationsSyncRequestDto("all", 20, known, null, "main");
        assertThatThrownBy(() -> service.sync("owner", request)).isInstanceOf(ResponseStatusException.class)
                .hasMessageContaining("400 BAD_REQUEST");
        org.mockito.Mockito.verifyNoInteractions(userNotificationPageRepository);
        known.set(500, null);
        var moved = stored("0", 2, "g");
        when(userNotificationPageRepository.findByRecipientAndIds("owner", List.of("0"))).thenReturn(List.of(moved));
        when(userNotificationPageRepository.countVisible("owner", false, "main")).thenReturn(0L);
        assertThat(service.sync("owner", request).removedIds()).containsExactly("0");
        verify(userNotificationPageRepository).findLoadedWindow("owner", false, null, null, 500, "main");
    }

    @Test
    void syncKeepsReadRowsInTheMainWorkspaceAndDefaultsToNewWhenNoWindowIsSupplied() {
        var read = stored("read", 2, "");
        read.setReadAtIso("date");
        when(userNotificationPageRepository.findByRecipientAndIds("owner", List.of("read"))).thenReturn(List.of(read));
        when(userNotificationPageRepository.countVisible("owner", false, "main")).thenReturn(1L);
        var request = new UserNotificationsSyncRequestDto("all", null,
                List.of(new UserNotificationSyncKnownItemDto("read", 1L)), null, "main");
        assertThat(service.sync("owner", request).removedIds()).isEmpty();
        verify(userNotificationMapper).toDtos(List.of(read));
        when(userNotificationPageRepository.countVisible("owner", true, null)).thenReturn(0L);
        assertThat(service.sync("owner", null).removedIds()).isEmpty();
        verify(userNotificationPageRepository).findLoadedWindow("owner", true, null, null, 20, null);
    }

    @Test
    void markReadRequiresVisibleNotificationAndBoundsTheClientCount() {
        assertThatThrownBy(() -> service.markRead("me", " "))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("400 BAD_REQUEST");
        assertThatThrownBy(() -> service.markRead(" me ", " missing "))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("404 NOT_FOUND");
        verify(userNotificationsRepository).findByIdAndRecipientUserId("missing", "me");
        when(userNotificationPageRepository.countUnread("me")).thenReturn(Long.MAX_VALUE, 0L);
        assertThat(service.currentUnreadCount("me")).isEqualTo(Integer.MAX_VALUE);
        assertThat(service.currentUnreadCount("me")).isZero();
        org.mockito.Mockito.verifyNoInteractions(accounts, userNotificationMapper);
    }

    @Test
    void markReadIsIdempotentAndReturnsAuthoritativeUnreadCount() {
        UserNotification alreadyRead = new UserNotification();
        alreadyRead.setId("notification-1");
        alreadyRead.setRecipientUserId("viewer-1");
        alreadyRead.setReadAtIso("2026-07-27T19:00:00Z");
        when(userNotificationPageRepository.markRead(
                eq("notification-1"),
                eq("viewer-1"),
                any(String.class))).thenReturn(Optional.empty());
        when(userNotificationsRepository.findByIdAndRecipientUserId("notification-1", "viewer-1"))
                .thenReturn(Optional.of(alreadyRead));
        when(userNotificationPageRepository.countUnread("viewer-1")).thenReturn(3L);
        when(userNotificationMapper.toDto(alreadyRead)).thenReturn(dto(alreadyRead));

        var response = service.markRead("viewer-1", "notification-1");

        assertThat(response.unreadCount()).isEqualTo(3);
        assertThat(response.notification().id()).isEqualTo("notification-1");
        verify(accounts, org.mockito.Mockito.never()).incrementUnreadCounter("viewer-1", -1);
    }

    @Test
    void firstReadAtomicallyDecrementsTheStoredUnreadCounterOnce() {
        UserNotification markedRead = new UserNotification();
        markedRead.setId("notification-1");
        markedRead.setRecipientUserId("viewer-1");
        markedRead.setReadAtIso("2026-07-27T19:00:00Z");
        when(userNotificationPageRepository.markRead(
                eq("notification-1"),
                eq("viewer-1"),
                any(String.class))).thenReturn(Optional.of(markedRead));
        when(userNotificationPageRepository.countUnread("viewer-1")).thenReturn(2L);
        when(userNotificationMapper.toDto(markedRead)).thenReturn(dto(markedRead));

        var response = service.markRead("viewer-1", "notification-1");

        assertThat(response.unreadCount()).isEqualTo(2);
        verify(accounts).incrementUnreadCounter("viewer-1", -1);
    }

    @Test
    void readingMessagesSkipsEmptyOwnersRoomsAndSelectionsAndUnchangedReceipts() {
        when(accounts.notificationAccountId("missing")).thenReturn("");
        when(accounts.notificationAccountId("child")).thenReturn("owner");
        assertThat(service.markChatMessagesRead("missing", "room", List.of("m"))).isZero();
        assertThat(service.markChatMessagesRead("child", " ", List.of("m"))).isZero();
        assertThat(service.markChatMessagesRead("child", "room", null)).isZero();
        assertThat(service.markChatMessagesRead("child", "room", List.of())).isZero();
        assertThat(service.markChatRead("missing", "room")).isZero();
        assertThat(service.markChatRead("child", " ")).isZero();
        org.mockito.Mockito.verifyNoInteractions(userNotificationPageRepository);
        assertThat(service.markChatMessagesRead("child", "room", List.of("m", " m ", ""))).isZero();
        verify(userNotificationPageRepository).markUnreadChatMessagesRead(eq("owner"), eq("room"), eq(List.of("m")), any());
        verify(accounts, org.mockito.Mockito.never()).incrementUnreadCounter(eq("owner"), org.mockito.ArgumentMatchers.anyInt());
    }

    @Test
    void readingChatMessagesReadsOnlyTheirNotificationsAndDecrementsOnce() {
        when(accounts.notificationAccountId("viewer-1")).thenReturn("viewer-1");
        when(userNotificationPageRepository.markUnreadChatMessagesRead(
                eq("viewer-1"),
                eq("chat-1"),
                eq(List.of("message-1", "message-2")),
                any(String.class))).thenReturn(2L);

        int changed = service.markChatMessagesRead(
                " viewer-1 ",
                " chat-1 ",
                List.of("message-1", "message-2"));

        assertThat(changed).isEqualTo(2);
        verify(accounts).incrementUnreadCounter("viewer-1", -2);
    }

    @Test
    void readingAWholeChatResolvesEveryUnreadNotificationFromThatChat() {
        when(accounts.notificationAccountId("viewer-1")).thenReturn("viewer-1");
        when(userNotificationPageRepository.markUnreadBySource(
                eq("viewer-1"),
                eq("chat-message"),
                eq("chat"),
                eq("chat-1"),
                any(String.class))).thenReturn(3L);

        int changed = service.markChatRead(" viewer-1 ", " chat-1 ");

        assertThat(changed).isEqualTo(3);
        verify(accounts).incrementUnreadCounter("viewer-1", -3);
    }

    @Test
    void rejectMissingMutedPreferenceBeforeWriting() {
        assertThatThrownBy(() -> service.updateMutedPreference("owner", null))
                .isInstanceOf(ResponseStatusException.class)
                .hasMessageContaining("400 BAD_REQUEST");
        org.mockito.Mockito.verifyNoInteractions(accounts);
    }

    @Test
    void pageReturnsStoredMutedPreferenceAndPreferenceMutationUsesUserScope() {
        when(accounts.muted("viewer-1")).thenReturn(true);
        when(userNotificationPageRepository.findPage("viewer-1", true, 20, null, null))
                .thenReturn(new UserNotificationSlice(List.of(), 0L, false));
        when(userNotificationMapper.toDtos(List.of())).thenReturn(List.of());
        when(userNotificationPageRepository.countUnread("viewer-1")).thenReturn(0L);

        var page = service.queryPage("viewer-1", "new", null, null);
        var preference = service.updateMutedPreference("viewer-1", false);

        assertThat(page.muted()).isTrue();
        assertThat(preference.muted()).isFalse();
        verify(accounts).setMuted("viewer-1", false);
    }

    private NotificationOutboxItem outbox(String kind, List<String> recipients) {
        NotificationOutboxItem outbox = new NotificationOutboxItem();
        outbox.setId("outbox-1");
        outbox.setSyncKey("outbox-sync-1");
        outbox.setNotificationType(kind);
        outbox.setEntityType("event");
        outbox.setEntityId("event-1");
        outbox.setRecipientUserIds(recipients);
        outbox.setTitle("Rooms are ready");
        outbox.setBody("Your random room assignment is ready.");
        outbox.setClickUrl("/activities/events/event-1");
        outbox.setPayload(Map.of("eventId", "event-1"));
        outbox.setCreatedDate("2026-07-27T19:00:00Z");
        outbox.setCreatedUser("scheduler");
        return outbox;
    }

    private UserNotificationDto dto(UserNotification notification) {
        return new UserNotificationDto(
                notification.getId(),
                notification.getRecipientUserId(),
                notification.getKind(),
                notification.getCategory(),
                notification.getTitle(),
                notification.getMessage(),
                notification.getCreatedDate(),
                notification.getReadAtIso(),
                notification.getSenderUserId(),
                null,
                null,
                notification.getActionPath(),
                notification.getSourceType(),
                notification.getSourceId(),
                Map.of(),
                1,
                1L);
    }
}
