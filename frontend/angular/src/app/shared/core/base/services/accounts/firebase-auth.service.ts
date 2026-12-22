import { markLandingDebug } from '../../../common/landing-debug';
import { Injectable, inject } from '@angular/core';
import {
  FacebookAuthProvider,
  GoogleAuthProvider,
  OAuthProvider,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  createUserWithEmailAndPassword,
  initializeAuth,
  linkWithCredential,
  onAuthStateChanged,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signInWithCredential,
  signInWithPopup,
  signOut as firebaseSignOut,
  type ActionCodeSettings,
  type Auth,
  type OAuthCredential,
  type User
} from 'firebase/auth';
import type { FirebaseApp } from 'firebase/app';
import { FirebaseError } from 'firebase/app';

import type {
  AccountAuthProfileDto,
  FirebaseAuthRequestDto,
  FirebaseEmailAuthMode
} from '../../../contracts/accounts/user.interface';
import { APP_STORAGE_KEYS } from '../../../common/storage-scope';
import { isFirebaseLoginEnabled } from '../../../common/firebase-login-mode';
import { isNativeMobileContainer } from '../../../common/native-container';
import { secureRandomUuid } from '../../../common/secure-random';
import { FirebaseAppService } from './firebase-app.service';

interface NativeAuthResult {
  requestId: string;
  credential?: { providerId: string; idToken?: string; accessToken?: string; rawNonce?: string; secret?: string };
  error?: string;
}

export interface FirebaseAuthSignInResult {
  profile: AccountAuthProfileDto | null;
  emailVerificationSent?: boolean;
  email?: string;
  errorMessage?: string;
}

@Injectable({
  providedIn: 'root'
})
export class FirebaseAuthService {
  private static readonly FIREBASE_AUTH_PROFILE_KEY = APP_STORAGE_KEYS.firebaseAuthProfile;

  private readonly firebaseAppService = inject(FirebaseAppService);
  private firebaseAuthPromise: Promise<Auth | null> | null = null;
  private firebaseAuthApp: FirebaseApp | null = null;
  // OAuth credentials live only in memory, scoped to this Firebase Auth instance.
  private pendingLink: { auth: Auth; email: string; credential: OAuthCredential; expiresAt: number } | null = null;

  cancelAccountLink(): void {
    this.pendingLink = null;
  }

  get enabled(): boolean {
    return isFirebaseLoginEnabled();
  }

  async signInWithGoogle(): Promise<AccountAuthProfileDto | null> {
    return (await this.signIn({ provider: 'google' })).profile;
  }

  async signIn(request: FirebaseAuthRequestDto): Promise<FirebaseAuthSignInResult> {
    markLandingDebug('auth.' + request.provider);
    const auth = await this.ensureFirebaseAuth();
    if (!auth) {
      markLandingDebug('auth.failed');
      return { profile: null };
    }
    try {
      const pending = this.pendingLink;
      if (pending && (pending.auth !== auth || pending.expiresAt <= Date.now())) {
        this.cancelAccountLink();
        return { profile: null, errorMessage: 'firebase.auth.link.expired' };
      }
      if (pending && ((request.provider === 'email' && request.emailMode !== 'sign-in')
        || `${request.provider}.com` === pending.credential.providerId)) {
        return { profile: null, errorMessage: 'firebase.auth.link.required' };
      }
      const result = await this.runAuthRequest(auth, request);
      if (pending && this.normalizeEmail(result.user.email) !== pending.email) {
        await firebaseSignOut(auth);
        this.clearStoredProfile();
        return { profile: null, errorMessage: 'firebase.auth.link.email.mismatch' };
      }
      if (result.emailVerificationSent) {
        markLandingDebug('auth.email.verification');
        this.clearStoredProfile();
        return {
          profile: null,
          emailVerificationSent: true,
          email: result.user.email?.trim() || request.email?.trim()
        };
      }
      if (pending) {
        try {
          await linkWithCredential(result.user, pending.credential);
          // The backend must receive the newly linked provider claims.
          await result.user.getIdToken(true);
          this.cancelAccountLink();
        } catch (error) {
          this.cancelAccountLink();
          this.clearStoredProfile();
          await firebaseSignOut(auth);
          return { profile: null, errorMessage: 'firebase.auth.link.failed' };
        }
      }
      this.clearStoredProfile();
      markLandingDebug('auth.success');
      return { profile: this.toFirebaseAuthProfile(result.user) };
    } catch (error) {
      const debugCode = this.firebaseErrorCode(error);
      if (request.provider === 'google' && isNativeMobileContainer()) {
        this.logNativeAuthStage('firebase-flow-failed');
      }
      markLandingDebug(debugCode === 'auth/popup-closed-by-user' || debugCode === 'auth/cancelled-popup-request'
        ? 'auth.cancelled' : debugCode === 'auth/popup-blocked' ? 'auth.blocked'
          : debugCode === 'auth/network-request-failed' ? 'auth.network' : 'auth.failed');
      if (this.firebaseErrorCode(error) === 'auth/account-exists-with-different-credential') {
        // Keep the original provider proof if the user selects another conflicting provider.
        if (!this.pendingLink) {
          const credential = request.provider === 'facebook'
            ? FacebookAuthProvider.credentialFromError(error as FirebaseError)
            : request.provider === 'google'
              ? GoogleAuthProvider.credentialFromError(error as FirebaseError) : null;
          const email = this.normalizeEmail((error as FirebaseError & { customData?: { email?: string } }).customData?.email);
          if (credential && email) {
            this.pendingLink = { auth, email, credential, expiresAt: Date.now() + 5 * 60_000 };
          }
        }
        this.clearStoredProfile();
        return { profile: null, errorMessage: this.pendingLink
          ? 'firebase.auth.link.required' : 'firebase.auth.link.failed' };
      }
      return {
        profile: null,
        errorMessage: this.firebaseAuthErrorMessage(error)
      };
    }
  }

