package com.raxim.myscoutee.domain.integrations.service;

import java.util.Map;
import com.raxim.myscoutee.domain.integrations.dto.McpEventDtos.*;
import com.raxim.myscoutee.domain.integrations.service.IntegrationTokens.AuthenticatedIntegrationClient;

public interface McpEvents {
    Map<String, Object> catalog(AuthenticatedIntegrationClient client);
    Subscribed subscribe(AuthenticatedIntegrationClient client, Request request);
    Map<String, Object> unsubscribe(AuthenticatedIntegrationClient client, Request request);

    class ProtocolException extends RuntimeException {
        public final Failure failure;
        ProtocolException(int code, String message, String reason) {
            super(message);
            failure = new Failure(code, message, Map.of(code == -32013 ? "limit" : "reason", reason));
        }
    }
}
