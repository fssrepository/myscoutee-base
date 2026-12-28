import type * as AppConstants from '../../common/constants';

export interface LocationCoordinates {
  latitude: number;
  longitude: number;
}

export interface AccountAuthProfileDto {
  id: string;
  name: string;
  email: string;
  initials: string;
  imageUrl?: string;
}

export type FirebaseAuthProvider='google'|'facebook'|'email';

export type FirebaseEmailAuthMode='sign-in'|'create';

export interface FirebaseAuthRequestDto {
  provider: FirebaseAuthProvider;
  emailMode?: FirebaseEmailAuthMode;
  email?: string;
  password?: string;
}

export interface UserSessionLoginRequestDto {
  attemptId: string;
  provider?: string;
  email?: string;
  password?: string;
}

export interface AccountSessionDto {
  sessionId: string;
  accessToken: string;
  expiresAt: string;
  profile: AccountAuthProfileDto;
}

export interface UserSessionLoginResponseDto {
  session?: AccountSessionDto | null;
  accepted: boolean;
  existingSession: boolean;
  outcome: 'ACCEPTED'|'BLOCKED_LIMIT'|string;
  activeSessionCount: number;
  /** -1 means the concurrent-session limit is disabled. */
  maxActiveSessions: number;
  message?: string|null;
}


export interface EntryConsentStateDto {
  version: string;
  accepted: boolean;
  acceptedAtIso: string;
}

export interface EntryConsentAuditRecordDto {
  tsIso: string;
  action: 'accepted'|'rejected';
  version: string;
  source: 'entry';
  userAgent: string;
}

export interface UserNotificationPreferencesDto {
  muted?: boolean;
}

export interface UserSupportCaseCountersDto {
  pending?: number;
  warned?: number;
  picked?: number;
  solved?: number;
  blocked?: number;
  all?: number;
}

export interface UserNotificationDeviceDto {
  deviceId: string;
  notificationsEnabled: boolean;
}

export interface UserLocationEligibilityResponseDto {
  eligible: boolean;
  partitionKey?: string|null;
  message?: string|null;
  securityGateEnabled?: boolean;
  locationRequired?: boolean;
}

export type UserSelectorRole='member'|'operator'|'admin';

export interface UserLogoutRequestDto {
  userId: string;
}

export interface UserDeleteRequestDto {
  userId: string;
}

export interface UserSubmitActionResponseDto {
  submitted: boolean;
  message?: string|null;
}

export type InterfaceMode = 'lite' | 'advanced';

export class AccountProfile {
  interfaceMode?: InterfaceMode;
  id='';

  name='';

  city='';

  completion=0;

  headline='';

  about='';

  initials='';

  gender: AppConstants.UserGender='man';

  profileFormVersion?: number;

  locationCoordinates?: LocationCoordinates;

  partitionKey?: string;

  images?: string[];


  profileStatus: AppConstants.ProfileStatus='public';

  previousProfileStatus?: AppConstants.ProfileStatus|null;

  deletedAtIso?: string|null;

  admin?: boolean;

  operator?: boolean;

  notificationPreferences?: UserNotificationPreferencesDto;

  notificationDevices?: UserNotificationDeviceDto[];
}

export class UserDto extends AccountProfile {
  workspaceGroupId?: string | null;
  activities: UserMenuCountersDto = {};
}
export interface UserMenuCountersDto { chats?: number; contactRequestsPending?: number; blockedCount?: number; notifications?: number; chat?: UserChatCountersDto; }
export interface UserRealtimeLongPollResponseDto {
 userId: string;
 profileStatus?: UserDto['profileStatus'] | null;
 locationCoordinates?: LocationCoordinates | null;
 notificationDevices?: UserDto['notificationDevices'];
 counters: UserMenuCountersDto;
 cursor: string | null;
 serverTsIso: string;
}
export interface UserChatCountersDto { all?: number; contacts?: number; appSupport?: number; supportCases?: UserSupportCaseCountersDto; }
export interface UserByIdQueryResponse<Profile extends AccountProfile = UserDto, Counters extends UserMenuCountersDto = UserMenuCountersDto> {
  user: Profile | null;
  counterOverrides?: Counters | null;
}
export interface UserSelectorListItemDto { id: string; name: string; initials: string; city: string; gender: AppConstants.UserGender; avatarUrl?: string; locationCoordinates?: LocationCoordinates|null; locationRequired?: boolean; profileFormVersion?: number; status?: string; deletedAtIso?: string|null; }

export interface UserService<
  Profile extends AccountProfile = UserDto,
  Result extends UserByIdQueryResponse<Profile> = UserByIdQueryResponse<Profile>,
  Selection extends UserSelectorListItemDto = UserSelectorListItemDto
> {
 logoutUser(request: UserLogoutRequestDto, signal?: AbortSignal, requestTimeoutMs?: number): Promise<UserSubmitActionResponseDto>;
 queryAvailableDemoUsers(role?: UserSelectorRole): Promise<Selection[]>;
 queryUserById(userId?: string, requestTimeoutMs?: number): Promise<Result>;
 checkLocationEligibility(coordinates?: LocationCoordinates | null): Promise<UserLocationEligibilityResponseDto>;
 saveUserProfile(user: Profile, requestTimeoutMs?: number): Promise<Profile | null>;
 deleteUser(request: UserDeleteRequestDto, signal?: AbortSignal, requestTimeoutMs?: number): Promise<UserSubmitActionResponseDto>;
}
