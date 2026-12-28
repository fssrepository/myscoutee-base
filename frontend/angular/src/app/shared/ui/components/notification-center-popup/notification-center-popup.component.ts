import { listDayLabel } from '@common/app/shared/ui/converters/list-day-label';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import {
  type ListQuery,
  DialogStore,
  type AppMenuItem,
  type AppMenuItemSelectEvent,
  type AppMenuTrigger,
  PopupComponent,
  type PopupMenuSelectEvent,
  type PopupModel,
  SmartListComponent,
  type SmartListConfig,
  type SmartListLoadPage,
  type SmartListPollDeltaSnapshot,
  SingleRowComponent,
  type SingleRowData
} from '@fssrepository/myscoutee-components';
import { Router } from '@angular/router';
import { environment } from '@common/environments/environment';
import { backendUnavailable } from '@common/app/shared/core/common/backend-connectivity';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import {
  ChangeDetectionStrategy,
  Component,
  Pipe,
  type PipeTransform,
  InjectionToken,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject
} from '@angular/core';
import { from } from 'rxjs';

import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import type {
  NotificationBucket,
  NotificationDto,
  NotificationListFilters,
  NotificationSyncRequestDto
} from '@common/app/shared/core/contracts/notifications/notification.interface';

import {
  type NotificationSingleRowConverter,
  notificationSingleRowConverter
} from '@common/app/shared/ui/converters/notification/notification-single-row.converter';
import { NotificationCenterStore } from '@common/app/shared/ui/context/stores/notification/notification-center.store';

interface NotificationRowMenuContext extends Record<string, unknown> {
  notification: NotificationDto;
}

export type NotificationHeaderMenuContext =
  | { action: 'set-bucket'; bucket: NotificationBucket }
  | { action: 'toggle-muted' }
  | { action: 'set-workspace'; workspace: string };

export interface NotificationActions {
  readonly converter: NotificationSingleRowConverter;
  unreadLabelKey(count: number): string;
  toolbarControls(): PopupModel<NotificationHeaderMenuContext>['toolbarControls'];
  open(notification: NotificationDto, actionId: string, markRead: () => Promise<void>): Promise<void>;
}

export const NOTIFICATION_ACTIONS = new InjectionToken<NotificationActions>('Notification actions');

@Pipe({ name: 'notificationDisplay', standalone: true })
class NotificationDisplayPipe implements PipeTransform {
  private readonly i18n = inject(I18nService);
  private readonly converter = inject(NOTIFICATION_ACTIONS, { optional: true })?.converter ?? notificationSingleRowConverter;

  transform(notification: NotificationDto, pending: ReadonlySet<string>, _languageRevision: number): {
    row: SingleRowData<NotificationDto>;
    context: NotificationRowMenuContext;
  } {
    return {
      row: this.converter.convert(notification, {
        progressRing: pending.has(notification.id.trim()),
        translate: (key, fallback) => this.i18n.translate(key, fallback)
      }),
      context: { notification }
    };
  }
}

