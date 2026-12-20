package com.raxim.myscoutee.domain.accounts.dto;

import com.raxim.myscoutee.domain.accounts.api.AccountActions;
import java.util.List;
import com.raxim.myscoutee.common.dto.LocationCoordinatesDto;

/** Native account contracts retained by the minimal template. */
public final class AuthDtos {
    private AuthDtos() {}

    public record UserMenuCountersDto(Integer chats, UserChatCountersDto chat, Integer notifications) implements com.raxim.myscoutee.domain.accounts.api.ChatCounters.Summary<UserChatCountersDto> {}

    public record UserChatCountersDto(Integer all, Integer appSupport,
            UserSupportCaseCountersDto supportCases, Integer contacts) {}

    public record UserSupportCaseCountersDto(
            Integer pending,
            Integer warned,
            Integer picked,
            Integer solved,
            Integer blocked,
            Integer all) {
    }
    public record UserDto(String id, String name, String city, String initials, String gender,
            LocationCoordinatesDto locationCoordinates, String partitionKey, List<String> images,
            String profileStatus, String previousProfileStatus, String deletedAtIso,
            Boolean admin, Boolean operator, UserMenuCountersDto activities,
            UserNotificationPreferencesDto notificationPreferences,
            Integer completion, String headline, String about, String interfaceMode) implements AccountActions.Profile {}

    public record UserByIdResponseDto(String id, String name, String city, String initials, String gender,
            LocationCoordinatesDto locationCoordinates, String partitionKey, List<String> images,
            String profileStatus, String previousProfileStatus, String deletedAtIso,
            Boolean admin, Boolean operator, UserMenuCountersDto activities,
            UserNotificationPreferencesDto notificationPreferences,
            UserMenuCountersDto counterOverrides, Integer completion, String headline, String about, String interfaceMode) {}

    public record ProfileExtDto(UserDto profile) implements AccountActions.ExtendedProfile<UserDto> {}
    public record ProfileExtByIdResponseDto(ProfileExtDto profileExt, UserMenuCountersDto counterOverrides) {}
    public record DemoUserListItemDto(String id, LocationCoordinatesDto locationCoordinates,
            boolean locationRequired, String name, String city, String initials, String avatarUrl,
            String gender, String statusText, Integer completion, Integer profileFormVersion,
            String status, String profileStatus, String deletedAtIso) {}
    public record UserRealtimeLongPollRequestDto(String userId, String cursor) {}
    public record UserRealtimeLongPollResponseDto(String userId, String profileStatus,
            LocationCoordinatesDto locationCoordinates, UserMenuCountersDto counters,
            List<UserNotificationDeviceDto> notificationDevices, String cursor, String serverTsIso) {}

    public record UserNotificationPreferencesDto(
            Boolean muted) {
    }
    public record UserNotificationDeviceDto(String deviceId, boolean notificationsEnabled) {
    }

}
