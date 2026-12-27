import { environment } from '../../../../../../environments/environment';
import { TestBed } from '@platform/testing';
import {
  type FirebaseApp,
  deleteApp,
  getApps,
  initializeApp
} from 'firebase/app';

import { SessionService } from './session.service';
import { APP_STORAGE_KEYS } from '../../../common/storage-scope';
import { DeploymentConfigurationService } from '../platform/deployment-configuration.service';
import {
  FirebaseAppService,
  type FirebaseConfigFile
} from './firebase-app.service';

vi.mock('firebase/app', () => ({
  deleteApp: vi.fn(),
  getApps: vi.fn(),
  initializeApp: vi.fn()
}));

describe('FirebaseAppService reconciliation', () => {
  const fetchMock = vi.fn();
  const setFirebaseRuntimeAvailable = vi.fn();
  const initializeDeployment = vi.fn();
  const reloadDeployment = vi.fn();
  const firebaseMessagingConfigured = vi.fn();
  const currentSession = vi.fn();

  beforeEach(() => {
    vi.mocked(deleteApp).mockReset();
    vi.mocked(deleteApp).mockResolvedValue(undefined);
    vi.mocked(getApps).mockReset();
    vi.mocked(getApps).mockReturnValue([]);
    vi.mocked(initializeApp).mockReset();
    vi.mocked(initializeApp).mockImplementation(() => ({
      name: 'myscoutee-deployment-runtime',
      options: {},
      automaticDataCollectionEnabled: false
    }) as FirebaseApp);
    fetchMock.mockReset();
    setFirebaseRuntimeAvailable.mockReset();
    initializeDeployment.mockReset().mockResolvedValue(undefined);
    reloadDeployment.mockReset().mockResolvedValue(undefined);
    firebaseMessagingConfigured.mockReset().mockReturnValue(true);
    currentSession.mockReset().mockReturnValue({ kind: 'authenticated' });
    vi.stubGlobal('fetch', fetchMock);
    TestBed.configureTestingModule({
      providers: [
        FirebaseAppService,
        {
          provide: DeploymentConfigurationService,
          useValue: {
            initialize: initializeDeployment,
            reload: reloadDeployment,
            firebaseMessagingConfigured
          }
        },
        {
          provide: SessionService,
          useValue: {
            currentSession,
            setFirebaseRuntimeAvailable
          }
        }
      ]
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem(APP_STORAGE_KEYS.firebaseConfigurationInvalidation);
  });

  it('resolves the default Firebase endpoint from the host origin when no API override is deployed', async () => {
    const apiBaseUrl = environment.apiBaseUrl;
    try {
      Reflect.deleteProperty(environment, 'apiBaseUrl');
      fetchMock.mockResolvedValueOnce(jsonResponse(firebaseConfiguration(1)));
      await TestBed.inject(FirebaseAppService).ensureFirebaseApp();
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        new URL('/api/deployment/configuration/firebase-config', document.baseURI).href,
        expect.objectContaining({cache: 'no-store'})
      );
    } finally {
      environment.apiBaseUrl = apiBaseUrl;
    }
  });

  it('does not request deployment details or initialize the SDK for a demo session', async () => {
    currentSession.mockReturnValue({ kind: 'demo' });
    const service = TestBed.inject(FirebaseAppService);
    expect(await service.ensureFirebaseApp()).toBeNull();
    expect(initializeDeployment).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(initializeApp).not.toHaveBeenCalled();
    expect(setFirebaseRuntimeAvailable).toHaveBeenLastCalledWith(false);
  });

  it('does not install listeners or begin activation when the browser window is unavailable', async () => {
    TestBed.inject(SessionService);
    const browser = window;
    vi.stubGlobal('window', undefined);
    try {
      const service = TestBed.inject(FirebaseAppService);
      expect(await service.ensureFirebaseApp()).toBeNull();
      expect(await service.refreshFirebaseApp()).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(reloadDeployment).not.toHaveBeenCalled();
    } finally { vi.stubGlobal('window', browser); }
  });

  it('keeps a successful forced refresh when secure cross-tab invalidation is unavailable', async () => {
    const service = TestBed.inject(FirebaseAppService);
    fetchMock.mockResolvedValueOnce(jsonResponse(firebaseConfiguration(1)));
    vi.stubGlobal('crypto', undefined);
    const app = await service.refreshFirebaseApp();
    expect(app).toBeTruthy();
    expect(service.activeRuntime()?.app).toBe(app);
    expect(localStorage.getItem(APP_STORAGE_KEYS.firebaseConfigurationInvalidation)).toBeNull();
  });

  it('coalesces concurrent callers, then revalidates the same normalized runtime precisely at expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const config = { ...firebaseConfiguration(1), measurementId: '  G-TEST  ', projectId: ' community-project ' };
    fetchMock.mockResolvedValueOnce(jsonResponse(config))
      .mockResolvedValueOnce(jsonResponse({ ...config, measurementId: 'G-TEST' }));
    const service = TestBed.inject(FirebaseAppService);
    const [app, runtime] = await Promise.all([service.ensureFirebaseApp(), service.ensureFirebaseRuntime()]);
    expect(app).toBe(runtime?.app);
    expect(initializeApp).toHaveBeenCalledWith(
      expect.objectContaining({ measurementId: 'G-TEST', projectId: 'community-project' }), 'myscoutee-deployment-runtime'
    );
    vi.setSystemTime(Date.now() + 29_999);
    expect(await service.ensureFirebaseRuntime()).toBe(runtime);
    expect(fetchMock).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 1);
    expect(await service.ensureFirebaseRuntime()).toBe(runtime);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(initializeApp).toHaveBeenCalledOnce();
    expect(deleteApp).not.toHaveBeenCalled();
  });

  it('serializes a cross-tab refresh queued during activation and ignores unrelated or removed keys', async () => {
    const response = deferred<Response>();
    fetchMock.mockReturnValueOnce(response.promise).mockResolvedValueOnce(jsonResponse(firebaseConfiguration(2)));
    const service = TestBed.inject(FirebaseAppService);
    const notify = (changes: StorageEventInit = {}) => window.dispatchEvent(new StorageEvent('storage', {
      storageArea: localStorage, key: APP_STORAGE_KEYS.firebaseConfigurationInvalidation, newValue: 'new-config', ...changes
    }));
    notify({ storageArea: sessionStorage });
    notify({ key: 'other' });
    notify({ newValue: null });
    expect(reloadDeployment).not.toHaveBeenCalled();
    const initial = service.ensureFirebaseRuntime();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledOnce();
    notify();
    const final = service.ensureFirebaseRuntime();
    expect(reloadDeployment).not.toHaveBeenCalled();
    response.resolve(jsonResponse(firebaseConfiguration(1)));
    const before = await initial;
    const after = await final;
    expect(before?.config.revision).toBe(1);
    expect(after?.config.revision).toBe(2);
    expect(service.activeRuntime()).toBe(after);
    expect(deleteApp).toHaveBeenCalledExactlyOnceWith(before?.app);
    expect(localStorage.getItem(APP_STORAGE_KEYS.firebaseConfigurationInvalidation)).toBeNull();
    TestBed.resetTestingModule();
    notify();
    expect(reloadDeployment).toHaveBeenCalledOnce();
  });

  it('aborts a hung configuration request after ten seconds and permits a later retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fetchMock.mockImplementationOnce((_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    const service = TestBed.inject(FirebaseAppService);
    const pending = service.ensureFirebaseApp();
    await vi.advanceTimersByTimeAsync(9_999);
    const [, options] = fetchMock.mock.calls[0];
    expect(options.cache).toBe('no-store');
    expect(options.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeNull();
    expect(options.signal.aborted).toBe(true);
    expect(service.configurationUnavailable).toBe(true);
    fetchMock.mockResolvedValueOnce(jsonResponse(firebaseConfiguration(1)));
    expect(await service.ensureFirebaseApp()).toBeTruthy();
    expect(service.configurationUnavailable).toBe(false);
  });

  it.each([
    { revision: undefined }, { revision: '1' }, { revision: -1 }, { revision: 1.5 }, { revision: Number.MAX_SAFE_INTEGER + 1 },
    { apiKey: ' ' }, { authDomain: '' }, { projectId: '' }, { storageBucket: null },
    { messagingSenderId: '' }, { appId: '' }, { measurementId: 7 }, { vapidKey: ' ' }
  ])('does not initialize incomplete configuration %j or report a transport outage', async malformed => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...firebaseConfiguration(0), ...malformed }));
    const service = TestBed.inject(FirebaseAppService);
    expect(await service.ensureFirebaseApp()).toBeNull();
    expect(initializeApp).not.toHaveBeenCalled();
    expect(service.activeRuntime()).toBeNull();
    expect(service.configurationUnavailable).toBe(false);
  });

  it('clears only the owned SDK app on failed activation, even when the SDK cannot delete it', async () => {
    const other = { name: 'other-project' } as FirebaseApp;
    const owned = { name: 'myscoutee-deployment-runtime' } as FirebaseApp;
    vi.mocked(getApps).mockReturnValueOnce([other, owned]);
    vi.mocked(deleteApp).mockRejectedValueOnce(new Error('Already deleted'));
    initializeDeployment.mockRejectedValueOnce(new Error('Cannot initialize'));
    const service = TestBed.inject(FirebaseAppService);
    expect(await service.ensureFirebaseRuntime()).toBeNull();
    expect(deleteApp).toHaveBeenCalledExactlyOnceWith(owned);
    expect(service.activeRuntime()).toBeNull();
    expect(setFirebaseRuntimeAvailable).toHaveBeenLastCalledWith(false);
    fetchMock.mockResolvedValueOnce(jsonResponse(firebaseConfiguration(2)));
    expect(await service.ensureFirebaseApp()).not.toBeNull();
  });

  it('waits for startup configuration and skips the Firebase request when unconfigured', async () => {
    const configuration = deferred<void>();
    initializeDeployment.mockReturnValueOnce(configuration.promise);
    firebaseMessagingConfigured.mockReturnValue(false);
    const service = TestBed.inject(FirebaseAppService);

    const runtime = service.ensureFirebaseRuntime();
    expect(fetchMock).not.toHaveBeenCalled();
    configuration.resolve();

    expect(await runtime).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(initializeApp).not.toHaveBeenCalled();
    expect(service.configurationUnavailable).toBe(false);
    expect(setFirebaseRuntimeAvailable).toHaveBeenLastCalledWith(false);
  });

  it('reloads public configuration on activation and removal of Firebase configuration', async () => {
    firebaseMessagingConfigured.mockReturnValue(false);
    const service = TestBed.inject(FirebaseAppService);
    expect(await service.ensureFirebaseRuntime()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    reloadDeployment.mockImplementationOnce(async () => {
      firebaseMessagingConfigured.mockReturnValue(true);
    });
    fetchMock.mockResolvedValueOnce(jsonResponse(firebaseConfiguration(1)));
    const app = await service.refreshFirebaseApp();
    expect(app).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();

    reloadDeployment.mockImplementationOnce(async () => {
      firebaseMessagingConfigured.mockReturnValue(false);
    });
    expect(await service.refreshFirebaseApp()).toBeNull();
    expect(deleteApp).toHaveBeenCalledWith(app);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(reloadDeployment).toHaveBeenCalledTimes(2);
    expect(setFirebaseRuntimeAvailable).toHaveBeenLastCalledWith(false);
  });

  it('makes ensure wait for an in-flight refresh instead of returning the old app', async () => {
    const firstConfiguration = firebaseConfiguration(1);
    const secondConfiguration = firebaseConfiguration(2);
    fetchMock.mockResolvedValueOnce(jsonResponse(firstConfiguration));
    const service = TestBed.inject(FirebaseAppService);
    const firstRuntime = await service.ensureFirebaseRuntime();
    const refreshResponse = deferred<Response>();
    fetchMock.mockReturnValueOnce(refreshResponse.promise);

    const refresh = service.refreshFirebaseApp();
    const ensureDuringRefresh = service.ensureFirebaseRuntime();
    refreshResponse.resolve(jsonResponse(secondConfiguration));
    const [refreshedApp, ensuredRuntime] = await Promise.all([
      refresh,
      ensureDuringRefresh
    ]);

    expect(firstRuntime?.config.revision).toBe(1);
    expect(ensuredRuntime?.config.revision).toBe(2);
    expect(ensuredRuntime?.app).toBe(refreshedApp);
    expect(ensuredRuntime?.app).not.toBe(firstRuntime?.app);
    expect(deleteApp).toHaveBeenCalledWith(firstRuntime?.app);
  });

  it('handles disabled Firebase without parsing an empty body and can activate later', async () => {
    const disabledResponse = new Response(null, { status: 204 });
    const parseBody = vi.spyOn(disabledResponse, 'json');
    fetchMock
      .mockResolvedValueOnce(disabledResponse)
      .mockResolvedValueOnce(jsonResponse(firebaseConfiguration(3)));
    const service = TestBed.inject(FirebaseAppService);

    expect(await service.ensureFirebaseRuntime()).toBeNull();
    expect(parseBody).not.toHaveBeenCalled();
    expect(initializeApp).not.toHaveBeenCalled();
    expect(setFirebaseRuntimeAvailable).toHaveBeenLastCalledWith(false);
    expect((await service.ensureFirebaseRuntime())?.config.revision).toBe(3);
    expect(setFirebaseRuntimeAvailable).toHaveBeenLastCalledWith(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([0, 503])('distinguishes temporary configuration transport failure %s from disabled Firebase', async status => {
    fetchMock.mockImplementationOnce(() => status === 0
      ? Promise.reject(new TypeError('Failed to fetch'))
      : Promise.resolve(new Response(null, { status })));
    const service = TestBed.inject(FirebaseAppService);
    expect(await service.ensureFirebaseRuntime()).toBeNull();
    expect(service.configurationUnavailable).toBe(true);
    expect(initializeApp).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await service.ensureFirebaseRuntime()).toBeNull();
    expect(service.configurationUnavailable).toBe(false);
  });

  it('accepts an empty storage bucket and omits it from Firebase options', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      ...firebaseConfiguration(4),
      storageBucket: ''
    }));
    const service = TestBed.inject(FirebaseAppService);

    const runtime = await service.ensureFirebaseRuntime();

    expect(runtime?.config.storageBucket).toBe('');
    expect(initializeApp).toHaveBeenCalledWith(
      expect.not.objectContaining({
        storageBucket: expect.anything()
      }),
      'myscoutee-deployment-runtime'
    );
  });

  it('keeps requests moving while one heartbeat read is pending, then sends the prepared header once', async () => {
    const storedHeader = deferred<string>();
    const readHeader = vi.fn().mockReturnValue(storedHeader.promise);
    const heartbeat = { getHeartbeatsHeader: readHeader };
    vi.mocked(initializeApp).mockReturnValue({
      container: { getProvider: () => ({ getImmediate: () => heartbeat }) }
    } as unknown as FirebaseApp);
    fetchMock.mockResolvedValueOnce(jsonResponse(firebaseConfiguration(5)));
    await TestBed.inject(FirebaseAppService).ensureFirebaseRuntime();

    expect(await heartbeat.getHeartbeatsHeader()).toBe('');
    expect(await heartbeat.getHeartbeatsHeader()).toBe('');
    expect(readHeader).toHaveBeenCalledTimes(1);

    readHeader.mockResolvedValue('');
    storedHeader.resolve('prepared-sdk-telemetry');
    await storedHeader.promise;
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(await heartbeat.getHeartbeatsHeader()).toBe('prepared-sdk-telemetry');
    expect(await heartbeat.getHeartbeatsHeader()).toBe('');
    expect(readHeader).toHaveBeenCalledTimes(2);
  });

  it('allows another heartbeat read after telemetry storage fails', async () => {
    const readHeader = vi.fn().mockRejectedValueOnce(new Error('IndexedDB unavailable')).mockResolvedValue('');
    const heartbeat = { getHeartbeatsHeader: readHeader };
    vi.mocked(initializeApp).mockReturnValue({
      container: { getProvider: () => ({ getImmediate: () => heartbeat }) }
    } as unknown as FirebaseApp);
    fetchMock.mockResolvedValueOnce(jsonResponse(firebaseConfiguration(6)));
    await TestBed.inject(FirebaseAppService).ensureFirebaseRuntime();

    expect(await heartbeat.getHeartbeatsHeader()).toBe('');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await heartbeat.getHeartbeatsHeader()).toBe('');
    expect(readHeader).toHaveBeenCalledTimes(2);
  });

  it('lets the real Firebase Auth SDK issue HTTP before heartbeat storage finishes and preserves auth rejection', async () => {
    const sdk = await vi.importActual<typeof import('firebase/app')>('firebase/app');
    const authSdk = await vi.importActual<typeof import('firebase/auth')>('firebase/auth');
    const realApp = sdk.initializeApp({
      apiKey: 'test-api-key', appId: 'test-app-id', projectId: 'test-project'
    }, 'heartbeat-auth-regression');
    const heartbeat = (realApp as unknown as {
      container: { getProvider(name: string): { getImmediate(): { getHeartbeatsHeader(): Promise<string> } } };
    }).container.getProvider('heartbeat').getImmediate();
    const storedHeader = deferred<string>();
    const readHeader = vi.spyOn(heartbeat, 'getHeartbeatsHeader').mockReturnValue(storedHeader.promise);
    vi.mocked(initializeApp).mockReturnValue(realApp);
    fetchMock.mockResolvedValueOnce(jsonResponse(firebaseConfiguration(7)));
    await TestBed.inject(FirebaseAppService).ensureFirebaseRuntime();
    const auth = authSdk.initializeAuth(realApp, { persistence: authSdk.inMemoryPersistence });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { message: 'INVALID_PASSWORD' }
    }), { status: 400, headers: { 'Content-Type': 'application/json' } }));

    try {
      const result = authSdk.signInWithEmailAndPassword(auth, 'member@example.test', 'invalid-password')
        .then(() => null, error => error);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(fetchMock.mock.calls[1][0]).toContain('identitytoolkit.googleapis.com/v1/accounts:signInWithPassword');
      expect(readHeader).toHaveBeenCalledTimes(1);
      expect((await result).code).toBe('auth/wrong-password');
      expect(auth.currentUser).toBeNull();
    } finally {
      storedHeader.resolve('');
      await sdk.deleteApp(realApp);
    }
  });
});

function firebaseConfiguration(revision: number): FirebaseConfigFile {
  return {
    revision,
    apiKey: 'browser-api-key',
    authDomain: 'community-project.firebaseapp.com',
    projectId: 'community-project',
    storageBucket: 'community-project.firebasestorage.app',
    messagingSenderId: '123456789',
    appId: '1:123456789:web:operator',
    vapidKey: 'public-vapid-key'
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: {
      'Content-Type': 'application/json'
    }
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(next => {
    resolve = next;
  });
  return { promise, resolve };
}
