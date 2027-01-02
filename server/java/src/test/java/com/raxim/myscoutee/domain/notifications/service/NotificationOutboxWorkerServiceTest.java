package com.raxim.myscoutee.domain.notifications.service;

import com.raxim.myscoutee.domain.platform.api.FirebasePushDelivery;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;

import com.mongodb.client.result.UpdateResult;
import com.raxim.myscoutee.domain.platform.config.ConfigProperties;
import com.raxim.myscoutee.domain.notifications.document.NotificationOutboxItem;
import com.raxim.myscoutee.domain.notifications.document.NotificationRuleConfig;
import com.raxim.myscoutee.domain.notifications.repository.NotificationOutboxRepository;
import com.raxim.myscoutee.domain.accounts.repository.UsersRepository;
import com.raxim.myscoutee.domain.accounts.service.AccountNotificationService;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications;
import com.raxim.myscoutee.domain.administration.service.AdminTelemetryService;
import com.raxim.myscoutee.domain.chat.service.ChatWebSocketSessionRegistry;

@org.junit.jupiter.api.Tag("standard")
class NotificationOutboxWorkerServiceTest {
    @Test
    void openingUsesLocalTimeAcrossClockAndMonthChanges() {
        var zone = ZoneId.of("Europe/Bratislava");
        for (String date : List.of("2026-03-29", "2026-10-25", "2026-04-30")) {
            var day = java.time.LocalDate.parse(date);
            for (int hour : List.of(1, 18, 22)) {
                var now = day.atTime(hour, 15).atZone(zone);
                var expected = day.plusDays(hour == 1 ? 0 : 1).atTime(8, 0).atZone(zone);
                assertThat(NotificationOutboxWorkerService.nextOpening(now, 8, 18)).isEqualTo(expected.toInstant());
                assertThat(NotificationOutboxWorkerService.nextOpening(expected.minusSeconds(1), 8, 18))
                        .isEqualTo(expected.toInstant());
                assertThat(NotificationOutboxWorkerService.nextOpening(expected, 8, 18)).isNull();
            }
        }
        var noon = ZonedDateTime.of(2026, 1, 1, 12, 0, 0, 0, zone);
        assertThat(NotificationOutboxWorkerService.nextOpening(noon, 12, 12)).isNull();
        assertThat(NotificationOutboxWorkerService.nextOpening(noon, 22, 7)).isEqualTo(noon.withHour(22).toInstant());
        assertThat(NotificationOutboxWorkerService.nextOpening(noon.withHour(22), 22, 7)).isNull();
        assertThat(NotificationOutboxWorkerService.nextOpening(noon.withHour(6), 22, 7)).isNull();
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void wakeupSkipsRemotePolicyForEmptyGroupsAndPreservesPendingDueTime(boolean pending) {
        var service = service(org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class));
        var mongo = (MongoTemplate) org.springframework.test.util.ReflectionTestUtils.getField(service, "mongoTemplate");
        var authentication = org.mockito.Mockito.mock(com.raxim.myscoutee.domain.platform.api.AuthenticationMode.class);
        var policy = org.mockito.Mockito.mock(com.raxim.myscoutee.domain.platform.api.NotificationPolicy.class);
        org.springframework.test.util.ReflectionTestUtils.setField(service, "configProperties", authentication);
        org.springframework.test.util.ReflectionTestUtils.setField(service, "platformParametersService", policy);
        var registry = org.mockito.Mockito.mock(NotificationRuleRegistryService.class);
        @SuppressWarnings("unchecked") ObjectProvider<NotificationRuleRegistry> provider = org.mockito.Mockito.mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(registry);
        service.setNotificationRuleRegistryServiceProvider(provider);
        org.mockito.Mockito.doAnswer(call -> {
            com.raxim.myscoutee.domain.platform.api.JobGroupContext.run("myscoutee-work", call.getArgument(1, Runnable.class));
            return null;
        }).when(registry).forEachGroup(any(String.class), any(Runnable.class));
        var rule = new NotificationRuleConfig(); rule.setEnabled(true);
        when(registry.findRule(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX)).thenReturn(Optional.of(rule));
        when(mongo.exists(any(Query.class), eq(NotificationOutboxItem.class))).thenReturn(pending);
        var due = Instant.now().plusSeconds(120);
        if (pending) {
            @SuppressWarnings("unchecked") com.mongodb.client.MongoCollection<org.bson.Document> collection = org.mockito.Mockito.mock(com.mongodb.client.MongoCollection.class);
            @SuppressWarnings("unchecked") com.mongodb.client.AggregateIterable<org.bson.Document> aggregate = org.mockito.Mockito.mock(com.mongodb.client.AggregateIterable.class);
            when(mongo.getCollectionName(NotificationOutboxItem.class)).thenReturn("notificationOutbox");
            when(mongo.getCollection("notificationOutbox")).thenReturn(collection);
            when(collection.aggregate(any(List.class))).thenReturn(aggregate);
            when(aggregate.first()).thenReturn(new org.bson.Document("due", java.util.Date.from(due)), null);
        }
        Instant next = org.springframework.test.util.ReflectionTestUtils.invokeMethod(service, "nextOutboxWakeup");
        var query = ArgumentCaptor.forClass(Query.class);
        verify(mongo).exists(query.capture(), eq(NotificationOutboxItem.class));
        assertThat(query.getValue().getQueryObject()).containsEntry("baseGroupId", "myscoutee-work")
                .containsEntry("status", NotificationOutboxItem.STATUS_PENDING);
        if (pending) assertThat(next).isEqualTo(Instant.ofEpochMilli(due.toEpochMilli()));
        else {
            assertThat(next).isNull();
            verifyNoInteractions(authentication, policy);
            verify(mongo, never()).getCollection(any(String.class));
        }
    }

