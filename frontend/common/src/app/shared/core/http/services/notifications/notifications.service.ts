import { configuredApiBaseUrl } from '../../../../../../environments/api-base-url';
import { requestWithAbort } from '../../request-lifecycle';
import { HttpClient, HttpParams } from '@platform/http';
import { Injectable, inject } from '@platform/runtime';

import { environment } from '../../../../../../environments/environment';
import type {
  NotificationCategory,
  NotificationDto,
  NotificationListFilters,
  NotificationPageResponseDto,
  NotificationPageResultDto,
  NotificationPreferencesRequestDto,
  NotificationPreferencesResponseDto,
  NotificationReadResponseDto,
  NotificationService,
  NotificationSyncRequestDto,
  NotificationSyncResponseDto
} from '../../../contracts/notifications/notification.interface';
import type { ListQuery } from '@fssrepository/myscoutee-components';
import { RouteDelayService } from '../../../base/services/platform/route-delay.service';

@Injectable({
  providedIn: 'root'
})
export class HttpNotificationsService implements NotificationService {
  private static readonly ROUTE = '/notifications';

  private readonly http = inject(HttpClient);
  private readonly routeDelay = inject(RouteDelayService);
  private readonly apiBaseUrl = configuredApiBaseUrl(environment.apiBaseUrl);

  async queryPage(
    userId: string,
    query: ListQuery<NotificationListFilters>,
    signal?: AbortSignal
  ): Promise<NotificationPageResultDto> {
    const bucket = query.filters?.bucket === 'new' ? 'new' : 'all';
    let params = new HttpParams()
      .set('workspace', query.filters?.workspace ?? 'all')
      .set('bucket', bucket)
      .set('limit', `${Math.max(1, Math.min(100, Math.trunc(Number(query.pageSize) || 20)))}`);
    const normalizedUserId = userId.trim();
    if (normalizedUserId) {
      params = params.set('userId', normalizedUserId);
    }
    const cursor = `${query.cursor ?? ''}`.trim();
    if (cursor) {
      params = params.set('cursor', cursor);
    }
    const response = await this.routeDelay.withRequestTimeout(
      HttpNotificationsService.ROUTE,
      requestWithAbort(
        this.http.get<Partial<NotificationPageResponseDto> | null>(
          `${this.apiBaseUrl}${HttpNotificationsService.ROUTE}`,
          { params }
        ),
        signal
      ),
      'Notification request timed out.'
    );
    const records = (Array.isArray(response?.records) ? response.records : [])
      .map(record => this.normalizeNotification(record))
      .filter((record): record is NotificationDto => Boolean(record));
    return {
      items: records,
      total: this.nonNegativeInteger(response?.total, records.length),
      nextCursor: `${response?.nextCursor ?? ''}`.trim() || null,
      context: {
        unreadCount: this.nonNegativeInteger(response?.unreadCount),
        muted: response?.muted === true
      }
    };
  }

  async markRead(
    userId: string,
    notificationId: string,
    signal?: AbortSignal
  ): Promise<NotificationReadResponseDto> {
    const normalizedNotificationId = notificationId.trim();
    if (!normalizedNotificationId) {
      throw new Error('Notification could not be marked as read.');
    }
    let params = new HttpParams();
    if (userId.trim()) {
      params = params.set('userId', userId.trim());
    }
    const response = await this.routeDelay.withRequestTimeout(
      HttpNotificationsService.ROUTE,
      requestWithAbort(
        this.http.post<Partial<NotificationReadResponseDto> | null>(
          `${this.apiBaseUrl}${HttpNotificationsService.ROUTE}/${encodeURIComponent(normalizedNotificationId)}/read`,
          {},
          { params }
        ),
        signal
      ),
      'Notification update timed out.'
    );
    const notification = this.normalizeNotification(response?.notification);
    if (!notification) {
      throw new Error('Notification update returned an invalid response.');
    }
    return {
      notification,
      communityActivityDelta: response?.communityActivityDelta,
      unreadCount: this.nonNegativeInteger(response?.unreadCount)
    };
  }

