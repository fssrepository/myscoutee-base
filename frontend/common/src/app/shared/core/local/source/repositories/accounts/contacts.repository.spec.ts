import { TestBed } from '@platform/testing';
import { LocalMemoryDb } from '../../../../common/app.db';
import { LocalUsersMapper } from '../../mappers/accounts/user.mapper';
import { UserDto } from '../../../../contracts/accounts/user.interface';
import type { AppMemorySchema } from '../../../common/memory.schema';
import { LocalChatsRepository } from '../chat/chats.repository';
import { LocalContactsRepository } from './contacts.repository';

describe('local chat requests without an address book', () => {
  let state: AppMemorySchema;
  let repository: LocalContactsRepository;
  beforeEach(() => {
    const ids = ['alice', 'bob', 'claire'];
    state = {
      users: { ids, byId: Object.fromEntries(ids.map(id => [id, { ...new UserDto(), id, name: id }])) },
      contacts: { chatAccessById: {} },
      chats: { ids: [], byId: {} },
      chatMessages: { ids: [], byId: {}, idsByChatKey: {} },
      notifications: { byId: {}, ids: [], idsByRecipientUserId: {}, mutedByUserId: {}, seededUserIds: [] }
    } as unknown as AppMemorySchema;
    TestBed.configureTestingModule({ providers: [{ provide: LocalMemoryDb, useValue: {
      read: () => state, flushToIndexedDb: vi.fn(),
      write: (update: (value: AppMemorySchema) => AppMemorySchema) => { state = update(state); }
    } }] });
    repository = TestBed.inject(LocalContactsRepository);
  });
  afterEach(() => TestBed.resetTestingModule());

  it('requires two distinct invitees and rebuilds a lost invitation room on approval', () => {
    expect(() => repository.inviteChatMembers('alice', 'room', ['bob', ' bob '])).toThrow('Contact unavailable');
    const invitation = repository.inviteChatMembers('alice', 'room', ['bob', 'claire']);
    const [request] = repository.queryChatAccess('bob');
    state.chats = { ...state.chats, ids: [], byId: {} };
    const approved = repository.changeChatAccess('bob', 'alice', 'approve', request.version, request);
    expect(approved.chat).toMatchObject({ id: invitation.chat.id, memberIds: ['alice', 'bob'] });
  });

  it('includes only unexpired event invitations for the recipient and breaks date ties by ID', async () => {
    const invite = { leftUserId: 'alice', rightUserId: 'bob', requestedBy: 'alice', eventId: 'event',
      requestedAtIso: '2026-02-01', decidedAtIso: null, version: 1, status: 'pending' as const };
    state.contacts.chatAccessById = {
      b: { ...invite, id: 'b' }, a: { ...invite, id: 'a', expiresAtIso: '2999-01-01' },
      c: { ...invite, id: 'c', expiresAtIso: '2000-01-01' },
      d: { ...invite, id: 'd', status: 'rejected' }, e: { ...invite, id: 'e', requestedAtIso: '2026-03-01' }
    };
    expect(repository.queryChatAccess('alice')).toEqual([]);
    expect(repository.queryChatAccess('bob')).toMatchObject([{ id: 'e', eventId: 'event' }, { id: 'a' }, { id: 'b' }]);
    delete state.contacts.chatAccessById;
    expect(repository.queryChatAccess('bob')).toEqual([]);
    await repository.flushToIndexedDb();
    expect(TestBed.inject(LocalMemoryDb).flushToIndexedDb).toHaveBeenCalledOnce();
  });

  it('restores a missing direct room after approval without allowing unknown decisions', () => {
    const request = repository.changeChatAccess('alice', 'bob', 'request');
    expect(() => repository.changeChatAccess('bob', 'alice', 'unknown' as never)).toThrow('Unknown chat access action');
    const approval = repository.changeChatAccess('bob', 'alice', 'approve', request.version);
    expect(repository.changeChatAccess('bob', 'alice', 'approve', request.version).chat?.id).toBe(approval.chat?.id);
    state.chats = { ...state.chats, ids: [], byId: {} };
    expect(repository.changeChatAccess('bob', 'alice', 'approve', request.version).chat).toBeUndefined();
    expect(repository.ensureApprovedChat('alice', 'bob')).toBe(approval.chat?.id);
    expect(state.chats.ids.length).toBeGreaterThan(0);
  });

  it('keeps personal blocks private and prevents either side bypassing them through invitations', () => {
    const pending = repository.changeChatAccess('alice', 'bob', 'request');
    const alice = state.users.byId['alice'];
    alice.blockedUserIds = ['bob'];
    expect(LocalUsersMapper.toDto(alice)).not.toHaveProperty('blockedUserIds');
    expect(() => repository.changeChatAccess('bob', 'alice', 'approve', pending.version)).toThrow();
    for (const [actor, peer] of [['alice', 'bob'], ['bob', 'alice']]) {
      expect(repository.queryChatAccess(actor)).toEqual([]);
      expect(() => repository.changeChatAccess(actor, peer, 'request')).toThrow();
      expect(() => repository.inviteChatMembers(actor, 'room', ['claire', peer])).toThrow();
    }
    expect(repository.queryChatAccess('claire')).toEqual([]);
    expect(repository.changeChatAccess('claire', 'alice', 'request').status).toBe('pending');
  });

  it('prevents a third person from inviting a blocked pair before sending any request', () => {
    state.users.byId['bob'].blockedUserIds = ['claire'];
    expect(() => repository.inviteChatMembers('alice', 'room', ['bob', 'claire'])).toThrow();
    expect(state.contacts.chatAccessById).toEqual({});
    expect(state.chats.ids).toEqual([]);
  });

  it('rechecks the group on acceptance if another member blocked the invitee after the request', () => {
    const chats = TestBed.inject(LocalChatsRepository);
    const { chat } = repository.inviteChatMembers('alice', 'room', ['bob', 'claire']);
    const [bob] = repository.queryChatAccess('bob');
    repository.changeChatAccess('bob', 'alice', 'approve', bob.version, bob);
    const [claire] = repository.queryChatAccess('claire');
    chats.setPersonalBlock('claire', 'bob', true);
    expect(() => repository.changeChatAccess('claire', 'alice', 'approve', claire.version, claire)).toThrow();
    expect(chats.queryChatItemById('claire', chat.id)).toBeNull();
    expect(chats.queryChatItemById('bob', chat.id)?.memberIds).toEqual(['alice','bob']);
    expect(repository.queryChatAccess('claire')[0].status).toBe('pending');
    repository.changeChatAccess('claire', 'alice', 'reject', claire.version, claire);
    expect(chats.queryChatItemById('alice', chat.id)?.pendingMemberIds).toEqual([]);
    expect(() => repository.requestRoomMembers('alice', chat.id, ['claire'])).toThrow();
  });

  it('counts and notifies the recipient once and only allows them to approve', () => {
    const request = repository.changeChatAccess('alice', 'bob', 'request');
    expect(repository.changeChatAccess('alice', 'bob', 'request')).toEqual(request);
    expect(repository.queryChatAccess('bob')[0].contact).toMatchObject({ userId: 'alice', methods: [] });
    expect(repository.queryChatAccess('claire')).toEqual([]);
    expect(state.users.byId['bob'].activities.contactRequestsPending).toBe(1);
    expect(repository.isChatApproved('alice', 'bob')).toBe(false);
    expect(() => repository.changeChatAccess('alice', 'bob', 'approve', request.version)).toThrow();
    expect(() => repository.changeChatAccess('bob', 'alice', 'approve', 17)).toThrow();
    expect(request.chat?.memberIds).toEqual(['alice']);
    expect(state.chats.ids).toHaveLength(1);
    const approved = repository.changeChatAccess('bob', 'alice', 'approve', request.version);
    expect(approved.chat?.memberIds).toEqual(['alice', 'bob']);
    expect(repository.changeChatAccess('bob', 'alice', 'approve', request.version).version).toBe(approved.version);
    expect(repository.isChatApproved('alice', 'bob')).toBe(true);
    expect(state.chats.ids).toHaveLength(2);
    const [alice, bob] = state.chats.ids.map(key => state.chats.byId[key]);
    expect(alice).toMatchObject({ title: 'bob', ownerUserId: 'alice', memberIds: ['alice', 'bob'], lastMessage: '' });
    expect(bob).toMatchObject({ id: alice.id, title: 'alice', ownerUserId: 'bob' });
    expect(repository.ensureApprovedChat('bob', 'alice')).toBe(alice.id);
    expect(state.users.byId['bob'].activities.contactRequestsPending).toBe(0);
    expect(state.notifications.ids).toHaveLength(2);
    expect(repository.queryContactRecordsByUser('bob')).toEqual([]);
  });

  it('refuses to reopen a previously approved direct chat after a personal block', () => {
    const request = repository.changeChatAccess('alice', 'bob', 'request');
    repository.changeChatAccess('bob', 'alice', 'approve', request.version);
    const id = repository.ensureApprovedChat('alice', 'bob');
    const chats = TestBed.inject(LocalChatsRepository);
    expect(chats.queryChatItemById('bob', id)).not.toBeNull();
    state.users.byId['alice'].blockedUserIds = ['bob'];
    for (const [actor, peer] of [['alice', 'bob'], ['bob', 'alice']]) {
      expect(repository.isChatApproved(actor, peer)).toBe(false);
      expect(() => repository.ensureApprovedChat(actor, peer)).toThrow();
      expect(chats.queryChatItemById(actor, id)).toBeNull();
      expect(() => chats.requireDirectChatConsent(actor, peer)).toThrow();
    }
    expect(state.chats.ids).toHaveLength(2);
  });

  it('archives only the blocker, keeps the other person writing alone and starts fresh on a new request', () => {
    const chats = TestBed.inject(LocalChatsRepository);
    const pending = repository.changeChatAccess('alice', 'bob', 'request', undefined, { message: 'Old' });
    repository.changeChatAccess('bob', 'alice', 'approve', pending.version);
    const old = repository.ensureApprovedChat('alice', 'bob');
    chats.appendChatMessage(chats.queryChatItemById('bob', old)!, {
      id: 'previous', sender: 'Bob', senderAvatar: { id: 'bob', initials: 'B', gender: 'man', imageUrl: '/bob' },
      mine: true, text: 'Readable', readBy: [], time: '10:14', sentAtIso: new Date().toISOString()
    });
    const before = structuredClone(state.chatMessages);
    chats.setPersonalBlock('bob', 'alice', true);
    chats.setPersonalBlock('bob', 'alice', true);
    expect(state.users.byId['bob'].blockedUserIds).toEqual(['alice']);
    expect(state.users.byId['alice'].blockedUserIds).toBeUndefined();
    expect(state.chatMessages).toEqual(before);
    expect(chats.queryChatItemById('bob', old)).toBeNull();
    const remaining = chats.queryChatItemById('alice', old)!;
    expect(remaining).toMatchObject({ memberIds: ['alice'], title: '', avatar: '' });
    const history = chats.queryChatMessagesPage(remaining, { page: 0, pageSize: 10 });
    expect(history.items.find(item => item.id === 'previous')).toMatchObject({
      text: 'Readable', sender: '', senderAvatar: { id: '', initials: '' }
    });
    const archive = structuredClone(state.chats.byId['bob:' + old]);
    expect(archive.archivedAtIso).toBeTruthy();
    chats.appendChatMessage(remaining, {
      id: 'alone', sender: 'Alice', senderAvatar: { id: 'alice', initials: 'A', gender: 'woman' },
      mine: true, text: 'Still here', readBy: [], time: '10:15', sentAtIso: new Date().toISOString()
    });
    expect(chats.queryChatItemById('alice', old)?.lastMessage).toBe('Still here');
    expect(state.chats.byId['bob:' + old]).toEqual(archive);
    expect(state.chatMessages.byId['bob:' + old + ':alone']).toBeUndefined();
    const after = structuredClone(state.chatMessages);
    chats.setPersonalBlock('bob', 'alice', false);
    expect(repository.queryChatAccess('alice')).toEqual([]);
    expect(chats.queryChatItemById('bob', old)).toBeNull();
    expect(() => repository.ensureApprovedChat('alice', 'bob')).toThrow();
    const next = repository.changeChatAccess('alice', 'bob', 'request');
    expect(next.chat?.id).not.toBe(old);
    repository.changeChatAccess('bob', 'alice', 'approve', next.version);
    expect(repository.ensureApprovedChat('bob', 'alice')).toBe(next.chat?.id);
    expect(state.chatMessages).toEqual(after);
  });

  it('retires pending invitations without changing shared group membership or a reverse block', () => {
    const chats = TestBed.inject(LocalChatsRepository);
    const group = repository.inviteChatMembers('alice', 'g', ['bob', 'claire']);
    const request = repository.queryChatAccess('bob')[0];
    repository.changeChatAccess('bob', 'alice', 'approve', request.version, { groupChatId: request.groupChatId });
    chats.setPersonalBlock('alice', 'bob', true);
    chats.setPersonalBlock('bob', 'alice', true);
    chats.setPersonalBlock('alice', 'bob', false);
    expect(state.chats.byId['bob:' + group.chat.id].memberIds).toEqual(['alice', 'bob']);
    expect(chats.queryChatItemById('bob', group.chat.id)?.memberIds).toEqual(['bob']);
    expect(() => repository.changeChatAccess('alice', 'bob', 'request')).toThrow();
    expect(state.users.byId['claire'].activities.contactRequestsPending).toBe(1);
    chats.setPersonalBlock('claire', 'alice', true);
    expect(state.users.byId['claire'].activities.contactRequestsPending).toBe(0);
    expect(repository.queryChatAccess('claire')).toEqual([]);
  });

  it('preserves active history but never copies an abandoned conversation on approval', () => {
    const request = repository.changeChatAccess('alice', 'bob', 'request');
    const original = { id: 'old', channelType: 'contact' as const, title: '', avatar: '', lastMessage: 'private',
      lastSenderId: 'alice', memberIds: ['alice', 'bob'], ownerUserId: 'alice', unread: 5 };
    state.chats = { ids: ['alice:old'], byId: { 'alice:old': original } };
    repository.changeChatAccess('bob', 'alice', 'approve', request.version);
    const id = repository.ensureApprovedChat('alice', 'bob');
    expect(id).not.toBe('old');
    expect(state.chats.byId['alice:old']).toEqual(original);
    expect(state.chats.byId['bob:' + id]).toMatchObject({ lastMessage: '', unread: 0 });
    const row = state.chats.byId['alice:' + id];
    row.unread = 4;
    row.lastMessage = 'keep this';
    expect(repository.ensureApprovedChat('bob', 'alice')).toBe(id);
    expect(state.chats.byId['alice:' + id]).toEqual(row);
    expect(state.chats.ids).toHaveLength(3);
  });

  it('keeps one group, one opening message and independent decisions without direct permission', () => {
    const targets = ['bob', 'claire'];
    repository.inviteChatMembers('alice', 'room', targets, 'Hello');
    repository.inviteChatMembers('alice', 'room', targets, 'ignored retry');
    const [bob] = repository.queryChatAccess('bob');
    const [claire] = repository.queryChatAccess('claire');
    expect(bob.groupChatId).toBeTruthy();
    expect(bob.groupChatId).toBe(claire.groupChatId);
    expect(bob.message).toBe('Hello');
    expect(state.chats.ids).toHaveLength(1);
    expect(state.chatMessages.ids).toHaveLength(1);
    expect(state.users.byId['claire'].activities.contactRequestsPending).toBe(1);
    const result = repository.changeChatAccess('bob', 'alice', 'approve', bob.version, bob);
    expect(result.chat?.memberIds).toEqual(['alice', 'bob']);
    expect(state.chatMessages.ids).toHaveLength(2);
    expect(repository.isChatApproved('alice', 'bob')).toBe(false);
    repository.changeChatAccess('claire', 'alice', 'approve', claire.version, claire);
    expect(state.chats.ids).toHaveLength(3);
    expect(state.chatMessages.ids).toHaveLength(3);
    for (const row of Object.values(state.chats.byId)) {
      expect(row.id).toBe(bob.groupChatId);
      expect(row.memberIds).toEqual(['alice', 'bob', 'claire']);
    }
    expect(repository.queryContactRecordsByUser('bob')).toEqual([]);
  });

  it('hides blocked identities on both room previews without changing the third member or stored roster', () => {
    const chats = TestBed.inject(LocalChatsRepository);
    const room = repository.inviteChatMembers('alice', 'room', ['bob', 'claire'], 'Hello').chat;
    for (const id of ['bob', 'claire']) {
      const [request] = repository.queryChatAccess(id);
      repository.changeChatAccess(id, 'alice', 'approve', request.version, request);
    }
    const before = structuredClone(state.chats);
    chats.setPersonalBlock('bob', 'alice', true);
    expect(chats.queryChatItemById('alice', room.id)?.memberIds).toEqual(['alice', 'claire']);
    const bob = chats.queryChatItemById('bob', room.id)!;
    expect(bob).toMatchObject({ title: '', avatar: '', lastSenderId: '', lastMessage: 'Hello', memberIds: ['bob', 'claire'] });
    expect(chats.queryActivitiesChatPage('bob', { page: 0, pageSize: 10 }).items).toEqual([bob]);
    expect(chats.queryChatItemById('claire', room.id)).toMatchObject({ lastSenderId: 'alice', memberIds: ['alice', 'bob', 'claire'] });
    expect(state.chats).toEqual(before);
  });

  it('restores a departed group member only after accepting the new invitation', () => {
    const chats = TestBed.inject(LocalChatsRepository);
    const room = repository.inviteChatMembers('alice', 'room', ['bob', 'claire']).chat;
    const accept = () => {
      const request = repository.queryChatAccess('bob').find(row => row.status === 'pending')!;
      repository.changeChatAccess('bob', 'alice', 'approve', request.version, request);
    };
    accept();
    chats.leaveChat('bob', room.id);
    chats.appendChatMessage(chats.queryChatItemById('alice', room.id)!, {
      id: 'later', sender: 'Alice', senderAvatar: { id: 'alice', initials: 'A', gender: 'woman' },
      mine: true, text: 'During absence', readBy: [], time: '10:14', sentAtIso: new Date().toISOString()
    });
    repository.requestRoomMembers('alice', room.id, ['bob']);
    expect(chats.queryChatItemById('bob', room.id)).toBeNull();
    accept();
    const restored = chats.queryChatItemById('bob', room.id)!;
    expect(restored.lastMessage).toBe('During absence');
    expect(chats.queryChatMessagesPage(restored, { page: 0, pageSize: 10 }).items.map(row => row.text)).toEqual(['During absence']);
  });

  it('keeps name and photo without a profile link in a shared active chat', () => {
    const chats = TestBed.inject(LocalChatsRepository);
    const room = repository.inviteChatMembers('alice', 'room', ['bob', 'claire']).chat;
    for (const id of ['bob', 'claire']) {
      const [request] = repository.queryChatAccess(id);
      repository.changeChatAccess(id, 'alice', 'approve', request.version, request);
    }
    chats.setPersonalBlock('bob', 'alice', true);
    chats.appendChatMessage(chats.queryChatItemById('alice', room.id)!, {
      id: 'shared', sender: 'Alice', senderAvatar: { id: 'alice', initials: 'A', gender: 'woman', imageUrl: '/alice' },
      mine: true, text: 'Readable', readBy: [], time: '10:14', sentAtIso: new Date().toISOString()
    });
    const read = (owner: string) => chats.queryChatMessagesPage(chats.queryChatItemById(owner, room.id)!, { page: 0, pageSize: 10 }).items[0];
    expect(read('bob')).toMatchObject({ sender: 'Alice', senderAvatar: { id: '', imageUrl: '/alice' } });
    expect(read('claire').senderAvatar.id).toBe('alice');
  });

  it('keeps hidden votes in storage when another member votes on a shared poll', () => {
    const chats = TestBed.inject(LocalChatsRepository);
    const room = repository.inviteChatMembers('claire', 'poll-room', ['alice', 'bob']).chat;
    for (const id of ['alice', 'bob']) {
      const [request] = repository.queryChatAccess(id);
      repository.changeChatAccess(id, 'claire', 'approve', request.version, request);
    }
    const poll = (userId: string) => ({
      id: 'poll', type: 'poll' as const, title: 'Yes?',
      description: JSON.stringify({ options: [{ id: 'yes', votes: [{ userId }] }] })
    });
    const owner = chats.queryChatItemById('claire', room.id)!;
    chats.appendChatMessage(owner, {
      id: 'vote', sender: 'Claire', senderAvatar: { id: 'claire', initials: 'C', gender: 'woman' },
      mine: true, text: '', readBy: [], time: '10:14', sentAtIso: new Date().toISOString(),
      attachments: [poll('alice'), { id: 'asset', type: 'asset', ownerUserId: 'alice', title: 'Private' }]
    });
    chats.setPersonalBlock('bob', 'alice', true);
    const bob = chats.queryChatItemById('bob', room.id)!;
    const history = (viewer: typeof bob) => chats.queryChatMessagesPage(viewer, { page: 0, pageSize: 10 }).items[0];
    expect(history(bob).attachments).toHaveLength(1);
    expect(history(bob).attachments?.[0].description).not.toContain('alice');
    const changed = chats.updateChatMessage(bob, 'vote', { attachments: [poll('bob')] });
    expect(changed?.attachments).toEqual([expect.objectContaining(poll('bob'))]);
    const original = history(owner).attachments!;
    expect(original[1].title).toBe('Private');
    expect(JSON.parse(original[0].description!).options[0].votes).toEqual([{ userId: 'alice' }, { userId: 'bob' }]);
  });

  it('limits only the optional request message to 160 characters', () => {
    const message = 'á'.repeat(160);
    expect(() => repository.changeChatAccess('alice', 'bob', 'request', undefined, { message: message + 'x' })).toThrow();
    expect(repository.changeChatAccess('alice', 'bob', 'request', undefined, { message }).message).toBe(message);
  });

  it('keeps the first and all later messages in the same room while invitations are pending', () => {
    const chats = TestBed.inject(LocalChatsRepository);
    for (const group of [false, true]) {
      const room = group
        ? repository.inviteChatMembers('alice', 'group', ['bob', 'claire'], 'First').chat
        : repository.changeChatAccess('alice', 'bob', 'request', undefined, { message: 'First' }).chat!;
      const sender = chats.queryChatItemById('alice', room.id)!;
      expect(sender.pendingMemberIds).toContain('bob');
      expect(chats.queryChatItemById('bob', room.id)).toBeNull();
      for (const text of ['Second', 'Third']) {
        expect(chats.appendChatMessage(sender, {
          id: text, sender: 'alice', senderAvatar: { id: 'alice', initials: 'A', gender: 'woman' },
          mine: true, text, time: '10:00', sentAtIso: new Date().toISOString(), readBy: []
        })?.text).toBe(text);
      }
      const request = repository.queryChatAccess('bob').find(row => row.status === 'pending')!;
      const decision = repository.changeChatAccess('bob', 'alice', 'approve', request.version, request);
      expect(decision.chat).toMatchObject({ id: room.id, lastMessage: 'Third' });
      const receiver = chats.queryChatItemById('bob', room.id)!;
      expect(chats.queryChatMessagesPage(receiver, { page: 0, pageSize: 10 }).items.map(m => m.text)).toEqual(['Third', 'Second', 'First']);
      expect(chats.queryChatItemById('claire', room.id)).toBeNull();
    }
  });

  it('retains a rejection, allows a new request and rejects an obsolete decision', () => {
    const first = repository.changeChatAccess('alice', 'bob', 'request');
    repository.changeChatAccess('claire', 'bob', 'request');
    repository.changeChatAccess('bob', 'alice', 'reject', first.version);
    expect(repository.queryChatAccess('alice')[0].status).toBe('rejected');
    expect(TestBed.inject(LocalChatsRepository).queryChatItemById('alice', first.chat!.id)?.pendingMemberIds).toEqual([]);
    expect(state.users.byId['bob'].activities.contactRequestsPending).toBe(1);
    repository.changeChatAccess('alice', 'bob', 'request');
    expect(() => repository.changeChatAccess('bob', 'alice', 'approve', first.version)).toThrow();
    expect(state.users.byId['bob'].activities.contactRequestsPending).toBe(2);
    expect(repository.isChatApproved('alice', 'bob')).toBe(false);
  });

  it('excludes self, unknown, deleted and out-of-workspace users', () => {
    repository.changeChatAccess('alice', 'bob', 'request');
    state.users.byId['bob'].workspaceGroupId = 'private';
    state.users.byId['claire'].profileStatus = 'deleted';
    expect(repository.queryChatAccess('alice')).toEqual([]);
    for (const id of ['alice', 'absent', 'bob', 'claire']) {
      expect(() => repository.changeChatAccess('alice', id, 'request')).toThrow();
    }
  });
});
