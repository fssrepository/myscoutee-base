package com.raxim.myscoutee.domain.chat.service;


import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import static org.springframework.web.socket.handler.WebSocketSessionDecorator.unwrap;

import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatSocketEventDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;

import tools.jackson.databind.ObjectMapper;

@Service
public class ChatWebSocketSessionRegistry implements com.raxim.myscoutee.domain.chat.api.ChatPresence {
    private static final Logger LOGGER = LoggerFactory.getLogger(ChatWebSocketSessionRegistry.class);

    private final ObjectMapper objectMapper;
    private ChatBroadcastAudience audience;

    @org.springframework.beans.factory.annotation.Autowired(required = false)
    void setAudience(ChatBroadcastAudience audience) {
        this.audience = audience;
    }
    private final Map<String, Map<String, SessionRef>> sessionsByChatId = new ConcurrentHashMap<>();
    private final ExecutorService broadcastExecutor = Executors.newVirtualThreadPerTaskExecutor();

    public ChatWebSocketSessionRegistry(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
    }

    @PreDestroy
    void shutdownBroadcastExecutor() {
        broadcastExecutor.shutdownNow();
    }

    public void register(String chatId, String userId, WebSocketSession session) {
        if (!StringUtils.hasText(chatId) || !StringUtils.hasText(userId) || session == null) {
            return;
        }
        var ref = new SessionRef(session, userId.trim(), MongoSessionModeContext.currentMode());
        sessionsByChatId.compute(chatId.trim(), (key, sessions) -> {
            if (sessions == null) sessions = new ConcurrentHashMap<>();
            sessions.put(session.getId(), ref);
            return sessions;
        });
    }

    public void unregister(WebSocketSession session) {
        if (session == null) {
            return;
        }
        String id = session.getId();
        for (var entry : sessionsByChatId.entrySet()) {
            var ref = entry.getValue().get(id);
            if (ref == null || unwrap(ref.session()) != unwrap(session)) continue;
            sessionsByChatId.computeIfPresent(entry.getKey(), (key, sessions) -> {
                sessions.remove(id, ref);
                return sessions.isEmpty() ? null : sessions;
            });
        }
    }

    public Set<String> chatIds() { return Set.copyOf(sessionsByChatId.keySet()); }

    public boolean isUserConnected(String chatId, String userId) {
        if (!StringUtils.hasText(chatId) || !StringUtils.hasText(userId)) {
            return false;
        }
        Map<String, SessionRef> sessions = sessionsByChatId.get(chatId.trim());
        if (sessions == null) {
            return false;
        }
        String normalizedUserId = userId.trim();
        for (SessionRef ref : sessions.values()) {
            if (ref.mode() == MongoSessionModeContext.currentMode()
                    && normalizedUserId.equals(ref.userId()) && ref.session().isOpen()) {
                return true;
            }
        }
        return false;
    }

    boolean isRegistered(String chatId, String userId, WebSocketSession session) {
        var ref = sessionsByChatId.getOrDefault(chatId, Map.of()).get(session.getId());
        return ref != null && unwrap(ref.session()) == unwrap(session) && ref.mode() == MongoSessionModeContext.currentMode()
                && ref.userId().equals(userId) && session.isOpen();
    }

    public List<SessionRef> chatSessions(String chatId) {
        var sessions = sessionsByChatId.get(chatId);
        return sessions == null ? List.of() : List.copyOf(sessions.values());
    }

    public void sendEvent(WebSocketSession session, Object event) throws IOException {
        sendPayload(session, objectMapper.writeValueAsString(event));
    }

