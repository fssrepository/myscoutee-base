package com.raxim.myscoutee.domain.chat.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Map;
import java.util.concurrent.Executors;
import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.common.redis.RedisStreamRetentionService;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.connection.stream.MapRecord;
import org.springframework.data.redis.connection.stream.RecordId;
import org.springframework.data.redis.connection.stream.StreamOffset;
import org.springframework.data.redis.connection.stream.StreamReadOptions;
import org.springframework.data.redis.connection.stream.StreamRecords;
import org.springframework.data.redis.core.StreamOperations;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import tools.jackson.databind.ObjectMapper;

class ChatStreamIsolationTest {
    @Test
    @SuppressWarnings("unchecked")
    void isolatesIdenticalChatIdsAcrossTheAsyncWriterAndConsumer() throws Exception {
        var redis = mock(StringRedisTemplate.class);
        StreamOperations<String, Object, Object> stream = mock(StreamOperations.class);
        when(redis.opsForStream()).thenReturn(stream);
        var records = new ArrayList<MapRecord<String, Object, Object>>();
        when(stream.add(any(MapRecord.class))).thenAnswer(call -> {
            MapRecord<String, Object, Object> record = call.getArgument(0);
            var id = RecordId.of((records.size() + 1) + "-0");
            records.add(record.withId(id));
            return id;
        });
        when(stream.read(any(StreamReadOptions.class), any(StreamOffset[].class))).thenReturn(records);
        var json = new ObjectMapper();
        var registry = new ChatWebSocketSessionRegistry(json);
        var publisher = new ChatStreamPublisher(redis, json, mock(RedisStreamRetentionService.class));
        var consumer = new ChatStreamConsumer(redis, json, registry, 0);
        var real = socket("real");
        var demo = socket("demo");
        try (var writer = Executors.newSingleThreadExecutor()) {
            MongoSessionModeContext.set(MongoSessionMode.REAL);
            registry.register("same", "alice", real);
            MongoSessionModeContext.set(MongoSessionMode.DEMO);
            assertThat(registry.isUserConnected("same", "alice")).isFalse();
            registry.register("same", "bob", demo);
            var event = ChatStreamEvent.typing("same", "sender", "Sender", "S", "man", true);
            assertThat(publisher.publishAsync(event, writer).get()).isTrue();
            MongoSessionModeContext.clear();
            assertThat(consumer.poll()).isTrue();
            verify(real, never()).sendMessage(any());
            verify(demo).sendMessage(any(TextMessage.class));

            records.clear();
            assertThat(publisher.publish(event)).isTrue();
            records.add(StreamRecords.<String, Object, Object>mapBacked(
                    Map.of("payload", json.writeValueAsString(event))).withStreamKey(ChatStreamPublisher.STREAM_KEY)
                    .withId(RecordId.of("3-0")));
            records.add(StreamRecords.<String, Object, Object>mapBacked(
                    Map.of("payload", json.writeValueAsString(event), "demo", "unknown"))
                    .withStreamKey(ChatStreamPublisher.STREAM_KEY).withId(RecordId.of("4-0")));
            assertThat(consumer.poll()).isTrue();
            verify(real, times(1)).sendMessage(any(TextMessage.class));
            verify(demo, times(1)).sendMessage(any(TextMessage.class));
        } finally {
            MongoSessionModeContext.clear();
            consumer.stopConsumer();
            registry.shutdownBroadcastExecutor();
        }
    }

