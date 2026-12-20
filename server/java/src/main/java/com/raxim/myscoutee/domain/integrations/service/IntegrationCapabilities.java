package com.raxim.myscoutee.domain.integrations.service;

import java.util.List;

import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.web.server.ResponseStatusException;

import com.raxim.myscoutee.domain.accounts.api.AccountIdentity;
import com.raxim.myscoutee.domain.integrations.service.IntegrationTokens.AuthenticatedIntegrationClient;
import com.raxim.myscoutee.domain.integrations.dto.IntegrationAccess;
import com.raxim.myscoutee.domain.accounts.api.WorkspaceProfile;

public abstract class IntegrationCapabilities implements IntegrationReads {
    static final List<String> PERSONAL_READ_OPERATIONS = List.of(
            "listChats", "chatDetails", "chatMessages", "listNotifications");
    protected final java.util.Optional<IntegrationProductCapabilities> products;
    protected final IntegrationRoleAccessService roles;

    protected IntegrationCapabilities(java.util.Optional<IntegrationProductCapabilities> products,
            IntegrationRoleAccessService roles) {
        this.products = products;
        this.roles = roles;
    }

    public String requireRead(Authentication authentication, String domain) {
        String actor = requireWrite(authentication, domain);
        if (!clientDetails(authentication).accessMode().allowsRead())
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Read or Full integration access is required.");
        return actor;
    }

    public String requireWrite(Authentication authentication, String domain) {
        var profile = profile(authentication);
        if (roles.privileged(profile)) throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Role integrations are read-only.");
        if (domain != null) {
            products.orElseThrow(() -> new ResponseStatusException(HttpStatus.FORBIDDEN)).requireDomain(profile, domain);
        }
        return profile.getUserId();
    }

    public AuthenticatedIntegrationClient requireClient(Authentication authentication) {
        profile(authentication);
        return clientDetails(authentication);
    }

    public String requireRoleRead(Authentication authentication, String role) {
        var profile = profile(authentication);
        var client = clientDetails(authentication);
        if (!client.accessMode().allowsRead() || !("admin".equals(role) ? roles.admin(profile) : roles.operator(profile)))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return profile.getUserId();
    }

    final AuthenticatedIntegrationClient clientDetails(Authentication authentication) {
        if (authentication != null && authentication.getDetails() instanceof AuthenticatedIntegrationClient client)
            return client;
        throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
    }

    final WorkspaceProfile profile(Authentication authentication) {
        if (authentication == null || !authentication.isAuthenticated()
                || !(authentication.getPrincipal() instanceof AccountIdentity principal)
                || principal.getUser() == null
                || !(authentication.getDetails() instanceof AuthenticatedIntegrationClient client)
                || !client.ownerUserId().equals(principal.getUser().getUserId())) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }
        if (client.accessMode() == IntegrationAccess.Mode.BLOCKED) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        roles.requireActive(principal.getUser());
        return principal.getUser();
    }
}
