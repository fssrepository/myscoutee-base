package com.raxim.myscoutee.domain.integrations.service;

import com.raxim.myscoutee.domain.integrations.api.IntegrationPrivacy;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.util.StringUtils;

/** Revoke access before removing the account's subscriptions and deliveries. */
public abstract class ParticipantPrivacy implements IntegrationPrivacy {
    protected final MongoTemplate mongo;

    protected ParticipantPrivacy(MongoTemplate mongo) {
        this.mongo = mongo;
    }

    @Override public final void purgeParticipantData(String userId) {
        if (!StringUtils.hasText(userId)) return;
        remove("integrationTokens", userId, "ownerUserId");
        remove("mcpAuthorizations", userId, "ownerUserId");
        removeParticipantInvites(userId);
        remove("mcpEventSubscriptions", userId, "ownerUserId");
        remove("integrationWebhookDeliveries", userId, "ownerUserId");
        removeExternalIds(userId);
    }

    protected void removeParticipantInvites(String userId) {}
    protected void removeExternalIds(String userId) {}

    protected final void remove(String collection, String userId, String... fields) {
        Criteria[] criteria = java.util.Arrays.stream(fields)
                .map(field -> Criteria.where(field).is(userId)).toArray(Criteria[]::new);
        mongo.remove(Query.query(new Criteria().orOperator(criteria)), collection);
    }
}
