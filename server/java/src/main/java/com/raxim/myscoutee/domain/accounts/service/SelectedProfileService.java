package com.raxim.myscoutee.domain.accounts.service;

import com.raxim.myscoutee.domain.accounts.api.SelectedProfile;
import com.raxim.myscoutee.domain.accounts.document.UserProfile;
import com.raxim.myscoutee.domain.accounts.repository.AccountProfiles;
import com.raxim.myscoutee.domain.accounts.security.firebase.dto.FirebasePrincipal;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.util.StringUtils;

/** Account selection shared by native requests and verified service delegation. */
@Service
public class SelectedProfileService<P extends UserProfile> implements SelectedProfile, com.raxim.myscoutee.domain.accounts.api.CurrentProfile {
    private final Class<P> profileType;
    private final AccountProfiles<P> usersRepository;

    public SelectedProfileService(AccountProfiles<P> usersRepository) {
        this.usersRepository = usersRepository;
        this.profileType = AccountProfiles.profileType(usersRepository);
    }

    public P resolveCurrentUser(String requestedUserId) {
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication != null && authentication.getPrincipal() instanceof FirebasePrincipal firebasePrincipal) {
            var principalUser = firebasePrincipal.getUser();
            String principalUserId = principalUser != null
                    ? normalizeId(principalUser.getId())
                    : normalizeId(firebasePrincipal.getUserId());
            if (StringUtils.hasText(principalUserId)) {
                P refreshedPrincipalUser = findUser(principalUserId);
                if (refreshedPrincipalUser != null) {
                    return refreshedPrincipalUser;
                }
            }
            if (profileType.isInstance(principalUser) && isUsableUserDocument(principalUser)) {
                return profileType.cast(principalUser);
            }
            // An authenticated identity must never fall back to a different
            // account selected through request data when its profile is missing.
            return null;
        }

        if (authentication != null
                && authentication.getPrincipal() instanceof com.raxim.myscoutee.domain.accounts.api.AuthenticatedActor actor) {
            if (!authentication.isAuthenticated()) return null;
            var identity = actor.getProfileIdentity();
            if (identity == null || !java.util.Objects.equals(actor.getUserId(), identity.userId())) return null;
            P user = findUser(normalizeId(actor.getUserId()));
            // The signed selection is a constraint, not permission to switch to a
            // requested profile or to keep a profile after its ownership changes.
            return user != null
                    && java.util.Objects.equals(identity.accountUserId(), user.getAccountUserId())
                    && java.util.Objects.equals(identity.workspaceGroupId(), user.getWorkspaceGroupId()) ? user : null;
        }

        String normalizedRequestedUserId = normalizeId(requestedUserId);
        if (StringUtils.hasText(normalizedRequestedUserId)) {
            return findUser(normalizedRequestedUserId);
        }

        return null;
    }

    public String resolveSelectedUserId(String requestedUserId) {
        P currentUser = resolveCurrentUser(requestedUserId);
        return currentUser == null ? null : normalizeId(currentUser.getId());
    }

    @Override public com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto resolveSelectedIdentity(String requestedUserId) {
        P currentUser = resolveCurrentUser(requestedUserId);
        return currentUser == null ? null : new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto(
                normalizeId(currentUser.getId()), currentUser.getAccountUserId(), currentUser.getWorkspaceGroupId());
    }

    private P findUser(String userId) {
        if (!StringUtils.hasText(userId)) {
            return null;
        }
        P user = usersRepository.findByUserId(userId).orElse(null);
        return isUsableUserDocument(user) ? user : null;
    }

    static boolean isUsableUserDocument(UserProfile user) {
        if (user == null || !StringUtils.hasText(normalizeId(user.getId()))) {
            return false;
        }
        return "onboarding".equals(normalizeId(user.getProfileStatus()))
                || StringUtils.hasText(user.getName())
                || user.getAge() != null
                || user.getLocationCoordinates() != null
                || (user.getImages() != null && user.getImages().stream()
                        .anyMatch(image -> image != null && StringUtils.hasText(image.trim())));
    }

    static String authenticatedEmail(String userId) {
        String normalizedUserId = normalizeId(userId);
        if (!StringUtils.hasText(normalizedUserId)) {
            return "";
        }
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null || !(authentication.getPrincipal() instanceof FirebasePrincipal firebasePrincipal)) {
            return "";
        }
        String principalUserId = firebasePrincipal.getUser() != null
                ? normalizeId(firebasePrincipal.getUser().getId())
                : normalizeId(firebasePrincipal.getUserId());
        if (!normalizedUserId.equals(principalUserId)) {
            return "";
        }
        return normalizeId(firebasePrincipal.getEmail());
    }

    private static String normalizeId(String value) {
        return value == null ? "" : value.trim();
    }

    static void saveInterfaceMode(SelectedProfile selectedProfile, AccessPermissions accessControlService,
            AccountProfiles<?> usersRepository, String id, String mode) {
        if (!StringUtils.hasText(id) || !("lite".equals(mode) || "advanced".equals(mode))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid interface mode or profile.");
        }
        String selected = selectedProfile.resolveSelectedUserId(id);
        if (!id.equals(selected) || !accessControlService.canCurrentActorEditProfile(selected)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Cannot change this profile.");
        }
        usersRepository.updateInterfaceMode(selected, mode);
    }

    static boolean isCurrentRequestAdmin() {
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null) {
            return false;
        }
        return authentication.getAuthorities().stream()
                .anyMatch(authority -> "A".equals(authority.getAuthority()));
    }

    static boolean isCurrentRequestOperator() {
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null) {
            return false;
        }
        return authentication.getAuthorities().stream()
                .anyMatch(authority -> "O".equals(authority.getAuthority()));
    }

    static boolean isCurrentRequestOperatorForUser(String userId) {
        String normalizedUserId = normalizeId(userId);
        if (!StringUtils.hasText(normalizedUserId) || !isCurrentRequestOperator()) {
            return false;
        }
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null || !(authentication.getPrincipal() instanceof FirebasePrincipal firebasePrincipal)) {
            return false;
        }
        return normalizedUserId.equals(normalizeId(firebasePrincipal.getUserId()));
    }
}
