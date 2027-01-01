package com.raxim.myscoutee.domain.chat.repository;

import java.util.List;
import java.util.Optional;

import org.springframework.data.domain.Pageable;
import org.springframework.data.mongodb.repository.MongoRepository;
import org.springframework.data.mongodb.repository.Query;

import com.raxim.myscoutee.domain.chat.document.ChatMessage;

public interface ChatMessagesRepository extends MongoRepository<ChatMessage, String> {
    @Query("{ 'chatId': ?0, 'senderAvatar.id': ?1, 'deletedAtIso': { $in: [null, ''] }, 'attachments.type': ?2 }")
    List<ChatMessage> findActiveSharesBySender(String chatId, String userId, String kind);

    @Query(value = "{ 'chatId': ?0 }", sort = "{ 'sentAtIso': -1, 'id': -1 }")
    List<ChatMessage> findByChatIdOrderBySentAtIsoDesc(String chatId, Pageable pageable);

    // The unique (chatId, id) key remains stable across redactions and tied send times.
    @Query(value = "{ 'chatId': ?0, 'id': { '$gt': ?1 } }", sort = "{ 'id': 1 }")
    List<ChatMessage> privacyBatch(String chatId, String afterId, Pageable limit);

    @Query("{ 'chatId': ?0, 'replyTo.id': { '$in': ?1 } }")
    @org.springframework.data.mongodb.repository.Update("{ '$set': { 'replyTo.sender': ?2, 'replyTo.text': ?3 }, '$unset': { 'replyTo.senderId': '', 'replyTo.subjectUserId': '' } }")
    long redactReplies(String chatId, List<String> ids, String sender, String text);

    @Query("{ 'chatId': ?0, 'id': ?1, 'replyTo.id': ?2, 'replyTo.sender': '', 'replyTo.text': '' }")
    @org.springframework.data.mongodb.repository.Update("{ '$set': { 'replyTo.sender': ?3, 'replyTo.text': ?4, "
            + "'replyTo.senderId': ?5, 'replyTo.subjectUserId': ?6 } }")
    long fillPendingReply(String chatId, String id, String sourceId, String sender, String text,
            String senderId, String subjectUserId);

    long countByChatId(String chatId);

    @Query(value = "{ 'chatId': ?0, '$or': [{ 'sentAtIso': { '$gt': ?1 } },"
            + " { 'sentAtIso': ?1, 'id': { '$gt': ?2 } }] }", count = true)
    long countNewerMessages(String chatId, String sentAtIso, String messageId);

    @Query("{ 'chatId': ?0, 'id': ?1 }")
    Optional<ChatMessage> findByChatIdAndMessageId(String chatId, String messageId);

    @Query("{ 'chatId': ?0, 'id': { $in: ?1 } }")
    List<ChatMessage> findByChatIdAndMessageIds(String chatId, java.util.Collection<String> messageIds);

    List<ChatMessage> findByMessageAttachmentKeys(String attachmentKey);

    @Query(value = "{ 'messageSenderUserIds': ?0 }", fields = "{ 'chatId': 1, '_id': 0 }")
    List<ChatMessage> findByMessageSenderUserIds(String userId);

    @Query(value = "{ 'messageReadByUserIds': ?0 }", fields = "{ 'chatId': 1, '_id': 0 }")
    List<ChatMessage> findByMessageReadByUserIds(String userId);

    @Query(value = "{ 'messageReactionUserIds': ?0 }", fields = "{ 'chatId': 1, '_id': 0 }")
    List<ChatMessage> findByMessageReactionUserIds(String userId);

    @Query(value = "{ 'pollVoterUserIds': ?0 }", fields = "{ 'chatId': 1, '_id': 0 }")
    List<ChatMessage> findByPollVoterUserIds(String userId);

    default List<ChatMessage> findByMessageAttachmentTypeAndEntityId(String type, String entityId) {
        return findByMessageAttachmentKeys(ChatMessage.messageAttachmentKey(type, entityId));
    }

    default List<ChatMessage> findByMessageSenderUserId(String userId) {
        return findByMessageSenderUserIds(normalize(userId));
    }

    default List<ChatMessage> findByMessageReadByUserId(String userId) {
        return findByMessageReadByUserIds(normalize(userId));
    }

    default List<ChatMessage> findByMessageReactionUserId(String userId) {
        return findByMessageReactionUserIds(normalize(userId));
    }

    default List<ChatMessage> findByPollVoterUserId(String userId) {
        return findByPollVoterUserIds(normalize(userId));
    }

    private static String normalize(String value) {
        return value == null ? "" : value.trim();
    }
}
