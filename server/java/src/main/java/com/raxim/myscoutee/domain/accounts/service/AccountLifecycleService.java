package com.raxim.myscoutee.domain.accounts.service;

import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserDeleteRequestDto;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserLogoutRequestDto;
import java.util.Optional;
import org.springframework.context.MessageSource;
import org.springframework.stereotype.Service;
import com.raxim.myscoutee.domain.accounts.api.SelectedProfile;
import com.raxim.myscoutee.domain.accounts.document.Users;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.*;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserSubmitActionResponseDto;
import com.raxim.myscoutee.domain.accounts.repository.UsersRepository;
import com.raxim.myscoutee.domain.accounts.repository.UserSessionActionsRepository;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.domain.administration.api.OperationalTelemetry;
import com.raxim.myscoutee.domain.notifications.api.NotificationJobs;
import com.raxim.myscoutee.domain.platform.api.JobAudience;

/** Existing logout audit and account-deletion initiation, without profile discovery. */
@Service
public class AccountLifecycleService extends AccountLifecycle<Users> {
    public AccountLifecycleService(UsersRepository usersRepository, UserSessionActionsRepository userSessionActionsRepository,
            SelectedProfile selectedProfile, ProfileStatusWork<Users> profileStatusWork, AccessPermissions accessControlService,
            OperationalTelemetry adminTelemetryService, JobAudience jobGroupScope,
            Optional<NotificationJobs> notificationRuleRegistryService, MessageSource messageSource) {
        super(usersRepository, userSessionActionsRepository, selectedProfile, profileStatusWork, accessControlService,
                adminTelemetryService, jobGroupScope, notificationRuleRegistryService, messageSource);
    }

    public UserSubmitActionResponseDto logout(UserLogoutRequestDto request) {
        return logoutProfile(request == null ? null : request.userId());
    }

    public UserSubmitActionResponseDto deleteUser(UserDeleteRequestDto request) {
        return deleteProfile(request == null ? null : request.userId());
    }

    @Override
    public UserSubmitActionResponseDto scheduleUserDeletionByUserId(String userId, String source) {
        return scheduleDeletion(userId, source, null);
    }
}
