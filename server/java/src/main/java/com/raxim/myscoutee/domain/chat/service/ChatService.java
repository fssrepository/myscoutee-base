package com.raxim.myscoutee.domain.chat.service;

import static com.raxim.myscoutee.domain.chat.service.ChatRecordValues.*;
import com.raxim.myscoutee.domain.accounts.api.ProfileReadState;
import com.raxim.myscoutee.domain.administration.api.AdministratorClassification;
import com.raxim.myscoutee.domain.administration.api.OperationalTelemetry;
import java.time.Instant;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import org.bson.Document;
import org.springframework.http.HttpStatus;
import org.springframework.data.mongodb.core.BulkOperations;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.aggregation.Aggregation;
import org.springframework.data.mongodb.core.aggregation.AggregationExpression;
import org.springframework.data.mongodb.core.aggregation.AggregationUpdate;
import org.springframework.data.mongodb.core.aggregation.AggregationOperation;
import org.springframework.data.mongodb.core.aggregation.AggregationResults;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.chat.document.ChatMessage;
import com.raxim.myscoutee.domain.accounts.api.ProfileSummary;
import com.raxim.myscoutee.domain.chat.dto.ChatDtos.ChatDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserChatCountersDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatMemberDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatMembersPageResponseDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatMessagesPageResponseDto;
import com.raxim.myscoutee.domain.chat.dto.ChatDtos.ChatPageResponseDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserMenuCountersDto;
import com.raxim.myscoutee.domain.chat.repository.ChatMessagesRepository;
import com.raxim.myscoutee.domain.chat.repository.ChatsRepository;
import com.raxim.myscoutee.domain.accounts.api.ProfileSummaries;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.domain.chat.mapper.ChatMapper;
import com.raxim.myscoutee.domain.chat.mapper.ChatMessageMapper;
import com.raxim.myscoutee.domain.notifications.api.NotificationInbox;

