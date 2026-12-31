import { Injectable, computed, effect, inject, signal, untracked, type Signal } from '@platform/runtime';
import type { AppMenuItemSelectEvent, DialogStore, ImageCardData, ListQuery, PageResult, PopupAction } from '@fssrepository/myscoutee-components';
import { ActivityChatSingleRowConverter, type ChatChannelRow, type IncomingChatRow } from '../../../converters/chat/activity-chat-single-row.converter';
import { inviteCandidateCard } from '../../../converters/profile/invite-candidate-card';
import { ACTIVE_PROFILE } from '../../../../core/base/application-services';
import { ContactsService } from '../../../../core/base/services/accounts/contacts.service';
import type { ChatTransport } from '../../../../core/base/services/chat/chats.service';
import type { ChatDTO, ChatHeaderSyncResponseDTO } from '../../../../core/contracts/chat/chat.interface';
import { contactBucket, type ContactChatAccess, type ContactChatAccessAction, type ContactChatAccessSnapshot } from '../../../../core/contracts/accounts/contact.interface';

export abstract class ContactChatAccessState {
  protected abstract readonly service: Pick<ContactsService, 'loadChatAccess' | 'changeChatAccess' | 'blockedPage'>;
  abstract readonly accountUserId: Signal<string>;
  abstract readonly pendingCount: Signal<number>;
  abstract readonly blockedCount: Signal<number>;
  protected abstract readonly notificationCount: Signal<number>;
  protected abstract applyCounters(snapshot: ContactChatAccessSnapshot, actor: string): void;

  private readonly recordsRef = signal<ContactChatAccess[]>([]);
  readonly records = this.recordsRef.asReadonly();
  readonly incoming = computed(() => {
    const actor = this.accountUserId();
    const records = this.records();
    return actor && actor === this.actor
      ? records.filter(row => row.requestedBy === row.contact.userId && contactBucket(row, actor) === 'requests')
      : [];
  });
  readonly blockedOpen = signal(false);
  readonly blockedControl = computed<PopupAction>(() => ({
    id: 'chat-blocked', label: 'contact.chat.blocked', icon: 'block',
    palette: 'red', counter: this.blockedCount() || null
  }));
  readonly requestsOpen = signal(false);
  readonly incomingControl = computed<PopupAction>(() => ({
    id: 'chat-requests', label: 'contact.chat.requests', icon: 'pending_actions',
    palette: 'violet', counter: this.pendingCount() || null
  }));
  readonly busy = signal(false);
  readonly error = signal(false);
  private actor = '';
  private generation = 0;
  private loadedKey = '';
  private loading: Promise<void> | null = null;

  constructor() {
    effect(() => {
      const actor = this.accountUserId();
      untracked(() => this.ensureActor(actor));
    });
  }

  protected get snapshotKey(): string {
    return `${this.accountUserId()}:${this.pendingCount()}:${this.blockedCount()}:${this.notificationCount()}`;
  }

  async blockedPage(query: ListQuery, signal?: AbortSignal) {
    const actor = this.accountUserId();
    if (!actor) return { items: [], total: 0 };
    const page = await this.service.blockedPage(query, signal);
    signal?.throwIfAborted();
    return actor === this.accountUserId() ? page : { items: [], total: 0 };
  }

  async blockedCardsPage(query: ListQuery, signal?: AbortSignal): Promise<PageResult<ImageCardData>> {
    const page = await this.blockedPage(query, signal);
    return {
      ...page,
      items: page.items.map((peer): ImageCardData => ({
        ...inviteCandidateCard(peer, peer.city ?? '', []),
        menu: { items: [{ id: 'unblock', label: 'contact.chat.unblock', icon: 'lock_open',
          palette: 'green', surface: 'tinted', context: peer }] }
      }))
    };
  }

