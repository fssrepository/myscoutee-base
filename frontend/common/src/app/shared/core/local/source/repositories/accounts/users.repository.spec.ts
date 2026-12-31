import { TestBed } from '@platform/testing';
import { LocalMemoryDb } from '../../../../common/app.db';
import { UserDto } from '../../../../contracts/accounts/user.interface';
import { LocalUsersMapper } from '../../mappers/accounts/user.mapper';
import { LocalUsersRepository } from './users.repository';
import { LocalUsersService } from '../../services/accounts/users.service';
import { LocalNotificationsRepository } from '../notifications/notifications.repository';
import { RouteDelayService } from '../../../../base/services/platform/route-delay.service';
import { APP_STORAGE_KEYS } from '../../../../common/storage-scope';
import type { UserRecord, UsersRecordCollection } from '../../entity/accounts/user.entity';

describe('minimal local profile persistence', () => {
  const flush = vi.fn();
  let table: UsersRecordCollection;
  let repository: LocalUsersRepository;

  beforeEach(() => {
    flush.mockReset().mockResolvedValue(undefined);
    table = { byId: {}, ids: [] };
    TestBed.configureTestingModule({ providers: [{
      provide: LocalMemoryDb,
      useValue: {
        whenReady: async () => {},
        flushToIndexedDb: flush,
        read: () => ({ users: table }),
        write: (update: (state: { users: UsersRecordCollection }) => { users: UsersRecordCollection }) => {
          table = update({ users: table }).users;
        }
      }
    }, { provide: LocalNotificationsRepository, useValue: {} },
    { provide: RouteDelayService, useValue: { waitForRouteDelay: async () => {} } }] });
    repository = TestBed.inject(LocalUsersRepository);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    TestBed.resetTestingModule();
    localStorage.removeItem(APP_STORAGE_KEYS.demoCountryCode);
  });

  it('returns a public snapshot without the owner’s private block list', () => {
    repository.upsertUser({ ...new UserDto(), id: 'alice', name: 'Alice' });
    table.byId['alice'].blockedUserIds = ['bob'];
    const profiles = repository.queryAllUsers();
    expect(profiles).toMatchObject([{ id: 'alice', name: 'Alice' }]);
    expect(profiles[0]).not.toHaveProperty('blockedUserIds');
  });

  it('orders equal demo names by stable ID and falls back to the ID when a display name is missing', async () => {
    for (const [id, name] of [['z', 'Alex'], ['a', ' alex '], ['beta', ' ']]) {
      repository.upsertUser({ ...new UserDto(), id, name });
    }
    const service = TestBed.inject(LocalUsersService);
    expect((await service.queryAvailableDemoUsers()).map(user => user.id)).toEqual(['a', 'z', 'beta']);
    const progress = vi.fn();
    await service.prepareUserSession(' ', progress);
    expect(progress).not.toHaveBeenCalled();
    await service.prepareUserSession('beta', progress);
    expect(progress).toHaveBeenCalledExactlyOnceWith({ percent: 100, label: 'Demo session ready', stage: 'sessionReady' });
  });

  it('uses the first stored thumbnail when the leading image slot has been removed', () => {
    const images: string[] = [];
    images[1] = '/profile/large.webp';
    const user = repository.upsertUser({ ...new UserDto(), id: 'alice', images });
    expect(LocalUsersMapper.toSelectorListItem(user).avatarUrl).toBe('/profile/small.webp');
    expect(user.images).toEqual(images);
  });

  it('returns an empty identity for missing cache entries, reads, polling and saves without creating a profile', async () => {
    const service = TestBed.inject(LocalUsersService);
    expect(service.peekCachedUserById(' ')).toBeNull();
    expect(service.peekCachedUserById('absent')).toBeNull();
    expect(await service.queryUserById()).toEqual({ user: null });
    expect(await service.queryUserRealtimeLongPoll('absent')).toBeNull();
    expect(await service.saveUserProfile({ ...new UserDto(), id: ' ' })).toBeNull();
    expect(await service.deleteUser({ userId: 'absent' })).toEqual({ submitted: true, message: null });
    expect(flush).not.toHaveBeenCalled();
    expect(table.ids).toEqual([]);
  });

  it('changes the realtime cursor for a request count change alone, including a return to zero', async () => {
    const service = TestBed.inject(LocalUsersService);
    const user = { ...new UserDto(), id: 'member' };
    repository.upsertUser(user);
    const initial = await service.queryUserRealtimeLongPoll(user.id);
    repository.upsertUser({ ...user, activities: { contactRequestsPending: 1 } });
    const requested = await service.queryUserRealtimeLongPoll(user.id, initial?.cursor);
    expect(requested?.counters.contactRequestsPending).toBe(1);
    expect(requested?.cursor).not.toBe(initial?.cursor);
    repository.upsertUser({ ...user, activities: { contactRequestsPending: 0 } });
    const decided = await service.queryUserRealtimeLongPoll(user.id, requested?.cursor);
    expect(decided?.counters.contactRequestsPending).toBe(0);
    expect(decided?.cursor).toBe(initial?.cursor);
  });

  it('preserves the prior visibility across repeated deletion and includes the change in the realtime cursor', async () => {
    const service = TestBed.inject(LocalUsersService);
    repository.upsertUser({ ...new UserDto(), id: 'actor:demo', profileStatus: 'friends only', activities: {} });
    const before = await service.queryUserRealtimeLongPoll('actor:demo');
    expect(before).toMatchObject({ counters: { notifications: 0, blockedCount: 0 }, cursor: 'actor%3Ademo:0:0:0:0:{}:friends only' });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await service.deleteUser({ userId: ' actor:demo ' })).toEqual({ submitted: true, message: null });
      expect(service.peekCachedUserById('actor:demo')).toMatchObject({
        profileStatus: 'deleted', previousProfileStatus: 'friends only', deletedAtIso: expect.any(String)
      });
    }
    expect(flush).toHaveBeenCalledTimes(2);
    expect(await service.queryUserRealtimeLongPoll('actor:demo', before?.cursor)).toMatchObject({
      profileStatus: 'deleted', cursor: 'actor%3Ademo:0:0:0:0:{}:deleted'
    });
  });

  it('allows cancellation before deletion and recovers the legacy default visibility when the original is missing', async () => {
    const service = TestBed.inject(LocalUsersService);
    repository.upsertUser({ ...new UserDto(), id: 'legacy', profileStatus: 'deleted', previousProfileStatus: undefined });
    const abort = new AbortController();
    abort.abort();
    await expect(service.deleteUser({ userId: 'legacy' }, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(flush).not.toHaveBeenCalled();
    await service.deleteUser({ userId: 'legacy' });
    expect(repository.queryUserById('legacy')?.previousProfileStatus).toBe('public');
    expect(flush).toHaveBeenCalledOnce();
  });

  it('rejects unsupported demo countries without recording a profile and accepts a configured country on retry', async () => {
    const service = TestBed.inject(LocalUsersService);
    const user = { ...new UserDto(), id: 'new', partitionKey: 'country:hu', locationCoordinates: { latitude: 47, longitude: 19 } };
    localStorage.setItem(APP_STORAGE_KEYS.demoCountryCode, 'xx');
    await expect(service.saveUserProfile(user)).rejects.toThrow('Unavailable in your country');
    expect(flush).not.toHaveBeenCalled();
    expect(repository.queryUserById(user.id)).toBeNull();
    localStorage.setItem(APP_STORAGE_KEYS.demoCountryCode, ' h-u ');
    expect(await service.checkLocationEligibility(user.locationCoordinates)).toMatchObject({ eligible: true, partitionKey: 'country:hu' });
    await expect(service.saveUserProfile(user)).resolves.toMatchObject({ id: 'new', partitionKey: 'country:hu' });
    expect(flush).toHaveBeenCalledOnce();
  });

  it.each(['missing', 'blocked'])('continues validating coordinates when demo override storage is %s', async mode => {
    const service = TestBed.inject(LocalUsersService);
    vi.stubGlobal('localStorage', mode === 'missing' ? undefined : { getItem: () => { throw new Error('Blocked'); } });
    expect(await service.checkLocationEligibility()).toMatchObject({ eligible: true, partitionKey: null });
    expect(await service.checkLocationEligibility({ latitude: 0, longitude: 181 })).toMatchObject({ eligible: false });
  });

  it('defaults legacy profiles to Lite and preserves an explicit mode', () => {
    const record = { ...new UserDto(), id: 'legacy' };
    expect(LocalUsersMapper.toDto(record).interfaceMode).toBe('lite');
    expect(LocalUsersMapper.toRecord({ ...record, interfaceMode: 'advanced' }).interfaceMode).toBe('advanced');
  });

  it('retains the stored partition when another save omits it', () => {
    const saved = repository.upsertUser({ ...new UserDto(), id: 'new-local-account', partitionKey: 'country:gb',
      locationCoordinates: { latitude: 51.5074, longitude: -0.1278 } });
    expect(saved.partitionKey).toBe('country:gb');
    expect(saved.locationCoordinates).toEqual({ latitude: 51.5074, longitude: -0.1278 });
    const edited = repository.upsertUser({ ...saved, name: 'Updated', partitionKey: undefined });
    expect(edited.partitionKey).toBe('country:gb');
    expect(repository.queryUserById(saved.id)?.partitionKey).toBe('country:gb');
  });

  it('preserves fields omitted by a small profile form and the private device records', () => {
    const original = {
      ...new UserDto(), id: 'member', name: 'Original', extension: { value: 'retained' },
      devices: [{ deviceId: 'phone', notificationsEnabled: true, token: 'private-push-token' }]
    } as unknown as UserRecord;
    table = { byId: { member: original }, ids: ['member'] };
    const saved = repository.upsertUser({ id: 'member', name: 'Changed', images: [] } as unknown as UserRecord);
    expect(saved).toMatchObject({ name: 'Changed', extension: { value: 'retained' }, devices: original.devices });
    const profile = LocalUsersMapper.toDto(saved);
    expect(profile).not.toHaveProperty('devices');
    expect(profile.notificationDevices).toEqual([{ deviceId: 'phone', notificationsEnabled: true }]);
    expect(table.ids).toEqual(['member']);
    profile.images!.push('another-image');
    expect(saved.images).toEqual([]);
  });

  it('keeps member, administrator and operator selectors distinct', () => {
    for (const [id, role] of [['member', {}], ['admin', { admin: true }], ['operator', { operator: true }]] as const) {
      repository.upsertUser({ ...new UserDto(), id, name: id, ...role });
    }
    expect(repository.queryAvailableDemoUsers('member').map(user => user.id)).toEqual(['member']);
    expect(repository.queryAvailableDemoUsers('admin').map(user => user.id)).toEqual(['admin']);
    expect(repository.queryAvailableDemoUsers('operator').map(user => user.id)).toEqual(['operator']);
  });

  it('returns detached account lists without access settings and picks the first usable selector thumbnail', () => {
    const record = {
      ...new UserDto(), id: 'alice', name: 'Alice', images: [' ', '/album/large.webp'],
      integrationAccess: { revision: 1, mcp: 'blocked' as const, clients: {} }
    };
    const second = { ...new UserDto(), id: 'bob', name: 'Bob', images: [] };
    const profiles = LocalUsersMapper.toDtoList([record, second]);
    expect(profiles.map(profile => profile.id)).toEqual(['alice', 'bob']);
    expect(profiles[0]).not.toHaveProperty('integrationAccess');
    profiles[0].images!.pop();
    expect(LocalUsersMapper.toSelectorListItemList([record, second])).toMatchObject([
      { id: 'alice', avatarUrl: '/album/small.webp' }, { id: 'bob', avatarUrl: '' }
    ]);
  });

  it('orders legacy records without display names by ID alongside named profiles', () => {
    const records: UserRecord[] = JSON.parse('[{"id":"charlie"},{"id":"unknown","name":"Beta"},{"id":"alpha","name":null}]');
    table = { ids: records.map(user => user.id), byId: Object.fromEntries(records.map(user => [user.id, user])) };
    expect(repository.queryAvailableDemoUsers().map(user => user.id)).toEqual(['alpha', 'unknown', 'charlie']);
  });
});
