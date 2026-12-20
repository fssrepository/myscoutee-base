package com.raxim.myscoutee.domain.accounts.repository;

import java.util.List;
import org.springframework.data.mongodb.repository.Query;
import org.springframework.data.repository.NoRepositoryBean;

import com.raxim.myscoutee.domain.accounts.document.UserProfile;

@NoRepositoryBean
public interface AccountProfiles<P extends UserProfile> extends PurgeProfiles<P>, NotificationProfiles<P>, FirebaseProfiles<P> {
    /** Resolve the concrete Spring Data repository binding once at service construction. */
    @SuppressWarnings("unchecked")
    static <P extends UserProfile> Class<P> profileType(AccountProfiles<P> repository) {
        Class<?> type = org.springframework.core.GenericTypeResolver.resolveTypeArgument(
                repository.getClass(), AccountProfiles.class);
        if (type == null || !UserProfile.class.isAssignableFrom(type)) {
            throw new IllegalArgumentException("Unbound account profile repository " + repository.getClass());
        }
        return (Class<P>) type;
    }

    P newProfile();

    List<P> findByHostTier(String hostTier);
    List<P> findByProfileStatus(String status);

    @Query("{ 'userId': ?0, '$or': [ { 'integrationAccess.revision': ?1 }, { 'integrationAccess': null, '$expr': { '$eq': [?1, 0] } } ] }")
    @org.springframework.data.mongodb.repository.Update("{ '$set': { 'integrationAccess': ?2 } }")
    long updateIntegrationAccess(String userId, long expectedRevision,
            com.raxim.myscoutee.domain.integrations.dto.IntegrationAccess value);

    @Query("{ 'userId': ?0 }")
    @org.springframework.data.mongodb.repository.Update("{ '$set': { 'locationCoordinates': ?1, 'partitionKey': ?2 } }")
    long updateLocation(String userId, UserProfile.LocationCoordinatesRecord coordinates, String partitionKey);

    @Query("{ 'userId': ?0 }")
    @org.springframework.data.mongodb.repository.Update("{ '$set': { 'interfaceMode': ?1 } }")
    long updateInterfaceMode(String userId, String interfaceMode);
}
