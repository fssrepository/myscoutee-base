import { Injectable, inject } from '@platform/runtime';
import type { ListQuery, PageResult } from '@fssrepository/myscoutee-components';
import type { BlockedContact, ChatRequestDetails, ContactChatAccessAction, ContactChatAccessSnapshot } from '../../../contracts/accounts/contact.interface';
import type { HttpContactsService } from '../../../http/services/accounts/contacts.service';
import { ROUTE_ADAPTERS } from '../../application-services';
import { BaseRouteModeService } from '../platform/base-route-mode.service';

export abstract class ContactChatAccessTransport extends BaseRouteModeService {
  protected abstract get contactsService(): Pick<HttpContactsService, 'loadChatAccess' | 'changeChatAccess' | 'blockedPage'>;

  blockedPage(query: ListQuery, signal?: AbortSignal): Promise<PageResult<BlockedContact>> {
    return this.contactsService.blockedPage(query, signal);
  }

  loadChatAccess(): Promise<ContactChatAccessSnapshot> {
    return this.contactsService.loadChatAccess();
  }

  changeChatAccess(userId: string, action: ContactChatAccessAction, version?: number, details?: ChatRequestDetails): Promise<ContactChatAccessSnapshot> {
    return this.contactsService.changeChatAccess(userId, action, version, details);
  }
}

@Injectable({ providedIn: 'root' })
export class ContactsService extends ContactChatAccessTransport {
  private readonly adapters = inject(ROUTE_ADAPTERS);
  private readonly local = this.adapters.reference('LocalContactsService');
  private readonly http = this.adapters.reference('HttpContactsService');

  protected get contactsService() {
    return this.resolveRouteService('/navigator/contacts', this.local, this.http);
  }
}
