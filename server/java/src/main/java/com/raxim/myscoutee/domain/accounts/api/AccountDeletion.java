package com.raxim.myscoutee.domain.accounts.api;

import java.util.Optional;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserSubmitActionResponseDto;

/** The verified Facebook callback must use the same deletion flow as the signed-in user. */
public interface AccountDeletion {
    UserSubmitActionResponseDto scheduleUserDeletionByUserId(String userId, String source);

    interface Profiles {
        Optional<? extends EmailProfile> findFirstByFacebookId(String facebookId);
    }
}
