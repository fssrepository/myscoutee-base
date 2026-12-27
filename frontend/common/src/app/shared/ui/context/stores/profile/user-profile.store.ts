import { Injectable, computed, signal, type Signal } from '@platform/runtime';
import type { UserDto } from '../../../../core/contracts/accounts/user.interface';
import { hasOperatorRole } from '../../../../core/common/user-role';

export abstract class ProfileState<Profile extends UserDto> {
  protected abstract readonly copyProfile: (user: Profile) => Profile;
  abstract readonly activeUserIsAdmin: Signal<boolean>;

  protected readonly _userProfilesByUserId=signal<Record<string,Profile>>({});

  protected readonly _activeUserId=signal<string>('');

  readonly userProfilesByUserId=this._userProfilesByUserId.asReadonly();

  readonly activeUserId=this._activeUserId.asReadonly();

  readonly activeUserProfile=computed(() => {
    const normalizedUserId=this._activeUserId().trim();
    if(!normalizedUserId) {
      return null;
    }
    const user=this._userProfilesByUserId()[normalizedUserId];
    return user? this.copyProfile(user):null;
  });

  readonly activeNotificationDevices=computed(() => this.activeUserProfile()?.notificationDevices??[]);

  applyUserRealtimeNotificationDevices(userId: string,devices: Profile['notificationDevices']): void {
    if(!devices) return;
    const current=this._userProfilesByUserId()[userId];
    if(!current) return;
    if(JSON.stringify(current.notificationDevices)===JSON.stringify(devices)) return;
    this._userProfilesByUserId.update(state => ({
      ...state,[userId]: {
        ...current,notificationDevices: devices.map(device => ({ ...device }))
      }
    }));
  }

  readonly activeUserIsOperator=computed(() =>
    hasOperatorRole(this.activeUserProfile())
  );

  readonly activeUserLocationMissing=computed(() => {
    const user=this.activeUserProfile();
    if(!user||this.activeUserIsAdmin()||this.activeUserIsOperator()) return false;
    return !Number.isFinite(user.locationCoordinates?.latitude)
      ||!Number.isFinite(user.locationCoordinates?.longitude);
  });

  getActiveUserId(): string {
    return this._activeUserId();
  }

  setActiveUserId(userId: string): void {
    const normalizedUserId=userId.trim();
    this._activeUserId.set(normalizedUserId);
  }

  getUserProfile(userId: string): Profile|null {
    const normalizedUserId=userId.trim();
    if(!normalizedUserId) {
      return null;
    }
    const user=this._userProfilesByUserId()[normalizedUserId];
    return user? this.copyProfile(user):null;
  }

  setUserProfile(user: Profile): void {
    const normalizedUserId=user.id.trim();
    if(!normalizedUserId) {
      return;
    }
    this._userProfilesByUserId.update(state => ({
      ...state,
      [normalizedUserId]: this.copyProfile({
        ...user,
        id: normalizedUserId
      })
    }));
  }
}

@Injectable({ providedIn: 'root' })
export class UserProfileStore extends ProfileState<UserDto> {
  protected readonly copyProfile = (user: UserDto): UserDto => structuredClone(user);
  readonly activeUserIsAdmin=computed(() => this.activeUserProfile()?.admin===true);
  patchUserActivityCounters(userId: string, patch: Partial<UserDto['activities']>): UserDto | null {
    const user = this.getUserProfile(userId);
    if (!user) return null;
    this.setUserProfile({ ...user, activities: { ...user.activities, ...patch } });
    return this.getUserProfile(userId);
  }
  patchUserNotificationPreferences(userId: string, muted: boolean): UserDto | null {
    const user = this.getUserProfile(userId);
    if (!user) return null;
    this.setUserProfile({ ...user, notificationPreferences: { ...user.notificationPreferences, muted } });
    return this.getUserProfile(userId);
  }
  setActiveUserProfile(user: UserDto): void { this.setUserProfile(user); this.setActiveUserId(user.id); }
}