  confirmUnblock(id: string, context: unknown, dialogs: DialogStore, remove: (id: string) => void): void {
    const peer = context as { id: string; name?: string };
    if (id !== 'unblock' || !peer?.id || this.busy()) return;
    const actor = this.accountUserId();
    dialogs.open({
      title: 'contact.chat.unblock', message: peer.name ?? '', confirmLabel: 'contact.chat.unblock',
      cancelLabel: 'cancel', confirmPalette: 'green', failureMessage: 'contact.chat.error',
      onConfirm: async () => {
        if (actor !== this.accountUserId() || this.busy()) return;
        await this.change(undefined, peer.id, 'unblock');
        if (actor === this.accountUserId()) remove(peer.id);
      }
    });
  }

  async refreshRequests(count: number, refresh: () => Promise<void>, approved: () => void): Promise<void> {
    const pending = this.incoming();
    if (count === pending.length) return;
    await refresh();
    if (!pending.length || count !== this.pendingCount() || !this.requestsOpen()) return;
    // Remote decisions supply the permission state without the room DTO.
    const ids = new Set(pending.map(row => row.id));
    if (this.records().some(row => row.status === 'approved' && ids.has(row.id))) {
      approved();
    }
  }

  async incomingPage(query: Pick<ListQuery, 'page' | 'pageSize' | 'cursor'>, signal?: AbortSignal): Promise<PageResult<IncomingChatRow>> {
    signal?.throwIfAborted();
    const actor = this.accountUserId();
    await this.ensureLoaded();
    signal?.throwIfAborted();
    if (actor !== this.accountUserId()) return { items: [], total: 0 };
    const records = this.incoming();
    const start = query.cursor ? Number(query.cursor) : query.page * query.pageSize;
    const end = start + query.pageSize;
    return {
      items: records.slice(start, end).map(request => ActivityChatSingleRowConverter.incoming(request)),
      total: records.length,
      nextCursor: end < records.length ? String(end) : null
    };
  }

  confirmChannelAction(
    event: AppMenuItemSelectEvent<string, unknown>, dialogs: DialogStore, chats: Pick<ChatTransport, 'leaveChat'>,
    remove: (row: ChatChannelRow, counters?: Pick<ChatHeaderSyncResponseDTO, 'chats' | 'chatCounters'>) => void,
    refresh: () => void
  ): void {
    const row = (event.context as { card?: ChatChannelRow } | undefined)?.card;
    const actor = this.accountUserId();
    if (!row || !actor || this.busy()) return;
    if (event.id === 'leaveResource' && row.menuActions?.includes('leaveResource')) {
      dialogs.open({
        title: row.subtitle || row.title, message: 'confirmation.leave.chat',
        confirmLabel: 'leave.resource', cancelLabel: 'cancel',
        confirmPalette: 'red', failureMessage: 'contact.chat.error',
        onConfirm: async () => {
          if (actor !== this.accountUserId() || this.busy()) return;
          const counters = await chats.leaveChat(row.id);
          if (actor === this.accountUserId()) remove(row, counters);
        }
      });
      return;
    }
    const peer = row.blockTarget;
    if (event.id !== 'blockUser' || !peer || peer.id === actor) return;
    dialogs.open({
      title: peer.name, message: peer.inviter ? 'contact.chat.block.inviter.message' : 'contact.chat.block.message',
      confirmLabel: 'contact.chat.block', cancelLabel: 'cancel',
      confirmPalette: 'red', failureMessage: 'contact.chat.error',
      onConfirm: async () => {
        if (actor !== this.accountUserId() || this.busy()) return;
        await this.change(undefined, peer.id, 'block');
        if (actor !== this.accountUserId()) return;
        if (peer.inviter) refresh();
        else remove(row);
      }
    });
  }

