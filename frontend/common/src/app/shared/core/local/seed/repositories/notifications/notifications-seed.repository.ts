import type { LocalDatabase } from '../../../common/memory.schema';
import { Injectable, inject } from '@platform/runtime';

import { LocalMemoryDb } from '../../../../common/app.db';
import {
  NOTIFICATIONS_TABLE_NAME,
  type NotificationRecord
} from '../../../source/entity/notifications/notification.entity';
import type { NotificationState } from '../../../source/repositories/notifications/notifications.repository';
import { USERS_TABLE_NAME } from '../../../source/entity/accounts/user.entity';
import seedNotifications from '../../data/notifications.json';

export abstract class NotificationSeeder<State extends NotificationState> {
  protected abstract readonly memoryDb: LocalDatabase<State>;
  protected abstract version(userId: string, users: State[typeof USERS_TABLE_NAME]): string;
  protected abstract records(userId: string, users: State[typeof USERS_TABLE_NAME]): NotificationRecord[];

  seedForUser(userId: string): boolean {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) {
      return false;
    }
    const snapshot = this.memoryDb.read();
    const recipient = snapshot[USERS_TABLE_NAME].byId[normalizedUserId];
    if (!recipient) {
      return false;
    }
    const seedMarker = `${this.version(normalizedUserId, snapshot[USERS_TABLE_NAME])}:${normalizedUserId}`;
    if (snapshot[NOTIFICATIONS_TABLE_NAME].seededUserIds.includes(seedMarker)) {
      return false;
    }
    const seedRecords = this.records(normalizedUserId, snapshot[USERS_TABLE_NAME]);
    if (seedRecords.length === 0) {
      return false;
    }

    this.memoryDb.write(state => {
      const table = state[NOTIFICATIONS_TABLE_NAME];
      const byId = { ...table.byId };
      const ids = [...table.ids];
      const recipientIds = [...(table.idsByRecipientUserId[normalizedUserId] ?? [])];
      for (const record of seedRecords) {
        if (byId[record.id]) {
          continue;
        }
        byId[record.id] = this.cloneRecord(record);
        ids.push(record.id);
        recipientIds.push(record.id);
      }
      const normalizedRecipientIds = [...new Set(recipientIds)];
      const unreadCount = normalizedRecipientIds
        .map(id => byId[id])
        .filter(record => record && !record.readAtIso)
        .length;
      const user = state[USERS_TABLE_NAME].byId[normalizedUserId];
      return {
        ...state,
        [NOTIFICATIONS_TABLE_NAME]: {
          ...table,
          byId,
          ids: [...new Set(ids)],
          idsByRecipientUserId: {
            ...table.idsByRecipientUserId,
            [normalizedUserId]: normalizedRecipientIds
          },
          mutedByUserId: {
            ...table.mutedByUserId,
            [normalizedUserId]: table.mutedByUserId[normalizedUserId] === true
          },
          seededUserIds: [...new Set([...table.seededUserIds, seedMarker])]
        },
        [USERS_TABLE_NAME]: {
          ...state[USERS_TABLE_NAME],
          byId: {
            ...state[USERS_TABLE_NAME].byId,
            [normalizedUserId]: {
              ...user,
              notificationPreferences: {
                ...user.notificationPreferences,
                muted: table.mutedByUserId[normalizedUserId] === true
              },
              activities: {
                ...user.activities,
                notifications: unreadCount
              }
            }
          }
        }
      };
    });
    return true;
  }

  private cloneRecord(record: NotificationRecord): NotificationRecord {
    return {
      ...record,
      payload: record.payload ? { ...record.payload } : null
    };
  }
}

@Injectable({ providedIn: 'root' })
export class SeedNotificationsRepository extends NotificationSeeder<ReturnType<LocalMemoryDb['read']>> {
  protected readonly memoryDb = inject(LocalMemoryDb);

  protected version(): string {
    return 'template-notifications-v1';
  }

  protected records(userId: string): NotificationRecord[] {
    return (seedNotifications as NotificationRecord[]).filter(record => record.recipientUserId === userId);
  }
}
