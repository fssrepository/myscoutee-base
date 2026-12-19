package com.raxim.myscoutee.domain.accounts.repository;

import java.util.Collection;
import java.util.List;
import java.util.Optional;
import org.springframework.data.mongodb.repository.MongoRepository;
import org.springframework.data.repository.NoRepositoryBean;

@NoRepositoryBean
public interface NotificationProfiles<P> extends MongoRepository<P, String> {
    Optional<P> findByUserId(String userId);
    List<P> findByUserIdIn(Collection<String> userIds);
    List<P> findByEmailIn(Collection<String> emails);
}
