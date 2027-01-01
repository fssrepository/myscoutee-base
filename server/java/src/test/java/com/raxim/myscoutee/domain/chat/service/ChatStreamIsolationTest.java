package com.raxim.myscoutee.domain.chat.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import com.raxim.myscoutee.domain.chat.api.ChatSocketActions;
import com.raxim.myscoutee.domain.chat.service.ChatCallSignalingService.Event;
import com.raxim.myscoutee.domain.chat.service.ChatCallSignalingService.Request;
import java.util.UUID;
import static org.mockito.Mockito.*;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import org.springframework.web.socket.CloseStatus;
import java.util.concurrent.Executors;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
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
import org.springframework.web.socket.handler.WebSocketSessionDecorator;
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
            for (String invalid : List.of("{", " ", "null")) {
                records.add(StreamRecords.<String, Object, Object>mapBacked(Map.of("payload", invalid, "demo", "false"))
                        .withStreamKey(ChatStreamPublisher.STREAM_KEY).withId(RecordId.of((records.size() + 1) + "-0")));
            }
            assertThat(publisher.publish(event)).isTrue();
            records.add(StreamRecords.<String, Object, Object>mapBacked(
                    Map.of("payload", json.writeValueAsString(event))).withStreamKey(ChatStreamPublisher.STREAM_KEY)
                    .withId(RecordId.of("5-0")));
            records.add(StreamRecords.<String, Object, Object>mapBacked(
                    Map.of("payload", json.writeValueAsString(event), "demo", "unknown"))
                    .withStreamKey(ChatStreamPublisher.STREAM_KEY).withId(RecordId.of("6-0")));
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
        var access = roomAccess();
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
        when(registry.isRegistered("room", "viewer", viewer)).thenReturn(true);
        calls.handle(viewer, "room", "viewer", join);
        var peer = socket("peer");
        when(registry.isRegistered("room", "peer", peer)).thenReturn(true);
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
        var access = roomAccess();
        var registry = mock(ChatWebSocketSessionRegistry.class);
        when(access.hasChatAccess("room", "viewer")).thenReturn(true);
        var calls = new ChatCallSignalingService(access, registry, "", "unused", 3478, 3479);
        var viewer = socket("viewer");
        when(viewer.getAttributes()).thenReturn(new java.util.HashMap<>());
        when(registry.isRegistered("room", "viewer", viewer)).thenReturn(true);
        var config = new ChatCallSignalingService.Request("configuration", null, null, null, null, null, null, null, null, null);
        for (var uri : java.util.Arrays.asList(null, java.net.URI.create("/ws"), java.net.URI.create("ws://[fe80::1%25eth0]/ws"))) {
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
        var access = roomAccess();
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

    private static ChatSocketActions roomAccess() {
        var access = mock(ChatSocketActions.class);
        doCallRealMethod().when(access).authorizedSocketActor(anyString(), anyString());
        return access;
    }

    private static final class CallRoom implements AutoCloseable {
        final ChatSocketActions access = roomAccess();
        final ChatWebSocketSessionRegistry registry = spy(new ChatWebSocketSessionRegistry(new ObjectMapper()));
        final ChatCallSignalingService calls = new ChatCallSignalingService(access, registry, "stun:a,stun:b", "unused", 3478, 3478);
        final String id = UUID.randomUUID().toString();
        final WebSocketSession host = add("host"), peer = add("peer"), other = add("other");
        final ArrayList<Event> events = new ArrayList<>();

        CallRoom() throws IOException {
            doAnswer(invocation -> {
                if (invocation.getArgument(1) instanceof Event event) events.add(event);
                return null;
            }).when(registry).sendEvent(any(), any());
            when(access.canModerateCall("room", "host")).thenReturn(true);
            calls.publishAvailability(true);
        }

        WebSocketSession add(String name) {
            var session = socket(name);
            when(session.getAttributes()).thenReturn(new java.util.HashMap<>());
            when(access.hasChatAccess("room", name)).thenReturn(true);
            registry.register("room", name, session);
            return session;
        }

        Request join() {
            return new Request("join", id, null, "AQ==", null, false, "owned-0", UUID.randomUUID().toString(), null, null);
        }

        void send(WebSocketSession session, Request request) throws IOException {
            calls.handle(session, "room", session.getId(), request);
        }

        void reject(WebSocketSession session, Request request) {
            assertThatThrownBy(() -> send(session, request)).isInstanceOf(IllegalArgumentException.class);
        }

        Request frame(String action, String target, String data, Long epoch, Boolean muted) {
            return new Request(action, id, target, null, data, null, null, null, epoch, muted);
        }

        @Override public void close() {
            registry.shutdownBroadcastExecutor();
            MongoSessionModeContext.clear();
        }
    }

    @Test
    void callUsesTheRoomOwnerAndRejectsAnActorChangeOnTheSameSocket() throws Exception {
        try (var r = new CallRoom()) {
            doReturn("host", "peer").when(r.access).authorizedSocketActor("room", "child");
            r.calls.handle(r.host, "room", "child", r.join());
            assertThat(r.events.stream().filter(e -> e.kind().equals("roster")).findFirst()
                    .orElseThrow().participants()).extracting(ChatCallSignalingService.Participant::userId)
                    .containsExactly("host");
            assertThatThrownBy(() -> r.calls.handle(r.host, "room", "child", r.frame("configuration", null, null, null, null)))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }

    @Test
    void callRejectsDisconnectedAndReplacedSessionsAndRetriesFailedModeration() throws Exception {
        try (var r = new CallRoom()) {
            var join = r.join();
            r.reject(r.host, null);
            when(r.access.hasChatAccess("room", "host")).thenReturn(false, true);
            r.reject(r.host, join);
            when(r.access.canModerateCall("room", "host"))
                    .thenThrow(new org.springframework.dao.DataAccessResourceFailureException("offline")).thenReturn(true);
            assertThatThrownBy(() -> r.send(r.host, join))
                    .isInstanceOf(org.springframework.dao.DataAccessResourceFailureException.class);
            var retry = new Request("join", UUID.randomUUID().toString(), null, "AQ==", null, false,
                    "owned-0", join.clientId(), null, null);
            r.send(r.host, retry);
            assertThat(r.events).extracting(Event::kind).containsExactly("roster", "invite", "invite");
            r.registry.unregister(r.host);
            r.calls.disconnected(r.host);
            r.reject(r.host, retry);
            var replacement = r.add("host");
            r.reject(r.host, retry);
            MongoSessionModeContext.set(MongoSessionMode.DEMO);
            r.reject(replacement, retry);
            MongoSessionModeContext.set(MongoSessionMode.REAL);
            assertThatThrownBy(() -> r.calls.handle(replacement, "room", "peer", retry))
                    .isInstanceOf(IllegalArgumentException.class);
            when(replacement.isOpen()).thenReturn(false);
            r.reject(replacement, retry);
        }
    }

    @Test
    void callMembersModerateAndRelayOnlyAtTheCurrentEpoch() throws Exception {
        try (var r = new CallRoom()) {
            var join = r.join();
            r.send(r.host, join);
            r.send(r.host, join);
            r.reject(r.peer, join);
            r.reject(r.host, r.join());
            r.reject(r.peer, r.frame("leave", null, null, null, null));
            r.send(r.peer, r.frame("configuration", null, null, null, null));
            assertThat(r.events.getLast().kind()).isEqualTo("invite");
            r.send(r.peer, r.join());
            r.reject(r.peer, r.frame("mute", "host", null, null, true));
            r.reject(r.host, r.frame("mute", "other", null, null, true));
            r.reject(r.host, r.frame("mute", "host", null, null, true));
            r.reject(r.host, r.frame("mute", "peer", null, null, null));
            for (boolean muted : new boolean[]{true, false}) {
                r.send(r.host, r.frame("mute", "peer", null, null, muted));
                var roster = r.events.getLast().participants();
                assertThat(roster).extracting(ChatCallSignalingService.Participant::sessionId).containsExactly("host", "peer");
                assertThat(roster.getFirst().moderator()).isTrue();
                assertThat(roster.getLast().mutedByAdmin()).isEqualTo(muted);
            }
            var commit = r.frame("commit", null, "opaque", 0L, null);
            r.reject(r.peer, commit);
            r.reject(r.host, r.frame("commit", null, "opaque", null, null));
            r.reject(r.host, r.frame("commit", null, null, 0L, null));
            r.reject(r.host, r.frame("commit", null, "a".repeat(49153), 0L, null));
            r.events.clear();
            r.send(r.host, commit);
            assertThat(r.events).singleElement().satisfies(e -> {
                assertThat(e.kind()).isEqualTo("mls");
                assertThat(e.epoch()).isEqualTo(1);
                assertThat(e.data()).isEqualTo("opaque");
            });
            verify(r.registry).sendEvent(r.host, Map.of("type", "call", "chatId", "room", "kind", "committed",
                    "callId", r.id, "epoch", 1L));
            r.reject(r.host, commit);
            r.reject(r.host, r.frame("unknown", null, null, null, null));
            r.reject(r.host, r.frame("signal", "peer", null, null, null));
            r.reject(r.host, r.frame("signal", "peer", "a".repeat(49153), null, null));
            r.reject(r.host, r.frame("signal", "other", "opaque", null, null));
            r.reject(r.host, r.frame("signal", "host", "opaque", null, null));
            var signal = r.frame("signal", "peer", "a".repeat(49152), null, null);
            r.send(r.host, signal);
            assertThat(r.events.getLast().kind()).isEqualTo("signal");
            r.events.clear();
            when(r.access.hasChatAccess("room", "peer")).thenReturn(false, true);
            r.send(r.host, signal);
            assertThat(r.events).isEmpty();
            r.send(r.peer, r.frame("leave", null, null, null, null));
            assertThat(r.events.getLast().participants()).hasSize(1);
            r.send(r.host, r.frame("leave", null, null, null, null));
            assertThat(r.events.getLast().kind()).isEqualTo("ended");
            r.reject(r.host, signal);
        }
    }

    @Test
    void callRateLimitResetsAtTheNextMinute() {
        var attrs = new java.util.HashMap<String, Object>();
        for (int i = 0; i < 512; i++) ChatCallSignalingService.checkRate(attrs, 12);
        assertThatThrownBy(() -> ChatCallSignalingService.checkRate(attrs, 12))
                .isInstanceOf(IllegalArgumentException.class);
        ChatCallSignalingService.checkRate(attrs, 13);
        assertThat(attrs).containsEntry("callRateCount", 1);
    }

    @Test
    void callValidatesIdentityAndCapacityBeforeChangingMembership() throws Exception {
        try (var r = new CallRoom()) {
            var join = r.join();
            r.calls.publishAvailability(false);
            r.reject(r.host, join);
            r.calls.publishAvailability(true);
            for (var bad : java.util.Arrays.asList(null, "AAAAAAAA-1111-2222-3333-444444444444")) {
                r.reject(r.host, new Request("join", bad, null, "AQ==", null, false, "owned-0", join.clientId(), null, null));
                r.reject(r.host, new Request("join", r.id, null, "AQ==", null, false, "owned-0", bad, null, null));
            }
            for (var bad : java.util.Arrays.asList(null, "a".repeat(8193), "not valid")) {
                r.reject(r.host, new Request("join", r.id, null, bad, null, false, "owned-0", join.clientId(), null, null));
            }
            r.reject(r.host, new Request("join", r.id, null, "AQ==", null, false, "missing", join.clientId(), null, null));
            assertThat(r.events).isEmpty();
            r.send(r.host, join);
            var otherId = UUID.randomUUID().toString();
            r.reject(r.peer, new Request("join", otherId, null, "AQ==", null, false, "owned-0", join.clientId(), null, null));
            r.reject(r.peer, new Request("decline", otherId, null, null, null, null, null, null, null, null));
            r.reject(r.peer, new Request("join", r.id, null, "AQ==", null, false, "owned-1", join.clientId(), null, null));
            for (int i = 1; i < 16; i++) r.send(r.add("guest" + i), r.join());
            r.reject(r.peer, r.join());
            r.send(r.host, join);
            assertThat(r.events.getLast().participants()).hasSize(16);
        }
    }

    @Test
    void callRevokedWhileJoiningDoesNotInviteOtherViewers() throws Exception {
        try (var r = new CallRoom()) {
            when(r.access.hasChatAccess("room", "host")).thenReturn(true, false);
            r.send(r.host, r.join());
            assertThat(r.events).isEmpty();
            r.send(r.peer, r.frame("configuration", null, null, null, null));
            assertThat(r.events).isEmpty();
        }
    }

    @Test
    void callDisconnectedAndRevokedViewersDoNotInterruptOtherRecipients() throws Exception {
        try (var r = new CallRoom()) {
            MongoSessionModeContext.set(MongoSessionMode.DEMO);
            var demo = r.add("demo");
            MongoSessionModeContext.set(MongoSessionMode.REAL);
            when(r.access.hasChatAccess("room", "other")).thenReturn(false, true);
            r.send(r.host, r.join());
            assertThat(r.events).extracting(Event::kind).containsExactly("roster", "invite");
            r.send(r.peer, r.join());
            r.send(r.other, r.join());
            r.calls.disconnected(demo);
            when(r.peer.isOpen()).thenReturn(false);
            var signal = r.frame("signal", "other", "opaque", null, null);
            r.events.clear();
            r.send(r.host, signal);
            r.send(r.other, r.frame("decline", null, null, null, null));
            assertThat(r.events).extracting(Event::kind).containsExactly("signal", "declined", "declined");
            when(r.peer.isOpen()).thenReturn(true);
            doThrow(new IOException("closed")).when(r.registry).sendEvent(eq(r.peer), any(Event.class));
            r.events.clear();
            r.send(r.host, signal);
            assertThat(r.events).extracting(Event::kind).containsExactly("signal");
            r.send(r.host, r.frame("mute", "peer", null, null, true));
            when(r.access.hasChatAccess("room", "peer")).thenReturn(false, true);
            r.send(r.host, r.frame("mute", "peer", null, null, false));
            assertThat(r.events.getLast().participants()).hasSize(2);
            r.calls.disconnected(r.host);
            r.calls.disconnected(r.other);
            assertThat(r.events.getLast().kind()).isEqualTo("ended");
            verify(r.registry, never()).sendEvent(eq(demo), any(Event.class));
        }
    }

    @Test
    void transportDecoratorsShareTheConnectionIdentityAndWriteLock() throws Exception {
        var registry = new ChatWebSocketSessionRegistry(new ObjectMapper());
        var socket = socket("id");
        var opened = new WebSocketSessionDecorator(socket);
        var incoming = new WebSocketSessionDecorator(new WebSocketSessionDecorator(socket));
        var closed = new WebSocketSessionDecorator(socket);
        doAnswer(call -> {
            assertThat(Thread.holdsLock(socket)).isTrue();
            return null;
        }).when(socket).sendMessage(any());
        try {
            registry.register("room", "v", opened);
            assertThat(registry.isRegistered("room", "v", incoming)).isTrue();
            registry.sendEvent(incoming, Map.of("type", "call"));
            registry.broadcast(ChatStreamEvent.typing("room", "s", "S", "S", "man", true), MongoSessionMode.REAL);
            verify(socket, times(2)).sendMessage(any());
            registry.unregister(closed);
            assertThat(registry.chatIds()).isEmpty();

            var replacement = socket("id");
            registry.register("room", "v", new WebSocketSessionDecorator(replacement));
            registry.unregister(closed);
            assertThat(registry.isRegistered("room", "v", replacement)).isTrue();
            assertThat(registry.isRegistered("room", "v", incoming)).isFalse();
        } finally {
            registry.shutdownBroadcastExecutor();
        }
    }

    @Test
    void delayedDisconnectKeepsTheReplacementAndOtherRooms() throws Exception {
        var registry = new ChatWebSocketSessionRegistry(new ObjectMapper());
        var old = socket("id");
        var replacement = socket("id");
        var peer = socket("peer");
        try {
            registry.register("", "viewer", old);
            registry.register("room", " ", old);
            registry.register("room", "viewer", null);
            registry.unregister(null);
            assertThat(registry.chatIds()).isEmpty();
            assertThat(registry.chatSessions("room")).isEmpty();
            assertThat(registry.isUserConnected("room", "viewer")).isFalse();
            assertThat(registry.isUserConnected("", "viewer")).isFalse();
            assertThat(registry.isUserConnected("room", " ")).isFalse();

            registry.register("room", "viewer", old);
            registry.register(" room ", " viewer ", replacement);
            registry.register("other", "peer", peer);
            registry.unregister(old);
            assertThat(registry.chatIds()).containsExactlyInAnyOrder("room", "other");
            assertThat(registry.isRegistered("room", "viewer", replacement)).isTrue();
            assertThat(registry.isRegistered("room", "viewer", old)).isFalse();
            assertThat(registry.isRegistered("room", "other", replacement)).isFalse();
            assertThat(registry.isUserConnected(" room ", " viewer ")).isTrue();
            assertThat(registry.isUserConnected("room", "peer")).isFalse();
            MongoSessionModeContext.set(MongoSessionMode.DEMO);
            assertThat(registry.isRegistered("room", "viewer", replacement)).isFalse();
            MongoSessionModeContext.clear();
            when(replacement.isOpen()).thenReturn(false);
            assertThat(registry.isRegistered("room", "viewer", replacement)).isFalse();
            assertThat(registry.isUserConnected("room", "viewer")).isFalse();
            registry.sendEvent(replacement, Map.of("type", "typing"));
            verify(replacement, never()).sendMessage(any());
            registry.broadcast(ChatStreamEvent.typing("room", "x", "X", "X", "man", true), MongoSessionMode.REAL);
            assertThat(registry.chatIds()).containsExactly("other");
            registry.unregister(peer);
            assertThat(registry.chatIds()).isEmpty();
        } finally {
            MongoSessionModeContext.clear();
            registry.shutdownBroadcastExecutor();
        }
    }

    @Test
    void acknowledgementsContainStoredIdsAndOnlyRemoveTheFailedSocket() throws Exception {
        var json = new ObjectMapper();
        var registry = new ChatWebSocketSessionRegistry(json);
        var client = socket("client");
        var broken = socket("broken");
        var message = json.readValue("""
                {"id":"stored","clientId":"request","text":"hello"}
                """, ChatMessageDto.class);
        try {
            registry.register("room", "viewer", client);
            registry.register("room", "viewer", broken);
            registry.sendAck(null, "room", message);
            registry.sendAck(client, "", message);
            registry.sendAck(client, "room", null);
            when(client.isOpen()).thenReturn(false);
            registry.sendAck(client, "room", message);
            verify(client, never()).sendMessage(any());
            when(client.isOpen()).thenReturn(true);
            registry.sendAck(client, "room", message);
            var sent = org.mockito.ArgumentCaptor.forClass(TextMessage.class);
            verify(client).sendMessage(sent.capture());
            var ack = json.readTree(sent.getValue().getPayload());
            assertThat(ack.path("type").asString()).isEqualTo("ack");
            assertThat(ack.path("messageId").asString()).isEqualTo("stored");
            assertThat(ack.path("clientId").asString()).isEqualTo("request");
            doThrow(new IOException()).when(broken).sendMessage(any());
            registry.sendAck(broken, "room", message);
            assertThat(registry.chatSessions("room")).extracting(ChatWebSocketSessionRegistry.SessionRef::session)
                    .containsExactly(client);
        } finally {
            registry.shutdownBroadcastExecutor();
        }
    }

    @Test
    void broadcastChecksAudienceOnceAndKeepsWorkingSockets() throws Exception {
        var json = new ObjectMapper();
        var registry = new ChatWebSocketSessionRegistry(json);
        var audience = mock(ChatBroadcastAudience.class);
        var mode = MongoSessionMode.REAL;
        var sender = socket("s");
        var a = socket("a");
        var b = socket("b");
        var revoked = socket("c");
        var gone = socket("d");
        var broken = socket("e");
        try {
            registry.setAudience(audience);
            registry.broadcast(null, mode);
            registry.broadcast(ChatStreamEvent.typing(" ", "s", "S", "S", "man", true), mode);
            registry.broadcast(ChatStreamEvent.typing("unknown", "s", "S", "S", "man", true), mode);
            for (var session : List.of(sender, a, b, revoked, gone, broken)) {
                registry.register("room", session.getId(), session);
            }
            doThrow(new IOException()).when(revoked).close(CloseStatus.NOT_ACCEPTABLE);
            when(gone.isOpen()).thenThrow(new IllegalStateException("transport gone"));
            doThrow(new IOException()).when(broken).sendMessage(any());
            when(audience.supports("room")).thenReturn(true);
            when(audience.members("room", mode)).thenReturn(Set.of("s", "a", "b", "d", "e"));
            var alsoRevoked = socket("also-revoked");
            registry.register("room", "not-allowed", alsoRevoked);
            var event = json.readValue("""
                    {"type":"message","chatId":"room","senderId":"s","text":"hello"}
                    """, ChatStreamEvent.class);
            registry.broadcast(event, mode);
            verify(audience).members("room", mode);
            verify(revoked).close(CloseStatus.NOT_ACCEPTABLE);
            verify(alsoRevoked).close(CloseStatus.NOT_ACCEPTABLE);
            verify(revoked, never()).sendMessage(any());
            assertThat(registry.chatSessions("room")).extracting(ChatWebSocketSessionRegistry.SessionRef::userId)
                    .containsExactlyInAnyOrder("s", "a", "b");
            verify(sender).sendMessage(argThat(m -> m.getPayload().toString().contains("\"mine\":true")));
            for (var other : List.of(a, b)) {
                verify(other).sendMessage(argThat(m -> m.getPayload().toString().contains("\"mine\":false")));
            }
            when(audience.supports("room")).thenReturn(false);
            registry.broadcast(json.readValue("""
                    {"type":"message","chatId":"room","text":"anonymous"}
                    """, ChatStreamEvent.class), mode);
            registry.broadcast(ChatStreamEvent.typing("room", "s", "S", "S", "man", true), mode);
            verify(audience).members("room", mode);
        } finally {
            registry.shutdownBroadcastExecutor();
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void streamRecoversAfterRepeatedFailuresAndEmptyReads() throws Exception {
        var redis = mock(StringRedisTemplate.class);
        StreamOperations<String, Object, Object> stream = mock(StreamOperations.class);
        when(redis.opsForStream()).thenReturn(stream);
        var registry = mock(ChatWebSocketSessionRegistry.class);
        var consumer = new ChatStreamConsumer(redis, new ObjectMapper(), registry, 20);
        var record = StreamRecords.<String, Object, Object>mapBacked(Map.of("demo", "true", "payload", 3))
                .withStreamKey(ChatStreamPublisher.STREAM_KEY).withId(RecordId.of("1-0"));
        when(stream.read(any(StreamReadOptions.class), any(StreamOffset[].class)))
                .thenThrow(new IllegalStateException("offline"))
                .thenThrow(new IllegalStateException("offline"))
                .thenReturn(null).thenReturn(List.of()).thenReturn(List.of(record));
        try {
            assertThat(consumer.poll()).isFalse();
            assertThat(consumer.poll()).isFalse();
            assertThat(consumer.poll()).isFalse();
            assertThat(consumer.poll()).isFalse();
            assertThat(consumer.poll()).isTrue();
            verifyNoInteractions(registry);
        } finally {
            consumer.stopConsumer();
        }
    }

    @Test
    void streamLoopPausesWhenIdleAndPreservesAnInterrupt() throws Exception {
        var called = new CountDownLatch(1);
        var consumer = new ChatStreamConsumer(mock(StringRedisTemplate.class), new ObjectMapper(),
                mock(ChatWebSocketSessionRegistry.class), 0) {
            int reads;
            @Override
            public boolean poll() {
                if (++reads == 1) return true;
                if (reads == 2) return false;
                Thread.currentThread().interrupt();
                called.countDown();
                return false;
            }
        };
        try {
            consumer.startConsumer();
            assertThat(called.await(3, TimeUnit.SECONDS)).isTrue();
        } finally {
            consumer.stopConsumer();
        }
    }

    @Test
    void stoppingDuringAReadDoesNotPollAgain() throws Exception {
        var entered = new CountDownLatch(1);
        var stopped = new CountDownLatch(1);
        var consumer = new ChatStreamConsumer(mock(StringRedisTemplate.class), new ObjectMapper(),
                mock(ChatWebSocketSessionRegistry.class), 0) {
            @Override
            public boolean poll() {
                entered.countDown();
                try {
                    new CountDownLatch(1).await(3, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    stopped.countDown();
                    Thread.currentThread().interrupt();
                }
                return true;
            }
        };
        try {
            consumer.startConsumer();
            assertThat(entered.await(3, TimeUnit.SECONDS)).isTrue();
        } finally {
            consumer.stopConsumer();
        }
        assertThat(stopped.await(3, TimeUnit.SECONDS)).isTrue();
    }

    @Test
    void broadcastTimeoutDisconnectsOnlyTheSlowSession() throws Exception {
        var registry = new ChatWebSocketSessionRegistry(new ObjectMapper());
        var fast = socket("fast");
        registry.register("room", "v", fast);
        try {
            for (boolean broken : List.of(false, true)) {
                var slow = socket("slow");
                registry.register("room", "v", slow);
                if (broken) doThrow(new IOException()).when(slow).close(any(CloseStatus.class));
                var send = mock(java.util.concurrent.Future.class);
                when(send.get(anyLong(), eq(TimeUnit.NANOSECONDS))).thenThrow(new java.util.concurrent.TimeoutException());
                registry.awaitBroadcast(Map.of(send, slow));
                verify(send).cancel(true);
                verify(slow).close(CloseStatus.SESSION_NOT_RELIABLE);
                assertThat(registry.isRegistered("room", "v", slow)).isFalse();
                assertThat(registry.isRegistered("room", "v", fast)).isTrue();
            }
        } finally {
            registry.shutdownBroadcastExecutor();
        }
    }

    @Test
    void interruptedBroadcastReturnsWithoutLosingTheInterrupt() throws Exception {
        var registry = new ChatWebSocketSessionRegistry(new ObjectMapper());
        var client = socket("client");
        var release = new CountDownLatch(1);
        doAnswer(call -> {
            release.await(3, TimeUnit.SECONDS);
            return null;
        }).when(client).sendMessage(any());
        registry.register("room", "viewer", client);
        try {
            var event = ChatStreamEvent.typing("room", "s", "S", "S", "man", true);
            Thread.currentThread().interrupt();
            registry.broadcast(event, MongoSessionMode.REAL);
            assertThat(Thread.interrupted()).isTrue();
        } finally {
            Thread.interrupted();
            release.countDown();
            registry.shutdownBroadcastExecutor();
        }
    }

    private static WebSocketSession socket(String id) {
        var socket = mock(WebSocketSession.class);
        when(socket.getId()).thenReturn(id);
        when(socket.isOpen()).thenReturn(true);
        return socket;
    }
}
