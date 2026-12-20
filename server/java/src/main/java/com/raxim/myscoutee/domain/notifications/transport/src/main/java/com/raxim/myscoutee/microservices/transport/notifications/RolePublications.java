package com.raxim.myscoutee.microservices.transport.notifications;

import java.io.IOException;
import java.util.function.Consumer;
import java.util.function.Predicate;
import com.raxim.myscoutee.microservices.transport.common.ReadQueryBodies;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseEntity;
import tools.jackson.databind.ObjectMapper;

public abstract class RolePublications {
    public static final String RELEASE = "/_internal/v1/notifications/roles/release";
    public static final int MAX_REQUEST_BYTES = 8192;
    public record Release(String version) {}
    public record Receipt(Boolean completed) {}
    public record Error(String code) {}
    public static boolean bounded(String value) { return value == null || value.length() <= 512; }

    private static final ReadQueryBodies.OwnerRequests REQUESTS = new ReadQueryBodies.OwnerRequests(
            MAX_REQUEST_BYTES, false, "PUBLICATION_OUTCOME_UNKNOWN", Error::new);

    static <T> ResponseEntity<?> publish(HttpServletRequest request, ObjectMapper mapper,
            Class<T> type, Predicate<T> valid, Consumer<T> action) throws IOException {
        return REQUESTS.read(request, mapper, type, value -> value != null && valid.test(value), value -> {
            action.accept(value);
            return new Receipt(true);
        });
    }

    static boolean valid(Release release) {
        return release.version() != null && bounded(release.version());
    }
}
