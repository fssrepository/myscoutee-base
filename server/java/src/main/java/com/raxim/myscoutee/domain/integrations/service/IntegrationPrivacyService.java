package com.raxim.myscoutee.domain.integrations.service;

import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.stereotype.Service;

@Service
public class IntegrationPrivacyService extends ParticipantPrivacy {
    public IntegrationPrivacyService(MongoTemplate mongo) {
        super(mongo);
    }
}
