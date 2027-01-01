package com.raxim.myscoutee.domain.chat.repository;

import java.util.List;
import java.util.Optional;

import org.springframework.data.mongodb.repository.MongoRepository;
import org.springframework.data.mongodb.repository.Query;

import com.raxim.myscoutee.domain.chat.document.Chat;

@org.springframework.data.repository.NoRepositoryBean
public interface SharedChatsRepository extends MongoRepository<Chat, String> {
    @Query("{'archivedAtIso': {$ne: null}, '$or': [{'ownerUserId': ?0}, {'memberIds': ?0}, {'lastSenderId': ?0}, {'lastSubjectUserId': ?0}]}")
    List<Chat> findArchivedForPurge(String userId);

    @Query("{'ownerUserId': ?0, 'archivedAtIso': null}")
    List<Chat> findByOwnerUserId(String ownerUserId);
    @Query("{'ownerUserId': ?0, 'channelType': ?1, 'memberIds': ?2, 'archivedAtIso': null}")
    List<Chat> findByOwnerUserIdAndChannelTypeAndMemberIdsContaining(String ownerUserId, String channelType, String memberId);

    @Query("{'ownerUserId': ?0, 'chatId': ?1, 'archivedAtIso': null}")
    Optional<Chat> findByOwnerUserIdAndChatId(String ownerUserId, String chatId);

    @Query("{'chatId': ?0, 'archivedAtIso': null}")
    List<Chat> findByChatId(String chatId);

    @Query("{'memberIds': ?0, 'archivedAtIso': null}")
    List<Chat> findByMemberIdsContaining(String userId);
}
