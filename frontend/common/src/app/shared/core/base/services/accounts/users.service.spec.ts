import { Observable } from 'rxjs';
import { AppRuntimeStore } from '../../../../ui/context/stores/app/app-runtime.store';
import { HTTP_ADAPTER } from '../../adapter-loaders';
import { TestBed } from '@platform/testing';
import { environment } from '../../../../../../environments/environment';
import { UserDto } from '../../../contracts/accounts/user.interface';
import { LocalUsersService } from '../../../local/source/services/accounts/users.service';
import { HttpUsersService } from '../../../http/services/accounts/users.service';
import { UserProfileStore } from '../../../../ui/context/stores/profile/user-profile.store';
import { SessionService } from './session.service';
import { UsersService } from './users.service';
import { USER_BY_ID_LOAD_CONTEXT_KEY, USER_LOGOUT_CONTEXT_KEY, USER_PROFILE_SAVE_CONTEXT_KEY } from './account-actions';

describe('minimal user adapter and session boundary', () => {
  const originalMode = environment.activitiesDataSource;
  let identity: string;
  let local: { queryUserById: ReturnType<typeof vi.fn> };
  let http: { queryUserById: ReturnType<typeof vi.fn> };
  let profiles: UserProfileStore;
  let users: UsersService;

  beforeEach(() => {
    identity = 'first';
    environment.activitiesDataSource = 'http';
    local = { queryUserById: vi.fn() };
    http = { queryUserById: vi.fn() };
    TestBed.configureTestingModule({ providers: [
      { provide: SessionService, useValue: { identity: () => identity, currentSession: () => null } },
      { provide: LocalUsersService, useValue: local },
      { provide: HttpUsersService, useValue: http }
    ] });
    profiles = TestBed.inject(UserProfileStore);
    users = TestBed.inject(UsersService);
  });

  afterEach(() => { environment.activitiesDataSource = originalMode; TestBed.resetTestingModule(); });

  it('uses the current profile transport’s polling interval after switching into the local workspace', () => {
    expect(users.localModeEnabled).toBe(false);
    expect(users.realtimePollIntervalMs()).toBe(30000);
    environment.activitiesDataSource = 'local';
    expect(users.localModeEnabled).toBe(true);
    expect(users.realtimePollIntervalMs()).toBe(10000);
  });

  it('does not fall back to local data after an HTTP failure', async () => {
    http.queryUserById.mockRejectedValue(new Error('server unavailable'));
    await expect(users.loadUserById('member')).rejects.toThrow('server unavailable');
    expect(local.queryUserById).not.toHaveBeenCalled();
    expect(profiles.activeUserProfile()).toBeNull();
  });

  it('does not publish a late profile after the session changes', async () => {
    let resolve!: (result: { user: UserDto }) => void;
    http.queryUserById.mockReturnValue(new Promise(result => { resolve = result; }));
    const request = users.loadUserById('first');
    identity = 'second';
    resolve({ user: { ...new UserDto(), id: 'first' } });
    expect(await request).toBeNull();
    expect(profiles.activeUserProfile()).toBeNull();
  });

  it('reuses the loaded profile only for the same session', async () => {
    const profile = { ...new UserDto(), id: 'member', name: 'Alex' };
    http.queryUserById.mockResolvedValue({ user: profile });
    await users.loadUserById('member');
    expect(users.peekCurrentUser()?.id).toBe('member');
    identity = 'replacement';
    expect(users.peekCurrentUser()).toBeNull();
  });

  it('only prepares local demo sessions and sends cache misses to the active adapter', async () => {
    const prepareUserSession = vi.fn(), progress = vi.fn();
    const cachedLocal = vi.fn(() => ({ id: 'demo' }));
    const cachedRemote = vi.fn(() => ({ id: 'member' }));
    Object.assign(local, { prepareUserSession, peekCachedUserById: cachedLocal });
    Object.assign(http, { peekCachedUserById: cachedRemote });
    expect(users.peekCachedUserById(' ')).toBeNull();
    expect(users.peekCachedUserById(' member ')).toEqual({ id: 'member' });
    await users.prepareDemoUserSession('demo', progress);
    expect(prepareUserSession).not.toHaveBeenCalled();
    environment.activitiesDataSource = 'local';
    await users.prepareDemoUserSession('demo', progress);
    expect(prepareUserSession).toHaveBeenCalledExactlyOnceWith('demo', progress);
    expect(users.peekCachedUserById('demo')).toEqual({ id: 'demo' });
    expect(cachedLocal).toHaveBeenCalledExactlyOnceWith('demo');
    expect(cachedRemote).toHaveBeenCalledExactlyOnceWith('member');
  });

  it('reports an empty read or save result and never installs a missing server profile', async () => {
    const runtime = TestBed.inject(AppRuntimeStore);
    const saveUserProfile = vi.fn().mockResolvedValue(null);
    Object.assign(http, { saveUserProfile });
    http.queryUserById.mockResolvedValue({ user: null });
    await expect(users.loadUserById('member')).rejects.toThrow('User details not found');
    expect(runtime.getLoadingState(USER_BY_ID_LOAD_CONTEXT_KEY)).toMatchObject({ status: 'error', error: 'Unable to load user details.' });
    await expect(users.saveUserProfile({ ...new UserDto(), id: 'member' })).rejects.toThrow('Profile save returned no user');
    expect(runtime.getLoadingState(USER_PROFILE_SAVE_CONTEXT_KEY)).toMatchObject({ status: 'error', error: 'Unable to save profile.' });
    expect(profiles.getUserProfile('member')).toBeFalsy();
  });

  it.each(['load', 'save', 'save failure'])('leaves the replacement account status untouched after a late %s', async operation => {
    const runtime = TestBed.inject(AppRuntimeStore);
    const user = { ...new UserDto(), id: 'first' };
    const key = operation === 'load' ? USER_BY_ID_LOAD_CONTEXT_KEY : USER_PROFILE_SAVE_CONTEXT_KEY;
    const switchAccount = () => {
      identity = 'replacement';
      runtime.setStatus(key, 'success');
    };
    http.queryUserById.mockImplementationOnce(async () => { switchAccount(); throw new Error('Old load'); });
    Object.assign(http, { saveUserProfile: async () => {
      switchAccount();
      if (operation === 'save failure') throw new Error('Old save');
      return user;
    } });
    const result = operation === 'load' ? users.loadUserById('first') : users.saveUserProfile(user);
    if (operation === 'save') await expect(result).resolves.toBeNull();
    else await expect(result).rejects.toThrow(operation === 'load' ? 'Old load' : 'Old save');
    expect(runtime.getLoadingState(key)).toMatchObject({ status: 'success', error: null });
    expect(profiles.getUserProfile('first')).toBeFalsy();
  });

  it('trims deletion IDs and propagates both explicit and missing server refusal reasons', async () => {
    const deleteUser = vi.fn().mockResolvedValueOnce({ submitted: false, message: 'Not allowed' })
      .mockResolvedValueOnce({ submitted: false }).mockResolvedValueOnce({ submitted: true });
    Object.assign(http, { deleteUser });
    await expect(users.deleteUser(' member ')).rejects.toThrow('Not allowed');
    await expect(users.deleteUser('member')).rejects.toThrow('Unable to delete account');
    await expect(users.deleteUser('member')).resolves.toBeUndefined();
    expect(deleteUser.mock.calls).toEqual(Array(3).fill([{ userId: 'member' }]));
  });
});