    @Test
    void viewerMessagesAreNeverSharedAcrossRecipientsOrExposedAsMetadata() throws Exception {
        var json = new ObjectMapper();
        var registry = new ChatWebSocketSessionRegistry(json);
        var restricted = socket("restricted");
        var other = socket("other");
        var excluded = socket("excluded");
        try {
            MongoSessionModeContext.set(MongoSessionMode.REAL);
            registry.register("room", "a", restricted);
            registry.register("room", "b", other);
            registry.register("room", "c", excluded);
            var event = json.readValue("""
                    {"type":"message","chatId":"room","senderId":"s","senderName":"Alex","text":"shared"}
                    """, ChatStreamEvent.class);
            var view = json.readValue("""
                    {"senderHidden":true,"text":"masked","mine":false}
                    """, com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto.class);
            var scoped = event.forRecipients(Map.of("a", view), Map.of("a", true, "b", true, "c", false));
            registry.broadcast(json.readValue(json.writeValueAsString(scoped), ChatStreamEvent.class), MongoSessionMode.REAL);
            var sent = org.mockito.ArgumentCaptor.forClass(TextMessage.class);
            verify(restricted).sendMessage(sent.capture());
            assertThat(sent.getValue().getPayload()).contains("masked", "senderHidden")
                    .doesNotContain("Alex", "viewerMessages", "recipientIds", "shared");
            verify(other).sendMessage(sent.capture());
            assertThat(sent.getValue().getPayload()).contains("Alex", "shared")
                    .doesNotContain("masked", "viewerMessages", "recipientIds");
            verify(excluded, never()).sendMessage(any());
        } finally {
            MongoSessionModeContext.clear();
            registry.shutdownBroadcastExecutor();
        }
    }

    @Test
    void callUpdatesRecheckAccessInEachSessionModeBeforeDelivery() throws Exception {
        var access = mock(com.raxim.myscoutee.domain.chat.api.ChatSocketActions.class);
        var registry = mock(ChatWebSocketSessionRegistry.class);
        var calls = new ChatCallSignalingService(access, registry, "", "unused", 3478, 3478);
        var viewer = socket("viewer");
        var demo = socket("demo");
        var closed = socket("closed");
        var offline = socket("offline");
        when(closed.isOpen()).thenReturn(false);
        when(viewer.getAttributes()).thenReturn(new java.util.HashMap<>());
        when(viewer.getUri()).thenReturn(java.net.URI.create("ws://local.test/ws"));
        when(registry.chatIds()).thenReturn(java.util.Set.of("room"));
        when(registry.chatSessions("room")).thenReturn(java.util.List.of(
                new ChatWebSocketSessionRegistry.SessionRef(closed, "closed", MongoSessionMode.REAL),
                new ChatWebSocketSessionRegistry.SessionRef(offline, "offline", MongoSessionMode.DEMO),
                new ChatWebSocketSessionRegistry.SessionRef(demo, "viewer", MongoSessionMode.DEMO),
                new ChatWebSocketSessionRegistry.SessionRef(viewer, "viewer", MongoSessionMode.REAL)));
        when(access.hasChatAccess("room", "offline")).thenThrow(
                new org.springframework.dao.DataAccessResourceFailureException("offline"));
        when(access.hasChatAccess("room", "viewer")).thenAnswer(c -> MongoSessionModeContext.currentMode() == MongoSessionMode.REAL);
        calls.publishAvailability(true);
        calls.publishAvailability(true);
        verify(registry).sendEvent(viewer, Map.of("type", "call", "chatId", "room", "kind", "availability", "available", true));
        verify(access, never()).hasChatAccess("room", "closed");
        verify(registry, never()).sendEvent(eq(demo), any());
        verify(registry, never()).sendEvent(eq(offline), any());
        assertThat(MongoSessionModeContext.currentMode()).isEqualTo(MongoSessionMode.REAL);

        var id = java.util.UUID.randomUUID().toString();
        var join = new ChatCallSignalingService.Request("join", id, null, "AQ==", null, false,
                "owned-0", java.util.UUID.randomUUID().toString(), null, null);
        calls.handle(viewer, "room", "viewer", join);
        var peer = socket("peer");
        when(peer.getAttributes()).thenReturn(new java.util.HashMap<>());
        when(access.hasChatAccess("room", "peer")).thenReturn(true);
        var decline = new ChatCallSignalingService.Request("decline", id, null, null, null, null, null, null, null, null);
        calls.handle(peer, "room", "peer", decline);
        when(access.hasChatAccess("room", "viewer")).thenReturn(false);
        calls.handle(peer, "room", "peer", decline);
        verify(registry).sendEvent(eq(viewer), argThat(event ->
                event instanceof ChatCallSignalingService.Event e && e.kind().equals("declined")));
        calls.disconnected(viewer);
    }

