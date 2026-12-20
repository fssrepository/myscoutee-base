package com.raxim.myscoutee.domain.notifications.service;

import com.raxim.myscoutee.common.redis.RedisStreamRetentionService;
import com.raxim.myscoutee.domain.notifications.repository.NotificationOutboxRepository;
import com.raxim.myscoutee.domain.platform.api.NotificationPolicy;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;

@Service
public class NotificationOutboxService extends NotificationOutbox {
    @Autowired
    public NotificationOutboxService(
            NotificationOutboxRepository notificationOutboxRepository,
            ObjectProvider<StringRedisTemplate> stringRedisTemplateProvider,
            NotificationPolicy platformParametersService,
            RedisStreamRetentionService redisStreamRetentionService,
            ObjectProvider<UserNotificationService> userNotificationServiceProvider) {
        super(notificationOutboxRepository, stringRedisTemplateProvider, platformParametersService,
                redisStreamRetentionService, userNotificationServiceProvider);
    }

    public NotificationOutboxService(
            NotificationOutboxRepository notificationOutboxRepository,
            ObjectProvider<StringRedisTemplate> stringRedisTemplateProvider,
            NotificationPolicy platformParametersService,
            RedisStreamRetentionService redisStreamRetentionService) {
        this(
                notificationOutboxRepository,
                stringRedisTemplateProvider,
                platformParametersService,
                redisStreamRetentionService,
                null);
    }

    NotificationOutboxService(
            NotificationOutboxRepository notificationOutboxRepository,
            ObjectProvider<StringRedisTemplate> stringRedisTemplateProvider,
            NotificationPolicy platformParametersService) {
        this(notificationOutboxRepository, stringRedisTemplateProvider, platformParametersService, null);
    }

    NotificationOutboxService(NotificationOutboxRepository notificationOutboxRepository) {
        this(notificationOutboxRepository, null, null, null);
    }
}
