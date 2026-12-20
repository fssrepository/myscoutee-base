package com.raxim.myscoutee.microservices.transport.accounts;

public abstract class SelectedProfileQueries {
    public static final String PATH = "/_internal/v1/accounts/selected-profile";
    public static final String AUDIENCE = "accounts:selected-profile";
    public static final int MAX_REQUEST_BYTES = 16384;
    public record Query(String requestedUserId) {}
    public record Result(Boolean resolved, com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto identity) {}
    public record Error(String code) {}
    public static boolean valid(Query query) {
        return query != null && (query.requestedUserId() == null || query.requestedUserId().length() <= 512);
    }

    static com.raxim.myscoutee.domain.accounts.api.AuthenticatedActor currentActor() {
        var authentication = org.springframework.security.core.context.SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null || !authentication.isAuthenticated()
                || !(authentication.getPrincipal() instanceof com.raxim.myscoutee.domain.accounts.api.AuthenticatedActor actor))
            throw new org.springframework.security.access.AccessDeniedException("Authenticated selected profile required");
        return actor;
    }

    static Query selection(String requestedUserId) {
        var query = new Query(requestedUserId);
        if (!valid(query)) throw new IllegalArgumentException("Invalid profile-selection query");
        return query;
    }
}
