package com.raxim.myscoutee.domain.notifications.repository;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.when;

import java.util.List;

import org.bson.Document;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.data.mongodb.core.FindAndModifyOptions;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;

import com.mongodb.client.result.UpdateResult;
import com.raxim.myscoutee.domain.notifications.api.NotificationUnreadObserver;
import org.springframework.dao.DuplicateKeyException;
import com.raxim.myscoutee.domain.notifications.document.UserNotification;
import com.raxim.myscoutee.domain.notifications.repository.UserNotificationPageRepository.UserNotificationCursor;
import com.raxim.myscoutee.domain.notifications.repository.UserNotificationPageRepository.UserNotificationSlice;

@ExtendWith(MockitoExtension.class)
@org.junit.jupiter.api.Tag("standard")
class UserNotificationPageRepositoryTest {
    @Mock
    private MongoTemplate mongoTemplate;

    private UserNotificationPageRepository repository;

    @BeforeEach
    void setUp() {
        repository = new UserNotificationPageRepository(mongoTemplate);
    }

    @Test
    void visibleCountsKeepWorkspaceAndUnreadScopeWithoutReadingContent() {
        when(mongoTemplate.count(any(Query.class), eq(UserNotification.class))).thenReturn(3L, 7L, 0L, 2L);
        assertThat(repository.countVisible("me", true, "g")).isEqualTo(3L);
        assertThat(repository.countUnread("me")).isEqualTo(7L);
        assertThat(repository.findPage("me", false, 1, null, "main").records()).isEmpty();
        assertThat(repository.countVisible("me", false, " ")).isEqualTo(2L);
        var counts = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate, times(4)).count(counts.capture(), eq(UserNotification.class));
        var filters = counts.getAllValues().stream().map(q -> q.getQueryObject().toJson()).toList();
        assertThat(filters).allSatisfy(json -> assertThat(json)
                .contains("\"recipientUserId\": \"me\"", "\"hiddenByBlock\": {\"$ne\": true}"));
        assertThat(filters.get(0)).contains("\"payload.workspaceGroupId\": \"g\"", "\"readAtIso\": null");
        assertThat(filters.get(1)).contains("\"readAtIso\": null").doesNotContain("workspaceGroupId");
        assertThat(filters.get(2)).contains("\"payload.workspaceGroupId\": null").doesNotContain("readAtIso");
        assertThat(filters.get(3)).doesNotContain("workspaceGroupId", "readAtIso");
        org.mockito.Mockito.verifyNoMoreInteractions(mongoTemplate);
    }

    @Test
    void cachedAndLoadedQueriesRetainOwnerAndUseAnInclusiveTailOnlyWhenComplete() {
        assertThat(repository.findByRecipientAndIds("me", null)).isEmpty();
        assertThat(repository.findByRecipientAndIds("me", List.of())).isEmpty();
        repository.findByRecipientAndIds("me", List.of("0", "n"));
        repository.findLoadedWindow("me", true, "date", "0", 27, "g");
        repository.findLoadedWindow("me", false, null, null, 0);
        repository.findLoadedWindow("me", false, " ", "id", 1, "all");
        repository.findLoadedWindow("me", false, "date", null, 1);
        repository.findLoadedWindow("me", false, "date", " ", 1);
        var queries = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate, times(6)).find(queries.capture(), eq(UserNotification.class));
        List<Query> reads = queries.getAllValues();
        var filters = reads.stream().map(q -> q.getQueryObject().toJson()).toList();
        assertThat(filters).allSatisfy(json -> assertThat(json)
                .contains("\"recipientUserId\": \"me\"", "\"hiddenByBlock\": {\"$ne\": true}"));
        assertThat(filters.getFirst()).contains("\"$in\": [\"0\", \"n\"]").doesNotContain("workspaceGroupId");
        assertThat(filters.get(1)).contains("\"$gt\": \"date\"", "\"$gte\": \"0\"", "\"payload.workspaceGroupId\": \"g\"");
        assertThat(reads.get(1).getLimit()).isEqualTo(27);
        assertThat(reads.get(2).getLimit()).isOne();
        assertThat(filters.subList(2, 6)).allSatisfy(json -> assertThat(json).doesNotContain("workspaceGroupId", "createdDate"));
    }

    @Test
    void findPageUsesUnreadBucketAndStableCreatedDateIdKeyset() {
        when(mongoTemplate.count(any(Query.class), eq(UserNotification.class))).thenReturn(5L);
        when(mongoTemplate.find(any(Query.class), eq(UserNotification.class))).thenReturn(List.of(
                notification("notification-b", "2026-07-27T18:30:00Z"),
                notification("notification-a", "2026-07-27T18:30:00Z")));

        UserNotificationSlice result = repository.findPage(
                "viewer-1",
                true,
                2,
                new UserNotificationCursor("new", "2026-07-27T19:00:00Z", "notification-c"));

        assertThat(result.records()).hasSize(2);
        assertThat(result.total()).isEqualTo(5L);
        ArgumentCaptor<Query> pageQuery = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate).find(pageQuery.capture(), eq(UserNotification.class));
        Query query = pageQuery.getValue();
        assertThat(query.getLimit()).isEqualTo(3);
        assertThat(query.getSortObject().toJson()).isEqualTo("{\"createdDate\": -1, \"_id\": -1}");
        assertThat(query.getQueryObject().toJson())
                .contains("\"recipientUserId\": \"viewer-1\"")
                .contains("\"readAtIso\": {\"$exists\": false}")
                .contains("\"readAtIso\": null")
                .contains("\"createdDate\": {\"$lt\": \"2026-07-27T19:00:00Z\"}")
                .contains("\"createdDate\": \"2026-07-27T19:00:00Z\"")
                .contains("\"_id\": {\"$lt\": \"notification-c\"}");
    }

    @Test
    void findPageUsesLimitPlusOneToSignalAnotherPage() {
        when(mongoTemplate.count(any(Query.class), eq(UserNotification.class))).thenReturn(3L);
        when(mongoTemplate.find(any(Query.class), eq(UserNotification.class))).thenReturn(List.of(
                notification("notification-c", "2026-07-27T19:00:00Z"),
                notification("notification-b", "2026-07-27T18:00:00Z"),
                notification("notification-a", "2026-07-27T17:00:00Z")));

        UserNotificationSlice result = repository.findPage("viewer-1", false, 2, null);

        assertThat(result.records()).extracting(UserNotification::getId)
                .containsExactly("notification-c", "notification-b");
        assertThat(result.hasNext()).isTrue();
    }

    @Test
    void markReadOnlyMutatesAnUnreadNotificationOwnedByTheViewer() {
        UserNotification marked = notification("notification-1", "2026-07-27T19:00:00Z");
        marked.setReadAtIso("2026-07-27T20:00:00Z");
        when(mongoTemplate.findAndModify(
                any(Query.class),
                any(Update.class),
                any(FindAndModifyOptions.class),
                eq(UserNotification.class))).thenReturn(marked);

        var result = repository.markRead(
                "notification-1",
                "viewer-1",
                "2026-07-27T20:00:00Z");

        assertThat(result).contains(marked);
        ArgumentCaptor<Query> query = ArgumentCaptor.forClass(Query.class);
        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).findAndModify(
                query.capture(),
                update.capture(),
                any(FindAndModifyOptions.class),
                eq(UserNotification.class));
        assertThat(query.getValue().getQueryObject().toJson())
                .contains("\"_id\": \"notification-1\"")
                .contains("\"recipientUserId\": \"viewer-1\"")
                .contains("\"readAtIso\": {\"$exists\": false}")
                .contains("\"readAtIso\": null");
        assertThat(update.getValue().getUpdateObject().toJson())
                .contains("\"readAtIso\": \"2026-07-27T20:00:00Z\"");
    }

    @Test
    void markUnreadBySourceOnlyReadsMatchingInvitationNotifications() {
        when(mongoTemplate.updateMulti(
                any(Query.class),
                any(Update.class),
                eq(UserNotification.class))).thenReturn(UpdateResult.acknowledged(2L, 2L, null));

        long changed = repository.markUnreadBySource(
                "viewer-1",
                "event-invite",
                "event",
                "event-1",
                "2026-07-27T20:00:00Z");

        assertThat(changed).isEqualTo(2L);
        ArgumentCaptor<Query> query = ArgumentCaptor.forClass(Query.class);
        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate, times(2)).updateMulti(
                query.capture(),
                update.capture(),
                eq(UserNotification.class));
        Query mutationQuery = query.getAllValues().getLast();
        Update mutationUpdate = update.getAllValues().getLast();
        assertThat(mutationQuery.getQueryObject().toJson())
                .contains("\"recipientUserId\": \"viewer-1\"")
                .contains("\"kind\": \"event-invite\"")
                .contains("\"sourceType\": \"event\"")
                .contains("\"sourceId\": \"event-1\"")
                .contains("\"readAtIso\": {\"$exists\": false}")
                .contains("\"readAtIso\": null");
        assertThat(mutationUpdate.getUpdateObject().toJson())
                .contains("\"readAtIso\": \"2026-07-27T20:00:00Z\"")
                .contains("\"revision\": 1");
    }

    @Test
    void markUnreadChatMessagesReadScopesTheMutationToChatAndMessageIds() {
        when(mongoTemplate.updateMulti(
                any(Query.class),
                any(Update.class),
                eq(UserNotification.class))).thenReturn(UpdateResult.acknowledged(2L, 2L, null));

        long changed = repository.markUnreadChatMessagesRead(
                "viewer-1",
                "chat-1",
                List.of("message-1", "message-2"),
                "2026-07-27T20:00:00Z");

        assertThat(changed).isEqualTo(2L);
        ArgumentCaptor<Query> query = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate, times(2)).updateMulti(
                query.capture(),
                any(Update.class),
                eq(UserNotification.class));
        assertThat(query.getAllValues().getLast().getQueryObject().toJson())
                .contains("\"recipientUserId\": \"viewer-1\"")
                .contains("\"kind\": \"chat-message\"")
                .contains("\"sourceType\": \"chat\"")
                .contains("\"sourceId\": \"chat-1\"")
                .contains("\"payload.messageId\": {\"$in\": [\"message-1\", \"message-2\"]}");
    }

    @Test
    void emptyMessageSelectionCannotAcknowledgeAWholeRoom() {
        assertThat(repository.markUnreadChatMessagesRead("owner", "room", null, "date")).isZero();
        assertThat(repository.markUnreadChatMessagesRead("owner", "room", List.of(), "date")).isZero();
        verifyNoInteractions(mongoTemplate);
    }

    @Test
    void onlySuccessfulInsertAndFirstReadNotifyObservers() {
        var observer = mock(NotificationUnreadObserver.class);
        var page = new UserNotificationPageRepository(mongoTemplate, List.of(observer));
        var item = notification("n", "date");
        item.setSourceType("chat");
        item.setSourceId("room");
        when(mongoTemplate.insert(item)).thenReturn(item).thenThrow(new DuplicateKeyException("retry"));
        when(mongoTemplate.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                eq(UserNotification.class))).thenReturn(item).thenReturn(null);
        assertThat(page.insertIfAbsent(null)).isFalse();
        assertThat(page.insertIfAbsent(item)).isTrue();
        assertThat(page.insertIfAbsent(item)).isFalse();
        assertThat(page.markRead("n", "viewer-1", "now")).contains(item);
        assertThat(page.markRead("n", "viewer-1", "later")).isEmpty();
        verify(observer).onUnreadChange("chat", "room", "viewer-1", item.getPayload(), 1);
        verify(observer).onUnreadChange("chat", "room", "viewer-1", item.getPayload(), -1);
        verifyNoMoreInteractions(observer);
    }

    @Test
    void aggregatedUpsertRequiresAKeyAndReopensReadOrHiddenRows() {
        var item = notification("n", "date");
        assertThat(repository.upsertAggregated(null).inserted()).isFalse();
        assertThat(repository.upsertAggregated(item).becameUnread()).isFalse();
        item.setAggregationKey(" ");
        assertThat(repository.upsertAggregated(item).inserted()).isFalse();
        verifyNoInteractions(mongoTemplate);
        item.setAggregationKey("group");
        when(mongoTemplate.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                eq(UserNotification.class))).thenReturn(item);
        assertThat(repository.upsertAggregated(item).becameUnread()).isFalse();
        item.setHiddenByBlock(true);
        assertThat(repository.upsertAggregated(item).becameUnread()).isTrue();
        item.setHiddenByBlock(false);
        item.setReadAtIso(" ");
        assertThat(repository.upsertAggregated(item).becameUnread()).isFalse();
        item.setReadAtIso("read");
        var reopened = repository.upsertAggregated(item);
        assertThat(reopened.inserted()).isFalse();
        assertThat(reopened.becameUnread()).isTrue();
    }

    @Test
    void aggregatedUpsertLetsIncInitializeRevisionWithoutAConflictingSetOnInsert() {
        UserNotification notification = notification("notification-1", "2026-07-27T19:00:00Z");
        notification.setAggregationKey("viewer-1:event-ticket-replay:ticket-1");
        notification.setSyncKey("warning-1:viewer-1");

        repository.upsertAggregated(notification);

        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).findAndModify(
                any(Query.class),
                update.capture(),
                any(FindAndModifyOptions.class),
                eq(UserNotification.class));
        Document updateDocument = update.getValue().getUpdateObject();
        assertThat((Document) updateDocument.get("$setOnInsert"))
                .doesNotContainKey("revision");
        assertThat((Document) updateDocument.get("$unset")).containsKeys("readAtIso", "hiddenByBlock");
        assertThat((Document) updateDocument.get("$inc"))
                .containsEntry("occurrenceCount", 1)
                .containsEntry("revision", 1L);
    }

    private UserNotification notification(String id, String createdDate) {
        UserNotification notification = new UserNotification();
        notification.setId(id);
        notification.setRecipientUserId("viewer-1");
        notification.setCreatedDate(createdDate);
        return notification;
    }
}
