package com.raxim.myscoutee.domain.integrations.config;

import java.io.IOException;
import org.springframework.stereotype.Component;
import com.raxim.myscoutee.domain.integrations.service.IntegrationTokenService;
import com.raxim.myscoutee.domain.integrations.service.IntegrationRoleAccessService;
import com.raxim.myscoutee.domain.integrations.service.McpWorkspaceAccess;
import com.raxim.myscoutee.domain.accounts.api.ProfileDirectory;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.domain.integrations.service.IntegrationTokens.AuthenticatedIntegrationClient;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import com.raxim.myscoutee.domain.accounts.api.WorkspaceProfile;

@Component
public class IntegrationTokenAuthenticationFilter extends IntegrationAuthenticationFilter {
    private final java.util.Optional<McpWorkspaceAccess> workspaces;

    public IntegrationTokenAuthenticationFilter(IntegrationTokenService tokenService,
            ProfileDirectory users, java.util.Optional<McpWorkspaceAccess> workspaces, IntegrationRoleAccessService roles,
            com.raxim.myscoutee.domain.accounts.api.ProfileAuthentication profileAuthentication,
            org.springframework.beans.factory.ObjectProvider<com.raxim.myscoutee.domain.integrations.service.McpAuthorizationService> mcp) {
        super(tokenService, users, roles, profileAuthentication, mcp);
        this.workspaces = workspaces;
    }

    @Override
    WorkspaceProfile requireWorkspaceOwner(WorkspaceProfile owner, AuthenticatedIntegrationClient client,
            HttpServletRequest request, HttpServletResponse response) throws IOException {
        workspaces.orElseThrow(() -> new ResponseStatusException(org.springframework.http.HttpStatus.FORBIDDEN))
                .requireProfile(owner.getUserId(), owner);
        return owner;
    }
}