@Service
public class ChatService extends ChatOperations<ProfileSummaries, AccessPermissions, UserChatCountersDto> implements com.raxim.myscoutee.domain.chat.api.ChatQueries<ChatDto, ChatPageResponseDto, ChatMessagesPageResponseDto>,
        com.raxim.myscoutee.domain.chat.api.ChatSocketActions {
    private final ProfileReadState profilePresentation;
    private final AdministratorClassification adminMenuCounterService;
    private final ChatMapper chatMapper;
    public ChatService(
            ChatsRepository chatsRepository,
            ChatMessagesRepository chatMessagesRepository,
            MongoTemplate mongoTemplate,
            ProfileSummaries profileDirectory,
            ProfileReadState profilePresentation,
            ChatStreamPublisher chatStreamPublisher,
            ChatPushNotificationService chatPushNotificationService,
            NotificationInbox userNotificationService,
            OperationalTelemetry adminTelemetryService,
            AdministratorClassification adminMenuCounterService,
            AccessPermissions accessControlService,
            ChatMapper chatMapper,
            ChatMessageMapper chatMessageMapper,
            com.raxim.myscoutee.domain.accounts.api.AccountDevices accountDevices,
            com.raxim.myscoutee.domain.accounts.api.ChatCounters chatCounters,
            com.raxim.myscoutee.domain.accounts.api.SelectedProfile selectedProfile) {
        super(chatsRepository, chatMessagesRepository, mongoTemplate, profileDirectory, accessControlService,
                chatMessageMapper, selectedProfile, chatStreamPublisher, chatPushNotificationService, adminTelemetryService,
                accountDevices, chatCounters, userNotificationService, profilePresentation);

        this.profilePresentation = profilePresentation;
        this.adminMenuCounterService = adminMenuCounterService;
        this.chatMapper = chatMapper;
    }

    public List<ChatDto> queryChats(String requestedUserId) {
        return queryChatPage(
                requestedUserId,
                "all",
                "date",
                "desc",
                null,
                null,
                MAX_CHAT_MESSAGES_PAGE_SIZE,
                null,
                null,
                false,
                null).items();
    }

    public ChatDto queryChatById(String chatId, String requestedUserId) {
        String userId = resolveChatActor(chatId, requireResolvedUserId(requestedUserId));
        ChatDocumentsSnapshot snapshot = requireChat(chatId, userId);
        Chat chat = snapshot.viewerChat() == null
                ? snapshot.chatDocuments().get(0)
                : snapshot.viewerChat();
        return chatDtos(List.of(chat), userId).getFirst();
    }

    public ChatPageResponseDto queryChatPage(
            String requestedUserId,
            String contextFilterValue,
            String sortValue,
            String sortDirectionValue,
            String secondaryFilterValue,
            String cursor,
            Integer limitValue,
            String rangeStartIso,
            String rangeEndIso,
            Boolean adminServiceOnly,
            String supportCaseFilterValue) {
        String userId = resolveUserId(requestedUserId);
        if (!StringUtils.hasText(userId)) {
            return chatPageResponse(userId, List.of(), 0, null);
        }

        String contextFilter = safeText(contextFilterValue);
        String sort = normalizeChatQuerySort(sortValue, secondaryFilterValue);
        boolean sortAscending = resolveChatSortAscending(sort, sortDirectionValue);
        long rangeStartMs = parseIsoMillis(rangeStartIso, Long.MIN_VALUE);
        long rangeEndMs = parseIsoMillis(rangeEndIso, Long.MAX_VALUE);
        if (rangeStartMs != 0 && rangeEndMs != 0 && rangeStartMs > rangeEndMs) {
            return chatPageResponse(userId, List.of(), 0, null);
        }
        if (Boolean.TRUE.equals(adminServiceOnly) && "service".equals(contextFilter)) {
            return querySupportCasePage(
                    userId,
                    sort,
                    sortAscending,
                    cursor,
                    limitValue,
                    rangeStartMs,
                    rangeEndMs,
                    supportCaseFilterValue);
        }

        int limit = normalizeChatPageLimit(limitValue);
        int offset = parseChatCursorOffset(cursor);
        Criteria criteria = chatPageCriteria(userId, contextFilter, rangeStartIso, rangeEndIso);
        var anchor = ChatCursor.read(cursor);
        boolean seek = anchor != null && !anchor.at().isEmpty();
        Criteria window = seek ? new Criteria().andOperator(criteria, anchor.rooms("relevance".equals(sort), sortAscending)) : criteria;
        Query pageQuery = new Query(window).with(chatPageSort(sort, sortAscending)).skip(offset).limit(seek ? limit + 1 : limit);
        var records = mongoTemplate.find(pageQuery, Chat.class);
        long total = !seek && records.size() < limit && (offset == 0 || !records.isEmpty())
                ? (long) offset + records.size() : mongoTemplate.count(new Query(criteria), Chat.class);
        boolean more = seek ? records.size() > limit : !records.isEmpty() && (long) offset + records.size() < total;
        if (records.size() > limit) records = records.subList(0, limit);
        String nextCursor = null;
        if (more) {
            var last = ChatCursor.of(records.getLast());
            if (StringUtils.hasLength(last.at())) nextCursor = last.encode();
            else if (!seek) nextCursor = Long.toString((long) offset + records.size());
        }
        List<ChatDto> items = chatDtos(records, userId);
        return chatPageResponse(userId, items, safePageTotal(total), nextCursor);
    }

    public ChatDto ensureContactChat(String requestedUserId, String targetUserId) {
        String actorId = accountUserId(requireResolvedUserId(requestedUserId));
        String targetId = normalizeId(targetUserId);
        if (!StringUtils.hasText(targetId) || actorId.equals(targetId))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Select another contact.");
        var permission = requireContactChatConsent(actorId, targetId);
        Map<String, ProfileSummary> users = requireContactTargets(actorId, List.of(targetId));
        List<String> participantIds = new ArrayList<>(List.of(actorId, targetId));
        participantIds.sort(String::compareTo);
        var existing = directChat(actorId, targetId);
        if (existing != null) return queryChatById(existing.getChatId(), actorId);
        String chatId = requestRoomId(participantIds.getFirst(), participantIds.getLast(), permission.version(), false);
        // Only initialize missing owner copies: reopening must never replace messages or unread state.
        for (String ownerId : participantIds) {
            String otherId = ownerId.equals(actorId) ? targetId : actorId;
            ProfileSummary other = users.get(otherId);
            mongoTemplate.upsert(Query.query(Criteria.where("_id").is(buildMongoId(ownerId, chatId))), new Update()
                    .setOnInsert("chatId", chatId).setOnInsert("ownerUserId", ownerId)
                    .setOnInsert("channelType", "contact").setOnInsert("memberIds", participantIds)
                    .setOnInsert("title", safeText(other.getName())).setOnInsert("avatar", resolveUserInitials(other, otherId))
                    .setOnInsert("lastMessage", "").setOnInsert("lastSenderId", "")
                    .setOnInsert("unread", 0).setOnInsert("revision", 1L)
                    .setOnInsert("dateIso", Instant.now().toString()), Chat.class);
        }
        return queryChatById(chatId, actorId);
    }

    @Override
    void persistNewOwnerCopies(List<Chat> copies) {
        for (Chat copy : copies) {
            // A concurrent sender may already have updated the new owner's unread count.
            Document fields = new Document();
            mongoTemplate.getConverter().write(copy, fields);
            fields.remove("_id");
            Update insert = new Update();
            fields.forEach(insert::setOnInsert);
            mongoTemplate.upsert(Query.query(Criteria.where("_id").is(copy.getMongoId())), insert, "chats");
        }
    }

    UserMenuCountersDto menu(String actor) {
        return profilePresentation.queryMenuCounters(actor);
    }

    static String requestRoomId(String left, String right, Long version, boolean pending) {
        String id = "c-contact-" + java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString((left + "\n" + right).getBytes(StandardCharsets.UTF_8));
        return version == null ? id : id + "." + (pending ? version + 1 : version);
    }

    Chat directChat(String actor, String target) {
        var ids = List.of(actor, target);
        var filter = Criteria.where("channelType").is("contact").and("contactGroup").ne(true)
                .and("archivedAtIso").is(null).and("ownerUserId").in(ids).and("memberIds").all(ids).size(2);
        var copies = mongoTemplate.find(Query.query(filter), Chat.class);
        var shared = new LinkedHashSet<String>();
        for (var copy : copies) {
            if (target.equals(copy.getOwnerUserId())) shared.add(copy.getChatId());
        }
        return copies.stream().filter(c -> actor.equals(c.getOwnerUserId()) && shared.contains(c.getChatId()))
                .findFirst().orElse(null);
    }

    private Map<String, ProfileSummary> requireContactTargets(String actorId, List<String> targetIds) {
        Set<String> participantIds = new LinkedHashSet<>(targetIds); participantIds.add(actorId);
        Map<String, ProfileSummary> users = new LinkedHashMap<>();
        for (ProfileSummary user : profileDirectory.findByUserIdIn(participantIds)) {
            if (!StringUtils.hasText(user.getDeletedAtIso()) && !"deleted".equalsIgnoreCase(user.getProfileStatus()))
                users.put(user.getUserId(), user);
        }
        ProfileSummary actor = users.get(actorId);
        var blocked = new Criteria().orOperator(
                Criteria.where("userId").is(actorId).and("blockedUserIds").in(targetIds),
                Criteria.where("userId").in(targetIds).and("blockedUserIds").is(actorId));
        if (mongoTemplate.exists(Query.query(blocked), "users") || targetIds.stream().anyMatch(id -> actor == null || users.get(id) == null || !Objects.equals(actor.getWorkspaceGroupId(), users.get(id).getWorkspaceGroupId())))
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Contact unavailable.");
        return users;
    }

    private ChatPageResponseDto querySupportCasePage(
            String userId,
            String sort,
            boolean sortAscending,
            String cursor,
            Integer limitValue,
            long rangeStartMs,
            long rangeEndMs,
            String supportCaseFilterValue) {
        ProfileSummary actor = findUser(userId);
        if (!isAdminUser(actor)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Admin access is required.");
        }
        int limit = normalizeChatPageLimit(limitValue);
        int offset = parseChatCursorOffset(cursor);
        String supportCaseFilter = normalizeSupportCaseFilter(supportCaseFilterValue);
        List<AggregationOperation> operations = new ArrayList<>();
        operations.add(context -> new Document("$match", new Document("$and", List.of(
                new Document("channelType", new Document(
                        "$in",
                        List.of(CHAT_CHANNEL_APP_SUPPORT, CHAT_CHANNEL_SUPPORT_CASE))),
                new Document("supportCase.status", new Document("$exists", true)),
                new Document("id", new Document("$type", "string").append("$ne", ""))))));
        operations.add(context -> new Document("$match", new Document("supportBaseGroupId", actor.getWorkspaceGroupId())));
        operations.add(context -> new Document("$addFields", new Document(
                "_supportViewerCopy",
                new Document("$cond", List.of(
                        new Document("$eq", List.of("$ownerUserId", userId)),
                        1,
                        0)))));
        operations.add(context -> new Document("$sort", new Document()
                .append("_supportViewerCopy", -1)
                .append("dateIso", -1)
                .append("_id", 1)));
        operations.add(context -> new Document("$group", new Document()
                .append("_id", "$id")
                .append("selected", new Document("$first", "$$ROOT"))));
        operations.add(context -> new Document("$replaceRoot", new Document("newRoot", "$selected")));
        Document selectedCaseMatch = supportCaseSelectionMatchDocument(
                rangeStartMs,
                rangeEndMs,
                supportCaseFilter);
        if (!selectedCaseMatch.isEmpty()) {
            operations.add(context -> new Document("$match", selectedCaseMatch));
        }
        operations.add(context -> new Document("$facet", new Document()
                .append("metadata", List.of(new Document("$count", "total")))
                .append("items", List.of(
                        new Document("$sort", chatPageSortDocument(sort, sortAscending)),
                        new Document("$skip", offset),
                        new Document("$limit", limit)))));

        AggregationResults<Document> aggregationResults = mongoTemplate.aggregate(
                Aggregation.newAggregation(operations),
                "chats",
                Document.class);
        Document aggregationResult = aggregationResults.getUniqueMappedResult();
        List<Document> metadata = aggregationDocuments(
                aggregationResult == null ? null : aggregationResult.get("metadata"));
        long total = metadata.isEmpty() ? 0 : aggregationNumber(metadata.getFirst().get("total"));
        List<Chat> pageRecords = aggregationDocuments(
                aggregationResult == null ? null : aggregationResult.get("items")).stream()
                .map(document -> mongoTemplate.getConverter().read(Chat.class, document))
                .filter(Objects::nonNull)
                .toList();
        List<ChatDto> items = chatDtos(pageRecords, userId);
        long endOffset = (long) offset + items.size();
        String nextCursor = endOffset < total && !items.isEmpty() ? Long.toString(endOffset) : null;
        return chatPageResponse(userId, items, safePageTotal(total), nextCursor);
    }

    private ChatPageResponseDto chatPageResponse(
            String userId,
            List<ChatDto> items,
            int total,
            String nextCursor) {
        UserMenuCountersDto counters = profilePresentation.queryMenuCounters(userId);
        return new ChatPageResponseDto(
                items,
                total,
                nextCursor,
                normalizeCount(counters.chats()),
                counters.chat());
    }

    public ChatMembersPageResponseDto queryMembersPage(
            String chatId,
            String requestedUserId,
            Integer limitValue,
            String cursor,
            Boolean pendingOnly) {
        String userId = resolveChatActor(chatId, requireResolvedUserId(requestedUserId));
        ChatDocumentsSnapshot snapshot = requireChat(chatId, userId);
        Chat memberSource = snapshot.viewerChat() == null
                ? snapshot.chatDocuments().get(0)
                : snapshot.viewerChat();
        int limit = normalizeChatPageLimit(limitValue);
        int offset = parseChatCursorOffset(cursor);
        List<String> memberIds = safeMemberIds(memberSource.getMemberIds()).stream()
                .map(ChatRecordValues::normalizeId)
                .filter(StringUtils::hasText)
                .distinct()
                .toList();
        if (memberIds.isEmpty() || Boolean.TRUE.equals(pendingOnly)) {
            return new ChatMembersPageResponseDto(List.of(), 0, null);
        }

        var hidden = hiddenPeers(userId, memberIds);
        var allowed = memberIds.stream().filter(id -> !hidden.contains(id)).toList();
        var anchor = ChatCursor.read(cursor);
        var window = anchor == null ? allowed : allowed.stream().filter(id -> id.compareTo(anchor.id()) > 0).toList();
        var profiles = profileDirectory.pageByUserIdIn(window, offset, anchor == null ? limit : limit + 1);
        long total = anchor == null && profiles.size() < limit && (offset == 0 || !profiles.isEmpty())
                ? (long) offset + profiles.size() : profileDirectory.countByUserIdIn(allowed);
        boolean more = anchor == null ? (long) offset + profiles.size() < total : profiles.size() > limit;
        if (profiles.size() > limit) profiles = profiles.subList(0, limit);
        List<ChatMemberDto> items = profiles.stream()
                .map(user -> chatMapper.toMemberDto(
                        user,
                        MEMBER_STATUS_ACCEPTED))
                .filter(Objects::nonNull)
                .toList();
        return new ChatMembersPageResponseDto(
                items,
                safePageTotal(total),
                more && !items.isEmpty() ? new ChatCursor(items.getLast().id(), null, null).encode() : null);
    }

    public ChatMessageDto ensureInitialSystemMessage(String chatId, String text, String systemType) {
        return ensureInitialSystemMessageResult(chatId, text, systemType).message();
    }

    private InitialSystemMessageResult ensureInitialSystemMessageResult(
            String chatId,
            String text,
            String systemType) {
        String normalizedChatId = normalizeId(chatId);
        String normalizedText = normalizeText(text);
        String normalizedSystemType = firstNonBlank(systemType, "welcome");
        if (!StringUtils.hasText(normalizedChatId) || !StringUtils.hasText(normalizedText)) {
            return new InitialSystemMessageResult(null, false);
        }
        List<Chat> chatDocuments = ensureOwnerCopies(chatsRepository.findByChatId(normalizedChatId));
        if (chatDocuments.isEmpty()) {
            return new InitialSystemMessageResult(null, false);
        }

        String messageId = "system:" + normalizedSystemType;
        ChatMessage existing = chatMessagesRepository
                .findByChatIdAndMessageId(normalizedChatId, messageId)
                .orElse(null);
        if (existing != null) {
            return new InitialSystemMessageResult(chatMessageMapper.toDto(existing, ""), false);
        }

        ChatMessage message = buildSystemMessage(normalizedText, normalizedSystemType);
        message.setId(messageId);
        message.setSender("Templates System");
        message.setChatId(normalizedChatId);
        message.setMongoId(ChatMessage.buildMongoId(normalizedChatId, messageId));
        message.refreshMessageSearchFields();
        try {
            chatMessagesRepository.insert(message);
        } catch (DuplicateKeyException duplicate) {
            ChatMessage concurrentlyInserted = chatMessagesRepository
                    .findByChatIdAndMessageId(normalizedChatId, messageId)
                    .orElseThrow(() -> duplicate);
            return new InitialSystemMessageResult(chatMessageMapper.toDto(concurrentlyInserted, ""), false);
        }

        ChatStreamEvent streamEvent = messageEvent(normalizedChatId, message, chatDocuments);
        CompletableFuture<Boolean> redisPublish = publishChatEventAsync(streamEvent);
        List<Chat> updatedDocuments = updateChatSummaries(chatDocuments, message, "", false);
        observeChatEventPublish(redisPublish, streamEvent);
        chatPushNotificationService.notifyRecipients(updatedDocuments, streamEvent);
        adminTelemetryService.record(
                "chat.message.system.initial",
                "chats",
                normalizedChatId,
                normalizedSystemType);
        return new InitialSystemMessageResult(chatMessageMapper.toDto(message, ""), true);
    }

    @Override
    public String authorizedSocketActor(String chatId, String profileId) {
        return authorizedChatActor(chatId, profileId);
    }

    /** Reuse the chat's existing app-admin or resource-member management authority. */
    public boolean canModerateCall(String chatId, String userId) {
        String actor = resolveChatActor(normalizeId(chatId), normalizeId(userId));
        if (!hasChatAccess(chatId, actor)) return false;
        if (isAdminUser(findUser(actor))) return true;
        return false;
    }

    @Override
    List<Chat> updateChatSummaries(
            List<Chat> chatDocuments,
            ChatMessage message,
            String lastSenderId,
            boolean clearUnreadForSender) {
        if (chatDocuments == null || chatDocuments.isEmpty() || message == null) {
            return List.of();
        }
        List<Chat> updatedDocuments = new ArrayList<>(chatDocuments.size());
        List<ChatCounterChange> counterChanges = new ArrayList<>();
        BulkOperations bulk = mongoTemplate.bulkOps(BulkOperations.BulkMode.UNORDERED, Chat.class);
        boolean hasBulkUpdates = false;
        String summary = chatMessageMapper.summary(message);
        String subject = ChatMessageMapper.previewSubject(message);
        String sentAtIso = message.getSentAtIso();
        String normalizedLastSenderId = normalizeId(lastSenderId);
        for (Chat existing : chatDocuments) {
            if (existing == null || !StringUtils.hasText(existing.getMongoId())) {
                continue;
            }
            Chat next = copyChat(existing);
            next.setLastMessageId(message.getId());
            next.setLastMessage(summary);
            next.setLastSubjectUserId(subject);
            next.setLastSenderId(normalizedLastSenderId);
            next.setDateIso(sentAtIso);
            boolean senderCopy = clearUnreadForSender && normalizedLastSenderId.equals(normalizeId(next.getOwnerUserId()));
            next.setUnread(senderCopy ? 0 : (int) Math.min(Integer.MAX_VALUE, (long) normalizeCount(existing.getUnread()) + 1));
            next.setRevision(nextChatRevision(existing));
            updatedDocuments.add(next);
            int unreadDelta = normalizeCount(next.getUnread()) - normalizeCount(existing.getUnread());
            if (unreadDelta != 0) {
                counterChanges.add(new ChatCounterChange(next, unreadDelta));
            }

            Update update = previewUpdate(next)
                    .set("lastSubjectUserId", next.getLastSubjectUserId())
                    .set("unread", next.getUnread());
            bulk.updateOne(Query.query(Criteria.where("_id").is(existing.getMongoId()).and("archivedAtIso").is(null)), update);
            hasBulkUpdates = true;
        }
        if (hasBulkUpdates) {
            bulk.execute();
            incrementStoredChatCounters(counterChanges);

        }
        return updatedDocuments;
    }

    @Override
    Chat reduceUnread(Chat chat, String viewer, int count, boolean whole) {
        if (chat == null || !viewer.equals(chat.getOwnerUserId())) return null;
        var query = Query.query(Criteria.where("chatId").is(chat.getChatId()).and("ownerUserId").is(viewer)
                .and("archivedAtIso").is(null).and("unread").gt(0));
        AggregationExpression remaining = context -> new Document("$max", List.of(0,
                new Document("$subtract", List.of("$unread", count))));
        AggregationExpression revision = context -> new Document("$add", List.of(
                new Document("$max", List.of(1L, "$revision")), 1L));
        var update = AggregationUpdate.update().set("unread").toValue(whole ? 0 : remaining)
                .set("revision").toValue(revision);
        Chat previous = mongoTemplate.findAndModify(query, update, Chat.class);
        if (previous == null) return null;
        int before = normalizeCount(previous.getUnread());
        int after = whole ? 0 : Math.max(0, before - count);
        previous.setUnread(after);
        previous.setRevision(nextChatRevision(previous));
        applyReadDelta(previous, viewer, after - before);
        return previous;
    }

    @Override
    String chatCounterContextField(String channelType) {
        return switch (safeText(channelType)) {
            case "contact" -> "contacts";
            case CHAT_CHANNEL_APP_SUPPORT, CHAT_CHANNEL_SUPPORT_CASE -> "appSupport";
            default -> "";
        };
    }

    ChatDto toChatDto(Chat chat, Map<String, ProfileSummary> usersById, String viewer, Set<String> hidden) {
        return chatMapper.toDto(chat, usersById, viewer, hidden);
    }

    private List<ChatDto> chatDtos(List<Chat> records, String viewer) {
        Map<String, ProfileSummary> usersById = chatMemberUsers(records);
        var ids = new LinkedHashSet<>(usersById.keySet());
        records.stream().map(Chat::getLastSenderId).filter(StringUtils::hasText)
                .map(ChatRecordValues::normalizeId).forEach(ids::add);
        var hidden = hiddenPeers(viewer, ids);
        return records.stream().map(record -> toChatDto(record, usersById, viewer, hidden)).toList();
    }

    @Override
    boolean hasChatAccess(Chat chat, String userId) {
        if (chat == null || !StringUtils.hasText(userId)) {
            return false;
        }
        String normalizedUserId = normalizeId(userId);
        if (normalizedUserId.equals(normalizeId(chat.getOwnerUserId()))) {
            return StringUtils.hasText(chat.getArchivedAtIso()) || !directChatBlocked(chat);
        }
        ProfileSummary admin = isSupportCaseChat(chat) ? findUser(normalizedUserId) : null;
        if (admin != null && isAdminUser(admin)) {
            return Objects.equals(admin.getWorkspaceGroupId(), chat.getSupportBaseGroupId());
        }
        return safeMemberIds(chat.getMemberIds()).stream()
                .map(ChatRecordValues::normalizeId)
                .anyMatch(normalizedUserId::equals) && !directChatBlocked(chat);
    }

    private boolean directChatBlocked(Chat chat) {
        if (!"contact".equals(chat.getChannelType()) || Boolean.TRUE.equals(chat.getContactGroup())) return false;
        var ids = safeMemberIds(chat.getMemberIds());
        if (ids.size() != 2) return false;
        var query = Query.query(Criteria.where("userId").in(ids));
        query.fields().include("userId", "blockedUserIds");
        try {
            for (var user : mongoTemplate.find(query, Document.class, "users")) {
                String peer = ids.getFirst().equals(user.getString("userId")) ? ids.getLast() : ids.getFirst();
                if (blockedIds(user).contains(peer)) return true;
            }
            return false;
        } catch (org.springframework.dao.DataAccessException e) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, null, e);
        }
    }

    private boolean isAdminUser(ProfileSummary user) {
        return adminMenuCounterService.isAdminUser(user);
    }

    private Criteria chatPageCriteria(
            String userId,
            String contextFilter,
            String rangeStartIso,
            String rangeEndIso) {
        List<Criteria> criteria = new ArrayList<>();
        criteria.add(Criteria.where("ownerUserId").is(normalizeId(userId)).and("archivedAtIso").is(null));
        List<String> channels = new ArrayList<>();
        for (String key : contextFilter.split(",")) {
            switch (key) {
                case "contacts" -> channels.add("contact");
                case "appSupport", "service" -> {
                    channels.add(CHAT_CHANNEL_APP_SUPPORT);
                    channels.add(CHAT_CHANNEL_SUPPORT_CASE);
                }
            }
        }
        if (channels.size() == 1) criteria.add(Criteria.where("channelType").is(channels.getFirst()));
        else if (!channels.isEmpty()) criteria.add(Criteria.where("channelType").in(channels));
        String normalizedRangeStart = safeText(rangeStartIso);
        String normalizedRangeEnd = safeText(rangeEndIso);
        if (StringUtils.hasText(normalizedRangeStart) || StringUtils.hasText(normalizedRangeEnd)) {
            Criteria dateCriteria = Criteria.where("dateIso");
            if (StringUtils.hasText(normalizedRangeStart)) {
                dateCriteria = dateCriteria.gte(normalizedRangeStart);
            }
            if (StringUtils.hasText(normalizedRangeEnd)) {
                dateCriteria = dateCriteria.lte(normalizedRangeEnd);
            }
            criteria.add(dateCriteria);
        }
        return new Criteria().andOperator(criteria.toArray(Criteria[]::new));
    }

    private record InitialSystemMessageResult(ChatMessageDto message, boolean inserted) {
    }

}
