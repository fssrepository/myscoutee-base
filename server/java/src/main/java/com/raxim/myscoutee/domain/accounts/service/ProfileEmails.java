package com.raxim.myscoutee.domain.accounts.service;

import java.util.Locale;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.domain.accounts.document.UserProfile;
import com.raxim.myscoutee.domain.accounts.repository.AccountProfiles;
import com.raxim.myscoutee.domain.accounts.security.firebase.DevelopmentIdentityEmail;

final class ProfileEmails {
    private ProfileEmails() {}

    static void requireUniqueEmailOwner(AccountProfiles<?> users, UserProfile user) {
        if (user == null) return;
        String email = normalizeUserEmail(user.getEmail());
        user.setEmail(StringUtils.hasText(email) ? email : null);
        checkOwner(users, user, email, null);
    }

    static void throwEmailConflictIfPresent(AccountProfiles<?> users, UserProfile user,
            DataIntegrityViolationException failure) {
        if (user != null) checkOwner(users, user, normalizeUserEmail(user.getEmail()), failure);
    }

    private static void checkOwner(AccountProfiles<?> users, UserProfile user, String email,
            DataIntegrityViolationException failure) {
        if (!StringUtils.hasText(email)) return;
        var owner = users.findFirstByEmail(email).orElse(null);
        if (owner != null && !normalizeId(owner.getId()).equals(normalizeId(user.getId()))) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "This email address is already registered.", failure);
        }
    }

    private static String normalizeId(String id) { return id == null ? "" : id.trim(); }

    private static String normalizeUserEmail(String email) {
        return (email == null ? "" : email.trim()).toLowerCase(Locale.ROOT);
    }

    static String resolveStoredEmail(String userId, String fallbackEmail) {
        String resolvedPrincipalEmail = SelectedProfileService.authenticatedEmail(userId);
        if (StringUtils.hasText(resolvedPrincipalEmail)) {
            return normalizeUserEmail(resolvedPrincipalEmail);
        }
        if (!StringUtils.hasText(fallbackEmail) && userId.startsWith("demo-profile-")) {
            return DevelopmentIdentityEmail.forProfile(userId);
        }
        return normalizeUserEmail(fallbackEmail);
    }
}