  async restoreSessionProfile(): Promise<AccountAuthProfileDto | null> {
    if (!this.enabled) {
      return null;
    }
    const auth = await this.ensureFirebaseAuth();
    if (!auth) {
      if (this.firebaseAppService.configurationUnavailable) {
        throw new FirebaseError('auth/network-request-failed', 'Firebase configuration is temporarily unavailable.');
      }
      /*
       * A profile snapshot is not authentication. If the currently activated
       * deployment Firebase runtime cannot be resolved, fail closed instead
       * of reviving a session from another or superseded revision.
       */
      this.clearStoredProfile();
      return null;
    }
    if (this.pendingLink) {
      return null;
    }
    const currentUser = auth.currentUser ?? await this.waitForAuthState(auth);
    if (!currentUser) {
      this.clearStoredProfile();
      return null;
    }
    // The SDK restores the user before the guard runs and owns subsequent token refreshes.
    if (this.needsEmailVerification(currentUser)) {
      this.clearStoredProfile();
      return null;
    }
    this.clearStoredProfile();
    return this.toFirebaseAuthProfile(currentUser);
  }

  async getIdToken(): Promise<string | null> {
    const auth = await this.ensureFirebaseAuth();
    if (!auth) {
      return null;
    }
    if (this.pendingLink) {
      return null;
    }
    const currentUser = auth.currentUser ?? await this.waitForAuthState(auth);
    if (!currentUser) {
      return null;
    }
    try {
      return await currentUser.getIdToken();
    } catch {
      return null;
    }
  }

  async signOut(): Promise<void> {
    this.cancelAccountLink();
    this.clearStoredProfile();
    try {
      const auth = await this.ensureFirebaseAuth();
      if (auth) await firebaseSignOut(auth);
    } catch {
      // Keep logout resilient even if Firebase session teardown fails locally.
    }
    if (isNativeMobileContainer()) {
      try {
        window.MyScouteeNativeAuth?.signOut();
      } catch {
        // A native sign-out failure must not block the app session logout.
      }
    }
  }

  private async ensureFirebaseAuth(): Promise<Auth | null> {
    if (!this.enabled || typeof window === 'undefined') {
      return null;
    }
    const app = await this.firebaseAppService.ensureFirebaseApp();
    if (!app) {
      this.cancelAccountLink();
      this.firebaseAuthApp = null;
      this.firebaseAuthPromise = null;
      return null;
    }
    if (!this.firebaseAuthPromise || this.firebaseAuthApp !== app) {
      this.cancelAccountLink();
      this.firebaseAuthApp = app;
      this.firebaseAuthPromise = this.initializeFirebaseAuth(app);
    }
    const initialization = this.firebaseAuthPromise;
    try {
      return await initialization;
    } catch (error) {
      if (this.firebaseAuthPromise === initialization) {
        this.firebaseAuthApp = null;
        this.firebaseAuthPromise = null;
      }
      if (this.firebaseErrorCode(error) === 'auth/network-request-failed') throw error;
      return null;
    }
  }

