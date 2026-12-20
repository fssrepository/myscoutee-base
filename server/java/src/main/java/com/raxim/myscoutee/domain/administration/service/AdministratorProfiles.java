package com.raxim.myscoutee.domain.administration.service;

import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.domain.accounts.api.AuthenticatedActor;
import com.raxim.myscoutee.domain.accounts.api.ProfileSummary;
import com.raxim.myscoutee.domain.administration.dto.AdminUserDto;
import com.raxim.myscoutee.domain.platform.api.AdministratorSettings;

abstract class AdministratorProfiles {
    final ProfileSummary.Lookup usersRepository;
    private final AdministratorSettings appSettingsService;

    AdministratorProfiles(ProfileSummary.Lookup usersRepository, AdministratorSettings appSettingsService) {
        this.usersRepository = usersRepository;
        this.appSettingsService = appSettingsService;
    }

    final AdminUserDto resolveFirebaseAdmin() {
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        Object principal = authentication == null ? null : authentication.getPrincipal();
        String email = principal instanceof AuthenticatedActor firebasePrincipal
                ? normalize(firebasePrincipal.getEmail())
                : normalize(authentication == null ? null : authentication.getName());
        if (!appSettingsService.isAdminEmail(email)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Admin access is restricted.");
        }
        return withStoredAdminProfile(new AdminUserDto(
                email,
                email,
                initialsForEmail(email),
                email,
                "Moderation workspace",
                "Reviews reports, feedback, and support chats.",
                List.of()));
    }

    final AdminUserDto withStoredAdminProfile(AdminUserDto admin) {
        ProfileSummary user = usersRepository.findByUserId(admin.id()).orElse(null);
        if (user == null) {
            return admin;
        }
        String name = text(user.getName(), admin.name());
        String initials = text(user.getInitials(), admin.initials());
        String headline = text(user.getHeadline(), admin.headline());
        String about = text(user.getAbout(), admin.about());
        List<String> images = user.getImages() == null
                ? admin.images()
                : user.getImages().stream()
                        .map(this::normalize)
                        .filter(StringUtils::hasText)
                        .toList();
        return new AdminUserDto(admin.id(), name, initials, admin.email(), headline, about, images);
    }

    final String normalize(String value) { return value == null ? "" : value.trim(); }

    private String text(String value, String fallback) { return StringUtils.hasText(normalize(value)) ? normalize(value) : fallback; }

    final String initialsForEmail(String email) {
        String[] parts = normalize(email).split("@")[0].split("[.\\-_\\s]+");
        StringBuilder out = new StringBuilder();
        for (String part : parts) {
            if (!part.isBlank()) out.append(Character.toUpperCase(part.charAt(0)));
            if (out.length() >= 2) break;
        }
        return out.length() == 0 ? "AD" : out.toString();
    }
}
