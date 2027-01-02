package com.raxim.myscoutee.domain.notifications.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import com.raxim.myscoutee.domain.accounts.api.AccountNotifications;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications.Device;
import com.raxim.myscoutee.domain.platform.api.AuthenticationMode;
import com.raxim.myscoutee.domain.platform.api.JobGroupContext;
import com.raxim.myscoutee.domain.chat.api.ChatPresence;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications.Recipient;

import org.bson.Document;
import org.springframework.data.mongodb.core.FindAndModifyOptions;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.aggregation.Aggregation;
import org.springframework.data.mongodb.core.aggregation.AggregationUpdate;
import org.springframework.data.mongodb.core.query.Query;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.ObjectProvider;

import com.raxim.myscoutee.domain.notifications.document.NotificationOutboxItem;
import com.raxim.myscoutee.domain.notifications.repository.NotificationOutboxRepository;
import com.raxim.myscoutee.common.config.PlatformParametersService;
import com.raxim.myscoutee.domain.notifications.api.NotificationDelivery.NotificationIntent;
import com.raxim.myscoutee.domain.platform.service.DeploymentBrandingResolver;
import com.raxim.myscoutee.domain.platform.api.DeploymentBranding.ResolvedDeploymentBranding;

@org.junit.jupiter.api.Tag("standard")
class NotificationOutboxServiceTest {
    private static NotificationIntent topicIntent(String type, String scope, List<String> ids, Map<String, String> payload) {
        return new NotificationIntent(type, null, null, scope, ids, "Title", "Body", "/game",
                null, null, null, payload, "a");
    }

    @Test
    void targetedDeliveryNeverBroadcastsWhenAllRecipientsAreBlocked() {
        var repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        var accounts = org.mockito.Mockito.mock(AccountNotifications.class);
        var service = new NotificationOutboxService(repository);
        service.configureDelivery(null, accounts, null);
        var sender = new Recipient("a", "", "", false, List.of(), List.of(" b "));
        var blocked = new Recipient("b", "", "", false, List.of());
        var blocking = new Recipient("c", "", "", false, List.of(), List.of("a"));
        when(accounts.recipients(List.of("b", "c", "a"))).thenReturn(List.of(sender, blocked, blocking));
        var request = topicIntent("news", "topic:news", List.of(" b ", "c", "b"), Map.of());
        assertThat(service.enqueue(request)).isEmpty();
        assertThat(service.enqueue(topicIntent(" ", "", List.of("b"), Map.of()))).isEmpty();
        assertThat(service.enqueueOnce("op", topicIntent("", "", List.of("b"), Map.of()))).isEmpty();
        org.mockito.Mockito.verifyNoInteractions(repository);
        assertThat(service.enqueueOnce("op", request)).isEmpty();
        verify(repository, never()).insert(any(NotificationOutboxItem.class));
        var visible = NotificationOutbox.deliveryProfiles(accounts, List.of("b", "c", "a"), null, "a");
        assertThat(visible.hidden()).containsExactlyInAnyOrder("b", "c");
        assertThat(visible.users()).containsExactly(sender);
        assertThat(NotificationOutbox.deliveryProfiles(accounts, List.of(), null, "").users()).isEmpty();
        assertThat(NotificationOutbox.deliveryProfiles(accounts, List.of("b", "c", "a"), Map.of(), "").users())
                .containsExactly(sender, blocked, blocking);
    }

