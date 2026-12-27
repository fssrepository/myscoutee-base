import { TestBed } from '@platform/testing';
import { environment } from '../../../../../../environments/environment';
import { HttpSessionRegistryService } from '../../../http/services/accounts/session-registry.service';
import { SESSION_KEYS } from '../../application-services';
import { OfflineCacheService } from '../platform/offline-cache.service';
import { SessionService } from './session.service';
import { FacebookAuthProvider, GoogleAuthProvider, browserLocalPersistence, browserPopupRedirectResolver, initializeAuth, linkWithCredential, signInWithCredential, signInWithPopup,
  signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut,
  sendEmailVerification, onAuthStateChanged,
  type Auth, type User, type UserCredential } from 'firebase/auth';
import { FirebaseAppService } from './firebase-app.service';
import { FirebaseAuthService } from './firebase-auth.service';
import { FirebaseMessagingService } from '../notifications/firebase-messaging.service';
import { APP_STORAGE_KEYS } from '../../../common/storage-scope';

vi.mock('firebase/auth', async importOriginal => Object.assign(
  {}, await importOriginal<typeof import('firebase/auth')>(), {
  initializeAuth: vi.fn(), linkWithCredential: vi.fn(), signInWithCredential: vi.fn(), signInWithPopup: vi.fn(),
  signInWithEmailAndPassword: vi.fn(), createUserWithEmailAndPassword: vi.fn(),
  signOut: vi.fn(), sendEmailVerification: vi.fn(), onAuthStateChanged: vi.fn()
}));

