import { ChangeDetectionStrategy, Component, inject, Input, ViewChild } from '@angular/core';
import { defer } from 'rxjs';
import {
  DialogStore, ImageCardComponent, PopupComponent, SmartListComponent,
  type AppMenuItemSelectEvent, type ImageCardData, type PopupModel, type SmartListConfig, type SmartListLoadPage
} from '@fssrepository/myscoutee-components';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import type { ContactChatAccessState } from '@common/app/shared/ui/context/stores/chat/contact-chat-access.store';
import { inviteCandidateCard } from '@common/app/shared/ui/converters/profile/invite-candidate-card';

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
    defer(async () => {
      const page = await this.access.blockedPage(query, context?.signal);
      return {
        ...page,
        items: page.items.map((peer): ImageCardData => ({
          ...inviteCandidateCard(peer, peer.city ?? '', []),
          menu: { items: [{ id: 'unblock', label: 'contact.chat.unblock', icon: 'lock_open',
            palette: 'green', surface: 'tinted', context: peer }] }
        }))
      };
    });

  protected onMenuSelect(event: AppMenuItemSelectEvent<string, unknown>): void {
    const peer = event.context as { id: string; name?: string };
    if (event.id !== 'unblock' || !peer?.id || this.access.busy()) return;
    const actor = this.access.accountUserId();
    this.dialogs.open({
      title: 'contact.chat.unblock', message: peer.name ?? '', confirmLabel: 'contact.chat.unblock',
      cancelLabel: 'cancel', confirmPalette: 'green', failureMessage: 'contact.chat.error',
      onConfirm: async () => {
        if (actor !== this.access.accountUserId() || this.access.busy()) return;
        await this.access.change(undefined, peer.id, 'unblock');
        if (actor === this.access.accountUserId()) this.list?.removeVisibleItemByIdentity(peer.id);
      }
    });
  }
}