  async sync(
    userId: string,
    request: NotificationSyncRequestDto,
    signal?: AbortSignal
  ): Promise<NotificationSyncResponseDto> {
    let params = new HttpParams();
    if (userId.trim()) {
      params = params.set('userId', userId.trim());
    }
    const response = await this.routeDelay.withRequestTimeout(
      HttpNotificationsService.ROUTE,
      requestWithAbort(
        this.http.post<Partial<NotificationSyncResponseDto> | null>(
          `${this.apiBaseUrl}${HttpNotificationsService.ROUTE}/sync`,
          {
            workspace: request.workspace ?? 'all',
            bucket: request.bucket === 'new' ? 'new' : 'all',
            limit: Math.max(1, Math.min(100, Math.trunc(Number(request.limit) || 20))),
            knownItems: request.knownItems.map(item => ({
              id: `${item.id}`.trim(),
              revision: Math.max(1, Math.trunc(Number(item.revision) || 1))
            })),
            loadedTail: request.loadedTail
              ? {
                  id: `${request.loadedTail.id}`.trim(),
                  createdAtIso: `${request.loadedTail.createdAtIso}`.trim()
                }
              : null
          },
          { params }
        ),
        signal
      ),
      'Notification sync timed out.'
    );
    const upserts = (Array.isArray(response?.upserts) ? response.upserts : [])
      .map(record => this.normalizeNotification(record))
      .filter((record): record is NotificationDto => Boolean(record));
    return {
      upserts,
      removedIds: (Array.isArray(response?.removedIds) ? response.removedIds : [])
        .map(id => `${id}`.trim())
        .filter(Boolean),
      total: this.nonNegativeInteger(response?.total),
      unreadCount: this.nonNegativeInteger(response?.unreadCount),
      muted: response?.muted === true
    };
  }

  async updatePreferences(
    userId: string,
    request: NotificationPreferencesRequestDto,
    signal?: AbortSignal
  ): Promise<NotificationPreferencesResponseDto> {
    let params = new HttpParams();
    if (userId.trim()) {
      params = params.set('userId', userId.trim());
    }
    const response = await this.routeDelay.withRequestTimeout(
      HttpNotificationsService.ROUTE,
      requestWithAbort(
        this.http.put<Partial<NotificationPreferencesResponseDto> | null>(
          `${this.apiBaseUrl}${HttpNotificationsService.ROUTE}/preferences`,
          { muted: request.muted === true },
          { params }
        ),
        signal
      ),
      'Notification preference update timed out.'
    );
    return { muted: response?.muted === true };
  }

  private normalizeNotification(
    value: Partial<NotificationDto> | null | undefined
  ): NotificationDto | null {
    const id = `${value?.id ?? ''}`.trim();
    const recipientUserId = `${value?.recipientUserId ?? ''}`.trim();
    const title = `${value?.title ?? ''}`.trim();
    const message = `${value?.message ?? ''}`.trim();
    const createdAtIso = `${value?.createdAtIso ?? ''}`.trim();
    if (!id || !recipientUserId || !title || !message || !createdAtIso) {
      return null;
    }
    const payload = value?.payload && typeof value.payload === 'object'
      ? Object.fromEntries(
          Object.entries(value.payload)
            .map(([key, item]) => [key, `${item ?? ''}`])
        )
      : null;
    return {
      id,
      recipientUserId,
      kind: `${value?.kind ?? ''}`.trim() || 'notification',
      category: this.normalizeCategory(value?.category),
      title,
      message,
      createdAtIso,
      readAtIso: `${value?.readAtIso ?? ''}`.trim() || null,
      senderUserId: `${value?.senderUserId ?? ''}`.trim() || null,
      senderName: `${value?.senderName ?? ''}`.trim() || null,
      senderAvatarUrl: `${value?.senderAvatarUrl ?? ''}`.trim() || null,
      actionPath: `${value?.actionPath ?? ''}`.trim() || null,
      sourceType: `${value?.sourceType ?? ''}`.trim() || null,
      sourceId: `${value?.sourceId ?? ''}`.trim() || null,
      payload,
      occurrenceCount: Math.max(1, Math.trunc(Number(value?.occurrenceCount ?? 1)) || 1),
      revision: Math.max(1, Math.trunc(Number(value?.revision ?? 1)) || 1)
    };
  }

  private normalizeCategory(value: unknown): NotificationCategory {
    const normalized = `${value ?? ''}`.trim();
    switch (normalized) {
      case 'user':
      case 'chat':
      case 'event':
      case 'event-admin':
      case 'asset':
      case 'app-admin':
      case 'scheduled':
        return normalized;
      default:
        return 'app-admin';
    }
  }

  private nonNegativeInteger(value: unknown, fallback = 0): number {
    const parsed = Number(value);
    return Number.isFinite(parsed)
      ? Math.max(0, Math.trunc(parsed))
      : Math.max(0, Math.trunc(Number(fallback) || 0));
  }
}