    @Test
    void callDiscoveryUsesTheSocketHostOnlyForDefaultNodes() throws Exception {
        var access = mock(com.raxim.myscoutee.domain.chat.api.ChatSocketActions.class);
        var registry = mock(ChatWebSocketSessionRegistry.class);
        when(access.hasChatAccess("room", "viewer")).thenReturn(true);
        var calls = new ChatCallSignalingService(access, registry, "", "unused", 3478, 3479);
        var viewer = socket("viewer");
        when(viewer.getAttributes()).thenReturn(new java.util.HashMap<>());
        var config = new ChatCallSignalingService.Request("configuration", null, null, null, null, null, null, null, null, null);
        for (var uri : java.util.Arrays.asList(null, java.net.URI.create("/ws"))) {
            when(viewer.getUri()).thenReturn(uri);
            org.assertj.core.api.Assertions.assertThatThrownBy(() -> calls.handle(viewer, "room", "viewer", config))
                    .isInstanceOf(IllegalArgumentException.class);
        }
        when(viewer.getUri()).thenReturn(java.net.URI.create("ws://[::1]:8080/ws"));
        calls.handle(viewer, "room", "viewer", config);
        verify(registry).sendEvent(viewer, Map.of("type", "call", "chatId", "room", "kind", "configuration",
                "nodes", java.util.List.of(new ChatCallSignalingService.StunNode("owned-0", "MyScoutee",
                        java.util.List.of("stun:[::1]:3479"))), "available", false));
        var configured = new ChatCallSignalingService(access, registry, "stun:first, , stuns:second", "unused", 3478, 3479);
        when(viewer.getUri()).thenReturn(null);
        configured.handle(viewer, "room", "viewer", config);
        verify(registry).sendEvent(eq(viewer), argThat(event -> event.toString().contains("owned-1")
                && event.toString().contains("stuns:second")));
        org.assertj.core.api.Assertions.assertThatThrownBy(() ->
                new ChatCallSignalingService(access, registry, "stun:first,https://invalid", "unused", 3478, 3479))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void callAvailabilityRequiresACompleteMatchingBindingResponse() throws Exception {
        var access = mock(com.raxim.myscoutee.domain.chat.api.ChatSocketActions.class);
        var registry = mock(ChatWebSocketSessionRegistry.class);
        var calls = new ChatCallSignalingService(access, registry, "", "127.0.0.1", 3478, 3478);
        var viewer = socket("viewer");
        when(registry.chatIds()).thenReturn(java.util.Set.of("room"));
        when(registry.chatSessions("room")).thenReturn(java.util.List.of(
                new ChatWebSocketSessionRegistry.SessionRef(viewer, "viewer", MongoSessionMode.REAL)));
        when(access.hasChatAccess("room", "viewer")).thenReturn(true);
        for (String failure : java.util.List.of("read", "short", "type", "length", "cookie", "transaction", "ok", "ok", "read")) {
            try (var sockets = mockConstruction(java.net.DatagramSocket.class, (socket, context) -> {
                var sent = new byte[20];
                doAnswer(call -> {
                    var packet = call.getArgument(0, java.net.DatagramPacket.class);
                    System.arraycopy(packet.getData(), 0, sent, 0, 20);
                    assertThat(sent[1]).isEqualTo((byte) 1);
                    return null;
                }).when(socket).send(any());
                doAnswer(call -> {
                    if ("read".equals(failure)) throw new IOException("offline");
                    var packet = call.getArgument(0, java.net.DatagramPacket.class);
                    var reply = packet.getData();
                    System.arraycopy(sent, 0, reply, 0, 20);
                    reply[0] = 1;
                    packet.setLength("short".equals(failure) ? 19 : 20);
                    switch (failure) {
                        case "type" -> reply[0] = 0;
                        case "length" -> reply[3] = 4;
                        case "cookie" -> reply[4] ^= 1;
                        case "transaction" -> reply[8] ^= 1;
                    }
                    return null;
                }).when(socket).receive(any());
            })) {
                calls.refreshAvailability();
                verify(sockets.constructed().getFirst()).close();
            }
        }
        for (boolean value : java.util.List.of(true, false)) {
            verify(registry).sendEvent(viewer, Map.of("type", "call", "chatId", "room", "kind", "availability", "available", value));
        }
    }

    private static WebSocketSession socket(String id) {
        var socket = mock(WebSocketSession.class);
        when(socket.getId()).thenReturn(id);
        when(socket.isOpen()).thenReturn(true);
        return socket;
    }
}
