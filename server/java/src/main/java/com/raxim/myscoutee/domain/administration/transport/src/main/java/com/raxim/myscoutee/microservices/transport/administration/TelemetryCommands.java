package com.raxim.myscoutee.microservices.transport.administration;

import static com.raxim.myscoutee.microservices.transport.common.ProtocolFields.text;

import com.raxim.myscoutee.domain.platform.api.JobGroupContext;
import com.raxim.myscoutee.microservices.transport.common.RemoteReadTransport.RemoteReadException;
import tools.jackson.databind.ObjectMapper;

public abstract class TelemetryCommands {
    public static final String PATH = "/_internal/v1/administration/operational-telemetry";
    public static final int MAX_REQUEST_BYTES = 65536, MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
    public record Scope(Boolean active, String groupId) {
        public static Scope current() { return new Scope(JobGroupContext.isActive(), JobGroupContext.groupId()); }
    }
    public record Error(String code) {}
    private static boolean scope(Scope value) { return value != null && value.active() != null && text(value.groupId(), 512) && (value.active() || value.groupId() == null); }
    public record Command(Scope scope, String eventKey, String domain, String entityId, String actorUserId, Long amount, java.util.Map<String, String> tags) {}
    public record Receipt(Boolean handled) {}
    public static boolean valid(Command value) {
        return value != null && scope(value.scope()) && text(value.eventKey(), 512) && text(value.domain(), 512)
                && text(value.entityId(), 512) && text(value.actorUserId(), 512) && value.amount() != null
                && (value.tags() == null || value.tags().size() <= 128 && value.tags().entrySet().stream()
                        .allMatch(entry -> text(entry.getKey(), 512) && text(entry.getValue(), 8192)));
    }

    private static final org.slf4j.Logger LOGGER = org.slf4j.LoggerFactory.getLogger(TelemetryCommands.class);

    static void record(Command command, ObjectMapper mapper, java.util.function.Consumer<byte[]> send) {
        if (!valid(command)) throw new IllegalArgumentException("Invalid operational telemetry command");
        byte[] bytes = mapper.writeValueAsBytes(command);
        if (bytes.length > MAX_REQUEST_BYTES) throw new IllegalArgumentException("Operational telemetry exceeds byte limit");
        try {
            send.accept(bytes);
        } catch (RemoteReadException unavailable) {
            // An unacknowledged telemetry event is best effort. Never retry a possible duplicate.
            LOGGER.warn("Unable to enqueue remote admin telemetry event {}: {}",
                    command.eventKey(), unavailable.getClass().getSimpleName());
        }
    }
}