    @Test
    void inactiveFirebaseStillRecordsTheEnabledScheduledRuleWithoutTouchingPendingWork() {
        ConfigProperties configProperties = new ConfigProperties();
        configProperties.setFirebaseEnabled(false);
        NotificationOutboxRepository outboxRepository =
                org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        UsersRepository usersRepository = org.mockito.Mockito.mock(UsersRepository.class);
        ChatWebSocketSessionRegistry sessionRegistry =
                org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class);
        MongoTemplate mongoTemplate = org.mockito.Mockito.mock(MongoTemplate.class);
        when(mongoTemplate.exists(any(Query.class), eq(NotificationOutboxItem.class))).thenReturn(true);
        FirebasePushDelivery gateway =
                org.mockito.Mockito.mock(FirebasePushDelivery.class);
        NotificationRuleRegistryService registry =
                org.mockito.Mockito.mock(NotificationRuleRegistryService.class);
        @SuppressWarnings("unchecked")
        ObjectProvider<NotificationRuleRegistry> registryProvider =
                org.mockito.Mockito.mock(ObjectProvider.class);
        NotificationRuleConfig rule = new NotificationRuleConfig();
        rule.setRuleKey(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX);
        rule.setEnabled(true);
        when(registryProvider.getIfAvailable()).thenReturn(registry);
        org.mockito.Mockito.doAnswer(call -> { com.raxim.myscoutee.domain.platform.api.JobGroupContext.run(null, call.getArgument(1, Runnable.class)); return null; }).when(registry).forEachGroup(any(String.class), any(Runnable.class));
        when(registry.findRule(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX))
                .thenReturn(Optional.of(rule));
        when(registry.shouldRunScheduledRule(
                eq(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX),
                any(Instant.class)))
                .thenReturn(true);
        when(registry.beginScheduledRun(
                eq(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX),
                any(String.class),
                eq("notification-outbox"),
                any(Instant.class)))
                .thenReturn(rule);
        NotificationOutboxWorkerService service = new NotificationOutboxWorkerService(
                configProperties,
                outboxRepository,
                new AccountNotificationService<>(usersRepository, mongoTemplate),
                sessionRegistry,
                mongoTemplate,
                null,
                null,
                org.mockito.Mockito.mock(AdminTelemetryService.class),
                gateway,
                50,
                500,
                5,
                300_000L,
                60_000L,
                0,
                24,
                null);
        service.setNotificationRuleRegistryServiceProvider(registryProvider);

