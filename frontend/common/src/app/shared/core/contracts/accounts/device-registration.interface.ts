export const DEVICE_REGISTRATIONS_ROUTE = '/activities/chats/devices';

export interface DeviceRegistrationDto {
  userId: string;
  deviceId: string;
  platform: 'web-pwa' | 'web-browser' | 'android-native' | 'huawei-native' | 'ios-native';
  firebaseToken?: string;
  huaweiToken?: string;
  notificationsEnabled: boolean;
}

export type DeviceRegistrationRemovalDto = Pick<DeviceRegistrationDto, 'userId' | 'deviceId' | 'firebaseToken' | 'huaweiToken'>;
