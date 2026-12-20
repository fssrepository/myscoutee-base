package com.raxim.myscoutee.domain.integrations.service;

import java.util.List;

import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Service;

import com.raxim.myscoutee.domain.integrations.dto.IntegrationClientDtos.IntegrationConnectDto;

/** Describes the authenticated integration, without probing any write endpoint. */
@Service
public class IntegrationCapabilitiesService extends IntegrationCapabilities {
    public IntegrationCapabilitiesService(java.util.Optional<IntegrationProductCapabilities> products,
            IntegrationRoleAccessService roles) {
        super(products, roles);
    }

    public IntegrationConnectDto describe(Authentication authentication) {
        var profile = profile(authentication);
        var client = clientDetails(authentication);
        String profileId = profile.getUserId();
        if (roles.privileged(profile)) {
            return new IntegrationConnectDto(true, IntegrationTokens.MAX_BATCH_SIZE,
                    profileId, profile.getName(), null, null,
                    client.accessMode().allowsRead() && roles.admin(profile) ? List.of("adminOverview") : List.of(),
                    List.of(), client.accessMode());
        }
        if (products.isPresent()) return products.get().describe(profile, client.accessMode());
        return new IntegrationConnectDto(true, IntegrationTokens.MAX_BATCH_SIZE,
                profileId, profile.getName(), org.springframework.util.StringUtils.hasText(profile.getWorkspaceGroupId())
                        ? profile.getWorkspaceGroupId() : null, null,
                client.accessMode().allowsRead() ? PERSONAL_READ_OPERATIONS : List.of(), List.of(), client.accessMode());
    }
}
