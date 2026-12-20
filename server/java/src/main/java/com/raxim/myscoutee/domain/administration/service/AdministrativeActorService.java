package com.raxim.myscoutee.domain.administration.service;

import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.domain.accounts.api.AuthenticatedActor;
import com.raxim.myscoutee.domain.accounts.api.ProfileSummaries;
import com.raxim.myscoutee.domain.administration.api.AdministrativeActors;
import com.raxim.myscoutee.domain.administration.dto.AdminUserDto;
import com.raxim.myscoutee.domain.platform.api.AdministratorSettings;
import com.raxim.myscoutee.domain.platform.api.AuthenticationMode;

/** Administrator account identity, independent of moderation data. */
@Service
public class AdministrativeActorService extends AdministratorProfiles implements AdministrativeActors, com.raxim.myscoutee.domain.administration.api.AdministratorClassification {
    private final AuthenticationMode configProperties;

    public AdministrativeActorService(AuthenticationMode configProperties, ProfileSummaries usersRepository,
            AdministratorSettings appSettingsService) {
        super(usersRepository, appSettingsService);
        this.configProperties = configProperties;
    }

    @Override
    public AdminUserDto resolveAdminActor(String adminUserId) {
        return resolveAdmin(adminUserId);
    }

    private AdminUserDto resolveAdmin(String adminUserId) {
        if (configProperties.isFirebaseEnabled()) {
            AdminUserDto account = resolveFirebaseAdmin();
            return resolveSelectedAdmin(account, adminUserId);
        }
        if (MongoSessionModeContext.currentMode() != MongoSessionMode.DEMO) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Admin demo access is restricted to demo data.");
        }
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null || !authentication.isAuthenticated()
                || authentication.getAuthorities().stream().noneMatch(role -> "A".equals(role.getAuthority()))
                || !(authentication.getPrincipal() instanceof AuthenticatedActor actor)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Admin access is restricted.");
        }
        String id = normalize(actor.getUserId());
        if (!StringUtils.hasText(id)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        AdminUserDto admin = new AdminUserDto(id, id, initialsForEmail(id), normalize(actor.getEmail()),
                "Moderation workspace", "Reviews reports, feedback, and support chats.", List.of());
        return resolveSelectedAdmin(withStoredAdminProfile(admin), adminUserId);
    }

    private AdminUserDto resolveSelectedAdmin(AdminUserDto account, String requestedId) {
        if (!StringUtils.hasText(requestedId) || account.id().equals(requestedId)) return account;
        throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    }

}
