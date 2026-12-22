package com.raxim.myscoutee.domain.accounts.controller;

import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserByIdResponseDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.DemoUserListItemDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.ProfileExtDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.ProfileExtByIdResponseDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserRealtimeLongPollRequestDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserRealtimeLongPollResponseDto;
import com.raxim.myscoutee.domain.accounts.service.HomeUserProfileService;
import com.raxim.myscoutee.domain.accounts.service.UserLoginSessionService;

@RestController
@RequestMapping("/auth")
public class AuthController extends AuthEndpoints<
        DemoUserListItemDto, UserByIdResponseDto, UserDto, ProfileExtDto, ProfileExtByIdResponseDto> {
    private final HomeUserProfileService homeUserProfileService;

    public AuthController(
            HomeUserProfileService homeUserProfileService,
            UserLoginSessionService userLoginSessionService,
            com.raxim.myscoutee.domain.accounts.service.AccountLoginService accountLoginService) {
        super(homeUserProfileService, userLoginSessionService, accountLoginService);
        this.homeUserProfileService = homeUserProfileService;
    }

    @PostMapping("/me/realtime/long-poll")
    public UserRealtimeLongPollResponseDto queryRealtimeSnapshot(@RequestBody UserRealtimeLongPollRequestDto request) {
        return homeUserProfileService.queryRealtimeSnapshot(request);
    }
}
