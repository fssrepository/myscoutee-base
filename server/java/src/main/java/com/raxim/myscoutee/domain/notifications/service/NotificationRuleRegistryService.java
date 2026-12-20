package com.raxim.myscoutee.domain.notifications.service;

import com.raxim.myscoutee.domain.administration.api.OperationalTelemetry;
import com.raxim.myscoutee.domain.notifications.api.NotificationJobs;
import com.raxim.myscoutee.domain.notifications.repository.NotificationRuleConfigsRepository;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.stereotype.Service;

@Service
public class NotificationRuleRegistryService extends NotificationRuleRegistry implements NotificationJobs {
    public NotificationRuleRegistryService(
            NotificationRuleConfigsRepository notificationRuleConfigsRepository,
            AdminNotificationSocketSessionRegistry socketSessionRegistry,
            MongoTemplate mongoTemplate,
            OperationalTelemetry adminTelemetryService) {
        super(notificationRuleConfigsRepository, socketSessionRegistry, mongoTemplate, adminTelemetryService);
    }
}
