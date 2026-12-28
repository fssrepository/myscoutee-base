import { Injectable, inject } from '@platform/runtime';
import type { ListQuery, PageResult } from '@fssrepository/myscoutee-components';
import type { BlockedContact, ChatRequestDetails, ContactChatAccessAction, ContactChatAccessSnapshot } from '../../../../contracts/accounts/contact.interface';
import { AppUtils } from '../../../../base/app-utils';
import { SessionService } from '../../../../base/services/accounts/session.service';
import { LocalChatsRepository } from '../../repositories/chat/chats.repository';
import { LocalContactsRepository } from '../../repositories/accounts/contacts.repository';
import { LocalUsersRepository } from '../../repositories/accounts/users.repository';
import { LocalRouteDelayService } from '../platform/route-delay.service';

export abstract class LocalChatAccess extends LocalRouteDelayService {
  protected static readonly CONTACTS_ROUTE = '/navigator/contacts';
  protected readonly sessionService = inject(SessionService);
  protected abstract readonly chatsRepository: Pick<LocalChatsRepository, 'setPersonalBlock'>;
  protected abstract readonly contactsRepository: Pick<LocalContactsRepository,
    'queryChatAccess' | 'queryContactRecordsByUser' | 'changeChatAccess' | 'flushToIndexedDb'>;
  protected abstract readonly usersRepository: Pick<LocalUsersRepository, 'queryUserById'>;

  async blockedPage(query: ListQuery, signal?: AbortSignal): Promise<PageResult<BlockedContact>> {
    const actor = this.sessionService.activeUserId();
    await this.waitForRouteDelay(LocalChatAccess.CONTACTS_ROUTE, signal);
    signal?.throwIfAborted();
    if (!actor || actor !== this.sessionService.activeUserId()) return { items: [], total: 0 };
    const ids = this.usersRepository.queryUserById(actor)?.blockedUserIds ?? [];
    const start = query.cursor ? Number(query.cursor) : query.page * query.pageSize;
    const end = start + query.pageSize;
    const items = ids.slice(start, end).map(id => {
      const peer = this.usersRepository.queryUserById(id);
      return peer ? { id, name: peer.name, initials: peer.initials, city: peer.city,
        avatarUrl: AppUtils.firstImageUrl(peer.images) } : { id };
    });
    return { items, total: ids.length, nextCursor: end < ids.length ? String(end) : null };
  }

  async loadChatAccess(): Promise<ContactChatAccessSnapshot> {
    const actor = this.sessionService.activeUserId();
    await this.waitForRouteDelay(LocalChatAccess.CONTACTS_ROUTE);
    if (!actor || actor !== this.sessionService.activeUserId()) throw new Error('Contact session changed.');
    return this.chatAccessSnapshot(actor);
  }

  async changeChatAccess(userId: string, action: ContactChatAccessAction, version?: number, details?: ChatRequestDetails): Promise<ContactChatAccessSnapshot> {
    const actor = this.sessionService.activeUserId();
    return this.withRouteDelay(LocalChatAccess.CONTACTS_ROUTE, async (): Promise<ContactChatAccessSnapshot> => {
      if (!actor || actor !== this.sessionService.activeUserId()) throw new Error('Contact session changed.');
      const decision = action === 'block' || action === 'unblock'
        ? this.chatsRepository.setPersonalBlock(actor, userId.trim(), action === 'block')
        : this.contactsRepository.changeChatAccess(actor, userId, action, version, details);
      await this.contactsRepository.flushToIndexedDb();
      return { ...this.chatAccessSnapshot(actor), chat: decision?.chat };
    });
  }

  private chatAccessSnapshot(actor: string): ContactChatAccessSnapshot {
    const user = this.usersRepository.queryUserById(actor);
    return { records: this.contactsRepository.queryChatAccess(actor),
      blockedCount: user?.blockedUserIds?.length ?? 0,
      contacts: this.contactsRepository.queryContactRecordsByUser(actor),
      pendingCount: user?.activities.contactRequestsPending ?? 0 };
  }
}

@Injectable({ providedIn: 'root' })
export class LocalContactsService extends LocalChatAccess {
  protected readonly chatsRepository = inject(LocalChatsRepository);
  protected readonly contactsRepository = inject(LocalContactsRepository);
  protected readonly usersRepository = inject(LocalUsersRepository);
}
