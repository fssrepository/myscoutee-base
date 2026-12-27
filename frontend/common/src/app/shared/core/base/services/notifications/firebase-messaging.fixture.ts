import { APP_STORAGE_KEYS } from '../../../common/storage-scope';
import { TestBed } from '@platform/testing';
import { signal } from '@platform/runtime';
import { getToken, getMessaging, isSupported, onMessage } from 'firebase/messaging';
import { FirebaseMessagingService } from './firebase-messaging.service';
import { FirebaseAppService } from '../accounts/firebase-app.service';
import { DeviceRegistrationsService } from '../accounts/device-registrations.service';
import { SessionService, type AppSession } from '../accounts/session.service';
import { DeploymentConfigurationService } from '../platform/deployment-configuration.service';
import { I18nService } from '../localization/i18n.service';
import { AppLocationService } from '../accounts/app-location.service';
import { PwaService } from '../platform/pwa.service';
import { UserProfileStore } from '../../../../ui/context/stores/profile/user-profile.store';
import { AppSetupStore } from '../../../../ui/context/stores/app/app-setup.store';

vi.mock('firebase/messaging', () => ({
  getToken: vi.fn(), getMessaging: vi.fn(), isSupported: vi.fn(),
  onMessage: vi.fn(), deleteToken: vi.fn()
}));

export function retainRegistration(userId = 'user-1') {
  localStorage.setItem(APP_STORAGE_KEYS.messagingUserId, userId);
  localStorage.setItem(APP_STORAGE_KEYS.messagingToken, 'retained-token');
  localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceId, 'device-1');
}

// Exercise the actual edit path so that browser permission changes cannot
// overwrite a user choice. The service tests explicitly start the save.
export function toggleNotificationDraft(setup: AppSetupStore) {
  const draft = vi.spyOn(setup, 'allow').mockResolvedValue(undefined);
  try { setup.toggleNotifications(); } finally { draft.mockRestore(); }
}

// The service suites submit a prepared draft. Rendered workspaces open
// the panel in their own lifecycle and start with the saved preference.
export function messagingFixture({ prepareDraft = true } = {}) {
  const runtime = { app: {}, config: { vapidKey: 'test-vapid' } };
  const upsert = vi.fn();
  const ensureFirebaseRuntime = vi.fn();
  const ready = vi.fn();
  const activeRuntime = vi.fn();
  const remove = vi.fn();
  const messagingConfigured = signal(true);
  const activeUserId = signal('user-1');
  const session = signal<AppSession | null>(null);
  const locationMissing = signal(false);
  const reloadDeployment = vi.fn();
  const initializeDeployment = vi.fn();

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    messagingConfigured.set(true);
    activeUserId.set('user-1');
    session.set({ kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', sessionId: 'session-1', profile: {
      id: 'firebase-auth-uid', name: 'Member', email: 'member@example.test', initials: 'M'
    } });
    locationMissing.set(false);
    reloadDeployment.mockResolvedValue(undefined);
    initializeDeployment.mockResolvedValue(undefined);
    localStorage.clear();
    localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceEnabled, 'false');
    vi.stubGlobal('Notification', { permission: 'granted' });
    ready.mockReturnValue(Promise.resolve({}));
    vi.stubGlobal('navigator', {
      serviceWorker: { get ready() { return ready(); } },
      permissions: { query: vi.fn().mockResolvedValue({ state: 'granted', addEventListener: vi.fn(), removeEventListener: vi.fn() }) }
    });
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({
      matches: false, addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn()
    }));
    vi.mocked(isSupported).mockResolvedValue(true);
    vi.mocked(getMessaging).mockReturnValue({} as ReturnType<typeof getMessaging>);
    vi.mocked(onMessage).mockReturnValue(() => undefined);
    upsert.mockResolvedValue(undefined);
    ensureFirebaseRuntime.mockResolvedValue(runtime);
    activeRuntime.mockReturnValue(runtime);
    TestBed.configureTestingModule({ providers: [
      FirebaseMessagingService, AppSetupStore,
      { provide: SessionService, useValue: { currentSession: session } },
      { provide: DeviceRegistrationsService, useValue: { isLocal: false, upsert, remove } },
      { provide: FirebaseAppService, useValue: { ensureFirebaseRuntime, activeRuntime } },
      { provide: DeploymentConfigurationService, useValue: {
        firebaseMessagingConfigured: messagingConfigured, reload: reloadDeployment, initialize: initializeDeployment
      } },
      { provide: I18nService, useValue: { revision: () => 0, currentLanguage: () => 'en', translate: (key: string) => key } },
      { provide: AppLocationService, useValue: {
        browserCoordinates: () => locationMissing() ? null : { latitude: 47, longitude: 19 },
        loadSavedCoordinates: vi.fn(async () => locationMissing() ? null : { latitude: 47, longitude: 19 }),
        trackingEnabled: signal(true), hasSavedTrackingApproval: () => false, setTrackingEnabled: vi.fn(),
        requestCurrentCoordinates: vi.fn().mockResolvedValue({ latitude: 47, longitude: 19 }),
        saveCurrentCoordinates: vi.fn().mockResolvedValue(true),
        syncGrantedLocationForActiveUser: vi.fn().mockResolvedValue(undefined)
      } },
      { provide: PwaService, useValue: { dismissInstallPrompt: vi.fn(),
        installed: signal(false), installBusy: signal(false),
        installAvailable: signal(false), installActionPending: signal(false),
        installPromptVisible: signal(false) } },
      { provide: UserProfileStore, useValue: {
        activeUserId, activeUserLocationMissing: locationMissing, activeNotificationDevices: () => []
      } }
    ] });
    const messaging = TestBed.inject(FirebaseMessagingService);
    // Exercise the production HTTP path under the local unit-test environment.
    vi.spyOn(messaging as unknown as { enabled: boolean }, 'enabled', 'get').mockReturnValue(true);
    if (!prepareDraft) return;
    const setup = TestBed.inject(AppSetupStore);
    setup.open();
    await vi.advanceTimersByTimeAsync(0);
    toggleNotificationDraft(setup);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  return {
    getToken, isSupported, activeRuntime, activeUserId, ensureFirebaseRuntime, initializeDeployment, locationMissing,
    messagingConfigured, ready, reloadDeployment, remove, session, upsert
  };
}