  confirmDecision(event: AppMenuItemSelectEvent<string, unknown>, dialogs: DialogStore,
                  remove: (identity: string, chat?: ChatDTO) => void): void {
    const row = (event.context as { card?: IncomingChatRow } | undefined)?.card;
    const action = event.id === 'accept' ? 'approve' : event.id === 'remove' ? 'reject' : null;
    if (!row?.request || !action || this.busy()) return;
    const actor = this.accountUserId();
    const request = row.request;
    dialogs.open({
      title: `contact.chat.${action}.question`, message: `contact.chat.${action}.message`,
      confirmLabel: event.id === 'accept' ? 'accept' : 'reject', cancelLabel: 'cancel',
      confirmPalette: action === 'approve' ? 'green' : 'red', failureMessage: 'contact.chat.error',
      onConfirm: async () => {
        if (actor !== this.accountUserId() || this.busy()) return;
        const pending = this.incoming().find(item => item.id === request.id);
        if (!pending || request.version !== pending.version) return;
        const chat = await this.change(request, request.contact.userId, action);
        if (actor === this.accountUserId() && this.requestsOpen()) remove(row.smartListKey, chat);
      }
    });
  }

  ensureLoaded(): Promise<void> {
    this.ensureActor(this.accountUserId());
    if (this.loading) return this.loading;
    if (this.loadedKey === this.snapshotKey) return Promise.resolve();
    return this.load();
  }

  load(): Promise<void> {
    const actor = this.accountUserId();
    this.ensureActor(actor);
    if (!actor || this.busy()) return Promise.resolve();
    if (this.loading) return this.loading;
    const generation = ++this.generation;
    const key = this.snapshotKey;
    this.error.set(false);
    const request = this.service.loadChatAccess().then(snapshot => {
      if (actor !== this.accountUserId() || generation !== this.generation) return;
      if (key !== this.snapshotKey) {
        this.loading = null;
        return this.ensureLoaded();
      }
      return this.apply(snapshot, actor);
    }).catch(error => {
      if (actor === this.accountUserId() && generation === this.generation) this.error.set(true);
      throw error;
    }).finally(() => { if (this.loading === request) this.loading = null; });
    this.loading = request;
    return request;
  }

  async change(contact: ContactChatAccess | undefined, peerId: string, action: ContactChatAccessAction, message?: string): Promise<ChatDTO | undefined> {
    const actor = this.accountUserId();
    this.ensureActor(actor);
    if (!actor || this.busy()) return;
    this.invalidateRead();
    const generation = this.generation;
    this.busy.set(true);
    this.error.set(false);
    try {
      const details = contact?.groupChatId ? { groupChatId: contact.groupChatId } : message ? { message } : undefined;
      const snapshot = await this.service.changeChatAccess(peerId, action, contact?.version, details);
      if (actor !== this.accountUserId() || generation !== this.generation) return;
      this.apply(snapshot, actor);
      return snapshot.chat;
    } finally {
      if (actor === this.accountUserId() && generation === this.generation) this.busy.set(false);
    }
  }

  protected invalidateRead(): void {
    if (!this.busy()) this.generation++;
    this.loading = null;
    this.loadedKey = '';
  }

  protected ensureActor(actor: string): void {
    if (actor === this.actor) return;
    if (this.actor) {
      this.requestsOpen.set(false);
      this.blockedOpen.set(false);
    }
    this.actor = actor;
    this.busy.set(false);
    this.invalidateRead();
    this.recordsRef.set([]);
    this.error.set(false);
  }

  private apply(snapshot: ContactChatAccessSnapshot, actor: string): void {
    this.recordsRef.set(snapshot.records);
    this.applyCounters(snapshot, actor);
    this.loadedKey = this.snapshotKey;
  }
}

@Injectable({ providedIn: 'root' })
export class ContactChatAccessStore extends ContactChatAccessState {
  protected readonly service = inject(ContactsService);
  private readonly user = inject(ACTIVE_PROFILE);
  readonly accountUserId = this.user.activeUserId;
  readonly blockedCount = computed(() => this.user.activeUserProfile()?.activities.blockedCount ?? 0);
  readonly pendingCount = computed(() => this.user.activeUserProfile()?.activities.contactRequestsPending ?? 0);
  protected readonly notificationCount = computed(() => this.user.activeUserProfile()?.activities.notifications ?? 0);

  protected applyCounters(snapshot: ContactChatAccessSnapshot, actor: string): void {
    this.user.patchUserActivityCounters(actor, { contactRequestsPending: snapshot.pendingCount, blockedCount: snapshot.blockedCount });
  }
}