@Component({
  selector: 'app-notification-center-popup',
  standalone: true,
  imports: [
    NotificationDisplayPipe,
    PopupComponent,
    SmartListComponent,
    SingleRowComponent
  ],
  templateUrl: './notification-center-popup.component.html',
  styleUrl: './notification-center-popup.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class NotificationCenterPopupComponent implements OnDestroy {
  private readonly router = inject(Router);
  @ViewChild('notificationsSmartList')
  private notificationsSmartList?: SmartListComponent<NotificationDto, NotificationListFilters>;

  protected readonly store = inject(NotificationCenterStore);
  private readonly runtimeStore = inject(AppRuntimeStore);
  private readonly preferenceUnavailable = computed(() => !this.runtimeStore.isDataSourceAvailable()
    || (environment.activitiesDataSource === 'http' && backendUnavailable()));
  private readonly dialogStore = inject(DialogStore);
  private readonly i18n = inject(I18nService);
  protected readonly languageRevision = this.i18n.revision;
  private readonly explanationGuide = inject(ExplanationGuideService);
  private readonly actions = inject(NOTIFICATION_ACTIONS, { optional: true });
  private readonly converter = this.actions?.converter ?? notificationSingleRowConverter;
  private unregisterExplanationContext: (() => void) | null = null;

  constructor() {
    effect(() => {
      if (this.store.isOpen()) {
        this.unregisterExplanationContext ??= this.explanationGuide.registerContext('notifications');
      } else {
        this.unregisterExplanationContext?.();
        this.unregisterExplanationContext = null;
      }
    });
  }

  ngOnDestroy(): void {
    this.unregisterExplanationContext?.();
    this.unregisterExplanationContext = null;
  }

  protected readonly query = computed<Partial<ListQuery<NotificationListFilters>>>(() => ({
    page: 0,
    pageSize: 20,
    sort: 'createdAt',
    direction: 'desc',
    filters: { bucket: this.store.bucket(), workspace: this.store.workspace() }
  }));

  private readonly bucketMenuItems = computed<
    readonly AppMenuItem<string, NotificationHeaderMenuContext>[]
  >(() => {
    const bucket = this.store.bucket();
    const unreadCount = this.store.unreadCount();
    return (['new', 'all'] as const).map(value => ({
      id: `notification-bucket:${value}`,
      kind: 'radio',
      label: value === 'new' ? "new" : "all",
      icon: value === 'new' ? 'fiber_new' : 'notifications',
      palette: value === 'new' ? 'rose' : 'violet',
      surface: 'tinted',
      active: bucket === value,
      checked: bucket === value,
      showCheck: true,
      counter: value === 'new' && unreadCount > 0
        ? { value: unreadCount, max: 99 }
        : null,
      counterTone: value === 'new' ? 'alert' : 'default',
      ariaLabel: value === 'new'
        ? this.unreadLabel(unreadCount)
        : "notifications.filter.all.label",
      context: { action: 'set-bucket', bucket: value }
    }));
  });

  protected readonly smartListConfig: SmartListConfig<
    NotificationDto,
    NotificationListFilters
  > = {
    pageSize: 20,
    defaultView: 'list',
    defaultSort: 'createdAt',
    defaultDirection: 'desc',
    defaultFilters: { bucket: 'new' },
    emptyLabel: "notifications.empty.title",
    emptyDescription: "notifications.empty.description",
    showStickyHeader: true,
    listLayout: 'card-grid',
    desktopColumns: 1,
    snapMode: 'mandatory',
    scrollPaddingTop: '2.6rem',
    pollIntervalMs: () => this.store.pollIntervalMs(),
    pollDelta: {
      revision: item => item.revision,
      position: item => item.createdAtIso,
      load: (query, snapshot, context) => from(this.store.sync(
        this.notificationSyncRequest(query.filters?.bucket, query.pageSize, snapshot),
        context?.signal
      ))
    },
    headerProgress: {
      enabled: true,
      placement: 'inline',
      tone: 'accent'
    },
    cacheable: {
      identity: item => item.id
    },
    sortable: {
      sortKey: item => [
        -this.notificationDateMs(item.createdAtIso),
        item.id
      ]
    },
    groupBy: item => listDayLabel(item.createdAtIso),
    showFirstGroupMarker: true,
    trackBy: (_index, item) => item.id
  };

  private notificationSyncRequest(
    bucket: NotificationBucket | undefined,
    pageSize: number,
    snapshot: SmartListPollDeltaSnapshot
  ): NotificationSyncRequestDto {
    return {
      bucket: bucket === 'new' ? 'new' as const : 'all' as const,
      workspace: this.store.workspace(),
      limit: Math.max(1, Math.trunc(Number(pageSize) || 20)),
      knownItems: snapshot.knownItems.map(item => ({
        id: item.id,
        revision: Math.max(1, Math.trunc(Number(item.revision) || 1))
      })),
      loadedTail: snapshot.loadedTail
        ? {
            id: snapshot.loadedTail.id,
            createdAtIso: `${snapshot.loadedTail.position}`
          }
        : null
    };
  }

  protected readonly loadPage: SmartListLoadPage<
    NotificationDto,
    NotificationListFilters
  > = (query, context) => from(this.store.queryPage(query, context?.signal));

  protected readonly popupModel = computed<PopupModel<NotificationHeaderMenuContext>>(() => {
    this.languageRevision();
    const muted = this.store.muted();
    const unreadCount = this.store.unreadCount();
    return {
      title: "notifications",
      subtitle: unreadCount === 1 ? "notifications.badge.single" : this.i18n.translateParams('notifications.unread.count', { count: unreadCount }),
      ariaLabel: "notifications",
      closeAriaLabel: "notifications.close.aria",
      size: 'wide',
      height: 'full',
      bodyLayout: 'fill',
      headerTone: 'accent',
      headerPalette: 'violet',
      toolbarMobileAlign: 'end',
      toolbarControls: this.actions?.toolbarControls(),
      headerControls: [
        {
          kind: 'menu',
          id: 'notification-bucket',
          trigger: this.bucketMenuTrigger(),
          items: this.bucketMenuItems(),
          panelAlign: 'end'
        },
        {
          kind: 'menu',
          id: 'notification-attention-preference',
          menuKind: 'inline',
          closeOnSelect: false,
          items: [
            {
              id: 'notification-attention-toggle',
              kind: 'toggle',
              icon: muted ? 'notifications_off' : 'notifications_active',
              disabled: this.preferenceUnavailable() || this.store.permissionActionPending(),
              progress: { state: this.store.permissionBusy() ? 'loading' : null },
              layout: 'icon',
              palette: muted ? 'slate' : 'violet',
              active: muted,
              checked: muted,
              closeOnSelect: false,
              ariaLabel: muted ? "notifications.alerts.unmute.aria" : "notifications.alerts.mute.aria",
              context: { action: 'toggle-muted' }
            }
          ]
        }
      ],
      onClose: () => this.store.close(),
      onMenuSelect: event => this.onHeaderMenuSelect(event)
    };
  });

  private notificationDateMs(value: string): number {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
  }

  protected onRowMenuSelect(event: AppMenuItemSelectEvent<string, unknown>): void {
    const context = event.context as NotificationRowMenuContext | undefined;
    const notification = context?.notification;
    const actionId = event.id;
    if (!notification) {
      return;
    }
    event.sourceEvent.preventDefault();
    event.sourceEvent.stopPropagation();
    if (actionId === 'markNotificationRead') {
      if (notification.readAtIso || this.store.isMarkReadPending(notification.id)) {
        return;
      }
      void this.markRead(notification);
      return;
    }
    if (actionId === this.converter.targetActionId(notification)) {
      void this.openNotificationTarget(notification, actionId);
    }
  }

  private unreadLabel(count: number): string {
    return this.i18n.translateParams(this.actions?.unreadLabelKey(count) ?? 'notifications.unread.count', { count });
  }

  private async openNotificationTarget(notification: NotificationDto, actionId: string): Promise<void> {
    if (this.actions) {
      return this.actions.open(notification, actionId, () => this.markRead(notification));
    }
    if (actionId === 'openNotificationChatRequests' || actionId === 'openNotificationChats') {
      this.store.close();
      const queryParams = actionId === 'openNotificationChatRequests'
        ? { page: 'chat', chatRequests: 'incoming' } : { page: 'chat' };
      await this.router.navigate(['/home'], { queryParams });
      await this.markRead(notification);
      return;
    }
    const path = actionId === 'openNotificationRoleTarget' ? this.converter.roleTargetPath(notification) : null;
    const chatId = notification.sourceType === 'chat' ? notification.payload?.['chatId'] : null;
    if (chatId) {
      this.store.close();
      await this.router.navigate(['/home'], { queryParams: { page: 'chat', chatId } });
    } else if (path) {
      this.store.close();
      await this.router.navigateByUrl(path);
    }
  }

  private onHeaderMenuSelect(
    event: PopupMenuSelectEvent<NotificationHeaderMenuContext>
  ): void {
    if (event.itemSelect.context?.action === 'set-workspace') {
      this.store.workspace.set(event.itemSelect.context.workspace);
      return;
    }
    if (event.itemSelect.context?.action === 'set-bucket') {
      const bucket = event.itemSelect.context.bucket;
      if (bucket !== this.store.bucket()) {
        this.store.setBucket(bucket);
      }
      return;
    }
    if (
      event.itemSelect.id !== 'notification-attention-toggle'
      || event.itemSelect.context?.action !== 'toggle-muted'
    ) {
      return;
    }
    event.itemSelect.sourceEvent.preventDefault();
    event.itemSelect.sourceEvent.stopPropagation();
    if (this.preferenceUnavailable()) return;
    this.confirmMutedChange(!this.store.muted());
  }

  private bucketMenuTrigger(): AppMenuTrigger {
    const bucket = this.store.bucket();
    const unreadCount = this.store.unreadCount();
    return {
      label: bucket === 'new' ? "new" : "all",
      icon: bucket === 'new' ? 'fiber_new' : 'notifications',
      palette: bucket === 'new' ? 'rose' : 'violet',
      layout: 'pill',
      counter: bucket === 'new' && unreadCount > 0
        ? { value: unreadCount, max: 99 }
        : null,
      ariaLabel: bucket === 'new'
        ? this.unreadLabel(unreadCount)
        : "notifications.filter.all.label"
    };
  }

  private confirmMutedChange(muted: boolean): void {
    if (!this.store.activeUserId() || this.store.permissionActionPending()) return;
    this.dialogStore.open({
      title: muted ? "confirmation.mute.notification.alerts" : "confirmation.unmute.notification.alerts",
      message: muted
        ? "notifications.alerts.mute.description"
        : "notifications.alerts.unmute.description",
      confirmLabel: muted ? "notifications.alerts.mute.action" : "notifications.alerts.unmute.action",
      busyConfirmLabel: muted ? 'Muting...' : 'Unmuting...',
      confirmTone: muted ? 'warning' : 'accent',
      confirmPalette: muted ? 'warning' : 'violet',
      onConfirm: async () => {
        await this.store.setMuted(muted);
      }
    });
  }

  private async markRead(notification: NotificationDto): Promise<void> {
    try {
      const updated = await this.store.markRead(notification.id);
      if (this.store.bucket() === 'new') {
        this.notificationsSmartList?.removeVisibleItemByIdentity(notification.id, {
          totalDelta: -1
        });
        return;
      }
      this.notificationsSmartList?.patchVisibleItem(
        item => item.id === notification.id,
        () => updated
      );
    } catch (error) {
      this.dialogStore.openInfo(
        error instanceof Error && error.message.trim()
          ? error.message
          : 'Unable to mark this notification as read.',
        {
          title: "notifications.update.error.title",
          confirmTone: 'danger'
        }
      );
    }
  }
}
