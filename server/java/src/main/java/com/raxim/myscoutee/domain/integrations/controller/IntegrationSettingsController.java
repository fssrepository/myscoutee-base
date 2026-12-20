package com.raxim.myscoutee.domain.integrations.controller;

import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.raxim.myscoutee.domain.integrations.dto.IntegrationClientDtos.IntegrationTokenCreateRequestDto;
import com.raxim.myscoutee.domain.integrations.dto.IntegrationClientDtos.IntegrationTokenCreatedDto;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.domain.integrations.service.IntegrationTokens;
import com.raxim.myscoutee.domain.integrations.service.IntegrationSettings;
import com.raxim.myscoutee.domain.integrations.dto.IntegrationClientDtos.IntegrationSettingsUpdateDto;

@RestController
@RequestMapping("/integrations")
public class IntegrationSettingsController<T> {
    private final IntegrationTokens tokenService;
    private final AccessPermissions accessControlService;
    private final IntegrationSettings<T> settingsService;

    public IntegrationSettingsController(
            IntegrationTokens tokenService,
            AccessPermissions accessControlService,
            IntegrationSettings<T> settingsService) {
        this.tokenService = tokenService;
        this.accessControlService = accessControlService;
        this.settingsService = settingsService;
    }

    @GetMapping("/settings")
    public T settings(Authentication authentication) {
        return settingsService.load(actorUserId(authentication));
    }

    @PutMapping("/settings")
    public T saveSettings(Authentication authentication,
            @RequestBody IntegrationSettingsUpdateDto request) {
        return settingsService.save(actorUserId(authentication), request);
    }

    @PostMapping("/tokens")
    public IntegrationTokenCreatedDto createToken(
            Authentication authentication,
            @RequestBody(required = false) IntegrationTokenCreateRequestDto request) {
        return tokenService.create(actorUserId(authentication), request);
    }

    @DeleteMapping("/tokens/{tokenId}")
    public void revokeToken(
            Authentication authentication,
            @PathVariable("tokenId") String tokenId) {
        tokenService.revoke(actorUserId(authentication), tokenId);
    }

    private String actorUserId(Authentication authentication) {
        return accessControlService.resolveActorUserId(authentication);
    }
}
