package com.raxim.myscoutee.microservices.transport.chat;

import com.raxim.myscoutee.domain.chat.api.ChatQueries;
import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import java.net.URI;
import java.util.Map;
import java.time.Duration;
import com.raxim.myscoutee.microservices.transport.common.RemoteReadTransport;
import io.micrometer.core.instrument.MeterRegistry;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

/** Bounded scoped call to the existing owner; no automatic retries. */
public final class RemoteChatQueries<Detail, Page, Messages> extends RemoteReadTransport implements ChatQueries<Detail, Page, Messages> {
    private final TypeReference<ChatQueriesProtocol.Result<Detail>> detailType;
    private final TypeReference<ChatQueriesProtocol.Result<Page>> pageType;
    private final TypeReference<ChatQueriesProtocol.Result<Messages>> messagesType;
    private final ObjectMapper mapper;
    private final ActorDelegation.Signer signer;
    public RemoteChatQueries(URI origin, String token, boolean allowHttp, Duration connectTimeout,
            Duration requestTimeout, ObjectMapper mapper, MeterRegistry metrics, ActorDelegation.Signer signer,
            TypeReference<ChatQueriesProtocol.Result<Detail>> detailType,
            TypeReference<ChatQueriesProtocol.Result<Page>> pageType,
            TypeReference<ChatQueriesProtocol.Result<Messages>> messagesType) {
        super(origin, token, allowHttp, connectTimeout, requestTimeout, mapper, metrics); this.mapper = mapper; this.signer = signer;
        this.detailType = detailType;
        this.pageType = pageType;
        this.messagesType = messagesType;
    }
    @Override public Detail queryChatById(String chatId, String requestedUserId) {
        var command = new ChatQueriesProtocol.QueryChatById1(ChatQueriesProtocol.Scope.current(), chatId, requestedUserId);
        return ownerExchange(ChatQueriesProtocol.QUERYCHATBYID_1, command, ChatQueriesProtocol.valid(command),
                detailType, "chat-queries.querychatbyid_1");
    }
    @Override public Page queryChatPage(String requestedUserId, String contextFilterValue, String sortValue, String sortDirectionValue, String secondaryFilterValue, String cursor, Integer limitValue, String rangeStartIso, String rangeEndIso, Boolean adminServiceOnly, String supportCaseFilterValue) {
        var command = new ChatQueriesProtocol.QueryChatPage1(ChatQueriesProtocol.Scope.current(), requestedUserId, contextFilterValue, sortValue, sortDirectionValue, secondaryFilterValue, cursor, limitValue, rangeStartIso, rangeEndIso, adminServiceOnly, supportCaseFilterValue);
        return ownerExchange(ChatQueriesProtocol.QUERYCHATPAGE_1, command, ChatQueriesProtocol.valid(command),
                pageType, "chat-queries.querychatpage_1");
    }
    @Override public Messages queryMessagesPage(String chatId, String requestedUserId, Integer limit, String cursor) {
        var command = new ChatQueriesProtocol.QueryMessagesPage1(ChatQueriesProtocol.Scope.current(), chatId, requestedUserId, limit, cursor);
        return ownerExchange(ChatQueriesProtocol.QUERYMESSAGESPAGE_1, command, ChatQueriesProtocol.valid(command),
                messagesType, "chat-queries.querymessagespage_1");
    }
    @Override public Messages queryMessagesPage(String chatId, String requestedUserId, Integer limit, String cursor, String targetMessageId) {
        var command = new ChatQueriesProtocol.QueryMessagesPage2(ChatQueriesProtocol.Scope.current(), chatId, requestedUserId, limit, cursor, targetMessageId);
        return ownerExchange(ChatQueriesProtocol.QUERYMESSAGESPAGE_2, command, ChatQueriesProtocol.valid(command),
                messagesType, "chat-queries.querymessagespage_2");
    }
    @Override public Messages queryMessagesPage(String chatId, String requestedUserId, Integer limit, String cursor, String targetMessageId, boolean markViewed) {
        var command = new ChatQueriesProtocol.QueryMessagesPage3(ChatQueriesProtocol.Scope.current(), chatId, requestedUserId, limit, cursor, targetMessageId, markViewed);
        return ownerExchange(ChatQueriesProtocol.QUERYMESSAGESPAGE_3, command, ChatQueriesProtocol.valid(command),
                messagesType, "chat-queries.querymessagespage_3");
    }

    private <T> T ownerExchange(String path, Object command, boolean valid,
            TypeReference<ChatQueriesProtocol.Result<T>> type, String operation) {
        if (!valid) throw new IllegalArgumentException("Invalid chat-queries request");
        byte[] bytes = mapper.writeValueAsBytes(command);
        if (bytes.length > ChatQueriesProtocol.MAX_REQUEST_BYTES) {
            throw new IllegalArgumentException("chat-queries request exceeds byte limit");
        }
        try {
            var proof = signer.issueForCurrent(ChatQueriesProtocol.AUDIENCE, "POST", path, bytes);
            return exchangeAuthorized(path, bytes, type, operation, ChatQueriesProtocol.MAX_RESPONSE_BYTES,
                    result -> Boolean.TRUE.equals(result.resolved()), Map.of(ActorDelegation.HEADER, proof)).value();
        } catch (RemoteReadException failure) {
            if (failure.status() >= 400 && failure.status() < 500 && "OWNER_REJECTED".equals(failure.remoteCode()))
                throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatusCode.valueOf(failure.status()));
            throw failure;
        }
    }

}