  private async initializeFirebaseAuth(app: FirebaseApp): Promise<Auth> {
    // This application uses popup sign-in, not redirect sign-in. Installing the
    // default resolver here makes mobile Firebase load GAPI and its hidden iframe
    // before restoring an existing session. Load it only for an explicit login.
    const auth = initializeAuth(app, { persistence: browserLocalPersistence });
    await auth.authStateReady();
    return auth;
  }

  private async waitForAuthState(auth: Auth): Promise<User | null> {
    if (auth.currentUser) {
      return auth.currentUser;
    }
    return new Promise<User | null>(resolve => {
      const unsubscribe = onAuthStateChanged(
        auth,
        user => {
          unsubscribe();
          resolve(user);
        },
        () => {
          unsubscribe();
          resolve(null);
        }
      );
    });
  }

  private clearStoredProfile(): void {
    if (typeof localStorage === 'undefined') {
      return;
    }
    localStorage.removeItem(FirebaseAuthService.FIREBASE_AUTH_PROFILE_KEY);
  }

  private toFirebaseAuthProfile(user: User): AccountAuthProfileDto {
    const fallbackName = user.displayName?.trim() || user.email?.trim() || 'Firebase User';
    return {
      id: user.uid,
      name: fallbackName,
      email: user.email?.trim() || `${user.uid}@firebase.local`,
      initials: this.initialsFromText(fallbackName),
      imageUrl: user.photoURL?.trim() || undefined
    };
  }

  private async runAuthRequest(auth: Auth, request: FirebaseAuthRequestDto): Promise<{ user: User; emailVerificationSent?: boolean }> {
    if (request.provider === 'facebook') {
      const provider = new FacebookAuthProvider();
      provider.addScope('email');
      provider.setCustomParameters({ display: 'popup' });
      if (isNativeMobileContainer()) {
        const credential = await this.nativeProviderCredential('facebook');
        return signInWithCredential(auth, credential);
      }
      markLandingDebug('auth.popup.request');
      return signInWithPopup(auth, provider, browserPopupRedirectResolver);
    }
    if (request.provider === 'email') {
      const email = `${request.email ?? ''}`.trim();
      const password = `${request.password ?? ''}`;
      const credential = await this.runEmailAuthRequest(auth, email, password, request.emailMode);
      if (this.needsEmailVerification(credential.user)) {
        await sendEmailVerification(credential.user, this.emailVerificationActionCodeSettings());
        return {
          user: credential.user,
          emailVerificationSent: true
        };
      }
      return credential;
    }
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    if (isNativeMobileContainer()) {
      const credential = await this.nativeProviderCredential('google');
      this.logNativeAuthStage('web-sign-in-started');
      const result = await signInWithCredential(auth, credential);
      this.logNativeAuthStage('web-sign-in-succeeded');
      return result;
    }
    markLandingDebug('auth.popup.request');
    return signInWithPopup(auth, provider, browserPopupRedirectResolver);
  }

