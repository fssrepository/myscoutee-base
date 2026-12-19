package com.raxim.myscoutee.domain.accounts.service;

import static com.raxim.myscoutee.domain.accounts.service.ProfileStatusValues.resolveProfileStatus;
import java.time.Instant;
import java.util.UUID;
import org.bson.types.ObjectId;
import org.springframework.util.StringUtils;
import com.raxim.myscoutee.domain.accounts.api.DeletableProfile;
import com.raxim.myscoutee.domain.accounts.document.UserSessionAction;
import com.raxim.myscoutee.domain.accounts.repository.UserSessionActionsRepository;

final class AccountLifecycle {
    private AccountLifecycle() {}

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
