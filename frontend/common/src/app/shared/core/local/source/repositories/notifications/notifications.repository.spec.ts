import { NotificationSeeder, SeedNotificationsRepository } from '../../../seed/repositories/notifications/notifications-seed.repository';
import notifications from '../../../seed/data/notifications.json';
import { LocalNotificationMapper } from '../../mappers/notifications/notification.mapper';
import { TestBed } from '@platform/testing';
import { LocalMemoryDb } from '../../../../common/app.db';
import type { AppMemorySchema } from '../../../common/memory.schema';
import { UserDto } from '../../../../contracts/accounts/user.interface';
import type { NotificationRecord } from '../../entity/notifications/notification.entity';
import { LocalNotificationsRepository } from './notifications.repository';

describe('selected native notification mutations',()=>{
 let state:AppMemorySchema,repo:LocalNotificationsRepository;
 const notification=(id:string,recipientUserId='alice'):NotificationRecord=>({id,recipientUserId,kind:'chat-message',category:'chat',title:'Message',message:id,createdAtIso:'2026-10-11T10:00:00Z',sourceType:'chat',sourceId:'chat',payload:{messageId:id},revision:1});
 beforeEach(()=>{
  state={users:{ids:['alice','bob'],byId:{alice:{...new UserDto(),id:'alice'},bob:{...new UserDto(),id:'bob'}}},notifications:{byId:{},ids:[],idsByRecipientUserId:{},mutedByUserId:{},seededUserIds:[]}} as unknown as AppMemorySchema;
  TestBed.configureTestingModule({providers:[{provide:LocalMemoryDb,useValue:{read:()=>state,write:(fn:(state:AppMemorySchema)=>AppMemorySchema)=>state=fn(state)}}]});
  repo=TestBed.inject(LocalNotificationsRepository);
 });
 afterEach(()=>TestBed.resetTestingModule());
 it('removes blocked alerts from open lists and restores the unread state only after both unblock', () => {
  repo.append([{...notification('one'),senderUserId:'bob'},notification('system')]);
  const sync = () => repo.sync('alice',{bucket:'all',limit:2,knownItems:[{id:'one',revision:1}],loadedTail:null});
  state.users.byId['bob'].blockedUserIds=['alice'];
  expect(repo.appendAggregated({ ...notification('hidden'), senderUserId: 'bob' })).toBeNull();
  repo.refreshCounts('bob','alice');
  expect(state.users.byId['alice'].activities.notifications).toBe(1);
  expect(sync()).toMatchObject({total:1,unreadCount:1,removedIds:['one']});
  expect(repo.markRead('alice','one')).toBeNull();
  expect(repo.append([{...notification('two'),senderUserId:'bob'}])).toEqual([]);
  state.users.byId['alice'].blockedUserIds=['bob'];
  state.users.byId['bob'].blockedUserIds=[];
  expect(repo.queryPage('alice',{page:0,pageSize:1,filters:{bucket:'all'}}).records[0].id).toBe('system');
  state.users.byId['alice'].blockedUserIds=[];
  expect(repo.isUnread('alice','one')).toBe(true);
  expect(sync()).toMatchObject({total:2,unreadCount:2,removedIds:[]});
 });
 it('seeds an alert without an optional payload and keeps it detached from the source', () => {
  const alert = {...notification('welcome'), payload: undefined};
  const db = TestBed.inject(LocalMemoryDb);
  class WelcomeSeeder extends NotificationSeeder<AppMemorySchema> {
   protected readonly memoryDb = db;
   protected version() { return 'welcome-v1'; }
   protected records() { return [alert]; }
  }
  expect(new WelcomeSeeder().seedForUser('alice')).toBe(true);
  alert.title = 'New title';
  expect(state.notifications.byId['welcome']).toMatchObject({title: 'Message', payload: null});
  expect(repo.unreadCount('alice')).toBe(1);
 });

 it('treats a restored aggregation without a count as one earlier occurrence', () => {
  const payload = {notification_aggregation_key: 'room'};
  repo.append([{...notification('one'), payload}]);
  Reflect.deleteProperty(state.notifications.byId['one'], 'occurrenceCount');
  expect(repo.appendAggregated({...notification('two'), payload})).toMatchObject({id: 'one', occurrenceCount: 2});
  expect(repo.unreadCount('alice')).toBe(1);
 });

 it('recovers a zeroed aggregation counter without adding a second unread row', () => {
  const payload = {notification_aggregation_key: 'legacy-group'};
  repo.append([{...notification('first'), payload}]);
  state.notifications.byId['first'].occurrenceCount = 0;
  expect(repo.appendAggregated({...notification('second'), payload})).toMatchObject({
   id: 'first', message: 'second', occurrenceCount: 2
  });
  expect(repo.unreadCount('alice')).toBe(1);
  expect(state.notifications.ids).toEqual(['first']);
 });

 it('ignores a chat read receipt for a user without a local inbox', () => {
  repo.append([notification('one')]);
  expect(repo.markUnreadBySource('bob', 'chat-message', 'chat', 'chat')).toBe(0);
  expect(repo.isUnread('alice', 'one')).toBe(true);
 });

 it('keeps retries idempotent and forbids reading another account notification',()=>{
  repo.append([notification('a'),notification('a'),notification('b','bob')]);
  expect(repo.unreadCount('alice')).toBe(1);expect(state.users.byId['alice'].activities.notifications).toBe(1);
  expect(repo.markRead('bob','a')).toBeNull();
  repo.markRead('alice','a');repo.markRead('alice','a');
  expect(repo.unreadCount('alice')).toBe(0);expect(repo.unreadCount('bob')).toBe(1);
 });
 it('keeps stable cursor pages and reconciles read rows through delta sync',()=>{
  repo.append([notification('a'),notification('b'),notification('c')]);
  const first=repo.queryPage('alice',{page:0,pageSize:2,filters:{bucket:'new'}});
  const next=repo.queryPage('alice',{page:1,pageSize:2,cursor:first.nextCursor,filters:{bucket:'new'}});
  expect(new Set([...first.records,...next.records].map(x=>x.id)).size).toBe(3);
  const read=first.records[0];repo.markRead('alice',read.id);
  const delta=repo.sync('alice',{bucket:'new',limit:2,knownItems:first.records.map(x=>({id:x.id,revision:x.revision??1})),loadedTail:null});
  expect(delta.removedIds).toContain(read.id);expect(delta.total).toBe(2);expect(delta.unreadCount).toBe(2);
 });
 it('does not recreate a removed notification while acknowledging a chat read', () => {
  repo.append([notification('one'), notification('two')]);
  vi.spyOn(TestBed.inject(LocalMemoryDb), 'write').mockImplementationOnce(update => {
   const current = state.notifications;
   state = update({...state, notifications: {...current, ids: ['two'], byId: {two: current.byId['two']},
    idsByRecipientUserId: {alice: ['two']}}});
  });
  repo.markUnreadBySource('alice', 'chat-message', 'chat', 'chat');
  expect(state.notifications.byId['one']).toBeUndefined();
  expect(state.notifications.byId['two'].readAtIso).toBeTruthy();
  expect(repo.unreadCount('alice')).toBe(0);
 });

 it('marks only the matching chat message and preserves other notifications',()=>{
  repo.append([notification('a'),notification('b'),{...notification('c'),sourceId:'other-chat'}]);
  repo.markUnreadBySource('alice','chat-message','chat','chat',['a']);
  expect(repo.isUnread('alice','a')).toBe(false);expect(repo.isUnread('alice','b')).toBe(true);
  repo.markUnreadBySource('alice','chat-message','chat','chat');
  expect(repo.unreadCount('alice')).toBe(1);expect(repo.isUnread('alice','c')).toBe(true);
 });
 it('muting changes preferences without deleting rows or their unread count',()=>{
  repo.append([notification('a')]);repo.setMuted('alice',true);
  expect(repo.muted('alice')).toBe(true);expect(state.users.byId['alice'].notificationPreferences?.muted).toBe(true);
  expect(repo.unreadCount('alice')).toBe(1);expect(repo.queryPage('alice',{page:0,pageSize:20,filters:{bucket:'new'}}).records).toHaveLength(1);
 });

 it('reopens a read aggregation in place with a new revision, without mixing recipients or incrementing unread twice', () => {
  const grouped = (id: string, user = 'alice') => ({ ...notification(id, user), payload: { notification_aggregation_key: 'room' } });
  expect(repo.appendAggregated(grouped('first'))).toMatchObject({ id: 'first', occurrenceCount: 1 });
  repo.markRead('alice', 'first');
  const revision = state.notifications.byId['first'].revision!;
  expect(repo.appendAggregated(grouped('second'))).toMatchObject({
   id: 'first', message: 'second', readAtIso: null, occurrenceCount: 2, revision: revision + 1
  });
  expect(repo.appendAggregated(grouped('third'))?.occurrenceCount).toBe(3);
  repo.appendAggregated(grouped('other', 'bob'));
  expect(repo.unreadCount('alice')).toBe(1);
  expect(state.users.byId['alice'].activities.notifications).toBe(1);
  expect(repo.unreadCount('bob')).toBe(1);
  expect(state.notifications.ids).toEqual(['first', 'other']);
  expect(repo.appendAggregated(notification('first'))).toBeNull();
  expect(repo.appendAggregated(grouped('invalid', ' '))).toBeNull();
  expect(repo.append([notification(' '), notification('first')])).toEqual([]);
 });

 it('uses the same workspace boundary for pages and sync while keeping unread counts account-wide', () => {
  repo.append([notification('a'), { ...notification('b'), payload: { workspaceGroupId: 'team' } },
   { ...notification('c'), payload: { workspaceGroupId: 'team' } }, notification('d', 'bob')]);
  const filter = (workspace: string) => ({ bucket: 'all' as const, workspace });
  const page = (workspace: string) => repo.queryPage('alice', { page: 0, pageSize: 10, filters: filter(workspace) });
  expect(page('main')).toMatchObject({ records: [{ id: 'a' }], total: 1, unreadCount: 3 });
  expect(page('team').records.map(row => row.id)).toEqual(['c', 'b']);
  expect(page('all').total).toBe(3);
  const knownItems = [{ id: 'a', revision: 1 }, { id: 'b', revision: 1 }];
  repo.markRead('alice', 'b');
  const team = repo.sync('alice', { ...filter('team'), limit: 1, loadedTail: notification('c'), knownItems });
  expect(team.removedIds).toEqual(['a']);
  expect(team.upserts.map(row => row.id).sort()).toEqual(['b', 'c']);
  expect(team).toMatchObject({ total: 2, unreadCount: 2 });
  expect(repo.sync('alice', { ...filter('main'), limit: 1, loadedTail: notification('a'), knownItems }))
   .toMatchObject({ total: 1, upserts: [], removedIds: ['b'] });
 });

 it('accepts URL-encoded cursors, rejects corrupt boundaries and never reuses a cursor across buckets', () => {
  repo.append([notification('a'), notification('b'), notification('c')]);
  const page = (cursor: string | null, bucket: 'all' | 'new' = 'all') =>
   repo.queryPage('alice', { page: 0, pageSize: 1, cursor, filters: { bucket } });
  const cursor = (id: string, createdAtIso = notification('a').createdAtIso, bucket = 'all') =>
   encodeURIComponent(JSON.stringify({ bucket, id, createdAtIso }));
  expect(page(cursor('b')).records[0].id).toBe('a');
  expect(page(cursor('a')).records).toEqual([]);
  expect(page(cursor('b'), 'new').records[0].id).toBe('c');
  for (const invalid of ['invalid!', cursor('b', 'invalid'), cursor(''), cursor('b', 'today', 'other')]) {
   expect(page(invalid).records[0].id).toBe('c');
  }
  const encoder = vi.spyOn(globalThis, 'btoa').mockImplementationOnce(() => { throw new Error('unavailable'); });
  try {
   const first = page(null);
   expect(JSON.parse(decodeURIComponent(first.nextCursor!))).toMatchObject({ bucket: 'all', id: 'c' });
   expect(page(first.nextCursor).records[0].id).toBe('b');
  } finally { encoder.mockRestore(); }
 });

 it('normalizes persisted metadata and snapshots payloads independently on both sides of the DTO boundary', () => {
  const source = { ...notification('a'), revision: 0, senderUserId: 'bob', senderName: 'Bob', senderAvatarUrl: '/bob.png',
   readAtIso: '2026-10-11T11:00:00Z', actionPath: '/home', payload: { messageId: 'a' } };
  const record = LocalNotificationMapper.toRecord(source);
  source.payload.messageId = 'changed';
  const restored = LocalNotificationMapper.toDto(record);
  expect(restored).toMatchObject({ revision: 1, senderUserId: 'bob', payload: { messageId: 'a' } });
  expect(restored.payload).not.toBe(record.payload);
  const legacy = LocalNotificationMapper.toRecord({ ...notification('legacy'), payload: null, revision: 2.8 });
  expect(LocalNotificationMapper.toDtoPage({ records: [legacy], total: -1, unreadCount: -2, nextCursor: ' ', muted: false }))
   .toMatchObject({ records: [{ payload: null, senderName: null, readAtIso: null, revision: 2 }], nextCursor: null, total: 0, unreadCount: 0 });
 });

 it('reconciles an empty account without retaining rows from the previously active inbox', () => {
  repo.append([notification('shared')]);
  expect(repo.queryPage('bob', { page: 0, pageSize: 0 })).toEqual({
   records: [], total: 0, unreadCount: 0, muted: false, nextCursor: null
  });
  expect(repo.sync('bob', { bucket: 'all', knownItems: [{ id: 'shared', revision: 1 }], loadedTail: null, limit: 0 }))
   .toEqual({ upserts: [], removedIds: ['shared'], total: 0, unreadCount: 0, muted: false });
  expect(repo.markRead('  ', 'shared')).toBeNull();
  expect(repo.markRead('alice', '')).toBeNull();
  expect(repo.setMuted(' ', true)).toBe(false);
  expect(state.notifications.mutedByUserId).toEqual({});
  expect(repo.isUnread('alice', 'shared')).toBe(true);
 });

 it('reads legacy revisions consistently across pages, updates and notification synchronization', () => {
  repo.append([notification('old'), { ...notification('fresh'), createdAtIso: '2026-10-12T10:00:00Z' }]);
  // Persisted records from before revisions and chat payloads were introduced.
  delete state.notifications.byId['old'].revision;
  state.notifications.byId['old'].payload = null;
  state.notifications.byId['fresh'].revision = 0;
  const known = { bucket: 'all' as const, limit: 0, loadedTail: null,
   knownItems: [{ id: 'old', revision: 0 }, { id: 'fresh', revision: 1 }] };
  expect(repo.queryPage('alice', { page: 0, pageSize: 0 }).records)
   .toMatchObject([{ id: 'fresh', revision: 1 }, { id: 'old', revision: 1, payload: null }]);
  expect(repo.sync('alice', known)).toMatchObject({ upserts: [], removedIds: [], unreadCount: 2 });
  expect(repo.markUnreadBySource('alice', 'chat-message', 'chat', 'chat', ['fresh'])).toBe(1);
  expect(repo.isUnread('alice', 'old')).toBe(true);
  expect(repo.markRead('alice', 'old')).toMatchObject({ revision: 2 });
  expect(repo.sync('alice', known)).toMatchObject({
   upserts: [{ id: 'old', revision: 2 }, { id: 'fresh', revision: 2 }], removedIds: [], unreadCount: 0
  });
 });

 it('continues a legacy aggregation without counting unrelated rows or creating duplicate notices', () => {
  const group = { notification_aggregation_key: 'chat:one' };
  repo.append([{ ...notification('ungrouped'), payload: null }, { ...notification('room'), payload: group }]);
  delete state.notifications.byId['room'].revision;
  expect(repo.appendAggregated({ ...notification('next'), payload: group }))
   .toMatchObject({ id: 'room', revision: 2, occurrenceCount: 2 });
  expect(repo.appendAggregated({ ...notification('ungrouped'), payload: { notification_aggregation_key: 'other' } })).toBeNull();
  expect(repo.unreadCount('alice')).toBe(2);
  expect(state.notifications.ids).toEqual(['ungrouped', 'room']);
 });

 it('falls back to the newest page when a cursor is missing either boundary field', () => {
  repo.append([notification('a'), notification('b')]);
  for (const boundary of [{ id: 'b' }, { createdAtIso: notification('b').createdAtIso }]) {
   const cursor = encodeURIComponent(JSON.stringify({ bucket: 'all', ...boundary }));
   const result = repo.queryPage('alice', { page: 0, pageSize: 1, cursor });
   expect(result.records.map(row => row.id)).toEqual(['b']);
   expect(result.nextCursor).toBeTruthy();
  }
 });

 it('leaves unrelated rows unchanged on invalid source requests and handles notifications for an uncached profile', () => {
  repo.append([notification('x', 'external')]);
  expect(repo.unreadCount('external')).toBe(1);
  for (const field of [0, 1, 2, 3]) {
   const request: [string, string, string, string] = ['external', 'chat-message', 'chat', 'chat'];
   request[field] = ' ';
   expect(repo.markUnreadBySource(...request)).toBe(0);
  }
  expect(repo.markUnreadBySource('external', 'chat-message', 'chat', 'other')).toBe(0);
  repo.setMuted('external', true);
  expect(repo.muted('external')).toBe(true);
  expect(repo.isUnread('external', 'x')).toBe(true);
  expect(state.users.ids).toEqual(['alice', 'bob']);
 });

 it('seeds only matching accounts once and preserves read and mute state when upgrading seed data', () => {
  const seeder = TestBed.inject(SeedNotificationsRepository);
  const { recipientUserId, id } = notifications[0];
  for (const user of [' ', recipientUserId, 'alice']) {
   expect(seeder.seedForUser(user)).toBe(false);
  }
  state.users.byId[recipientUserId] = { ...new UserDto(), id: recipientUserId };
  state.users.ids.push(recipientUserId);
  expect(seeder.seedForUser(' ' + recipientUserId + ' ')).toBe(true);
  expect(state.notifications.ids).toEqual([id]);
  expect(state.users.byId[recipientUserId].activities.notifications).toBe(1);
  expect(repo.isUnread(recipientUserId, id)).toBe(true);
  repo.markRead(recipientUserId, id);
  repo.setMuted(recipientUserId, true);
  const revision = state.notifications.byId[id].revision;
  state.notifications.seededUserIds = ['template-notifications-v0:' + recipientUserId];
  expect(seeder.seedForUser(recipientUserId)).toBe(true);
  expect(seeder.seedForUser(recipientUserId)).toBe(false);
  expect(state.notifications.idsByRecipientUserId[recipientUserId]).toEqual([id]);
  expect(state.notifications.byId[id].revision).toBe(revision);
  expect(state.users.byId[recipientUserId].activities.notifications).toBe(0);
  expect(repo.muted(recipientUserId)).toBe(true);
  expect(repo.isUnread(recipientUserId, id)).toBe(false);
 });

 it('normalizes legacy notices without linked sources and keeps a muted empty page terminal', () => {
  const legacy: NotificationRecord = { id: 'legacy', recipientUserId: 'alice', kind: 'welcome',
   category: 'user', title: 'Welcome', message: 'Hi', createdAtIso: '2026-10-11T00:00:00Z' };
  const expected = { sourceType: null, sourceId: null, revision: 1, payload: null, readAtIso: null };
  expect(LocalNotificationMapper.toDto(legacy)).toMatchObject(expected);
  expect(LocalNotificationMapper.toRecord({ ...legacy, revision: 0 })).toMatchObject(expected);
  const page = { records: [], total: 0, nextCursor: null, unreadCount: 0, muted: true };
  expect(LocalNotificationMapper.toDtoPage(page)).toEqual(page);
 });

 it('counts an existing ungrouped notice as the first occurrence when aggregation starts', () => {
  const payload = { notification_aggregation_key: 'room' };
  repo.append([{ ...notification('first'), payload }]);
  expect(repo.appendAggregated({ ...notification('second'), payload })).toMatchObject({
   id: 'first', message: 'second', occurrenceCount: 2
  });
  expect(repo.unreadCount('alice')).toBe(1);
 });
});
