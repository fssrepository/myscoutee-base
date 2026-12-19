package com.raxim.myscoutee.domain.accounts.repository;

import java.util.Optional;
import org.springframework.data.mongodb.repository.MongoRepository;
import org.springframework.data.repository.NoRepositoryBean;

import com.raxim.myscoutee.domain.accounts.api.AccountDeletion;
import com.raxim.myscoutee.domain.accounts.api.FirebaseProfile;

@NoRepositoryBean
public interface FirebaseProfiles<P extends FirebaseProfile> extends MongoRepository<P, String>, AccountDeletion.Profiles {
    Optional<P> findByUserId(String userId);
    Optional<P> findFirstByEmail(String email);
    Optional<P> findFirstByFirebaseUid(String firebaseUid);
    Optional<P> findFirstByGoogleId(String googleId);
    @Override
    Optional<P> findFirstByFacebookId(String facebookId);
}
