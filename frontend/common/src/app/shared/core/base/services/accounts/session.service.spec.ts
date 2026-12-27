import { TestBed } from '@platform/testing';

import { environment } from '../../../../../../environments/environment';
import { APP_STORAGE_KEYS } from '../../../common/storage-scope';
import { UserDto, type FirebaseAuthRequestDto } from '../../../contracts/accounts/user.interface';
import { HttpSessionRegistryService } from '../../../http/services/accounts/session-registry.service';
import { OfflineCacheService } from '../platform/offline-cache.service';
import { FirebaseAuthService } from './firebase-auth.service';
import { SessionService } from './session.service';
import { AppMemoryDb } from '../../../common/app.db';

describe('SessionService account sessions', () => {
  const originalActivitiesDataSource = environment.activitiesDataSource;
  const installerEmail =
    'operator-0123456789abcdef01234567@deployment.invalid';
  const registerPasswordLogin = vi.fn();
  const firebaseSignIn = vi.fn();
  const firebaseRestore = vi.fn();
  const firebaseSignOut = vi.fn();
  const firebaseGetIdToken = vi.fn();
  const cancelAccountLink = vi.fn();
  const registerLogin = vi.fn();
  const registerDemoLogin = vi.fn();
  const revokeDemoSession = vi.fn();
  const revokeSession = vi.fn();

  const keys = new Map<string, CryptoKey>();
  beforeEach(async () => {
    const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto');
    vi.stubGlobal('crypto', webcrypto);
    keys.clear();
    // Session tests do not start the unrelated asynchronous messaging tree.
    vi.spyOn(SessionService.prototype as unknown as {
      initializeFirebaseMessagingForSession(session: unknown): Promise<void>;
    }, 'initializeFirebaseMessagingForSession').mockResolvedValue(undefined);
    environment.activitiesDataSource = originalActivitiesDataSource;
    localStorage.clear();
    sessionStorage.clear();
    registerPasswordLogin.mockReset();
    firebaseSignIn.mockReset();
    cancelAccountLink.mockReset();
    firebaseRestore.mockReset().mockResolvedValue(null);
    firebaseSignOut.mockReset().mockResolvedValue(undefined);
    firebaseGetIdToken.mockReset().mockResolvedValue('firebase-token');
    registerLogin.mockReset().mockImplementation((sessionId: string) => Promise.resolve(loginResponse(sessionId)));
    registerDemoLogin.mockReset().mockResolvedValue({
      accepted: true,
      existingSession: false,
      outcome: 'ACCEPTED',
      activeSessionCount: 1,
      maxActiveSessions: 2
    });
    revokeDemoSession.mockReset().mockResolvedValue(undefined);
    revokeSession.mockReset().mockResolvedValue(undefined);
    TestBed.configureTestingModule({
      providers: [
        SessionService,
        { provide: AppMemoryDb, useValue: {
          readIndexedDbTableEntry: async (key: string) => keys.get(key) ?? null,
          updateIndexedDbTableEntry: async (key: string, update: (current: CryptoKey | null) => CryptoKey) => {
            const value = structuredClone(update(keys.get(key) ?? null));
            keys.set(key, value);
            return structuredClone(value);
          }
        } },
        {
          provide: FirebaseAuthService,
          useValue: {
            signIn: firebaseSignIn,
            cancelAccountLink,
            restoreSessionProfile: firebaseRestore,
            signOut: firebaseSignOut,
            getIdToken: firebaseGetIdToken
          }
        },
        {
          provide: HttpSessionRegistryService,
          useValue: {
            registerLogin,
            registerPasswordLogin,
            registerDemoLogin,
            revokeDemoSession,
            revokeSession
          }
        }
      ]
    });
  });

  afterEach(async () => {
    await TestBed.inject(SessionService).ensureSession();
    environment.activitiesDataSource = originalActivitiesDataSource;
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('retains the current profile on renewal and blocks late writes after switching or logging out', async () => {
    const service = TestBed.inject(SessionService);
    const cache = TestBed.inject(OfflineCacheService);
    const first = { user: { ...new UserDto(), id: 'first' } };
    const second = { user: { ...new UserDto(), id: 'second' } };

    expect(service.startDemoSession('first')).toBeTruthy();
    cache.writeUser('first', first);
    expect(service.startDemoSession('first')).toBeTruthy();
    expect(cache.readUser('first')).toMatchObject({ user: { id: 'first' } });

    expect(service.startDemoSession('second')).toBeTruthy();
    cache.writeUser('first', first);
    expect(cache.readUser('first')).toBeNull();
    cache.writeUser('second', second);
    expect(cache.readUser('second')).toMatchObject({ user: { id: 'second' } });

    await service.logout();
    cache.writeUser('second', second);
    expect(cache.readUser('second')).toBeNull();
    expect(service.startDemoSession('first')).toBeTruthy();
    cache.writeUser('first', first);
    expect(cache.readUser('first')).toMatchObject({ user: { id: 'first' } });
  });

  it('persists only the current Firebase session avatar preview and restores it', async () => {
    const session = { kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', sessionId: 'current-session', profile: {
      id: 'firebase-user', name: 'User', email: 'user@example.test', initials: 'U'
    } };
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify(session));
    const service = TestBed.inject(SessionService);
    service.setSessionAvatarPreview('old-session', '/wrong.webp');
    expect(service.currentSession()).not.toHaveProperty('avatarImageUrl', '/wrong.webp');
    service.setSessionAvatarPreview('current-session', '/correct.webp');
    expect(service.currentSession()).toMatchObject({ avatarImageUrl: '/correct.webp' });
    await service.ensureSession();
    const restored = TestBed.runInInjectionContext(() => new SessionService());
    await expect(restored.ensureSession()).resolves.toMatchObject({ avatarImageUrl: '/correct.webp' });
    expect(firebaseRestore).not.toHaveBeenCalled();
  });

  it('keeps image bytes across restoration but rejects stale session/source results and clears changed photos', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', sessionId: 'current',
      profile: { id: 'firebase-user', name: 'User', email: 'user@example.test', initials: 'U' }, avatarImageUrl: '/photo.webp' }));
    const service = TestBed.inject(SessionService);
    const preview = 'data:image/webp;base64,UklGRg==';
    service.setSessionAvatarPreviewData('old', '/photo.webp', preview);
    service.setSessionAvatarPreviewData('current', '/old.webp', preview);
    expect(service.currentSession()).not.toHaveProperty('avatarImageDataUrl', preview);
    service.setSessionAvatarPreviewData('current', '/photo.webp', preview);
    service.setSessionAvatarPreview('current', '/photo.webp');
    await service.ensureSession();
    const restored = TestBed.runInInjectionContext(() => new SessionService());
    await expect(restored.ensureSession()).resolves.toMatchObject({ avatarImageDataUrl: preview });
    service.setSessionAvatarPreview('current', '');
    expect(service.currentSession()).toHaveProperty('avatarImageDataUrl', undefined);
    service.setSessionAvatarPreviewData('current', '/photo.webp', preview);
    expect(service.currentSession()).toHaveProperty('avatarImageDataUrl', undefined);
  });

  it.each(['data:image/svg+xml;base64,PHN2Zz4=', 'data:image/webp;base64,' + 'A'.repeat(90000)])(
    'rejects unsafe or oversized stored avatar data', data => {
      localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', sessionId: 'current',
        profile: { id: 'firebase-user', name: 'User', email: 'user@example.test', initials: 'U' },
        avatarImageUrl: '/photo.webp', avatarImageDataUrl: data }));
      expect(TestBed.inject(SessionService).currentSession()).toHaveProperty('avatarImageDataUrl', undefined);
    });

  it('exchanges a password proof for the shared account session without persisting the password', async () => {
    registerPasswordLogin.mockResolvedValue(loginResponse('session:password'));
    const service = TestBed.inject(SessionService);
    await expect(service.startAuthSession(emailSignInRequest())).resolves.toMatchObject({
      kind: 'authenticated', profile: { id: 'account-user' }, accessToken: 'app-token'
    });
    expect(await service.getAccessToken()).toBe('app-token');
    await service.ensureSession();
    const stored = localStorage.getItem(APP_STORAGE_KEYS.session)!;
    expect(JSON.parse(stored)).toMatchObject({ kind: 'authenticated', version: 1 });
    for (const value of ['installer-password', 'app-token', installerEmail, 'account-user']) expect(stored).not.toContain(value);
    const key = keys.get('session.cache-key.v1')!;
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
    const restored = TestBed.runInInjectionContext(() => new SessionService());
    await expect(restored.getAccessToken()).resolves.toBe('app-token');
    expect(registerPasswordLogin).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^session:/),
      expect.objectContaining({ email: installerEmail, password: 'installer-password' }));
    expect(firebaseSignIn).not.toHaveBeenCalled();
  });

  it('rejects the same missing account ID on restoration and password login without publishing credentials', async () => {
    const response = loginResponse('invalid-account');
    response.session.profile.id = '';
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ ...response.session, kind: 'authenticated' }));
    const service = TestBed.inject(SessionService);
    expect(await service.ensureSession()).toBeNull();
    expect(await service.getAccessToken()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
    registerPasswordLogin.mockResolvedValueOnce(response);
    expect(await service.startAuthSession(emailSignInRequest())).toBeNull();
    expect(service.authNotice()).toBe('auth.session.registration.failed');
    expect(service.currentSession()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
    expect(firebaseSignIn).not.toHaveBeenCalled();
  });

  it('does not let extra response fields turn an account login into plaintext demo storage', async () => {
    const response = loginResponse('session:account');
    registerPasswordLogin.mockResolvedValue({
      ...response,
      session: { ...response.session, kind: 'demo', userId: installerEmail }
    });
    const service = TestBed.inject(SessionService);
    await expect(service.startAuthSession(emailSignInRequest())).resolves.toMatchObject({
      kind: 'authenticated', accessToken: 'app-token'
    });
    await service.ensureSession();
    const stored = localStorage.getItem(APP_STORAGE_KEYS.session)!;
    expect(JSON.parse(stored)).toMatchObject({ kind: 'authenticated', version: 1 });
    for (const value of ['app-token', installerEmail, 'session:account']) expect(stored).not.toContain(value);
    const restored = TestBed.runInInjectionContext(() => new SessionService());
    await expect(restored.getAccessToken()).resolves.toBe('app-token');
  });

  it('keeps a newly selected demo session when an account encryption write is pending', async () => {
    registerPasswordLogin.mockResolvedValue(loginResponse('session:account'));
    const service = TestBed.inject(SessionService);
    await service.startAuthSession(emailSignInRequest());
    const demo = service.startDemoSession('demo-user');
    await service.ensureSession();
    expect(JSON.parse(localStorage.getItem(APP_STORAGE_KEYS.session)!)).toEqual(demo);
    const restored = TestBed.runInInjectionContext(() => new SessionService());
    await expect(restored.ensureSession()).resolves.toEqual(demo);
  });

  it('migrates the existing plaintext account session and restores it while offline', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', ...loginResponse('legacy').session }));
    const service = TestBed.inject(SessionService);
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
    await service.ensureSession();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).not.toContain('app-token');
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const restored = TestBed.runInInjectionContext(() => new SessionService());
    await expect(restored.ensureSession()).resolves.toMatchObject({ sessionId: 'legacy', accessToken: 'app-token' });
    expect(registerLogin).not.toHaveBeenCalled();
    expect(firebaseRestore).not.toHaveBeenCalled();
  });

  it('rejects tampered ciphertext without accepting the stored account identity', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', ...loginResponse('tampered').session }));
    await TestBed.inject(SessionService).ensureSession();
    const stored = JSON.parse(localStorage.getItem(APP_STORAGE_KEYS.session)!);
    stored.ciphertext[0] ^= 1;
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify(stored));
    const restored = TestBed.runInInjectionContext(() => new SessionService());
    await expect(restored.ensureSession()).resolves.toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
  });

  it('keeps an account in memory without storing plaintext when encryption is unavailable', async () => {
    registerPasswordLogin.mockResolvedValue(loginResponse('unavailable'));
    vi.spyOn(crypto.subtle, 'generateKey').mockRejectedValue(new Error('Storage unavailable'));
    const service = TestBed.inject(SessionService);
    await service.startAuthSession(emailSignInRequest());
    await expect(service.ensureSession()).resolves.toMatchObject({ accessToken: 'app-token' });
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
  });

  it('does not replace a newly selected support perspective with a pending account restoration', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', ...loginResponse('admin').session }));
    await TestBed.inject(SessionService).ensureSession();
    const stored = localStorage.getItem(APP_STORAGE_KEYS.session);
    const restored = TestBed.runInInjectionContext(() => new SessionService());
    restored.startDemoSession('reported-user', { supportContext: { kind: 'admin-support', targetUrl: '/game?supportTarget=member' } });
    await expect(restored.ensureSession()).resolves.toMatchObject({ kind: 'demo', userId: 'reported-user' });
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBe(stored);
  });

  it('does not resurrect a logged-out account after a pending encrypted write', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', ...loginResponse('pending').session }));
    const service = TestBed.inject(SessionService);
    service.rejectSession('pending');
    await service.ensureSession();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
    expect(service.currentSession()).toBeNull();
  });

  it('restores a valid saved session and its profile image offline without consulting Firebase', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const saved = loginResponse('saved-session').session;
    const profile = { ...saved.profile, imageUrl: '/avatar.png' };
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ ...saved, kind: 'authenticated', profile }));
    const service = TestBed.inject(SessionService);
    expect(await service.restoreAuthSession()).toMatchObject({ sessionId: 'saved-session', profile });
    const reopened = TestBed.runInInjectionContext(() => new SessionService());
    expect(await reopened.restoreAuthSession()).toMatchObject({ sessionId: 'saved-session', profile });
    expect(firebaseRestore).not.toHaveBeenCalled();
    expect(registerLogin).not.toHaveBeenCalled();
  });

  it('keeps another tab’s replacement when the old encrypted session cannot be opened', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({
      kind: 'authenticated', version: 1, iv: Array(12).fill(1), ciphertext: Array(16).fill(0)
    }));
    const service = TestBed.inject(SessionService);
    const replacement = JSON.stringify({ kind: 'demo', userId: 'other-tab' });
    localStorage.setItem(APP_STORAGE_KEYS.session, replacement);
    expect(await service.ensureSession()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBe(replacement);
  });

  it('does not reuse the active account for a password request with no email', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ ...loginResponse('original').session, kind: 'authenticated' }));
    registerPasswordLogin.mockRejectedValueOnce({ status: 400 });
    const service = TestBed.inject(SessionService);
    expect(await service.startAuthSession({ provider: 'email', emailMode: 'sign-in', password: 'password' })).toBeNull();
    expect(registerPasswordLogin).toHaveBeenCalledWith(expect.not.stringMatching(/^original$/), expect.objectContaining({
      email: undefined, provider: 'password'
    }));
    expect(service.currentSessionId()).toBe('original');
    expect(firebaseSignIn).not.toHaveBeenCalled();
  });

  it('registers a password login once across concurrent clicks and session continuation', async () => {
    let accept!: (response: ReturnType<typeof loginResponse>) => void;
    registerPasswordLogin.mockReturnValue(new Promise(resolve => accept = resolve));
    const service = TestBed.inject(SessionService);
    const pending = service.startAuthSession(emailSignInRequest());
    await expect(service.startAuthSession(emailSignInRequest())).resolves.toBeNull();
    await vi.waitFor(() => expect(registerPasswordLogin).toHaveBeenCalledOnce());
    accept(loginResponse('single-login'));
    await pending;
    await expect(service.restoreAuthSession()).resolves.toMatchObject({ sessionId: 'single-login' });
    expect(registerPasswordLogin).toHaveBeenCalledOnce();
    expect(registerLogin).not.toHaveBeenCalled();
    expect(firebaseRestore).not.toHaveBeenCalled();
  });

  it('exchanges Firebase identity proof for the same canonical account session', async () => {
    firebaseSignIn.mockResolvedValue({ profile: { id: 'provider-uid', name: 'Provider', email: installerEmail, initials: 'P' } });
    const service = TestBed.inject(SessionService);
    await expect(service.startAuthSession({ provider: 'google' })).resolves.toMatchObject({
      kind: 'authenticated', profile: { id: 'account-user' }, accessToken: 'app-token'
    });
    expect(registerLogin).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'firebase-token', expect.objectContaining({ provider: 'google' }));
    expect(await service.getAccessToken()).toBe('app-token');
    expect(firebaseGetIdToken).toHaveBeenCalledOnce();
  });

  it('tries the available password proof for ordinary emails and falls back only when inapplicable', async () => {
    registerPasswordLogin.mockRejectedValue({ status: 404 });
    firebaseSignIn.mockResolvedValue({ profile: null });
    const request = { ...emailSignInRequest(), email: 'member@example.test' };
    await TestBed.inject(SessionService).startAuthSession(request);
    expect(registerPasswordLogin).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ email: request.email }));
    expect(firebaseSignIn).toHaveBeenCalledWith(request);
  });

  it.each([401, 429, 500])('does not fall through after a rejected password proof (%s)', async status => {
    registerPasswordLogin.mockRejectedValue({ status });
    const service = TestBed.inject(SessionService);
    await expect(service.startAuthSession(emailSignInRequest())).resolves.toBeNull();
    expect(firebaseSignIn).not.toHaveBeenCalled();
    expect(service.authNotice()).toBe(status === 429 ? 'auth.session.login.throttled' : 'auth.session.login.failed');
  });

  it('keeps a valid account session online and offline without reloading the identity provider', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', ...loginResponse('persisted').session }));
    const service = TestBed.inject(SessionService);
    await expect(service.ensureSession()).resolves.toMatchObject({ sessionId: 'persisted' });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await expect(service.ensureSession()).resolves.toMatchObject({ sessionId: 'persisted' });
    expect(firebaseRestore).not.toHaveBeenCalled();
    expect(registerLogin).not.toHaveBeenCalled();
  });

  it('rejects expired stored sessions regardless of login method', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated',
      ...loginResponse('expired').session, expiresAt: '2020-01-01T00:00:00Z' }));
    await expect(TestBed.inject(SessionService).ensureSession()).resolves.toBeNull();
    expect(firebaseRestore).not.toHaveBeenCalled();
  });

  it('ignores a late rejection belonging to a previous session', () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', ...loginResponse('current').session }));
    const service = TestBed.inject(SessionService);
    expect(service.rejectSession('old')).toBe(false);
    expect(service.currentSession()).not.toBeNull();
    expect(service.rejectSession('current')).toBe(true);
    expect(service.currentSession()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
  });

  it('revokes the common credential on logout without consulting the identity provider', async () => {
    environment.activitiesDataSource = 'http';
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', ...loginResponse('current').session }));
    const service = TestBed.inject(SessionService);
    await service.logout();
    expect(revokeSession).toHaveBeenCalledWith('current', 'account-user', 'app-token');
    expect(service.currentSession()).toBeNull();
    expect(firebaseGetIdToken).not.toHaveBeenCalled();
  });

  it.each(['authenticated', 'demo'])('does not revoke an already completed %s logout twice', async kind => {
    environment.activitiesDataSource = 'http';
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify(kind === 'demo'
      ? { kind: 'demo', userId: 'account-user', sessionId: 'revoked' }
      : { kind: 'authenticated', ...loginResponse('revoked').session }));
    const service = TestBed.inject(SessionService);
    await service.logout({ sessionAlreadyRevoked: true });
    await service.ensureSession();
    expect(revokeSession).not.toHaveBeenCalled();
    expect(revokeDemoSession).not.toHaveBeenCalled();
    expect(service.currentSession()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
  });

  it('publishes a tracked demo session only after server registration accepts it', async () => {
    let acceptRegistration!: (value: {
      accepted: boolean;
      existingSession: boolean;
      outcome: string;
      activeSessionCount: number;
      maxActiveSessions: number;
    }) => void;
    registerDemoLogin.mockReturnValue(new Promise(resolve => {
      acceptRegistration = resolve;
    }));
    const service = TestBed.inject(SessionService);

    const login = service.startTrackedDemoSession('demo-user');

    expect(service.currentSession()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
    await vi.waitFor(() => expect(registerDemoLogin).toHaveBeenCalledOnce());

    acceptRegistration({
      accepted: true,
      existingSession: false,
      outcome: 'ACCEPTED',
      activeSessionCount: 1,
      maxActiveSessions: 2
    });

    await expect(login).resolves.toMatchObject({ kind: 'demo', userId: 'demo-user' });
    expect(service.currentSession()).toMatchObject({ kind: 'demo', userId: 'demo-user' });
  });

  it('reuses the tracked demo session when the same browser reopens the same user', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({
      kind: 'demo',
      userId: 'admin-demo-ava',
      sessionId: 'session:current-browser'
    }));
    registerDemoLogin.mockResolvedValue({
      accepted: true,
      existingSession: true,
      outcome: 'ACCEPTED',
      activeSessionCount: 2,
      maxActiveSessions: 2
    });
    const service = TestBed.inject(SessionService);

    await expect(service.startTrackedDemoSession('admin-demo-ava')).resolves.toMatchObject({
      kind: 'demo',
      userId: 'admin-demo-ava',
      sessionId: 'session:current-browser'
    });

    expect(registerDemoLogin).toHaveBeenCalledWith(
      'session:current-browser',
      'admin-demo-ava',
      expect.objectContaining({ provider: 'demo' })
    );
  });

  it('keeps the current browser session when another tracked demo login is rejected', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({
      kind: 'demo',
      userId: 'admin-demo-ava',
      sessionId: 'session:current-browser'
    }));
    registerDemoLogin.mockRejectedValue({ status: 409 });
    const service = TestBed.inject(SessionService);

    await expect(service.startTrackedDemoSession('other-demo-user')).resolves.toBeNull();

    expect(service.currentSession()).toMatchObject({
      kind: 'demo',
      userId: 'admin-demo-ava',
      sessionId: 'session:current-browser'
    });
    expect(JSON.parse(localStorage.getItem(APP_STORAGE_KEYS.session) ?? '{}'))
      .toMatchObject({ sessionId: 'session:current-browser' });
  });

  it.each([
    ['explicit refusal', 'auth.session.limit.reached'],
    ['transport failure', 'auth.session.registration.failed'],
    ['invalid status', 'auth.session.registration.failed']
  ])('preserves the current account and reports a tracked demo %s', async (reason, notice) => {
    const service = TestBed.inject(SessionService);
    const previous = service.startDemoSession('current');
    const stored = localStorage.getItem(APP_STORAGE_KEYS.session);
    if (reason === 'explicit refusal') registerDemoLogin.mockResolvedValueOnce({ accepted: false });
    else registerDemoLogin.mockRejectedValueOnce({ status: reason === 'invalid status' ? 'unknown' : 503 });
    expect(await service.startTrackedDemoSession('replacement')).toBeNull();
    expect(service.authNotice()).toBe(notice);
    expect(service.currentSession()).toBe(previous);
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBe(stored);
    expect(revokeDemoSession).not.toHaveBeenCalled();
  });

  it.each(['refused', 'rejected'])('ignores a delayed %s registration after switching accounts', async status => {
    const service = TestBed.inject(SessionService);
    let finish!: () => void;
    registerDemoLogin.mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = () => status === 'refused' ? resolve({ accepted: false }) : reject({ status: 409 });
    }));
    const pending = service.startTrackedDemoSession('first');
    await vi.waitFor(() => expect(registerDemoLogin).toHaveBeenCalledOnce());
    const replacement = service.startDemoSession('second');
    finish();
    expect(await pending).toBeNull();
    expect(service.currentSession()).toBe(replacement);
    expect(service.authNotice()).toBe('');
    expect(revokeDemoSession).not.toHaveBeenCalled();
  });

  it.each([undefined, '   '])('registers a new identifier for a legacy demo with missing session ID %s', async sessionId => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'demo', userId: ' old ', sessionId }));
    const service = TestBed.inject(SessionService);
    expect(service.currentSessionId()).toBe('');
    const tracked = await service.startTrackedDemoSession('old');
    expect(tracked).toMatchObject({ kind: 'demo', userId: 'old', sessionId: expect.stringMatching(/^session:/) });
    expect(registerDemoLogin).toHaveBeenCalledWith(tracked?.sessionId, 'old', expect.anything());
  });

  it('discards an expired previously valid saved session when reopening the browser', async () => {
    const service = TestBed.inject(SessionService);
    const now = Date.now();
    const response = loginResponse('old-session');
    response.session.expiresAt = new Date(now + 60_000).toISOString();
    registerPasswordLogin.mockResolvedValueOnce(response);
    await service.startAuthSession(emailSignInRequest());
    await service.ensureSession();
    expect(JSON.parse(localStorage.getItem(APP_STORAGE_KEYS.session)!)).toMatchObject({ kind: 'authenticated', version: 1 });
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_001);
    const reopened = TestBed.runInInjectionContext(() => new SessionService());
    expect(await reopened.ensureSession()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
  });

  it('does not replace the acting administrator when tab storage rejects a write', () => {
    const service = TestBed.inject(SessionService);
    const admin = service.startDemoSession('admin');
    const removeItem = vi.fn();
    vi.stubGlobal('sessionStorage', { setItem: () => { throw new Error('Storage full'); }, removeItem });
    expect(service.startDemoSession('target', { supportContext: { kind: 'admin-support' } })).toBeNull();
    expect(removeItem).toHaveBeenCalledWith(APP_STORAGE_KEYS.adminSupportSession);
    expect(service.currentSession()).toBe(admin);
    expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBe('admin');
  });

  it.each([false, true])('preserves the current account if the browser blocks a tracked demo (existing=%s)', async existingSession => {
    const service = TestBed.inject(SessionService);
    const previous = service.startDemoSession('current');
    registerDemoLogin.mockResolvedValueOnce({ accepted: true, existingSession });
    vi.stubGlobal('localStorage', undefined);
    expect(await service.startTrackedDemoSession('new')).toBeNull();
    expect(service.currentSession()).toBe(previous);
    expect(service.authNotice()).toBe('auth.session.registration.failed');
    if (existingSession) expect(revokeDemoSession).not.toHaveBeenCalled();
    else expect(revokeDemoSession).toHaveBeenCalledExactlyOnceWith(registerDemoLogin.mock.calls[0][0], 'new');
  });

  it.each([false, true])('undoes a partial demo write when the browser quota is exhausted (previous=%s)', previous => {
    const service = TestBed.inject(SessionService);
    const before = previous ? service.startDemoSession('existing') : null;
    const original = Storage.prototype.setItem;
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
      if (key === APP_STORAGE_KEYS.session) throw new DOMException('Full', 'QuotaExceededError');
      original.call(this, key, value);
    });
    try {
      expect(service.startDemoSession('candidate')).toBeNull();
      expect(service.currentSession()).toBe(before);
      expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBe(previous ? 'existing' : null);
    } finally { write.mockRestore(); }
  });

  it('can load and close an ordinary demo when tab storage is unavailable throughout', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'demo', userId: 'member' }));
    vi.stubGlobal('sessionStorage', undefined);
    const service = TestBed.inject(SessionService);
    expect(service.activeUserId()).toBe('member');
    await service.logout();
    expect(service.currentSession()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
  });

  it.each([undefined, ' '])('uses a tab-scoped support perspective without shared storage (ID %s)', async sessionId => {
    sessionStorage.setItem(APP_STORAGE_KEYS.adminSupportSession, JSON.stringify({
      kind: 'demo', userId: ' target ', sessionId, supportContext: { kind: 'admin-support' }
    }));
    vi.stubGlobal('localStorage', undefined);
    const service = TestBed.inject(SessionService);
    expect(await service.ensureSession()).toMatchObject({ kind: 'demo', userId: 'target', supportContext: { kind: 'admin-support' } });
    expect(service.currentSessionId()).toBe('');
  });

  it('revokes a tracked demo session before logout completes', async () => {
    environment.activitiesDataSource = 'http';
    const service = TestBed.inject(SessionService);
    const session = await service.startTrackedDemoSession('demo-user');

    await service.logout();

    expect(revokeDemoSession).toHaveBeenCalledWith(
      session?.kind === 'demo' ? session.sessionId : '',
      'demo-user'
    );
    expect(service.currentSession()).toBeNull();
  });

  it('logs out a local demo session without contacting the session registry', async () => {
    environment.activitiesDataSource = 'local';
    const service = TestBed.inject(SessionService);
    service.startDemoSession('demo-user');

    await service.logout();

    expect(revokeDemoSession).not.toHaveBeenCalled();
    expect(revokeSession).not.toHaveBeenCalled();
    expect(service.currentSession()).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
  });

  it('keeps an admin help perspective in the new tab without replacing the admin session', () => {
    const service = TestBed.inject(SessionService);
    service.startDemoSession('admin-demo-ava');
    const storedAdminSession = localStorage.getItem(APP_STORAGE_KEYS.session);

    expect(service.startDemoSession('reported-user', {
      supportContext: {
        kind: 'admin-support',
        targetUrl: '/game?supportTarget=member'
      }
    })).toMatchObject({
      kind: 'demo',
      userId: 'reported-user',
      supportContext: { kind: 'admin-support' }
    });

    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBe(storedAdminSession);
    expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBe('admin-demo-ava');
    expect(JSON.parse(sessionStorage.getItem(APP_STORAGE_KEYS.adminSupportSession) ?? '{}'))
      .toMatchObject({
        kind: 'demo',
        userId: 'reported-user',
        supportContext: { kind: 'admin-support' }
      });
  });

  it('publishes an admin help perspective only after its server session is registered', async () => {
    const service = TestBed.inject(SessionService);
    service.startDemoSession('admin-demo-ava');
    const storedAdminSession = localStorage.getItem(APP_STORAGE_KEYS.session);

    await expect(service.startTrackedDemoSession('reported-user', {
      supportContext: {
        kind: 'admin-support',
        targetUrl: '/game?supportTarget=member'
      }
    })).resolves.toMatchObject({
      kind: 'demo',
      userId: 'reported-user',
      supportContext: { kind: 'admin-support' }
    });

    expect(registerDemoLogin).toHaveBeenCalledWith(
      expect.stringMatching(/^session:/),
      'reported-user',
      expect.objectContaining({ provider: 'demo' })
    );
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBe(storedAdminSession);
    expect(JSON.parse(sessionStorage.getItem(APP_STORAGE_KEYS.adminSupportSession) ?? '{}'))
      .toMatchObject({
        kind: 'demo',
        userId: 'reported-user',
        sessionId: expect.stringMatching(/^session:/),
        supportContext: { kind: 'admin-support' }
      });
  });

  it('restores the tab-scoped admin help perspective before the shared browser session', () => {
    localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({
      kind: 'demo',
      userId: 'admin-demo-ava',
      sessionId: 'session:admin'
    }));
    sessionStorage.setItem(APP_STORAGE_KEYS.adminSupportSession, JSON.stringify({
      kind: 'demo',
      userId: 'reported-user',
      sessionId: 'session:support',
      supportContext: {
        kind: 'admin-support',
        targetUrl: '/game?supportTarget=member'
      }
    }));

    expect(TestBed.inject(SessionService).currentSession()).toMatchObject({
      kind: 'demo',
      userId: 'reported-user',
      sessionId: 'session:support'
    });
  });

  it('does not clear the admin session when the tab-scoped help perspective logs out', async () => {
    environment.activitiesDataSource = 'http';
    const service = TestBed.inject(SessionService);
    service.startDemoSession('admin-demo-ava');
    const storedAdminSession = localStorage.getItem(APP_STORAGE_KEYS.session);
    service.startDemoSession('reported-user', {
      supportContext: { kind: 'admin-support' }
    });

    await service.logout();

    expect(service.currentSession()).toBeNull();
    expect(sessionStorage.getItem(APP_STORAGE_KEYS.adminSupportSession)).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBe(storedAdminSession);
    expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBe('admin-demo-ava');
    expect(revokeDemoSession).toHaveBeenCalledWith(
      expect.stringMatching(/^session:/),
      'reported-user'
    );
  });

  describe('switching identities after demo entry', () => {
    const profile = { id: 'provider', name: 'New user', email: 'account@example.test', initials: 'N' };

    beforeEach(() => {
      environment.activitiesDataSource = 'http';
      firebaseSignIn.mockResolvedValue({ profile });
    });

    it('cancels only the actual demo entry, even when the same registered identity reopened the page', async () => {
      const service = TestBed.inject(SessionService);
      const initial = await service.startTrackedDemoSession('demo-member');
      const next = await service.startTrackedDemoSession('demo-member');
      expect(next?.sessionId).toBe(initial?.sessionId);
      await service.cancelDemoEntry(initial!);
      expect(service.currentSession()).toBe(next);
      expect(revokeDemoSession).not.toHaveBeenCalled();
      await service.cancelDemoEntry(next!);
      expect(await service.ensureSession()).toBeNull();
      expect(revokeDemoSession).toHaveBeenCalledExactlyOnceWith(next!.sessionId, 'demo-member');
      expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
      expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBeNull();
      const authenticated = await service.startAuthSession();
      await service.cancelDemoEntry(next!);
      await service.cancelDemoEntry(authenticated!);
      expect(await service.ensureSession()).toBe(authenticated);
      expect(revokeSession).not.toHaveBeenCalled();
      expect(firebaseSignOut).not.toHaveBeenCalled();
    });

    it('can finish account registration when the host has no window for native diagnostics', async () => {
      const service = TestBed.inject(SessionService);
      vi.stubGlobal('window', undefined);
      try {
        expect(await service.startAuthSession()).toMatchObject({ kind: 'authenticated', profile: { id: 'account-user' } });
        expect(registerLogin).toHaveBeenCalledOnce();
        expect(await service.getAccessToken()).toBe('app-token');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('keeps Firebase login and logout usable in memory without persistent browser storage', async () => {
      vi.stubGlobal('localStorage', undefined);
      const service = TestBed.inject(SessionService);
      const current = await service.startAuthSession();
      expect(current).toMatchObject({kind: 'authenticated', profile: {id: 'account-user'}});
      expect(await service.getAccessToken()).toBe('app-token');
      await service.logout();
      expect(revokeSession).toHaveBeenCalledExactlyOnceWith(current!.sessionId, 'account-user', 'app-token');
      expect(await service.ensureSession()).toBeNull();
      const later = TestBed.runInInjectionContext(() => new SessionService());
      expect(await later.ensureSession()).toBeNull();
    });

    it('does not attempt to revoke a legacy demo without a registry identifier when it closes', async () => {
      localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({kind: 'demo', userId: 'legacy'}));
      const service = TestBed.inject(SessionService);
      expect(service.activeUserId()).toBe('legacy');
      await service.logout();
      expect(service.currentSession()).toBeNull();
      expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
      expect(revokeDemoSession).not.toHaveBeenCalled();
    });

    it('prefers tab support over an encrypted account and can still recover that account after the tab logs out', async () => {
      const account = TestBed.inject(SessionService);
      await account.startAuthSession();
      await account.ensureSession();
      const saved = localStorage.getItem(APP_STORAGE_KEYS.session);
      expect(saved).toBeTruthy();
      sessionStorage.setItem(APP_STORAGE_KEYS.adminSupportSession, JSON.stringify({
        kind: 'demo', userId: 'reported', sessionId: 'support', supportContext: {kind: 'admin-support'}
      }));
      const support = TestBed.runInInjectionContext(() => new SessionService());
      expect(await support.ensureSession()).toMatchObject({kind: 'demo', userId: 'reported'});
      expect(await support.getAccessToken()).toBeNull();
      await support.logout();
      expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBe(saved);
      expect(revokeDemoSession).toHaveBeenCalledExactlyOnceWith('support', 'reported');
      expect(revokeSession).not.toHaveBeenCalled();
      const reopened = TestBed.runInInjectionContext(() => new SessionService());
      expect(await reopened.getAccessToken()).toBe('app-token');
      expect(reopened.currentSessionId()).toBe(account.currentSessionId());
    });

    it('leaves a replacement login alone when an obsolete saved account fails to restore', async () => {
      localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({
        kind: 'authenticated', version: 1, iv: Array(12).fill(1), ciphertext: [0]
      }));
      const service = TestBed.inject(SessionService);
      const current = service.startDemoSession('replacement');
      expect(await service.ensureSession()).toBe(current);
      const reopened = TestBed.runInInjectionContext(() => new SessionService());
      expect(await reopened.ensureSession()).toMatchObject({kind: 'demo', userId: 'replacement'});
    });

    it('does not republish a delayed demo login after logout and a later successful Google login', async () => {
      const service = TestBed.inject(SessionService);
      let accept!: () => void;
      registerDemoLogin.mockReturnValueOnce(new Promise(resolve => {
        accept = () => resolve({ accepted: true });
      }));
      const pending = service.startTrackedDemoSession('admin-demo-ava');
      await vi.waitFor(() => expect(registerDemoLogin).toHaveBeenCalledOnce());
      await service.logout();
      const account = await service.startAuthSession();
      expect(account).toMatchObject({ kind: 'authenticated', profile: { id: 'account-user' } });
      accept();
      await expect(pending).resolves.toBeNull();
      expect(revokeDemoSession).toHaveBeenCalledExactlyOnceWith(registerDemoLogin.mock.calls[0][0], 'admin-demo-ava');
      expect(await service.ensureSession()).toEqual(account);
      expect(service.activeUserId()).toBe('account-user');
      expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBeNull();
      expect(await service.getAccessToken()).toBe('app-token');
    });

    it('does not revoke the active demo when a delayed registration reused the same session ID', async () => {
      const service = TestBed.inject(SessionService);
      const admin = await service.startTrackedDemoSession('admin-demo-ava');
      let accept!: () => void;
      registerDemoLogin.mockReturnValueOnce(new Promise(resolve => {
        accept = () => resolve({ accepted: true, existingSession: true });
      }));
      const pending = service.startTrackedDemoSession('admin-demo-ava');
      await vi.waitFor(() => expect(registerDemoLogin).toHaveBeenCalledTimes(2));
      const reopened = await service.startTrackedDemoSession('admin-demo-ava');
      expect(reopened?.sessionId).toBe(admin?.sessionId);
      expect(registerDemoLogin.mock.calls[1][0]).toBe(reopened?.sessionId);
      accept();
      await pending;
      expect(revokeDemoSession).not.toHaveBeenCalled();
      expect(await service.ensureSession()).toEqual(reopened);
      expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBe('admin-demo-ava');
    });

    it('keeps a registered demo admin on restoration and allows switching after logout', async () => {
      const service = TestBed.inject(SessionService);
      expect(service.startDemoSession(' ')).toBeNull();
      expect(await service.startTrackedDemoSession(' ')).toBeNull();
      expect(registerDemoLogin).not.toHaveBeenCalled();
      const admin = await service.startTrackedDemoSession(' admin-demo-ava ');
      const resumed = TestBed.runInInjectionContext(() => new SessionService());
      expect(await resumed.ensureSession()).toEqual(admin);
      expect(resumed.activeUserId()).toBe('admin-demo-ava');
      expect(resumed.identity()).toBe(service.identity());
      expect(resumed.accountProfile()).toBeNull();
      await resumed.logout();
      expect(await resumed.startAuthSession()).toMatchObject({ kind: 'authenticated', profile: { id: 'account-user' } });
      expect(await resumed.getAccessToken()).toBe('app-token');
      expect(resumed.authNotice()).toBe('');
      expect(registerLogin).toHaveBeenCalledOnce();
    });
    it('reuses a browser login only when the next proof is for the same normalized email address', async () => {
      const service = TestBed.inject(SessionService);
      const first = await service.startAuthSession();
      expect(first?.sessionId).toBeTruthy();
      firebaseSignIn.mockResolvedValueOnce({ profile: { ...profile, email: ' ACCOUNT@EXAMPLE.TEST ' } });
      await service.startAuthSession();
      expect(registerLogin.mock.calls[1][0]).toBe(first?.sessionId);
      firebaseSignIn.mockResolvedValueOnce({ profile: { ...profile, email: 'other@example.test' } });
      await service.startAuthSession();
      expect(registerLogin.mock.calls[2][0]).not.toBe(first?.sessionId);
      expect(registerLogin.mock.calls[1][2].attemptId).not.toBe(registerLogin.mock.calls[0][2].attemptId);
    });

    it('allows cancellation of an outstanding provider link and clears its notice', async () => {
      const service = TestBed.inject(SessionService);
      await service.cancelFirebaseAccountLink();
      expect(cancelAccountLink).not.toHaveBeenCalled();
      firebaseSignIn.mockResolvedValueOnce({ profile: null, errorMessage: 'firebase.auth.link.required' });
      expect(await service.startAuthSession()).toBeNull();
      expect(service.authNotice()).toBe('firebase.auth.link.required');
      await service.cancelFirebaseAccountLink();
      expect(cancelAccountLink).toHaveBeenCalledOnce();
      expect(service.authNotice()).toBe('');
      expect(registerLogin).not.toHaveBeenCalled();
    });

    it.each([
      [' member@example.test ', 'Verification email sent to member@example.test. Confirm it, then continue here.'],
      [undefined, 'Verification email sent. Confirm it, then continue here.']
    ])('waits for verification before registering an account %s', async (email, notice) => {
      const service = TestBed.inject(SessionService);
      firebaseSignIn.mockResolvedValueOnce({ profile: null, emailVerificationSent: true, email });
      expect(await service.startAuthSession({ provider: 'email', emailMode: 'create', email })).toBeNull();
      expect(service.authNotice()).toBe(notice);
      expect(service.authBusy()).toBe(false);
      expect(registerLogin).not.toHaveBeenCalled();
    });

    it('rejects a missing provider token without registering an account and allows a second attempt', async () => {
      const service = TestBed.inject(SessionService);
      firebaseGetIdToken.mockResolvedValueOnce(null);
      expect(await service.startAuthSession()).toBeNull();
      expect(service.authNotice()).toBe('auth.session.registration.failed');
      expect(firebaseSignOut).toHaveBeenCalledOnce();
      expect(registerLogin).not.toHaveBeenCalled();
      expect(await service.startAuthSession()).toMatchObject({ kind: 'authenticated' });
      expect(service.authNotice()).toBe('');
    });

    it.each([
      { error: null, notice: 'auth.session.limit.reached' },
      { error: { status: 409 }, notice: 'auth.session.limit.reached' },
      { error: { status: 500 }, notice: 'auth.session.registration.failed' },
      { error: new Error('Offline'), notice: 'auth.session.registration.failed' }
    ])('signs the provider out after a rejected registry login and sets $notice', async ({ error, notice }) => {
      const service = TestBed.inject(SessionService);
      if (error) registerLogin.mockRejectedValueOnce(error);
      else registerLogin.mockResolvedValueOnce({ accepted: false });
      expect(await service.startAuthSession()).toBeNull();
      expect(service.authNotice()).toBe(notice);
      expect(service.currentSession()).toBeNull();
      expect(firebaseSignOut).toHaveBeenCalledOnce();
    });

    it.each([
      { sessionId: '' }, { accessToken: '' }, { profile: null }, { expiresAt: '2021-01-01T00:00:00Z' }
    ])('does not store an incomplete registry credential %o from either proof', async missing => {
      const service = TestBed.inject(SessionService);
      const response = { accepted: true, session: { ...loginResponse('new').session, ...missing } };
      registerLogin.mockResolvedValueOnce(response);
      registerPasswordLogin.mockResolvedValueOnce(response);
      expect(await service.startAuthSession()).toBeNull();
      expect(service.authNotice()).toBe('auth.session.registration.failed');
      expect(await service.startAuthSession(emailSignInRequest())).toBeNull();
      expect(service.authNotice()).toBe('auth.session.registration.failed');
      expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
    });

    it('does not fall back to Firebase for a password session-limit rejection', async () => {
      const service = TestBed.inject(SessionService);
      registerPasswordLogin.mockResolvedValueOnce({ accepted: false });
      expect(await service.startAuthSession(emailSignInRequest())).toBeNull();
      expect(service.authNotice()).toBe('auth.session.limit.reached');
      expect(firebaseSignIn).not.toHaveBeenCalled();
    });

    it('resumes a verified Firebase identity once and obtains a new server-issued credential', async () => {
      const service = TestBed.inject(SessionService);
      firebaseRestore.mockResolvedValue(profile);
      const first = service.restoreAuthSession();
      const follower = service.restoreAuthSession();
      expect(await follower).toBeNull();
      expect(await first).toMatchObject({ kind: 'authenticated', profile: { id: 'account-user' } });
      expect(await service.restoreAuthSession()).toBe(service.currentSession());
      expect(registerLogin).toHaveBeenCalledExactlyOnceWith(service.currentSessionId(), 'firebase-token',
        { provider: 'firebase', attemptId: expect.any(String) });
      expect(firebaseRestore).toHaveBeenCalledOnce();
      expect(service.authBusy()).toBe(false);
    });

    it('releases the busy state after missing identity, SDK network failure and refused restoration', async () => {
      const service = TestBed.inject(SessionService);
      const offline = new Error('Network failed');
      firebaseRestore.mockResolvedValueOnce(null).mockRejectedValueOnce(offline).mockResolvedValueOnce(profile);
      expect(await service.restoreAuthSession()).toBeNull();
      expect(service.authBusy()).toBe(false);
      await expect(service.restoreAuthSession()).rejects.toBe(offline);
      expect(service.authBusy()).toBe(false);
      registerLogin.mockResolvedValueOnce({ accepted: false });
      expect(await service.restoreAuthSession()).toBeNull();
      expect(service.authNotice()).toBe('auth.session.limit.reached');
      expect(service.authBusy()).toBe(false);
      expect(firebaseSignOut).toHaveBeenCalledOnce();
    });

    it('expires a previously valid session on the next access and removes the persisted credential', async () => {
      const service = TestBed.inject(SessionService);
      const now = Date.now();
      registerLogin.mockResolvedValueOnce({ accepted: true, session: {
        ...loginResponse('short-session').session, expiresAt: new Date(now + 60000).toISOString()
      } });
      await service.startAuthSession();
      expect(await service.getAccessToken()).toBe('app-token');
      vi.spyOn(Date, 'now').mockReturnValue(now + 60001);
      expect(await service.getAccessToken()).toBeNull();
      expect(service.identity()).toBeNull();
      expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
    });

    it.each(['{', '{}', '{"kind":"demo","userId":"target"}'])('drops an invalid tab perspective %s without losing the admin login', async raw => {
      localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'demo', userId: 'admin-demo-ava', sessionId: 'admin' }));
      sessionStorage.setItem(APP_STORAGE_KEYS.adminSupportSession, raw);
      const service = TestBed.inject(SessionService);
      expect(await service.ensureSession()).toMatchObject({ userId: 'admin-demo-ava' });
      expect(sessionStorage.getItem(APP_STORAGE_KEYS.adminSupportSession)).toBeNull();
    });

    it('keeps the active admin when the support tab has no usable session storage', async () => {
      const service = TestBed.inject(SessionService);
      const admin = service.startDemoSession('admin-demo-ava');
      vi.stubGlobal('sessionStorage', undefined);
      expect(await service.startTrackedDemoSession('subject', { supportContext: { kind: 'admin-support' } })).toBeNull();
      expect(service.currentSession()).toBe(admin);
    });

    it.each([false, true])('releases only a newly registered support session when the tab rejects storage (existing=%s)', async existingSession => {
      const service = TestBed.inject(SessionService);
      const admin = await service.startTrackedDemoSession('admin-demo-ava');
      const adminData = localStorage.getItem(APP_STORAGE_KEYS.session);
      registerDemoLogin.mockResolvedValueOnce({accepted: true, existingSession, outcome: 'ACCEPTED',
        activeSessionCount: 1, maxActiveSessions: 2});
      vi.stubGlobal('sessionStorage', {
        setItem: () => { throw new Error('Storage full'); }, removeItem: vi.fn()
      });
      expect(await service.startTrackedDemoSession('subject', {supportContext: {kind: 'admin-support'}})).toBeNull();
      const [supportId, owner] = registerDemoLogin.mock.calls[1];
      expect(supportId).not.toBe(admin!.sessionId);
      expect(owner).toBe('subject');
      expect(service.currentSession()).toBe(admin);
      expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBe(adminData);
      expect(revokeSession).not.toHaveBeenCalled();
      if (existingSession) expect(revokeDemoSession).not.toHaveBeenCalled();
      else expect(revokeDemoSession).toHaveBeenCalledExactlyOnceWith(supportId, 'subject');
    });

    it('clears malformed encrypted storage and safely ignores unreadable legacy session JSON', async () => {
      localStorage.setItem(APP_STORAGE_KEYS.session, '{');
      const service = TestBed.inject(SessionService);
      expect(await service.ensureSession()).toBeNull();
      for (const fields of [{}, { iv: [] }, { iv: Array(12).fill(1), ciphertext: [0] }]) {
        localStorage.setItem(APP_STORAGE_KEYS.session, JSON.stringify({ kind: 'authenticated', version: 1, ...fields }));
        const restored = TestBed.runInInjectionContext(() => new SessionService());
        expect(await restored.ensureSession()).toBeNull();
        expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
      }
    });

  });
});

function emailSignInRequest(): FirebaseAuthRequestDto {
  return {
    provider: 'email',
    emailMode: 'sign-in',
    email: 'operator-0123456789abcdef01234567@deployment.invalid',
    password: 'installer-password'
  };
}

function loginResponse(sessionId: string) {
  return { accepted: true, existingSession: false, outcome: 'ACCEPTED', activeSessionCount: 1, maxActiveSessions: 2,
    session: { sessionId, accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z',
      profile: { id: 'account-user', name: 'Account', email: 'account@example.test', initials: 'A' } } };
}
