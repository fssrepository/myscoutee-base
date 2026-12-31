import { signal } from '@platform/runtime';
import { TestBed } from '@platform/testing';
import { AppLocationService } from '../../../../core/base/services/accounts/app-location.service';
import { FirebaseMessagingService } from '../../../../core/base/services/notifications/firebase-messaging.service';
import { I18nService } from '../../../../core/base/services/localization/i18n.service';
import { PwaService } from '../../../../core/base/services/platform/pwa.service';
import { UserProfileStore } from '../profile/user-profile.store';
import { AppSetupStore } from './app-setup.store';
import { APP_STORAGE_KEYS } from '../../../../core/common/storage-scope';

describe('Setup launcher counts available device choices', () => {
  afterEach(() => {
    TestBed.resetTestingModule(); vi.unstubAllGlobals();
    localStorage.removeItem(APP_STORAGE_KEYS.locationTrackingEnabled);
  });

  it('excludes unavailable installation and notifications, and tracks capability changes', async () => {
    vi.stubGlobal('navigator', { permissions: { query: vi.fn().mockRejectedValue(new Error('Unsupported')) } });
    const installAvailable = signal(false), installActionPending = signal(false), installed = signal(false);
    const configured = signal(false), enabled = signal(false);
    TestBed.configureTestingModule({ providers: [
      { provide: PwaService, useValue: { installAvailable, installActionPending, installed } },
      { provide: AppLocationService, useValue: { trackingEnabled: () => true, browserCoordinates: signal(null), loadSavedCoordinates: vi.fn().mockResolvedValue(null) } },
      { provide: FirebaseMessagingService, useValue: {
        get notificationsConfigured() { return configured(); },
        deviceNotificationsEnabled: enabled, refreshNotificationPermission: vi.fn()
      } },
      { provide: UserProfileStore, useValue: { activeUserId: () => '', activeUserLocationMissing: () => false } },
      { provide: I18nService, useValue: {} }
    ] });
    const store = TestBed.inject(AppSetupStore);
    await store.refreshPermissions();
    configured.set(true); installAvailable.set(true);
    expect(store.missingCount()).toBe(3);
    store.privacyMissing.set(true);
    expect(store.missingCount()).toBe(4);
    store.privacyMissing.set(false);
    expect(store.missingCount()).toBe(3);
    configured.set(false); installAvailable.set(false);
    expect(store.missingCount()).toBe(1);
    (TestBed.inject(AppLocationService).browserCoordinates as unknown as { set(point: { latitude: number; longitude: number }): void }).set({ latitude: 47, longitude: 19 });
    expect(store.missingCount()).toBe(0);
    expect(store.launcherVisible()).toBe(false);
    installAvailable.set(true);
    expect(store.missingCount()).toBe(1);
    expect(store.launcherVisible()).toBe(true);
    configured.set(true);
    expect(store.missingCount()).toBe(2);
    installAvailable.set(false);
    installActionPending.set(true);
    expect(store.missingCount()).toBe(2);
    installed.set(true);
    installActionPending.set(false);
    expect(store.missingCount()).toBe(1);
    enabled.set(true);
    expect(store.missingCount()).toBe(0);
    expect(store.launcherVisible()).toBe(false);
    store.isOpen.set(true);
    store.openPrivacy();
    expect(store.privacyRequested()).toBe(true);
    expect(store.isOpen()).toBe(true);
  });
});

