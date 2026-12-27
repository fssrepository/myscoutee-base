import { HttpClient, HttpErrorResponse } from '@platform/http';
import { TestBed } from '@platform/testing';
import { EMPTY, of, Subject, throwError } from 'rxjs';
import { SessionService, type AppSession } from '../../../base/services/accounts/session.service';
import { OfflineCacheService } from '../../../base/services/platform/offline-cache.service';
import { RouteDelayService } from '../../../base/services/platform/route-delay.service';
import type { UserByIdQueryResponse, UserDto } from '../../../contracts/accounts/user.interface';
import { HttpUsersService } from './users.service';

describe('HTTP profile cache within a Firebase session', () => {
  let session: AppSession | null;
  let stored: Map<string, UserByIdQueryResponse>;
  const get = vi.fn();
  const writeUser = vi.fn();
  const user = { id: 'server-profile-id', name: 'Real server profile' } as UserDto;

  beforeEach(() => {
    session = { kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', sessionId: 'current-session', profile: {
      id: 'firebase-uid', name: 'Firebase name', email: 'user@example.test', initials: 'F'
    } };
    stored = new Map();
    get.mockReset();
    writeUser.mockReset().mockImplementation((key, value) => stored.set(key, value));
    TestBed.configureTestingModule({ providers: [
      HttpUsersService,
      { provide: HttpClient, useValue: { get } },
      { provide: SessionService, useValue: { currentSession: () => session } },
      { provide: RouteDelayService, useValue: { withRequestTimeout: (_route: string, task: Promise<unknown>) => task } },
      { provide: OfflineCacheService, useValue: { readUser: (key: string) => stored.get(key) ?? null, writeUser } }
    ] });
  });

  afterEach(() => TestBed.resetTestingModule());

  it('restores the real server profile offline under its owning Firebase identity', async () => {
    get.mockReturnValueOnce(of(user)).mockReturnValueOnce(throwError(() => ({ status: 0 })));
    const service = TestBed.inject(HttpUsersService);
    await service.queryUserById();
    expect((await service.queryUserById()).user).toEqual(user);
    expect(service.peekCachedUserById('firebase-uid')).toEqual(user);
    expect(stored.has('server-profile-id')).toBe(false);
  });

  it.each([502, 503, 504])('retains the cached profile during gateway failure %s', async status => {
    stored.set('firebase-uid', { user });
    get.mockReturnValue(throwError(() => ({ status })));
    expect((await TestBed.inject(HttpUsersService).queryUserById()).user).toEqual(user);
  });

  it.each([401, 403])('does not mask revoked authority %s with a cached profile', async status => {
    stored.set('firebase-uid', { user });
    const error = { status };
    get.mockReturnValue(throwError(() => error));
    await expect(TestBed.inject(HttpUsersService).queryUserById()).rejects.toBe(error);
  });

  it('keeps demo profiles server-authoritative on request failure', async () => {
    session = { kind: 'demo', userId: 'firebase-uid' };
    stored.set('firebase-uid', { user });
    const error = { status: 0 };
    get.mockReturnValue(throwError(() => error));
    await expect(TestBed.inject(HttpUsersService).queryUserById()).rejects.toBe(error);
  });

  it('uses the requested profile on timeout and does not fall back to another profile', async () => {
    stored.set('firebase-uid', { user });
    const requested = { user: { ...user, id: 'alternate' } };
    stored.set('alternate', requested);
    const timeout = new Error('User details request timeout.');
    get.mockReturnValue(throwError(() => timeout));
    const service = TestBed.inject(HttpUsersService);
    await expect(service.queryUserById(' alternate ')).resolves.toBe(requested);
    expect(get).toHaveBeenCalledWith(expect.stringMatching(/\/auth\/me$/), { params: { userId: 'alternate' } });
    await expect(service.queryUserById('absent')).rejects.toBe(timeout);
    expect(service.peekCachedUserById(' absent ')).toBeNull();
  });

  it('does not cache empty or signed-out responses, and rethrows ordinary service errors', async () => {
    const error = new Error('Invalid response');
    const service = TestBed.inject(HttpUsersService);
    get.mockReturnValueOnce(of(null)).mockReturnValueOnce(throwError(() => error)).mockReturnValueOnce(of(user));
    await expect(service.queryUserById(' ')).resolves.toEqual({ user: null });
    await expect(service.queryUserById()).rejects.toBe(error);
    session = null;
    await expect(service.queryUserById()).resolves.toEqual({ user });
    expect(writeUser).not.toHaveBeenCalled();
  });
});

