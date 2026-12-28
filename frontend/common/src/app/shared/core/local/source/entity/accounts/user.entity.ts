import type { LocalIntegrationTokenRecord } from '../integrations/integration.entity';
import type { IntegrationAccessMode } from '../../../../contracts/integrations/integration.interface';
import { APP_INDEXED_DB_KEYS } from '../../../../common/storage-scope';
import type { UserDto } from '../../../../contracts/accounts/user.interface';
import type { DeviceRegistrationRecord } from './device-registration.entity';

export const USERS_TABLE_NAME = APP_INDEXED_DB_KEYS.users;
export interface UserRecord extends UserDto {
  blockedUserIds?: string[];
  integrationTokens?: LocalIntegrationTokenRecord[];
  integrationAccess?: {
    revision: number;
    mcp: IntegrationAccessMode;
    clients: Record<string, IntegrationAccessMode>;
  };
  devices?: DeviceRegistrationRecord[];
  status?: string;
}

type BlockProfile = Pick<UserRecord, 'id' | 'blockedUserIds'>;

export function personalBlockBetween(a: BlockProfile, b: BlockProfile): boolean {
  return !!(a.blockedUserIds?.includes(b.id) || b.blockedUserIds?.includes(a.id));
}

export interface UsersRecordCollection<T extends UserRecord = UserRecord> {
  byId: Record<string, T>;
  ids: string[];
}

export type UsersMemorySchema<T extends UserRecord = UserRecord> = Record<typeof USERS_TABLE_NAME, UsersRecordCollection<T>>;
