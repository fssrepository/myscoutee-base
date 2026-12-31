import { LocalChatMessageMapper } from '../../mappers/chat/chat-message.mapper';
import type { ChatMessageRecord, ChatThreadRecord } from '../../entity/chat/chat.entity';
import { LocalChatThreadMapper } from '../../mappers/chat/chat-thread.mapper';
import { TestBed } from '@platform/testing';
import { LocalMemoryDb } from '../../../../common/app.db';
import { UserDto } from '../../../../contracts/accounts/user.interface';
import type { ChatMessageDto, ChatChannelType, ActivitiesChatContextFilter, SupportCaseStatus } from '../../../../contracts/chat/chat.interface';
import type { AppMemorySchema } from '../../../common/memory.schema';
import { SeedChatsRepository } from '../../../seed/repositories/chat/chats-seed.repository';
import { LocalChatsRepository } from './chats.repository';
import users from '../../../seed/data/users.json';

describe('selected native personal chat persistence',()=>{
 const first='100000000000000000000001',second='100000000000000000000002';
 let state:AppMemorySchema,repository:LocalChatsRepository;
 beforeEach(()=>{
  state={notifications:{byId:{},ids:[],idsByRecipientUserId:{},mutedByUserId:{},seededUserIds:[]},users:{ids:users.map(user=>user.id),byId:Object.fromEntries(users.map(user=>[user.id,{...new UserDto(),...user} as UserDto]))},chats:{byId:{},ids:[]},chatMessages:{byId:{},ids:[],idsByChatKey:{}},contacts:{chatAccessById:{}},helpCenter:{} as AppMemorySchema['helpCenter']};
  TestBed.configureTestingModule({providers:[{provide:LocalMemoryDb,useValue:{read:()=>state,write:(update:(value:AppMemorySchema)=>AppMemorySchema)=>{state=update(state);},flushToIndexedDb:()=>Promise.resolve()}}]});
  TestBed.inject(SeedChatsRepository).seedDefaults();repository=TestBed.inject(LocalChatsRepository);
 });
 afterEach(()=>TestBed.resetTestingModule());
 function chat(actor=first){return repository.queryActivitiesChatPage(actor,{page:0,pageSize:20}).items[0];}
 function message(id='owned-message'):ChatMessageDto{return{id,clientId:id,sender:'Alex Morgan',senderAvatar:{id:first,initials:'AM',gender:'man'},text:'Saved message',time:'12:00',sentAtIso:'2026-10-11T10:00:00Z',mine:true,readBy:[]};}
 it('pages upwards from the newest message without reversing the stored IDs',()=>{
  const room = chat();
  const original = repository.queryChatMessagesPage(room,{page:0,pageSize:20}).items.map(row=>row.id);
  for (const id of ['one','two','three']) repository.appendChatMessage(room,message(id));
  const history = ['three','two','one',...original];
  const before = structuredClone(state.chatMessages.idsByChatKey);
  const firstPage = repository.queryChatMessagesPage(room,{page:0,pageSize:3});
  const last = repository.queryChatMessagesPage(room,{page:1,pageSize:4,cursor:firstPage.nextCursor});
  expect(firstPage.nextCursor).toBe('3');
  expect([...firstPage.items,...last.items].map(row=>row.id)).toEqual(history);
  expect(last.nextCursor).toBeNull();
  const targeted = repository.queryChatMessagesPage(room,{page:0,pageSize:2,filters:{targetMessageId:'one'}});
  expect(targeted.items.map(row=>row.id)).toEqual(history.slice(2,4));
  expect(repository.queryChatMessagesPage(room,{page:0,pageSize:2,cursor:'100'}).items).toEqual([]);
  expect(state.chatMessages.idsByChatKey).toEqual(before);
 });
 it('seeds identical participant histories once and keeps changed messages on re-entry',()=>{
  expect(repository.queryChatMessagesPage(chat(),{page:0,pageSize:50}).items).toHaveLength(2);
  repository.appendChatMessage(chat(),message());
  TestBed.inject(SeedChatsRepository).seedDefaults();
  expect(repository.queryChatMessagesPage(chat(),{page:0,pageSize:50}).items).toHaveLength(3);
  expect(repository.queryChatMessagesPage(chat(second),{page:0,pageSize:50}).items).toHaveLength(3);
 });
 it('does not duplicate a retry and does not allow a peer to edit the sender message',()=>{
  repository.appendChatMessage(chat(),message());repository.appendChatMessage(chat(),message());
  expect(repository.queryChatMessagesPage(chat(),{page:0,pageSize:50}).items).toHaveLength(3);
  expect(()=>repository.updateChatMessage(chat(second),'owned-message',{text:'Not mine'})).toThrow('Forbidden');
 });
 it('propagates edits, read receipts and deletion to both owner copies',()=>{
  repository.appendChatMessage(chat(),message());
  repository.updateChatMessage(chat(),'owned-message',{text:'Edited'});
  expect(repository.queryChatMessagesPage(chat(second),{page:0,pageSize:50}).items.find(item=>item.id==='owned-message')?.text).toBe('Edited');
  repository.markChatRead(chat(second),second,['owned-message']);
  expect(repository.queryChatMessagesPage(chat(),{page:0,pageSize:50}).items.find(item=>item.id==='owned-message')?.readBy.map(reader=>reader.id)).toContain(second);
  repository.updateChatMessage(chat(),'owned-message',{deleted:true});
  for(const actor of [first,second]){
   const deleted=repository.queryChatMessagesPage(chat(actor),{page:0,pageSize:50}).items.find(item=>item.id==='owned-message');
   expect(deleted?.deletedAtIso).toBeTruthy();expect(deleted?.text).toBe('');
  }
 });
 it('keeps consent required for direct messages and keeps another account outside the conversation',()=>{
  expect(repository.queryChatItemById('100000000000000000000003',chat().id)).toBeNull();
  state.contacts.chatAccessById={};
  expect(()=>repository.appendChatMessage(chat(),message())).toThrow('requires approval');
 });

 const page = { page: 0, pageSize: 20 };
 function thread(id: string, extra: Partial<ChatThreadRecord> = {}) {
  const record: ChatThreadRecord = { id, ownerUserId: first, avatar: 'AB', title: id, memberIds: [first, second],
   lastMessage: '', lastSenderId: first, unread: 0, dateIso: '2026-10-12T12:00:00Z', ...extra };
  const key = LocalChatThreadMapper.buildRecordKey(record.ownerUserId, id);
  state.chats.byId[key] = record;
  state.chats.ids.push(key);
  return record;
 }

 it('limits blocked sender details to current shared membership and redacts archived quotes', () => {
  const author = thread('shared', { channelType: 'contact', contactGroup: true });
  const reader = thread('shared', { ownerUserId: second, channelType: 'contact', contactGroup: true });
  repository.appendChatMessage(author, { ...message('original'), pinnedByUserId: first, deletedByUserId: first,
   attachments: [{ id: 'photo', type: 'image', title: 'Image' }] });
  repository.appendChatMessage(author, { ...message('reply'), replyTo: { id: 'original', sender: 'Alex', text: 'Saved' } });
  state.users.byId[second].blockedUserIds = [first];
  expect(repository.queryChatItemById(second, reader.id)).toMatchObject({
   title: '', avatar: '', memberIds: [second], lastSenderId: ''
  });
  const history = (record: ChatThreadRecord) => repository.queryChatMessagesPage(record, page).items;
  const original = history(reader).find(row => row.id === 'original')!;
  expect(original).toMatchObject({ sender: 'Alex Morgan', senderAvatar: { id: '' }, attachments: [], pinnedByUserId: null });
  expect(original.clientId).toBeUndefined();
  expect(history(reader).find(row => row.id === 'reply')?.replyTo?.sender).toBe('Alex Morgan');
  const archived = { ...reader, archivedAtIso: '2026-10-15' };
  state.chats.byId[second + ':shared'] = archived;
  expect(history(archived).find(row => row.id === 'original')).toMatchObject({
   sender: '', senderAvatar: { id: '', gender: 'deleted' }
  });
  expect(history(archived).find(row => row.id === 'reply')?.replyTo?.sender).toBe('');
 });

 it('resolves system notices and their quotes for current members without restoring hidden or deleted names', () => {
  const room = thread('notice', { lastSenderId: 'system', lastSubjectUserId: second, lastMessage: 'joined.' });
  const preview = () => repository.queryChatItemById(first, room.id, true)?.lastMessage;
  const name = state.users.byId[second].name;
  expect(preview()).toBe(name + ' joined.');
  repository.appendChatMessage(room, { ...message('system'), text: 'joined.',
   senderAvatar: { id: 'system', gender: 'system', initials: 'S' } });
  const key = LocalChatMessageMapper.recordKey(first, room.id, 'system');
  state.chatMessages.byId[key].subjectUserId = second;
  const quote = { ...message('quoted'), replyTo: { id: 'system', sender: 'System', text: 'stale' } };
  repository.appendChatMessage(room, quote);
  const items = (record = room) => repository.queryChatMessagesPage(record, page).items;
  expect(items().find(row => row.id === 'quoted')?.replyTo?.text).toBe(name + ' joined.');
  expect(items().find(row => row.id === 'system')?.text).toBe(name + ' joined.');
  repository.updateChatMessage(room, 'system', { pinned: true });
  expect(state.chatMessages.byId[key].subjectUserId).toBe(second);
  state.users.byId[first].blockedUserIds = [second];
  const archived = { ...room, archivedAtIso: '2026-10-18' };
  state.chats.byId[first + ':notice'] = archived;
  expect(preview()).toBe('A member joined.');
  expect(items(archived).find(row => row.id === 'quoted')?.replyTo?.text).toBe('A member joined.');
  state.users.byId[first].blockedUserIds = [];
  expect(preview()).toBe(name + ' joined.');
  state.users.byId[second].name = ' ';
  expect(preview()).toBe('A member joined.');
  state.users.byId[second].profileStatus = 'deleted';
  expect(preview()).toBe('A member joined.');
  archived.lastSubjectUserId = 'unknown';
  expect(preview()).toBe('A member joined.');
  delete archived.lastSubjectUserId;
  delete state.chatMessages.byId[key].subjectUserId;
  expect(preview()).toBe('joined.');
  expect(items(archived).find(row => row.id === 'quoted')?.replyTo?.text).toBe('joined.');
 });

 it('retires direct access in either direction, leaving event access and unrelated contacts alone', () => {
  const request = { id: 'pending', leftUserId: first, rightUserId: second, requestedBy: second,
   status: 'pending' as const, requestedAtIso: '2026-03-10', decidedAtIso: null, version: 1 };
  state.contacts.chatAccessById = { pending: request, event: { ...request, id: 'event', eventId: 'trip' },
   denied: { ...request, id: 'denied', status: 'rejected' } };
  delete state.users.byId[first].activities.contactRequestsPending;
  const members = [first, second].map(id => ({ id, gender: 'man' as const, initials: 'A' }));
  thread('pair', { channelType: 'contact', members });
  thread('pair', { channelType: 'contact', ownerUserId: second, lastSenderId: second, members });
  thread('unrelated', { channelType: 'contact', ownerUserId: 'other' });
  thread('solo', { channelType: 'contact', memberIds: [first] });
  thread('other', { channelType: 'contact', memberIds: [first, 'other'] });
  expect(() => repository.setPersonalBlock(first, first, true)).toThrow('Contact unavailable');
  expect(() => repository.setPersonalBlock(first, 'unknown', true)).toThrow('Contact unavailable');
  expect(() => repository.leaveChat(first, 'missing')).toThrow('Chat unavailable');
  repository.setPersonalBlock(first, second, true);
  expect(state.contacts.chatAccessById?.['pending'].status).toBe('archived');
  expect(state.contacts.chatAccessById?.['event'].status).toBe('pending');
  expect(state.users.byId[first].activities.contactRequestsPending).toBe(0);
  expect(state.chats.byId[first + ':pair'].archivedAtIso).toBeTruthy();
  expect(state.chats.byId[second + ':pair']).toMatchObject({ lastSenderId: second, members: [members[1]] });
  expect(repository.queryChatItemById(first, 'other')).not.toBeNull();
  repository.leaveChat(first, 'other');
  expect(state.contacts.chatAccessById?.['event'].status).toBe('pending');
 });

 it('removes departed members from the peer summaries as well as IDs', () => {
  const members = [first, second].map(id => ({ id, initials: 'A', gender: 'man' as const }));
  thread('members', { channelType: 'contact', members });
  thread('members', { channelType: 'contact', members, ownerUserId: second });
  repository.leaveChat(first, 'members');
  expect(repository.queryChatItemById(second, 'members')).toMatchObject({ members: [members[1]], memberIds: [second] });
 });

 it('redacts a new quote of a deleted message and tolerates a missing source or history index', () => {
  const room = thread('missing-quote');
  const replyTo = { id: 'source', sender: 'Alice', text: 'Old' };
  repository.appendChatMessage(room, { ...message('unresolved'), replyTo });
  const messages = () => repository.queryChatMessagesPage(room, page).items;
  expect(messages()[0].replyTo).toEqual(replyTo);
  repository.appendChatMessage(room, message('source'));
  delete state.chatMessages.idsByChatKey[first + ':missing-quote'];
  repository.updateChatMessage(room, 'source', { deleted: true });
  expect(state.chatMessages.idsByChatKey[first + ':missing-quote']).toEqual([first + ':missing-quote:source']);
  repository.appendChatMessage(room, { ...message('late'), replyTo });
  expect(messages().find(row => row.id === 'late')?.replyTo).toMatchObject({ sender: 'Deleted user', text: 'Message unavailable' });
 });

 it('preserves the departed copy on edit but clears deleted messages, quotes and previews', () => {
  const sender = chat(), receiver = chat(second);
  const source = message('source');
  repository.appendChatMessage(sender, source);
  repository.appendChatMessage(sender, { ...message('quote'), text: 'Answer',
   sentAtIso: '2026-10-11T10:01:00Z', replyTo: { id: source.id, sender: '', text: source.text } });
  repository.leaveChat(second, receiver.id);
  const stored = (id: string) => state.chatMessages.byId[LocalChatMessageMapper.recordKey(second, receiver.id, id)];
  expect(stored('quote').replyTo?.senderName).toBe(source.sender);
  const preview = () => state.chats.byId[LocalChatThreadMapper.buildRecordKey(second, receiver.id)];
  repository.updateChatMessage(sender, source.id, { text: 'Edited later' });
  expect(stored(source.id).bodyText).toBe(source.text);
  const history = repository.queryChatItemById(second, receiver.id, true)!;
  expect(repository.queryChatMessagesPage(history, page).items.find(row => row.id === source.id)?.text).toBe(source.text);
  expect(repository.updateChatMessage(history, source.id, { text: 'Forbidden' })).toBeNull();
  repository.updateChatMessage(sender, source.id, { deleted: true });
  expect(stored(source.id)).toMatchObject({ bodyText: '', attachments: [], deletedAtIso: expect.any(String) });
  expect(stored('quote').replyTo?.bodyText).toBe('Message unavailable');
  expect(preview().lastMessage).toBe('Answer');
  expect(repository.queryChatMessagesPage(sender, page).items.find(row => row.id === 'quote')?.replyTo?.text).toBe('Message unavailable');
  repository.updateChatMessage(sender, 'quote', { deleted: true });
  expect(preview()).toMatchObject({ archivedAtIso: expect.any(String), lastMessage: 'Message unavailable', unread: 0 });
 });

 it('leaves one private room, preserves the other member and never decrements unread twice', () => {
  const id = 'private-leave';
  const original = thread(id, { channelType: 'contact', unread: 2, lastMessage: 'Before' });
  const peer = thread(id, { channelType: 'contact', ownerUserId: second, lastMessage: 'Before' });
  state.users.byId[first].activities = { chats: 3, chat: { all: 3, contacts: 2 } };
  expect(repository.leaveChat(first, id).chats).toBe(1);
  expect(repository.leaveChat(first, id).chat?.contacts).toBe(0);
  expect(repository.queryChatItemById(first, id)).toBeNull();
  expect(repository.queryChatItemById(second, id)?.memberIds).toEqual([second]);
  expect(repository.appendChatMessage(original, message())).toBeNull();
  expect(repository.appendChatMessage(peer, { ...message(), senderAvatar: { id: second, initials: 'BC', gender: 'woman' } })).not.toBeNull();
  expect(state.chats.byId[LocalChatThreadMapper.buildRecordKey(first, id)]).toMatchObject({
    lastMessage: 'Before', unread: 0, archivedAtIso: expect.any(String)
  });
  expect(state.users.byId[first].blockedUserIds ?? []).toEqual([]);
  repository.leaveChat(second, id);
  expect(repository.queryChatItemById(second, id)).toBeNull();
 });

 it('keeps the initial creator when the recipient expands a direct room and a later member invites another', () => {
  const people = { ...state.users, byId: { ...state.users.byId, c: state.users.byId[first], d: state.users.byId[second] } };
  const request = { id: 'pair', requestedBy: first, leftUserId: first, rightUserId: second,
    status: 'pending' as const, requestedAtIso: '2026-03-01', decidedAtIso: null, version: 1 };
  const initial = LocalChatThreadMapper.ensureContactChat({ ids: [], byId: {} }, people, request);
  const approved = { ...request, status: 'approved' as const, version: 2, decidedAtIso: '2026-03-02' };
  const pair = LocalChatThreadMapper.ensureContactChat(initial.table, people, approved);
  const expansion = { ...approved, groupChatId: initial.id, requestedBy: second, leftUserId: second,
    rightUserId: 'c', requestedAtIso: '2026-03-03', decidedAtIso: '2026-03-04' };
  const group = LocalChatThreadMapper.ensureContactChat(pair.table, people, expansion);
  const next = LocalChatThreadMapper.ensureContactChat(group.table, people, {
    ...expansion, leftUserId: 'c', requestedBy: 'c', rightUserId: 'd', requestedAtIso: '2026-03-05', decidedAtIso: '2026-03-06'
  });
  const copies = Object.values(next.table.byId);
  expect(copies).toHaveLength(4);
  for (const row of copies) {
    expect(row).toMatchObject({ createdBy: first, createdAtIso: request.requestedAtIso,
      groupCreatedBy: second, groupCreatedAtIso: expansion.decidedAtIso });
  }
  expect(next.table.byId['d:' + initial.id]).toMatchObject({ invitedByUserId: 'c', invitedAtIso: '2026-03-05' });
  expect(next.table.byId['c:' + initial.id]).toMatchObject({ invitedByUserId: second, invitedAtIso: '2026-03-03' });
 });

 it('withdraws a pending group invitation on leave without touching a different room', () => {
  const id = 'pending-leave';
  thread(id, { channelType: 'contact', contactGroup: true, memberIds: [first], pendingMemberIds: [second] });
  const pending = { id, groupChatId: id, requestedBy: first, requestedAtIso: '2026-03-10', decidedAtIso: null,
    leftUserId: first, rightUserId: second, status: 'pending' as const, version: 0 };
  state.contacts.chatAccessById = { [id]: pending, other: { ...pending, id: 'other', groupChatId: 'other' } };
  state.users.byId[second].activities = { contactRequestsPending: 2 };
  repository.leaveChat(first, id);
  repository.leaveChat(first, id);
  expect(state.contacts.chatAccessById?.[id].status).toBe('archived');
  expect(state.contacts.chatAccessById?.['other'].status).toBe('pending');
  expect(state.users.byId[second].activities.contactRequestsPending).toBe(1);
 });

 it('paginates by cursor after relevance ranking, applies inclusive ranges and keeps owner copies independent', () => {
  const start = '2026-10-12T12:00:00Z', end = '2026-10-13T12:00:00Z';
  thread('early', { dateIso: start, unread: 3 });
  thread('late', { dateIso: end, unread: 3 });
  thread('many', { unread: 3, memberIds: [first, second, 'third', 'third'] });
  thread('foreign', { ownerUserId: second, unread: 99 });
  const query = { ...page, rangeStart: start, rangeEnd: end, pageSize: 2, filters: { secondaryFilter: 'relevant' as const } };
  const ranked = repository.queryActivitiesChatPage(first, query);
  expect(ranked.items.map(item => item.id)).toEqual(['many', 'late']);
  expect(ranked).toMatchObject({ nextCursor: '2', total: 3 });
  expect(repository.queryActivitiesChatPage(first, { ...query, cursor: ranked.nextCursor })).toMatchObject({
   items: [{ id: 'early' }], nextCursor: null
  });
  const asc = repository.queryActivitiesChatPage(first, { ...query, direction: 'asc' });
  expect(asc.items.map(item => item.id)).toEqual(['many', 'early']);
  expect(repository.queryActivitiesChatPage(first, { ...query, rangeStart: end, rangeEnd: start }).total).toBe(0);
  expect(repository.queryActivitiesChatPage(' ', query).total).toBe(0);
  state.users.byId[first].profileStatus = 'onboarding';
  expect(repository.queryActivitiesChatPage(first, query).total).toBe(0);
 });

 it('matches each channel to its activity filter, including legacy service contexts, without misclassifying general chats', () => {
  const contexts: [ChatChannelType, ActivitiesChatContextFilter][] = [
   ['mainEvent','event'], ['optionalSubEvent','subEvent'], ['groupSubEvent','group'], ['campaign','campaign'],
   ['case','cases'], ['serviceEvent','service'], ['groupSupport','groupSupport'], ['supportCase','appSupport'],
   ['appSupport','appSupport']
  ];
  for (const [channelType] of contexts) thread(channelType, { channelType });
  thread('general', { channelType: 'general' });
  thread('legacy', { channelType: 'general', serviceContext: 'asset' });
  const query = (chatContextFilter: ActivitiesChatContextFilter) => repository.queryActivitiesChatPage(first,
   { ...page, filters: { chatContextFilter, secondaryFilter: 'past' } }).items.map(item => item.id);
  for (const [channelType, key] of contexts) {
   expect(LocalChatThreadMapper.counterKey(channelType)).toBe(key);
   const expected = contexts.filter(pair => pair[1] === key).map(pair => String(pair[0]));
   if (key === 'service') expected.push('legacy');
   expect(query(key).sort()).toEqual(expected.sort());
  }
  expect(query('contacts')).toHaveLength(1);
  const combined = repository.queryActivitiesChatPage(first, {
   ...page, pageSize: 2, filters: { chatContextFilter: ['contacts', 'appSupport'] }
  });
  expect(combined.total).toBe(3);
  expect(combined.items).toHaveLength(2);
  expect(combined.items.every(item => ['contact', 'appSupport', 'supportCase'].includes(item.channelType!))).toBe(true);
  expect(query('all')).toContain('general');
  expect(LocalChatThreadMapper.counterKey('general')).toBeNull();
 });

 it('scopes support queues by administrator group and deduplicates participant copies using the administrator view', () => {
  const statuses: SupportCaseStatus[] = ['pending','picked','warned','solved','blocked'];
  const assignee = { userId: first, name: 'Alice', initials: 'A' };
  const query = (supportCaseFilter?: SupportCaseStatus) => repository.queryActivitiesChatPage(first, {
   ...page, filters: { adminServiceOnly: true, chatContextFilter: 'service', supportCaseFilter }
  });
  thread('picked', { ownerUserId: second, channelType: 'supportCase', supportCase: { status: 'pending' } });
  for (const status of statuses) thread(status, { supportCase: { status, assignee } });
  thread('outside', { channelType: 'supportCase', supportBaseGroupId: 'private', supportCase: { status: 'picked' } });
  thread('c-support-admin-original', { ownerUserId: second });
  thread(' ', { channelType: 'supportCase' });
  state.users.byId[first].admin = false;
  expect(query().items).toEqual([]);
  state.users.byId[first].admin = true;
  expect(query().total).toBe(6);
  for (const status of statuses) expect(query(status).items).toMatchObject([{ id: status, ownerUserId: first }]);
  const copy = query('picked').items[0];
  copy.supportCase!.assignee!.name = 'Changed locally';
  expect(query('picked').items[0].supportCase?.assignee?.name).toBe('Alice');
  expect(repository.queryActivitiesChatPage(first, { ...page, filters: { supportCaseFilter: 'solved' } }).items)
   .toMatchObject([{ id: 'solved' }]);
 });

 it('restricts a consuming support inbox to the active administrator and the selected case status', () => {
  class AssignedSupportInbox extends LocalChatsRepository {
   assignedCases(userId: string, status?: SupportCaseStatus) {
    const actor = this.resolveDemoAdminActor(userId);
    return {
     actor,
     cases: this.querySupportCaseRecordsForAdmin(actor.id).filter(record =>
      record.supportCase?.assignee?.userId === actor.id && this.matchesSupportCaseFilter(record, status))
    };
   }
  }
  const inbox = TestBed.runInInjectionContext(() => new AssignedSupportInbox());
  const admin = state.users.byId[first];
  admin.admin = true;
  state.users.byId[second].admin = false;
  const assignee = { userId: first, name: admin.name, initials: admin.initials };
  thread('open', { channelType: 'supportCase', supportCase: { status: 'picked', assignee } });
  thread('closed', { channelType: 'supportCase', supportCase: { status: 'solved', assignee } });
  thread('waiting', { channelType: 'supportCase', supportCase: { status: 'pending' } });
  thread('other', { channelType: 'supportCase', supportCase: {
   status: 'picked', assignee: { ...assignee, userId: second }
  } });
  expect(inbox.assignedCases(first)).toMatchObject({
   actor: { id: first, name: admin.name, initials: admin.initials },
   cases: [{ id: 'open' }, { id: 'closed' }]
  });
  expect(inbox.assignedCases(first, 'solved').cases.map(record => record.id)).toEqual(['closed']);
  expect(() => inbox.assignedCases(second)).toThrow('Administrator required.');
  expect(() => inbox.assignedCases('unknown')).toThrow('Administrator required.');
  admin.admin = false;
  expect(() => inbox.assignedCases(first)).toThrow('Administrator required.');
 });

 it('does not attach a real profile to a blank reader ID in the avatar lookup', () => {
  expect(repository['readAvatarForUser']('  ')).toEqual({
   id: '', initials: 'YO', gender: 'man', imageUrl: ''
  });
  expect(repository['readAvatarForUser']('  local-reader  ')).toMatchObject({
   id: 'local-reader', initials: 'LO', imageUrl: ''
  });
 });

 it('omits profile photos from both copies of a receipt when a consumer shares initials only', () => {
  class InitialsOnlyHistory extends LocalChatsRepository {
   protected override readAvatarForUser(userId: string) {
    const { id, initials, gender } = super.readAvatarForUser(userId);
    return { id, initials, gender };
   }
  }
  const history = TestBed.runInInjectionContext(() => new InitialsOnlyHistory());
  state.users.byId[second].images = ['/private.jpg'];
  const sender = thread('private'), recipient = thread('private', { ownerUserId: second });
  history.appendChatMessage(sender, message());
  const receipt = history.markChatRead(recipient, second, [message().id]);
  expect(receipt?.reader).not.toHaveProperty('imageUrl');
  for (const owner of [sender, recipient]) {
   const readers = history.queryChatMessagesPage(owner, page).items[0].readBy;
   expect(readers).toMatchObject([{ id: second, initials: state.users.byId[second].initials, imageUrl: null }]);
  }
 });

 it('resolves a target message to its page, then honors cursor continuation and keeps replies chronological on a stale clock', () => {
  const room = chat();
  const a = repository.appendChatMessage(room, message('a'))!;
  const b = repository.appendChatMessage(room, { ...message('b'), sentAtIso: '2020-01-01T12:00:00Z' })!;
  const c = repository.appendChatMessage(room, { ...message('c'), readBy: [message().senderAvatar] })!;
  expect(Date.parse(b.sentAtIso!) - Date.parse(a.sentAtIso!)).toBe(60000);
  expect(Date.parse(c.sentAtIso!)).toBeGreaterThan(Date.parse(b.sentAtIso!));
  const target = { page: 0, pageSize: 1, filters: { targetMessageId: ' b ' } };
  expect(repository.queryChatMessagesPage(room, target)).toMatchObject({ items: [{ id: 'b' }], nextCursor: '2', total: 5 });
  expect(repository.queryChatMessagesPage(room, { ...target, cursor: '2' }).items[0].id).toBe('a');
  expect(repository.queryChatMessagesPage(room, { ...target, filters: { targetMessageId: 'lost' } }).total).toBe(0);
  expect(repository.queryChatMessagesPage(room, page).items[0].readBy).toEqual([]);
 });

 it('shares pins, per-user reaction changes and attachment previews without leaking mutable input objects', () => {
  const room = chat(), peer = chat(second);
  repository.appendChatMessage(room, { ...message(), text: '', attachments: [{ id: 'x', type: 'image', title: 'Wallpaper' }] });
  expect(chat(second).lastMessage).toBe('Sent an image');
  const update = (patch: Parameters<LocalChatsRepository['updateChatMessage']>[2]) =>
   repository.updateChatMessage(peer, 'owned-message', patch)!;
  expect(update({ pinned: true })).toMatchObject({ pinnedByUserId: second, pinnedAtIso: expect.any(String) });
  expect(update({ pinned: false })).toMatchObject({ pinnedByUserId: null, pinnedAtIso: null });
  update({ reactionEmoji: ' ⭐ ' });
  repository.updateChatMessage(room, 'owned-message', { reactionEmoji: '♥' });
  expect(update({ reactionEmoji: '👍' }).reactions).toMatchObject([{ userId: first, emoji: '♥' }, { userId: second, emoji: '👍' }]);
  expect(update({ reactionEmoji: null }).reactions).toMatchObject([{ userId: first }]);
  const replacement = { id: 'y', type: 'asset' as const, title: 'Map' };
  repository.updateChatMessage(room, 'owned-message', { attachments: [replacement] });
  replacement.title = 'Changed';
  expect(repository.queryChatMessagesPage(peer, page).items[0].attachments?.[0].title).toBe('Map');
  expect(chat(second).lastMessage).toBe('Shared an asset');
  repository.updateChatMessage(room, 'owned-message', { attachments: [] });
  repository.updateChatMessage(room, 'owned-message', { deleted: true });
  expect(chat(second).lastMessage).toContain('deleted a message');
  expect(repository.updateChatMessage(room, 'owned-message', { text: 'restore' })?.text).toBe('');
 });

 it('requires explicit whole-channel intent if a restored receipt has no message identifiers', () => {
  const sender = thread('legacy-read');
  const recipient = thread('legacy-read', {ownerUserId: second});
  repository.appendChatMessage(sender, message('one'));
  const restored = JSON.parse(`{"userId":"${second}","readAtIso":"2026-10-12T10:00:00Z"}`);
  expect(repository.markChatRead(recipient, restored.userId, restored.messageIds)).toBeNull();
  expect(repository.queryChatItemById(second, 'legacy-read')?.unread).toBe(1);
  expect(repository.markChatRead(recipient, restored.userId, restored.messageIds, true))
   .toMatchObject({messageIds: ['one'], unread: 0});
 });

 it('applies the first reaction with a workspace mapper that preserves absent optional collections', () => {
  class SparseMessages extends LocalChatMessageMapper {
   static override toDto(record: ChatMessageRecord): ChatMessageDto {
    const dto = super.toDto(record);
    if (!record.reactions) delete dto.reactions;
    if (!record.attachments) delete dto.attachments;
    return dto;
   }
  }
  class SparseHistory extends LocalChatsRepository {
   protected override get messageMapper() { return SparseMessages; }
  }
  const history = TestBed.runInInjectionContext(() => new SparseHistory());
  const sender = thread('sparse'), recipient = thread('sparse', {ownerUserId: second});
  history.appendChatMessage(sender, message('first'));
  for (const owner of [first, second]) {
   const key = state.chatMessages.idsByChatKey[owner + ':sparse'][0];
   Reflect.deleteProperty(state.chatMessages.byId[key], 'reactions');
  }
  expect(history.queryChatMessagesPage(recipient, page).items[0].reactions).toBeUndefined();
  history.appendChatMessage(sender, message('second'));
  const sparse = state.chatMessages.byId[first + ':sparse:second'];
  Reflect.deleteProperty(sparse, 'attachments');
  expect(history.updateChatMessage(sender, 'second', {attachments: []})?.attachments).toEqual([]);
  history.updateChatMessage(recipient, 'first', {reactionEmoji: '👍'});
  for (const copy of [sender, recipient]) {
   expect(history.queryChatMessagesPage(copy, page).items.find(row => row.id === 'first')?.reactions)
    .toMatchObject([{userId: second, emoji: '👍'}]);
  }
 });

 it('marks the entire channel by owner and type, without replaying duplicate or self receipts', () => {
  const room = thread('channel', { channelType: 'appSupport', ownerId: 'owner' });
  const peer = thread('channel', { ownerUserId: second, channelType: 'appSupport', ownerId: 'owner' });
  repository.appendChatMessage(room, message('one'));
  repository.appendChatMessage(room, message('two'));
  expect(repository.markChatRead(room, first, ['one'])).toBeNull();
  const supportCases = { all: 3, pending: 2, picked: 1 };
  state.users.byId[second].activities.chat!.supportCases = supportCases;
  const partial = repository.markChatRead(peer, second, ['one', 'one', 'missing', ' ']);
  expect(partial).toMatchObject({ messageIds: ['one'], unread: 1, reader: { id: second } });
  expect(repository.markChatRead(peer, second, ['one'])).toBeNull();
  const all = repository.markChatRead({ ...peer, id: '' }, second, [], true);
  expect(all).toMatchObject({ messageIds: ['two'], unread: 0 });
  expect(state.users.byId[second].activities.chat?.supportCases).toEqual(supportCases);
  expect(repository.markChatRead(peer, second, [], true)).toBeNull();
  expect(repository.queryChatMessagesPage(room, page).items.map(item => item.readBy.map(reader => reader.id)))
   .toEqual([[second], [second]]);
 });

 it('rejects unknown chat identities and message IDs without modifying persisted history', () => {
  const room = chat();
  const ghost = { ...room, id: 'gone' };
  const before = structuredClone(state.chatMessages);
  expect(repository.appendChatMessage(ghost, message())).toBeNull();
  expect(repository.updateChatMessage(ghost, 'unknown', { deleted: true })).toBeNull();
  expect(repository.updateChatMessage(room, ' ', { text: 'x' })).toBeNull();
  expect(repository.updateChatMessage(room, 'unknown', { deleted: true })).toBeNull();
  expect(repository.queryChatMessagesPage({ ...room, ownerUserId: '' } as ChatThreadRecord, page).total).toBe(0);
  expect(repository.markChatRead(ghost, first, ['unknown'])).toBeNull();
  expect(repository.markChatRead(room, '', ['unknown'])).toBeNull();
  expect(repository.markChatRead({ ...room, id: '', ownerId: '' }, first, ['unknown'])).toBeNull();
  expect(repository.markChatRead(room, first, [])).toBeNull();
  expect(state.chatMessages).toEqual(before);
 });

 it('propagates a failed flush to the caller and permits another persistence attempt', async () => {
  const flush = vi.spyOn(TestBed.inject(LocalMemoryDb), 'flushToIndexedDb')
   .mockRejectedValueOnce(new Error('Storage unavailable'));
  repository.appendChatMessage(chat(), message());
  await expect(repository.flushToIndexedDb()).rejects.toThrow('Storage unavailable');
  await repository.flushToIndexedDb();
  expect(flush).toHaveBeenCalledTimes(2);
  expect(repository.queryChatMessagesPage(chat(), page).items.filter(item => item.id === message().id)).toHaveLength(1);
 });

 it('maintains total and category counters exactly once per unique send and read, including legacy empty counters', () => {
  const sender = thread('support', { channelType: 'appSupport' });
  const receiver = thread('support', { ownerUserId: second, channelType: 'appSupport' });
  state.users.byId[second].activities = { notifications: 5 };
  const counts = () => state.users.byId[second].activities;
  for (const id of ['a', 'a', 'b']) repository.appendChatMessage(sender, message(id));
  expect(counts()).toEqual({ notifications: 5, chats: 2, chat: { all: 2, appSupport: 2, contacts: 0 } });
  expect(repository.queryChatItemById(first, 'support')?.unread).toBe(0);
  expect(repository.queryChatItemById(second, 'support')?.unread).toBe(2);
  expect(repository.markChatRead(receiver, second, ['a', 'a'])).toMatchObject({ unread: 1, messageIds: ['a'] });
  expect(repository.markChatRead(receiver, second, ['a'])).toBeNull();
  expect(counts()).toEqual({ notifications: 5, chats: 1, chat: { all: 1, appSupport: 1, contacts: 0 } });
  expect(repository.markChatRead(receiver, second, [], true)).toMatchObject({ unread: 0, messageIds: ['b'] });
  expect(counts()).toEqual({ notifications: 5, chats: 0, chat: { all: 0, appSupport: 0, contacts: 0 } });
 });

 it('clears a stale whole-channel badge with no locally retained messages, without touching unrelated counts', () => {
  const room = thread('old', { channelType: 'contact', unread: 2, ownerId: 'legacy' });
  state.users.byId[first].activities = { chats: 4, chat: { contacts: 2, appSupport: 2 } };
  expect(repository.queryChatMessagesPage(room, { page: 0, pageSize: 0 })).toEqual({ items: [], total: 0, nextCursor: null });
  const receipt = repository.markChatRead({ ...room, ownerId: 'old-key' }, first, [], true);
  expect(receipt).toMatchObject({ messageIds: [], unread: 0 });
  expect(state.users.byId[first].activities).toEqual({ chats: 2, chat: { all: 2, contacts: 0, appSupport: 2 } });
  expect(repository.markChatRead(room, first, [], true)).toBeNull();
 });

 it('orders a restored message without a timestamp just after the existing conversation', () => {
  const room = thread('undated');
  const firstItem = message('dated');
  repository.appendChatMessage(room, firstItem);
  const legacy = message('undated');
  Reflect.deleteProperty(legacy, 'sentAtIso');
  const appended = repository.appendChatMessage(room, legacy)!;
  expect(new Date(appended.sentAtIso!).getTime() - new Date(firstItem.sentAtIso!).getTime()).toBe(60_000);
  expect(repository.queryChatMessagesPage(room, page).items.map(item => item.id)).toEqual(['undated', 'dated']);
 });

 it('ranks an incomplete restored thread below the known participants in a relevant feed', () => {
  const old = thread('old', {channelType: 'case', ownerId: 'archived'});
  Reflect.deleteProperty(old, 'memberIds');
  thread('current', {channelType: 'case'});
  const feed = repository.queryActivitiesChatPage(first, {page: 0, pageSize: 1,
   filters: {chatContextFilter: 'cases', secondaryFilter: 'relevant'}});
  expect(feed.total).toBe(2);
  expect(feed.items.map(item => item.id)).toEqual(['current']);
  expect(LocalChatThreadMapper.toMap([old]).get('archived')?.memberIds).toEqual([]);
 });

 it('reconciles an incomplete receipt across owner copies without replacing an earlier reader snapshot', () => {
  const sender = thread('copies'), recipient = thread('copies', {ownerUserId: second});
  repository.appendChatMessage(sender, message('one'));
  const senderKey = state.chatMessages.idsByChatKey[first + ':copies'][0];
  const recipientKey = state.chatMessages.idsByChatKey[second + ':copies'][0];
  const historical = {userId: second, initials: 'OLD', gender: 'woman' as const, imageUrl: '/earlier.jpg'};
  state.chatMessages.byId[senderKey].readBy.push(historical);
  const ids = [...state.chatMessages.ids];
  const receipt = repository.markChatRead(recipient, second, ['  one  ', '', 'one']);
  expect(receipt).toMatchObject({messageIds: ['one'], unread: 0, reader: {id: second}});
  expect(state.chatMessages.byId[senderKey].readBy).toEqual([historical]);
  expect(state.chatMessages.byId[recipientKey].readBy).toMatchObject([{userId: second}]);
  expect(state.chatMessages.ids).toEqual(ids);
  expect(repository.markChatRead(recipient, second, ['one'])).toBeNull();
 });

 it('acknowledges a recipient copy even when the sender has cleared the corresponding local history', () => {
  const sender = thread('partial'), recipient = thread('partial', {ownerUserId: second});
  repository.appendChatMessage(sender, message('earlier'));
  const recordId = state.chatMessages.idsByChatKey[first + ':partial'][0];
  delete state.chatMessages.byId[recordId];
  expect(repository.markChatRead(recipient, second, ['earlier'])).toMatchObject({unread: 0, messageIds: ['earlier']});
  expect(state.chatMessages.byId[recordId]).toBeUndefined();
  expect(repository.queryChatMessagesPage(recipient, page).items[0].readBy).toMatchObject([{id: second}]);
 });

 it('keeps restored receipt lists free of the sender and rehydrates missing legacy read history on the next read', () => {
  const sender = thread('legacy'), recipient = thread('legacy', {ownerUserId: second});
  repository.appendChatMessage(sender, {...message('legacy-item'), readBy: [message().senderAvatar]});
  expect(repository.queryChatMessagesPage(sender, page).items[0].readBy).toEqual([]);
  for (const owner of [first, second]) {
   const key = state.chatMessages.idsByChatKey[owner + ':legacy'][0];
   // Older persisted rows may predate the readBy collection.
   Reflect.deleteProperty(state.chatMessages.byId[key], 'readBy');
  }
  expect(repository.markChatRead(recipient, second, ['legacy-item'])).toMatchObject({unread: 0});
  for (const room of [sender, recipient]) {
   expect(repository.queryChatMessagesPage(room, page).items[0].readBy).toMatchObject([{id: second}]);
  }
 });

 it('reads a historical message with no receipt collection before the next write', () => {
  const sender = thread('before-receipts'), recipient = thread('before-receipts', { ownerUserId: second });
  repository.appendChatMessage(sender, message('previous'));
  const key = state.chatMessages.idsByChatKey[second + ':before-receipts'][0];
  const stored = state.chatMessages.byId[key];
  Reflect.deleteProperty(stored, 'readBy');
  expect(repository.queryChatMessagesPage(recipient, page).items[0]).toMatchObject({ id: 'previous', readBy: [] });
  expect(stored).not.toHaveProperty('readBy');
  expect(repository.markChatRead(recipient, ' ' + second + ' ', [' previous ', 'previous', '  ']))
    .toMatchObject({ unread: 0, messageIds: ['previous'] });
  expect(repository.queryChatMessagesPage(sender, page).items[0].readBy).toMatchObject([{ id: second }]);
 });

 it('keeps valid range bounds when a restored feed contains an invalid date filter', () => {
  thread('early', {channelType: 'campaign', dateIso: '2026-03-10T12:00:00Z'});
  thread('late', {channelType: 'campaign', dateIso: '2026-04-04T12:00:00Z'});
  const filters = {chatContextFilter: 'campaign' as const};
  expect(repository.queryActivitiesChatPage(first, {...page, filters, rangeStart: 'invalid', rangeEnd: '2026-04-01'})
   .items.map(record => record.id)).toEqual(['early']);
  expect(repository.queryActivitiesChatPage(first, {...page, filters, rangeStart: '2026-04-01', rangeEnd: 'invalid'})
   .items.map(record => record.id)).toEqual(['late']);
 });

 it('does not propagate an invalid unread counter when appending the next message', () => {
  const room = thread('recovered', {unread: Number.NaN});
  const peer = thread('recovered', {ownerUserId: second, unread: Number.NaN});
  repository.appendChatMessage(room, message('new'));
  expect(repository.queryChatItemById(first, room.id)?.unread).toBe(0);
  expect(repository.queryChatItemById(second, peer.id)?.unread).toBe(1);
 });

 it('retains the original sender history when an older message has no copy for a later participant', () => {
  const sender = thread('room');
  repository.appendChatMessage(sender, message('before'));
  const later = thread('room', { ownerUserId: second });
  repository.appendChatMessage(sender, message('after'));
  repository.updateChatMessage(sender, 'before', { text: 'Updated history' });
  expect(repository.queryChatMessagesPage(later, page).items.map(item => item.id)).toEqual(['after']);
  expect(repository.queryChatMessagesPage(sender, page).items.map(item => item.text)).toEqual(['Saved message', 'Updated history']);
  expect(repository.queryChatItemById(first, 'room')?.lastMessage).toBe('Saved message');
  expect(repository.queryChatItemById(second, 'room')?.lastMessage).toBe('Saved message');
 });

 it('retains a historical participant identity without inventing a missing profile or changing other user counters', () => {
  const sender = thread('archive', { channelType: 'supportCase' });
  const receiver = thread('archive', { ownerUserId: 'former', channelType: 'supportCase' });
  const originalUsers = state.users;
  repository.appendChatMessage(sender, message());
  expect(repository.updateChatMessage(receiver, message().id, { reactionEmoji: '👍' })?.reactions)
   .toMatchObject([{ userId: 'former', userName: 'former', userInitials: 'FO', emoji: '👍' }]);
  expect(repository.markChatRead(receiver, 'former', [message().id]))
   .toMatchObject({ unread: 0, reader: { id: 'former', initials: 'FO', imageUrl: '' } });
  expect(state.users).toBe(originalUsers);
  expect(state.users.byId['former']).toBeUndefined();
  expect(repository.queryChatMessagesPage(sender, page).items[0].readBy).toMatchObject([{ id: 'former' }]);
 });

 it.each(['edit', 'read'])('does not resurrect a conversation removed before a %s transaction applies', action => {
  const sender = thread('removed'), receiver = thread('removed', { ownerUserId: second });
  repository.appendChatMessage(sender, message());
  const originalMessages = state.chatMessages, originalUsers = state.users;
  vi.spyOn(TestBed.inject(LocalMemoryDb), 'write').mockImplementationOnce(update => {
   state = update({ ...state, chats: { byId: {}, ids: [] } });
  });
  const result = action === 'edit' ? repository.updateChatMessage(sender, message().id, { text: 'Late edit' })
   : repository.markChatRead(receiver, second, [message().id]);
  expect(result).toBeNull();
  expect(state.chats.ids).toEqual([]);
  expect(state.chatMessages).toBe(originalMessages);
  expect(state.users).toBe(originalUsers);
 });

 it('prefers the administrator copy even when an unassigned participant copy is indexed later', () => {
  state.users.byId[first].admin = true;
  thread('help', { channelType: 'supportCase', title: 'Private queue', supportCase: { status: 'pending' } });
  thread('help', { channelType: 'supportCase', ownerUserId: second, title: 'Participant', supportCase: { status: 'pending' } });
  const result = repository.queryActivitiesChatPage(first, { ...page,
   filters: { adminServiceOnly: true, chatContextFilter: 'service', supportCaseFilter: 'pending' }
  });
  expect(result.total).toBe(1);
  expect(result.items[0]).toMatchObject({ title: 'Private queue', ownerUserId: first });
  expect(result.items[0].supportCase?.assignee).toBeUndefined();
 });

 it.each(['relevant', 'recent'] as const)('paginates undated channels without dropping them from an unbounded %s feed', secondaryFilter => {
  for (let i = 0; i < 12; i++) thread('case-' + i, { channelType: 'case', dateIso: undefined });
  const query = { page: 0, pageSize: 0, filters: { secondaryFilter, chatContextFilter: 'cases' as const } };
  const initial = repository.queryActivitiesChatPage(first, query);
  expect(initial).toMatchObject({ total: 12, nextCursor: '10' });
  expect(initial.items).toHaveLength(10);
  const rest = repository.queryActivitiesChatPage(first, { ...query, cursor: initial.nextCursor });
  expect(rest.items).toHaveLength(2);
  expect(new Set([...initial.items, ...rest.items].map(row => row.id)).size).toBe(12);
  expect(repository.queryActivitiesChatPage(first, { ...query, rangeEnd: '2026-03-10' }).items).toEqual([]);
 });

 it('retains the saved channel preview and acknowledges available rows when the newest indexed message has not loaded', () => {
  const sender = thread('restored');
  const recipient = thread('restored', { ownerUserId: second });
  repository.appendChatMessage(sender, message('earlier'));
  repository.appendChatMessage(sender, { ...message('newer'), text: 'Newer preview' });
  for (const owner of [first, second]) {
   const ids = state.chatMessages.idsByChatKey[owner + ':restored'];
   delete state.chatMessages.byId[ids[ids.length - 1]];
  }
  expect(repository.updateChatMessage(sender, 'earlier', { text: 'Old correction' })?.text).toBe('Old correction');
  for (const owner of [first, second]) {
   expect(repository.queryChatItemById(owner, 'restored')?.lastMessage).toBe('Newer preview');
  }
  state.users.byId[second].activities = { notifications: 2 };
  expect(repository.markChatRead(recipient, second, [], true)).toMatchObject({ messageIds: ['earlier'], unread: 0 });
  expect(state.users.byId[second].activities).toMatchObject({ notifications: 2, chats: 0 });
  expect(repository.queryChatMessagesPage(sender, page).items).toMatchObject([{ text: 'Old correction', readBy: [{ id: second }] }]);
 });

 it('distinguishes channels sharing an owner and does not acknowledge the wrong channel without a matching type', () => {
  const archived = thread('old-activity', { ownerId: 'event-1', unread: 1 });
  const active = thread('new-activity', { ownerId: 'event-1', channelType: 'mainEvent', unread: 2 });
  expect(repository.markChatRead({ ...active, id: '', channelType: 'campaign' }, first, [], true)).toBeNull();
  expect(repository.markChatRead({ ...active, id: '' }, first, [], true)).toMatchObject({ unread: 0 });
  expect(repository.queryChatItemById(first, active.id)?.unread).toBe(0);
  expect(repository.queryChatItemById(first, archived.id)?.unread).toBe(1);
 });

 it('uses the reacting participant profile for both copies and keeps a historical deletion label when the actor was not saved', () => {
  const sender = thread('history');
  const recipient = thread('history', { ownerUserId: second });
  state.users.byId[second].gender = 'woman';
  repository.appendChatMessage(sender, message('reply'));
  const reaction = repository.updateChatMessage(recipient, 'reply', { reactionEmoji: '☀️' });
  expect(reaction?.reactions).toMatchObject([{ userId: second, userGender: 'woman', emoji: '☀️' }]);
  repository.appendChatMessage(sender, { ...message('removed'), text: '', deletedAtIso: '2026-10-12T10:00:00Z' });
  repository.updateChatMessage(sender, 'reply', { pinned: true });
  expect(repository.queryChatItemById(second, 'history')?.lastMessage).toBe('Alex Morgan deleted a message');
 });

 it('removes the image preview, reply and edit metadata for both participants when the sender deletes a pinned photo', () => {
  const sender = chat(), receiver = chat(second);
  const original = message('original');
  repository.appendChatMessage(sender, original);
  repository.appendChatMessage(sender, {
   ...message('photo'), text: '', replyTo: { id: original.id, sender: original.sender, text: original.text },
   attachments: [{ id: 'image', type: 'image', title: 'Trail', url: '/media/trail.jpg' }]
  });
  expect(repository.queryChatItemById(second, sender.id)?.lastMessage).toBe('Sent an image');
  repository.updateChatMessage(sender, 'photo', { text: 'Updated caption' });
  repository.updateChatMessage(receiver, 'photo', { pinned: true });
  repository.updateChatMessage(receiver, 'photo', { reactionEmoji: '👍' });
  repository.markChatRead(receiver, second, ['photo']);
  const deleted = repository.updateChatMessage(sender, 'photo', { deleted: true });
  const expected = {
   id: 'photo', text: '', deletedByUserId: first, deletedAtIso: expect.any(String),
   replyTo: null, attachments: [], reactions: [], readBy: [],
   pinnedAtIso: null, pinnedByUserId: null, editedAtIso: null
  };
  const views = [sender, receiver].map(owner => ({
   preview: repository.queryChatItemById(owner.ownerUserId, owner.id)?.lastMessage,
   photo: repository.queryChatMessagesPage(owner, page).items.find(row => row.id === 'photo')
  }));
  expect({ deleted, views }).toMatchObject({
   deleted: expected, views: [
    { preview: expect.stringMatching(/deleted a message/i), photo: { ...expected, mine: true } },
    { preview: expect.stringMatching(/deleted a message/i), photo: { ...expected, mine: false } }
   ]
  });
 });
});
