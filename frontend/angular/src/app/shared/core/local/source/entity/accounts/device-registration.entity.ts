import type { DeviceRegistrationDto } from '../../../../contracts/accounts/device-registration.interface';

export interface DeviceRegistrationRecord {
  deviceId: string;
  platform: DeviceRegistrationDto['platform'];
  notificationsEnabled: boolean;
  registeredAtIso: string;
  lastSeenAtIso: string;
}
