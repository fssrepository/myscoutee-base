package com.raxim.myscoutee.domain.chat.service;

import static com.raxim.myscoutee.domain.chat.service.ChatRecordValues.*;
import com.raxim.myscoutee.domain.chat.document.ContactChatAccess;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatHeaderSyncResponseDto;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BiPredicate;
import jakarta.annotation.PreDestroy;
import org.bson.Document;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.http.HttpStatus;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.domain.chat.api.ChatDirectory;
import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.chat.document.ChatMessage;
import com.raxim.myscoutee.domain.accounts.api.ProfileSummary;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatAvatarRecord;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatMessageAttachmentRecord;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatMessageReactionRecord;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatMessageReplyRecord;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatReadAvatarRecord;
import com.raxim.myscoutee.domain.chat.document.Chat.SupportCaseAssigneeRecord;
import com.raxim.myscoutee.domain.chat.document.Chat.SupportCaseRecord;
import com.raxim.myscoutee.domain.accounts.api.PushDestination;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageAttachmentDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageReplyDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatReadAvatarDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatReadReceiptDto;
import com.raxim.myscoutee.domain.chat.repository.ChatMessagesRepository;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.domain.chat.mapper.ChatMessageMapper;
import com.raxim.myscoutee.domain.chat.repository.SharedChatsRepository;
import com.raxim.myscoutee.domain.accounts.api.SelectedProfile;
import com.raxim.myscoutee.domain.administration.api.TelemetryRecords;
import org.springframework.data.mongodb.core.query.Update;
import com.raxim.myscoutee.common.mongo.OffsetPageRequest;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatDeviceDeleteRequestDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatDeviceUpsertRequestDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatMessagesPageResponseDto;
import com.raxim.myscoutee.domain.accounts.api.AccountDevices;
import com.raxim.myscoutee.domain.accounts.api.ChatCounters;
import com.raxim.myscoutee.domain.notifications.api.ChatNotifications;

/** Message operations shared by support and resource conversations. */
public abstract class ChatOperations<Profiles extends ProfileSummary.Lookup, Permissions extends AccessPermissions, T> {
    private final ChatCounters.Lookup<T> counterLookup;
    private static final Logger LOGGER = LoggerFactory.getLogger("com.raxim.myscoutee.domain.chat.service.ChatService");
    static final DateTimeFormatter CHAT_TIME_FORMATTER = DateTimeFormatter.ofPattern("h:mm a", Locale.US)
            .withZone(ZoneId.systemDefault());
    static final String SUPPORT_CASE_STATUS_PENDING = "pending";
    static final String SUPPORT_CASE_STATUS_WARNED = "warned";
    static final String SUPPORT_CASE_STATUS_PICKED = "picked";
    static final String SUPPORT_CASE_STATUS_SOLVED = "solved";
    static final String SUPPORT_CASE_STATUS_BLOCKED = "blocked";
    static final String SUPPORT_CASE_FILTER_ALL = "all";
    static final int DEFAULT_CHAT_MESSAGES_PAGE_SIZE = 20;
    static final int MAX_CHAT_MESSAGES_PAGE_SIZE = 100;
    private final ExecutorService chatWriteExecutor = Executors.newVirtualThreadPerTaskExecutor();
    final SharedChatsRepository chatsRepository;
    final ChatMessagesRepository chatMessagesRepository;
    final MongoTemplate mongoTemplate;
    final Profiles profileDirectory;
    final Permissions accessControlService;
    final ChatMessageMapper chatMessageMapper;
    final SelectedProfile selectedProfile;
    final ChatStreamPublisher chatStreamPublisher;
    final ChatPushNotificationService chatPushNotificationService;
    final TelemetryRecords adminTelemetryService;

    final AccountDevices accountDevices;
    final ChatCounters chatCounters;
    final ChatNotifications userNotificationService;

    ChatOperations(
            SharedChatsRepository chatsRepository,
            ChatMessagesRepository chatMessagesRepository,
            MongoTemplate mongoTemplate,
            Profiles profileDirectory,
            Permissions accessControlService,
            ChatMessageMapper chatMessageMapper,
            SelectedProfile selectedProfile,
            ChatStreamPublisher chatStreamPublisher,
            ChatPushNotificationService chatPushNotificationService,
            TelemetryRecords adminTelemetryService,
            AccountDevices accountDevices,
            ChatCounters chatCounters,
            ChatNotifications userNotificationService,
            ChatCounters.Lookup<T> counterLookup) {
        this.counterLookup = counterLookup;
        this.accountDevices = accountDevices;
        this.chatCounters = chatCounters;
        this.userNotificationService = userNotificationService;
        this.chatsRepository = chatsRepository;
        this.chatMessagesRepository = chatMessagesRepository;
        this.mongoTemplate = mongoTemplate;
        this.profileDirectory = profileDirectory;
        this.accessControlService = accessControlService;
        this.chatMessageMapper = chatMessageMapper;
        this.selectedProfile = selectedProfile;
        this.chatStreamPublisher = chatStreamPublisher;
        this.chatPushNotificationService = chatPushNotificationService;
        this.adminTelemetryService = adminTelemetryService;
    }

    abstract boolean hasChatAccess(Chat chat, String userId);

    abstract List<Chat> updateChatSummaries(
            List<Chat> chatDocuments, ChatMessage message, String lastSenderId, boolean clearUnreadForSender);

    @PreDestroy
    void shutdownChatWriteExecutor() {
        chatWriteExecutor.shutdownNow();
    }

    public ChatMessageDto sendMessage(String chatId, String requestedUserId, String text) {
        return sendMessage(chatId, requestedUserId, text, null, null, List.of());
    }

    public ChatMessageDto sendMessage(String chatId, String requestedUserId, String text, String clientId) {
        return sendMessage(chatId, requestedUserId, text, clientId, null, List.of());
    }

    public ChatMessageDto postSystemMessage(String chatId, String text, String systemType) {
        String normalizedChatId = normalizeId(chatId);
        String normalizedText = normalizeText(text);
        if (!StringUtils.hasText(normalizedChatId) || !StringUtils.hasText(normalizedText)) {
            return null;
        }
        List<Chat> chatDocuments = ensureOwnerCopies(chatsRepository.findByChatId(normalizedChatId));
        if (chatDocuments.isEmpty()) {
            return null;
        }

        ChatMessage message = buildSystemMessage(normalizedText, systemType);
        ChatStreamEvent streamEvent = messageEvent(normalizedChatId, message, chatDocuments);
        message.setChatId(normalizedChatId);
        message.setMongoId(ChatMessage.buildMongoId(normalizedChatId, message.getId()));
        message.refreshMessageSearchFields();
        chatMessagesRepository.save(message);
        CompletableFuture<Boolean> redisPublish = publishChatEventAsync(streamEvent);
        List<Chat> updatedDocuments = updateChatSummaries(chatDocuments, message, "", false);
        observeChatEventPublish(redisPublish, streamEvent);
        chatPushNotificationService.notifyRecipients(updatedDocuments, streamEvent);
        adminTelemetryService.record("chat.message.system", "chats", normalizedChatId, "system");
        return chatMessageMapper.toDto(message, "");
    }

    public ChatMessageDto sendMessage(
            String chatId,
            String requestedUserId,
            String text,
            String clientId,
            ChatMessageReplyDto replyTo,
            List<ChatMessageAttachmentDto> attachments) {
        String normalizedText = normalizeText(text);
        List<ChatMessageAttachmentRecord> normalizedAttachments = normalizeAttachments(attachments);
        if (!StringUtils.hasText(normalizedText) && normalizedAttachments.isEmpty()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Chat message text is required.");
        }
        String normalizedChatId = normalizeId(chatId);
        if (!StringUtils.hasText(normalizedChatId)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Chat not found.");
        }
        String userId = resolveChatActor(normalizedChatId, requireResolvedUserId(requestedUserId));
        if (!accessControlService.canCurrentActorCreateChatMessage(userId, normalizedChatId)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Authenticated user is not allowed to post in this chat.");
        }

        ChatDocumentsSnapshot accessSnapshot = requireChatAccessForSend(normalizedChatId, userId);
        ProfileSummary sender = findUser(userId);
        ChatMessage message = buildMessage(sender, userId, normalizedText, clientId, normalizeReply(replyTo), normalizedAttachments);
        return persistChatMessage(accessSnapshot, userId, message);
    }

    ChatMessageDto persistChatMessage(
            ChatDocumentsSnapshot accessSnapshot,
            String userId,
            ChatMessage message) {
        List<Chat> chatDocuments = chatDocumentsForMutation(accessSnapshot, userId);
        message.setChatId(accessSnapshot.chatId());
        message.setMongoId(ChatMessage.buildMongoId(accessSnapshot.chatId(), message.getId()));
        var quote = ChatPrivacyService.stageReply(message);
        message.refreshMessageSearchFields();
        try {
            if (StringUtils.hasText(message.getClientId())) {
                try {
                    chatMessagesRepository.insert(message);
                } catch (DuplicateKeyException duplicate) {
                    var previous = chatMessagesRepository.findByChatIdAndMessageId(accessSnapshot.chatId(), message.getId())
                            .orElseThrow(() -> new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Stored message unavailable."));
                    return messageForViewer(previous, userId, accessSnapshot.viewerChat());
                }
            } else {
                chatMessagesRepository.save(message);
            }
        } catch (org.springframework.dao.DataAccessException unavailable) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Message storage unavailable.", unavailable);
        }
        ChatPrivacyService.finishReply(chatMessagesRepository, message, quote);
        ChatStreamEvent streamEvent = messageEvent(accessSnapshot.chatId(), message, chatDocuments);
        CompletableFuture<Boolean> redisPublish = publishChatEventAsync(streamEvent);
        List<Chat> updatedDocuments = updateChatSummaries(chatDocuments, message, userId, true);
        observeChatEventPublish(redisPublish, streamEvent);
        chatPushNotificationService.notifyRecipients(updatedDocuments, streamEvent);
        adminTelemetryService.record("chat.message.sent", "chats", accessSnapshot.chatId(), userId);
        return messageForViewer(message, userId, accessSnapshot.viewerChat());
    }

