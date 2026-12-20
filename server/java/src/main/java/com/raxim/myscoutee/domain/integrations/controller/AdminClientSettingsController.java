package com.raxim.myscoutee.domain.integrations.controller;

import com.raxim.myscoutee.domain.integrations.service.AdminClientAccessService;
import com.raxim.myscoutee.domain.integrations.service.IntegrationSettings;
import com.raxim.myscoutee.domain.integrations.service.IntegrationTokens;

import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;

import com.raxim.myscoutee.domain.integrations.dto.IntegrationClientDtos.*;

@RestController
@RequestMapping("/admin/client-api")
public class AdminClientSettingsController<T> {
    private final AccessPermissions actors;
    private final AdminClientAccessService access;
    private final IntegrationTokens tokens;
    private final IntegrationSettings<T> settings;
    public AdminClientSettingsController(AccessPermissions actors, AdminClientAccessService access, IntegrationTokens tokens, IntegrationSettings<T> settings) {
        this.actors = actors; this.access = access; this.tokens = tokens; this.settings = settings;
    }
    private String owner(Authentication authentication) {
        String id = actors.resolveActorUserId(authentication); access.requireAdmin(id); return id;
    }
    @GetMapping("/settings") public T settings(Authentication authentication) {
        return settings.load(owner(authentication), true);
    }
    @PutMapping("/settings") public T save(Authentication authentication, @RequestBody IntegrationSettingsUpdateDto request) {
        return settings.save(owner(authentication), request, true);
    }
    @PostMapping("/tokens") public IntegrationTokenCreatedDto create(Authentication authentication, @RequestBody IntegrationTokenCreateRequestDto request) {
        return tokens.create(owner(authentication), request, IntegrationTokens.ADMIN_SCOPE);
    }
    @DeleteMapping("/tokens/{id}") public void revoke(Authentication authentication, @PathVariable String id) {
        tokens.revoke(owner(authentication), id, IntegrationTokens.ADMIN_SCOPE);
    }
}