describe('Location eligibility before account adapters are loaded', () => {
  it('loads the HTTP account adapter on demand and forwards coordinates', async () => {
    const coordinates = { latitude: 47.5, longitude: 19 };
    const result = { eligible: true };
    const checkLocationEligibility = vi.fn().mockResolvedValue(result);
    const get = vi.fn().mockResolvedValue({ checkLocationEligibility });
    const service = Object.assign(Object.create(UsersService.prototype), {
      isLocalRouteEnabled: () => false, transportAdapters: { get }
    }) as UsersService;
    expect(await service.checkLocationEligibility(coordinates)).toBe(result);
    expect(get).toHaveBeenCalledExactlyOnceWith(HTTP_ADAPTER.USERS);
    expect(checkLocationEligibility).toHaveBeenCalledExactlyOnceWith(coordinates);
  });

  it('keeps local eligibility on the local adapter without loading HTTP code', async () => {
    const result = { eligible: false };
    const checkLocationEligibility = vi.fn().mockResolvedValue(result);
    const get = vi.fn();
    const service = Object.assign(Object.create(UsersService.prototype), {
      isLocalRouteEnabled: () => true, transportAdapters: { get },
      localUsersService: { checkLocationEligibility }
    }) as UsersService;
    expect(await service.checkLocationEligibility()).toBe(result);
    expect(get).not.toHaveBeenCalled();
    expect(checkLocationEligibility).toHaveBeenCalledExactlyOnceWith(undefined);
  });
});