describe('FirebaseAuthService provider linking', () => {
  let service: FirebaseAuthService;
  let auth: Auth;
  let user: User;
  const facebookCredential = FacebookAuthProvider.credential('disposable-test-token');
  const googleCredential = GoogleAuthProvider.credential('disposable-test-token');

  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    TestBed.configureTestingModule({ providers: [
      FirebaseAuthService, { provide: FirebaseAppService, useValue: {} }
    ] });
    service = TestBed.inject(FirebaseAuthService);
    auth = {} as Auth;
    user = { uid: 'existing-user', email: 'person@example.test', emailVerified: true,
      displayName: 'Test User', providerData: [], reload: vi.fn().mockResolvedValue(undefined),
      getIdToken: vi.fn().mockResolvedValue('fresh-token') } as unknown as User;
    vi.spyOn(service as unknown as { ensureFirebaseAuth(): Promise<Auth> }, 'ensureFirebaseAuth').mockResolvedValue(auth);
    vi.spyOn(FacebookAuthProvider, 'credentialFromError').mockReturnValue(facebookCredential);
    vi.spyOn(GoogleAuthProvider, 'credentialFromError').mockReturnValue(googleCredential);
    vi.mocked(signOut).mockResolvedValue();
    vi.mocked(linkWithCredential).mockResolvedValue({ user } as UserCredential);
  });

  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); TestBed.resetTestingModule(); localStorage.clear(); });

  async function conflict(provider: 'facebook' | 'google' = 'facebook') {
    vi.mocked(signInWithPopup).mockRejectedValueOnce({
      code: 'auth/account-exists-with-different-credential', customData: { email: ' Person@Example.Test ' }
    });
    const result = await service.signIn({ provider });
    expect(result).toEqual({ profile: null, errorMessage: 'firebase.auth.link.required' });
    expect(linkWithCredential).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  }

  it('does not expose a stored account or its token during an unresolved provider conflict', async () => {
    vi.spyOn(service, 'enabled', 'get').mockReturnValue(true);
    Object.assign(auth, { currentUser: user });
    await conflict();
    expect(await service.restoreSessionProfile()).toBeNull();
    expect(await service.getIdToken()).toBeNull();
    expect(user.getIdToken).not.toHaveBeenCalled();
    service.cancelAccountLink();
    expect((await service.restoreSessionProfile())?.id).toBe(user.uid);
  });

  it('retains the original provider proof when another provider reports a different conflict', async () => {
    await conflict('facebook');
    await conflict('google');
    vi.mocked(signInWithEmailAndPassword).mockResolvedValueOnce({ user } as UserCredential);
    const result = await service.signIn({ provider: 'email', emailMode: 'sign-in', email: user.email!, password: 'correct' });
    expect(result.profile?.id).toBe(user.uid);
    expect(linkWithCredential).toHaveBeenCalledExactlyOnceWith(user, facebookCredential);
    expect(GoogleAuthProvider.credentialFromError).not.toHaveBeenCalled();
  });

  it.each(['missing email', 'missing credential', 'password sign-in'])('does not begin linking with %s', async mode => {
    const error = { code: 'auth/account-exists-with-different-credential',
      customData: mode === 'missing email' ? {} : { email: user.email } };
    if (mode === 'missing credential') vi.mocked(GoogleAuthProvider.credentialFromError).mockReturnValueOnce(null);
    const viaPassword = mode === 'password sign-in';
    if (viaPassword) vi.mocked(signInWithEmailAndPassword).mockRejectedValueOnce(error);
    else vi.mocked(signInWithPopup).mockRejectedValueOnce(error);
    const result = await service.signIn(viaPassword ? { provider: 'email', emailMode: 'sign-in' } : { provider: 'google' });
    expect(result).toEqual({ profile: null, errorMessage: 'firebase.auth.link.failed' });
    expect(linkWithCredential).not.toHaveBeenCalled();
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user } as UserCredential);
    expect(await service.signInWithGoogle()).toMatchObject({ id: user.uid });
    expect(linkWithCredential).not.toHaveBeenCalled();
  });

  it('keeps the submitted email for a verification response without an SDK email', async () => {
    Object.assign(user, { email: null, emailVerified: false, providerData: [{ providerId: 'password' }] });
    vi.mocked(signInWithEmailAndPassword).mockResolvedValueOnce({ user } as UserCredential);
    const result = await service.signIn({ provider: 'email', emailMode: 'sign-in', email: ' person@example.test ', password: 'valid' });
    expect(result).toEqual({ profile: null, emailVerificationSent: true, email: 'person@example.test' });
    expect(sendEmailVerification).toHaveBeenCalledOnce();
  });

  it('does not expose non-string provider errors or require browser storage to report a successful retry', async () => {
    vi.mocked(signInWithPopup).mockRejectedValueOnce({ code: 400 }).mockResolvedValueOnce({ user } as UserCredential);
    expect((await service.signIn({ provider: 'google' })).errorMessage).toBe('Firebase login failed.');
    vi.stubGlobal('localStorage', undefined);
    expect(await service.signInWithGoogle()).toMatchObject({ id: user.uid });
  });

  it.each(['google', 'facebook'] as const)('uses the iOS %s credential without opening a web popup', async provider => {
    vi.stubGlobal('navigator', { userAgent: 'MyScouteeMobile/iOS' });
    Object.assign(TestBed.inject(FirebaseAppService), {
      ensureFirebaseRuntime: async () => ({ config: { projectId: 'native-test' } })
    });
    const signIn = vi.fn((name: string, _config: string, requestId: string) => {
      const credential = { providerId: name + '.com', idToken: 'test-token', rawNonce: 'test-nonce' };
      window.dispatchEvent(new CustomEvent('myscoutee-native-auth-result', { detail: { requestId, credential } }));
    });
    vi.stubGlobal('MyScouteeNativeAuth', { signIn });
    vi.mocked(signInWithCredential).mockResolvedValueOnce({ user } as UserCredential);
    try {
      expect((await service.signIn({ provider })).profile?.id).toBe('existing-user');
      expect(signIn).toHaveBeenCalledWith(provider, '{"projectId":"native-test"}', expect.any(String));
      expect(signInWithCredential).toHaveBeenCalledWith(auth, expect.objectContaining({ providerId: provider + '.com' }));
      expect(signInWithPopup).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('signs in an already linked social account directly', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.firebaseAuthProfile, 'obsolete profile');
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user } as UserCredential);
    expect((await service.signIn({ provider: 'google' })).profile?.id).toBe('existing-user');
    expect(localStorage.getItem(APP_STORAGE_KEYS.firebaseAuthProfile)).toBeNull();
    expect(linkWithCredential).not.toHaveBeenCalled();
    expect(signInWithPopup).toHaveBeenCalledWith(auth, expect.any(GoogleAuthProvider), browserPopupRedirectResolver);
  });

  it('links Facebook after a fresh Google sign-in and refreshes backend claims', async () => {
    await conflict();
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user } as UserCredential);
    const result = await service.signIn({ provider: 'google' });
    expect(linkWithCredential).toHaveBeenCalledWith(user, facebookCredential);
    expect(user.getIdToken).toHaveBeenCalledWith(true);
    expect(result.profile?.id).toBe('existing-user');
    expect(JSON.stringify(localStorage)).not.toContain('disposable-test-token');
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user } as UserCredential);
    await service.signIn({ provider: 'facebook' });
    expect(linkWithCredential).toHaveBeenCalledTimes(1);
  });

  it('links Google after Facebook authenticates the existing account', async () => {
    await conflict('google');
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user } as UserCredential);
    expect((await service.signIn({ provider: 'facebook' })).profile?.id).toBe('existing-user');
    expect(linkWithCredential).toHaveBeenCalledWith(user, googleCredential);
  });

  it('links to an existing password account after a correct password', async () => {
    await conflict();
    vi.mocked(signInWithEmailAndPassword).mockResolvedValueOnce({ user } as UserCredential);
    expect((await service.signIn({ provider: 'email', emailMode: 'sign-in', email: user.email!, password: 'correct' })).profile?.id).toBe('existing-user');
    expect(linkWithCredential).toHaveBeenCalledWith(user, facebookCredential);
  });

  it('does not link or create an account after an incorrect password; allows retry', async () => {
    await conflict();
    vi.mocked(signInWithEmailAndPassword).mockRejectedValueOnce({ code: 'auth/wrong-password' });
    expect((await service.signIn({ provider: 'email', emailMode: 'sign-in', email: user.email!, password: 'wrong' })).errorMessage).toBe('Email or password is incorrect.');
    expect(linkWithCredential).not.toHaveBeenCalled();
    expect(createUserWithEmailAndPassword).not.toHaveBeenCalled();
    vi.mocked(signInWithEmailAndPassword).mockResolvedValueOnce({ user } as UserCredential);
    expect((await service.signIn({ provider: 'email', emailMode: 'sign-in', email: user.email!, password: 'correct' })).profile?.id).toBe('existing-user');
  });

  it('refuses a different email account and signs out without linking', async () => {
    await conflict();
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user: { ...user, email: 'someone-else@example.test' } } as UserCredential);
    expect((await service.signIn({ provider: 'google' })).errorMessage).toBe('firebase.auth.link.email.mismatch');
    expect(linkWithCredential).not.toHaveBeenCalled();
    expect(signOut).toHaveBeenCalledWith(auth);
    expect(localStorage.length).toBe(0);
  });

  it('never turns registration into account linking', async () => {
    await conflict();
    expect((await service.signIn({ provider: 'email', emailMode: 'create', email: user.email!, password: 'correct' })).errorMessage).toBe('firebase.auth.link.required');
    expect(createUserWithEmailAndPassword).not.toHaveBeenCalled();
  });

  it('preserves the normal duplicate-registration error', async () => {
    vi.mocked(createUserWithEmailAndPassword).mockRejectedValueOnce({ code: 'auth/email-already-in-use' });
    expect((await service.signIn({ provider: 'email', emailMode: 'create', email: user.email!, password: 'correct' })).errorMessage).toBe('This email is already registered. Use login instead.');
    expect(linkWithCredential).not.toHaveBeenCalled();
  });

  it('uses the SDK email sign-in result without another account lookup', async () => {
    vi.mocked(signInWithEmailAndPassword).mockResolvedValueOnce({ user } as UserCredential);
    const result = await service.signIn({ provider: 'email', emailMode: 'sign-in', email: user.email!, password: 'correct' });
    expect(result.profile?.id).toBe('existing-user');
    expect(user.reload).not.toHaveBeenCalled();
    expect(sendEmailVerification).not.toHaveBeenCalled();
  });

  it('still requires email verification from the SDK sign-in result', async () => {
    Object.assign(user, { emailVerified: false, providerData: [{ providerId: 'password' }] });
    vi.mocked(signInWithEmailAndPassword).mockResolvedValueOnce({ user } as UserCredential);
    const result = await service.signIn({ provider: 'email', emailMode: 'sign-in', email: user.email!, password: 'correct' });
    expect(result.profile).toBeNull();
    expect(result.emailVerificationSent).toBe(true);
    expect(sendEmailVerification).toHaveBeenCalledOnce();
    expect(user.reload).not.toHaveBeenCalled();
  });

  it('keeps pending proof for retry after the provider popup is cancelled', async () => {
    await conflict();
    vi.mocked(signInWithPopup).mockRejectedValueOnce({ code: 'auth/popup-closed-by-user' });
    expect((await service.signIn({ provider: 'google' })).profile).toBeNull();
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user } as UserCredential);
    await service.signIn({ provider: 'google' });
    expect(linkWithCredential).toHaveBeenCalledWith(user, facebookCredential);
  });

  it('clears pending proof when the login dialog is cancelled', async () => {
    await conflict();
    service.cancelAccountLink();
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user } as UserCredential);
    await service.signIn({ provider: 'google' });
    expect(linkWithCredential).not.toHaveBeenCalled();
  });

  it('expires pending proof before another provider can be contacted', async () => {
    await conflict();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
    expect((await service.signIn({ provider: 'google' })).errorMessage).toBe('firebase.auth.link.expired');
    expect(signInWithPopup).toHaveBeenCalledTimes(1);
  });

  it('does not link a verified provider to an unverified password login', async () => {
    await conflict();
    const unverified = { ...user, emailVerified: false, providerData: [{ providerId: 'password' }] } as User;
    vi.mocked(signInWithEmailAndPassword).mockResolvedValueOnce({ user: unverified } as UserCredential);
    const result = await service.signIn({ provider: 'email', emailMode: 'sign-in', email: user.email!, password: 'correct' });
    expect(result.emailVerificationSent).toBe(true);
    expect(linkWithCredential).not.toHaveBeenCalled();
    expect(await service.getIdToken()).toBeNull();
  });

  it('fails closed and signs out if Firebase refuses linking', async () => {
    await conflict();
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user } as UserCredential);
    vi.mocked(linkWithCredential).mockRejectedValueOnce({ code: 'auth/credential-already-in-use' });
    expect((await service.signIn({ provider: 'google' })).errorMessage).toBe('firebase.auth.link.failed');
    expect(signOut).toHaveBeenCalledWith(auth);
    expect(localStorage.length).toBe(0);
  });

  it('requires an existing-provider action instead of repeating the conflicting button', async () => {
    await conflict();
    expect((await service.signIn({ provider: 'facebook' })).errorMessage).toBe('firebase.auth.link.required');
    expect(signInWithPopup).toHaveBeenCalledTimes(1);
  });
  it('keeps auto-mode sign-in for existing accounts and sends verification only after creating a new password account', async () => {
    const input = { provider: 'email' as const, email: ' person@example.test ', password: 'passphrase' };
    vi.mocked(signInWithEmailAndPassword).mockResolvedValueOnce({ user } as UserCredential)
      .mockRejectedValueOnce({ code: 'auth/user-not-found' });
    expect((await service.signIn(input)).profile?.id).toBe(user.uid);
    expect(createUserWithEmailAndPassword).not.toHaveBeenCalled();
    const created = { ...user, emailVerified: false, providerData: [{ providerId: 'password' }] } as User;
    vi.mocked(createUserWithEmailAndPassword).mockResolvedValueOnce({ user: created } as UserCredential);
    expect(await service.signIn(input)).toMatchObject({ emailVerificationSent: true, profile: null, email: user.email });
    expect(createUserWithEmailAndPassword).toHaveBeenCalledWith(auth, user.email, input.password);
    expect(sendEmailVerification).toHaveBeenCalledWith(created, {
      url: new URL('/entry?onboarding=1', document.baseURI).toString(), handleCodeInApp: false
    });
  });

  it.each([
    ['auth/operation-not-allowed', undefined, 'firebase.auth.provider.disabled'],
    ['auth/too-many-requests', undefined, 'Too many login attempts. Try again later.'],
    ['auth/invalid-credential', 'auth/email-already-in-use', 'Email or password is incorrect.'],
    ['auth/wrong-password', 'auth/unauthorized-continue-uri', 'Firebase does not allow this verification redirect domain.'],
    ['auth/popup-blocked', undefined, 'Firebase login failed (auth/popup-blocked).'],
    ['auth/network-request-failed', undefined, 'Firebase login failed (auth/network-request-failed).'],
    ['', undefined, 'Firebase login failed.']
  ])('handles email failure %s and a possible creation failure %s', async (code, creation, message) => {
    vi.mocked(signInWithEmailAndPassword).mockRejectedValueOnce(code ? { code } : new Error('SDK unavailable'));
    if (creation) vi.mocked(createUserWithEmailAndPassword).mockRejectedValueOnce({ code: creation });
    const result = await service.signIn({ provider: 'email', email: 'person@example.test', password: 'password' });
    expect(result).toEqual({ profile: null, errorMessage: message });
    expect(createUserWithEmailAndPassword).toHaveBeenCalledTimes(creation ? 1 : 0);
  });

  it('cancels a pending link on sign-out even if Firebase and the native bridge both fail', async () => {
    await conflict();
    vi.stubGlobal('navigator', { userAgent: 'MyScouteeMobile/Android' });
    const nativeSignOut = vi.fn(() => { throw new Error('Closed'); });
    vi.stubGlobal('MyScouteeNativeAuth', { signOut: nativeSignOut });
    vi.mocked(signOut).mockRejectedValueOnce(new Error('Offline'));
    await expect(service.signOut()).resolves.toBeUndefined();
    expect(nativeSignOut).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
    vi.mocked(signInWithPopup).mockResolvedValueOnce({ user } as UserCredential);
    expect((await service.signInWithGoogle())?.id).toBe(user.uid);
    expect(linkWithCredential).not.toHaveBeenCalled();
  });

  it.each([
    { provider: 'google', detail: { error: 'ERROR_WEB_CONTEXT_CANCELED' }, code: 'popup-closed-by-user' },
    { provider: 'facebook', detail: { error: 'OTHER' }, code: 'native-auth-failed' },
    { provider: 'google', detail: { credential: { providerId: 'facebook.com' } }, code: 'invalid-credential' },
    { provider: 'google', detail: { credential: { providerId: 'google.com' } }, code: 'invalid-credential' },
    { provider: 'facebook', detail: { credential: { providerId: 'facebook.com' } }, code: 'invalid-credential' }
  ] as const)('rejects unusable native results ($provider, $code) after ignoring other requests', async ({ provider, detail, code }) => {
    vi.stubGlobal('navigator', { userAgent: 'MyScouteeMobile/Android' });
    Object.assign(TestBed.inject(FirebaseAppService), { ensureFirebaseRuntime: async () => ({ config: {} }) });
    const signIn = vi.fn((_provider: string, _config: string, requestId: string) => {
      window.dispatchEvent(new CustomEvent('myscoutee-native-auth-result', { detail: { requestId: 'another' } }));
      window.dispatchEvent(new CustomEvent('myscoutee-native-auth-result', { detail: { ...detail, requestId } }));
    });
    vi.stubGlobal('MyScouteeNativeAuth', { signIn });
    expect(await service.signIn({ provider })).toEqual({ profile: null, errorMessage: 'Firebase login failed (auth/' + code + ').' });
    expect(signIn).toHaveBeenCalledOnce();
    expect(signInWithCredential).not.toHaveBeenCalled();
    expect(signInWithPopup).not.toHaveBeenCalled();
  });

  it('accepts a native Facebook access token and never falls back to a browser popup', async () => {
    vi.stubGlobal('navigator', { userAgent: 'MyScouteeMobile/Android' });
    Object.assign(TestBed.inject(FirebaseAppService), { ensureFirebaseRuntime: async () => ({ config: {} }) });
    vi.stubGlobal('MyScouteeNativeAuth', { signIn: (_provider: string, _config: string, requestId: string) => {
      window.dispatchEvent(new CustomEvent('myscoutee-native-auth-result', {
        detail: { requestId, credential: { providerId: 'facebook.com', accessToken: 'example' } }
      }));
    } });
    vi.mocked(signInWithCredential).mockResolvedValueOnce({ user } as UserCredential);
    expect((await service.signIn({ provider: 'facebook' })).profile?.id).toBe(user.uid);
    expect(signInWithCredential).toHaveBeenCalledWith(auth, expect.objectContaining({ providerId: 'facebook.com' }));
    expect(signInWithPopup).not.toHaveBeenCalled();
  });

  it('does not attempt a popup when a native user agent has no active window', async () => {
    const browser = window;
    vi.stubGlobal('navigator', {userAgent: 'MyScouteeMobile/iOS'});
    vi.stubGlobal('window', undefined);
    try {
      const result = await service.signIn({provider: 'google'});
      expect(result.errorMessage).toContain('auth/native-auth-unavailable');
      expect(signInWithPopup).not.toHaveBeenCalled();
      expect(signInWithCredential).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal('window', browser);
    }
  });

  it('removes pending native callbacks on bridge failure or timeout, including when no configuration is available', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { userAgent: 'MyScouteeMobile/iOS' });
    vi.stubGlobal('MyScouteeNativeAuth', undefined);
    const google = { provider: 'google' as const };
    expect((await service.signIn(google)).errorMessage).toContain('auth/native-auth-unavailable');
    const signIn = vi.fn().mockImplementationOnce(() => { throw new Error('Bridge stopped'); });
    vi.stubGlobal('MyScouteeNativeAuth', { signIn });
    const runtime = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ config: {} });
    Object.assign(TestBed.inject(FirebaseAppService), { ensureFirebaseRuntime: runtime });
    expect((await service.signIn(google)).errorMessage).toContain('auth/network-request-failed');
    expect(signIn).not.toHaveBeenCalled();
    const remove = vi.spyOn(window, 'removeEventListener');
    expect((await service.signIn(google)).errorMessage).toBe('Firebase login failed.');
    const pending = service.signIn(google);
    await vi.advanceTimersByTimeAsync(120000);
    expect((await pending).errorMessage).toContain('auth/native-auth-timeout');
    expect(remove.mock.calls.filter(([name]) => name === 'myscoutee-native-auth-result')).toHaveLength(2);
    expect(signInWithCredential).not.toHaveBeenCalled();
  });

});