  private async nativeProviderCredential(provider: 'google' | 'facebook'): Promise<OAuthCredential> {
    const bridge = typeof window === 'undefined' ? undefined : window.MyScouteeNativeAuth;
    if (!bridge) {
      throw new FirebaseError('auth/native-auth-unavailable', 'Native sign-in is unavailable.');
    }
    const runtime = await this.firebaseAppService.ensureFirebaseRuntime();
    if (!runtime) {
      throw new FirebaseError('auth/network-request-failed', 'Firebase configuration is unavailable.');
    }
    const requestId = secureRandomUuid();
    const response = await new Promise<NativeAuthResult>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        window.removeEventListener('myscoutee-native-auth-result', onResult);
        reject(new FirebaseError('auth/native-auth-timeout', 'Native sign-in did not return a result.'));
      }, 120_000);
      const onResult = (event: Event): void => {
        const result = (event as CustomEvent<NativeAuthResult>).detail;
        if (result?.requestId !== requestId) return;
        window.clearTimeout(timeout);
        window.removeEventListener('myscoutee-native-auth-result', onResult);
        resolve(result);
      };
      window.addEventListener('myscoutee-native-auth-result', onResult);
      try {
        bridge.signIn(provider, JSON.stringify(runtime.config), requestId);
      } catch (error) {
        window.clearTimeout(timeout);
        window.removeEventListener('myscoutee-native-auth-result', onResult);
        reject(error);
      }
    });
    if (response.error) {
      const code = response.error === 'ERROR_WEB_CONTEXT_CANCELED'
        ? 'popup-closed-by-user' : 'native-auth-failed';
      throw new FirebaseError(`auth/${code}`, `Native provider sign-in failed (${response.error}).`);
    }
    const credential = response.credential;
    if (!credential || credential.providerId !== `${provider}.com`) {
      throw new FirebaseError('auth/invalid-credential', 'Native provider credential is missing or invalid.');
    }
    if (provider === 'google' && !credential.idToken) {
      throw new FirebaseError('auth/invalid-credential', 'Google sign-in did not return an ID token.');
    }
    if (provider === 'facebook' && credential.idToken && credential.rawNonce) {
      // Facebook Limited Login on iOS returns a nonce-bound OpenID token.
      return new OAuthProvider('facebook.com').credential({
        idToken: credential.idToken, rawNonce: credential.rawNonce
      });
    }
    if (provider === 'facebook' && !credential.accessToken) {
      throw new FirebaseError('auth/invalid-credential', 'Facebook sign-in did not return an access token.');
    }
    return provider === 'google'
      ? GoogleAuthProvider.credential(credential.idToken!, credential.accessToken ?? null)
      : FacebookAuthProvider.credential(credential.accessToken!);
  }

  private logNativeAuthStage(stage: string): void {
    try {
      window.MyScouteeNativeAuth?.logAuthStage(stage);
    } catch {
      // Diagnostics must not affect authentication.
    }
  }

  private async runEmailAuthRequest(
    auth: Auth,
    email: string,
    password: string,
    mode?: FirebaseEmailAuthMode
  ): Promise<{ user: User }> {
    if (mode === 'sign-in') {
      return signInWithEmailAndPassword(auth, email, password);
    }
    if (mode === 'create') {
      return createUserWithEmailAndPassword(auth, email, password);
    }
    return this.signInOrCreateEmailUser(auth, email, password);
  }

  private needsEmailVerification(user: User): boolean {
    return !user.emailVerified && user.providerData.some(provider => provider.providerId === 'password');
  }

  private emailVerificationActionCodeSettings(): ActionCodeSettings {
    const url = new URL('/entry', document.baseURI);
    url.searchParams.set('onboarding', '1');
    return {
      url: url.toString(),
      handleCodeInApp: false
    };
  }

  private async signInOrCreateEmailUser(
    auth: Auth,
    email: string,
    password: string
  ): Promise<{ user: User }> {
    try {
      return await signInWithEmailAndPassword(auth, email, password);
    } catch (signInError) {
      if (!this.shouldCreateEmailUserAfterSignInFailure(signInError)) {
        throw signInError;
      }
      try {
        return await createUserWithEmailAndPassword(auth, email, password);
      } catch (createError) {
        if (this.firebaseErrorCode(createError) === 'auth/email-already-in-use') {
          throw signInError;
        }
        throw createError;
      }
    }
  }

  private shouldCreateEmailUserAfterSignInFailure(error: unknown): boolean {
    return new Set([
      'auth/user-not-found',
      'auth/invalid-credential',
      'auth/wrong-password'
    ]).has(this.firebaseErrorCode(error));
  }

  private normalizeEmail(email: string | null | undefined): string {
    return `${email ?? ''}`.trim().toLowerCase();
  }

  private firebaseErrorCode(error: unknown): string {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
      return '';
    }
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code.trim() : '';
  }

  private firebaseAuthErrorMessage(error: unknown): string {
    switch (this.firebaseErrorCode(error)) {
      case 'auth/email-already-in-use':
        return 'This email is already registered. Use login instead.';
      case 'auth/invalid-credential':
      case 'auth/user-not-found':
      case 'auth/wrong-password':
        return 'Email or password is incorrect.';
      case 'auth/operation-not-allowed':
        return 'firebase.auth.provider.disabled';
      case 'auth/too-many-requests':
        return 'Too many login attempts. Try again later.';
      case 'auth/unauthorized-continue-uri':
        return 'Firebase does not allow this verification redirect domain.';
      default: {
        const code = this.firebaseErrorCode(error);
        return code ? `Firebase login failed (${code}).` : 'Firebase login failed.';
      }
    }
  }

  private initialsFromText(value: string): string {
    const words = value
      .split(/\s+/)
      .map(item => item.trim())
      .filter(item => item.length > 0);
    if (words.length === 0) {
      return 'U';
    }
    if (words.length === 1) {
      return words[0].slice(0, 2).toUpperCase();
    }
    return `${words[0][0] ?? ''}${words[1][0] ?? ''}`.toUpperCase();
  }
}
