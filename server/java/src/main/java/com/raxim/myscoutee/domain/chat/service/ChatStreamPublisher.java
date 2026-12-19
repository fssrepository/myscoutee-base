package com.raxim.myscoutee.domain.chat.service;

import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.common.redis.RedisStreamRetentionService;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;

import java.time.Duration;
import java.util.Map;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.connection.stream.StreamRecords;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;

import tools.jackson.databind.ObjectMapper;

@Service
public class ChatStreamPublisher {
    public static final String STREAM_KEY = "activities:chat:messages";
    private static final Duration STREAM_RETENTION = Duration.ofDays(30);

    private static final Logger LOGGER = LoggerFactory.getLogger(ChatStreamPublisher.class);

    private final StringRedisTemplate stringRedisTemplate;
    private final ObjectMapper objectMapper;
    private final RedisStreamRetentionService redisStreamRetentionService;

    public ChatStreamPublisher(
            StringRedisTemplate stringRedisTemplate,
            ObjectMapper objectMapper,
            RedisStreamRetentionService redisStreamRetentionService) {
        this.stringRedisTemplate = stringRedisTemplate;
        this.objectMapper = objectMapper;
        this.redisStreamRetentionService = redisStreamRetentionService;
    }

    public CompletableFuture<Boolean> publishAsync(ChatStreamEvent event, Executor executor) {
        // The Redis writer runs outside the request thread's Mongo context.
        MongoSessionMode mode = MongoSessionModeContext.currentMode();
        return CompletableFuture.supplyAsync(() -> publish(event, mode), executor);
    }

    public boolean publish(ChatStreamEvent event) {
        return publish(event, MongoSessionModeContext.currentMode());
    }

    private boolean publish(ChatStreamEvent event, MongoSessionMode mode) {
        if (event == null) {
            return false;
        }
        try {
            stringRedisTemplate.opsForStream().add(
                    StreamRecords.mapBacked(Map.of(
                            "demo", Boolean.toString(mode == MongoSessionMode.DEMO),
                            "payload", objectMapper.writeValueAsString(event)))
                            .withStreamKey(STREAM_KEY));
            redisStreamRetentionService.trimByAge(stringRedisTemplate, STREAM_KEY, STREAM_RETENTION);
            return true;
        } catch (Exception exception) {
            LOGGER.warn("Unable to publish chat stream event for chat {}.", event.chatId(), exception);
            return false;
        }
    }
}