    public void broadcast(ChatStreamEvent event, MongoSessionMode sourceMode) {
        if (event == null || !StringUtils.hasText(event.chatId())) {
            return;
        }
        Map<String, SessionRef> sessions = sessionsByChatId.get(event.chatId().trim());
        if (sessions == null) {
            return;
        }
        List<SessionRef> sessionRefs = List.copyOf(sessions.values());
        PayloadCache payloadCache = new PayloadCache();
        Map<Future<?>, WebSocketSession> futures = new LinkedHashMap<>();
        Set<String> allowed = null;
        for (SessionRef sessionRef : sessionRefs) {
            if (sessionRef.mode() != sourceMode) continue;
            if (event.recipientIds() != null && !Boolean.TRUE.equals(event.recipientIds().get(sessionRef.userId()))) continue;
            if (audience != null && audience.supports(event.chatId())) {
                if (allowed == null) allowed = audience.members(event.chatId(), sourceMode);
                if (!allowed.contains(sessionRef.userId())) {
                    unregister(sessionRef.session());
                    try { sessionRef.session().close(org.springframework.web.socket.CloseStatus.NOT_ACCEPTABLE); }
                    catch (IOException ignored) { }
                    continue;
                }
            }
            var session = sessionRef.session();
            futures.put(broadcastExecutor.submit(() -> {
                try {
                    if (session.isOpen()) {
                        sendPayload(session, payloadFor(event, sessionRef.userId(), payloadCache));
                    } else {
                        unregister(session);
                    }
                } catch (Exception failure) {
                    // Cleanup must still happen if the thread waiting for the sends is interrupted.
                    unregister(session);
                    throw failure;
                }
                return null;
            }), session);
        }
        awaitBroadcast(futures);
    }

    void awaitBroadcast(Map<Future<?>, WebSocketSession> futures) {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        for (var entry : futures.entrySet()) {
            try {
                entry.getKey().get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
            } catch (TimeoutException timeout) {
                entry.getKey().cancel(true);
                var session = entry.getValue();
                unregister(session);
                try { session.close(org.springframework.web.socket.CloseStatus.SESSION_NOT_RELIABLE); }
                catch (IOException ignored) { }
            } catch (InterruptedException exception) {
                Thread.currentThread().interrupt();
                return;
            } catch (ExecutionException exception) {
                var session = entry.getValue();
                if (!(exception.getCause() instanceof IOException)) {
                    LOGGER.warn("Unable to send websocket chat event to session {}.", session.getId(), exception.getCause());
                }
            }
        }
    }

    public void sendAck(WebSocketSession session, String chatId, ChatMessageDto message) {
        if (session == null || !session.isOpen() || message == null || !StringUtils.hasText(chatId)) {
            return;
        }
        try {
            String payload = objectMapper.writeValueAsString(new ChatSocketEventDto(
                    "ack",
                    chatId,
                    message,
                    null,
                    null,
                    message.id(),
                    message.clientId(),
                    null));
            sendPayload(session, payload);
        } catch (Exception exception) {
            LOGGER.warn("Unable to send websocket chat ack to session {}.", session.getId(), exception);
            unregister(session);
        }
    }

    private void sendPayload(WebSocketSession session, String payload) throws IOException {
        // The transport creates a fresh authentication decorator for each callback.
        synchronized (unwrap(session)) {
            if (session.isOpen()) {
                session.sendMessage(new TextMessage(payload));
            }
        }
    }

    private static final class PayloadCache {
        private final Object lock = new Object();
        private final Map<String, String> values = new LinkedHashMap<>();
    }

    private String payloadFor(ChatStreamEvent event, String userId, PayloadCache payloadCache) throws IOException {
        String cacheKey = payloadCacheKey(event, userId);
        synchronized (payloadCache.lock) {
            String payload = payloadCache.values.get(cacheKey);
            if (payload == null) {
                ChatSocketEventDto socketEvent = event.toSocketEvent(userId);
                payload = objectMapper.writeValueAsString(socketEvent);
                payloadCache.values.put(cacheKey, payload);
            }
            return payload;
        }
    }

    private String payloadCacheKey(ChatStreamEvent event, String userId) {
        String type = normalize(event.type());
        if ("message".equals(type)) {
            if (event.viewerMessages() != null && event.viewerMessages().containsKey(userId)) return "viewer:" + userId;
            return Objects.equals(normalize(event.senderId()), normalize(userId)) ? "message:mine" : "message:other";
        }
        return type;
    }

    private String normalize(String value) {
        return StringUtils.hasText(value) ? value.trim() : "";
    }

    public record SessionRef(WebSocketSession session, String userId, MongoSessionMode mode) {
    }
}
