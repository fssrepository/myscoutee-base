package com.raxim.myscoutee.domain.accounts.service;

import com.raxim.myscoutee.domain.media.api.MediaCleanup;
import com.raxim.myscoutee.domain.platform.api.SchedulingPolicy;

import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.stereotype.Service;

import com.raxim.myscoutee.domain.accounts.document.Users;
import com.raxim.myscoutee.domain.accounts.repository.AccountPurgeJobsRepository;
import com.raxim.myscoutee.domain.accounts.repository.UsersRepository;

@Service
public class DeletedAccountPurgeService extends DeletedAccountPurge<Users> {
    public DeletedAccountPurgeService(
            UsersRepository usersRepository,
            com.raxim.myscoutee.domain.chat.api.ChatPrivacy chatPrivacy,
            AccountPurgeJobsRepository accountPurgeJobsRepository,
            MediaCleanup mediaStorageService,
            MongoTemplate mongoTemplate,
            SchedulingPolicy platformParametersService,
            com.raxim.myscoutee.domain.notifications.api.NotificationPrivacy notificationPrivacy,
            com.raxim.myscoutee.domain.help.api.HelpPrivacy helpPrivacy,
            com.raxim.myscoutee.domain.platform.api.JobAudience jobGroupScope,
            com.raxim.myscoutee.domain.integrations.api.IntegrationPrivacy integrationPrivacy) {
        super(usersRepository, chatPrivacy, accountPurgeJobsRepository, mediaStorageService, mongoTemplate,
                platformParametersService == null ? null : platformParametersService::accountPurgeWindowDays,
                notificationPrivacy, helpPrivacy, jobGroupScope, integrationPrivacy);
    }
}
