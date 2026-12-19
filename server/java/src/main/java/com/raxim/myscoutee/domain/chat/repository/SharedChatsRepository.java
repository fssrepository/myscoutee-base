package com.raxim.myscoutee.domain.chat.repository;

import java.util.List;
import java.util.Optional;

import org.springframework.data.mongodb.repository.MongoRepository;

import com.raxim.myscoutee.domain.chat.document.Chat;

@org.springframework.data.repository.NoRepositoryBean
public interface SharedChatsRepository extends MongoRepository<Chat, String> {
    List<Chat> findByOwnerUserId(String ownerUserId);
    List<Chat> findByOwnerUserIdAndChannelTypeAndMemberIdsContaining(String ownerUserId, String channelType, String memberId);

    Optional<Chat> findByOwnerUserIdAndChatId(String ownerUserId, String chatId);

    List<Chat> findByChatId(String chatId);

    List<Chat> findByMemberIdsContaining(String userId);
}
