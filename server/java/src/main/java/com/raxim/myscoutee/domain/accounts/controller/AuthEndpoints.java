package com.raxim.myscoutee.domain.accounts.controller;

import java.util.List;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;

import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserDeleteRequestDto;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.InterfaceModeRequest;
import com.raxim.myscoutee.domain.accounts.dto.UserLocationEligibilityResponseDto;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserLogoutRequestDto;
import com.raxim.myscoutee.domain.accounts.dto.SessionDtos.UserSessionLoginRequestDto;
import com.raxim.myscoutee.domain.accounts.dto.SessionDtos.UserSessionLoginResponseDto;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserSubmitActionResponseDto;
import com.raxim.myscoutee.domain.access.api.AccessPolicyKeys;
import com.raxim.myscoutee.domain.access.api.RequiresPolicy;
import com.raxim.myscoutee.domain.accounts.api.AccountActions;
import com.raxim.myscoutee.domain.accounts.service.AccountLoginService;
import com.raxim.myscoutee.domain.accounts.service.UserLoginSessionService;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;

public abstract class AuthEndpoints<Demo, Self, User extends AccountActions.Profile,
        Extended extends AccountActions.ExtendedProfile<User>, Response> {
    private final AccountActions<Demo, Self, User, Extended, Response> profiles;
    private final UserLoginSessionService userLoginSessionService;
    private final AccountLoginService accountLoginService;

    protected AuthEndpoints(AccountActions<Demo, Self, User, Extended, Response> profiles, UserLoginSessionService userLoginSessionService,
            AccountLoginService accountLoginService) {
        this.profiles = profiles;
        this.userLoginSessionService = userLoginSessionService;
        this.accountLoginService = accountLoginService;
    }

    @GetMapping("/demo-users")
    public List<Demo> queryDemoUsers(
            @RequestParam(value = "limit", required = false) Integer limit,
            @RequestParam(value = "role", required = false) String role) {
        return profiles.queryDemoUserListItems(limit, role);
    }

    @GetMapping("/me")
    public Self queryMe(@RequestParam(value = "userId", required = false) String userId) {
        return profiles.queryUserById(userId);
    }

    @GetMapping("/eligibility")
    public UserLocationEligibilityResponseDto queryLocationEligibility(
            @RequestParam(value = "latitude", required = false) Double latitude,
            @RequestParam(value = "longitude", required = false) Double longitude) {
        validateLocationCoordinates(latitude, longitude);
        return profiles.queryLocationEligibility(latitude, longitude);
    }

    private void validateLocationCoordinates(Double latitude, Double longitude) {
        if (latitude == null && longitude == null) {
            return;
        }
        if (latitude == null
                || longitude == null
                || !Double.isFinite(latitude)
                || !Double.isFinite(longitude)
                || latitude < -90.0
                || latitude > 90.0
                || longitude < -180.0
                || longitude > 180.0) {
            throw new ResponseStatusException(
                    HttpStatus.BAD_REQUEST,
                    "Latitude and longitude must be a complete, finite coordinate pair within valid ranges.");
        }
    }

    @PatchMapping("/me/profile")
    @RequiresPolicy(
            key = AccessPolicyKeys.USER_PROFILE_EDIT,
            subject = "#request?.id()",
            resourceId = "#request?.id()",
            skipWhenAuthenticationOptional = true)
    public void saveInterfaceMode(@RequestBody InterfaceModeRequest request) {
        profiles.saveInterfaceMode(request.id(), request.interfaceMode());
    }

    @PostMapping("/me/logout")
    public UserSubmitActionResponseDto logout(
            @RequestHeader(
                    value = UserLoginSessionService.SESSION_ID_HEADER,
                    required = false) String sessionId,
            @RequestBody(required = false) UserLogoutRequestDto request) {
        UserSubmitActionResponseDto response = profiles.logout(request);
        if (response != null && response.submitted()) {
            userLoginSessionService.revokeCurrentSession(sessionId);
        }
        return response;
    }

    @PostMapping("/session/login")
    public ResponseEntity<UserSessionLoginResponseDto> registerSessionLogin(
            @RequestHeader(UserLoginSessionService.SESSION_ID_HEADER) String sessionId,
            @Valid @RequestBody UserSessionLoginRequestDto request,
            HttpServletRequest servletRequest) {
        accountLoginService.authenticate(request, servletRequest);
        UserSessionLoginResponseDto response = userLoginSessionService.registerLogin(
                sessionId,
                request,
                servletRequest);
        response = userLoginSessionService.completeLogin(response, sessionId);
        return ResponseEntity
                .status(response.accepted() ? HttpStatus.OK : HttpStatus.CONFLICT)
                .cacheControl(org.springframework.http.CacheControl.noStore())
                .header("Pragma", "no-cache")
                .body(response);
    }

    @PostMapping("/me/delete")
    @RequiresPolicy(
            key = AccessPolicyKeys.USER_PROFILE_DELETE,
            subject = "#request?.userId() ?: #actorUserId",
            resourceId = "#request?.userId() ?: #actorUserId",
            skipWhenAuthenticationOptional = true)
    public UserSubmitActionResponseDto deleteUser(@RequestBody(required = false) UserDeleteRequestDto request) {
        return profiles.deleteUser(request);
    }

    @PostMapping("/me/profile")
    @RequiresPolicy(
            key = AccessPolicyKeys.USER_PROFILE_EDIT,
            subject = "#request?.id()",
            resourceId = "#request?.id()",
            skipWhenAuthenticationOptional = true)
    public User saveProfile(@RequestBody User request) {
        return profiles.saveUserProfile(request);
    }

    @PostMapping("/me/profile-ext")
    @RequiresPolicy(
            key = AccessPolicyKeys.USER_PROFILE_EDIT,
            subject = "#request?.profile()?.id()",
            resourceId = "#request?.profile()?.id()",
            skipWhenAuthenticationOptional = true)
    public User saveProfileExt(@RequestBody Extended request) {
        return profiles.saveUserProfileExt(request);
    }

    @GetMapping("/me/profile-ext")
    public Response loadProfileExt(@RequestParam(value = "userId", required = false) String userId,
            @RequestParam(value = "groupId", required = false) String groupId,
            @RequestParam(value = "latitude", required = false) Double latitude,
            @RequestParam(value = "longitude", required = false) Double longitude,
            HttpServletResponse httpResponse) {
        httpResponse.setHeader("Cache-Control", "no-store");
        return profiles.loadProfileExtById(userId, latitude, longitude);
    }
}