describe('FirebaseAuthService startup', () => {
  let service: FirebaseAuthService;
  let auth: Auth;
  let user: User;
  const app = {};
  const ensureFirebaseApp = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    user = { uid: 'restored-user', email: 'person@example.test', emailVerified: true,
      displayName: 'Test User', providerData: [], reload: vi.fn().mockResolvedValue(undefined),
      getIdToken: vi.fn().mockResolvedValue('session-token') } as unknown as User;
    auth = { currentUser: user, authStateReady: vi.fn().mockResolvedValue(undefined) } as unknown as Auth;
    vi.mocked(initializeAuth).mockReturnValue(auth);
    ensureFirebaseApp.mockResolvedValue(app);
    TestBed.configureTestingModule({ providers: [FirebaseAuthService,
      { provide: FirebaseAppService, useValue: { ensureFirebaseApp } }
    ] });
    service = TestBed.inject(FirebaseAuthService);
    vi.spyOn(service, 'enabled', 'get').mockReturnValue(true);
  });

  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); TestBed.resetTestingModule(); localStorage.clear(); });

  it('initializes directly with local persistence and no proactive popup resolver', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.firebaseAuthProfile, 'obsolete profile');
    expect((await service.restoreSessionProfile())?.id).toBe('restored-user');
    expect(localStorage.getItem(APP_STORAGE_KEYS.firebaseAuthProfile)).toBeNull();
    expect(initializeAuth).toHaveBeenCalledWith(app, { persistence: browserLocalPersistence });
    expect(auth.authStateReady).toHaveBeenCalledOnce();
    expect(user.reload).not.toHaveBeenCalled();
  });

  it('shares initialization and waits for persisted auth before serving tokens', async () => {
    let ready!: () => void;
    vi.mocked(auth.authStateReady).mockImplementation(() => new Promise<void>(resolve => { ready = resolve; }));
    const first = service.getIdToken();
    const second = service.getIdToken();
    await vi.waitFor(() => expect(auth.authStateReady).toHaveBeenCalledOnce());
    expect(user.getIdToken).not.toHaveBeenCalled();
    ready();
    expect(await Promise.all([first, second])).toEqual(['session-token', 'session-token']);
    expect(initializeAuth).toHaveBeenCalledOnce();
  });

  it('fails closed when initialization fails, then allows another attempt', async () => {
    vi.mocked(auth.authStateReady).mockRejectedValueOnce(new Error('unavailable'));
    expect(await service.restoreSessionProfile()).toBeNull();
    expect(localStorage.length).toBe(0);
    expect((await service.restoreSessionProfile())?.id).toBe('restored-user');
    expect(initializeAuth).toHaveBeenCalledTimes(2);
  });

  it('does not revive a profile without the configured Firebase app', async () => {
    ensureFirebaseApp.mockResolvedValue(null);
    expect(await service.restoreSessionProfile()).toBeNull();
    await service.signOut();
    expect(signOut).not.toHaveBeenCalled();
    expect(initializeAuth).not.toHaveBeenCalled();
  });

  it('keeps the active deployment signed in after a superseded Firebase app fails initialization', async () => {
    let fail!: (error: Error) => void;
    vi.mocked(auth.authStateReady).mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    const previous = service.getIdToken();
    await vi.waitFor(() => expect(auth.authStateReady).toHaveBeenCalledOnce());
    ensureFirebaseApp.mockResolvedValue({name: 'new-deployment'});
    const currentAuth = {...auth, authStateReady: vi.fn().mockResolvedValue(undefined)};
    vi.mocked(initializeAuth).mockReturnValue(currentAuth);
    expect(await service.getIdToken()).toBe('session-token');
    fail(new Error('Previous deployment disconnected'));
    expect(await previous).toBeNull();
    expect((await service.restoreSessionProfile())?.id).toBe(user.uid);
    expect(currentAuth.authStateReady).toHaveBeenCalledOnce();
    expect(initializeAuth).toHaveBeenCalledTimes(2);
  });

  it('reports an unavailable configuration as a network failure rather than a missing identity', async () => {
    const appService = TestBed.inject(FirebaseAppService);
    Object.defineProperty(appService, 'configurationUnavailable', { configurable: true, value: true });
    ensureFirebaseApp.mockResolvedValue(null);
    await expect(service.restoreSessionProfile()).rejects.toMatchObject({ code: 'auth/network-request-failed' });
    expect(initializeAuth).not.toHaveBeenCalled();
  });

  it('restores repeatedly without adding account lookups or forced token refreshes', async () => {
    expect((await service.restoreSessionProfile())?.id).toBe('restored-user');
    expect((await service.restoreSessionProfile())?.id).toBe('restored-user');
    expect(user.reload).not.toHaveBeenCalled();
    expect(user.getIdToken).not.toHaveBeenCalled();
    expect(initializeAuth).toHaveBeenCalledOnce();
  });

  it('lets the SDK supply cached or refreshed tokens without forcing refresh', async () => {
    vi.mocked(user.getIdToken).mockResolvedValueOnce('cached-token').mockResolvedValueOnce('refreshed-token');
    expect(await service.getIdToken()).toBe('cached-token');
    expect(await service.getIdToken()).toBe('refreshed-token');
    expect(vi.mocked(user.getIdToken).mock.calls).toEqual([[], []]);
    expect(user.reload).not.toHaveBeenCalled();
  });

  it('still rejects an unverified password user on subsequent restorations', async () => {
    await service.restoreSessionProfile();
    Object.assign(user, { emailVerified: false, providerData: [{ providerId: 'password' }] });
    expect(await service.restoreSessionProfile()).toBeNull();
    expect(user.reload).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it('propagates an SDK initialization network failure instead of reviving a profile snapshot', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.firebaseAuthProfile, 'obsolete profile');
    vi.mocked(auth.authStateReady).mockRejectedValue({ code: 'auth/network-request-failed' });
    await expect(service.restoreSessionProfile()).rejects.toMatchObject({ code: 'auth/network-request-failed' });
    expect(user.reload).not.toHaveBeenCalled();
    expect(initializeAuth).toHaveBeenCalledOnce();
  });

  it('does not restore an obsolete profile when the SDK has no signed-in user', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.firebaseAuthProfile, 'obsolete profile');
    const unsubscribe = vi.fn();
    vi.mocked(onAuthStateChanged).mockImplementationOnce((_auth, callback) => {
      queueMicrotask(() => { if (typeof callback === 'function') callback(null); });
      return unsubscribe;
    });
    Object.assign(auth, { currentUser: null });
    expect(await service.restoreSessionProfile()).toBeNull();
    expect(localStorage.length).toBe(0);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
  it('does not initialize the SDK while sign-in is disabled', async () => {
    vi.spyOn(service, 'enabled', 'get').mockReturnValue(false);
    expect(await service.restoreSessionProfile()).toBeNull();
    expect(await service.getIdToken()).toBeNull();
    expect(await service.signInWithGoogle()).toBeNull();
    expect(ensureFirebaseApp).not.toHaveBeenCalled();
    expect(initializeAuth).not.toHaveBeenCalled();
  });

  it('waits for the SDK state listener and unsubscribes for both a signed-in user and subscription errors', async () => {
    Object.assign(auth, { currentUser: null });
    const unsubscribe = vi.fn();
    vi.mocked(onAuthStateChanged).mockImplementationOnce((_auth, callback) => {
      queueMicrotask(() => { if (typeof callback === 'function') callback(user); });
      return unsubscribe;
    }).mockImplementationOnce((_auth, _callback, error) => {
      queueMicrotask(() => error?.(new Error('Unavailable')));
      return unsubscribe;
    });
    expect(await service.getIdToken()).toBe('session-token');
    expect(await service.getIdToken()).toBeNull();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });

  it('returns no token on a refresh error and retries using the current SDK user', async () => {
    vi.mocked(user.getIdToken).mockRejectedValueOnce(new Error('Offline'));
    expect(await service.getIdToken()).toBeNull();
    expect(await service.getIdToken()).toBe('session-token');
    expect(initializeAuth).toHaveBeenCalledOnce();
  });

  it('uses the first two names for initials when a persisted identity arrives from the SDK listener', async () => {
    Object.assign(auth, { currentUser: null });
    Object.assign(user, { displayName: '  Anna   Maria   Kovács  ' });
    const unsubscribe = vi.fn();
    vi.mocked(onAuthStateChanged).mockImplementationOnce((_auth, callback) => {
      queueMicrotask(() => { if (typeof callback === 'function') callback(user); });
      return unsubscribe;
    });
    expect(await service.restoreSessionProfile()).toMatchObject({ name: 'Anna   Maria   Kovács', initials: 'AM' });
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('normalizes missing Google names, photos and emails while using only the currently configured app', async () => {
    Object.assign(user, { displayName: '  ', email: ' ab@example.test ', photoURL: ' /profile.jpg ' });
    expect(await service.restoreSessionProfile()).toMatchObject({
      name: 'ab@example.test', initials: 'AB', email: 'ab@example.test', imageUrl: '/profile.jpg'
    });
    ensureFirebaseApp.mockResolvedValue({});
    Object.assign(user, { displayName: null, email: null, photoURL: null });
    expect(await service.restoreSessionProfile()).toMatchObject({
      name: 'Firebase User', initials: 'FU', email: 'restored-user@firebase.local', imageUrl: undefined
    });
    expect(initializeAuth).toHaveBeenCalledTimes(2);
  });

});