    @Test
    void workspaceLinkUsesTheChildWhileTheSnapshotAndOperationBelongToTheAccountAndBase() {
        var repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.insert(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        var accounts = org.mockito.Mockito.mock(AccountNotifications.class);
        var config = org.mockito.Mockito.mock(AuthenticationMode.class);
        when(config.isFirebaseEnabled()).thenReturn(true);
        var sockets = org.mockito.Mockito.mock(ChatPresence.class);
        var service = new NotificationOutboxService(repository);
        service.configureDelivery(config, accounts, sockets);
        var child = new Recipient("child", "parent", "team +", false, List.of());
        var parent = new Recipient("parent", "", "", true, List.of(
                new Device("phone", "valid", true), new Device("old", "unused", false),
                new Device("", "no-id", true), new Device("invalid", "", true),
                new Device("tablet", "hms:other", true)));
        when(accounts.recipients(List.of("child", "sender"))).thenReturn(List.of(child));
        when(accounts.recipients(List.of("parent"))).thenReturn(List.of(parent));
        var request = new NotificationIntent("chat-message", "chat", "room", "users", List.of("child", "child"),
                "Chat", "Body", "/game?chatId=room%2B&workspaceGroupId=old", null, null, null,
                Map.of("senderUserId", "sender"), "worker");
        var saved = JobGroupContext.call("base", () -> service.enqueueOnce("op", request).orElseThrow());
        assertThat(saved.getBaseGroupId()).isEqualTo("base");
        assertThat(saved.getId()).isEqualTo("operation:" + NotificationOutbox.sha256("base:op"));
        assertThat(saved.getSyncKey()).isEqualTo(saved.getId());
        assertThat(saved.getPayload()).containsEntry("workspaceGroupId", "team +");
        assertThat(saved.getClickUrl()).isEqualTo("/game?chatId=room%2B&workspaceGroupId=team+%2B");
        assertThat(saved.getRecipientUserIds()).containsExactly("parent");
        assertThat(saved.getFirebaseDevices()).isEqualTo(Map.of("parent", Map.of("phone", NotificationOutbox.sha256("valid"))));
        assertThat(request.payload()).doesNotContainKey("workspaceGroupId");
        assertThat(request.recipientUserIds()).containsExactly("child", "child");
        when(sockets.isUserConnected("room", "parent")).thenReturn(true);
        var connected = service.enqueueOnce("op", request).orElseThrow();
        assertThat(connected.getId()).isNotEqualTo(saved.getId());
        assertThat(connected.getFirebaseDevices()).isEqualTo(Map.of("parent", Map.of()));
    }

    @Test
    void workspaceQueryKeepsTheFragmentAndLeavesMalformedLinksForInboxValidation() {
        var repo = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        var accounts = org.mockito.Mockito.mock(AccountNotifications.class);
        when(repo.insert(any(NotificationOutboxItem.class))).thenAnswer(call -> call.getArgument(0));
        when(accounts.recipients(any())).thenReturn(List.of(new Recipient("child", "", "a +~*", false, List.of())));
        var service = new NotificationOutboxService(repo);
        service.configureDelivery(null, accounts, null);
        Map.of("%zz", "%zz", "/game?chatId=room%2B&workspaceGroupId=old#part",
                "/game?chatId=room%2B&workspaceGroupId=a+%2B~%2A#part").forEach((raw, expected) -> {
            var request = new NotificationIntent("chat-message", "chat", "room", "users", List.of("child"),
                    "Chat", "Body", raw, null, null, null, Map.of(), "worker");
            var item = service.enqueueOnce("op", request).orElseThrow();
            assertThat(item.getClickUrl()).isEqualTo(expected);
            assertThat(item.getPayload()).containsEntry("workspaceGroupId", "a +~*");
        });
    }

    @Test
    void multipleWorkspacesDoNotChooseOneArbitrarilyOrDuplicateTheParent() {
        var repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        var accounts = org.mockito.Mockito.mock(AccountNotifications.class);
        var service = new NotificationOutboxService(repository);
        service.configureDelivery(null, accounts, null);
        when(accounts.recipients(List.of("child","sibling","a"))).thenReturn(List.of(
                new Recipient("child", "parent", "team", false, List.of()),
                new Recipient("sibling", "parent", "other", false, List.of())));
        var saved = service.enqueue(topicIntent("news", "", List.of("child","sibling"), null)).orElseThrow();
        assertThat(saved.getRecipientUserIds()).containsExactly("parent");
        assertThat(saved.getPayload()).doesNotContainKey("workspaceGroupId");
        assertThat(saved.getClickUrl()).isEqualTo("/game");
    }

    @Test
    void deviceSnapshotsRequireAnEnabledProviderAndDeviceIdAndKeepTopicsFirebaseOnly() {
        var repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.insert(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        var accounts = org.mockito.Mockito.mock(AccountNotifications.class);
        var config = org.mockito.Mockito.mock(AuthenticationMode.class);
        var huawei = org.mockito.Mockito.mock(HuaweiPushDelivery.class);
        var service = new NotificationOutboxService(repository);
        service.configureDelivery(config, accounts, null);
        service.setHuaweiPushDelivery(huawei);
        var devices = List.of(new Device("0", "hms:one", true), new Device("web", "two", true),
                new Device(" ", "unused", true), new Device("ios", "ios:native", true));
        var owner = new Recipient("owner", "", "", true, devices);
        var missingLocation = new Recipient("unknown", "", "", false, devices);
        var ids = List.of("owner", "unknown", "missing");
        when(accounts.recipients(List.of("owner", "unknown", "missing", "a")))
                .thenReturn(List.of(owner, missingLocation));
        var intent = topicIntent("news", "", ids, Map.of());
        var disabled = service.enqueueOnce("disabled", intent).orElseThrow();
        assertThat(disabled.getFirebaseDeliveryRequested()).isFalse();
        when(huawei.available()).thenReturn(true);
        var hms = service.enqueueOnce("hms", intent).orElseThrow();
        assertThat(hms.getFirebaseDevices()).isEqualTo(Map.of(
                "owner", Map.of("0", NotificationOutbox.sha256("hms:one")), "unknown", Map.of(), "missing", Map.of()));
        var broadcast = topicIntent("news", "topic:news", ids, Map.of("topicThreshold", "1"));
        assertThat(service.enqueueOnce("hms-only", broadcast).orElseThrow().getFirebaseDeliveryRequested()).isFalse();
        when(config.isFirebaseEnabled()).thenReturn(true);
        when(huawei.available()).thenReturn(false);
        var firebase = service.enqueueOnce("firebase", intent).orElseThrow();
        assertThat(firebase.getFirebaseDevices().get("owner")).isEqualTo(Map.of(
                "web", NotificationOutbox.sha256("two"), "ios", NotificationOutbox.sha256("ios:native")));
        var topic = service.enqueueOnce("both", broadcast).orElseThrow();
        assertThat(topic.getFirebaseDeliveryRequested()).isTrue();
        assertThat(topic.getFirebaseDevices().get("owner")).isEmpty();
    }

    @Test
    void topicsRequireStableNamesAndRespectTheRecipientThreshold() {
        var repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        var service = new NotificationOutboxService(repository);
        for (String topic : List.of("platform-news", "admin-news", "global-news")) {
            var message = service.enqueue(topicIntent("news", "", List.of(), Map.of("topicName", topic))).orElseThrow();
            assertThat(message.getTopicName()).isEqualTo(topic);
            assertThat(message.getDeliveryStrategy()).isEqualTo("topic");
        }
        assertThat(service.enqueue(topicIntent("news", "topic: news ", List.of(" "), Map.of("topicName","ignored")))
                .orElseThrow().getTopicName()).isEqualTo("news");
        assertThat(service.enqueue(topicIntent("news", "", List.of(), Map.of("topicName","temporary")))).isEmpty();
        var stable = Map.of("stableTopic", "TRUE", "topicThreshold", "2", "topicName", "news");
        assertThat(service.enqueue(topicIntent("news", "", List.of("b"), stable)).orElseThrow().getDeliveryStrategy())
                .isEqualTo("direct");
        assertThat(service.enqueue(topicIntent("news", "", List.of("b","c"), stable)).orElseThrow().getDeliveryStrategy())
                .isEqualTo("topic");
    }

    @Test
    void enqueueCollapsesPendingMessagesAndMergesRecipients() {
        NotificationOutboxRepository repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        NotificationOutboxItem existing = new NotificationOutboxItem();
        existing.setId("n-1");
        existing.setStatus(NotificationOutboxItem.STATUS_PENDING);
        existing.setRecipientUserIds(List.of("u1"));
        existing.setNextRetryAt("2026-05-11T12:00:00Z");
        existing.setPayload(Map.of(
                "notification_title_key", "notification.kind.asset-review.title",
                "notification_message_key", "notification.kind.asset-review.message"));
        when(repository.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(anyString(), anyCollection(), anyString()))
                .thenReturn(Optional.of(existing));
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));

        NotificationOutboxService service = new NotificationOutboxService(repository);

        service.enqueue(new NotificationIntent(
                "asset-review",
                "asset",
                "asset-1",
                "asset-active-managers",
                List.of("u1", "u2", "u2"),
                "Asset needs review",
                "Asset needs review.",
                "/game",
                "/asset.webp",
                "/badge.webp",
                "asset-review-asset-1",
                Map.of("assetId", "asset-1"),
                "worker"));

        ArgumentCaptor<NotificationOutboxItem> savedItem = ArgumentCaptor.forClass(NotificationOutboxItem.class);
        verify(repository).save(savedItem.capture());
        assertThat(savedItem.getValue().getRecipientUserIds()).containsExactly("u1", "u2");
        assertThat(savedItem.getValue().getStatus()).isEqualTo(NotificationOutboxItem.STATUS_PENDING);
        assertThat(savedItem.getValue().getPayload())
                .containsEntry("notification_title_key", "notification.kind.asset-review.title")
                .containsEntry("notification_message_key", "notification.kind.asset-review.message");
    }

