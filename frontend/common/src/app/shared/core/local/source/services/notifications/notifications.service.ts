import { Injectable, inject } from '@platform/runtime';

import type {
  NotificationListFilters,
  NotificationPageResultDto,
  NotificationPreferencesRequestDto,
  NotificationPreferencesResponseDto,
  NotificationReadResponseDto,
  NotificationService,
  NotificationSyncRequestDto,
  NotificationSyncResponseDto
} from '../../../../contracts/notifications/notification.interface';
import type { ListQuery } from '@fssrepository/myscoutee-components';
import { LocalRouteDelayService } from '../platform/route-delay.service';
import { LocalNotificationMapper } from '../../mappers/notifications/notification.mapper';
import { LocalNotificationsRepository } from '../../repositories/notifications/notifications.repository';

export abstract class NotificationRequests extends LocalRouteDelayService implements NotificationService {
  private static readonly ROUTE = '/notifications';
  protected abstract readonly repository: Pick<LocalNotificationsRepository,
    'whenReady' | 'queryPage' | 'markRead' | 'unreadCount' | 'flushToIndexedDb' | 'sync' | 'setMuted'>;

  async queryPage(
    userId: string,
    query: ListQuery<NotificationListFilters>,
    signal?: AbortSignal
  ): Promise<NotificationPageResultDto> {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) {
      return {
        items: [],
        total: 0,
        nextCursor: null,
        context: { unreadCount: 0, muted: false }
      };
    }
    signal?.throwIfAborted();
    const [, response] = await Promise.all([
      this.waitForRouteDelay(NotificationRequests.ROUTE, signal),
      (async (): Promise<NotificationPageResultDto> => {
        await this.repository.whenReady();
        const page = LocalNotificationMapper.toDtoPage(
          this.repository.queryPage(normalizedUserId, query)
        );
        return {
          items: page.records,
          total: page.total,
          nextCursor: page.nextCursor,
          context: {
            unreadCount: page.unreadCount,
            muted: page.muted
          }
        };
      })()
    ]);
    signal?.throwIfAborted();
    return response;
  }

  async markRead(
    userId: string,
    notificationId: string,
    signal?: AbortSignal
  ): Promise<NotificationReadResponseDto> {
    return this.withRouteDelay(NotificationRequests.ROUTE, async (): Promise<NotificationReadResponseDto> => {
      const normalizedUserId = userId.trim();
      const normalizedNotificationId = notificationId.trim();
      if (!normalizedUserId || !normalizedNotificationId) {
        throw new Error('Notification could not be marked as read.');
      }
      await this.repository.whenReady();
      const result = this.readNotification(normalizedUserId, normalizedNotificationId);
      await this.repository.flushToIndexedDb();
      return result;
    }, signal);
  }

  protected readNotification(userId: string, notificationId: string): NotificationReadResponseDto {
    const notification = this.repository.markRead(userId, notificationId);
    if (!notification) {
      throw new Error('Notification was not found.');
    }
    return {
      notification: LocalNotificationMapper.toDto(notification),
      unreadCount: this.repository.unreadCount(userId)
    };
  }

  async sync(
    userId: string,
    request: NotificationSyncRequestDto,
    signal?: AbortSignal
  ): Promise<NotificationSyncResponseDto> {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) {
      return {
        upserts: [],
        removedIds: [],
        total: 0,
        unreadCount: 0,
        muted: false
      };
    }
    signal?.throwIfAborted();
    const [, response] = await Promise.all([
      this.waitForRouteDelay(NotificationRequests.ROUTE, signal),
      (async (): Promise<NotificationSyncResponseDto> => {
        await this.repository.whenReady();
        const result = this.repository.sync(normalizedUserId, request);
        return {
          upserts: LocalNotificationMapper.toDtoList(result.upserts),
          removedIds: result.removedIds,
          total: result.total,
          unreadCount: result.unreadCount,
          muted: result.muted
        };
      })()
    ]);
    signal?.throwIfAborted();
    return response;
  }

  async updatePreferences(
    userId: string,
    request: NotificationPreferencesRequestDto,
    signal?: AbortSignal
  ): Promise<NotificationPreferencesResponseDto> {
    return this.withRouteDelay(NotificationRequests.ROUTE, async (): Promise<NotificationPreferencesResponseDto> => {
      const normalizedUserId = userId.trim();
      if (!normalizedUserId) {
        throw new Error('Notification preferences could not be updated.');
      }
      await this.repository.whenReady();
      const muted = this.repository.setMuted(normalizedUserId, request.muted === true);
      await this.repository.flushToIndexedDb();
      return { muted };
    }, signal);
  }
}

@Injectable({ providedIn: 'root' })
export class LocalNotificationsService extends NotificationRequests {
  protected readonly repository = inject(LocalNotificationsRepository);
}
