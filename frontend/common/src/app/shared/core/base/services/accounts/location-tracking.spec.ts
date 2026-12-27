import { signal } from '@platform/runtime';
import { TestBed } from '@platform/testing';
import { environment } from '../../../../../../environments/environment';
import { UserProfileStore } from '../../../../ui/context/stores/profile/user-profile.store';
import { APP_STORAGE_KEYS, appLocationStorageKey } from '../../../common/storage-scope';
import { UserDto } from '../../../contracts/accounts/user.interface';
import { HttpUsersService } from '../../../http/services/accounts/users.service';
import { LocalUsersService } from '../../../local/source/services/accounts/users.service';
import { SESSION_KEYS } from '../../application-services';
import { ROUTE_CONFIG } from '../../config';
import { AppLocationService } from './app-location.service';
import { type AppSession, SessionService } from './session.service';

describe('Location tracking for the current browser and profile', () => {
  const savedMode = environment.activitiesDataSource;
  const initial = { latitude: 47, longitude: 19 };
  const moved = { latitude: 47.1, longitude: 19 };
  const latest = { latitude: 47.4, longitude: 19 };
  const account: AppSession = { kind: 'authenticated', sessionId: 'session', accessToken: 'app',
    expiresAt: '2099-12-01T00:00:00Z', profile: { id: 'member', name: ' Member ', initials: ' M ', email: '', imageUrl: ' /me.jpg ' } };
  const currentSession = signal<AppSession | null>(null);
  const activeUserId = signal('');
  const activeUserProfile = signal<UserDto | null>(null);
  const getUserProfile = vi.fn();
  const setUserProfile = vi.fn();
  const save = vi.fn();
  const localSave = vi.fn();
  const query = vi.fn();
  const watchPosition = vi.fn();
  const clearWatch = vi.fn();
  const getCurrentPosition = vi.fn();
  let permission: EventTarget & { state: PermissionState };
  let service: AppLocationService;

  function member() {
    return Object.assign(new UserDto(), { id: 'member', locationCoordinates: initial });
  }

  beforeEach(async () => {
    localStorage.clear();
    environment.activitiesDataSource = 'http';
    const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto');
    vi.stubGlobal('crypto', webcrypto);
    let key: CryptoKey | null = null;
    currentSession.set(account);
    activeUserId.set('member');
    activeUserProfile.set(member());
    getUserProfile.mockReset().mockReturnValue(null);
    setUserProfile.mockReset().mockImplementation((user: UserDto) => activeUserProfile.set(user));
    save.mockReset().mockImplementation(async (user: UserDto) => user);
    localSave.mockReset().mockImplementation(async (user: UserDto) => user);
    watchPosition.mockReset().mockReturnValue(42);
    clearWatch.mockReset();
    getCurrentPosition.mockReset();
    permission = Object.assign(new EventTarget(), { state: 'granted' as PermissionState });
    query.mockReset().mockResolvedValue(permission);
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition, watchPosition, clearWatch }, permissions: { query } });
    TestBed.configureTestingModule({ providers: [
      AppLocationService,
      { provide: SessionService, useValue: { currentSession } },
      { provide: UserProfileStore, useValue: { activeUserId, activeUserProfile, getUserProfile, setUserProfile } },
      { provide: HttpUsersService, useValue: { saveUserProfile: save } },
      { provide: LocalUsersService, useValue: { saveUserProfile: localSave } },
      { provide: SESSION_KEYS, useValue: {
        readIndexedDbTableEntry: async () => key,
        updateIndexedDbTableEntry: async (_id: string, update: (value: CryptoKey | null) => CryptoKey) => {
          key = update(key);
          return key;
        }
      } }
    ] });
    service = TestBed.inject(AppLocationService);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    environment.activitiesDataSource = savedMode;
  });

  async function flush() {
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();
  }

  it('initializes once and follows permission changes and explicit tracking choices without triggering a native prompt', async () => {
    permission.state = 'prompt';
    service.initialize();
    service.initialize();
    await flush();
    expect(service.hasSavedTrackingApproval()).toBe(false);
    expect(query).toHaveBeenCalledExactlyOnceWith({ name: 'geolocation' });
    expect(watchPosition).not.toHaveBeenCalled();
    permission.state = 'granted';
    permission.dispatchEvent(new Event('change'));
    permission.dispatchEvent(new Event('change'));
    expect(watchPosition).toHaveBeenCalledOnce();
    expect(getCurrentPosition).not.toHaveBeenCalled();
    permission.state = 'denied';
    permission.dispatchEvent(new Event('change'));
    expect(clearWatch).toHaveBeenCalledWith(42);
    service.setTrackingEnabled(false);
    permission.state = 'granted';
    permission.dispatchEvent(new Event('change'));
    expect(watchPosition).toHaveBeenCalledOnce();
    expect(localStorage.getItem(APP_STORAGE_KEYS.locationTrackingEnabled)).toBe('false');
    service.setTrackingEnabled(true);
    await flush();
    expect(service.hasSavedTrackingApproval()).toBe(true);
    expect(watchPosition).toHaveBeenCalledTimes(2);
    currentSession.set(null);
    await flush();
    expect(clearWatch).toHaveBeenCalledTimes(2);
  });

  it('does not watch demo, missing, onboarding or admin profiles as the active session changes', async () => {
    currentSession.set({ kind: 'demo', userId: 'member' });
    service.initialize();
    await flush();
    activeUserId.set('other');
    activeUserProfile.set(null);
    currentSession.set(account);
    await flush();
    expect(setUserProfile).not.toHaveBeenCalled();
    activeUserId.set('member');
    await flush();
    expect(setUserProfile).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Member', initials: 'M', images: ['/me.jpg'], profileStatus: 'onboarding'
    }));
    activeUserProfile.set({ ...member(), admin: true });
    await flush();
    expect(query).not.toHaveBeenCalled();
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it('prepares an onboarding profile without a photo or native tracking when Firebase supplies blank account details', async () => {
    currentSession.set({ ...account, profile: { id: 'member', name: '   ', initials: '', email: '', imageUrl: '  ' } });
    activeUserProfile.set(null);
    service.initialize();
    await flush();
    expect(activeUserProfile()).toMatchObject({
      id: 'member', name: 'Firebase User', initials: 'U', images: [], profileStatus: 'onboarding'
    });
    expect(query).not.toHaveBeenCalled();
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it('releases an immediately completed location watch and rejects a non-finite native result', async () => {
    watchPosition.mockImplementationOnce(success => {
      success({ coords: { latitude: 47, longitude: Number.NaN } });
      return 83;
    });
    const controller = new AbortController();
    expect(await service.requestCurrentCoordinates(controller.signal)).toBeNull();
    controller.abort();
    expect(clearWatch).toHaveBeenCalledExactlyOnceWith(83);
    expect(service.browserCoordinates()).toBeNull();
  });

  it('does not start a browser location watch for an administrator when tracking is re-enabled', async () => {
    activeUserProfile.set({ ...member(), admin: true });
    service.initialize();
    await flush();
    service.setTrackingEnabled(false);
    service.setTrackingEnabled(true);
    await flush();
    expect(watchPosition).not.toHaveBeenCalled();
    expect(getCurrentPosition).not.toHaveBeenCalled();
  });

  it('does not resume location collection when a permission event follows an administrator role change', async () => {
    service.initialize();
    await flush();
    expect(watchPosition).toHaveBeenCalledOnce();
    activeUserProfile.set({ ...member(), admin: true });
    await flush();
    expect(clearWatch).toHaveBeenCalledWith(42);
    permission.dispatchEvent(new Event('change'));
    expect(watchPosition).toHaveBeenCalledOnce();
  });

  it('uses the cached profile when available, and ignores a permission result belonging to the previous account', async () => {
    activeUserProfile.set(null);
    getUserProfile.mockReturnValue(member());
    let finish!: () => void;
    query.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(permission); }));
    service.initialize();
    await flush();
    expect(getUserProfile).toHaveBeenCalledWith('member');
    expect(query).toHaveBeenCalledOnce();
    activeUserId.set('');
    finish();
    await flush();
    service.setTrackingEnabled(true);
    expect(watchPosition).not.toHaveBeenCalled();
    expect(setUserProfile).not.toHaveBeenCalled();
  });

  it('synchronizes a granted native point for the active member and keeps a single follow-up watch', async () => {
    getCurrentPosition.mockImplementation(success => success({ coords: moved }));
    await service.syncGrantedLocationForActiveUser();
    await vi.waitFor(() => expect(setUserProfile).toHaveBeenCalledOnce());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'member', locationCoordinates: moved }));
    expect(watchPosition).toHaveBeenCalledOnce();
    expect(service.browserCoordinates()).toEqual(moved);
    watchPosition.mock.calls[0][0]({ coords: { latitude: 100, longitude: 1 } });
    watchPosition.mock.calls[0][1]({ code: 2 });
    expect(clearWatch).not.toHaveBeenCalled();
    watchPosition.mock.calls[0][1]({ code: 1 });
    expect(clearWatch).toHaveBeenCalledWith(42);
    expect(save).toHaveBeenCalledOnce();
  });

  it('ignores denied or failed permission queries and discards a one-shot result when the account changed', async () => {
    query.mockResolvedValueOnce({ state: 'denied' }).mockRejectedValueOnce(new Error('Unavailable'));
    await service.syncGrantedLocationForActiveUser();
    await service.syncGrantedLocationForActiveUser();
    expect(getCurrentPosition).not.toHaveBeenCalled();
    getCurrentPosition.mockImplementation(success => {
      activeUserId.set('replacement');
      currentSession.set(null);
      success({ coords: latest });
    });
    await service.syncGrantedLocationForActiveUser();
    expect(save).not.toHaveBeenCalled();
    expect(service.browserCoordinates()).toBeNull();
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it('coalesces updates while saving and commits only the latest queued sample after the pending save', async () => {
    let finish!: () => void;
    save.mockImplementationOnce((user: UserDto) => new Promise(resolve => { finish = () => resolve(user); }));
    service.initialize();
    await flush();
    const publish = watchPosition.mock.calls[0][0];
    publish({ coords: moved });
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    publish({ coords: { latitude: 47.2, longitude: 19 } });
    publish({ coords: latest });
    expect(save).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(setUserProfile).toHaveBeenCalledTimes(2));
    expect(save.mock.calls.map(([user]) => user.locationCoordinates)).toEqual([moved, latest]);
    expect(service.browserCoordinates()).toEqual(latest);
    expect(activeUserProfile()?.locationCoordinates).toEqual(latest);
  });

  it.each(['logout', 'another account', 'new login', 'new profile'])(
    'does not retry queued coordinates after %s when an in-flight save fails', async change => {
      let fail!: (reason: Error) => void;
      save.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
      service.initialize();
      await flush();
      const publish = watchPosition.mock.calls[0][0];
      publish({coords: moved});
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
      publish({coords: latest});
      if (change === 'logout') {
        currentSession.set(null);
        activeUserId.set('');
        activeUserProfile.set(null);
      } else if (change === 'new profile') {
        activeUserId.set('secondary');
        activeUserProfile.set({...member(), id: 'secondary'});
      } else if (change === 'new login') {
        currentSession.set({...account, sessionId: 'replacement'});
      } else {
        // The previous server profile can still be present while a new account is loading.
        currentSession.set({...account, profile: {...account.profile, id: 'other-owner'}});
      }
      await flush();
      fail(new Error('The previous session has ended.'));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(save).toHaveBeenCalledOnce();
      expect(service.browserCoordinates()).toBeNull();
    }
  );

  it('ignores a native point outside the coordinate range when caching the login sample', async () => {
    getCurrentPosition.mockImplementationOnce(success => success({coords: {latitude: 99, longitude: 45}}));
    await service.requestCurrentCoordinates();
    expect(await service.loadSavedCoordinates()).toBeNull();
  });

  it('does not feed a queued location back into an administrator profile after the member role changed', async () => {
    service.initialize();
    await flush();
    const publish = watchPosition.mock.calls[0][0];
    activeUserProfile.set({ ...member(), admin: true });
    publish({ coords: latest });
    await flush();
    expect(clearWatch).toHaveBeenCalledWith(42);
    expect(save).not.toHaveBeenCalled();
    expect(setUserProfile).not.toHaveBeenCalled();
  });

  it('discards a queued point when the first server response promotes the member to administrator', async () => {
    let finish!: () => void;
    save.mockImplementationOnce((user: UserDto) => new Promise(resolve => {
      finish = () => resolve({...user, admin: true});
    }));
    service.initialize();
    await flush();
    const publish = watchPosition.mock.calls[0][0];
    publish({coords: moved});
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    publish({coords: latest});
    finish();
    await vi.waitFor(() => expect(setUserProfile).toHaveBeenCalledOnce());
    await flush();
    expect(activeUserProfile()?.admin).toBe(true);
    expect(clearWatch).toHaveBeenCalledWith(42);
    expect(save).toHaveBeenCalledOnce();
    expect(service.browserCoordinates()).toEqual(moved);
  });

  it('does not use a previous profile sample while the selected server profile is being replaced', async () => {
    activeUserId.set('secondary');
    activeUserProfile.set({...member(), id: 'secondary'});
    service.initialize();
    await flush();
    const publish = watchPosition.mock.calls[0][0];
    activeUserProfile.set(null);
    publish({coords: latest});
    await flush();
    expect(clearWatch).toHaveBeenCalledWith(42);
    expect(save).not.toHaveBeenCalled();
    expect(setUserProfile).not.toHaveBeenCalled();
    expect(service.browserCoordinates()).toBeNull();
  });

  it('leaves background tracking off after a permission API failure and permits an explicit retry', async () => {
    query.mockRejectedValueOnce(new Error('Permission API unavailable'));
    service.initialize();
    await flush();
    expect(watchPosition).not.toHaveBeenCalled();
    expect(getCurrentPosition).not.toHaveBeenCalled();
    service.setTrackingEnabled(false);
    service.setTrackingEnabled(true);
    await flush();
    expect(query).toHaveBeenCalledTimes(2);
    expect(watchPosition).toHaveBeenCalledOnce();
  });

  it('does not attach a watch or transfer browser coordinates when a save completes after logout', async () => {
    let finish!: () => void;
    save.mockImplementationOnce((user: UserDto) => new Promise(resolve => { finish = () => resolve(user); }));
    const saving = service.saveCurrentCoordinates(moved);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    currentSession.set(null);
    activeUserId.set('');
    finish();
    expect(await saving).toBe(false);
    expect(await service.loadSavedCoordinates()).toBeNull();
    expect(query).not.toHaveBeenCalled();
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it('preserves the acknowledged distance baseline when the server omits the coordinate from its response', async () => {
    service.setTrackingEnabled(false);
    save.mockResolvedValueOnce({...member(), locationCoordinates: null});
    expect(await service.saveCurrentCoordinates(moved)).toBe(true);
    expect(service.browserCoordinates()).toEqual(moved);
    activeUserProfile.set(member());
    service.setTrackingEnabled(true);
    await flush();
    const publish = watchPosition.mock.calls[0][0];
    publish({coords: {latitude: moved.latitude + 0.001, longitude: moved.longitude}});
    await flush();
    expect(save).toHaveBeenCalledOnce();
  });

  it('abandons an in-flight browser cache read when the account changes', async () => {
    const loading = service.loadSavedCoordinates();
    currentSession.set(null);
    expect(await loading).toBeNull();
    expect(service.browserCoordinates()).toBeNull();
  });

  it('supports explicit saves with forced local and HTTP route modes while background demo tracking remains disabled', async () => {
    const route = { routePrefix: '/auth/me', mode: 'local' as 'local' | null, http: false };
    ROUTE_CONFIG.entries.unshift(route);
    currentSession.set({ kind: 'demo', userId: 'member' });
    try {
      expect(await service.saveCurrentCoordinates(moved)).toBe(true);
      expect(localSave).toHaveBeenCalledOnce();
      environment.activitiesDataSource = 'local';
      route.mode = null;
      route.http = true;
      expect(await service.saveCurrentCoordinates(latest)).toBe(true);
      expect(save).toHaveBeenCalledOnce();
      expect(watchPosition).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    } finally { ROUTE_CONFIG.entries.shift(); }
  });

  it('never requests location at startup without browser permissions or geolocation support', async () => {
    vi.stubGlobal('navigator', { geolocation: { watchPosition } });
    service.initialize();
    await flush();
    expect(watchPosition).not.toHaveBeenCalled();
    vi.stubGlobal('navigator', {});
    expect(await service.requestCurrentCoordinates()).toBeNull();
    service.setTrackingEnabled(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('does not let unavailable browser storage impersonate saved approval or prevent in-memory login staging', async () => {
    vi.stubGlobal('localStorage', undefined);
    const fresh = TestBed.runInInjectionContext(() => new AppLocationService());
    expect(fresh.hasSavedTrackingApproval()).toBe(false);
    expect(await fresh.loadSavedCoordinates()).toBeNull();
    fresh.setTrackingEnabled(false);
    await fresh.stageLoginCoordinates('member', moved);
    expect(await fresh.pendingLoginCoordinates('member')).toEqual(moved);
    expect(await fresh.pendingLoginCoordinates('')).toBeNull();
    await fresh.confirmLoginCoordinates('member', moved);
    expect(await fresh.pendingLoginCoordinates('member')).toBeNull();
  });

  it('stores the most recent of two simultaneous login samples and ignores an acknowledgement of the older one', async () => {
    await Promise.all([
      service.stageLoginCoordinates('member', initial),
      service.stageLoginCoordinates('member', latest)
    ]);
    await service.confirmLoginCoordinates('member', initial);
    expect(await service.pendingLoginCoordinates('member')).toEqual(latest);
    const reopened = TestBed.runInInjectionContext(() => new AppLocationService());
    expect(await reopened.loadSavedCoordinates()).toEqual(latest);
    expect(await reopened.pendingLoginCoordinates('member')).toEqual(latest);
    await reopened.confirmLoginCoordinates('member', latest);
    expect(await reopened.pendingLoginCoordinates('member')).toBeNull();
    expect(await reopened.loadSavedCoordinates()).toEqual(latest);
  });

  it('ignores invalid coordinate envelopes and empty acknowledgements', async () => {
    const key = appLocationStorageKey('member:pending-login');
    for (const payload of [{ version: 2 }, { version: 1 }, { version: 1, iv: [] },
      { version: 1, iv: Array(12).fill(0) }, { version: 1, iv: Array(12).fill(0), ciphertext: [] }]) {
      localStorage.setItem(key, JSON.stringify(payload));
      expect(await service.pendingLoginCoordinates('member')).toBeNull();
      await service.confirmLoginCoordinates('member', moved);
      expect(localStorage.getItem(key)).toBe(JSON.stringify(payload));
    }
  });

  it('keeps a newer login sample when the earlier one is acknowledged during staging without disk access', async () => {
    vi.stubGlobal('localStorage', undefined);
    await service.stageLoginCoordinates('member', initial);
    const staging = service.stageLoginCoordinates('member', latest);
    const sent = await service.pendingLoginCoordinates('member');
    expect(sent).toEqual(initial);
    await Promise.all([staging, service.confirmLoginCoordinates('member', sent!)]);
    expect(await service.pendingLoginCoordinates('member')).toEqual(latest);
    await service.confirmLoginCoordinates('member', latest);
    expect(await service.pendingLoginCoordinates('member')).toBeNull();
  });

  it('uses the last known profile for a queued update while its cache is empty in the same login', async () => {
    currentSession.set({ ...account, profile: { ...account.profile, id: 'login-owner' } });
    const profile = { ...member(), name: 'Selected profile' };
    activeUserProfile.set(profile);
    let fail!: (cause: Error) => void;
    save.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    service.initialize();
    await flush();
    const publish = watchPosition.mock.calls[0][0];
    publish({ coords: moved });
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    publish({ coords: latest });
    activeUserProfile.set(null);
    fail(new Error('Interrupted first request'));
    await vi.waitFor(() => expect(setUserProfile).toHaveBeenCalledOnce());
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'member', name: 'Selected profile', locationCoordinates: latest
    }));
    expect(activeUserProfile()?.locationCoordinates).toEqual(latest);
  });
});
