package com.raxim.myscoutee.domain.accounts.repository;

import java.util.List;
import java.util.Optional;
import org.springframework.data.mongodb.repository.MongoRepository;
import org.springframework.data.repository.NoRepositoryBean;
import com.raxim.myscoutee.domain.accounts.api.DeletableProfile;

@NoRepositoryBean
public interface PurgeProfiles<P extends DeletableProfile> extends MongoRepository<P, String> {
    Optional<P> findByUserId(String userId);
    List<P> findByProfileStatusAndDeletedAtIsoLessThanEqual(String profileStatus, String deletedAtIso);
}
