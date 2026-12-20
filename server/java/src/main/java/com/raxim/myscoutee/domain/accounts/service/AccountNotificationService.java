package com.raxim.myscoutee.domain.accounts.service;

import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.stereotype.Service;

import com.raxim.myscoutee.domain.accounts.document.UserProfile;
import com.raxim.myscoutee.domain.accounts.repository.AccountProfiles;

@Service
public class AccountNotificationService<P extends UserProfile> extends AccountNotificationDelivery<P, UserProfile.UserDeviceRecord> {
    public AccountNotificationService(AccountProfiles<P> users, MongoTemplate mongo) {
        super(AccountProfiles.profileType(users), users, mongo);
    }
}
