import { Injectable, computed, inject } from '@platform/runtime';
import { LocalMemoryDb } from '../../../../common/app.db';
import { hasOperatorRole } from '../../../../common/user-role';
import { USERS_TABLE_NAME, type UserRecord, type UsersMemorySchema } from '../../entity/accounts/user.entity';
import type { UserSelectorRole, UserDto } from '../../../../contracts/accounts/user.interface';
import { LocalUsersMapper } from '../../mappers/accounts/user.mapper';
import type { AppMemorySchema, LocalDatabase } from '../../../common/memory.schema';

export abstract class UsersRepository<RecordType extends UserRecord, Profile extends UserDto, State extends UsersMemorySchema<RecordType>> {
  protected abstract readonly memoryDb: LocalDatabase<State>;
  protected abstract readonly mapper: { toDto(record: RecordType): Profile };
  readonly usersTable = computed(() => this.memoryDb.read()[USERS_TABLE_NAME]);

  readonly demoUsers = computed(() => this.queryAvailableDemoUsers());

  // Only integration operations own these fields. A profile edit can be older
  // than the last token rotation or revocation.
  protected integrationFields(previous: RecordType | undefined, user: RecordType) {
    const { integrationTokens, integrationAccess } = previous ?? user;
    return { integrationTokens, integrationAccess };
  }

  async whenReady(): Promise<void> {
    await this.memoryDb.whenReady();
  }

  async flushToIndexedDb(): Promise<void> {
    await this.memoryDb.flushToIndexedDb();
  }

  queryAvailableDemoUsers(selectorRole: UserSelectorRole = 'member'): RecordType[] {
    return this.queryUserRecordsFromTable(USERS_TABLE_NAME)
      .filter(user => this.matchesSelectorRole(user, selectorRole))
      .sort((left, right) => this.compareSelectableDemoUsers(left, right));
  }

  protected matchesSelectorRole(user: RecordType, selectorRole: UserSelectorRole): boolean {
    const adminUser = this.isDemoAdmin(user);
    const operatorUser = hasOperatorRole(user);
    if (selectorRole === 'admin') {
      return adminUser;
    }
    if (selectorRole === 'operator') {
      return operatorUser;
    }
    return !adminUser && !operatorUser;
  }

  protected isDemoAdmin(user: RecordType): boolean {
    return user.admin === true;
  }

  private compareSelectableDemoUsers(left: RecordType, right: RecordType): number {
    const leftId = this.selectorText(left.id);
    const rightId = this.selectorText(right.id);
    const leftName = this.selectorText(left.name) || leftId;
    const rightName = this.selectorText(right.name) || rightId;
    const nameDelta = leftName.localeCompare(rightName, 'en', { sensitivity: 'base' });
    return nameDelta || leftId.localeCompare(rightId, 'en', { sensitivity: 'base' });
  }

  private selectorText(value: string | null | undefined): string {
    return `${value ?? ''}`.trim();
  }

  queryAllUsers(): Profile[] {
    return this.queryUsersFromTable(USERS_TABLE_NAME);
  }

  queryUserById(userId: string): RecordType | null {
    const user = this.memoryDb.read()[USERS_TABLE_NAME].byId[userId];
    if (!user) {
      return null;
    }
    return user;
  }

  private queryUsersFromTable(tableName: typeof USERS_TABLE_NAME): Profile[] {
    return this.queryUserRecordsFromTable(tableName)
      .map(user => this.mapper.toDto(user));
  }

  protected queryUserRecordsFromTable(tableName: typeof USERS_TABLE_NAME): RecordType[] {
    const users = this.memoryDb.read()[tableName];
    return users.ids
      .map(id => users.byId[id])
      .filter((user): user is RecordType => Boolean(user));
  }
}

@Injectable({ providedIn: 'root' })
export class LocalUsersRepository extends UsersRepository<UserRecord, UserDto, AppMemorySchema> {
  protected readonly memoryDb = inject(LocalMemoryDb);
  protected readonly mapper = LocalUsersMapper;

 upsertUser(user: UserRecord): UserRecord {
  this.memoryDb.write(state => {
   const table = state[USERS_TABLE_NAME];
   const previous = table.byId[user.id];
   const partitionKey = previous?.partitionKey || user.partitionKey;
   if (partitionKey) user = { ...user, partitionKey };
   return { ...state, [USERS_TABLE_NAME]: {
    byId: { ...table.byId, [user.id]: { ...previous, ...user, ...this.integrationFields(previous, user), blockedUserIds: previous?.blockedUserIds, devices: previous?.devices } },
    ids: previous ? [...table.ids] : [...table.ids, user.id]
   } };
  });
  return this.queryUserById(user.id)!;
 }
}
