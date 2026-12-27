import { Injectable, inject } from '@platform/runtime';
import { TRANSPORT_ADAPTERS, HTTP_ADAPTER, LOCAL_ADAPTER } from '../../adapter-loaders';
import { AccountActions, USER_BY_ID_LOAD_CONTEXT_KEY, USER_PROFILE_SAVE_CONTEXT_KEY } from './account-actions';
import { AppLocationService } from './app-location.service';
import type { BootstrapProcessState } from '../platform/bootstrap.service';
import type { UserDto, UserSelectorRole } from '../../../contracts/accounts/user.interface';
import { UserProfileStore } from '../../../../ui/context/stores/profile/user-profile.store';

@Injectable({ providedIn: 'root' })
export class UsersService extends AccountActions {
  protected readonly transportAdapters = inject(TRANSPORT_ADAPTERS);
  private readonly location = inject(AppLocationService);

 protected readonly localUsersService = this.transportAdapters.reference(LOCAL_ADAPTER.USERS);
 private readonly http = this.transportAdapters.reference(HTTP_ADAPTER.USERS);
 private readonly profiles = inject(UserProfileStore);

 async pollUserRealtimeSnapshot(userId: string, cursor: string | null = null, signal?: AbortSignal) {
  return this.userService.queryUserRealtimeLongPoll(userId, cursor, signal);
 }
 private loadedSessionIdentity: string | null = null;
 peekCurrentUser(): UserDto | null {
  return this.loadedSessionIdentity === this.sessionService.identity() ? this.profiles.activeUserProfile() : null;
 }
 peekCachedUserById(userId: string): UserDto | null {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return null;
  return this.profiles.getUserProfile(normalizedUserId)
   ?? (this.localModeEnabled ? this.localUsersService.peekCachedUserById(normalizedUserId) : this.http.peekCachedUserById(normalizedUserId));
 }

 async prepareDemoUserSession(userId: string, onProgress?: (state: BootstrapProcessState) => void): Promise<void> {
  if (this.localModeEnabled) await this.localUsersService.prepareUserSession(userId, onProgress);
 }

 loadAvailableDemoUsers(role: UserSelectorRole = 'member') { return this.resolveRouteService('/auth/demo-users', this.localUsersService, this.http).queryAvailableDemoUsers(role); }

 protected get userService() { return this.resolveRouteService('/auth/me', this.localUsersService, this.http); }
 async loadUserById(userId?: string): Promise<UserDto | null> {
  const session = this.sessionService.identity();
  this.runtimeStore.setStatus(USER_BY_ID_LOAD_CONTEXT_KEY, 'loading');
  try {
   const response = await this.userService.queryUserById(userId);
   if (session !== this.sessionService.identity()) return null;
   if (!response.user) throw new Error('User details not found.');
   this.profiles.setActiveUserProfile(response.user);
   this.loadedSessionIdentity = session;
   this.runtimeStore.setStatus(USER_BY_ID_LOAD_CONTEXT_KEY, 'success');
   return response.user;
  } catch (error) {
   if (session === this.sessionService.identity()) this.runtimeStore.setStatus(USER_BY_ID_LOAD_CONTEXT_KEY, 'error', 'Unable to load user details.');
   throw error;
  }
 }
 async saveUserProfile(user: UserDto): Promise<UserDto | null> {
  const session = this.sessionService.identity();
  this.runtimeStore.setStatus(USER_PROFILE_SAVE_CONTEXT_KEY, 'loading');
  try {
   const account = this.sessionService.currentSession();
   const coordinates = !user.locationCoordinates && account?.kind === 'authenticated'
     ? await this.location.pendingLoginCoordinates(account.profile.id) : null;
   if (session !== this.sessionService.identity()) return null;
   const result = await this.userService.saveUserProfile(coordinates ? { ...user, locationCoordinates: coordinates } : user);
   if (session !== this.sessionService.identity()) return null;
   if (!result) throw new Error('Profile save returned no user.');
   this.profiles.setUserProfile(result);
   this.runtimeStore.setStatus(USER_PROFILE_SAVE_CONTEXT_KEY, 'success');
   return result;
  } catch (error) {
   if (session === this.sessionService.identity()) this.runtimeStore.setStatus(USER_PROFILE_SAVE_CONTEXT_KEY, 'error', 'Unable to save profile.');
   throw error;
  }
 }
 async deleteUser(userId: string): Promise<void> {
  const response = await this.resolveRouteService('/auth/me/delete', this.localUsersService, this.http).deleteUser({ userId: userId.trim() });
  if (!response.submitted) throw new Error(response.message || 'Unable to delete account.');
 }
}
