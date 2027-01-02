package com.raxim.myscoutee.domain.notifications.service;

import com.raxim.myscoutee.domain.platform.api.FirebasePushDelivery;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.common.config.mongo.ScheduledMongoSessionRunner;
import com.raxim.myscoutee.domain.platform.api.JobGroupContext;
import com.raxim.myscoutee.domain.platform.api.NotificationPolicy;
import org.springframework.data.mongodb.core.FindAndModifyOptions;
import org.bson.Document;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.StreamOperations;
import org.springframework.data.redis.connection.stream.MapRecord;
import org.springframework.data.redis.connection.stream.RecordId;
import org.springframework.data.redis.connection.stream.StreamReadOptions;
import org.springframework.data.redis.connection.stream.StreamOffset;
import com.raxim.myscoutee.common.config.mongo.MongoChangeStreamService;
import com.raxim.myscoutee.common.redis.RedisStreamRetentionService;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.List;
import java.util.Set;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications.Device;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications.Recipient;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications.TokenCleanup;
import com.raxim.myscoutee.domain.platform.api.FirebasePushDelivery.FirebaseBatchSendResult;
import com.raxim.myscoutee.domain.platform.api.FirebasePushDelivery.FirebaseTokenSendResult;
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
            when(aggregate.first()).thenReturn(new Document("due", java.util.Date.from(due))).thenReturn(null);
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

    private static final String RULE = NotificationRuleRegistry.RULE_NOTIFICATION_OUTBOX;

    private static final class Queue {
        final MongoTemplate mongo = mock(MongoTemplate.class);
        final NotificationRuleRegistry registry = mock(NotificationRuleRegistry.class);
        final AccountNotifications accounts = mock(AccountNotifications.class);
        final AdminTelemetryService telemetry = mock(AdminTelemetryService.class);
        final NotificationPolicy policy = mock(NotificationPolicy.class);
        final FirebasePushDelivery gateway = mock(FirebasePushDelivery.class);
        final NotificationRuleConfig rule = new NotificationRuleConfig();
        final ConfigProperties config = new ConfigProperties();
        final NotificationOutboxWorkerService worker;
        final AtomicInteger active = new AtomicInteger();
        final StringRedisTemplate redis = mock(StringRedisTemplate.class);
        final RedisStreamRetentionService retention = mock(RedisStreamRetentionService.class);
        final StreamOperations<String, Object, Object> stream;
        final ObjectProvider<NotificationRuleRegistry> provider;

        @SuppressWarnings("unchecked")
        Queue() {
            ObjectProvider<StringRedisTemplate> client = mock(ObjectProvider.class);
            when(client.getIfAvailable()).thenReturn(redis);
            stream = mock(StreamOperations.class);
            when(redis.opsForStream()).thenReturn(stream);
            worker = new NotificationOutboxWorkerService(config, null, accounts,
                    mock(ChatWebSocketSessionRegistry.class), mongo, client, policy, telemetry, gateway,
                    50, 500, 5, 300000L, 60000L, -1, 25, retention);
            provider = mock(ObjectProvider.class);
            when(provider.getIfAvailable()).thenReturn(registry);
            worker.setNotificationRuleRegistryServiceProvider(provider);
            doAnswer(call -> {
                JobGroupContext.run("work", call.getArgument(1, Runnable.class));
                return null;
            }).when(registry).forEachGroup(eq(RULE), any(Runnable.class));
            rule.setEnabled(true);
            when(registry.findRule(RULE)).thenReturn(Optional.of(rule));
            when(registry.shouldRunScheduledRule(eq(RULE), any())).thenReturn(true);
            when(registry.beginScheduledRun(eq(RULE), any(), any(), any())).thenReturn(rule);
            when(mongo.exists(any(Query.class), eq(NotificationOutboxItem.class))).thenReturn(true);
            when(policy.notificationMaxWorkers(1)).thenReturn(2);
            when(policy.notificationMaxRetries(5)).thenReturn(2);
            when(policy.notificationInitialBackoff(any())).thenReturn(Duration.ofSeconds(3));
        }

        NotificationOutboxItem row(String id, boolean push) {
            var row = new NotificationOutboxItem();
            row.setId(id);
            row.setBaseGroupId("work");
            row.setFirebaseDeliveryRequested(push);
            row.setPendingCounterTracked(true);
            row.setDeliveryStrategy("topic");
            row.setTopicName("news");
            row.setPayload(Map.of());
            row.setNotificationType("news");
            row.setLockedUntil("held");
            return row;
        }

        NotificationOutboxItem multicast(String... addresses) {
            var row = row("notice", true);
            row.setDeliveryStrategy("multicast");
            var plan = new java.util.LinkedHashMap<String, String>();
            var devices = new java.util.ArrayList<Device>();
            for (String token : addresses) {
                String id = "d" + devices.size();
                plan.put(id, NotificationOutbox.sha256(token));
                devices.add(new Device(id, token, true));
            }
            row.setFirebaseDevices(Map.of("owner", plan));
            when(accounts.recipients(List.of("owner")))
                    .thenReturn(List.of(new Recipient("owner", null, null, true, devices)));
            due(row);
            return row;
        }

        Document completion() {
            var update = ArgumentCaptor.forClass(Update.class);
            verify(mongo, org.mockito.Mockito.atLeastOnce()).updateFirst(any(Query.class), update.capture(), eq(NotificationOutboxItem.class));
            return update.getValue().getUpdateObject().get("$set", Document.class);
        }

        void due(NotificationOutboxItem... rows) {
            when(mongo.find(any(Query.class), eq(NotificationOutboxItem.class))).thenReturn(List.of(rows));
            when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                    eq(NotificationOutboxItem.class))).thenAnswer(call -> {
                String id = call.getArgument(0, Query.class).getQueryObject().getString("_id");
                if ("lost".equals(id)) return null;
                if ("error".equals(id)) throw new IllegalStateException("private storage details");
                assertThat(active.incrementAndGet()).isLessThanOrEqualTo(2);
                return java.util.Arrays.stream(rows).filter(r -> id.equals(r.getId())).findFirst().orElseThrow();
            });
            when(mongo.updateFirst(any(Query.class), any(Update.class), eq(NotificationOutboxItem.class)))
                    .thenAnswer(call -> {
                        active.decrementAndGet();
                        return UpdateResult.acknowledged(1, 1L, null);
                    });
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void redisProgressAdvancesOnlyAfterAdmissionAndDelivery() {
        var q = new Queue();
        var key = JobGroupContext.call("work", NotificationOutbox::wakeupStreamKey);
        MapRecord<String, Object, Object> record = MapRecord.create(key, Map.<Object, Object>of("kind", "work"))
                .withId(RecordId.of("42-0"));
        var offsets = new java.util.ArrayList<String>();
        when(q.stream.read(any(StreamReadOptions.class), any(StreamOffset[].class))).thenAnswer(call -> {
            StreamOffset<String> offset = call.getArgument(1);
            assertThat(offset.getKey()).isEqualTo(key);
            offsets.add(offset.getOffset().getOffset());
            return List.of(record);
        });
        q.rule.setEnabled(false);
        q.worker.processRedisWakeups();
        verifyNoInteractions(q.stream);
        q.rule.setEnabled(true);
        when(q.registry.beginQueuedRun(eq(RULE), any(), eq(RULE), any())).thenReturn(null, q.rule);
        when(q.mongo.find(any(Query.class), eq(NotificationOutboxItem.class)))
                .thenThrow(new IllegalStateException("private details")).thenReturn(List.of());
        q.worker.processRedisWakeups();
        q.worker.processRedisWakeups();
        verifyNoInteractions(q.retention);
        verify(q.registry).recordRun(eq(RULE), eq(0), eq("failed"), eq("Notification outbox delivery failed."), eq(RULE), any());
        q.worker.processRedisWakeups();
        verify(q.registry).recordRun(eq(RULE), eq(0), eq("completed"), any(), eq(RULE), any());
        verify(q.retention).deleteRecords(q.redis, key, List.of("42-0"));
        when(q.registry.findRule(RULE)).thenReturn(Optional.empty());
        q.worker.processRedisWakeups();
        assertThat(offsets).containsExactly("0-0", "0-0", "0-0", "42-0");
    }

    @Test
    @SuppressWarnings("unchecked")
    void redisSkipsEmptyUnavailableAndUnconfiguredClients() {
        service(null).processRedisWakeups();
        var q = new Queue();
        var runner = mock(ScheduledMongoSessionRunner.class);
        q.worker.setScheduledMongoSessionRunner(runner);
        doAnswer(call -> {
            call.getArgument(0, Runnable.class).run();
            return null;
        }).when(runner).runAcrossConfiguredDatabases(any(Runnable.class));
        when(q.stream.read(any(StreamReadOptions.class), any(StreamOffset[].class)))
                .thenReturn(null).thenReturn(List.of()).thenThrow(new IllegalStateException("offline"));
        for (int i = 0; i < 3; i++) q.worker.processRedisWakeups();
        when(q.provider.getIfAvailable()).thenReturn(null);
        q.worker.processRedisWakeups();
        verify(q.stream, times(3)).read(any(StreamReadOptions.class), any(StreamOffset[].class));
        verifyNoInteractions(q.mongo, q.retention);
        verify(q.registry, never()).recordRun(any(), anyInt(), any(), any(), any(), any());
    }

    @Test
    @SuppressWarnings("unchecked")
    void listenerIgnoresMissingAndDisabledRulesAndBusyScheduledRuns() {
        var changes = mock(MongoChangeStreamService.class);
        var capture = ArgumentCaptor.forClass(java.util.function.Supplier.class);
        var noRegistry = service(null);
        noRegistry.watchOutbox(changes);
        verify(changes).watch(eq(RULE), any(), any(), capture.capture());
        assertThat(capture.getValue().get()).isNull();
        var q = new Queue();
        q.worker.watchOutbox(changes);
        verify(changes, times(2)).watch(eq(RULE), any(), any(), capture.capture());
        var action = capture.getValue();
        when(q.mongo.exists(any(Query.class), eq(NotificationOutboxItem.class))).thenReturn(false);
        when(q.registry.findRule(RULE)).thenReturn(Optional.empty()).thenReturn(Optional.of(q.rule));
        assertThat(action.get()).isNull();
        q.rule.setEnabled(false);
        assertThat(action.get()).isNull();
        q.rule.setEnabled(true);
        assertThat(action.get()).isNull();
        when(q.mongo.exists(any(Query.class), eq(NotificationOutboxItem.class))).thenReturn(true);
        when(q.registry.beginScheduledRun(eq(RULE), any(), any(), any())).thenReturn(null);
        q.worker.processDueNotifications();
        verify(q.mongo, never()).find(any(Query.class), eq(NotificationOutboxItem.class));
        verifyNoInteractions(q.policy);
    }

    @Test
    @SuppressWarnings("unchecked")
    void nextWakeupComparesBothQueuesAndDefersOnlyPushToOpening() {
        var q = new Queue();
        com.mongodb.client.MongoCollection<Document> collection = mock(com.mongodb.client.MongoCollection.class);
        com.mongodb.client.AggregateIterable<Document> results = mock(com.mongodb.client.AggregateIterable.class);
        when(q.mongo.getCollectionName(NotificationOutboxItem.class)).thenReturn("notificationOutbox");
        when(q.mongo.getCollection("notificationOutbox")).thenReturn(collection);
        when(collection.aggregate(any(List.class))).thenReturn(results);
        var now = Instant.now();
        var later = new Document("due", java.util.Date.from(now.plusSeconds(172800)));
        var earlier = new Document("due", java.util.Date.from(now.plusSeconds(3600)));
        var ready = new Document("due", new java.util.Date(0));
        when(results.first()).thenReturn(later, earlier, ready, later, later, ready, earlier, later);
        q.config.setFirebaseEnabled(true);
        var next = (Instant) ReflectionTestUtils.invokeMethod(q.worker, "nextOutboxWakeup");
        assertThat(next).isEqualTo(earlier.getDate("due").toInstant());

        int start = (ZonedDateTime.now().getHour() + 8) % 24;
        when(q.policy.notificationWindowStartHour(0)).thenReturn(start);
        when(q.policy.notificationWindowEndHour(24)).thenReturn((start + 1) % 24);
        q.config.setFirebaseEnabled(false);
        next = ReflectionTestUtils.invokeMethod(q.worker, "nextOutboxWakeup");
        assertThat(next).isBetween(now.plusSeconds(5), Instant.now().plusSeconds(5));
        next = ReflectionTestUtils.invokeMethod(q.worker, "nextOutboxWakeup");
        assertThat(next).isEqualTo(NotificationOutboxWorkerService.nextOpening(
                ZonedDateTime.now(), start, (start + 1) % 24));
        next = ReflectionTestUtils.invokeMethod(q.worker, "nextOutboxWakeup");
        assertThat(next).isEqualTo(earlier.getDate("due").toInstant());

        q.due(q.row("push", true), q.row("", false), q.row("inbox", false));
        q.worker.processDueNotifications();
        var query = ArgumentCaptor.forClass(Query.class);
        verify(q.mongo).find(query.capture(), eq(NotificationOutboxItem.class));
        assertThat(query.getValue().getQueryObject()).containsEntry("firebaseDeliveryRequested", false);
        assertThat(q.completion()).containsEntry("status", "sent");
        verifyNoInteractions(q.gateway);
    }

    @Test
    void optionalRegistryCanDisappearBetweenGroupEnumerationAndPolling() {
        var q = new Queue();
        when(q.provider.getIfAvailable()).thenReturn(q.registry).thenReturn(null);
        when(q.policy.notificationOutboxPollDelayMs(60000L)).thenReturn(60000L);
        q.worker.processDueNotifications();
        verify(q.registry, never()).refreshOutboxPendingCount();
        verify(q.registry, never()).findRule(any());
        verify(q.policy).notificationOutboxPollDelayMs(60000L);
        verify(q.mongo).find(any(Query.class), eq(NotificationOutboxItem.class));
        verifyNoInteractions(q.gateway);
    }

    @Test
    void fallbackPollHonorsConfiguredDelayWithoutRecordingAnUnconfiguredRun() {
        var q = new Queue();
        when(q.registry.findRule(RULE)).thenReturn(Optional.empty());
        when(q.policy.notificationOutboxPollDelayMs(60000L)).thenReturn(60000L);
        q.due(q.row("error", false));
        assertThatThrownBy(q.worker::processDueNotifications).hasMessage("private storage details");
        q.worker.processDueNotifications();
        verify(q.mongo).find(any(Query.class), eq(NotificationOutboxItem.class));
        verify(q.registry, never()).recordRun(any(), anyInt(), any(), any(), any(), any());
        ReflectionTestUtils.setField(q.worker, "lastScheduledPollAt", Instant.now().minusSeconds(61));
        assertThatThrownBy(q.worker::processDueNotifications).hasMessage("private storage details");
    }

    @Test
    void legacyAndMalformedDeliveryDataCannotSelectAnEmptyAddress() {
        var q = new Queue();
        var row = q.row("legacy", true);
        row.setDeliveryStrategy("direct");
        row.setFirebaseDeliveryRequested(null);
        row.setNotificationType("chat-message");
        row.setRecipientUserIds(List.of());
        ReflectionTestUtils.setField(row, "payload", null);
        assertThat(service(null).deliveryRecipientUserIds(row)).isEmpty();
        assertThat(q.worker.deliveryRecipientUserIds(row)).isEmpty();
        assertThat(q.worker.payloadFor(row)).containsEntry("type", "chat-message");
        row.setRecipientUserIds(List.of("owner"));
        q.config.setFirebaseEnabled(true);
        q.due(row);
        when(q.accounts.recipients(List.of("owner"))).thenReturn(List.of(
                new Recipient(" ", null, null, true, List.of(new Device("d", "unknown", true))),
                new Recipient("owner", null, null, true, List.of(new Device("d", " ", true)))));
        q.worker.processDueNotifications();
        when(q.accounts.recipients(List.of("owner"))).thenReturn(null);
        q.worker.processDueNotifications();
        verifyNoInteractions(q.gateway);
        assertThat(q.completion()).containsEntry("status", "sent").containsEntry("tokenSuccessCount", 0);
        var plan = new java.util.HashMap<String, Map<String, String>>();
        plan.put("owner", null);
        row.setFirebaseDeliveryRequested(true);
        row.setFirebaseDevices(plan);
        assertThat(q.worker.deliveryRecipientUserIds(row)).isEmpty();
    }

    @Test
    void expiredOrUntrackedCompletionsLeaveTheQueueMetricAlone() {
        for (boolean push : List.of(false, true)) {
            for (boolean tracked : List.of(false, true)) {
                var q = new Queue();
                var row = q.row("work", push);
                row.setRetryCount(1);
                row.setPendingCounterTracked(tracked);
                q.due(row);
                if (push) org.mockito.Mockito.doThrow(new IllegalStateException()).when(q.gateway).send(any());
                if (tracked) org.mockito.Mockito.doReturn(UpdateResult.acknowledged(0, 0L, null)).when(q.mongo)
                        .updateFirst(any(Query.class), any(Update.class), eq(NotificationOutboxItem.class));
                q.worker.processDueNotifications();
                assertThat(q.completion()).containsEntry("status", push ? "failed" : "sent");
                verify(q.registry).refreshOutboxPendingCount();
            }
        }
    }

    @Test
    void parallelClaimsWaitForCapacityAndKeepDemoAndGroupScope() {
        var q = new Queue();
        q.due(q.row("one", true), q.row("two", true), q.row("lost", true), q.row("three", true));
        var both = new CountDownLatch(2);
        doAnswer(call -> {
            assertThat(MongoSessionModeContext.currentMode()).isEqualTo(MongoSessionMode.DEMO);
            assertThat(JobGroupContext.groupId()).isEqualTo("work");
            both.countDown();
            assertThat(both.await(5, TimeUnit.SECONDS)).isTrue();
            return null;
        }).when(q.gateway).send(any());
        var runner = mock(ScheduledMongoSessionRunner.class);
        q.worker.setScheduledMongoSessionRunner(runner);
        doAnswer(call -> {
            var previous = MongoSessionModeContext.currentMode();
            try {
                MongoSessionModeContext.set(MongoSessionMode.DEMO);
                call.getArgument(0, Runnable.class).run();
            } finally { MongoSessionModeContext.set(previous); }
            return null;
        }).when(runner).runAcrossConfiguredDatabases(any(Runnable.class));
        q.worker.processDueNotifications();
        assertThat(q.active).hasValue(0);
        verify(q.gateway, times(3)).send(any());
        verify(q.registry).recordRun(eq(RULE), eq(3), eq("completed"), any(), eq(RULE), any());
        assertThat(JobGroupContext.isActive()).isFalse();
    }

    @Test
    void failedClaimDrainsEarlierWorkAndStopsNewClaimsWithoutPersistingStorageDetails() {
        var q = new Queue();
        q.due(q.row("one", false), q.row("error", false), q.row("never", false));
        assertThatThrownBy(q.worker::processDueNotifications).hasMessage("private storage details");
        verify(q.mongo, times(2)).findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                eq(NotificationOutboxItem.class));
        assertThat(q.active).hasValue(0);
        verify(q.registry).recordRun(eq(RULE), eq(0), eq("failed"), eq("Notification outbox delivery failed."), eq(RULE), any());
    }

    @Test
    void firebaseOnlyRemovesConfirmedInvalidAddressesAndCountsChangedUsers() {
        var q = new Queue();
        q.multicast("ios:ok", "ios:gone", "ios:invalid", "ios:other", "ios:ok");
        var tokens = List.of("ios:ok", "ios:gone", "ios:invalid", "ios:other");
        when(q.gateway.sendMulticast(any(), eq(tokens))).thenReturn(new FirebaseBatchSendResult(1, 3, List.of(
                FirebaseTokenSendResult.success(), new FirebaseTokenSendResult(false, "UNREGISTERED"),
                new FirebaseTokenSendResult(false, "INVALID_ARGUMENT"), new FirebaseTokenSendResult(false, "OTHER"))));
        when(q.accounts.removeInvalidPushTokens(List.of("owner"), Set.of("ios:gone", "ios:invalid")))
                .thenReturn(new TokenCleanup(2, 1));
        q.worker.processDueNotifications();
        verify(q.telemetry).record("notification.tokens.removed", "notifications", "", "system", 2L, Map.of("users", "1"));
        assertThat(q.completion()).containsEntry("status", "sent").containsEntry("tokenSuccessCount", 1)
                .containsEntry("tokenFailureCount", 3);
    }

    @Test
    void huaweiRestoresTheProviderPrefixForCleanupAndSkipsTelemetryWhenTokenChanged() {
        var q = new Queue();
        q.multicast("hms:gone");
        var huawei = mock(HuaweiPushDelivery.class);
        when(huawei.send(eq(List.of("gone")), any(), any())).thenReturn(Set.of("gone"));
        q.worker.setHuaweiPushDelivery(huawei);
        when(q.accounts.removeInvalidPushTokens(List.of("owner"), Set.of("hms:gone"))).thenReturn(new TokenCleanup(0, 0));
        q.worker.processDueNotifications();
        verify(q.accounts).removeInvalidPushTokens(List.of("owner"), Set.of("hms:gone"));
        verifyNoInteractions(q.telemetry, q.gateway);
        assertThat(q.completion()).containsEntry("tokenFailureCount", 1);
    }

    @Test
    void lostCheckpointLeaseStopsCleanupAndOtherProviders() {
        var q = new Queue();
        q.multicast("invalid", "hms:later");
        when(q.gateway.sendMulticast(any(), eq(List.of("invalid")))).thenReturn(new FirebaseBatchSendResult(0, 1,
                List.of(new FirebaseTokenSendResult(false, "UNREGISTERED"))));
        var huawei = mock(HuaweiPushDelivery.class);
        q.worker.setHuaweiPushDelivery(huawei);
        org.mockito.Mockito.doReturn(UpdateResult.acknowledged(0, 0L, null)).when(q.mongo)
                .updateFirst(any(Query.class), any(Update.class), eq(NotificationOutboxItem.class));
        q.worker.processDueNotifications();
        verify(q.accounts, never()).removeInvalidPushTokens(any(), any());
        verifyNoInteractions(huawei);
        assertThat(q.completion()).containsEntry("status", "pending");
    }

    @Test
    void missingProgressOrUnconfirmedRepliesCannotBeTreatedAsSuccess() {
        for (Document checkpoint : java.util.Arrays.asList(null, new Document())) {
            var q = new Queue();
            var row = q.multicast("one");
            row.setTokenSuccessCount(1);
            when(q.mongo.getCollectionName(NotificationOutboxItem.class)).thenReturn("notificationOutbox");
            when(q.mongo.findOne(any(Query.class), eq(Document.class), eq("notificationOutbox"))).thenReturn(checkpoint);
            q.worker.processDueNotifications();
            verifyNoInteractions(q.gateway);
            assertThat(q.completion()).containsEntry("status", "pending");
        }
        var q = new Queue();
        var row = q.multicast("one");
        row.setDeliveryStrategy("topic");
        row.setTopicName(" ");
        when(q.gateway.sendMulticast(any(), any())).thenReturn(new FirebaseBatchSendResult(0, 1,
                List.of(new FirebaseTokenSendResult(false, null))));
        q.worker.processDueNotifications();
        verify(q.gateway).sendMulticast(any(), eq(List.of("one")));
        verify(q.accounts, never()).removeInvalidPushTokens(any(), any());
        assertThat(q.completion()).containsEntry("status", "pending");
    }

    @Test
    void interruptedProviderStopsTheRemainingGroups() {
        var q = new Queue();
        q.multicast("one", "hms:next");
        var huawei = mock(HuaweiPushDelivery.class);
        q.worker.setHuaweiPushDelivery(huawei);
        when(q.gateway.sendMulticast(any(), any())).thenAnswer(call -> {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted");
        });
        try {
            q.worker.processDueNotifications();
            assertThat(Thread.currentThread().isInterrupted()).isTrue();
        } finally { Thread.interrupted(); }
        verifyNoInteractions(huawei);
        assertThat(q.completion()).containsEntry("status", "pending");
    }

    @Test
    void completionWriteFailureIsNotRetriedAsAProviderFailure() {
        var q = new Queue();
        q.due(q.row("one", true));
        org.mockito.Mockito.doThrow(new IllegalStateException("write failed")).when(q.mongo)
                .updateFirst(any(Query.class), any(Update.class), eq(NotificationOutboxItem.class));
        assertThatThrownBy(q.worker::processDueNotifications).hasRootCauseMessage("write failed");
        verify(q.gateway).send(any());
        verify(q.mongo).updateFirst(any(Query.class), any(Update.class), eq(NotificationOutboxItem.class));
        verify(q.registry).recordRun(eq(RULE), eq(0), eq("failed"), any(), eq(RULE), any());
    }

    @Test
    void retryBackoffAndExhaustionKeepProviderDetailsOutOfStorage() {
        var q = new Queue();
        var last = q.row("last", true);
        last.setRetryCount(1);
        q.due(q.row("first", true), last);
        org.mockito.Mockito.doThrow(new IllegalArgumentException("private token")).when(q.gateway).send(any());
        org.mockito.Mockito.doThrow(new IllegalStateException()).when(q.registry).refreshOutboxPendingCount();
        q.worker.processDueNotifications();
        var changes = ArgumentCaptor.forClass(Update.class);
        verify(q.mongo, times(2)).updateFirst(any(Query.class), changes.capture(), eq(NotificationOutboxItem.class));
        var values = changes.getAllValues().stream().map(u -> u.getUpdateObject().get("$set", Document.class)).toList();
        assertThat(values).allSatisfy(v -> assertThat(v.getString("lastError")).isEqualTo("Push delivery failed."));
        assertThat(values).anySatisfy(v -> {
            assertThat(v).containsEntry("status", "pending").containsEntry("pendingCounterTracked", true);
            assertThat(Instant.parse(v.getString("nextRetryAt"))).isEqualTo(Instant.parse(v.getString("updatedDate")).plusSeconds(3));
        }).anySatisfy(v -> assertThat(v).containsEntry("status", "failed").containsEntry("pendingCounterTracked", false)
                .containsEntry("nextRetryAt", null));
        verify(q.registry, times(2)).refreshOutboxPendingCount();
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