    public ChatMessageDto editMessage(String chatId, String requestedUserId, String messageId, String text) {
        String normalizedText = normalizeText(text);
        if (!StringUtils.hasText(normalizedText)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Chat message text is required.");
        }
        return mutateMessage(chatId, requestedUserId, messageId, accessControlService::canCurrentActorEditChatMessage, (message, userId, user) -> {
            requireOwnMessage(message, userId);
            if (StringUtils.hasText(message.getDeletedAtIso())) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Deleted messages cannot be edited.");
            }
            if (normalizedText.equals(message.getText())) return false;
            message.getPreviousText().add(new ChatMessage.TextVersion(message.getText(), message.getEditedAtIso()));
            message.setText(normalizedText);
            message.setEditedAtIso(Instant.now().toString());
            return true;
        });
    }

    public ChatMessageDto deleteMessage(String chatId, String requestedUserId, String messageId) {
        return mutateMessage(chatId, requestedUserId, messageId, accessControlService::canCurrentActorDeleteChatMessage, (message, userId, user) -> {
            requireOwnMessage(message, userId);
            message.getPreviousText().clear();
            message.setText("");
            message.setDeletedAtIso(Instant.now().toString());
            message.setDeletedByUserId(userId);
            message.setDeletedByName(resolveUserName(user, userId));
            message.setReactions(new ArrayList<>());
            message.setReadBy(new ArrayList<>());
            message.setAttachments(new ArrayList<>());
            message.setReplyTo(null);
            message.setEditedAtIso(null);
            message.setPinnedAtIso(null);
            message.setPinnedByUserId(null);
            return true;
        });
    }

    public ChatMessageDto pinMessage(String chatId, String requestedUserId, String messageId, Boolean pinned) {
        return mutateMessage(chatId, requestedUserId, messageId, accessControlService::canCurrentActorPinChatMessage, (message, userId, user) -> {
            if (Boolean.TRUE.equals(pinned)) {
                message.setPinnedAtIso(Instant.now().toString());
                message.setPinnedByUserId(userId);
            } else {
                message.setPinnedAtIso(null);
                message.setPinnedByUserId(null);
            }
            return true;
        });
    }

    public ChatMessageDto reactToMessage(String chatId, String requestedUserId, String messageId, String emoji) {
        return mutateMessage(chatId, requestedUserId, messageId, accessControlService::canCurrentActorManageChatReaction, (message, userId, user) -> {
            String normalizedEmoji = normalizeText(emoji);
            List<ChatMessageReactionRecord> reactions = new ArrayList<>();
            for (ChatMessageReactionRecord reaction : safeReactions(message.getReactions())) {
                if (!userId.equals(normalizeId(reaction.getUserId()))) {
                    reactions.add(copyReactionRecords(List.of(reaction)).get(0));
                }
            }
            if (StringUtils.hasText(normalizedEmoji)) {
                ChatMessageReactionRecord reaction = new ChatMessageReactionRecord();
                reaction.setEmoji(normalizedEmoji);
                reaction.setUserId(userId);
                reaction.setUserName(resolveUserName(user, userId));
                reaction.setUserInitials(resolveUserInitials(user, userId));
                reaction.setUserGender(resolveUserGender(user));
                reaction.setReactedAtIso(Instant.now().toString());
                reactions.add(reaction);
            }
            message.setReactions(reactions);
            return true;
        });
    }

    public ChatMessageDto updateMessageAttachments(
            String chatId,
            String requestedUserId,
            String messageId,
            List<ChatMessageAttachmentDto> attachments) {
        return mutateMessage(chatId, requestedUserId, messageId, accessControlService::canCurrentActorAddChatAttachment, (message, userId, user) -> {
            if (StringUtils.hasText(message.getDeletedAtIso())) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Deleted messages cannot be updated.");
            }
            mergePollVotes(message, normalizeAttachments(attachments), userId);
            return true;
        });
    }

    void mergePollVotes(ChatMessage message, List<ChatMessageAttachmentRecord> submitted, String actor) {
        boolean matched = false;
        for (var poll : submitted) {
            if (!"poll".equals(poll.getType())) continue;
            for (var stored : safeAttachments(message.getAttachments())) {
                if (stored == null || !"poll".equals(stored.getType()) || !Objects.equals(stored.getId(), poll.getId())) continue;
                matched = true;
                applyPollVote(stored, poll, actor);
                break;
            }
        }
        if (!matched) message.setAttachments(submitted);
    }

    private void applyPollVote(ChatMessageAttachmentRecord stored, ChatMessageAttachmentRecord incoming, String actor) {
        Document root;
        Document submitted;
        try {
            root = Document.parse(safeText(stored.getDescription()));
            submitted = Document.parse(safeText(incoming.getDescription()));
        } catch (IllegalArgumentException | org.bson.json.JsonParseException | org.bson.BsonInvalidOperationException invalid) {
            return;
        }
        if (!(root.get("options") instanceof List<?> options)) return;
        String choice = "";
        Document selected = null;
        if (submitted.get("options") instanceof List<?> choices) {
            for (var option : choices) {
                if (!(option instanceof Document row) || !(row.get("votes") instanceof List<?> votes)) continue;
                for (var vote : votes) {
                    if (vote instanceof Document voter && actor.equals(Objects.toString(voter.get("userId"), "").trim())) {
                        choice = Objects.toString(row.get("id"), "").trim();
                        selected = voter;
                    }
                }
            }
        }
        boolean changed = false;
        for (var option : options) {
            if (!(option instanceof Document row)) continue;
            List<?> votes = row.get("votes") instanceof List<?> list ? list : List.of();
            var others = new ArrayList<Object>(votes);
            boolean removed = others.removeIf(v -> v instanceof Document voter
                    && actor.equals(Objects.toString(voter.get("userId"), "").trim()));
            if (!choice.isEmpty() && choice.equals(Objects.toString(row.get("id"), "").trim())) {
                others.add(selected);
            } else if (!removed) continue;
            row.put("votes", others);
            changed = true;
        }
        if (changed) stored.setDescription(root.toJson());
    }

    public void sendTypingSignal(String chatId, String requestedUserId, Boolean typing) {
        String userId = resolveChatActor(chatId, requireResolvedUserId(requestedUserId));
        ChatDocumentsSnapshot snapshot = requireChat(chatId, userId);
        ProfileSummary user = findUser(userId);
        publishActivity(snapshot, ChatStreamEvent.typing(
                snapshot.chatId(),
                userId,
                resolveUserName(user, userId),
                resolveUserInitials(user, userId),
                resolveUserGender(user),
                Boolean.TRUE.equals(typing)));
    }

    public boolean hasChatAccess(String chatId, String userId) {
        String normalizedChatId = normalizeId(chatId);
        String normalizedUserId = resolveChatActor(normalizedChatId, normalizeId(userId));
        if (!StringUtils.hasText(normalizedChatId) || !StringUtils.hasText(normalizedUserId)) {
            return false;
        }
        Chat viewerChat = chatsRepository
                .findByOwnerUserIdAndChatId(normalizedUserId, normalizedChatId)
                .orElse(null);
        if (viewerChat != null) {
            return hasChatAccess(viewerChat, normalizedUserId);
        }
        return chatsRepository.findByChatId(normalizedChatId).stream()
                .anyMatch(chat -> hasChatAccess(chat, normalizedUserId));
    }

    static PushDestination destination(String firebaseToken, String huaweiToken) {
        try {
            return PushDestination.of(firebaseToken, huaweiToken);
        } catch (IllegalArgumentException invalid) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid device push destination.");
        }
    }

    ChatDocumentsSnapshot requireChat(String chatId, String userId) {
        return requireChat(chatId, userId, false);
    }

    ChatDocumentsSnapshot requireChat(String chatId, String userId, boolean prepareOwnerCopies) {
        String normalizedChatId = normalizeId(chatId);
        if (!StringUtils.hasText(normalizedChatId)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Chat not found.");
        }
        List<Chat> chatDocuments = chatsRepository.findByChatId(normalizedChatId);
        Chat viewerChat = findOwnerChat(chatDocuments, userId);
        boolean allowed = viewerChat != null ? hasChatAccess(viewerChat, userId)
                : chatDocuments.stream().anyMatch(chat -> hasChatAccess(chat, userId));
        if (!allowed) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Chat not found.");
        }
        if (prepareOwnerCopies) {
            Chat direct = viewerChat == null ? chatDocuments.getFirst() : viewerChat;
            if ("contact".equals(direct.getChannelType()) && !Boolean.TRUE.equals(direct.getContactGroup())) {
                var members = safeMemberIds(direct.getMemberIds()).stream().map(ChatRecordValues::normalizeId)
                        .filter(StringUtils::hasText).distinct().toList();
                if (members.size() == 2) {
                    for (String peer : members) {
                        if (!peer.equals(userId)) requireContactChatConsent(userId, peer);
                    }
                }
            }
            chatDocuments = ensureOwnerCopies(chatDocuments);
            viewerChat = findOwnerChat(chatDocuments, userId);
        }
        if (prepareOwnerCopies && viewerChat == null) {
            Chat baseChat = chatDocuments.get(0);
            Chat createdViewerChat = createOwnerCopy(baseChat, userId);
            chatsRepository.save(createdViewerChat);
            chatDocuments = new ArrayList<>(chatDocuments);
            chatDocuments.add(createdViewerChat);
            viewerChat = createdViewerChat;
        }
        return new ChatDocumentsSnapshot(normalizedChatId, viewerChat, chatDocuments);
    }

    ChatDocumentsSnapshot requireChatAccessForSend(String chatId, String userId) {
        return requireChatForWrite(chatId, userId, true);
    }

    private ChatDocumentsSnapshot requireChatForWrite(String chatId, String userId, boolean prepareCopies) {
        try {
            return requireChat(chatId, userId, prepareCopies);
        } catch (ResponseStatusException denied) {
            if (denied.getStatusCode() != HttpStatus.NOT_FOUND) throw denied;
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Chat access denied.");
        } catch (org.springframework.dao.DataAccessException error) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Message storage unavailable.", error);
        }
    }

    ContactChatAccess requireContactChatConsent(String actor, String target) {
        var consent = mongoTemplate.findById(ContactChatAccess.pairId(actor, target),
                ContactChatAccess.class);
        if (consent == null || !"approved".equals(consent.status()))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Direct chat access requires approval.");
        return consent;
    }

    List<Chat> chatDocumentsForMutation(ChatDocumentsSnapshot snapshot, String userId) {
        if (snapshot != null && snapshot.chatDocuments() != null && !snapshot.chatDocuments().isEmpty()) {
            return snapshot.chatDocuments();
        }
        return requireChatAccessForSend(snapshot == null ? "" : snapshot.chatId(), userId).chatDocuments();
    }

    List<Chat> ensureOwnerCopies(List<Chat> chatDocuments) {
        if (chatDocuments == null || chatDocuments.isEmpty()) {
            return List.of();
        }
        Map<String, List<Chat>> chatsByChatId = groupChatsByChatId(chatDocuments);

        List<Chat> created = new ArrayList<>();
        for (List<Chat> chatsWithSameId : chatsByChatId.values()) {
            if (chatsWithSameId.isEmpty()) {
                continue;
            }
            Chat baseChat = chatsWithSameId.get(0);
            String chatId = normalizeId(baseChat.getChatId());
            if (!StringUtils.hasText(chatId)) {
                continue;
            }
            Set<String> ownerUserIds = new LinkedHashSet<>();
            Set<String> participantUserIds = new LinkedHashSet<>();
            for (Chat chat : chatsRepository.findByChatId(chatId)) {
                if (chat != null && StringUtils.hasText(chat.getOwnerUserId())) {
                    ownerUserIds.add(normalizeId(chat.getOwnerUserId()));
                }
            }
            collectChatOwnersAndParticipants(chatsWithSameId, ownerUserIds, participantUserIds);
            for (String participantUserId : participantUserIds) {
                if (ownerUserIds.contains(participantUserId)) {
                    continue;
                }
                Chat createdChat = createOwnerCopy(baseChat, participantUserId);
                created.add(createdChat);
                chatsWithSameId.add(createdChat);
                ownerUserIds.add(participantUserId);
            }
        }
        if (!created.isEmpty()) {
            chatsRepository.saveAll(created);
        }
        return flattenChatGroups(chatsByChatId);
    }

    Map<String, List<Chat>> groupChatsByChatId(List<Chat> chatDocuments) {
        Map<String, List<Chat>> chatsByChatId = new LinkedHashMap<>();
        for (Chat chat : chatDocuments == null ? List.<Chat>of() : chatDocuments) {
            if (chat == null || !StringUtils.hasText(chat.getChatId())) {
                continue;
            }
            String chatId = normalizeId(chat.getChatId());
            chatsByChatId.computeIfAbsent(chatId, key -> new ArrayList<>()).add(chat);
        }
        return chatsByChatId;
    }

    void collectChatOwnersAndParticipants(
            List<Chat> chatsWithSameId,
            Set<String> ownerUserIds,
            Set<String> participantUserIds) {
        for (Chat chat : chatsWithSameId == null ? List.<Chat>of() : chatsWithSameId) {
            if (StringUtils.hasText(chat.getOwnerUserId())) {
                String ownerUserId = normalizeId(chat.getOwnerUserId());
                ownerUserIds.add(ownerUserId);
                participantUserIds.add(ownerUserId);
            }
            for (String memberId : chat.getMemberIds() == null ? List.<String>of() : chat.getMemberIds()) {
                if (StringUtils.hasText(memberId)) {
                    participantUserIds.add(normalizeId(memberId));
                }
            }
        }
    }

    List<Chat> flattenChatGroups(Map<String, List<Chat>> chatsByChatId) {
        List<Chat> flattened = new ArrayList<>();
        for (List<Chat> sameChatId : chatsByChatId.values()) {
            flattened.addAll(sameChatId);
        }
        return flattened;
    }

    Criteria unreadMessageCriteria(String chatId, String viewerUserId) {
        return new Criteria().andOperator(
                Criteria.where("chatId").is(chatId),
                Criteria.where("senderAvatar.id").ne(viewerUserId),
                Criteria.where("messageReadByUserIds").ne(viewerUserId),
                new Criteria().orOperator(
                        Criteria.where("deletedAtIso").exists(false),
                        Criteria.where("deletedAtIso").is(null),
                        Criteria.where("deletedAtIso").is("")));
    }

    ChatMessageDto mutateMessage(
            String chatId,
            String requestedUserId,
            String messageId,
            BiPredicate<String, String> policyGuard,
            ChatMessageMutator mutator) {
        String normalizedMessageId = normalizeId(messageId);
        if (!StringUtils.hasText(normalizedMessageId)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Message id is required.");
        }
        String normalizedChatId = normalizeId(chatId);
        if (!StringUtils.hasText(normalizedChatId)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Chat not found.");
        }
        String userId = resolveChatActor(normalizedChatId, requireResolvedUserId(requestedUserId));
        if (!policyGuard.test(userId, normalizedChatId)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Authenticated user is not allowed to change messages in this chat.");
        }
        ChatDocumentsSnapshot snapshot = requireChatForWrite(normalizedChatId, userId, false);
        ProfileSummary user;
        ChatMessage message;
        try {
            user = findUser(userId);
            message = chatMessagesRepository.findByChatIdAndMessageId(snapshot.chatId(), normalizedMessageId)
                    .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Message not found."));
        } catch (org.springframework.dao.DataAccessException unavailable) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Message storage unavailable.", unavailable);
        }
        String previousDeletion = message.getDeletedAtIso();
        Query version = messageVersion(message);
        if (!mutator.apply(message, userId, user)) {
            return messageForViewer(message, userId, snapshot.viewerChat());
        }
        message.refreshMessageSearchFields();
        saveChange(version, message, !Objects.equals(previousDeletion, message.getDeletedAtIso()));
        refreshChatSummaries(snapshot.chatId());
        publishChatEvent(messageEvent(snapshot.chatId(), message, snapshot.chatDocuments()));
        return messageForViewer(message, userId, snapshot.viewerChat());
    }

    static Query messageVersion(ChatMessage message) {
        Criteria version = Criteria.where("_id").is(message.getMongoId()).and("chatId").is(message.getChatId());
        matchTimestamp(version.and("editedAtIso"), message.getEditedAtIso());
        matchTimestamp(version.and("deletedAtIso"), message.getDeletedAtIso());
        if (message.getReplyTo() != null) version.and("replyTo.text").is(message.getReplyTo().getText());
        return Query.query(version);
    }

    private static void matchTimestamp(Criteria field, String timestamp) {
        if (timestamp == null || timestamp.isEmpty()) field.in(null, "");
        else field.is(timestamp);
    }

    void saveChange(Query version, ChatMessage message, boolean deleting) {
        try {
            if (mongoTemplate.replace(version, message).getMatchedCount() == 0) {
                throw new ResponseStatusException(HttpStatus.CONFLICT, "The message changed before it could be saved.");
            }
            if (deleting) {
                ChatPrivacyService.redactReplies(chatMessagesRepository, message.getChatId(), List.of(message.getId()));
                Query archived = Query.query(Criteria.where("chatId").is(message.getChatId())
                        .and("archivedAtIso").ne(null).and("lastMessageId").is(message.getId()));
                Update hide = new Update().set("lastMessage", ChatPrivacyService.UNAVAILABLE)
                        .set("lastSenderId", "").unset("lastSubjectUserId");
                mongoTemplate.updateMulti(archived, hide, Chat.class);
            }
        } catch (org.springframework.dao.DataAccessException error) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Message storage unavailable.", error);
        }
    }

    void requireOwnMessage(ChatMessage message, String userId) {
        ChatAvatarRecord senderAvatar = message == null ? null : message.getSenderAvatar();
        String senderId = senderAvatar == null ? "" : normalizeId(senderAvatar.getId());
        if (!userId.equals(senderId)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Only your own messages can be changed.");
        }
    }

    void refreshChatSummaries(String chatId) {
        try {
            var latest = chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(chatId, PageRequest.of(0, 1));
            if (latest.isEmpty()) return;
            var preview = new Chat();
            ChatMessageMapper.applyPreview(preview, latest.getFirst());
            preview.setDateIso(latest.getFirst().getSentAtIso());
            var active = Query.query(Criteria.where("chatId").is(chatId).and("archivedAtIso").is(null));
            Update update = previewUpdate(preview);
            if (StringUtils.hasText(preview.getLastSubjectUserId())) {
                update.set("lastSubjectUserId", preview.getLastSubjectUserId());
            } else {
                update.unset("lastSubjectUserId");
            }
            mongoTemplate.updateMulti(active, update, Chat.class);
        } catch (org.springframework.dao.DataAccessException unavailable) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Chat preview unavailable.", unavailable);
        }
    }

    static Update previewUpdate(Chat preview) {
        return new Update()
                .set("lastMessageId", preview.getLastMessageId())
                .set("lastMessage", preview.getLastMessage())
                .set("lastSenderId", preview.getLastSenderId())
                .set("dateIso", preview.getDateIso())
                .inc("revision", 1L);
    }

    @FunctionalInterface
    private interface ChatMessageMutator {
        boolean apply(ChatMessage message, String userId, ProfileSummary user);
    }

    record ChatCounterChange(Chat chat, int delta) {
    }

    boolean addReader(ChatMessage message, ChatReadAvatarRecord reader) {
        if (message == null || reader == null || !StringUtils.hasText(reader.getId())) {
            return false;
        }
        List<ChatReadAvatarRecord> readBy = new ArrayList<>(safeReadBy(message.getReadBy()));
        for (ChatReadAvatarRecord existingReader : readBy) {
            if (existingReader != null && reader.getId().equals(normalizeId(existingReader.getId()))) {
                return false;
            }
        }
        readBy.add(copyReadAvatarRecord(reader));
        message.setReadBy(readBy);
        return true;
    }

    boolean hasReader(ChatMessage message, String viewerUserId) {
        String normalizedViewerUserId = normalizeId(viewerUserId);
        if (message == null || !StringUtils.hasText(normalizedViewerUserId)) {
            return false;
        }
        if (message.getMessageReadByUserIds().contains(normalizedViewerUserId)) return true;
        return safeReadBy(message.getReadBy()).stream()
                .map(ChatReadAvatarRecord::getId)
                .map(ChatRecordValues::normalizeId)
                .anyMatch(normalizedViewerUserId::equals);
    }

    Map<String, ProfileSummary> chatMemberUsers(Collection<Chat> records) {
        Set<String> memberIds = new LinkedHashSet<>();
        for (Chat record : records == null ? List.<Chat>of() : records) {
            if (record != null && StringUtils.hasText(record.getLastSubjectUserId())) {
                memberIds.add(normalizeId(record.getLastSubjectUserId()));
            }
            for (String memberId : safeMemberIds(record == null ? null : record.getMemberIds())) {
                String normalizedMemberId = normalizeId(memberId);
                if (StringUtils.hasText(normalizedMemberId)) {
                    memberIds.add(normalizedMemberId);
                }
            }
        }
        if (memberIds.isEmpty()) {
            return Map.of();
        }
        Map<String, ProfileSummary> usersById = new LinkedHashMap<>();
        for (ProfileSummary user : profileDirectory.findByUserIdIn(memberIds)) {
            String userId = normalizeId(user == null ? null : user.getUserId());
            if (StringUtils.hasText(userId)) {
                usersById.put(userId, user);
            }
        }
        return usersById;
    }

    ChatMessage buildMessage(
            ProfileSummary sender,
            String senderUserId,
            String text,
            String clientId,
            ChatMessageReplyRecord replyTo,
            List<ChatMessageAttachmentRecord> attachments) {
        Instant sentAt = Instant.now();
        ChatMessage message = new ChatMessage();
        message.setId(StringUtils.hasText(clientId)
                ? UUID.nameUUIDFromBytes((senderUserId + "\n" + clientId.trim()).getBytes(StandardCharsets.UTF_8)).toString()
                : UUID.randomUUID().toString());
        message.setClientId(normalizeText(clientId));
        message.setSender(resolveUserName(sender, senderUserId));
        message.setSenderAvatar(buildSenderAvatarRecord(sender, senderUserId));
        message.setText(text);
        message.setTime(CHAT_TIME_FORMATTER.format(sentAt));
        message.setSentAtIso(sentAt.toString());
        message.setMine(Boolean.FALSE);
        message.setReadBy(new ArrayList<>());
        message.setReplyTo(copyReplyRecord(replyTo));
        message.setReactions(new ArrayList<>());
        message.setAttachments(copyAttachmentRecords(attachments));
        return message;
    }

    ChatMessage buildSystemMessage(String text, String systemType) {
        Instant sentAt = Instant.now();
        ChatAvatarRecord avatar = new ChatAvatarRecord();
        avatar.setId("");
        avatar.setInitials("MS");
        avatar.setGender("system");
        ChatMessage message = new ChatMessage();
        message.setId(UUID.randomUUID().toString());
        message.setClientId(firstNonBlank(systemType, "system"));
        message.setSender("System");
        message.setSenderAvatar(avatar);
        message.setText(text);
        message.setTime(CHAT_TIME_FORMATTER.format(sentAt));
        message.setSentAtIso(sentAt.toString());
        message.setMine(Boolean.FALSE);
        message.setReadBy(new ArrayList<>());
        message.setReplyTo(null);
        message.setReactions(new ArrayList<>());
        message.setAttachments(new ArrayList<>());
        return message;
    }

    ChatStreamEvent toReadEvent(String chatId, ChatReadUpdate readUpdate) {
        return ChatStreamEvent.read(
                chatId,
                readUpdate.reader().id(),
                readUpdate.reader().initials(),
                readUpdate.reader().gender(),
                readUpdate.reader().imageUrl(),
                readUpdate.readMessageIds(),
                readUpdate.readAtIso(),
                readUpdate.unread());
    }

    ChatReadReceiptDto toReadReceiptDto(ChatReadUpdate readUpdate) {
        if (readUpdate == null || !readUpdate.changed()) {
            return null;
        }
        return new ChatReadReceiptDto(
                readUpdate.reader().id(),
                readUpdate.reader().initials(),
                readUpdate.reader().gender(),
                readUpdate.reader().imageUrl(),
                readUpdate.readMessageIds(),
                readUpdate.readAtIso(),
                readUpdate.unread());
    }

    void publishActivity(ChatDocumentsSnapshot snapshot, ChatStreamEvent event) {
        var recipients = new LinkedHashMap<String, Boolean>();
        for (var room : snapshot.chatDocuments()) {
            if (room != null && !StringUtils.hasText(room.getArchivedAtIso()) && StringUtils.hasText(room.getOwnerUserId())) {
                recipients.put(room.getOwnerUserId(), true);
            }
        }
        var viewer = snapshot.viewerChat();
        boolean direct = "contact".equals(viewer.getChannelType()) && !Boolean.TRUE.equals(viewer.getContactGroup())
                && snapshot.chatDocuments().size() <= 2;
        if (!direct && !recipients.isEmpty()) {
            try {
                recipients.keySet().removeAll(hiddenPeers(event.senderId(), recipients.keySet()));
            } catch (org.springframework.dao.DataAccessException unavailable) {
                return;
            }
        }
        if (!recipients.isEmpty()) publishChatEvent(event.forRecipients(null, recipients));
    }

    void publishChatEvent(ChatStreamEvent streamEvent) {
        chatStreamPublisher.publish(streamEvent);
    }

    CompletableFuture<Boolean> publishChatEventAsync(ChatStreamEvent streamEvent) {
        return chatStreamPublisher.publishAsync(streamEvent, chatWriteExecutor);
    }

    void observeChatEventPublish(CompletableFuture<Boolean> redisPublish, ChatStreamEvent streamEvent) {
        if (redisPublish == null) {
            return;
        }
        redisPublish.whenComplete((published, exception) -> {
            if (exception != null) {
                LOGGER.warn("Unable to publish chat event to Redis for chat {}.", streamEvent == null ? null : streamEvent.chatId(), exception);
                return;
            }
            if (!Boolean.TRUE.equals(published)) {
                LOGGER.warn("Chat event was persisted to Mongo but not published to Redis for chat {}.", streamEvent == null ? null : streamEvent.chatId());
            }
        });
    }

    Chat findOwnerChat(List<Chat> chats, String ownerUserId) {
        String normalizedOwnerUserId = normalizeId(ownerUserId);
        Chat selected = null;
        for (Chat chat : chats) {
            if (chat == null || !normalizedOwnerUserId.equals(normalizeId(chat.getOwnerUserId()))) {
                continue;
            }
            if (selected == null) {
                selected = chat;
                continue;
            }

            long candidateDate = sortableDate(chat.getDateIso());
            long selectedDate = sortableDate(selected.getDateIso());
            if (candidateDate > selectedDate) {
                selected = chat;
                continue;
            }
            if (candidateDate < selectedDate) {
                continue;
            }

            int candidateMessageCount = messageCount(chat);
            int selectedMessageCount = messageCount(selected);
            if (candidateMessageCount > selectedMessageCount) {
                selected = chat;
            }
        }
        return selected;
    }

    int messageCount(Chat chat) {
        if (chat == null) {
            return 0;
        }
        int transientMessageCount = safeMessages(chat.getMessages()).size();
        if (transientMessageCount > 0) {
            return transientMessageCount;
        }
        String chatId = normalizeId(chat.getChatId());
        if (!StringUtils.hasText(chatId)) {
            return 0;
        }
        return normalizeLongCount(chatMessagesRepository.countByChatId(chatId));
    }

    Chat createOwnerCopy(Chat baseChat, String ownerUserId) {
        Chat copy = copyChat(baseChat);
        copy.setMongoId(buildMongoId(ownerUserId, baseChat.getChatId()));
        copy.setOwnerUserId(ownerUserId);
        copy.setUnread(countUnreadMessages(baseChat.getChatId(), ownerUserId));
        return copy;
    }

    int countUnreadMessages(String chatId, String viewerUserId) {
        String normalizedChatId = normalizeId(chatId);
        String normalizedViewerUserId = normalizeId(viewerUserId);
        if (!StringUtils.hasText(normalizedChatId) || !StringUtils.hasText(normalizedViewerUserId)) {
            return 0;
        }
        Query unreadQuery = Query.query(Criteria.where("chatId").is(normalizedChatId)
                .and("senderAvatar.id").ne(normalizedViewerUserId)
                .and("readBy.id").ne(normalizedViewerUserId));
        return normalizeLongCount(mongoTemplate.count(unreadQuery, ChatMessage.class));
    }

    Chat copyChat(Chat source) {
        Chat copy = new Chat();
        copy.setMongoId(source.getMongoId());
        copy.setChatId(source.getChatId());
        copy.setOwnerUserId(source.getOwnerUserId());
        copy.setAvatar(source.getAvatar());
        copy.setTitle(source.getTitle());
        copy.setLastMessageId(source.getLastMessageId());
        copy.setLastMessage(source.getLastMessage());
        copy.setLastSubjectUserId(source.getLastSubjectUserId());
        copy.setLastSenderId(source.getLastSenderId());
        copy.setMemberIds(new ArrayList<>(source.getMemberIds() == null ? List.of() : source.getMemberIds()));
        copy.setUnread(source.getUnread());
        copy.setDateIso(source.getDateIso());
        copy.setContextStartAtIso(source.getContextStartAtIso());
        copy.setContextEndAtIso(source.getContextEndAtIso());
        copy.setChannelType(source.getChannelType());
        copy.setOwnerId(source.getOwnerId());
        copy.setEventId(source.getEventId());
        copy.setOwnerStatus(source.getOwnerStatus());
        copy.setRevision(normalizeChatRevision(source.getRevision()));
        copy.setSubEventId(source.getSubEventId());
        copy.setGroupId(source.getGroupId());
        copy.setDistanceKm(null);
        copy.setDistanceMetersExact(null);
        copy.setSupportCase(copySupportCase(source.getSupportCase()));
        copy.setSupportBaseGroupId(source.getSupportBaseGroupId());
        return copy;
    }

    long normalizeChatRevision(Long value) {
        return value == null || value < 1L ? 1L : value;
    }

    long nextChatRevision(Chat chat) {
        long current = normalizeChatRevision(chat == null ? null : chat.getRevision());
        return current + 1L;
    }

    ChatMessageReplyRecord normalizeReply(ChatMessageReplyDto replyTo) {
        if (replyTo == null || !StringUtils.hasText(replyTo.id())) {
            return null;
        }
        ChatMessageReplyRecord record = new ChatMessageReplyRecord();
        record.setId(safeText(replyTo.id()));
        record.setSender(safeText(replyTo.sender()));
        record.setText(safeText(replyTo.text()));
        return record;
    }

    ChatMessageReplyRecord copyReplyRecord(ChatMessageReplyRecord source) {
        if (source == null) {
            return null;
        }
        ChatMessageReplyRecord copy = new ChatMessageReplyRecord();
        copy.setId(source.getId());
        copy.setSenderId(source.getSenderId());
        copy.setSubjectUserId(source.getSubjectUserId());
        copy.setSender(source.getSender());
        copy.setText(source.getText());
        return copy;
    }

    List<ChatMessageAttachmentRecord> normalizeAttachments(List<ChatMessageAttachmentDto> attachments) {
        if (attachments == null || attachments.isEmpty()) {
            return List.of();
        }
        List<ChatMessageAttachmentRecord> normalized = new ArrayList<>();
        for (ChatMessageAttachmentDto attachment : attachments) {
            if (attachment == null) {
                continue;
            }
            String type = safeText(attachment.type());
            String title = safeText(attachment.title());
            String url = safeText(attachment.url());
            String previewUrl = safeText(attachment.previewUrl());
            if (!StringUtils.hasText(type) || (!StringUtils.hasText(title) && !StringUtils.hasText(url) && !StringUtils.hasText(previewUrl))) {
                continue;
            }
            ChatMessageAttachmentRecord record = new ChatMessageAttachmentRecord();
            record.setId(StringUtils.hasText(attachment.id()) ? safeText(attachment.id()) : UUID.randomUUID().toString());
            record.setType(type);
            record.setTitle(title);
            record.setEntityId(safeText(attachment.entityId()));
            record.setAssetType(safeText(attachment.assetType()));
            record.setOwnerUserId(safeText(attachment.ownerUserId()));
            record.setStatus(normalizeAttachmentStatus(attachment.status()));
            record.setUnavailableReason(safeText(attachment.unavailableReason()));
            record.setSubtitle(safeText(attachment.subtitle()));
            record.setDescription(safeText(attachment.description()));
            record.setUrl(url);
            record.setPreviewUrl(previewUrl);
            record.setMimeType(safeText(attachment.mimeType()));
            record.setSizeBytes(attachment.sizeBytes() == null ? null : Math.max(0L, attachment.sizeBytes()));
            normalized.add(record);
        }
        canonicalizePollVotePresentations(normalized);
        return normalized;
    }

    void canonicalizePollVotePresentations(List<ChatMessageAttachmentRecord> attachments) {
        Map<ChatMessageAttachmentRecord, Document> pollDocuments = new LinkedHashMap<>();
        Set<String> voterUserIds = new LinkedHashSet<>();
        for (ChatMessageAttachmentRecord attachment : safeAttachments(attachments)) {
            if (attachment == null || !"poll".equalsIgnoreCase(safeText(attachment.getType()))) {
                continue;
            }
            try {
                Document root = Document.parse(safeText(attachment.getDescription()));
                Object optionsValue = root.get("options");
                if (!(optionsValue instanceof List<?> optionNodes)) {
                    continue;
                }
                pollDocuments.put(attachment, root);
                for (Object optionNode : optionNodes) {
                    if (!(optionNode instanceof Document optionDocument)) {
                        continue;
                    }
                    Object votesValue = optionDocument.get("votes");
                    if (!(votesValue instanceof List<?> voteNodes)) {
                        continue;
                    }
                    for (Object voteNode : voteNodes) {
                        if (voteNode instanceof Document voteDocument) {
                            String voterUserId = normalizeId(Objects.toString(voteDocument.get("userId"), ""));
                            if (StringUtils.hasText(voterUserId)) {
                                voterUserIds.add(voterUserId);
                            }
                        }
                    }
                }
            } catch (Exception ignored) {
                // Preserve malformed legacy poll payloads; normal attachment validation remains authoritative.
            }
        }
        if (pollDocuments.isEmpty() || voterUserIds.isEmpty()) {
            return;
        }
        Map<String, ProfileSummary> usersById = new LinkedHashMap<>();
        for (ProfileSummary user : profileDirectory.findByUserIdIn(voterUserIds)) {
            String userId = user == null ? "" : normalizeId(user.getUserId());
            if (StringUtils.hasText(userId)) {
                usersById.put(userId, user);
            }
        }
        for (Map.Entry<ChatMessageAttachmentRecord, Document> entry : pollDocuments.entrySet()) {
            Object optionsValue = entry.getValue().get("options");
            if (!(optionsValue instanceof List<?> optionNodes)) {
                continue;
            }
            for (Object optionNode : optionNodes) {
                if (!(optionNode instanceof Document optionDocument)) {
                    continue;
                }
                Object votesValue = optionDocument.get("votes");
                if (!(votesValue instanceof List<?> voteNodes)) {
                    continue;
                }
                for (Object voteNode : voteNodes) {
                    if (!(voteNode instanceof Document voteDocument)) {
                        continue;
                    }
                    String voterUserId = normalizeId(Objects.toString(voteDocument.get("userId"), ""));
                    if (!StringUtils.hasText(voterUserId)) {
                        continue;
                    }
                    ProfileSummary voter = usersById.get(voterUserId);
                    boolean deleted = voter == null
                            || "D".equalsIgnoreCase(safeText(voter.getStatus()))
                            || "deleted".equalsIgnoreCase(safeText(voter.getProfileStatus()));
                    voteDocument.put("name", deleted ? "Deleted user" : resolveUserName(voter, voterUserId));
                    voteDocument.put("initials", deleted ? "DU" : resolveUserInitials(voter, voterUserId));
                    voteDocument.put("gender", deleted ? "deleted" : resolveUserGender(voter));
                    voteDocument.put("imageUrl", deleted ? "" : ChatMessageMapper.resolveUserImageUrl(voter));
                }
            }
            entry.getKey().setDescription(entry.getValue().toJson());
        }
    }

    List<ChatMessageAttachmentRecord> copyAttachmentRecords(List<ChatMessageAttachmentRecord> attachments) {
        List<ChatMessageAttachmentRecord> copied = new ArrayList<>();
        for (ChatMessageAttachmentRecord attachment : safeAttachments(attachments)) {
            ChatMessageAttachmentRecord copy = new ChatMessageAttachmentRecord();
            copy.setId(attachment.getId());
            copy.setType(attachment.getType());
            copy.setTitle(attachment.getTitle());
            copy.setEntityId(attachment.getEntityId());
            copy.setAssetType(attachment.getAssetType());
            copy.setOwnerUserId(attachment.getOwnerUserId());
            copy.setStatus(normalizeAttachmentStatus(attachment.getStatus()));
            copy.setUnavailableReason(attachment.getUnavailableReason());
            copy.setLifecycleRevision(attachment.getLifecycleRevision());
            copy.setSubtitle(attachment.getSubtitle());
            copy.setDescription(attachment.getDescription());
            copy.setUrl(attachment.getUrl());
            copy.setPreviewUrl(attachment.getPreviewUrl());
            copy.setMimeType(attachment.getMimeType());
            copy.setSizeBytes(attachment.getSizeBytes());
            copied.add(copy);
        }
        return copied;
    }

    List<ChatMessageReactionRecord> copyReactionRecords(List<ChatMessageReactionRecord> reactions) {
        List<ChatMessageReactionRecord> copied = new ArrayList<>();
        for (ChatMessageReactionRecord reaction : safeReactions(reactions)) {
            ChatMessageReactionRecord copy = new ChatMessageReactionRecord();
            copy.setEmoji(reaction.getEmoji());
            copy.setUserId(reaction.getUserId());
            copy.setUserName(reaction.getUserName());
            copy.setUserInitials(reaction.getUserInitials());
            copy.setUserGender(reaction.getUserGender());
            copy.setReactedAtIso(reaction.getReactedAtIso());
            copied.add(copy);
        }
        return copied;
    }

    ChatAvatarRecord buildSenderAvatarRecord(ProfileSummary sender, String senderUserId) {
        ChatAvatarRecord avatar = new ChatAvatarRecord();
        avatar.setId(senderUserId);
        avatar.setInitials(resolveUserInitials(sender, senderUserId));
        avatar.setGender(resolveUserGender(sender));
        return avatar;
    }

    ChatAvatarRecord copySenderAvatarRecord(ChatAvatarRecord source) {
        if (source == null) {
            return null;
        }
        ChatAvatarRecord copy = new ChatAvatarRecord();
        copy.setId(source.getId());
        copy.setInitials(source.getInitials());
        copy.setGender(source.getGender());
        return copy;
    }

    ChatReadAvatarRecord buildReadAvatarRecord(ProfileSummary user, String userId) {
        ChatReadAvatarRecord record = new ChatReadAvatarRecord();
        record.setId(userId);
        record.setInitials(resolveUserInitials(user, userId));
        record.setGender(resolveUserGender(user));
        return record;
    }

    ChatReadAvatarRecord copyReadAvatarRecord(ChatReadAvatarRecord source) {
        if (source == null) {
            return null;
        }
        ChatReadAvatarRecord copy = new ChatReadAvatarRecord();
        copy.setId(source.getId());
        copy.setInitials(source.getInitials());
        copy.setGender(source.getGender());
        return copy;
    }

    ProfileSummary findUser(String userId) {
        if (!StringUtils.hasText(userId)) {
            return null;
        }
        return profileDirectory.findByUserId(userId).orElse(null);
    }

    String accountUserId(String profileId) {
        ProfileSummary profile = findUser(profileId);
        return profile != null && StringUtils.hasText(profile.getAccountUserId())
                ? profile.getAccountUserId() : profileId;
    }

    String resolveChatActor(String chatId, String profileId) {
        return accessControlService.resolveChatActorUserId(chatId, profileId);
    }

    String requireResolvedUserId(String requestedUserId) {
        String userId = resolveUserId(requestedUserId);
        if (!StringUtils.hasText(userId)) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "Missing authenticated user.");
        }
        return userId;
    }

    String resolveUserId(String requestedUserId) {
        return resolvedUserId(requestedUserId, selectedProfile.resolveSelectedUserId(requestedUserId));
    }

    private String resolvedUserId(String requestedUserId, String selected) {
        String resolvedUserId = normalizeId(selected);
        if (StringUtils.hasText(resolvedUserId)) {
            return resolvedUserId;
        }
        String normalizedRequestedUserId = normalizeId(requestedUserId);
        if (MongoSessionModeContext.currentMode() == MongoSessionMode.DEMO
                && normalizedRequestedUserId.startsWith("admin-demo-")) {
            return normalizedRequestedUserId;
        }
        return "";
    }

    String resolveUserName(ProfileSummary user, String fallbackUserId) {
        if (user != null && StringUtils.hasText(user.getName())) {
            return user.getName().trim();
        }
        return StringUtils.hasText(fallbackUserId) ? fallbackUserId.trim() : "User";
    }

    String resolveUserInitials(ProfileSummary user, String fallbackUserId) {
        if (user != null && StringUtils.hasText(user.getInitials())) {
            return user.getInitials().trim();
        }
        if (user != null && StringUtils.hasText(user.getName())) {
            return ChatMessageMapper.buildInitials(user.getName());
        }
        return ChatMessageMapper.buildInitials(fallbackUserId);
    }

    String resolveUserGender(ProfileSummary user) {
        return normalizeGender(user == null ? null : user.getGender());
    }

    String normalizeGender(String value) {
        String normalized = safeText(value).toLowerCase(Locale.US);
        if ("deleted".equals(normalized)) {
            return "deleted";
        }
        if (normalized.startsWith("w") || normalized.startsWith("f")) {
            return "woman";
        }
        return "man";
    }

    String normalizeAttachmentStatus(String value) {
        return "unavailable".equals(safeText(value)) ? "unavailable" : "available";
    }

    List<? extends ChatMessage> safeMessages(List<? extends ChatMessage> messages) {
        return messages == null ? List.of() : messages;
    }

    List<String> safeMemberIds(List<String> memberIds) {
        return memberIds == null ? List.of() : memberIds;
    }

    List<ChatReadAvatarRecord> safeReadBy(List<ChatReadAvatarRecord> readBy) {
        return readBy == null ? List.of() : readBy;
    }

    List<ChatMessageAttachmentRecord> safeAttachments(List<ChatMessageAttachmentRecord> attachments) {
        return attachments == null ? List.of() : attachments;
    }

    List<ChatMessageReactionRecord> safeReactions(List<ChatMessageReactionRecord> reactions) {
        return reactions == null ? List.of() : reactions;
    }

    int normalizeLongCount(long value) {
        if (value <= 0L) {
            return 0;
        }
        return value > Integer.MAX_VALUE ? Integer.MAX_VALUE : (int) value;
    }

    int normalizeChatMessagesPageSize(Integer value) {
        if (value == null) {
            return DEFAULT_CHAT_MESSAGES_PAGE_SIZE;
        }
        return Math.max(1, Math.min(MAX_CHAT_MESSAGES_PAGE_SIZE, value));
    }

    int normalizeChatMessagesCursor(String cursor) {
        if (!StringUtils.hasText(cursor)) {
            return 0;
        }
        try {
            return Math.max(0, Integer.parseInt(cursor.trim()));
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    String normalizeText(String value) {
        return value == null ? "" : value.trim();
    }

    boolean isSupportCaseChat(Chat chat) {
        return ChatDirectory.isSupportCase(chat);
    }

    SupportCaseRecord copySupportCase(SupportCaseRecord source) {
        if (source == null) {
            return null;
        }
        SupportCaseRecord copy = new SupportCaseRecord();
        copy.setStatus(source.getStatus());
        copy.setUpdatedAtIso(source.getUpdatedAtIso());
        SupportCaseAssigneeRecord sourceAssignee = source.getAssignee();
        if (sourceAssignee != null) {
            SupportCaseAssigneeRecord assignee = new SupportCaseAssigneeRecord();
            assignee.setUserId(sourceAssignee.getUserId());
            assignee.setName(sourceAssignee.getName());
            assignee.setInitials(sourceAssignee.getInitials());
            copy.setAssignee(assignee);
        }
        return copy;
    }

    String supportStatus(Chat chat) {
        SupportCaseRecord supportCase = chat == null ? null : chat.getSupportCase();
        return safeText(supportCase == null ? null : supportCase.getStatus());
    }

    String normalizeSupportCaseStatus(String value) {
        String normalized = safeText(value).toLowerCase(Locale.ROOT);
        return switch (normalized) {
            case SUPPORT_CASE_STATUS_WARNED, SUPPORT_CASE_STATUS_PICKED, SUPPORT_CASE_STATUS_SOLVED, SUPPORT_CASE_STATUS_BLOCKED -> normalized;
            default -> SUPPORT_CASE_STATUS_PENDING;
        };
    }

    String normalizeSupportCaseFilter(String value) {
        String normalized = safeText(value).toLowerCase(Locale.ROOT);
        return switch (normalized) {
            case SUPPORT_CASE_STATUS_PENDING, SUPPORT_CASE_STATUS_WARNED, SUPPORT_CASE_STATUS_PICKED, SUPPORT_CASE_STATUS_SOLVED, SUPPORT_CASE_STATUS_BLOCKED -> normalized;
            default -> SUPPORT_CASE_FILTER_ALL;
        };
    }

    String normalizeChatQuerySort(String sortValue, String secondaryFilterValue) {
        String normalizedSort = safeText(sortValue).toLowerCase(Locale.ROOT);
        if ("relevance".equals(normalizedSort)) {
            return normalizedSort;
        }
        if ("relevant".equalsIgnoreCase(safeText(secondaryFilterValue))) {
            return "relevance";
        }
        return "date";
    }

    boolean resolveChatSortAscending(String sort, String sortDirectionValue) {
        String normalizedDirection = safeText(sortDirectionValue);
        if ("asc".equalsIgnoreCase(normalizedDirection)) {
            return true;
        }
        if ("desc".equalsIgnoreCase(normalizedDirection)) {
            return false;
        }
        return false;
    }

    int normalizeChatPageLimit(Integer limitValue) {
        if (limitValue == null || limitValue.intValue() <= 0) {
            return 10;
        }
        return Math.min(100, limitValue.intValue());
    }

    Sort chatPageSort(String sort, boolean ascending) {
        if ("relevance".equals(sort)) {
            Sort.Direction relevanceDirection = ascending ? Sort.Direction.ASC : Sort.Direction.DESC;
            return Sort.by(
                    new Sort.Order(relevanceDirection, "unread"),
                    new Sort.Order(Sort.Direction.DESC, "dateIso"),
                    new Sort.Order(Sort.Direction.ASC, "chatId"));
        }
        Sort.Direction dateDirection = ascending ? Sort.Direction.ASC : Sort.Direction.DESC;
        return Sort.by(
                new Sort.Order(dateDirection, "dateIso"),
                new Sort.Order(Sort.Direction.ASC, "chatId"));
    }

    Document chatPageSortDocument(String sort, boolean ascending) {
        if ("relevance".equals(sort)) {
            return new Document()
                    .append("unread", ascending ? 1 : -1)
                    .append("dateIso", -1)
                    .append("id", 1);
        }
        return new Document()
                .append("dateIso", ascending ? 1 : -1)
                .append("id", 1);
    }

    Document supportCaseSelectionMatchDocument(
            long rangeStartMs,
            long rangeEndMs,
            String supportCaseFilter) {
        List<Document> criteria = new ArrayList<>();
        String normalizedSupportFilter = normalizeSupportCaseFilter(supportCaseFilter);
        if (!SUPPORT_CASE_FILTER_ALL.equals(normalizedSupportFilter)) {
            criteria.add(new Document("supportCase.status", normalizedSupportFilter));
        }
        Document dateRange = new Document();
        String rangeStartIso = rangeStartIsoFromMillis(rangeStartMs);
        String rangeEndIso = rangeEndIsoFromMillis(rangeEndMs);
        if (StringUtils.hasText(rangeStartIso)) {
            dateRange.append("$gte", rangeStartIso);
        }
        if (StringUtils.hasText(rangeEndIso)) {
            dateRange.append("$lte", rangeEndIso);
        }
        if (!dateRange.isEmpty()) {
            criteria.add(new Document("dateIso", dateRange));
        }
        if (criteria.isEmpty()) {
            return new Document();
        }
        return criteria.size() == 1
                ? criteria.get(0)
                : new Document("$and", criteria);
    }

    List<Document> aggregationDocuments(Object value) {
        if (!(value instanceof List<?> values)) {
            return List.of();
        }
        return values.stream()
                .filter(Document.class::isInstance)
                .map(Document.class::cast)
                .toList();
    }

    long aggregationNumber(Object value) {
        return value instanceof Number number ? Math.max(0L, number.longValue()) : 0L;
    }

    int parseChatCursorOffset(String cursor) {
        try {
            return Math.max(0, Integer.parseInt(safeText(cursor)));
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    String rangeStartIsoFromMillis(long value) {
        return value == Long.MIN_VALUE ? null : Instant.ofEpochMilli(value).toString();
    }

    String rangeEndIsoFromMillis(long value) {
        return value == Long.MAX_VALUE ? null : Instant.ofEpochMilli(value).toString();
    }

    long sortableDate(String value) {
        String normalized = safeText(value);
        if (!StringUtils.hasText(normalized)) {
            return 0L;
        }
        try {
            return Instant.parse(normalized).toEpochMilli();
        } catch (Exception exception) {
            // Some Mongo seed dates are stored as ISO local date-times without a zone.
        }
        try {
            return OffsetDateTime.parse(normalized).toInstant().toEpochMilli();
        } catch (Exception exception) {
            // Fall through to local date-time parsing.
        }
        try {
            return LocalDateTime.parse(normalized, DateTimeFormatter.ISO_LOCAL_DATE_TIME)
                    .toInstant(ZoneOffset.UTC)
                    .toEpochMilli();
        } catch (Exception exception) {
            return 0L;
        }
    }

    long parseIsoMillis(String value, long fallback) {
        if (!StringUtils.hasText(value)) {
            return fallback;
        }
        try {
            return Instant.parse(value.trim()).toEpochMilli();
        } catch (java.time.DateTimeException | ArithmeticException exception) {
            String local = value.trim();
            long millis = sortableDate(local.length() == 10 ? local + "T00:00" : local);
            return millis == 0 ? fallback : millis;
        }
    }

    String buildMongoId(String ownerUserId, String chatId) {
        String stableKey = normalizeId(ownerUserId) + "|" + normalizeId(chatId);
        return "chat-owner-copy:" + UUID.nameUUIDFromBytes(stableKey.getBytes(StandardCharsets.UTF_8));
    }

    record ChatReadUpdate(
            Chat viewerChat,
            List<String> readMessageIds,
            ChatReadAvatarDto reader,
            String readAtIso,
            Integer unread,
            boolean changed) {
    }

    record ChatDocumentsSnapshot(String chatId, Chat viewerChat, List<Chat> chatDocuments) {
    }

    abstract String chatCounterContextField(String channelType);

    Chat reduceUnread(Chat chat, String viewer, int count, boolean whole) {
        if (chat == null || !viewer.equals(chat.getOwnerUserId())) return null;
        int before = normalizeCount(chat.getUnread());
        int after = whole ? 0 : Math.max(0, before - count);
        if (after == before) return chat;
        Chat next = copyChat(chat);
        next.setUnread(after);
        next.setRevision(nextChatRevision(chat));
        Chat saved = chatsRepository.save(next);
        applyReadDelta(next, viewer, after - before);
        return saved;
    }

    void applyReadDelta(Chat chat, String viewerUserId, int delta) {
        incrementStoredChatCounters(chat, delta);
    }

    public ChatMessagesPageResponseDto queryMessagesPage(
            String chatId,
            String requestedUserId,
            Integer limit,
            String cursor) {
        return queryMessagesPage(chatId, requestedUserId, limit, cursor, null);
    }

    public ChatMessagesPageResponseDto queryMessagesPage(
            String chatId, String requestedUserId, Integer limit, String cursor,
            String targetMessageId) {
        return queryMessagesPage(chatId, requestedUserId, limit, cursor, targetMessageId, true);
    }

    private ChatDocumentsSnapshot history(String chatId, String userId) {
        try {
            return requireChat(chatId, userId);
        } catch (ResponseStatusException missing) {
            if (missing.getStatusCode().value() != 404) throw missing;
            String id = normalizeId(chatId);
            var room = mongoTemplate.findOne(Query.query(Criteria.where("chatId").is(id)
                    .and("ownerUserId").is(userId).and("archivedAtIso").ne(null)), Chat.class);
            return archivedSnapshot(id, userId, room);
        }
    }

    private ChatDocumentsSnapshot archivedSnapshot(String id, String owner, Chat room) {
        if (room == null || !owner.equals(room.getOwnerUserId()) || instant(room.getArchivedAtIso()) == null
                || !hasChatAccess(room, owner)) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Chat not found.");
        room.setMemberIds(List.of());
        return new ChatDocumentsSnapshot(id, room, List.of());
    }

    private static Instant instant(String value) {
        if (!StringUtils.hasText(value)) return null;
        try {
            return Instant.parse(value);
        } catch (java.time.format.DateTimeParseException invalid) {
            return null;
        }
    }

    private static void archivedText(ChatMessage message, Instant cutoff) {
        if (StringUtils.hasText(message.getDeletedAtIso()) || !StringUtils.hasText(message.getEditedAtIso())) return;
        Instant edited = instant(message.getEditedAtIso());
        if (edited != null && !edited.isAfter(cutoff)) return;
        for (var version : message.getPreviousText().reversed()) {
            Instant at = instant(StringUtils.hasText(version.editedAtIso()) ? version.editedAtIso() : message.getSentAtIso());
            if (at != null && !at.isAfter(cutoff)) {
                message.setText(version.text());
                message.setEditedAtIso(version.editedAtIso());
                return;
            }
        }
        message.setText("Message unavailable");
        message.setEditedAtIso(null);
    }

    /** Integration reads do not imply that the person has viewed the messages. */
    public ChatMessagesPageResponseDto queryMessagesPage(
            String chatId, String requestedUserId, Integer limit, String cursor,
            String targetMessageId, boolean markViewed) {
        String id = normalizeId(chatId);
        if (!StringUtils.hasText(id)) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        var identity = selectedProfile.resolveSelectedIdentity(requestedUserId);
        String profile = resolvedUserId(requestedUserId, identity == null ? null : identity.userId());
        if (!StringUtils.hasText(profile)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        String userId = resolveChatActor(id, profile);
        if (!StringUtils.hasText(userId)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        String recipient = identity != null && userId.equals(profile) && StringUtils.hasText(identity.accountUserId())
                ? identity.accountUserId().trim() : userId;
        // The live directory deliberately omits archived contacts. Resolve those only for a history read.
        Chat accountArchive = recipient.equals(userId) ? null
                : mongoTemplate.findOne(Query.query(Criteria.where("chatId").is(id)
                        .and("ownerUserId").is(recipient).and("channelType").is("contact")
                        .and("archivedAtIso").ne(null)), Chat.class);
        ChatDocumentsSnapshot snapshot;
        if (accountArchive != null && "contact".equals(accountArchive.getChannelType())) {
            if (findUser(recipient) == null) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
            userId = recipient;
            snapshot = archivedSnapshot(id, userId, accountArchive);
        } else {
            snapshot = history(id, userId);
        }
        String cutoff = snapshot.viewerChat() == null ? null : snapshot.viewerChat().getArchivedAtIso();
        String targetId = normalizeId(targetMessageId);
        ChatMessage target = StringUtils.hasText(targetId)
                ? chatMessagesRepository.findByChatIdAndMessageId(snapshot.chatId(), targetId)
                        .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Chat message not found."))
                : null;
        Criteria archived = cutoff == null ? null : Criteria.where("chatId").is(snapshot.chatId()).and("sentAtIso").lte(cutoff);
        if (archived != null && target != null && (instant(target.getSentAtIso()) == null || instant(target.getSentAtIso()).isAfter(instant(cutoff))))
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        int pageSize = normalizeChatMessagesPageSize(limit);
        int startIndex = normalizeChatMessagesCursor(cursor);
        var anchor = ChatCursor.read(safeText(cursor));
        Criteria base = archived == null ? Criteria.where("chatId").is(snapshot.chatId()) : archived;
        if (target != null && !StringUtils.hasText(cursor)) {
            var later = new Criteria().andOperator(base, ChatCursor.of(target).messages(true));
            long newer = archived == null ? chatMessagesRepository.countNewerMessages(snapshot.chatId(), target.getSentAtIso(), target.getId())
                    : mongoTemplate.count(Query.query(later), ChatMessage.class);
            if (newer >= pageSize) {
                Query query = Query.query(later).with(Sort.by(Sort.Direction.ASC, "sentAtIso", "id")).skip(newer % pageSize).limit(1);
                query.fields().include("id", "sentAtIso");
                var boundary = mongoTemplate.findOne(query, ChatMessage.class);
                if (boundary != null) anchor = ChatCursor.of(boundary);
            }
        }
        boolean seek = anchor != null && !anchor.at().isEmpty();
        int total = normalizeLongCount(archived == null ? chatMessagesRepository.countByChatId(snapshot.chatId())
                : mongoTemplate.count(Query.query(archived), ChatMessage.class));
        if (startIndex >= total) {
            return new ChatMessagesPageResponseDto(
                    List.of(),
                    total,
                    null,
                    null,
                    userNotificationService.currentUnreadCount(recipient));
        }
        Criteria window = seek ? new Criteria().andOperator(base, anchor.messages(false)) : base;
        List<ChatMessage> messages = archived != null || seek
                ? mongoTemplate.find(Query.query(window).with(Sort.by(Sort.Direction.DESC, "sentAtIso", "id"))
                        .skip(startIndex).limit(seek ? pageSize + 1 : pageSize), ChatMessage.class)
                : chatMessagesRepository.findByChatIdOrderBySentAtIsoDesc(snapshot.chatId(), new OffsetPageRequest(startIndex, pageSize, Sort.unsorted()));
        boolean more = seek ? messages.size() > pageSize : !messages.isEmpty() && (long) startIndex + messages.size() < total;
        if (messages.size() > pageSize) messages = messages.subList(0, pageSize);
        if (archived != null) {
            markViewed = false;
            messages.forEach(message -> archivedText(message, instant(cutoff)));
        }
        List<String> loadedMessageIds = messages.stream()
                .map(ChatMessage::getId)
                .map(ChatRecordValues::normalizeId)
                .filter(StringUtils::hasText)
                .toList();
        ChatReadUpdate readUpdate = !markViewed ? null : target != null
                ? markMessagesRead(snapshot, userId, List.of(targetId), messages, recipient)
                : startIndex == 0 && !seek
                        ? markChannelRead(snapshot, userId, messages, recipient)
                        : markMessagesRead(snapshot, userId, loadedMessageIds, messages, recipient);
        if (readUpdate != null && readUpdate.changed() && !readUpdate.readMessageIds().isEmpty()) {
            publishActivity(snapshot, toReadEvent(snapshot.chatId(), readUpdate));
        }
        List<ChatMessageDto> items = messagesForViewer(messages, userId, snapshot.viewerChat());
        return new ChatMessagesPageResponseDto(
                items,
                total,
                more ? ChatCursor.of(messages.getLast()).encode() : null,
                readUpdate == null ? null : toReadReceiptDto(readUpdate),
                userNotificationService.currentUnreadCount(recipient));
    }

    public void markMessagesRead(String chatId, String requestedUserId, List<String> messageIds) {
        String userId = resolveChatActor(chatId, requireResolvedUserId(requestedUserId));
        ChatDocumentsSnapshot snapshot = requireChat(chatId, userId);
        ChatReadUpdate readUpdate = markMessagesRead(snapshot, userId, messageIds);
        if (!readUpdate.readMessageIds().isEmpty()) {
            publishActivity(snapshot, toReadEvent(snapshot.chatId(), readUpdate));
        }
    }

    public void upsertDevice(ChatDeviceUpsertRequestDto request) {
        if (request == null) {
            return;
        }
        String userId = resolveUserId(request.userId());
        String deviceId = normalizeText(request.deviceId());
        PushDestination destination = destination(request.firebaseToken(), request.huaweiToken());
        if (!StringUtils.hasText(userId) || (!StringUtils.hasText(deviceId) && !StringUtils.hasText(destination.token()))) {
            return;
        }

        String platform = normalizeText(request.platform());
        if (PushDestination.HUAWEI_PLATFORM.equals(platform) != (destination.provider() == PushDestination.Provider.HUAWEI)
                || (PushDestination.IOS_PLATFORM.equals(platform)
                    && PushDestination.deliveryAddress(platform, destination.token()).length() > 8192)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Device platform and push provider do not match.");
        }
        accountDevices.register(userId, deviceId, destination.token(), platform, request.notificationsEnabled());
    }

    public void deleteDevice(ChatDeviceDeleteRequestDto request) {
        if (request == null) {
            return;
        }
        PushDestination destination = destination(request.firebaseToken(), request.huaweiToken());
        String userId = resolveUserId(request.userId());
        if (!StringUtils.hasText(userId)) {
            return;
        }
        String deviceId = normalizeText(request.deviceId());
        if (!StringUtils.hasText(deviceId) && !StringUtils.hasText(destination.token())) {
            return;
        }

        accountDevices.remove(userId, deviceId, destination.address());
    }

    private ChatReadUpdate markMessagesRead(
            ChatDocumentsSnapshot snapshot,
            String viewerUserId,
            List<String> requestedMessageIds) {
        return markMessagesRead(snapshot, viewerUserId, requestedMessageIds, null, null);
    }

    private ChatReadUpdate markMessagesRead(
            ChatDocumentsSnapshot snapshot,
            String viewerUserId,
            List<String> requestedMessageIds,
            List<ChatMessage> preloadedMessages, String recipient) {
        Set<String> targetMessageIds = requestedMessageIds == null
                ? Set.of()
                : requestedMessageIds.stream()
                        .map(ChatRecordValues::normalizeId)
                        .filter(StringUtils::hasText)
                        .collect(java.util.stream.Collectors.toCollection(LinkedHashSet::new));
        Set<String> readMessageIds = new LinkedHashSet<>();
        String readAtIso = Instant.now().toString();
        ProfileSummary viewer = null;
        ChatReadAvatarRecord reader = null;
        List<ChatMessage> messages = preloadedMessages != null
                ? preloadedMessages
                : chatMessagesRepository.findByChatIdAndMessageIds(snapshot.chatId(), targetMessageIds);
        for (ChatMessage message : messages) {
            if (message == null) {
                continue;
            }
            String senderId = message.getSenderAvatar() == null ? "" : normalizeId(message.getSenderAvatar().getId());
            boolean matchesTarget = targetMessageIds.contains(normalizeId(message.getId()));
            if (!matchesTarget
                    || viewerUserId.equals(senderId)
                    || StringUtils.hasText(message.getDeletedAtIso())
                    || hasReader(message, viewerUserId)) {
                continue;
            }
            if (reader == null) {
                viewer = findUser(viewerUserId);
                reader = buildReadAvatarRecord(viewer, viewerUserId);
            }
            Query unreadMessage = new Query(unreadMessageCriteria(snapshot.chatId(), viewerUserId)
                    .and("id").is(normalizeId(message.getId())));
            Update readUpdate = new Update()
                    .addToSet("readBy", reader)
                    .addToSet("messageReadByUserIds", viewerUserId);
            var updateResult = mongoTemplate.updateFirst(unreadMessage, readUpdate, ChatMessage.class);
            if (updateResult != null && updateResult.getModifiedCount() > 0) {
                addReader(message, reader);
                List<String> readByUserIds = new ArrayList<>(message.getMessageReadByUserIds());
                readByUserIds.add(viewerUserId);
                message.setMessageReadByUserIds(readByUserIds);
                readMessageIds.add(normalizeId(message.getId()));
            }
        }
        Chat viewerChat = snapshot.viewerChat();
        if (!readMessageIds.isEmpty()) {
            viewerChat = reduceUnread(viewerChat, viewerUserId, readMessageIds.size(), false);
            if (recipient == null) recipient = viewer != null && StringUtils.hasText(viewer.getAccountUserId())
                    ? viewer.getAccountUserId() : viewerUserId;
            userNotificationService.markChatMessagesRead(recipient, snapshot.chatId(), List.copyOf(readMessageIds));
        }
        return new ChatReadUpdate(
                viewerChat,
                List.copyOf(readMessageIds),
                reader == null ? chatMessageMapper.emptyReadAvatarDto() : chatMessageMapper.toReadAvatarDto(reader, viewer),
                readAtIso,
                viewerChat == null ? 0 : normalizeCount(viewerChat.getUnread()),
                !readMessageIds.isEmpty());
    }

    private ChatReadUpdate markChannelRead(
            ChatDocumentsSnapshot snapshot,
            String viewerUserId,
            List<ChatMessage> loadedMessages, String recipient) {
        String readAtIso = Instant.now().toString();
        List<String> loadedUnreadIds = (loadedMessages == null ? List.<ChatMessage>of() : loadedMessages).stream()
                .filter(Objects::nonNull)
                .filter(message -> !StringUtils.hasText(message.getDeletedAtIso()))
                .filter(message -> message.getSenderAvatar() == null
                        || !viewerUserId.equals(normalizeId(message.getSenderAvatar().getId())))
                .filter(message -> !hasReader(message, viewerUserId))
                .map(ChatMessage::getId)
                .map(ChatRecordValues::normalizeId)
                .filter(StringUtils::hasText)
                .toList();
        Chat viewerChat = snapshot.viewerChat();
        int previousUnread = viewerChat == null ? 0 : normalizeCount(viewerChat.getUnread());
        userNotificationService.markChatRead(recipient, snapshot.chatId());
        if (previousUnread == 0 && loadedUnreadIds.isEmpty()) {
            return new ChatReadUpdate(
                    viewerChat,
                    List.of(),
                    chatMessageMapper.emptyReadAvatarDto(),
                    readAtIso,
                    0,
                    false);
        }
        ProfileSummary viewer = findUser(viewerUserId);
        ChatReadAvatarRecord reader = buildReadAvatarRecord(viewer, viewerUserId);
        Query unreadMessages = new Query(unreadMessageCriteria(snapshot.chatId(), viewerUserId));
        Update readUpdate = new Update()
                .addToSet("readBy", reader)
                .addToSet("messageReadByUserIds", viewerUserId);
        var updateResult = mongoTemplate.updateMulti(unreadMessages, readUpdate, ChatMessage.class);
        long changedMessageCount = updateResult.getModifiedCount();

        boolean changed = changedMessageCount > 0 || previousUnread > 0;
        if (changed) viewerChat = reduceUnread(viewerChat, viewerUserId, loadedUnreadIds.size(), true);
        return new ChatReadUpdate(
                viewerChat,
                loadedUnreadIds,
                chatMessageMapper.toReadAvatarDto(reader, viewer),
                readAtIso,
                0,
                changed);
    }

    void incrementStoredChatCounters(Collection<ChatCounterChange> changes) {
        List<ChatCounterChange> applicable = changes == null
                ? List.of()
                : changes.stream()
                        .filter(Objects::nonNull)
                        .filter(change -> change.chat() != null)
                        .filter(change -> change.delta() != 0)
                        .filter(change -> StringUtils.hasText(normalizeId(change.chat().getOwnerUserId())))
                        .toList();
        if (applicable.isEmpty()) {
            return;
        }
        chatCounters.increment(applicable.stream().map(change -> new com.raxim.myscoutee.domain.accounts.api.ChatCounters.Change(
                normalizeId(change.chat().getOwnerUserId()), chatCounterContextField(change.chat().getChannelType()), change.delta())).toList());
    }

    void incrementStoredChatCounters(Chat chat, int unreadDelta) {
        String ownerUserId = normalizeId(chat == null ? null : chat.getOwnerUserId());
        if (chat == null || !StringUtils.hasText(ownerUserId) || unreadDelta == 0) return;
        chatCounters.increment(new com.raxim.myscoutee.domain.accounts.api.ChatCounters.Change(
                ownerUserId, chatCounterContextField(chat.getChannelType()), unreadDelta));
    }

    private ChatMessageDto messageForViewer(ChatMessage message, String viewer, Chat chat) {
        return messagesForViewer(List.of(message), viewer, chat).getFirst();
    }

    private List<ChatMessageDto> messagesForViewer(List<ChatMessage> messages, String viewer, Chat chat) {
        var ids = messageProfileIds(messages);
        ids.remove(viewer);
        var members = chat == null || StringUtils.hasText(chat.getArchivedAtIso())
                ? List.<String>of() : safeMemberIds(chat.getMemberIds());
        return chatMessageMapper.toDtos(messages, viewer, members, hiddenPeers(viewer, ids));
    }

    private Set<String> messageProfileIds(List<ChatMessage> messages) {
        var ids = new LinkedHashSet<String>();
        for (var message : messages) {
            if (message.getSenderAvatar() != null) ids.add(normalizeId(message.getSenderAvatar().getId()));
            ids.add(normalizeId(message.getDeletedByUserId()));
            if (StringUtils.hasText(message.getDeletedAtIso())) continue;
            ids.add(normalizeId(message.getPinnedByUserId()));
            for (var reader : safeReadBy(message.getReadBy())) if (reader != null) ids.add(normalizeId(reader.getId()));
            for (var reaction : safeReactions(message.getReactions())) if (reaction != null) ids.add(normalizeId(reaction.getUserId()));
            for (var attachment : safeAttachments(message.getAttachments())) {
                if (attachment == null) continue;
                ids.add(normalizeId(attachment.getOwnerUserId()));
                if ("poll".equalsIgnoreCase(safeText(attachment.getType()))) {
                    ChatMessage.collectPollVoterUserIds(attachment.getDescription(), ids);
                }
            }
            ids.add(normalizeId(message.getSubjectUserId()));
            var quote = message.getReplyTo();
            if (quote != null) {
                ids.add(normalizeId(quote.getSubjectUserId()));
                ids.add(normalizeId(quote.getSenderId()));
            }
        }
        ids.remove("");
        return ids;
    }

    ChatStreamEvent messageEvent(String chatId, ChatMessage message, List<Chat> rooms) {
        var owners = new LinkedHashMap<String, Boolean>();
        var members = new LinkedHashSet<String>();
        boolean contact = false;
        for (var room : rooms) {
            if (room == null || StringUtils.hasText(room.getArchivedAtIso())) continue;
            contact |= "contact".equals(room.getChannelType());
            String owner = normalizeId(room.getOwnerUserId());
            if (!owner.isEmpty()) owners.put(owner, true);
            members.addAll(safeMemberIds(room.getMemberIds()));
        }
        members.addAll(owners.keySet());
        var ids = messageProfileIds(List.of(message));
        var restrictions = new LinkedHashMap<String, Set<String>>();
        if (!ids.isEmpty() && !members.isEmpty()) {
            var relevant = new LinkedHashSet<>(members);
            relevant.addAll(ids);
            var query = Query.query(Criteria.where("userId").in(relevant));
            query.fields().include("userId", "blockedUserIds");
            for (var person : mongoTemplate.find(query, Document.class, "users")) {
                String id = person.getString("userId");
                for (String peer : blockedIds(person)) {
                    if (members.contains(id) && ids.contains(peer)) {
                        restrictions.computeIfAbsent(id, key -> new LinkedHashSet<>()).add(peer);
                    }
                    if (members.contains(peer) && ids.contains(id)) {
                        restrictions.computeIfAbsent(peer, key -> new LinkedHashSet<>()).add(id);
                    }
                }
            }
        }
        var event = chatMessageMapper.toStreamEvent(chatId, message);
        var views = chatMessageMapper.viewerMessages(message, members, restrictions);
        return event.forRecipients(views, contact ? owners : null);
    }

    Set<String> hiddenPeers(String userId, java.util.Collection<String> memberIds) {
        if (memberIds.isEmpty()) return Set.of();
        var hidden = new java.util.HashSet<String>();
        var blocks = Query.query(new Criteria().orOperator(Criteria.where("userId").is(userId),
                Criteria.where("userId").in(memberIds).and("blockedUserIds").is(userId)));
        blocks.fields().include("userId", "blockedUserIds");
        for (var profile : mongoTemplate.find(blocks, Document.class, "users")) {
            if (userId.equals(profile.getString("userId"))) hidden.addAll(blockedIds(profile));
            else hidden.add(profile.getString("userId"));
        }
        return hidden;
    }

    private String headerMessage(Chat chat, String viewer) {
        String subject = normalizeId(chat.getLastSubjectUserId());
        if (subject.isEmpty()) return safeText(chat.getLastMessage());
        return ChatMessageMapper.noticeText(chat.getLastMessage(), subject, findUser(subject), viewer,
                safeMemberIds(chat.getMemberIds()), hiddenPeers(viewer, List.of(subject)).contains(subject));
    }

    private String headerSender(Chat chat, String viewer) {
        String sender = normalizeId(chat.getLastSenderId());
        if (sender.isEmpty()) return null;
        if (sender.equals(viewer) || "contact".equals(chat.getChannelType()) && !Boolean.TRUE.equals(chat.getContactGroup())
                && safeMemberIds(chat.getMemberIds()).size() == 2) return sender;
        var query = Query.query(Criteria.where("userId").in(viewer, sender));
        query.fields().include("userId", "blockedUserIds");
        boolean found = false;
        for (var profile : mongoTemplate.find(query, Document.class, "users")) {
            boolean isSender = sender.equals(profile.getString("userId"));
            if (blockedIds(profile).contains(isSender ? viewer : sender)) return null;
            found |= isSender;
        }
        return found ? sender : null;
    }

    public ChatHeaderSyncResponseDto<T> syncChatHeader(
            String chatId,
            String requestedUserId,
            Long knownRevision) {
        String normalizedChatId = normalizeId(chatId);
        if (!StringUtils.hasText(normalizedChatId)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Chat id is required.");
        }
        String userId = resolveChatActor(normalizedChatId, requireResolvedUserId(requestedUserId));
        if (!StringUtils.hasText(userId)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        Chat chat = chatsRepository.findByOwnerUserIdAndChatId(userId, normalizedChatId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Chat not found."));
        if ("contact".equals(chat.getChannelType()) && !hasChatAccess(chat, userId)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Chat not found.");
        }
        long revision = normalizeChatRevision(chat.getRevision());
        boolean changed = knownRevision == null || knownRevision.longValue() != revision;
        var counters = counterLookup.queryMenuCounters(userId);
        return new ChatHeaderSyncResponseDto<>(
                revision,
                changed,
                StringUtils.hasText(safeText(chat.getOwnerStatus())) ? safeText(chat.getOwnerStatus()) : null,
                normalizeCount(chat.getUnread()),
                headerMessage(chat, userId),
                headerSender(chat, userId),
                StringUtils.hasText(safeText(chat.getDateIso())) ? safeText(chat.getDateIso()) : null,
                StringUtils.hasText(safeText(chat.getContextStartAtIso())) ? safeText(chat.getContextStartAtIso()) : null,
                StringUtils.hasText(safeText(chat.getContextEndAtIso())) ? safeText(chat.getContextEndAtIso()) : null,
                normalizeCount(counters.chats()),
                counters.chat());
    }
}