        service.processDueNotifications();

        ArgumentCaptor<Instant> beginAt = ArgumentCaptor.forClass(Instant.class);
        verify(registry).beginScheduledRun(
                eq(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX),
                any(String.class),
                eq("notification-outbox"),
                beginAt.capture());
        ArgumentCaptor<Instant> recordedAt = ArgumentCaptor.forClass(Instant.class);
        verify(registry).recordRun(
                eq(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX),
                eq(0),
                eq("completed"),
                eq("Processed pending notification outbox delivery decisions."),
                eq("notification-outbox"),
                recordedAt.capture());
        assertThat(recordedAt.getValue()).isEqualTo(beginAt.getValue());
        verify(registry, never()).adjustPendingCount(
                any(String.class),
                anyInt(),
                any(String.class));
        verifyNoInteractions(outboxRepository, usersRepository, gateway);
        verify(mongoTemplate).find(any(Query.class), eq(NotificationOutboxItem.class));
    }

    @Test
    void inactiveFirebaseDoesNothingUntilTheEnabledRuleIsDue() {
        NotificationRuleRegistryService registry =
                org.mockito.Mockito.mock(NotificationRuleRegistryService.class);
        @SuppressWarnings("unchecked")
        ObjectProvider<NotificationRuleRegistry> registryProvider =
                org.mockito.Mockito.mock(ObjectProvider.class);
        NotificationRuleConfig rule = new NotificationRuleConfig();
        rule.setRuleKey(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX);
        rule.setEnabled(true);
        when(registryProvider.getIfAvailable()).thenReturn(registry);
        org.mockito.Mockito.doAnswer(call -> { com.raxim.myscoutee.domain.platform.api.JobGroupContext.run(null, call.getArgument(1, Runnable.class)); return null; }).when(registry).forEachGroup(any(String.class), any(Runnable.class));
        when(registry.findRule(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX))
                .thenReturn(Optional.of(rule));
        NotificationOutboxWorkerService service = service(
                org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class));
        service.setNotificationRuleRegistryServiceProvider(registryProvider);

        MongoTemplate mongo = (MongoTemplate) org.springframework.test.util.ReflectionTestUtils.getField(service, "mongoTemplate");
        when(mongo.exists(any(Query.class), eq(NotificationOutboxItem.class))).thenReturn(true);

        service.processDueNotifications();

        verify(registry, never()).beginScheduledRun(
                any(String.class),
                any(String.class),
                any(String.class),
                any(Instant.class));
        verify(registry, never()).recordRun(
                any(String.class),
                anyInt(),
                any(String.class),
                any(String.class),
                any(String.class),
                any(Instant.class));
    }

    @Test
    void chatDeliverySuppressesForegroundUsersImmediatelyBeforeDeviceLookup() {
        ChatWebSocketSessionRegistry sessionRegistry = org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class);
        when(sessionRegistry.isUserConnected("chat-1", "connected-viewer")).thenReturn(true);
        NotificationOutboxWorkerService service = service(sessionRegistry);
        NotificationOutboxItem item = item("chat-message", List.of(
                "connected-viewer",
                "offline-viewer"));
        item.setEntityType("chat");
        item.setEntityId("chat-1");
        item.setPayload(Map.of("chatId", "chat-1"));

        List<String> recipients = service.deliveryRecipientUserIds(item);

        assertThat(recipients).containsExactly("offline-viewer");
        verify(sessionRegistry).isUserConnected("chat-1", "connected-viewer");
        verify(sessionRegistry).isUserConnected("chat-1", "offline-viewer");
    }

    @Test
    void savedDeliveryNeverFallsBackToRegistrationsAddedAfterEnqueue() {
        var sockets = org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class);
        var worker = service(sockets);
        var item = item("chat-message", List.of("later"));
        item.setFirebaseDeliveryRequested(true);
        assertThat(worker.deliveryRecipientUserIds(item)).isEmpty();
        item.setFirebaseDevices(Map.of("empty", Map.of(), "owner", Map.of("phone", "saved")));
        assertThat(worker.deliveryRecipientUserIds(item)).containsExactly("owner");
        item.setFirebaseDeliveryRequested(null);
        assertThat(worker.deliveryRecipientUserIds(item)).containsExactly("later");
        item.setPayload(Map.of("chatId", "room"));
        when(sockets.isUserConnected("room", "later")).thenReturn(true);
        assertThat(worker.deliveryRecipientUserIds(item)).isEmpty();
        verify(sockets).isUserConnected("room", "later");
        assertThat(worker.deliveryRecipientUserIds(null)).isEmpty();
    }

    @Test
    void nonChatDeliveryKeepsItsAudienceUnchanged() {
        ChatWebSocketSessionRegistry sessionRegistry = org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class);
        NotificationOutboxWorkerService service = service(sessionRegistry);
        NotificationOutboxItem item = item("event-invite", List.of("viewer-1", "viewer-2"));
        item.setEntityType("event");
        item.setEntityId("event-1");

        List<String> recipients = service.deliveryRecipientUserIds(item);

        assertThat(recipients).containsExactly("viewer-1", "viewer-2");
        verifyNoInteractions(sessionRegistry);
    }

    @Test
    void workerLooksUpDevicesOnlyForChatUsersNotConnectedAtDeliveryTime() {
        ConfigProperties configProperties = new ConfigProperties();
        configProperties.setFirebaseEnabled(true);
        NotificationOutboxRepository outboxRepository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        UsersRepository usersRepository = org.mockito.Mockito.mock(UsersRepository.class);
        ChatWebSocketSessionRegistry sessionRegistry = org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class);
        MongoTemplate mongoTemplate = org.mockito.Mockito.mock(MongoTemplate.class);
        NotificationOutboxItem item = item(
                "chat-message",
                List.of("connected-viewer", "offline-viewer"));
        item.setId("outbox-1");
        item.setStatus(NotificationOutboxItem.STATUS_PENDING);
        item.setDeliveryStrategy("direct");
        item.setEntityId("chat-1");
        when(sessionRegistry.isUserConnected("chat-1", "connected-viewer")).thenReturn(true);
        when(mongoTemplate.find(any(Query.class), eq(NotificationOutboxItem.class))).thenReturn(List.of(item));
        when(mongoTemplate.exists(any(Query.class), eq(NotificationOutboxItem.class))).thenReturn(true);
        when(mongoTemplate.updateFirst(
                any(Query.class),
                any(Update.class),
                eq(NotificationOutboxItem.class))).thenReturn(UpdateResult.acknowledged(1L, 1L, null));
        when(mongoTemplate.findAndModify(any(Query.class), any(Update.class),
                any(org.springframework.data.mongodb.core.FindAndModifyOptions.class), eq(NotificationOutboxItem.class)))
                .thenReturn(item);
        when(usersRepository.findByUserIdIn(List.of("offline-viewer"))).thenReturn(List.of());
        NotificationOutboxWorkerService service = new NotificationOutboxWorkerService(
                configProperties,
                outboxRepository,
                new AccountNotificationService<>(usersRepository, mongoTemplate),
                sessionRegistry,
                mongoTemplate,
                null,
                null,
                org.mockito.Mockito.mock(AdminTelemetryService.class),
                org.mockito.Mockito.mock(FirebasePushDelivery.class),
                50,
                500,
                5,
                300_000L,
                60_000L,
                0,
                24,
                null);

        var registry = org.mockito.Mockito.mock(NotificationRuleRegistryService.class);
        org.mockito.Mockito.doAnswer(call -> { com.raxim.myscoutee.domain.platform.api.JobGroupContext.run(null, call.getArgument(1, Runnable.class)); return null; }).when(registry).forEachGroup(any(String.class), any(Runnable.class));
        @SuppressWarnings("unchecked") ObjectProvider<NotificationRuleRegistry> provider = org.mockito.Mockito.mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(registry);
        service.setNotificationRuleRegistryServiceProvider(provider);
        service.processDueNotifications();

        verify(usersRepository).findByUserIdIn(List.of("offline-viewer"));
    }

    @Test
    void legacyRecordsUseTheirSnapshottedDeploymentBrand() {
        NotificationOutboxWorkerService service = service(
                org.mockito.Mockito.mock(
                        ChatWebSocketSessionRegistry.class));
        NotificationOutboxItem item = item(
                "scheduled-template",
                List.of("viewer-1"));
        item.setIconUrl("/assets/logo/heart.webp");
        item.setBadgeUrl("/assets/logo/heart.webp");
        item.setPayload(Map.of(
                "productName", "Community Hub",
                "productLogoUrl", "/api/assets/community.webp",
                "productBrandingRevision", "12"));

        Map<String, String> payload = service.payloadFor(item);

        assertThat(payload)
                .containsEntry("title", "Community Hub")
                .containsEntry("icon", "/api/assets/community.webp")
                .containsEntry("badge", "/api/assets/community.webp");
    }

    @Test
    void topicUsesSavedBrandWithoutChangingTheStoredPayload() {
        var service = service(org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class));
        var item = item("chat-message", List.of());
        var saved = Map.of("product_name", " Community ", "product_logo_url", "/brand.png",
                "badge", "assets/logo/heart.png", "icon", "/assets/logo/heart.webp", "custom", "kept");
        item.setPayload(saved);
        var message = service.buildTopicMessage(item, "updates");
        assertThat(item.getPayload()).isEqualTo(saved);
        assertThat(message.data()).containsEntry("custom", "kept");
        var web = message.webPush();
        assertThat(web.title()).isEqualTo("Community");
        assertThat(web.body()).isEqualTo("You have a new notification.");
        assertThat(web.tag()).isEqualTo("chat-message");
        assertThat(web.urgency()).isEqualTo("high");
        assertThat(web.link()).isEqualTo("/game");
        assertThat(web.icon()).isEqualTo("/brand.png");
        assertThat(web.badge()).isEqualTo("/brand.png");
        assertThat(web.timestampMillis()).isPositive();
        item.setTitle("News");
        item.setClickUrl("/news");
        item.setIconUrl("/article.webp");
        item.setBody("Message");
        for (String type : List.of("news", "invite", "asset-review")) {
            item.setNotificationType(type);
            web = service.buildTopicMessage(item, "updates").webPush();
            assertThat(web.urgency()).isEqualTo(type.equals("news") ? "normal" : "high");
            assertThat(web.title()).isEqualTo("News");
            assertThat(web.body()).isEqualTo("Message");
            assertThat(web.icon()).isEqualTo("/article.webp");
            assertThat(web.link()).isEqualTo("/news");
        }
    }

    @Test
    void emptySavedLogoDoesNotReappearInAnExistingPushPayload() {
        var service = service(org.mockito.Mockito.mock(ChatWebSocketSessionRegistry.class));
        var item = item("chat-message", List.of("viewer-1"));
        item.setPayload(Map.of("productName", "Configured", "productLogoUrl", "",
                "productBrandingRevision", "9", "icon", "/assets/logo/heart.webp",
                "badge", "/assets/logo/heart.webp"));
        assertThat(service.payloadFor(item)).doesNotContainKeys("icon", "badge");
        item.setIconUrl("/media/sender.webp");
        assertThat(service.payloadFor(item)).containsEntry("icon", "/media/sender.webp")
                .doesNotContainKey("badge");
    }

    private NotificationOutboxWorkerService service(ChatWebSocketSessionRegistry sessionRegistry) {
        return new NotificationOutboxWorkerService(
                new ConfigProperties(),
                org.mockito.Mockito.mock(NotificationOutboxRepository.class),
                org.mockito.Mockito.mock(AccountNotifications.class),
                sessionRegistry,
                org.mockito.Mockito.mock(MongoTemplate.class),
                null,
                null,
                org.mockito.Mockito.mock(AdminTelemetryService.class),
                org.mockito.Mockito.mock(FirebasePushDelivery.class),
                50,
                500,
                5,
                300_000L,
                60_000L,
                0,
                24,
                null);
    }

    private NotificationOutboxItem item(String type, List<String> recipientUserIds) {
        NotificationOutboxItem item = new NotificationOutboxItem();
        item.setNotificationType(type);
        item.setRecipientUserIds(recipientUserIds);
        return item;
    }
}
