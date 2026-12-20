package com.raxim.myscoutee.domain.accounts.api;

import java.util.List;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserDeleteRequestDto;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserLogoutRequestDto;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserSubmitActionResponseDto;
import com.raxim.myscoutee.domain.accounts.dto.UserLocationEligibilityResponseDto;

public interface AccountActions<Demo, Self, User extends AccountActions.Profile,
        Extended extends AccountActions.ExtendedProfile<User>, Response> {
    interface Profile { String id(); }
    interface ExtendedProfile<U extends Profile> { U profile(); }

    User saveUserProfile(User request);
    User saveUserProfileExt(Extended request);
    Response loadProfileExtById(String userId, Double latitude, Double longitude);
    List<Demo> queryDemoUserListItems(Integer limit, String role);
    Self queryUserById(String requestedUserId);
    UserLocationEligibilityResponseDto queryLocationEligibility(Double latitude, Double longitude);
    void saveInterfaceMode(String id, String mode);
    UserSubmitActionResponseDto logout(UserLogoutRequestDto request);
    UserSubmitActionResponseDto deleteUser(UserDeleteRequestDto request);
}