describe('Setup acquisition timer starts at permission grant', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  async function setup(initialState: PermissionState = 'denied') {
    const permission = { state: initialState, onchange: null as (() => void) | null };
    vi.stubGlobal('navigator', { permissions: { query: vi.fn().mockResolvedValue(permission) } });
    let finish!: (point: { latitude: number; longitude: number } | null) => void;
    let requestSignal!: AbortSignal;
    const requestCurrentCoordinates = vi.fn().mockImplementation((signal: AbortSignal) => new Promise(resolve => {
      requestSignal = signal;
      finish = resolve;
      signal.addEventListener('abort', () => resolve(null), { once: true });
    }));
    const store = Object.assign(Object.create(AppSetupStore.prototype), {
      activeControl: signal(null),
      isOpen: signal(true), loginRequested: signal(false), nativePending: signal(false), busy: signal(false),
      actionPending: () => store.nativePending() || store.busy(),
      allowDisabled: () => false, loggedIn: () => true, locationMissing: () => true,
      locationSelected: signal(true), notificationsSelected: signal(false),
      locationAvailable: signal(false), locationGranted: signal(initialState === 'granted'), locationPermission: signal(initialState),
      locationPermissionPending: signal(false), notificationConfigurationPending: signal(false),
      locationEdited: signal(true), error: signal(''), saveSucceeded: signal(false),
      generation: 1, permission: null, locationRequestPending: false,
      locationRequestAbort: null, locationRequestTimer: null, saveFeedbackTimer: null,
      completeLogin: null, checkLocation: null,
      location: { browserCoordinates: () => null, requestCurrentCoordinates, saveCurrentCoordinates: vi.fn().mockResolvedValue(true),
        trackingEnabled: () => true, setTrackingEnabled: vi.fn() },
      messaging: { refreshNotificationPermission: vi.fn(), deviceNotificationsEnabled: () => false },
      pwa: { dismissInstallPrompt: vi.fn() },
      i18n: { translate: (value: string) => value }
    });
    await store.refreshPermissions();
    const grant = () => { permission.state = 'granted'; permission.onchange?.(); };
    return { store, grant, requestCurrentCoordinates,
      finish: (point: { latitude: number; longitude: number } | null) => finish(point),
      requestSignal: () => requestSignal };
  }

  it('does not start the ring or timeout while permission is pending, then allows all ten seconds', async () => {
    const { store, grant, requestSignal, requestCurrentCoordinates } = await setup();
    const saving = store.allow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.busy()).toBe(false);
    expect(requestSignal().aborted).toBe(false);
    expect(store.error()).toBe('');
    expect(vi.getTimerCount()).toBe(0);
    grant();
    expect(store.busy()).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(9999);
    expect(requestSignal().aborted).toBe(false);
    expect(store.error()).toBe('');
    await vi.advanceTimersByTimeAsync(1);
    await saving;
    expect(requestSignal().aborted).toBe(true);
    expect(requestCurrentCoordinates).toHaveBeenCalledOnce();
    expect(store.error()).toBe('entry.permissions.location.unavailable');
    expect(store.busy()).toBe(false);
    expect(store.location.saveCurrentCoordinates).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts a point nine seconds after granting permission, regardless of time spent deciding', async () => {
    const { store, grant, finish, requestCurrentCoordinates } = await setup();
    const saving = store.allow();
    await vi.advanceTimersByTimeAsync(40_000);
    grant();
    await vi.advanceTimersByTimeAsync(9000);
    finish({ latitude: 47, longitude: 19 });
    await saving;
    expect(requestCurrentCoordinates).toHaveBeenCalledOnce();
    expect(store.location.saveCurrentCoordinates).toHaveBeenCalledExactlyOnceWith({ latitude: 47, longitude: 19 });
    expect(store.saveSucceeded()).toBe(true);
    expect(store.isOpen()).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.error()).toBe('');
  });

  it('does not reset the running timer on focus or another permission refresh', async () => {
    const { store, grant, requestSignal } = await setup();
    const saving = store.allow();
    grant();
    await vi.advanceTimersByTimeAsync(7000);
    await store.refreshPermissions();
    await vi.advanceTimersByTimeAsync(3000);
    await saving;
    expect(requestSignal().aborted).toBe(true);
    expect(store.saveSucceeded()).toBe(false);
  });

  it('starts immediately when permission was already granted', async () => {
    const { store, requestSignal } = await setup('granted');
    const saving = store.allow();
    expect(store.busy()).toBe(true);
    await vi.advanceTimersByTimeAsync(9999);
    expect(requestSignal().aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await saving;
    expect(requestSignal().aborted).toBe(true);
  });

  it('reports actual denial without starting a timer or retrying', async () => {
    const { store, finish, requestCurrentCoordinates } = await setup();
    const saving = store.allow();
    finish(null);
    await saving;
    expect(requestCurrentCoordinates).toHaveBeenCalledOnce();
    expect(store.error()).toBe('entry.permissions.location.blocked');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('cancels acquisition on close without saving or retrying (granted: %s)', async granted => {
    const { store, grant, requestSignal, requestCurrentCoordinates } = await setup();
    const saving = store.allow();
    if (granted) grant();
    store.close();
    await saving;
    expect(requestSignal().aborted).toBe(true);
    expect(requestCurrentCoordinates).toHaveBeenCalledOnce();
    expect(store.location.saveCurrentCoordinates).not.toHaveBeenCalled();
    expect(store.error()).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Setup explicit Login action and independent Close', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(checkLocation: boolean) {
    return Object.assign(Object.create(AppSetupStore.prototype), {
      activeControl: signal(null),
      isOpen: signal(true), loginRequested: signal(false), nativePending: signal(false), busy: signal(false),
      allowDisabled: () => false, loggedIn: () => false,
      locationSelected: signal(true), notificationsSelected: signal(false),
      locationAvailable: signal(true), locationGranted: signal(true), locationPermission: signal('granted'),
      locationPermissionPending: signal(false), notificationConfigurationPending: signal(false),
      locationEdited: signal(false), error: signal(''), saveSucceeded: signal(false),
      actionPending: () => false, generation: 1, permission: null,
      saveFeedbackTimer: null,
      completeLogin: vi.fn(),
      checkLocation: checkLocation ? vi.fn().mockResolvedValue(true) : null,
      location: { browserCoordinates: () => null,
        requestCurrentCoordinates: vi.fn().mockResolvedValue({ latitude: 47, longitude: 19 }),
        setTrackingEnabled: vi.fn()
      },
      messaging: { deviceNotificationsEnabled: () => false },
      pwa: { dismissInstallPrompt: vi.fn() },
      i18n: { translate: (value: string) => value }
    });
  }

  it.each([true, false])('continues only through successful Login (location check: %s)', async checkLocation => {
    const store = setup(checkLocation);
    store.loginRequested.set(true);
    const continuation = store.completeLogin;
    await store.allow();
    expect(store.isOpen()).toBe(false);
    expect(store.loginRequested()).toBe(false);
    expect(continuation).toHaveBeenCalledExactlyOnceWith(true);
    store.close();
    expect(continuation).toHaveBeenCalledOnce();
  });

  it.each([true, false])('Close cancels Login even with location granted (location check: %s)', checkLocation => {
    const store = setup(checkLocation);
    const continuation = store.completeLogin;
    store.close();
    expect(store.isOpen()).toBe(false);
    expect(continuation).toHaveBeenCalledExactlyOnceWith(false);
    expect(store.location.requestCurrentCoordinates).not.toHaveBeenCalled();
  });

  it('does not continue after a rejected location check', async () => {
    const store = setup(true);
    const continuation = store.completeLogin;
    store.checkLocation.mockRejectedValue(new Error('Outside supported region'));
    await store.allow();
    expect(store.isOpen()).toBe(true);
    expect(store.error()).toBe('Outside supported region');
    store.close();
    expect(continuation).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('does not finish Login through the notifications switch while location is off', async () => {
    const store = setup(true);
    store.loginRequested.set(true);
    store.locationSelected.set(false);
    const continuation = store.completeLogin;
    await store.allow('notifications');
    expect(continuation).not.toHaveBeenCalled();
    expect(store.isOpen()).toBe(true);
    expect(store.checkLocation).not.toHaveBeenCalled();
    store.close();
    expect(continuation).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('applies notification changes from the switch without requiring location', async () => {
    const store = setup(false);
    let grant!: (permission: NotificationPermission) => void;
    let registered!: () => void;
    Object.assign(store, {
      completeLogin: null, activeControl: signal(null), notificationsEdited: signal(false),
      locationSelected: signal(false), locationAvailable: signal(false), locationGranted: signal(false), notificationsSelected: signal(false),
      actionPending: () => store.nativePending() || store.busy()
    });
    Object.assign(store.messaging, { notificationsConfigured: true,
      requestEntryPermission: vi.fn().mockImplementation(() => new Promise(resolve => { grant = resolve; })),
      setDeviceNotificationsEnabled: vi.fn().mockImplementation(() => new Promise<void>(resolve => { registered = resolve; })) });
    store.toggleNotifications();
    expect(store.activeControl()).toBe('notifications');
    expect(store.nativePending()).toBe(true);
    expect(store.busy()).toBe(false);
    expect(store.messaging.setDeviceNotificationsEnabled).not.toHaveBeenCalled();
    grant('granted');
    await vi.waitFor(() => expect(store.busy()).toBe(true));
    expect(store.nativePending()).toBe(false);
    registered();
    await vi.waitFor(() => expect(store.saveSucceeded()).toBe(true));
    expect(store.messaging.requestEntryPermission).toHaveBeenCalledOnce();
    expect(store.messaging.setDeviceNotificationsEnabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(store.location.requestCurrentCoordinates).not.toHaveBeenCalled();
    expect(store.location.setTrackingEnabled).not.toHaveBeenCalled();
    expect(store.isOpen()).toBe(true);
  });

  it('applies location from its switch and disables tracking without another permission request', async () => {
    const store = setup(false);
    Object.assign(store, { completeLogin: null, locationSelected: signal(false), locationAvailable: signal(false), locationGranted: signal(false),
      actionPending: () => store.nativePending() || store.busy() });
    store.toggleLocation();
    expect(store.activeControl()).toBe('location');
    await vi.waitFor(() => expect(store.saveSucceeded()).toBe(true));
    expect(store.location.requestCurrentCoordinates).toHaveBeenCalledOnce();
    expect(store.location.setTrackingEnabled).toHaveBeenLastCalledWith(true);
    store.toggleLocation();
    await vi.waitFor(() => expect(store.location.setTrackingEnabled).toHaveBeenLastCalledWith(false));
    expect(store.location.requestCurrentCoordinates).toHaveBeenCalledOnce();
    expect(store.isOpen()).toBe(true);
  });

  it('keeps settings open and shows save feedback', async () => {
    const store = setup(false);
    store.completeLogin = null;
    await store.allow();
    expect(store.isOpen()).toBe(true);
    expect(store.saveSucceeded()).toBe(true);
    store.close();
    expect(store.isOpen()).toBe(false);
  });

});

describe('Entry setup guidance only for missing location', () => {
  it.each([0, 1, 2])('does not request a guide for %i other missing device choices', missingCount => {
    const store = Object.assign(Object.create(AppSetupStore.prototype), {
      locationSetupMissing: () => false, missingCount: () => missingCount,
      launcherDismissed: signal(true), guideRequested: signal(false)
    });
    expect(store.explainMissingSetup()).toBe(false);
    expect(store.guideRequested()).toBe(false);
    expect(store.launcherDismissed()).toBe(true);
  });

  it('restores the setup launcher and requests a guide when location is missing', () => {
    const store = Object.assign(Object.create(AppSetupStore.prototype), {
      locationSetupMissing: () => true, missingCount: () => 1,
      launcherDismissed: signal(true), guideRequested: signal(false)
    });
    expect(store.explainMissingSetup()).toBe(true);
    expect(store.guideRequested()).toBe(true);
    expect(store.launcherDismissed()).toBe(false);
  });
});

describe('Location choice is based on coordinates', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

  it.each(['prompt', 'denied', 'granted'] as const)('starts off without coordinates despite %s permission and remembers the acquired point', async state => {
    const permission = { state, onchange: null as (() => void) | null };
    vi.stubGlobal('navigator', { permissions: { query: vi.fn().mockResolvedValue(permission) } });
    const point = { latitude: 47, longitude: 19 };
    const browserCoordinates = signal<{ latitude: number; longitude: number } | null>(null);
    const requestCurrentCoordinates = vi.fn(async () => { browserCoordinates.set(point); return point; });
    TestBed.configureTestingModule({ providers: [
      { provide: PwaService, useValue: { dismissInstallPrompt: vi.fn() } },
      { provide: AppLocationService, useValue: { browserCoordinates, loadSavedCoordinates: vi.fn(async () => browserCoordinates()), trackingEnabled: () => true,
        requestCurrentCoordinates, setTrackingEnabled: vi.fn(), saveCurrentCoordinates: vi.fn() } },
      { provide: FirebaseMessagingService, useValue: { deviceNotificationsEnabled: () => false,
        refreshNotificationPermission: vi.fn(), prepareNotificationConfiguration: vi.fn().mockResolvedValue(undefined) } },
      { provide: UserProfileStore, useValue: { activeUserId: () => 'member', activeUserLocationMissing: () => false } },
      { provide: I18nService, useValue: { translate: (key: string) => key } }
    ] });
    const store = TestBed.inject(AppSetupStore);
    const check = vi.fn().mockResolvedValue(true);
    const pending = store.requestForLogin(check);
    await store.refreshPermissions();
    await Promise.resolve();
    expect(store.locationSelected()).toBe(false);
    expect(requestCurrentCoordinates).not.toHaveBeenCalled();
    store.privacyMissing.set(true);
    expect(store.loginNextEnabled()).toBe(false);
    store.locationSelected.set(true);
    await store.allow('location');
    expect(store.isOpen()).toBe(true);
    expect(store.loginNextEnabled()).toBe(false);
    await store.allow('next');
    expect(check).not.toHaveBeenCalled();
    store.privacyMissing.set(false);
    expect(store.loginNextEnabled()).toBe(true);
    await store.allow('notifications');
    expect(store.isOpen()).toBe(true);
    expect(check).not.toHaveBeenCalled();
    await store.allow('next');
    expect(await pending).toBe(true);
    expect(store.isOpen()).toBe(false);
    expect(store.loginNextEnabled()).toBe(false);
    expect(requestCurrentCoordinates).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
    expect(check).toHaveBeenCalledExactlyOnceWith(point);
    const nextLogin = store.requestForLogin(check);
    await store.refreshPermissions();
    expect(store.locationSelected()).toBe(true);
    expect(requestCurrentCoordinates).toHaveBeenCalledOnce();
    store.close();
    expect(await nextLogin).toBe(false);
  });
});

describe('A saved coordinate keeps setup on independently of native permission', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

  function setup(state: PermissionState, member = '', nativeContainer = false) {
    const permission = { state, onchange: null as (() => void) | null };
    vi.stubGlobal('navigator', { permissions: { query: vi.fn().mockResolvedValue(permission) } });
    const point = { latitude: 47, longitude: 19 };
    const requestCurrentCoordinates = vi.fn();
    const saveCurrentCoordinates = vi.fn();
    const setTrackingEnabled = vi.fn();
    const notificationPermission = signal<NotificationPermission>('default');
    const requestEntryPermission = vi.fn();
    const setDeviceNotificationsEnabled = vi.fn();
    TestBed.configureTestingModule({ providers: [
      { provide: PwaService, useValue: { nativeContainer, dismissInstallPrompt: vi.fn() } },
      { provide: AppLocationService, useValue: { browserCoordinates: signal(point), loadSavedCoordinates: vi.fn().mockResolvedValue(point),
        hasSavedTrackingApproval: () => false,
        trackingEnabled: () => true, requestCurrentCoordinates, saveCurrentCoordinates, setTrackingEnabled } },
      { provide: FirebaseMessagingService, useValue: { deviceNotificationsEnabled: () => false, notificationsConfigured: true,
        notificationPermission, requestEntryPermission, setDeviceNotificationsEnabled,
        refreshNotificationPermission: vi.fn(), prepareNotificationConfiguration: vi.fn().mockResolvedValue(undefined) } },
      { provide: UserProfileStore, useValue: { activeUserId: () => member, activeUserLocationMissing: () => !!member } },
      { provide: I18nService, useValue: { translate: (key: string) => key } }
    ] });
    return {store: TestBed.inject(AppSetupStore), point, requestCurrentCoordinates, saveCurrentCoordinates,
      setTrackingEnabled, notificationPermission, permission, requestEntryPermission, setDeviceNotificationsEnabled};
  }

  it.each([true, false])('keeps phone approval after logout and checks a fresh position only on Next (native=%s)', async native => {
    const { store, point, requestCurrentCoordinates } = setup('granted', '', native);
    if (!native) Object.assign(navigator, { userAgent: 'Mobile' });
    const location = TestBed.inject(AppLocationService);
    Object.assign(location, { browserCoordinates: signal(null), loadSavedCoordinates: async () => null });
    store.open();
    await store.refreshPermissions();
    expect(store.locationSelected()).toBe(false);
    store.close();
    vi.spyOn(location, 'hasSavedTrackingApproval').mockReturnValue(true);
    const check = vi.fn().mockResolvedValue(true);
    const login = store.requestForLogin(check);
    await store.refreshPermissions();
    expect(store.locationSelected()).toBe(true);
    expect(store.locationAvailable()).toBe(false);
    expect(requestCurrentCoordinates).not.toHaveBeenCalled();
    expect(store.loginNextEnabled()).toBe(true);
    requestCurrentCoordinates.mockResolvedValue(point);
    await store.allow('next');
    expect(await login).toBe(true);
    expect(requestCurrentCoordinates).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledExactlyOnceWith(point);
  });

  it.each(['prompt', 'denied', 'granted'] as const)('opens on with coordinates while permission is %s', async state => {
    const {store, requestCurrentCoordinates} = setup(state);
    store.open();
    await store.refreshPermissions();
    expect(store.locationSelected()).toBe(true);
    expect(store.locationAvailable()).toBe(true);
    expect(requestCurrentCoordinates).not.toHaveBeenCalled();
    store.close();
  });

  it('switches the launcher warning when either native permission is denied and clears it after both recover', async () => {
    const {store, permission, notificationPermission} = setup('denied');
    await store.refreshPermissions();
    expect(store.launcherIcon()).toBe('shield');
    expect(store.launcherPalette()).toBe('orange');
    permission.state = 'prompt';
    permission.onchange?.();
    expect(store.launcherIcon()).toBe('install_mobile');
    expect(store.launcherPalette()).toBe('violet');
    notificationPermission.set('denied');
    expect(store.permissionDenied()).toBe(true);
    notificationPermission.set('granted');
    expect(store.permissionDenied()).toBe(false);
  });

  it('keeps the first login active on duplicate clicks, a disabled location and a negative region check', async () => {
    const {store, point, requestCurrentCoordinates} = setup('granted');
    const check = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const login = store.requestForLogin(check);
    expect(await store.requestForLogin()).toBe(false);
    await store.refreshPermissions();
    store.toggleLocation();
    expect(store.error()).toBe('entry.permissions.location.required');
    expect(store.loginNextEnabled()).toBe(false);
    requestCurrentCoordinates.mockResolvedValueOnce(point);
    store.toggleLocation();
    await vi.waitFor(() => expect(store.saveSucceeded()).toBe(true));
    await store.allow('next');
    expect(check).toHaveBeenCalledExactlyOnceWith(point);
    expect(store.isOpen()).toBe(true);
    expect(store.loginNextEnabled()).toBe(true);
    await store.allow('next');
    expect(await login).toBe(true);
    expect(requestCurrentCoordinates).toHaveBeenCalledOnce();
  });

  it('reports a rejected profile update, then retries the saved coordinate without asking the browser again', async () => {
    const {store, point, saveCurrentCoordinates, setTrackingEnabled, requestCurrentCoordinates} = setup('granted', 'member');
    saveCurrentCoordinates.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    store.open();
    await store.refreshPermissions();
    await store.allow('location');
    expect(store.error()).toBe('entry.permissions.location.unavailable');
    expect(store.saveSucceeded()).toBe(false);
    expect(setTrackingEnabled).not.toHaveBeenCalled();
    expect(saveCurrentCoordinates).toHaveBeenCalledExactlyOnceWith(point);
    await store.allow('location');
    expect(requestCurrentCoordinates).not.toHaveBeenCalled();
    expect(store.saveSucceeded()).toBe(true);
    expect(store.error()).toBe('');
    expect(setTrackingEnabled).toHaveBeenCalledExactlyOnceWith(true);
    store.close();
  });

  it.each([true, false])('keeps a reopened dialog independent from late profile save success=%s', async success => {
    const {store, saveCurrentCoordinates, setTrackingEnabled} = setup('granted', 'member');
    let finish!: (result: boolean) => void;
    saveCurrentCoordinates.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    store.open();
    await store.refreshPermissions();
    const saving = store.allow('location');
    expect(store.busy()).toBe(true);
    store.openPrivacy();
    store.toggleLocation();
    expect(store.privacyRequested()).toBe(false);
    expect(store.locationSelected()).toBe(true);
    store.close();
    store.open();
    await store.refreshPermissions();
    finish(success);
    await saving;
    expect(store.error()).toBe('');
    expect(store.saveSucceeded()).toBe(false);
    expect(store.isOpen()).toBe(true);
    expect(setTrackingEnabled).not.toHaveBeenCalled();
    store.close();
  });

  it('ignores a native notification decision when the setup was closed during the prompt', async () => {
    const {store, requestEntryPermission, setDeviceNotificationsEnabled} = setup('granted');
    let grant!: (decision: NotificationPermission) => void;
    requestEntryPermission.mockReturnValueOnce(new Promise<NotificationPermission>(resolve => { grant = resolve; }));
    store.open();
    await vi.waitFor(() => expect(store.allowDisabled()).toBe(false));
    store.toggleNotifications();
    expect(store.nativePending()).toBe(true);
    store.close();
    grant('granted');
    await Promise.resolve();
    expect(setDeviceNotificationsEnabled).not.toHaveBeenCalled();
    expect(store.isOpen()).toBe(false);
    expect(store.saveSucceeded()).toBe(false);
  });

  it.each(['notifications', 'both'] as const)('does not send feedback to a new setup after an old %s save', async scope => {
    const {store, requestEntryPermission, setDeviceNotificationsEnabled, saveCurrentCoordinates} =
      setup('granted', scope === 'both' ? 'member' : '');
    requestEntryPermission.mockResolvedValue('granted');
    saveCurrentCoordinates.mockResolvedValue(true);
    let finish!: () => void;
    setDeviceNotificationsEnabled.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    store.open();
    await vi.waitFor(() => expect(store.allowDisabled()).toBe(false));
    requestEntryPermission.mockResolvedValueOnce('denied');
    store.toggleNotifications();
    await vi.waitFor(() => expect(store.error()).toBe('entry.permissions.notifications.blocked'));
    expect(setDeviceNotificationsEnabled).not.toHaveBeenCalled();
    const saving = store.allow(scope === 'both' ? undefined : 'notifications');
    await vi.waitFor(() => expect(setDeviceNotificationsEnabled).toHaveBeenCalledExactlyOnceWith(true));
    expect(saveCurrentCoordinates).toHaveBeenCalledTimes(scope === 'both' ? 1 : 0);
    store.close();
    store.open();
    finish();
    await saving;
    expect(store.saveSucceeded()).toBe(false);
    expect(store.error()).toBe('');
    expect(store.isOpen()).toBe(true);
    store.close();
  });

  it('handles a non-Error permission rejection and lets the user retry', async () => {
    const {store, requestEntryPermission, setDeviceNotificationsEnabled} = setup('granted');
    requestEntryPermission.mockRejectedValueOnce('cancelled').mockResolvedValueOnce('granted');
    store.open();
    await vi.waitFor(() => expect(store.allowDisabled()).toBe(false));
    store.toggleNotifications();
    await vi.waitFor(() => expect(store.error()).toBe('entry.permissions.checking'));
    expect(setDeviceNotificationsEnabled).not.toHaveBeenCalled();
    await store.allow('notifications');
    expect(store.error()).toBe('');
    expect(setDeviceNotificationsEnabled).toHaveBeenCalledExactlyOnceWith(true);
    store.close();
  });

  it('keeps the new permission after a rejected query for the previous setup arrives late', async () => {
    const { store } = setup('granted');
    let fail!: (cause: Error) => void;
    vi.mocked(navigator.permissions.query).mockReturnValueOnce(
      new Promise<PermissionStatus>((_resolve, reject) => { fail = reject; })
    );
    store.open();
    expect(store.locationPermissionPending()).toBe(true);
    store.close();
    store.open();
    await vi.waitFor(() => expect(store.locationGranted()).toBe(true));
    fail(new Error('Previous document no longer active'));
    await Promise.resolve();
    expect(store.locationGranted()).toBe(true);
    expect(store.locationPermissionPending()).toBe(false);
    expect(store.error()).toBe('');
    store.close();
  });

  it('discards the failure of a previous login while rechecking permission after a missing coordinate', async () => {
    const { store, requestCurrentCoordinates, setTrackingEnabled } = setup('granted');
    const check = vi.fn().mockResolvedValue(true);
    const login = store.requestForLogin(check);
    await vi.waitFor(() => expect(store.allowDisabled()).toBe(false));
    requestCurrentCoordinates.mockResolvedValueOnce(null);
    let fail!: (cause: Error) => void;
    const pending = new Promise<PermissionStatus>((_resolve, reject) => { fail = reject; });
    const query = vi.mocked(navigator.permissions.query);
    query.mockClear().mockReturnValueOnce(pending);
    const retry = store.allow('location');
    await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
    store.close();
    expect(await login).toBe(false);
    store.open();
    await vi.waitFor(() => expect(store.allowDisabled()).toBe(false));
    fail(new Error('Stale permission request'));
    await retry;
    expect(store.locationGranted()).toBe(true);
    expect(store.isOpen()).toBe(true);
    expect(store.error()).toBe('');
    expect(check).not.toHaveBeenCalled();
    expect(setTrackingEnabled).not.toHaveBeenCalled();
    store.close();
  });

  it('keeps an edited notification choice available for retry after a refused browser prompt', async () => {
    const { store, requestEntryPermission, setDeviceNotificationsEnabled } = setup('granted');
    requestEntryPermission.mockResolvedValueOnce('denied').mockResolvedValueOnce('granted');
    store.open();
    await vi.waitFor(() => expect(store.allowDisabled()).toBe(false));
    TestBed.tick();
    store.toggleNotifications();
    await vi.waitFor(() => expect(store.error()).toBe('entry.permissions.notifications.blocked'));
    TestBed.tick();
    expect(store.notificationsSelected()).toBe(true);
    expect(setDeviceNotificationsEnabled).not.toHaveBeenCalled();
    await store.allow('notifications');
    expect(setDeviceNotificationsEnabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(store.saveSucceeded()).toBe(true);
    store.close();
  });
});
