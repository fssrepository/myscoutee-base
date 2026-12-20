package com.raxim.myscoutee.domain.administration.service;

import com.raxim.myscoutee.domain.administration.api.AdminTelemetryEvent;

import com.raxim.myscoutee.common.redis.RedisStreamRetentionService;
import com.raxim.myscoutee.domain.platform.api.JobGroupContext;

import java.time.Duration;
import java.time.Instant;
import java.util.Map;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.connection.stream.StreamRecords;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;

import com.raxim.myscoutee.domain.administration.config.AdminStatsProperties;

import tools.jackson.databind.ObjectMapper;

@Service
public class AdminTelemetryService implements com.raxim.myscoutee.domain.administration.api.OperationalTelemetry {

    public static String streamKey(AdminStatsProperties properties, String groupId) {
        var mode = com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext.currentMode();
        if (mode == com.raxim.myscoutee.common.config.mongo.MongoSessionMode.REAL && groupId == null) return properties.getStreamKey();
        return properties.getStreamKey() + ":" + mode.name() + ":" + (groupId == null ? "default" : groupId);
    }

    private static final Logger LOGGER = LoggerFactory.getLogger(AdminTelemetryService.class);

    private final StringRedisTemplate stringRedisTemplate;
    private final ObjectMapper objectMapper;
    private final AdminStatsProperties properties;
    private final RedisStreamRetentionService redisStreamRetentionService;

    public AdminTelemetryService(
            StringRedisTemplate stringRedisTemplate,
            ObjectMapper objectMapper,
            AdminStatsProperties properties,
            RedisStreamRetentionService redisStreamRetentionService) {
        this.stringRedisTemplate = stringRedisTemplate;
        this.objectMapper = objectMapper;
        this.properties = properties;
        this.redisStreamRetentionService = redisStreamRetentionService;
    }

    public void record(String eventKey, String domain, String entityId, String actorUserId) {
        record(eventKey, domain, entityId, actorUserId, 1L, Map.of());
    }

    public void record(String eventKey, String domain, String entityId, String actorUserId, long amount) {
        record(eventKey, domain, entityId, actorUserId, amount, Map.of());
    }

    public void record(
            String eventKey,
            String domain,
            String entityId,
            String actorUserId,
            long amount,
            Map<String, String> tags) {
        if (!properties.isEnabled()) {
            return;
        }
        String normalizedEventKey = safeText(eventKey);
        if (!StringUtils.hasText(normalizedEventKey)) {
            return;
        }
        String groupId = JobGroupContext.groupId();
        String streamKey = streamKey(properties, groupId);
        AdminTelemetryEvent event = new AdminTelemetryEvent(
                normalizedEventKey,
                safeText(domain),
                safeText(entityId),
                safeText(actorUserId),
                Math.max(1L, amount),
                Instant.now().toString(),
                AdminTelemetryEvent.scopedTags(tags, groupId));
        try {
            stringRedisTemplate.opsForStream().add(
                    StreamRecords.mapBacked(Map.of("payload", objectMapper.writeValueAsString(event)))
                            .withStreamKey(streamKey));
            redisStreamRetentionService.trimByAge(
                    stringRedisTemplate,
                    streamKey,
                    Duration.ofDays(properties.getStreamRetentionDays()));
        } catch (Exception exception) {
            LOGGER.warn("Unable to enqueue admin telemetry event {}.", normalizedEventKey, exception);
        }
    }

    private String safeText(String value) {
        return value == null ? "" : value.trim();
    }
}
