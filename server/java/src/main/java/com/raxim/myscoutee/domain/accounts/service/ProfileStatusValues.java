package com.raxim.myscoutee.domain.accounts.service;

import java.util.List;
import java.util.Locale;
import java.util.Objects;
import com.raxim.myscoutee.domain.accounts.document.UserProfile;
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

    static boolean isAccountPurgeCandidate(UserProfile user) {
        String profileStatus = safeText(user == null ? null : user.getProfileStatus());
        return user != null
                && StringUtils.hasText(safeText(user.getDeletedAtIso()))
                && ("deleted".equals(profileStatus) || PROFILE_STATUS_ONBOARDING.equals(profileStatus));
    }

    static String resolveStatusCode(String profileStatus, String fallbackStatus) {
        return switch (safeText(profileStatus)) {
            case "deleted" -> "D";
            case "blocked" -> "B";
            case PROFILE_STATUS_ONBOARDING -> "A";
            case "inactive" -> "I";
            case "friends only" -> "F";
            case "host only" -> "H";
            case "public" -> "A";
            default -> StringUtils.hasText(safeText(fallbackStatus)) ? safeText(fallbackStatus) : "A";
        };
    }

    static String resolveDemoUserAvatarUrl(UserProfile user) {
        return normalizeStrings(user.getImages()).stream()
                .findFirst()
                .map(imageUrl -> imageUrl.endsWith("/large.webp")
                        ? imageUrl.substring(0, imageUrl.length() - "/large.webp".length()) + "/small.webp"
                        : imageUrl)
                .orElse("");
    }

    static boolean isSelectableDemoUserDocument(UserProfile user, String selectorRole) {
        if (!SelectedProfileService.isUsableUserDocument(user)
                || PROFILE_STATUS_ONBOARDING.equals(resolveProfileStatus(user))) {
            return false;
        }
        return switch (selectorRole) {
            case "admin" -> isDemoAdminUserDocument(user);
            case "operator" -> isDemoOperatorUserDocument(user);
            default -> !isDemoAdminUserDocument(user) && !isDemoOperatorUserDocument(user);
        };
    }

    static boolean isDemoAdminUserDocument(UserProfile user) {
        return user != null
                && (safeText(user.getId()).startsWith("admin-demo-")
                        || "admin".equalsIgnoreCase(safeText(user.getHostTier())));
    }

    static boolean isDemoOperatorUserDocument(UserProfile user) {
        return user != null && user.isOperator();
    }

    static String normalizeDemoSelectorRole(String role) {
        String normalized = safeText(role).toLowerCase(Locale.ROOT);
        return switch (normalized) {
            case "admin", "operator" -> normalized;
            default -> "member";
        };
    }

    static List<String> normalizeStrings(List<String> values) {
        if (values == null || values.isEmpty()) {
            return List.of();
        }
        return values.stream()
                .filter(Objects::nonNull)
                .map(String::trim)
                .filter(StringUtils::hasText)
                .toList();
    }

    static long resolveDemoUserListLimit(Integer value) {
        if (value == null) {
            return Long.MAX_VALUE;
        }
        return Math.min(500L, Math.max(1L, value.longValue()));
    }
}
