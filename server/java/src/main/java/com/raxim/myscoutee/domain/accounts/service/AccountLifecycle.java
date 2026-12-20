package com.raxim.myscoutee.domain.accounts.service;

import java.util.Optional;
import org.springframework.http.HttpStatus;
import org.springframework.context.MessageSource;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.domain.accounts.api.SelectedProfile;
import com.raxim.myscoutee.domain.accounts.document.UserProfile;
import com.raxim.myscoutee.domain.accounts.document.UserSessionAction;
import java.time.Instant;
import java.util.UUID;
import org.bson.types.ObjectId;
import com.raxim.myscoutee.domain.accounts.api.DeletableProfile;
import static com.raxim.myscoutee.domain.accounts.service.ProfileStatusValues.resolveProfileStatus;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserSubmitActionResponseDto;
import com.raxim.myscoutee.domain.accounts.repository.AccountProfiles;
import com.raxim.myscoutee.domain.accounts.repository.UserSessionActionsRepository;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.domain.administration.api.TelemetryRecords;
import com.raxim.myscoutee.domain.notifications.api.ScheduledJobs;
import com.raxim.myscoutee.domain.platform.api.JobAudience;
import com.raxim.myscoutee.domain.platform.api.JobGroupContext;

/** Shared account-session audit and deletion flow. */
abstract class AccountLifecycle<P extends UserProfile> implements com.raxim.myscoutee.domain.accounts.api.AccountDeletion {
    private final AccountMessages messages;
    private final AccountProfiles<P> usersRepository;
    private final UserSessionActionsRepository userSessionActionsRepository;
    private final SelectedProfile selectedProfile;
    private final ProfileStatusWork<P> profileStatusWork;
    private final AccessPermissions accessControlService;
    private final TelemetryRecords adminTelemetryService;
    private final JobAudience jobGroupScope;
    private final ScheduledJobs notificationRuleRegistryService;

    AccountLifecycle(AccountProfiles<P> usersRepository, UserSessionActionsRepository userSessionActionsRepository,
            SelectedProfile selectedProfile, ProfileStatusWork<P> profileStatusWork, AccessPermissions accessControlService,
            TelemetryRecords adminTelemetryService, JobAudience jobGroupScope,
            Optional<? extends ScheduledJobs> notificationRuleRegistryService, MessageSource messageSource) {
        this.messages = new AccountMessages(messageSource);
        this.usersRepository = usersRepository; this.userSessionActionsRepository = userSessionActionsRepository;
        this.selectedProfile = selectedProfile; this.profileStatusWork = profileStatusWork;
        this.accessControlService = accessControlService; this.adminTelemetryService = adminTelemetryService;
        this.jobGroupScope = jobGroupScope;
        this.notificationRuleRegistryService = notificationRuleRegistryService.orElse(null);
    }

    final UserSubmitActionResponseDto logoutProfile(String userId) {
        String resolvedUserId = selectedProfile.resolveSelectedUserId(userId);
        if (!StringUtils.hasText(resolvedUserId)) {
            return new UserSubmitActionResponseDto(false, messages.logoutError());
        }
        AccountLifecycle.recordSessionAction(userSessionActionsRepository, resolvedUserId, "logout", "session");
        return new UserSubmitActionResponseDto(true, null);
    }

    final UserSubmitActionResponseDto deleteProfile(String userId) {
        String resolvedUserId = selectedProfile.resolveSelectedUserId(userId);
        if (!StringUtils.hasText(resolvedUserId)) {
            return new UserSubmitActionResponseDto(false, messages.deleteError());
        }
        if (!accessControlService.canCurrentActorDeleteProfile(resolvedUserId)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Authenticated user is not allowed to delete this profile.");
        }
        return scheduleUserDeletionByUserId(resolvedUserId, "status:D");
    }

    final UserSubmitActionResponseDto scheduleDeletion(String userId, String source,
            java.util.function.Consumer<String> invalidate) {
        String resolvedUserId = safeText(userId);
        if (!StringUtils.hasText(resolvedUserId)) {
            return new UserSubmitActionResponseDto(false, messages.deleteError());
        }

        P user = usersRepository.findByUserId(resolvedUserId)
                .or(() -> usersRepository.findById(resolvedUserId))
                .orElse(null);
        if (user == null) {
            return new UserSubmitActionResponseDto(false, messages.deleteError());
        }

        boolean newlyTrackedForPurge = AccountLifecycle.markForDeletion(user);
        profileStatusWork.save(user);
        if (newlyTrackedForPurge) {
            adjustAccountPurgePendingCount(user.getUserId(), 1);
        }
        if (invalidate != null) invalidate.accept(resolvedUserId);
        AccountLifecycle.recordSessionAction(userSessionActionsRepository, resolvedUserId, "delete", StringUtils.hasText(source) ? source : "status:D");
        adminTelemetryService.record("profile.deleted", "profiles", resolvedUserId, resolvedUserId);
        return new UserSubmitActionResponseDto(true, null);
    }

    void adjustAccountPurgePendingCount(String userId, int delta) {
        if (delta == 0 || notificationRuleRegistryService == null) {
            return;
        }
        JobGroupContext.run(jobGroupScope.forUser(userId), () -> notificationRuleRegistryService.adjustPendingCount(
                ScheduledJobs.RULE_ACCOUNT_PURGE, delta, "admin.jobs.table.affected"));
    }

    static boolean markForDeletion(DeletableProfile user) {
        String previousProfileStatus = resolveProfileStatus(user);
        boolean newlyTrackedForPurge = !Boolean.TRUE.equals(user.getAccountPurgePendingCounterTracked());
        user.setStatus("D");
        user.setProfileStatus("deleted");
        user.setPreviousProfileStatus("deleted".equals(previousProfileStatus) ? user.getPreviousProfileStatus() : previousProfileStatus);
        user.setDeletedAtIso(Instant.now().toString());
        user.setAccountPurgePendingCounterTracked(true);
        return newlyTrackedForPurge;
    }

    static void recordSessionAction(UserSessionActionsRepository userSessionActionsRepository,
            String userId, String action, String metadata) {
        String normalizedUserId = safeText(userId);
        if (!StringUtils.hasText(normalizedUserId)) {
            return;
        }
        String nowIso = Instant.now().toString();
        UserSessionAction document = new UserSessionAction();
        document.setId(new ObjectId().toHexString());
        document.setSyncKey(UUID.randomUUID().toString());
        document.setUserId(normalizedUserId);
        document.setAction(safeText(action));
        document.setMetadata(safeText(metadata));
        document.setCreatedDate(nowIso);
        document.setCreatedUser(normalizedUserId);
        document.setUpdatedDate(nowIso);
        document.setUpdatedUser(normalizedUserId);
        userSessionActionsRepository.save(document);
    }

    private static String safeText(String value) { return value == null ? "" : value.trim(); }
}
