import { describe, expect, it } from 'vitest';
import { UserDto } from '../../../../core/contracts/accounts/user.interface';
import { UserProfileStore } from './user-profile.store';

function member(id: string): UserDto {
  return {
    ...new UserDto(), id, images: ['portrait'],
    activities: { chats: 3, notifications: 1, chat: { contacts: 2 } }
  };
}

describe('Active account and saved profiles', () => {
  it('does not create partial profiles from empty selections or patches arriving before hydration', () => {
    const profiles = new UserProfileStore();
    profiles.setUserProfile(member('  '));
    profiles.setActiveUserId(' guest ');
    expect(profiles.getActiveUserId()).toBe('guest');
    expect(profiles.activeUserProfile()).toBeNull();
    expect(profiles.getUserProfile('  ')).toBeNull();
    expect(profiles.getUserProfile('guest')).toBeNull();
    expect(profiles.patchUserActivityCounters('guest', { notifications: 3 })).toBeNull();
    expect(profiles.patchUserNotificationPreferences('guest', true)).toBeNull();
    profiles.applyUserRealtimeNotificationDevices('guest', [{ deviceId: 'phone', notificationsEnabled: true }]);
    expect(profiles.userProfilesByUserId()).toEqual({});
    expect(profiles.activeNotificationDevices()).toEqual([]);
    expect(profiles.activeUserLocationMissing()).toBe(false);
    expect(profiles.activeUserIsOperator()).toBe(false);
    profiles.setUserProfile(member(' guest '));
    expect(profiles.activeUserProfile()?.id).toBe('guest');
    profiles.setActiveUserId('');
    expect(profiles.activeUserProfile()).toBeNull();
    expect(profiles.activeUserLocationMissing()).toBe(false);
  });

  it('takes independent profile snapshots and merges counter and mute updates only into the addressed account', () => {
    const profiles = new UserProfileStore();
    const alice = member(' alice ');
    profiles.setActiveUserProfile(alice);
    alice.images?.push('pending upload');
    alice.activities.notifications = 9;
    expect(profiles.activeUserProfile()).toMatchObject({
      id: 'alice', images: ['portrait'], activities: { notifications: 1 }
    });
    profiles.setActiveUserProfile(member('bob'));
    const updated = profiles.patchUserActivityCounters(' alice ', { notifications: 5 })!;
    expect(updated.activities).toEqual({ chats: 3, notifications: 5, chat: { contacts: 2 } });
    updated.activities.chat!.contacts = 8;
    const muted = profiles.patchUserNotificationPreferences('alice', true)!;
    expect(muted.notificationPreferences?.muted).toBe(true);
    muted.notificationPreferences!.muted = false;
    expect(profiles.activeUserProfile()).toEqual(member('bob'));
    profiles.setActiveUserId('alice');
    expect(profiles.activeUserProfile()).toMatchObject({
      activities: { chat: { contacts: 2 }, notifications: 5 }, notificationPreferences: { muted: true }
    });
    expect(profiles.patchUserNotificationPreferences('alice', false)?.notificationPreferences?.muted).toBe(false);
  });

  it('distinguishes a missing realtime device field from an explicit removal and ignores unchanged snapshots', () => {
    const profiles = new UserProfileStore();
    profiles.setActiveUserProfile(member('alice'));
    profiles.setUserProfile(member('bob'));
    const devices = [{ deviceId: 'phone', notificationsEnabled: true }];
    profiles.applyUserRealtimeNotificationDevices('bob', devices);
    expect(profiles.activeNotificationDevices()).toEqual([]);
    profiles.setActiveUserId('bob');
    const snapshot = profiles.activeNotificationDevices();
    devices[0].notificationsEnabled = false;
    expect(snapshot).toEqual([{ deviceId: 'phone', notificationsEnabled: true }]);
    profiles.applyUserRealtimeNotificationDevices('bob', undefined);
    profiles.applyUserRealtimeNotificationDevices('bob', [{ deviceId: 'phone', notificationsEnabled: true }]);
    expect(profiles.activeNotificationDevices()).toBe(snapshot);
    profiles.applyUserRealtimeNotificationDevices('bob', devices);
    expect(profiles.activeNotificationDevices()).toEqual(devices);
    profiles.applyUserRealtimeNotificationDevices('bob', []);
    expect(profiles.activeNotificationDevices()).toEqual([]);
  });

  it('requires finite coordinates for members, including valid zeroes, and exempts both privileged roles', () => {
    const profiles = new UserProfileStore();
    profiles.setActiveUserProfile(member('alice'));
    expect(profiles.activeUserLocationMissing()).toBe(true);
    profiles.setUserProfile({ ...member('alice'), locationCoordinates: { latitude: 0, longitude: NaN } });
    expect(profiles.activeUserLocationMissing()).toBe(true);
    profiles.setUserProfile({ ...member('alice'), locationCoordinates: { latitude: 0, longitude: 0 } });
    expect(profiles.activeUserLocationMissing()).toBe(false);
    profiles.setActiveUserProfile({ ...member('administrator'), admin: true });
    expect(profiles.activeUserIsAdmin()).toBe(true);
    expect(profiles.activeUserIsOperator()).toBe(false);
    expect(profiles.activeUserLocationMissing()).toBe(false);
    profiles.setActiveUserProfile({ ...member('operator'), operator: true });
    expect(profiles.activeUserIsAdmin()).toBe(false);
    expect(profiles.activeUserIsOperator()).toBe(true);
    expect(profiles.activeUserLocationMissing()).toBe(false);
  });
});