describe('Profile save reuses the approved Login coordinates without GPS', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fixture() {
    let identity = 'login';
    const point = { latitude: 47, longitude: 19 };
    const session = { identity: () => identity,
      currentSession: () => ({ kind: 'authenticated', profile: { id: 'firebase-account' } }) };
    const native = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('navigator', { permissions: { query: native }, geolocation: { getCurrentPosition: native, watchPosition: native } });
    const pendingLoginCoordinates = vi.fn().mockResolvedValue(point);
    const savedProfiles = { getUserProfile: () => null, setProfileExt: vi.fn(), setUserProfile: vi.fn(), emitProfileSaved: vi.fn() };
    const adapter = { saveUserProfileExt: vi.fn(async request => request.profile), saveUserProfile: vi.fn(async user => user) };
    const service = Object.assign(Object.create(UsersService.prototype), {
      session, sessionService: session, location: { pendingLoginCoordinates },
      userProfileStore: savedProfiles, profiles: savedProfiles, runtimeStore: { setStatus: vi.fn() },
      affiliateReferral: { pending: () => null, clear: vi.fn() }, isTimeoutError: () => false
    });
    Object.defineProperty(service, 'userService', { value: adapter });
    const user = { id: 'new-profile', profileStatus: 'public' };
    return { service, session, point, native, user, adapter, pendingLoginCoordinates,
      switchAccount: () => { identity = 'different-login'; } };
  }

  it('sends the checked coordinates in the profile request without waiting for native APIs', async () => {
    const f = fixture(), user = f.user;
    const saved = await f.service.saveUserProfile(user);
    expect(saved.locationCoordinates).toEqual(f.point);
    expect(f.pendingLoginCoordinates).toHaveBeenCalledExactlyOnceWith('firebase-account');
    expect(f.native).not.toHaveBeenCalled();
    expect(user).not.toHaveProperty('locationCoordinates');
  });

  it('preserves the existing profile coordinates', async () => {
    const f = fixture(), user = { ...f.user, locationCoordinates: { latitude: 48, longitude: 20 } };
    const saved = await f.service.saveUserProfile(user);
    expect(saved.locationCoordinates).toEqual(user.locationCoordinates);
    expect(f.pendingLoginCoordinates).not.toHaveBeenCalled();
    expect(f.native).not.toHaveBeenCalled();
  });

  it('does not request GPS when no pending coordinates exist', async () => {
    const f = fixture(), user = f.user;
    f.pendingLoginCoordinates.mockResolvedValue(null);
    const saved = await f.service.saveUserProfile(user);
    expect(saved).not.toHaveProperty('locationCoordinates');
    expect(f.native).not.toHaveBeenCalled();
  });

  it('does not send an old registration through a replacement session', async () => {
    const f = fixture(), user = f.user;
    f.pendingLoginCoordinates.mockImplementation(async () => { f.switchAccount(); return f.point; });
    expect(await f.service.saveUserProfile(user)).toBeNull();
    expect(f.adapter.saveUserProfileExt).not.toHaveBeenCalled();
    expect(f.adapter.saveUserProfile).not.toHaveBeenCalled();
  });
});

describe('Account logout status', () => {
  const create = (logoutUser: ReturnType<typeof vi.fn>) => {
    const runtimeStore = new AppRuntimeStore();
    const users = Object.create(UsersService.prototype, {
      userService: { value: { logoutUser } },
      runtimeStore: { value: runtimeStore }
    }) as UsersService;
    return { users, status: () => runtimeStore.getLoadingState(USER_LOGOUT_CONTEXT_KEY).status };
  };

  it('distinguishes a timeout from a rejected request', async () => {
    const logoutUser = vi.fn().mockRejectedValueOnce(new Error('Logout request timeout.'))
      .mockResolvedValueOnce({ submitted: false, message: 'Rejected' });
    const { users, status } = create(logoutUser);
    const pending = users.logoutUser(' member ', 2500);
    expect(status()).toBe('loading');
    expect(logoutUser).toHaveBeenCalledWith({ userId: 'member' }, expect.any(AbortSignal), 2500);
    expect(await pending).toEqual({ submitted: false, message: 'Logout request timeout.' });
    expect(status()).toBe('timeout');
    expect(await users.logoutUser('member')).toEqual({ submitted: false, message: 'Rejected' });
    expect(status()).toBe('error');
  });

  it('does not send an already cancelled logout and leaves no stale presentation error', async () => {
    const operation = vi.fn().mockRejectedValueOnce(new Error('Network failed')).mockResolvedValueOnce({ submitted: false });
    const { users, status } = create(operation);
    const error = { submitted: false, message: 'Unable to log out.' };
    expect(await users.logoutUser('member')).toEqual(error);
    expect(await users.logoutUser('member')).toEqual(error);
    expect(status()).toBe('error');
    const controller = new AbortController();
    controller.abort();
    expect(await users.logoutUser('member', undefined, controller.signal)).toEqual({ submitted: false, message: null });
    expect(operation).toHaveBeenCalledTimes(2);
    expect(status()).toBe('idle');
  });

  it('detaches cancellation after logout so a later dialog close cannot abort the completed request', async () => {
    const controller = new AbortController();
    const operation = vi.fn().mockResolvedValue({ submitted: true, message: null });
    const { users, status } = create(operation);
    expect(await users.logoutUser('member', undefined, controller.signal)).toEqual({ submitted: true, message: null });
    const requestSignal = operation.mock.calls[0][1];
    controller.abort();
    expect(requestSignal.aborted).toBe(false);
    expect(status()).toBe('success');
  });

  it('cancels the pending adapter request and returns to idle', async () => {
    const controller = new AbortController();
    const unsubscribe = vi.fn();
    const adapter: HttpUsersService = Object.assign(Object.create(HttpUsersService.prototype), {
      apiBaseUrl: '/api',
      http: { post: () => new Observable(() => unsubscribe) },
      routeDelay: { withRequestTimeout: (_route: string, response: Promise<unknown>) => response }
    });
    const logoutUser = vi.fn(adapter.logoutUser.bind(adapter));
    const { users, status } = create(logoutUser);
    const pending = users.logoutUser('member', undefined, controller.signal);
    controller.abort();
    expect(await pending).toEqual({ submitted: false, message: null });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(status()).toBe('idle');
  });
});
