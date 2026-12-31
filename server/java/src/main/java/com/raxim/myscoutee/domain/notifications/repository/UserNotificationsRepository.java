package com.raxim.myscoutee.domain.notifications.repository;

import java.util.Optional;

import org.springframework.data.mongodb.repository.MongoRepository;

import com.raxim.myscoutee.domain.notifications.document.UserNotification;

public interface UserNotificationsRepository extends MongoRepository<UserNotification, String> {
    @org.springframework.data.mongodb.repository.Query("{'_id': ?0, 'recipientUserId': ?1, 'hiddenByBlock': {$ne: true}}")
    Optional<UserNotification> findByIdAndRecipientUserId(String id, String recipientUserId);

    long deleteAllByRecipientUserId(String recipientUserId);
}
