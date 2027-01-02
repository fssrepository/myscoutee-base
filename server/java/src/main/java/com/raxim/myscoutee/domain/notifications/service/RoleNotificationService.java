package com.raxim.myscoutee.domain.notifications.service;

import java.util.Map;

import org.springframework.stereotype.Service;

import com.raxim.myscoutee.domain.platform.api.OperatorNotificationSettings;
import com.raxim.myscoutee.domain.notifications.api.RoleNotifications;
import com.raxim.myscoutee.domain.notifications.api.NotificationDelivery;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications;
import com.raxim.myscoutee.domain.platform.api.AdministratorSettings;

/** Role events use the same durable outbox, inbox counters and delivery preferences as member events. */
@Service
public class RoleNotificationService extends RoleNotificationPublisher implements RoleNotifications {
    public RoleNotificationService(AccountNotifications accounts, OperatorNotificationSettings config,
            AdministratorSettings settings, NotificationDelivery outbox) {
        super(accounts, config, settings, outbox);
    }

    public void releaseAvailable(String version) {
        if (version == null) return;
        publish("release-available", version, true, false, "New version",
                "Version " + version + " is available. Review it before installing.",
                Map.of("releaseVersion", version), "updates", null);
    }
}
