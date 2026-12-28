import { ChangeDetectionStrategy, Component, effect, inject, Input, EventEmitter, Output, untracked, ViewChild } from '@angular/core';
import { defer } from 'rxjs';
import type { ChatDTO } from '@common/app/shared/core/contracts/chat/chat.interface';
import {
  DialogStore, PopupComponent, SingleRowComponent, SmartListComponent,
  type AppMenuItemSelectEvent, type PopupModel, type SmartListConfig, type SmartListLoadPage
} from '@fssrepository/myscoutee-components';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import type { ContactChatAccessState } from '@common/app/shared/ui/context/stores/chat/contact-chat-access.store';
import { listDayLabel } from '@common/app/shared/ui/converters/list-day-label';
import type { IncomingChatRow } from '@common/app/shared/ui/converters/chat/activity-chat-single-row.converter';

@Component({
  selector: 'app-chat-requests-popup',
  standalone: true,
  imports: [PopupComponent, SmartListComponent, SingleRowComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './chat-requests-popup.component.html'
})
export class ChatRequestsPopupComponent {
  @Input({ required: true }) access!: ContactChatAccessState;
  @Output() readonly invitationDecision = new EventEmitter<{ eventId: string; title: string; accept: boolean }>();
  @Output() readonly approved = new EventEmitter<ChatDTO | undefined>();
  @ViewChild(SmartListComponent) private list?: SmartListComponent<IncomingChatRow>;
  private readonly runtime = inject(AppRuntimeStore);
  private readonly dialogs = inject(DialogStore);

  protected readonly model: PopupModel = {
    title: 'contact.chat.requests', size: 'wide', height: 'full', bodyLayout: 'fill', headerTone: 'accent',
    onClose: () => this.access.requestsOpen.set(false)
  };

  protected readonly config: SmartListConfig<IncomingChatRow> = {
    pageSize: 20, defaultView: 'list', emptyLabel: 'contact.chat.requests.empty',
    trackBy: (_index, row) => row.smartListKey,
    groupBy: row => listDayLabel(row.dateIso),
    headerProgress: { enabled: true, state: () => this.runtime.isDataSourceAvailable() ? 'active' : 'inactive' }
  };

  protected readonly loadPage: SmartListLoadPage<IncomingChatRow> = (query, context) =>
    defer(() => this.access.incomingPage(query, context?.signal));

  constructor() {
    effect(() => {
      const count = this.access.pendingCount();
      untracked(() => void this.refreshRequests(count).catch(() => undefined));
    });
  }

  private async refreshRequests(count: number): Promise<void> {
    const pending = this.access.incoming();
    if (!this.list || count === pending.length) return;
    await this.list.refreshVisibleItems();
    if (!pending.length || count !== this.access.pendingCount() || !this.access.requestsOpen()) return;
    // Remote decisions supply the permission state without the room DTO.
    const ids = new Set(pending.map(row => row.id));
    if (this.access.records().some(row => row.status === 'approved' && ids.has(row.id))) {
      this.approved.emit();
    }
  }

  protected onMenuSelect(event: AppMenuItemSelectEvent<string, unknown>): void {
    const request = (event.context as { card?: IncomingChatRow } | undefined)?.card?.request;
    if (request?.eventId) {
      if (event.id === 'accept' || event.id === 'remove') {
        this.invitationDecision.emit({ eventId: request.eventId, title: request.message ?? '', accept: event.id === 'accept' });
      }
      return;
    }
    this.access.confirmDecision(event, this.dialogs, (id, chat) => {
      this.list?.removeVisibleItemByIdentity(id);
      if (chat) this.approved.emit(chat);
    });
  }
}
