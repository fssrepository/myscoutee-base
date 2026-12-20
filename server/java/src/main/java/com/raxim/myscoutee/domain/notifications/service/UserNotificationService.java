package com.raxim.myscoutee.domain.notifications.service;

import com.raxim.myscoutee.domain.accounts.api.AccountNotifications;
import com.raxim.myscoutee.domain.notifications.api.NotificationInbox;
import com.raxim.myscoutee.domain.notifications.mapper.UserNotificationMapper;
import com.raxim.myscoutee.domain.notifications.repository.UserNotificationPageRepository;
import com.raxim.myscoutee.domain.notifications.repository.UserNotificationsRepository;

import org.springframework.stereotype.Service;

@Service
public class UserNotificationService extends UserNotificationInbox implements NotificationInbox {
    public UserNotificationService(
            UserNotificationsRepository userNotificationsRepository,
            UserNotificationPageRepository userNotificationPageRepository,
            AccountNotifications accounts,
            UserNotificationMapper userNotificationMapper) {
        super(userNotificationsRepository, userNotificationPageRepository, accounts, userNotificationMapper);
    }
}
