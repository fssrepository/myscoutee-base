package com.raxim.myscoutee.domain.accounts.service;

import com.raxim.myscoutee.domain.accounts.api.AccountActions;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserDeleteRequestDto;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserLogoutRequestDto;
import static com.raxim.myscoutee.domain.accounts.service.ProfileStatusValues.*;
import java.time.Instant;
import java.util.*;
import org.bson.types.ObjectId;
import org.springframework.context.MessageSource;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import org.springframework.http.HttpStatus;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import com.raxim.myscoutee.domain.accounts.api.ProfileReadState;
import com.raxim.myscoutee.domain.accounts.api.SelectedProfile;
import com.raxim.myscoutee.domain.accounts.document.Users;
import com.raxim.myscoutee.domain.accounts.repository.UsersRepository;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.*;
import com.raxim.myscoutee.domain.accounts.dto.AccountLifecycleDtos.UserSubmitActionResponseDto;
import com.raxim.myscoutee.domain.accounts.security.firebase.dto.FirebasePrincipal;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.domain.access.config.RegionSecurityProperties;
import com.raxim.myscoutee.domain.platform.api.CountryDirectory;
import com.raxim.myscoutee.domain.administration.api.OperationalTelemetry;
import com.raxim.myscoutee.domain.notifications.api.NotificationJobs;
import com.raxim.myscoutee.common.dto.LocationCoordinatesDto;

