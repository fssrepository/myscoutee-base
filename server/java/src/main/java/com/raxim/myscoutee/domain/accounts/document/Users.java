package com.raxim.myscoutee.domain.accounts.document;

import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.index.CompoundIndex;
import org.springframework.data.mongodb.core.index.CompoundIndexes;
import org.springframework.data.mongodb.core.mapping.Document;

@Document(collection = "users")
@CompoundIndexes({
        @CompoundIndex(name = "users_following_organizers", def = "{'following.organizerIds': 1}"),
        @CompoundIndex(name = "users_following_expiry", def = "{'following.nextExpiryAtIso': 1}"),
        @CompoundIndex(name = "users_profile_status", def = "{'profileStatus': 1}"),
        @CompoundIndex(name = "users_profile_status_deleted", def = "{'profileStatus': 1, 'deletedAtIso': 1}"),
        @CompoundIndex(name = "users_host_tier", def = "{'hostTier': 1}"),
        @CompoundIndex(
                name = "users_name_user_id",
                def = "{'name': 1, 'userId': 1}",
                collation = "{ 'locale': 'en', 'strength': 2 }")
})
@com.fasterxml.jackson.annotation.JsonIgnoreProperties("menuCounters")
public class Users extends UserProfile {
    @Id
    private String mongoId;

    public String getMongoId() {
        return mongoId;
    }

    public void setMongoId(String mongoId) {
        this.mongoId = mongoId;
    }
}
