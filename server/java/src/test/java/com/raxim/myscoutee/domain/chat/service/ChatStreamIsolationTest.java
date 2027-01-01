package com.raxim.myscoutee.domain.chat.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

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

    private static WebSocketSession socket(String id) {
        var socket = mock(WebSocketSession.class);
        when(socket.getId()).thenReturn(id);
        when(socket.isOpen()).thenReturn(true);
        return socket;
    }
}