describe('Firebase sign-in after the previous session has ended', () => {
  const saved = {
    activitiesDataSource: environment.activitiesDataSource,
    firebaseLoginEnabled: environment.firebaseLoginEnabled,
    firebaseMessagingEnabled: environment.firebaseMessagingEnabled,
    serviceWorkerEnabled: environment.serviceWorkerEnabled
  };
  const initializeMessaging = vi.fn();
  const registry = {
    registerLogin: vi.fn(), registerPasswordLogin: vi.fn(), registerDemoLogin: vi.fn(),
    revokeSession: vi.fn(), revokeDemoSession: vi.fn()
  };
  const clearUser = vi.fn();
  const activateUser = vi.fn();
  let sessions: SessionService;
  let auth: Auth;
  const app = {};

  function account(sessionId: string, id: string) {
    return { accepted: true, session: {
      sessionId, accessToken: 'app-' + id, expiresAt: '2099-12-01T00:00:00.000Z',
      profile: { id, name: id, email: id + '@example.test', initials: 'T' }
    } };
  }

  function nextPopup(id: string) {
    const user = { uid: id, email: id + '@example.test', displayName: 'Test ' + id, emailVerified: true,
      providerData: [], getIdToken: vi.fn().mockResolvedValue('proof-' + id)
    } as unknown as User;
    vi.mocked(signInWithPopup).mockImplementationOnce(async () => {
      Object.assign(auth, { currentUser: user });
      return { user } as UserCredential;
    });
    return user;
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    Object.assign(environment, { activitiesDataSource: 'http', firebaseLoginEnabled: true, firebaseMessagingEnabled: false });
    localStorage.clear();
    sessionStorage.clear();
    const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto');
    vi.stubGlobal('crypto', webcrypto);
    let key: CryptoKey | null = null;
    auth = { currentUser: null, authStateReady: vi.fn().mockResolvedValue(undefined) } as unknown as Auth;
    vi.mocked(initializeAuth).mockReturnValue(auth);
    vi.mocked(signOut).mockImplementation(async () => { Object.assign(auth, { currentUser: null }); });
    registry.registerDemoLogin.mockResolvedValue({ accepted: true });
    registry.registerLogin.mockImplementation(async (id: string, token: string) => account(id, token.replace('proof-', '')));
    registry.registerPasswordLogin.mockImplementation(async (id: string) => account(id, 'password-user'));
    registry.revokeDemoSession.mockResolvedValue(undefined);
    registry.revokeSession.mockResolvedValue(undefined);
    clearUser.mockResolvedValue(undefined);
    TestBed.configureTestingModule({ providers: [
      FirebaseAuthService, SessionService,
      { provide: FirebaseMessagingService, useValue: { initialize: initializeMessaging } },
      { provide: FirebaseAppService, useValue: { ensureFirebaseApp: async () => app } },
      { provide: HttpSessionRegistryService, useValue: registry },
      { provide: OfflineCacheService, useValue: { clearUser, activateUser } },
      { provide: SESSION_KEYS, useValue: {
        readIndexedDbTableEntry: async () => key,
        updateIndexedDbTableEntry: async (_name: string, update: (previous: CryptoKey | null) => CryptoKey) => {
          key = update(key);
          return key;
        }
      } }
    ] });
    sessions = TestBed.inject(SessionService);
    sessions.setFirebaseRuntimeAvailable(true);
  });

  afterEach(async () => {
    await sessions.ensureSession();
    Object.assign(environment, saved);
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it.each([true, false])('starts messaging after HTTP authentication only for an enabled service worker (%s)', async enabled => {
    Object.assign(environment, { firebaseMessagingEnabled: true, serviceWorkerEnabled: enabled });
    nextPopup('new-user');
    expect(await sessions.startAuthSession({ provider: 'google' })).toMatchObject({ kind: 'authenticated' });
    await vi.dynamicImportSettled();
    if (enabled) expect(initializeMessaging).toHaveBeenCalledOnce();
    else expect(initializeMessaging).not.toHaveBeenCalled();
  });

  it.each(['tracked demo admin', 'Firebase', 'password'])(
    'obtains a fresh Google proof, app session and restorable profile after %s logout', async previous => {
      if (previous === 'tracked demo admin') {
        await sessions.startTrackedDemoSession(' admin-demo-ava ');
        expect(sessions.activeUserId()).toBe('admin-demo-ava');
        expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBe('admin-demo-ava');
      } else if (previous === 'Firebase') {
        nextPopup('first-user');
        await sessions.startAuthSession({ provider: 'google' });
        expect(sessions.activeUserId()).toBe('first-user');
      } else {
        await sessions.startAuthSession({ provider: 'email', emailMode: 'sign-in', email: 'user@example.test', password: 'example' });
        expect(sessions.activeUserId()).toBe('password-user');
      }
      const oldId = sessions.currentSessionId();
      const oldOwner = sessions.activeUserId();
      expect(oldId).toBeTruthy();
      await sessions.logout();
      expect(sessions.currentSession()).toBeNull();
      expect(sessions.identity()).toBeNull();
      expect(sessions.activeUserId()).toBe('');
      expect(sessions.accountProfile()).toBeNull();
      expect(await sessions.getAccessToken()).toBeNull();
      expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBeNull();
      expect(localStorage.getItem(APP_STORAGE_KEYS.session)).toBeNull();
      expect(clearUser).toHaveBeenCalledWith(oldOwner);
      if (previous === 'tracked demo admin') {
        expect(registry.revokeDemoSession).toHaveBeenCalledWith(oldId, oldOwner);
        expect(registry.revokeSession).not.toHaveBeenCalled();
      } else {
        expect(registry.revokeSession).toHaveBeenCalledWith(oldId, oldOwner, 'app-' + oldOwner);
        expect(registry.revokeDemoSession).not.toHaveBeenCalled();
      }
      if (previous === 'Firebase') expect(signOut).toHaveBeenCalledWith(auth);
      expect(auth.currentUser).toBeNull();

      const next = nextPopup('second-user');
      expect(sessions.authMode).toBe('firebase');
      const current = await sessions.startAuthSession();
      expect(current).toMatchObject({ kind: 'authenticated', profile: { id: 'second-user' } });
      expect(sessions.currentSessionId()).not.toBe(oldId);
      expect(sessions.authBusy()).toBe(false);
      expect(sessions.authNotice()).toBe('');
      expect(sessions.rejectSession(oldId)).toBe(false);
      expect(next.getIdToken).toHaveBeenCalledOnce();
      expect(registry.registerLogin).toHaveBeenLastCalledWith(sessions.currentSessionId(), 'proof-second-user',
        { provider: 'google', attemptId: expect.stringMatching(/^attempt:/) });
      expect(await sessions.getAccessToken()).toBe('app-second-user');
      expect(sessions.accountProfile()?.id).toBe('second-user');
      expect(activateUser).toHaveBeenLastCalledWith('second-user');
      expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBeNull();
      const restored = TestBed.runInInjectionContext(() => new SessionService());
      expect(await restored.ensureSession()).toEqual(current);
      expect(restored.identity()).toBe(sessions.identity());
      expect(initializeAuth).toHaveBeenCalledOnce();
    });

  it.each(['demo', 'Firebase'])('late %s logout cannot sign out a newly authenticated Google account', async previous => {
    let finish!: () => void;
    const revoke = previous === 'demo' ? registry.revokeDemoSession : registry.revokeSession;
    revoke.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    if (previous === 'demo') await sessions.startTrackedDemoSession('admin-demo-ava');
    else {
      nextPopup('first-user');
      await sessions.startAuthSession();
    }
    const previousId = sessions.currentSessionId();
    const logout = sessions.logout();
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledOnce());
    expect(sessions.currentSession()).toBeNull();
    const next = nextPopup('replacement');
    const login = await sessions.startAuthSession();
    expect(login?.sessionId).toBeTruthy();
    expect(login?.sessionId).not.toBe(previousId);
    finish();
    await logout;
    expect(signOut).not.toHaveBeenCalled();
    expect(auth.currentUser).toBe(next);
    expect(await sessions.getAccessToken()).toBe('app-replacement');
    const restored = TestBed.runInInjectionContext(() => new SessionService());
    expect(await restored.ensureSession()).toEqual(login);
  });

  it('preserves a Google sign-in still waiting for its backend credential when an older logout returns', async () => {
    await sessions.startTrackedDemoSession('admin-demo-ava');
    let revoked!: () => void;
    registry.revokeDemoSession.mockReturnValueOnce(new Promise<void>(resolve => { revoked = resolve; }));
    const logout = sessions.logout();
    await vi.waitFor(() => expect(registry.revokeDemoSession).toHaveBeenCalledOnce());
    let accept!: () => void;
    registry.registerLogin.mockImplementationOnce((id: string) => new Promise(resolve => {
      accept = () => resolve(account(id, 'new-owner'));
    }));
    const next = nextPopup('new-owner');
    const login = sessions.startAuthSession();
    await vi.waitFor(() => expect(registry.registerLogin).toHaveBeenCalledOnce());
    revoked();
    await logout;
    expect(sessions.authBusy()).toBe(true);
    expect(signOut).not.toHaveBeenCalled();
    expect(auth.currentUser).toBe(next);
    accept();
    expect(await login).toMatchObject({ kind: 'authenticated', profile: { id: 'new-owner' } });
    expect(await sessions.getAccessToken()).toBe('app-new-owner');
  });

  it('can retry a cancelled Google popup after the previous demo revocation failed offline', async () => {
    await sessions.startTrackedDemoSession('admin-demo-ava');
    registry.revokeDemoSession.mockRejectedValueOnce(new Error('Offline'));
    await sessions.logout();
    vi.mocked(signInWithPopup).mockRejectedValueOnce({ code: 'auth/popup-closed-by-user' });
    expect(await sessions.startAuthSession()).toBeNull();
    expect(sessions.currentSession()).toBeNull();
    expect(sessions.authBusy()).toBe(false);
    expect(localStorage.getItem(APP_STORAGE_KEYS.demoActiveUser)).toBeNull();
    expect(registry.registerLogin).not.toHaveBeenCalled();
    nextPopup('second-user');
    expect(await sessions.startAuthSession()).toMatchObject({ kind: 'authenticated', profile: { id: 'second-user' } });
    expect(sessions.authNotice()).toBe('');
  });
});
