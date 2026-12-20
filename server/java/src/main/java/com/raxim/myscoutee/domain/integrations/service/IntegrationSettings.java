package com.raxim.myscoutee.domain.integrations.service;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.domain.integrations.dto.IntegrationAccess;
import com.raxim.myscoutee.domain.integrations.dto.IntegrationClientDtos.*;
import com.raxim.myscoutee.domain.accounts.api.WorkspaceProfile;

/** Shared revision checks and updates. Products supply their own response summaries. */
public abstract class IntegrationSettings<T> {
    private final com.raxim.myscoutee.domain.accounts.api.AccountIntegrationAccess accountIntegrationAccess;
    private final IntegrationTokens activeTokens;
    final WorkspaceProfile.Lookup users;

    IntegrationSettings(IntegrationTokens tokens, WorkspaceProfile.Lookup users,
            com.raxim.myscoutee.domain.accounts.api.AccountIntegrationAccess accountIntegrationAccess) {
        this.activeTokens = tokens;
        this.users = users;
        this.accountIntegrationAccess = accountIntegrationAccess;
    }

    public abstract T load(String owner, boolean admin);
    public T load(String owner) { return load(owner, false); }
    public T save(String owner, IntegrationSettingsUpdateDto request) { return save(owner, request, false); }

    public T save(String owner, IntegrationSettingsUpdateDto request, boolean admin) {
        if (request == null || request.mcpAccess() == null || request.accessRevision() < 0
                || request.clients() == null || request.clients().size() > 2 * IntegrationTokens.MAX_ACTIVE_TOKENS)
            throw error(HttpStatus.BAD_REQUEST);
        var user = users.findByUserId(owner).orElseThrow(() -> error(HttpStatus.NOT_FOUND));
        var previous = user.getIntegrationAccess() == null ? IntegrationAccess.initial() : user.getIntegrationAccess();
        if (previous.revision() != request.accessRevision()) throw error(HttpStatus.CONFLICT);
        var allActive = activeTokens.activeTokens(owner);
        var active = allActive.stream()
                .filter(token -> List.of(admin ? IntegrationTokens.ADMIN_SCOPE : IntegrationTokens.INTEGRATION_SCOPE, IntegrationTokens.MCP_SCOPE)
                        .contains(token.getScope() == null || token.getScope().isBlank()
                                ? IntegrationTokens.INTEGRATION_SCOPE : token.getScope()))
                .map(token -> token.getId()).collect(java.util.stream.Collectors.toSet());
        Map<String, IntegrationAccess.Mode> next = new LinkedHashMap<>();
        allActive.forEach(token -> next.put(token.getId(), previous.clientMode(token.getId())));
        var changed = new java.util.HashSet<String>();
        for (var client : request.clients()) {
            if (client == null || client.id() == null || client.accessMode() == null || !changed.add(client.id()))
                throw error(HttpStatus.BAD_REQUEST);
            if (!active.contains(client.id())) throw error(HttpStatus.CONFLICT);
            next.put(client.id(), client.accessMode());
        }
        var saved = new IntegrationAccess(previous.revision() + 1, request.mcpAccess(), Map.copyOf(next));
        if (accountIntegrationAccess.updateIntegrationAccess(owner, previous.revision(), saved) != 1) throw error(HttpStatus.CONFLICT);
        return load(owner, admin);
    }

    static ResponseStatusException error(HttpStatus status) {
        return new ResponseStatusException(status, "Integration settings are invalid or have changed; reload the settings.");
    }
}
