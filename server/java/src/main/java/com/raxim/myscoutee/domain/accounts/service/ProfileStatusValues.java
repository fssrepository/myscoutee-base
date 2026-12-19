package com.raxim.myscoutee.domain.accounts.service;

import java.util.List;
import org.springframework.util.StringUtils;
import com.raxim.myscoutee.domain.accounts.api.EmailProfile;

/** Shared interpretation of the existing persisted account status fields. */
final class ProfileStatusValues {
    static final String PROFILE_STATUS_ONBOARDING = "onboarding";
    private ProfileStatusValues() {}

    static String resolveProfileStatus(EmailProfile user) {
        return resolveProfileStatus(user == null ? null : user.getStatus(), user == null ? null : user.getProfileStatus());
    }

    static String resolveProfileStatus(String status, String fallbackProfileStatus) {
        String normalizedProfileStatus = safeText(fallbackProfileStatus);
        if ("blocked".equals(normalizedProfileStatus)) {
            return "blocked";
        }
        if (PROFILE_STATUS_ONBOARDING.equals(normalizedProfileStatus)) {
            return PROFILE_STATUS_ONBOARDING;
        }
        return switch (safeText(status)) {
            case "D" -> "deleted";
            case "B" -> "blocked";
            case "I" -> "inactive";
            case "F" -> "friends only";
            case "H" -> "host only";
            case "A" -> "public";
            default -> {
                yield StringUtils.hasText(normalizedProfileStatus) ? normalizedProfileStatus : "public";
            }
        };
    }

    static String adminDisplayName(String email) {
        String normalizedEmail = safeText(email);
        if (!StringUtils.hasText(normalizedEmail)) {
            return "Admin";
        }
        int atIndex = normalizedEmail.indexOf('@');
        String localPart = atIndex > 0 ? normalizedEmail.substring(0, atIndex) : normalizedEmail;
        String normalizedName = localPart.replaceAll("[^A-Za-z0-9]+", " ").trim();
        return StringUtils.hasText(normalizedName) ? normalizedName : "Admin";
    }

    static String adminInitials(String name) {
        String[] words = safeText(name).split("\\s+");
        List<String> usableWords = java.util.Arrays.stream(words)
                .filter(StringUtils::hasText)
                .toList();
        if (usableWords.isEmpty()) {
            return "A";
        }
        if (usableWords.size() == 1) {
            String word = usableWords.get(0);
            return word.substring(0, Math.min(2, word.length())).toUpperCase();
        }
        return (usableWords.get(0).substring(0, 1) + usableWords.get(1).substring(0, 1)).toUpperCase();
    }


    private static String safeText(String value) { return value == null ? "" : value.trim(); }
}
