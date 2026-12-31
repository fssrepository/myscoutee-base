import { TestBed } from '@platform/testing';
import { HttpClient } from '@platform/http';
import { of } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { HttpContactsService } from '../../../http/services/accounts/contacts.service';
import { LocalContactsService } from '../../../local/source/services/accounts/contacts.service';
import { LocalUsersRepository } from '../../../local/source/repositories/accounts/users.repository';
import { LocalContactsRepository } from '../../../local/source/repositories/accounts/contacts.repository';
import { LocalChatsRepository } from '../../../local/source/repositories/chat/chats.repository';
import { ROUTE_ADAPTERS } from '../../application-services';
import { RouteDelayService } from '../platform/route-delay.service';
import { SessionService } from './session.service';
import { ContactsService } from './contacts.service';

describe('contact access across transports', () => {
  const source = environment.activitiesDataSource;
  const query = { page: 0, pageSize: 1 };

  function setup() {
    environment.activitiesDataSource = 'local';
    const activeUserId = vi.fn(() => 'owner');
    const contacts = {
      queryChatAccess: vi.fn(() => []), queryContactRecordsByUser: vi.fn(() => []),
      changeChatAccess: vi.fn(), flushToIndexedDb: vi.fn()
    };
    const setPersonalBlock = vi.fn();
    const users = new Map<string, unknown>([
      ['owner', { blockedUserIds: ['known', 'missing'], activities: { contactRequestsPending: 1 } }],
      ['known', { name: 'Peer', images: [] }]
    ]);
    const get = vi.fn().mockReturnValue(of({ items: [], total: 0 }));
    TestBed.configureTestingModule({ providers: [
      { provide: LocalChatsRepository, useValue: { setPersonalBlock } },
      { provide: LocalUsersRepository, useValue: { queryUserById: (id: string) => users.get(id) } },
      { provide: LocalContactsRepository, useValue: contacts },
      { provide: SessionService, useValue: { activeUserId } },
      { provide: RouteDelayService, useValue: { waitForRouteDelay: vi.fn() } },
      { provide: HttpClient, useValue: { get } },
      { provide: ROUTE_ADAPTERS, useValue: { reference: (name: string) =>
        name === 'LocalContactsService' ? TestBed.inject(LocalContactsService) : TestBed.inject(HttpContactsService) } }
    ] });
    return { service: TestBed.inject(ContactsService), contacts, activeUserId, setPersonalBlock, users, get };
  }

  afterEach(() => {
    environment.activitiesDataSource = source;
    TestBed.resetTestingModule();
  });

  it('resolves only the requested page, retaining unresolved peers and clearing a missing owner', async () => {
    const { service, users } = setup();
    expect(await service.blockedPage(query)).toMatchObject({ items: [{ id: 'known', name: 'Peer' }], total: 2, nextCursor: '1' });
    expect(await service.blockedPage({ ...query, cursor: '1' }, new AbortController().signal))
      .toEqual({ items: [{ id: 'missing' }], total: 2, nextCursor: null });
    expect(await service.loadChatAccess()).toMatchObject({ pendingCount: 1, blockedCount: 2 });
    users.clear();
    expect(await service.blockedPage(query)).toMatchObject({ items: [], total: 0 });
    expect(await service.loadChatAccess()).toMatchObject({ pendingCount: 0, blockedCount: 0 });
  });

  it.each(['', 'owner'])('drops requests when the starting identity "%s" is missing or changes', async actor => {
    const { service, activeUserId, contacts } = setup();
    activeUserId.mockReturnValue('other');
    activeUserId.mockReturnValueOnce(actor);
    expect(await service.blockedPage(query)).toEqual({ items: [], total: 0 });
    activeUserId.mockReturnValueOnce(actor);
    await expect(service.loadChatAccess()).rejects.toThrow('session changed');
    activeUserId.mockReturnValueOnce(actor);
    await expect(service.changeChatAccess('peer', 'approve')).rejects.toThrow('session changed');
    expect(contacts.flushToIndexedDb).not.toHaveBeenCalled();
  });

  it('routes blocks to chat and approvals to contacts, returning the saved conversation', async () => {
    const { service, contacts, setPersonalBlock } = setup();
    await service.changeChatAccess(' peer ', 'block');
    await service.changeChatAccess(' peer ', 'unblock');
    expect(setPersonalBlock.mock.calls).toEqual([['owner', 'peer', true], ['owner', 'peer', false]]);
    contacts.changeChatAccess.mockReturnValue({ chat: { id: 'room' } });
    expect(await service.changeChatAccess('peer', 'approve', 2, { groupChatId: 'room' })).toMatchObject({ chat: { id: 'room' } });
    expect(contacts.changeChatAccess).toHaveBeenCalledExactlyOnceWith('owner', 'peer', 'approve', 2, { groupChatId: 'room' });
    expect(contacts.flushToIndexedDb).toHaveBeenCalledTimes(3);
  });

  it('passes the supplied cursor or the offset to a single blocked page request', async () => {
    const { service, get } = setup();
    environment.activitiesDataSource = 'http';
    await service.blockedPage({ page: 2, pageSize: 5 });
    await service.blockedPage({ ...query, cursor: 'next' });
    expect(get.mock.calls.map(([url, { params }]) => [url, params.get('limit'), params.get('cursor')])).toEqual([
      [expect.stringMatching(/contacts\/blocked$/), '5', '10'],
      [expect.stringMatching(/contacts\/blocked$/), '1', 'next']
    ]);
  });
});