describe('HTTP account requests', () => {
  const request = { userId: 'user-id' };
  const get = vi.fn();
  const post = vi.fn();
  const withRequestTimeout = vi.fn((_route: string, task: Promise<unknown>) => task);
  let service: HttpUsersService;
  let response: Subject<unknown>;

  beforeEach(() => {
    response = new Subject();
    get.mockReset();
    post.mockReset().mockReturnValue(response);
    withRequestTimeout.mockClear();
    TestBed.configureTestingModule({ providers: [
      HttpUsersService,
      { provide: HttpClient, useValue: { get, post } },
      { provide: SessionService, useValue: {} },
      { provide: OfflineCacheService, useValue: {} },
      { provide: RouteDelayService, useValue: { withRequestTimeout } }
    ] });
    service = TestBed.inject(HttpUsersService);
  });

  afterEach(() => TestBed.resetTestingModule());

  it('selects by role, drops rows without an identity and normalizes optional profile fields', async () => {
    const coordinates = { latitude: 0, longitude: 18 };
    get.mockReturnValueOnce(of(null)).mockReturnValueOnce(of([
      { id: ' ' }, {}, { id: 'basic' }, { id: 'broken', profileFormVersion: 'invalid' },
      { id: ' admin ', name: ' Alex ', city: ' Bratislava ', gender: ' MAN ', avatarUrl: ' file.png ',
        initials: ' A ', profileFormVersion: '3.9', locationRequired: true, locationCoordinates: coordinates,
        status: ' deleted ', deletedAtIso: '2026-03-05' }
    ]));
    expect(await service.queryAvailableDemoUsers()).toEqual([]);
    expect(get).toHaveBeenCalledWith(expect.stringMatching(/\/auth\/demo-users$/), { params: { role: 'member' } });
    const rows = await service.queryAvailableDemoUsers('admin');
    expect(get).toHaveBeenLastCalledWith(expect.stringMatching(/\/auth\/demo-users$/), { params: { role: 'admin' } });
    expect(rows).toEqual([
      { id: 'basic', name: '', initials: '', city: '', gender: 'woman', avatarUrl: '', locationRequired: false,
        locationCoordinates: null, profileFormVersion: undefined, status: '', deletedAtIso: null },
      expect.objectContaining({ id: 'broken', profileFormVersion: 0 }),
      { id: 'admin', name: 'Alex', city: 'Bratislava', gender: 'man', avatarUrl: 'file.png',
        initials: 'A', profileFormVersion: 3, locationRequired: true, locationCoordinates: coordinates,
        status: 'deleted', deletedAtIso: '2026-03-05' }
    ]);
  });

  it('sends both coordinates including zero, and treats missing or mistyped eligibility flags as false', async () => {
    const allowed = { eligible: true, partitionKey: 'SK', message: 'In range', securityGateEnabled: true, locationRequired: true };
    const denied = { eligible: false, partitionKey: null, message: null, securityGateEnabled: false, locationRequired: false };
    get.mockReturnValueOnce(of(allowed)).mockReturnValueOnce(of({ eligible: 'yes', message: 1, partitionKey: 3 }))
      .mockReturnValue(of(null));
    expect(await service.checkLocationEligibility({ latitude: 0, longitude: -10.5 })).toEqual(allowed);
    expect(get).toHaveBeenCalledWith(expect.stringMatching(/\/auth\/eligibility$/), { params: { latitude: '0', longitude: '-10.5' } });
    for (const point of [undefined, { latitude: NaN, longitude: 5 }, { latitude: 1, longitude: Infinity }]) {
      expect(await service.checkLocationEligibility(point)).toEqual(denied);
      expect(get).toHaveBeenLastCalledWith(expect.any(String), { params: {} });
    }
  });

  it('skips blank profile ids and respects timeout and server normalization on profile save', async () => {
    const profile = { id: 'profile-id', name: 'Alex ' } as UserDto;
    const updated = { ...profile, name: 'Alex' };
    post.mockReturnValueOnce(of(updated)).mockReturnValueOnce(of(null));
    expect(await service.saveUserProfile({ ...profile, id: ' ' })).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(await service.saveUserProfile(profile, 2000)).toBe(updated);
    expect(post).toHaveBeenCalledWith(expect.stringMatching(/\/auth\/me\/profile$/), profile);
    expect(withRequestTimeout).toHaveBeenCalledWith('/auth/me', expect.anything(), 'Profile save request timeout.', 2000);
    expect(await service.saveUserProfile(profile)).toBe(profile);
  });

  for (const action of ['logoutUser', 'deleteUser'] as const) {
    const logout = action === 'logoutUser';
    const route = logout ? '/auth/me/logout' : '/auth/me/delete';
    const timeout = logout ? 'Logout request timeout.' : 'Delete account request timeout.';
    const failed = { submitted: false, message: logout ? 'Unable to log out.' : 'Unable to delete account.' };

    describe(action, () => {
      it('keeps the rejection message, applies timeout and detaches the cancellation listener on response', async () => {
        const controller = new AbortController();
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        const result = service[action](request, controller.signal, 1234);
        expect(post).toHaveBeenCalledWith(expect.stringContaining(route), request);
        expect(withRequestTimeout).toHaveBeenCalledWith(route, expect.anything(), timeout, 1234);
        response.next({ submitted: false, message: 'Pending approval' });
        response.complete();
        expect(await result).toEqual({ submitted: false, message: 'Pending approval' });
        expect(remove.mock.calls.map(args => args.slice(0, 2))).toContainEqual(['abort', expect.any(Function)]);
      });

      it.each([{ payload: null }, { payload: { message: 1 } }, { payload: undefined }])(
        'handles a successful response without a message %o', async ({ payload }) => {
          const result = service[action](request);
          if (payload !== undefined) response.next(payload);
          response.complete();
          expect(await result).toEqual({ submitted: true, message: null });
        });

      it('does not start an already cancelled request', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(service[action](request, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        expect(post).not.toHaveBeenCalled();
      });

      it('unsubscribes on in-flight cancellation and propagates the abort error', async () => {
        const controller = new AbortController();
        const result = service[action](request, controller.signal);
        expect(response.observed).toBe(true);
        controller.abort();
        await expect(result).rejects.toMatchObject({ name: 'AbortError' });
        expect(response.observed).toBe(false);
      });

      it('propagates timeouts so callers can ask to retry', async () => {
        const error = new Error(timeout);
        const result = service[action](request);
        response.error(error);
        await expect(result).rejects.toBe(error);
      });

      it.each([401, 503])('treats HTTP %s as a failure except for an already expired logout session', async status => {
        const result = service[action](request);
        response.error(new HttpErrorResponse({ status }));
        expect(await result).toEqual(logout && status === 401 ? { submitted: true, message: null } : failed);
      });
    });
  }

  it('long polls with the normalized identity and cursor, accepting only snapshots that include counters', async () => {
    expect(await service.queryUserRealtimeLongPoll('  ')).toBeNull();
    expect(post).not.toHaveBeenCalled();
    const snapshot = { counters: { chats: 0 }, cursor: 'next' };
    const first = service.queryUserRealtimeLongPoll(' user-id ', 'previous');
    expect(post).toHaveBeenCalledWith(expect.stringMatching(/\/auth\/me\/realtime\/long-poll$/),
      { userId: 'user-id', cursor: 'previous' });
    response.next(snapshot);
    expect(await first).toEqual(snapshot);
    const refresh = service.queryUserRealtimeLongPoll('user-id');
    expect(post).toHaveBeenLastCalledWith(expect.any(String), { userId: 'user-id', cursor: null });
    response.next({ cursor: 'empty' });
    response.complete();
    expect(await refresh).toBeNull();
  });

  it('handles immediate interceptor responses, errors and empty completions without stale abort listeners', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    post.mockReturnValueOnce(of({ submitted: true, message: 'Already signed out' }))
      .mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 401 })))
      .mockReturnValueOnce(EMPTY);
    expect(await service.logoutUser(request, controller.signal)).toEqual({ submitted: true, message: 'Already signed out' });
    expect(await service.logoutUser(request, controller.signal)).toEqual({ submitted: true, message: null });
    expect(await service.deleteUser(request, controller.signal)).toEqual({ submitted: true, message: null });
    const listeners = add.mock.calls.filter(([type]) => type === 'abort').map(args => args.slice(0, 2));
    expect(listeners).toHaveLength(3);
    expect(remove.mock.calls.map(args => args.slice(0, 2))).toEqual(listeners);
  });
});
