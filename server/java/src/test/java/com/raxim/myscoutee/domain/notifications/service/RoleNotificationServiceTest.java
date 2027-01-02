package com.raxim.myscoutee.domain.notifications.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications.RoleRecipient;
import com.raxim.myscoutee.domain.notifications.api.NotificationDelivery.NotificationIntent;
import com.raxim.myscoutee.domain.platform.api.AdministratorSettings;
import com.raxim.myscoutee.domain.platform.config.ConfigProperties;

@Tag("standard")
class RoleNotificationServiceTest {
    private final AccountNotifications accounts = mock(AccountNotifications.class);
    private final AdministratorSettings settings = mock(AdministratorSettings.class);
    private final ConfigProperties config = new ConfigProperties();
    private final NotificationOutboxService outbox = mock(NotificationOutboxService.class);
    private final RoleNotificationService service = new RoleNotificationService(accounts, config, settings, outbox);

    @org.junit.jupiter.api.BeforeEach void useCanonicalBatchClassification() {
        doCallRealMethod().when(settings).adminEmailsAmong(anyCollection());
    }

    @Test
    void blankEventAndEmptyAudienceSkipStorage() {
        service.releaseAvailable(null);
        service.releaseAvailable(" ");
        service.publish("notice", "one", false, false, "", "", Map.of(), "", "");
        verifyNoInteractions(accounts, outbox);
    }

    @Test
    void operatorTakesPrecedenceAndOnlyEnabledAdminsReceiveTheOtherNotice() {
        config.setOperatorUser("Op@Test");
        when(settings.adminEmails()).thenReturn(List.of("op@test", "admin@test", "disabled@test"));
        when(settings.isAdminEmail("admin@test")).thenReturn(true);
        when(settings.isAdminEmail("op@test")).thenReturn(true);
        when(accounts.roleRecipients(anyCollection())).thenReturn(List.of(
                new RoleRecipient("both", "op@test", true),
                new RoleRecipient("admin", "admin@test", false),
                new RoleRecipient("none", "disabled@test", false),
                new RoleRecipient("missing", null, false)));
        service.publish("notice", "event", true, true, "Title", "Body", Map.of("custom", "kept"), "updates", "");
        verify(accounts).roleRecipients(java.util.Set.of("op@test", "admin@test"));
        var intent = ArgumentCaptor.forClass(NotificationIntent.class);
        verify(outbox).enqueueOnce(eq("role:notice:event:both"), intent.capture());
        assertThat(intent.getValue().recipientScope()).isEqualTo("app-admin:operator");
        assertThat(intent.getValue().clickUrl()).isEqualTo("/operator?notificationTarget=updates");
        assertThat(intent.getValue().payload()).containsEntry("roleTarget", "updates").containsEntry("custom", "kept");
        verify(outbox).enqueueOnce(eq("role:notice:event:admin"), intent.capture());
        assertThat(intent.getValue().entityType()).isEqualTo("app-admin");
        assertThat(intent.getValue().clickUrl()).isEqualTo("/admin");
        assertThat(intent.getValue().payload()).doesNotContainKey("roleTarget").containsEntry("notification_tone", "info");
        verifyNoMoreInteractions(outbox);
    }

    @Test
    void adminOnlyAudienceKeepsTheAdminLinkForAnOperator() {
        when(settings.adminEmails()).thenReturn(List.of("owner@test"));
        when(settings.isAdminEmail("owner@test")).thenReturn(true);
        when(accounts.roleRecipients(anyCollection())).thenReturn(List.of(new RoleRecipient("owner", "owner@test", true)));
        service.publish("notice", "event", false, true, "Title", "Body", Map.of(), null, "cases");
        var intent = ArgumentCaptor.forClass(NotificationIntent.class);
        verify(outbox).enqueueOnce(eq("role:notice:event:owner"), intent.capture());
        assertThat(intent.getValue().clickUrl()).isEqualTo("/admin?notificationTarget=cases");
    }

    @Test
    void releaseRetainsOperatorAudienceAndDurableIdentity() {
        config.setOperatorUser(" Operator@Test ");
        config.setOperatorBootstrapEmail("operator@test");
        when(accounts.roleRecipients(anyCollection())).thenReturn(List.of(
                new RoleRecipient("operator", "operator@test", true),
                new RoleRecipient("ordinary", "operator@test", false)));

        service.releaseAvailable("v-next");

        var intent = ArgumentCaptor.forClass(NotificationIntent.class);
        verify(outbox).enqueueOnce(eq("role:release-available:v-next:operator"), intent.capture());
        assertThat(intent.getValue().recipientUserIds()).containsExactly("operator");
        assertThat(intent.getValue().clickUrl()).isEqualTo("/operator?notificationTarget=updates");
        verify(accounts).roleRecipients(java.util.Set.of("operator@test"));
        verifyNoMoreInteractions(outbox, accounts);
    }



}