@Service
@EnableConfigurationProperties(RegionSecurityProperties.class)
public class HomeUserProfileService extends AccountRegion<Users> implements AccountActions<DemoUserListItemDto, UserByIdResponseDto, UserDto, ProfileExtDto, ProfileExtByIdResponseDto>,
        ProfileReadState {
    private final SelectedProfile selectedProfile;
    private final UsersRepository usersRepository;
    private final AccessPermissions accessControlService;
    private final AccountLifecycleService lifecycle;
    private final OperationalTelemetry adminTelemetryService;
    private final ProfileStatusWork<Users> profileStatusWork;
    private final NotificationJobs notificationRuleRegistryService;

    public HomeUserProfileService(SelectedProfile selectedProfile, UsersRepository usersRepository,
            AccessPermissions accessControlService, CountryDirectory countryPartitionService,
            RegionSecurityProperties regionSecurityProperties, AccountLifecycleService lifecycle,
            OperationalTelemetry adminTelemetryService, ProfileStatusWork<Users> profileStatusWork,
            NotificationJobs notificationRuleRegistryService, MessageSource messageSource) {
        super(countryPartitionService, regionSecurityProperties, messageSource);
        this.selectedProfile = selectedProfile; this.usersRepository = usersRepository;
        this.accessControlService = accessControlService;
        this.lifecycle = lifecycle;
        this.adminTelemetryService = adminTelemetryService; this.profileStatusWork = profileStatusWork;
        this.notificationRuleRegistryService = notificationRuleRegistryService;
    }

    public UserByIdResponseDto queryUserById(String requestedUserId) {
        String userId = resolveSelectedUserId(requestedUserId);
        if (!StringUtils.hasText(userId))
            return StringUtils.hasText(requestedUserId) ? null : buildCurrentPrivilegedPrincipalResponse();
        Users user = findUser(userId);
        if (user == null) return buildCurrentPrivilegedPrincipalResponse();
        return response(toUserDto(user), SelectedProfileService.isCurrentRequestAdmin(), SelectedProfileService.isCurrentRequestOperator());
    }

    private UserByIdResponseDto response(UserDto profile, boolean admin, boolean operator) {
        return new UserByIdResponseDto(profile.id(), profile.name(), profile.city(), profile.initials(), profile.gender(),
                profile.locationCoordinates(), profile.partitionKey(), profile.images(), profile.profileStatus(),
                profile.previousProfileStatus(), profile.deletedAtIso(), admin, operator, profile.activities(),
                profile.notificationPreferences(), profile.activities(), profile.completion(), profile.headline(), profile.about(), profile.interfaceMode());
    }

    public UserMenuCountersDto queryMenuCounters(String requestedUserId) {
        return buildMenuCounters(findUser(resolveSelectedUserId(requestedUserId)));
    }

    private UserMenuCountersDto buildMenuCounters(Users user) {
        var activities = user == null ? null : user.getActivities();
        var chat = activities == null ? null : activities.chat();
        var cases = chat == null ? null : chat.supportCases();
        var support = new UserSupportCaseCountersDto(
                cases == null ? 0 : count(cases.pending()), cases == null ? 0 : count(cases.warned()),
                cases == null ? 0 : count(cases.picked()), cases == null ? 0 : count(cases.solved()),
                cases == null ? 0 : count(cases.blocked()), cases == null ? 0 : count(cases.all()));
        return new UserMenuCountersDto(activities == null ? 0 : count(activities.chats()),
                new UserChatCountersDto(chat == null ? 0 : count(chat.all()), chat == null ? 0 : count(chat.appSupport()),
                        support, chat == null ? 0 : count(chat.contacts())),
                activities == null ? 0 : count(activities.notifications()));
    }
    public UserDto toUserDto(Users user) {
        if (user == null) return null;
        return new UserDto(normalizeId(user.getId()), safeText(user.getName()), safeText(user.getCity()),
                safeText(user.getInitials()), safeText(user.getGender()), toLocationCoordinatesDto(user.getLocationCoordinates()),
                safeText(user.getPartitionKey()), normalizeStrings(user.getImages()), resolveProfileStatus(user),
                safeText(user.getPreviousProfileStatus()), safeText(user.getDeletedAtIso()), false, user.isOperator(),
                buildMenuCounters(user), new UserNotificationPreferencesDto(user.getNotificationPreferences() != null
                        && Boolean.TRUE.equals(user.getNotificationPreferences().muted())),
                count(user.getCompletion()), safeText(user.getHeadline()), safeText(user.getAbout()), user.getInterfaceMode());
    }

    public ProfileExtByIdResponseDto loadProfileExtById(String requestedUserId) {
        UserByIdResponseDto response = queryUserById(requestedUserId);
        if (response == null) return null;
        UserDto profile = new UserDto(response.id(), response.name(), response.city(), response.initials(), response.gender(),
                response.locationCoordinates(), response.partitionKey(), response.images(), response.profileStatus(),
                response.previousProfileStatus(), response.deletedAtIso(), response.admin(), response.operator(),
                response.activities(), response.notificationPreferences(), response.completion(), response.headline(), response.about(), response.interfaceMode());
        return new ProfileExtByIdResponseDto(new ProfileExtDto(profile), response.counterOverrides());
    }

    public UserDto saveUserProfileExt(ProfileExtDto request) {
        return request == null ? null : saveUserProfile(request.profile());
    }

    public UserRealtimeLongPollResponseDto queryRealtimeSnapshot(UserRealtimeLongPollRequestDto request) {
        Users user = findUser(resolveSelectedUserId(request == null ? null : request.userId()));
        if (user == null) return null;
        UserMenuCountersDto counters = buildMenuCounters(user);
        String cursor = user.getUserId().replace(":", "%3A") + ":" + counters.chats() + ":" + counters.notifications()
                + ":" + counters.chat().supportCases() + ":" + safeText(user.getProfileStatus());
        return new UserRealtimeLongPollResponseDto(user.getUserId(), safeText(user.getProfileStatus()),
                toLocationCoordinatesDto(user.getLocationCoordinates()), counters,
                (user.getDevices() == null ? List.<Users.UserDeviceRecord>of() : user.getDevices()).stream()
                        .filter(Objects::nonNull).map(device -> new UserNotificationDeviceDto(device.getDeviceId(),
                                Boolean.TRUE.equals(device.getNotificationsEnabled()))).toList(), cursor, Instant.now().toString());
    }

    public ProfileExtByIdResponseDto loadProfileExtById(String requestedUserId, Double latitude, Double longitude) {
        if (latitude != null || longitude != null) {
            if (latitude == null || longitude == null || !Double.isFinite(latitude) || !Double.isFinite(longitude)
                    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid location coordinates.");
            }
            Users selected = resolveCurrentUser(requestedUserId);
            if (selected == null) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Profile not found.");
            if (!accessControlService.canCurrentActorEditProfile(selected.getUserId())) {
                throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Authenticated user is not allowed to edit this profile.");
            }
            var coordinates = new LocationCoordinatesDto(latitude, longitude);
            Users account = StringUtils.hasText(selected.getAccountUserId())
                    ? usersRepository.findByUserId(selected.getAccountUserId()).orElseThrow(
                            () -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Account not found.")) : selected;
            String resolvedPartition = countryPartitionService.resolvePartitionKey(coordinates, account.getPartitionKey());
            if (regionSecurityProperties.isEnabled() && !StringUtils.hasText(resolvedPartition)) {
                // Discard an unsupported pending sample, not the already admitted profile load.
                if (account.getLocationCoordinates() != null) return loadProfileExtById(requestedUserId);
                throw new ResponseStatusException(HttpStatus.FORBIDDEN, messages.regionUnavailable());
            }
            // Resolve the point once for the account and group profile, before either field update.
            String accountPartition = resolveStoredPartitionKey(resolvedPartition, account.getPartitionKey(), account);
            String selectedPartition = account == selected ? accountPartition
                    : resolveStoredPartitionKey(resolvedPartition, selected.getPartitionKey(), selected);
            persistLoadedLocation(account, coordinates, accountPartition);
            if (account != selected) persistLoadedLocation(selected, coordinates, selectedPartition);
        }
        return loadProfileExtById(requestedUserId);
    }

    private void persistLoadedLocation(Users user, LocationCoordinatesDto coordinates, String partition) {
        var record = toLocationCoordinatesRecord(coordinates);
        usersRepository.updateLocation(user.getUserId(), record, partition);
        user.setLocationCoordinates(record);
        user.setPartitionKey(partition);
    }

    public void saveInterfaceMode(String id, String mode) {
        SelectedProfileService.saveInterfaceMode(selectedProfile, accessControlService, usersRepository, id, mode);
    }

    public UserDto saveUserProfile(UserDto user) {
        if (user == null || !StringUtils.hasText(user.id())) return null;
        String userId = normalizeId(user.id());
        if (!accessControlService.canCurrentActorEditProfile(userId))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Authenticated user is not allowed to edit this profile.");
        Users current = usersRepository.findByUserId(userId).orElse(null);
        boolean wasTracked = current != null && Boolean.TRUE.equals(current.getAccountPurgePendingCounterTracked());
        Users merged = mergeUserDocument(current, user);
        ProfileEmails.requireUniqueEmailOwner(usersRepository, merged);
        boolean shouldTrack = isAccountPurgeCandidate(merged);
        merged.setAccountPurgePendingCounterTracked(shouldTrack);
        Users saved;
        try { saved = usersRepository.save(merged); }
        catch (DataIntegrityViolationException conflict) { ProfileEmails.throwEmailConflictIfPresent(usersRepository, merged, conflict); throw conflict; }
        if (wasTracked != shouldTrack) adjustAccountPurgePendingCount(saved.getUserId(), shouldTrack ? 1 : -1);
        adminTelemetryService.record(current == null ? "profile.registered" : "profile.updated", "profiles", userId, userId);
        return toUserDto(saved);
    }

    private Users mergeUserDocument(Users current, UserDto user) {
        LocationCoordinatesDto requestedLocation = user.locationCoordinates();
        String locationPartition = validatedLocationPartition(current, requestedLocation);

        Users document = current == null ? new Users() : current;
        document.setMongoId(current != null && StringUtils.hasText(current.getMongoId()) ? current.getMongoId() : new ObjectId().toHexString());
        document.setSyncKey(current != null && StringUtils.hasText(current.getSyncKey()) ? current.getSyncKey() : UUID.randomUUID().toString());
        document.setUserId(normalizeId(user.id()));
        document.setEmail(current != null && StringUtils.hasText(current.getWorkspaceGroupId())
                ? null : ProfileEmails.resolveStoredEmail(normalizeId(user.id()), current == null ? null : current.getEmail()));
        document.setName(nullToEmpty(user.name()));
        document.setCity(nullToEmpty(user.city()));
        document.setInitials(nullToEmpty(user.initials()));
        document.setGender(nullToEmpty(user.gender()));
        if (user.headline() != null) document.setHeadline(user.headline());
        if (user.about() != null) document.setAbout(user.about());
        document.setOperator((current != null && current.isOperator())
                || SelectedProfileService.isCurrentRequestOperatorForUser(user.id()));
        document.setLocationCoordinates(toLocationCoordinatesRecord(requestedLocation));
        document.setPartitionKey(locationPartition);
        document.setImages(normalizeStrings(user.images()));
        boolean reactivatingDeletedUser = current != null
                && "D".equalsIgnoreCase(safeText(current.getStatus()))
                && !"deleted".equals(safeText(user.profileStatus()));
        String previousProfileStatus = current == null ? "" : safeText(current.getPreviousProfileStatus());
        if ("deleted".equals(safeText(user.profileStatus()))) {
            previousProfileStatus = StringUtils.hasText(user.previousProfileStatus())
                    ? safeText(user.previousProfileStatus())
                    : resolveProfileStatus(current);
        } else if (reactivatingDeletedUser) {
            previousProfileStatus = "";
        }
        String status = current != null && "D".equalsIgnoreCase(safeText(current.getStatus())) && !reactivatingDeletedUser
                ? current.getStatus()
                : resolveStatusCode(user.profileStatus(), current == null ? null : current.getStatus());
        document.setStatus(status);
        String resolvedProfileStatus = resolveProfileStatus(status, user.profileStatus());
        document.setProfileStatus(resolvedProfileStatus);
        document.setPreviousProfileStatus(previousProfileStatus);
        if ("D".equalsIgnoreCase(safeText(status))) {
            document.setDeletedAtIso(StringUtils.hasText(user.deletedAtIso())
                    ? user.deletedAtIso()
                    : (current == null ? Instant.now().toString() : current.getDeletedAtIso()));
        } else if (PROFILE_STATUS_ONBOARDING.equals(resolvedProfileStatus)) {
            document.setDeletedAtIso(StringUtils.hasText(user.deletedAtIso())
                    ? user.deletedAtIso()
                    : (current != null && StringUtils.hasText(current.getDeletedAtIso())
                            ? current.getDeletedAtIso()
                            : Instant.now().toString()));
        } else {
            document.setDeletedAtIso(null);
        }
        return document;
    }

    private void adjustAccountPurgePendingCount(String userId, int delta) {
        lifecycle.adjustAccountPurgePendingCount(userId, delta);
    }

    public UserSubmitActionResponseDto logout(UserLogoutRequestDto request) {
        return lifecycle.logout(request);
    }

    public UserSubmitActionResponseDto deleteUser(UserDeleteRequestDto request) {
        return lifecycle.deleteUser(request);
    }

    public UserSubmitActionResponseDto scheduleUserDeletionByUserId(String userId, String source) {
        return lifecycle.scheduleUserDeletionByUserId(userId, source);
    }

    private String resolveProfileStatus(Users user) {
        return resolveProfileStatus(user == null ? null : user.getStatus(), user == null ? null : user.getProfileStatus());
    }

    private String resolveProfileStatus(String status, String fallbackProfileStatus) {
        return ProfileStatusValues.resolveProfileStatus(status, fallbackProfileStatus);
    }

    private LocationCoordinatesDto toLocationCoordinatesDto(Users.LocationCoordinatesRecord record) {
        if (record == null) {
            return null;
        }
        return new LocationCoordinatesDto(record.latitude(), record.longitude());
    }

    private Users.LocationCoordinatesRecord toLocationCoordinatesRecord(LocationCoordinatesDto dto) {
        if (dto == null) {
            return null;
        }
        return new Users.LocationCoordinatesRecord(dto.latitude(), dto.longitude());
    }

    private boolean demoLocationRequired(Users user, Map<LocationCoordinatesDto, Boolean> checks) {
        LocationCoordinatesDto point = toLocationCoordinatesDto(user.getLocationCoordinates());
        if (point == null || point.latitude() == null || point.longitude() == null
                || !Double.isFinite(point.latitude()) || !Double.isFinite(point.longitude())
                || Math.abs(point.latitude()) > 90 || Math.abs(point.longitude()) > 180) return true;
        // The existing cached selector checks shared seed coordinates once, not once per profile.
        return checks.computeIfAbsent(point, coordinates ->
                !queryLocationEligibility(coordinates.latitude(), coordinates.longitude()).eligible());
    }

    private int normalizeCount(Integer value) {
        return value == null ? 0 : Math.max(0, value);
    }

    private String normalizeId(String value) {
        return value == null ? "" : value.trim();
    }

    private String normalizeOptionalText(String value) {
        String normalized = normalizeId(value);
        return StringUtils.hasText(normalized) ? normalized : null;
    }

    private String safeText(String value) { return value == null ? "" : value.trim(); }
    private String nullToEmpty(String value) { return value == null ? "" : value; }
    private int count(Integer value) { return value == null ? 0 : Math.max(0, value); }
    private boolean isUsableUserDocument(Users user) { return SelectedProfileService.isUsableUserDocument(user); }
    private String resolveSelectedUserId(String requestedUserId) { return selectedProfile.resolveSelectedUserId(requestedUserId); }
    public Users resolveCurrentUser(String requestedUserId) { return findUser(resolveSelectedUserId(requestedUserId)); }
    private Users findUser(String userId) {
        if (!StringUtils.hasText(userId)) return null;
        Users user = usersRepository.findByUserId(userId).orElse(null);
        return isUsableUserDocument(user) ? user : null;
    }

    public List<DemoUserListItemDto> queryDemoUserListItems(Integer limit, String role) {
        String selectorRole = normalizeDemoSelectorRole(role);
        Map<LocationCoordinatesDto, Boolean> locationChecks = new HashMap<>();
        try (var profiles = usersRepository.findDemoSelectorProfiles()) {
            return profiles
                    .filter(user -> user.getWorkspaceGroupId() == null)
                    .filter(user -> isSelectableDemoUserDocument(user, selectorRole))
                    .limit(resolveDemoUserListLimit(limit))
                    .map(user -> new DemoUserListItemDto(normalizeId(user.getId()), toLocationCoordinatesDto(user.getLocationCoordinates()),
                            "member".equals(selectorRole) && demoLocationRequired(user, locationChecks), safeText(user.getName()),
                            safeText(user.getCity()), safeText(user.getInitials()), resolveDemoUserAvatarUrl(user),
                            safeText(user.getGender()), safeText(user.getStatusText()), count(user.getCompletion()),
                            count(user.getProfileFormVersion()), safeText(user.getStatus()), safeText(user.getProfileStatus()),
                            safeText(user.getDeletedAtIso()))).toList();
        }
    }

    private UserByIdResponseDto buildCurrentPrivilegedPrincipalResponse() {
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        boolean admin = SelectedProfileService.isCurrentRequestAdmin(); boolean operator = SelectedProfileService.isCurrentRequestOperator();
        if (authentication == null || !(authentication.getPrincipal() instanceof FirebasePrincipal principal)
                || (!admin && !operator) || !StringUtils.hasText(principal.getUserId())) return null;
        String name = admin ? ProfileStatusValues.adminDisplayName(principal.getEmail()) : "Operator";
        return response(new UserDto(principal.getUserId(), name, "", ProfileStatusValues.adminInitials(name), "man", null, "", List.of(),
                "public", "", "", admin, operator, buildMenuCounters(null), new UserNotificationPreferencesDto(false), 0, "", "", "lite"), admin, operator);
    }

}