    @Test
    void enqueueSkipsEmptyRecipients() {
        NotificationOutboxRepository repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        NotificationOutboxService service = new NotificationOutboxService(repository);

        Optional<NotificationOutboxItem> result = service.enqueue(new NotificationIntent(
                "asset-review",
                "asset",
                "asset-1",
                "asset-active-managers",
                List.of(" "),
                "Asset needs review",
                "Asset needs review.",
                "/game",
                null,
                null,
                null,
                Map.of(),
                "worker"));

        assertThat(result).isEmpty();
        verify(repository, never()).save(any(NotificationOutboxItem.class));
    }

    @Test
    void enqueuePreservesExplicitNotificationTranslationKeys() {
        NotificationOutboxRepository repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(
                anyString(), anyCollection(), anyString())).thenReturn(Optional.empty());
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        NotificationOutboxService service = new NotificationOutboxService(repository);

        NotificationOutboxItem saved = service.enqueue(intent(
                List.of("u1"),
                Map.of(
                        "notification_title_key", "notification.asset.takeover.required.title",
                        "notification_message_key", "notification.asset.takeover.required.message")))
                .orElseThrow();

        assertThat(saved.getPayload())
                .containsEntry("notification_title_key", "notification.asset.takeover.required.title")
                .containsEntry("notification_message_key", "notification.asset.takeover.required.message");
    }

    @Test
    void enqueueUsesDirectDeliveryBelowMulticastThreshold() {
        NotificationOutboxRepository repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(anyString(), anyCollection(), anyString()))
                .thenReturn(Optional.empty());
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        PlatformParametersService parameters = org.mockito.Mockito.mock(PlatformParametersService.class);
        when(parameters.notificationMulticastThreshold(3)).thenReturn(3);
        NotificationOutboxService service = new NotificationOutboxService(repository, null, parameters);

        service.enqueue(intent(List.of("u1", "u2"), Map.of()));

        ArgumentCaptor<NotificationOutboxItem> savedItem = ArgumentCaptor.forClass(NotificationOutboxItem.class);
        verify(repository).save(savedItem.capture());
        assertThat(savedItem.getValue().getDeliveryStrategy()).isEqualTo("direct");
    }

    @Test
    void enqueueUsesMulticastDeliveryAtMulticastThreshold() {
        NotificationOutboxRepository repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(anyString(), anyCollection(), anyString()))
                .thenReturn(Optional.empty());
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        PlatformParametersService parameters = org.mockito.Mockito.mock(PlatformParametersService.class);
        when(parameters.notificationMulticastThreshold(3)).thenReturn(3);
        NotificationOutboxService service = new NotificationOutboxService(repository, null, parameters);

        service.enqueue(intent(List.of("u1", "u2", "u3"), Map.of()));

        ArgumentCaptor<NotificationOutboxItem> savedItem = ArgumentCaptor.forClass(NotificationOutboxItem.class);
        verify(repository).save(savedItem.capture());
        assertThat(savedItem.getValue().getDeliveryStrategy()).isEqualTo("multicast");
    }

    @Test
    void enqueuePayloadMulticastThresholdOverridesConfig() {
        NotificationOutboxRepository repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(anyString(), anyCollection(), anyString()))
                .thenReturn(Optional.empty());
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        PlatformParametersService parameters = org.mockito.Mockito.mock(PlatformParametersService.class);
        when(parameters.notificationMulticastThreshold(3)).thenReturn(10);
        NotificationOutboxService service = new NotificationOutboxService(repository, null, parameters);

        service.enqueue(intent(List.of("u1", "u2"), Map.of("multicastThreshold", "2")));

        ArgumentCaptor<NotificationOutboxItem> savedItem = ArgumentCaptor.forClass(NotificationOutboxItem.class);
        verify(repository).save(savedItem.capture());
        assertThat(savedItem.getValue().getDeliveryStrategy()).isEqualTo("multicast");
    }

    @Test
    void enqueueUpgradesCollapsedDirectItemToMulticastAfterRecipientMerge() {
        NotificationOutboxRepository repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        NotificationOutboxItem existing = new NotificationOutboxItem();
        existing.setId("n-1");
        existing.setStatus(NotificationOutboxItem.STATUS_PENDING);
        existing.setDeliveryStrategy("direct");
        existing.setRecipientUserIds(List.of("u1", "u2"));
        existing.setPayload(Map.of());
        when(repository.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(anyString(), anyCollection(), anyString()))
                .thenReturn(Optional.of(existing));
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        PlatformParametersService parameters = org.mockito.Mockito.mock(PlatformParametersService.class);
        when(parameters.notificationMulticastThreshold(3)).thenReturn(3);
        NotificationOutboxService service = new NotificationOutboxService(repository, null, parameters);

        service.enqueue(intent(List.of("u3"), Map.of()));

        ArgumentCaptor<NotificationOutboxItem> savedItem = ArgumentCaptor.forClass(NotificationOutboxItem.class);
        verify(repository).save(savedItem.capture());
        assertThat(savedItem.getValue().getRecipientUserIds()).containsExactly("u1", "u2", "u3");
        assertThat(savedItem.getValue().getDeliveryStrategy()).isEqualTo("multicast");
    }

    @Test
    void enqueueMaterializesTheSavedOutboxItemIntoTheUserInbox() {
        NotificationOutboxRepository repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(
                anyString(),
                anyCollection(),
                anyString())).thenReturn(Optional.empty());
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(invocation -> invocation.getArgument(0));
        UserNotificationService userNotificationService = org.mockito.Mockito.mock(UserNotificationService.class);
        @SuppressWarnings("unchecked")
        ObjectProvider<UserNotificationService> provider = org.mockito.Mockito.mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(userNotificationService);
        NotificationOutboxService service = new NotificationOutboxService(
                repository,
                null,
                null,
                null,
                provider);

        NotificationOutboxItem saved = service.enqueue(intent(List.of("u1"), Map.of())).orElseThrow();

        verify(userNotificationService).materialize(saved);
    }

    @Test
    void enqueueSnapshotsDeploymentBrandingAndReplacesLegacyIcons() {
        NotificationOutboxRepository repository =
                org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository
                .findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(
                        anyString(),
                        anyCollection(),
                        anyString()))
                .thenReturn(Optional.empty());
        when(repository.save(any(NotificationOutboxItem.class)))
                .thenAnswer(invocation -> invocation.getArgument(0));
        DeploymentBrandingResolver brandingResolver =
                org.mockito.Mockito.mock(DeploymentBrandingResolver.class);
        when(brandingResolver.resolve()).thenReturn(
                new ResolvedDeploymentBranding(
                        "Community Hub",
                        "/api/assets/community.webp",
                        9L));
        NotificationOutboxService service =
                new NotificationOutboxService(repository);
        service.setDeploymentBrandingResolver(brandingResolver);

        NotificationOutboxItem saved = service.enqueue(
                new NotificationIntent(
                        "deployment-news",
                        "announcement",
                        "a-1",
                        "users",
                        List.of("u1"),
                        null,
                        "A new update is available.",
                        "/game",
                        "/assets/logo/heart.webp",
                        "assets/logo/heart.png",
                        "deployment-news-a-1",
                        Map.of(),
                        "worker"))
                .orElseThrow();

        assertThat(saved.getTitle()).isEqualTo("Community Hub");
        assertThat(saved.getIconUrl())
                .isEqualTo("/api/assets/community.webp");
        assertThat(saved.getBadgeUrl())
                .isEqualTo("/api/assets/community.webp");
        assertThat(saved.getPayload())
                .containsEntry("productName", "Community Hub")
                .containsEntry(
                        "productLogoUrl",
                        "/api/assets/community.webp")
                .containsEntry("productBrandingRevision", "9");
    }

    @Test
    void enqueuePreservesAnExplicitContentIcon() {
        NotificationOutboxRepository repository =
                org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository
                .findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(
                        anyString(),
                        anyCollection(),
                        anyString()))
                .thenReturn(Optional.empty());
        when(repository.save(any(NotificationOutboxItem.class)))
                .thenAnswer(invocation -> invocation.getArgument(0));
        DeploymentBrandingResolver brandingResolver =
                org.mockito.Mockito.mock(DeploymentBrandingResolver.class);
        when(brandingResolver.resolve()).thenReturn(
                new ResolvedDeploymentBranding(
                        "Community Hub",
                        "/api/assets/community.webp",
                        9L));
        NotificationOutboxService service =
                new NotificationOutboxService(repository);
        service.setDeploymentBrandingResolver(brandingResolver);

        NotificationOutboxItem saved = service.enqueue(
                new NotificationIntent(
                        "event-update",
                        "event",
                        "e-1",
                        "users",
                        List.of("u1"),
                        "Picnic changed",
                        "Open the event.",
                        "/game",
                        "/api/assets/picnic-cover.webp",
                        null,
                        "event-update-e-1",
                        Map.of(),
                        "worker"))
                .orElseThrow();

        assertThat(saved.getIconUrl())
                .isEqualTo("/api/assets/picnic-cover.webp");
        assertThat(saved.getBadgeUrl())
                .isEqualTo("/api/assets/community.webp");
    }

    @Test
    void enqueueKeepsACompleteBrandingSnapshotWithoutResolvingTheCurrentBrand() {
        NotificationOutboxRepository repository =
                org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository
                .findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(
                        anyString(),
                        anyCollection(),
                        anyString()))
                .thenReturn(Optional.empty());
        when(repository.save(any(NotificationOutboxItem.class)))
                .thenAnswer(invocation -> invocation.getArgument(0));
        DeploymentBrandingResolver brandingResolver =
                org.mockito.Mockito.mock(DeploymentBrandingResolver.class);
        NotificationOutboxService service =
                new NotificationOutboxService(repository);
        service.setDeploymentBrandingResolver(brandingResolver);

        NotificationOutboxItem saved = service.enqueue(
                new NotificationIntent(
                        "scheduled-template",
                        "notification-template",
                        "profile-reminder",
                        "scheduled-user",
                        List.of("u1", "u2"),
                        null,
                        "Complete your profile.",
                        "/game",
                        "/assets/logo/heart.webp",
                        "/assets/logo/heart.webp",
                        "scheduled-profile-reminder",
                        Map.of(
                                "product_name", "Queued Community",
                                "product_logo_url", "/api/assets/queued.webp",
                                "product_branding_revision", "17"),
                        "notification-scheduler"))
                .orElseThrow();

        verify(brandingResolver, never()).resolve();
        assertThat(saved.getTitle()).isEqualTo("Queued Community");
        assertThat(saved.getIconUrl()).isEqualTo("/api/assets/queued.webp");
        assertThat(saved.getBadgeUrl()).isEqualTo("/api/assets/queued.webp");
        assertThat(saved.getPayload())
                .containsEntry("productName", "Queued Community")
                .containsEntry("productLogoUrl", "/api/assets/queued.webp")
                .containsEntry("productBrandingRevision", "17");
    }

    @Test
    void emptyLogoSnapshotIsCompleteAndDoesNotReloadOrInventBranding() {
        var repository = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repository.save(any(NotificationOutboxItem.class))).thenAnswer(call -> call.getArgument(0));
        var service = new NotificationOutboxService(repository);
        var branding = org.mockito.Mockito.mock(DeploymentBrandingResolver.class);
        service.setDeploymentBrandingResolver(branding);
        var saved = service.enqueue(new NotificationIntent("chat-message", "chat", "c1", "users",
                List.of("u1"), "Chat", "Message", "/home", null, null, "chat-c1",
                Map.of("productName", "Configured", "productLogoUrl", "", "productBrandingRevision", "9",
                        "icon", "/assets/logo/heart.webp", "badge", "/assets/logo/heart.webp"), "sender")).orElseThrow();
        verify(branding, never()).resolve();
        assertThat(saved.getPayload()).containsEntry("productLogoUrl", "")
                .doesNotContainKeys("icon", "badge");
    }

    @Test
    void pendingMergeUpdatesStrategyAfterRecipientUnionAndPreservesSavedDecisions() {
        var repo = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        var mongo = org.mockito.Mockito.mock(MongoTemplate.class);
        var service = new NotificationOutboxService(repo);
        service.setMongoTemplate(mongo);
        var old = new NotificationOutboxItem();
        old.setId("old");
        old.setDeliveryStrategy("direct");
        old.setRecipientUserIds(List.of("first"));
        old.setNextRetryAt("2026-03-04T10:00:00Z");
        old.setFirebaseDeliveryRequested(true);
        var saved = new NotificationOutboxItem();
        saved.setId("old");
        when(repo.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(
                anyString(), anyCollection(), anyString())).thenReturn(Optional.of(old));
        when(mongo.findAndModify(any(Query.class), any(AggregationUpdate.class), any(FindAndModifyOptions.class),
                org.mockito.ArgumentMatchers.eq(NotificationOutboxItem.class))).thenAnswer(call -> {
            assertThat(call.getArgument(0, Query.class).getQueryObject().toJson()).contains("old", "pending");
            assertThat(call.getArgument(2, FindAndModifyOptions.class).isReturnNew()).isTrue();
            var stages = call.getArgument(1, AggregationUpdate.class).toPipeline(Aggregation.DEFAULT_CONTEXT);
            var fields = new Document();
            for (var stage : stages) fields.putAll(stage.get("$set", Document.class));
            assertThat(fields.getString("nextRetryAt")).isEqualTo(old.getNextRetryAt());
            assertThat(fields.get("recipientUserIds").toString()).contains("$setUnion", "first", "second");
            if ("topic".equals(old.getDeliveryStrategy())) {
                assertThat(fields).doesNotContainKeys("firebaseDevices", "deliveryStrategy");
            } else {
                assertThat(fields.get("firebaseDevices").toString()).contains("$mergeObjects", "second").doesNotContain("first");
                assertThat(stages.getLast().get("$set", Document.class)).containsOnlyKeys("deliveryStrategy");
                assertThat(fields.get("deliveryStrategy").toString()).contains("$cond", "$size", "$recipientUserIds", "4", "multicast", "direct");
            }
            return saved;
        });
        var request = intent(List.of("first", "second"), Map.of("multicastThreshold", "4"));
        assertThat(JobGroupContext.call("g", () -> service.enqueue(request))).containsSame(saved);
        old.setDeliveryStrategy("topic");
        old.setFirebaseDeliveryRequested(null);
        assertThat(service.enqueue(request)).containsSame(saved);
        verify(repo, never()).save(any(NotificationOutboxItem.class));
        verify(repo, never()).findById(anyString());
    }

    @Test
    void lostClaimInsertsFreshDeliveryAndWriteFailureDoesNotDuplicateIt() {
        var repo = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        var mongo = org.mockito.Mockito.mock(MongoTemplate.class);
        var service = new NotificationOutboxService(repo);
        service.setMongoTemplate(mongo);
        var row = new NotificationOutboxItem();
        row.setId("old");
        when(repo.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(
                anyString(), anyCollection(), anyString())).thenReturn(Optional.of(row));
        when(mongo.findAndModify(any(Query.class), any(AggregationUpdate.class), any(FindAndModifyOptions.class),
                org.mockito.ArgumentMatchers.eq(NotificationOutboxItem.class)))
                .thenReturn(null).thenThrow(new IllegalStateException("offline"));
        when(repo.save(any(NotificationOutboxItem.class))).thenAnswer(call -> call.getArgument(0));
        var request = intent(List.of("second"), Map.of());
        assertThat(service.enqueue(request).orElseThrow().getRecipientUserIds()).containsExactly("second");
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> service.enqueue(request)).hasMessage("offline");
        verify(repo).save(any(NotificationOutboxItem.class));
    }

    @Test
    @SuppressWarnings("unchecked")
    void retriedInsertReusesReceiptAndKeepsInboxEvenWhenPendingMetricFails() {
        var repo = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        ObjectProvider<UserNotificationService> inbox = org.mockito.Mockito.mock(ObjectProvider.class);
        ObjectProvider<NotificationRuleRegistry> metrics = org.mockito.Mockito.mock(ObjectProvider.class);
        ObjectProvider<com.raxim.myscoutee.domain.integrations.api.RoleAttentionEvents> events =
                org.mockito.Mockito.mock(ObjectProvider.class);
        var registry = org.mockito.Mockito.mock(NotificationRuleRegistry.class);
        var notices = org.mockito.Mockito.mock(UserNotificationService.class);
        var hooks = org.mockito.Mockito.mock(com.raxim.myscoutee.domain.integrations.api.RoleAttentionEvents.class);
        when(events.getObject()).thenReturn(hooks);
        when(metrics.getIfAvailable()).thenReturn(null, registry);
        when(inbox.getIfAvailable()).thenReturn(null, notices);
        org.mockito.Mockito.doThrow(new IllegalStateException("offline")).doNothing()
                .when(registry).refreshOutboxPendingCount();
        var service = new NotificationOutboxService(repo, null, null, null, inbox);
        service.setIntegrationWebhooks(events);
        service.setNotificationRuleRegistryServiceProvider(metrics);
        var receipt = new NotificationOutboxItem();
        receipt.setId("existing");
        receipt.setRecipientUserIds(List.of("first"));
        when(repo.findById(anyString())).thenReturn(Optional.empty(), Optional.of(receipt));
        when(repo.insert(any(NotificationOutboxItem.class))).thenThrow(new org.springframework.dao.DuplicateKeyException("race"));
        var request = intent(List.of("first"), Map.of());
        assertThat(service.enqueueOnce("op", request)).containsSame(receipt);
        for (String kind : List.of("operator", "app-admin", "contact")) {
            receipt.setEntityType(kind);
            assertThat(service.enqueueOnce("op", request)).containsSame(receipt);
        }
        verify(repo).insert(any(NotificationOutboxItem.class));
        verify(notices, org.mockito.Mockito.times(3)).materialize(receipt);
        verify(hooks, org.mockito.Mockito.times(2)).enqueueRoleAttention(any());
        assertThat(JobGroupContext.call("g", NotificationOutbox::wakeupStreamKey)).endsWith(":g");
    }

    @Test
    void repositoryMergeKeepsSnapshotsAndDoesNotConvertTopicsToMulticast() {
        var repo = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        var config = org.mockito.Mockito.mock(AuthenticationMode.class);
        var huawei = org.mockito.Mockito.mock(HuaweiPushDelivery.class);
        var accounts = org.mockito.Mockito.mock(AccountNotifications.class);
        var service = new NotificationOutboxService(repo);
        var old = new NotificationOutboxItem();
        old.setId("pending");
        old.setRecipientUserIds(List.of("one"));
        old.setPayload(Map.of("multicastThreshold", "2"));
        old.setFirebaseDeliveryRequested(true);
        old.setNotificationType("chat-message");
        when(repo.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(
                anyString(), anyCollection(), anyString())).thenReturn(Optional.of(old));
        when(repo.save(any(NotificationOutboxItem.class))).thenAnswer(call -> call.getArgument(0));
        service.enqueue(intent(List.of("one"), Map.of()));
        assertThat(old.getFirebaseDevices()).isEmpty();
        when(config.isFirebaseEnabled()).thenReturn(true, false);
        when(huawei.available()).thenReturn(false, true);
        when(accounts.recipients(any())).thenReturn(List.of(
                new Recipient("two", "", "", true, List.of(new Device("web", "token", true)))));
        service.configureDelivery(config, accounts, null);
        service.setHuaweiPushDelivery(huawei);
        service.enqueue(intent(List.of("one", "two"), Map.of()));
        assertThat(old.getFirebaseDevices()).containsOnlyKeys("two");
        assertThat(old.getFirebaseDevices().get("two")).containsEntry("web", NotificationOutbox.sha256("token"));
        assertThat(old.getDeliveryStrategy()).isEqualTo("multicast");
        old.setDeliveryStrategy("topic");
        service.enqueue(intent(List.of("two", "three"), Map.of()));
        assertThat(old.getDeliveryStrategy()).isEqualTo("topic");
        assertThat(old.getFirebaseDevices().get("two")).containsKey("web");
    }

    @Test
    void missingOrInvalidBrandingUsesDeploymentButLegacySnapshotsKeepTheirOwnLogo() {
        var repo = org.mockito.Mockito.mock(NotificationOutboxRepository.class);
        when(repo.save(any(NotificationOutboxItem.class))).thenAnswer(call -> call.getArgument(0));
        var settings = org.mockito.Mockito.mock(PlatformParametersService.class);
        var service = new NotificationOutboxService(repo, null, settings);
        var brand = org.mockito.Mockito.mock(DeploymentBrandingResolver.class);
        when(brand.resolve()).thenReturn(new ResolvedDeploymentBranding("Current", "/current", 2L));
        service.setDeploymentBrandingResolver(brand);
        assertThat(service.enqueue(null)).isEmpty();
        assertThat(service.enqueueInGroup(null)).isEmpty();
        for (var payload : List.of(Map.of("productName", "Old", "productBrandingRevision", "1"),
                Map.of("productLogoUrl", "/old", "productBrandingRevision", "1"),
                Map.of("productName", "Old", "productLogoUrl", "/old", "productBrandingRevision", "-1"))) {
            assertThat(service.enqueue(intent(List.of("first"), payload)).orElseThrow().getIconUrl()).isEqualTo("/asset.webp");
        }
        service.configureDelivery(null, org.mockito.Mockito.mock(AccountNotifications.class), null);
        var legacy = topicIntent("news", "topic:news", null, Map.of(
                "product_name", "Earlier", "product_logo_url", "/old", "product_branding_revision", "0"));
        assertThat(service.enqueue(legacy).orElseThrow().getIconUrl()).isEqualTo("/old");
        verify(brand, org.mockito.Mockito.times(3)).resolve();
        verify(settings).notificationTopicThreshold(1000);
        service.setMongoTemplate(org.mockito.Mockito.mock(MongoTemplate.class));
        when(repo.findFirstByCollapseKeyAndStatusInAndCreatedDateGreaterThanEqualOrderByCreatedDateAsc(
                anyString(), anyCollection(), anyString())).thenReturn(Optional.of(new NotificationOutboxItem()));
        assertThat(service.enqueue(intent(List.of("only"), null)).orElseThrow().getId()).isNotBlank();
    }

    @Test
    void unavailableDigestProviderCannotProduceAnIncompatibleReceipt() {
        try (var provider = org.mockito.Mockito.mockStatic(java.security.MessageDigest.class)) {
            provider.when(() -> java.security.MessageDigest.getInstance("SHA-256"))
                    .thenThrow(new java.security.NoSuchAlgorithmException("unavailable"));
            org.assertj.core.api.Assertions.assertThatThrownBy(() -> NotificationOutbox.sha256("operation"))
                    .isInstanceOf(IllegalStateException.class).hasCauseInstanceOf(java.security.NoSuchAlgorithmException.class);
        }
    }

    private NotificationIntent intent(List<String> recipientUserIds, Map<String, String> payload) {
        return new NotificationIntent(
                "asset-review",
                "asset",
                "asset-1",
                "asset-active-managers",
                recipientUserIds,
                "Asset needs review",
                "Asset needs review.",
                "/game",
                "/asset.webp",
                "/badge.webp",
                "asset-review-asset-1",
                payload,
                "worker");
    }
}
