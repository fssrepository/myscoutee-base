import { requestWithAbort } from '../../request-lifecycle';
import { HttpClient, HttpParams } from '@platform/http';
import { Injectable, inject } from '@platform/runtime';
import { configuredApiBaseUrl } from '../../../../../../environments/api-base-url';
import { environment } from '../../../../../../environments/environment';
import type { ListQuery, PageResult } from '@fssrepository/myscoutee-components';
import type { BlockedContact, ChatRequestDetails, ContactChatAccessAction, ContactChatAccessSnapshot } from '../../../contracts/accounts/contact.interface';

@Injectable({ providedIn: 'root' })
export class HttpContactsService {
  protected readonly http = inject(HttpClient);
  protected readonly apiBaseUrl = configuredApiBaseUrl(environment.apiBaseUrl);

  blockedPage(query: ListQuery, signal?: AbortSignal): Promise<PageResult<BlockedContact>> {
    const params = new HttpParams().set('limit', String(query.pageSize))
      .set('cursor', query.cursor ?? String(query.page * query.pageSize));
    return requestWithAbort(this.http.get<PageResult<BlockedContact>>(
      `${this.apiBaseUrl}/navigator/contacts/blocked`, { params }), signal);
  }

  async loadChatAccess(): Promise<ContactChatAccessSnapshot> {
    return (await this.http.get<ContactChatAccessSnapshot>(`${this.apiBaseUrl}/navigator/contacts/chat-access`).toPromise())!;
  }

  async changeChatAccess(userId: string, action: ContactChatAccessAction, version?: number, details?: ChatRequestDetails): Promise<ContactChatAccessSnapshot> {
    return (await this.http.put<ContactChatAccessSnapshot>(`${this.apiBaseUrl}/navigator/contacts/${encodeURIComponent(userId)}/chat-access`, { action, version, ...details }).toPromise())!;
  }
}
