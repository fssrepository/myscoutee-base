import { ChangeDetectionStrategy, Component, inject, Input, ViewChild } from '@angular/core';
import { defer } from 'rxjs';
import {
  DialogStore, ImageCardComponent, PopupComponent, SmartListComponent,
  type AppMenuItemSelectEvent, type ImageCardData, type PopupModel, type SmartListConfig, type SmartListLoadPage
} from '@fssrepository/myscoutee-components';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import type { ContactChatAccessState } from '@common/app/shared/ui/context/stores/chat/contact-chat-access.store';

@Component({
  selector: 'app-blocked-contacts-popup',
  standalone: true,
  imports: [PopupComponent, SmartListComponent, ImageCardComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './blocked-contacts-popup.component.html'
})
export class BlockedContactsPopupComponent {
  @Input({ required: true }) access!: ContactChatAccessState;
  @ViewChild(SmartListComponent) private list?: SmartListComponent<ImageCardData>;
  private readonly runtime = inject(AppRuntimeStore);
  private readonly dialogs = inject(DialogStore);

  protected readonly model: PopupModel = {
    title: 'contact.chat.blocked', size: 'wide', height: 'full', bodyLayout: 'fill', headerTone: 'accent',
    onClose: () => this.access.blockedOpen.set(false)
  };

  protected readonly config: SmartListConfig<ImageCardData> = {
    pageSize: 16, defaultView: 'list', emptyLabel: 'contact.chat.blocked.empty',
    listLayout: 'card-grid', desktopColumns: 4, mobileColumns: 2, showStickyHeader: false,
    trackBy: (_index, row) => row.id,
    headerProgress: { enabled: true, state: () => this.runtime.isDataSourceAvailable() ? 'active' : 'inactive' }
  };

  protected readonly loadPage: SmartListLoadPage<ImageCardData> = (query, context) =>
    defer(() => this.access.blockedCardsPage(query, context?.signal));

  protected onMenuSelect(event: AppMenuItemSelectEvent<string, unknown>): void {
    this.access.confirmUnblock(event.id, event.context, this.dialogs, id => this.list?.removeVisibleItemByIdentity(id));
  }
}
