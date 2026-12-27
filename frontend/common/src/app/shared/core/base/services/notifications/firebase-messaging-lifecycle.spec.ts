import { messagingFixture, retainRegistration } from './firebase-messaging.fixture';
import { TestBed } from '@platform/testing';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { deleteToken, onMessage, type MessagePayload } from 'firebase/messaging';
import { environment } from '../../../../../../environments/environment';
import { APP_STORAGE_KEYS } from '../../../common/storage-scope';
import { ACTIVE_PROFILE, FIREBASE_DEPLOYMENT } from '../../application-services';
import { DeviceRegistrationsService } from '../accounts/device-registrations.service';
import type { FirebaseConfigFile } from '../accounts/firebase-app.service';
import { FirebaseMessagingService } from './firebase-messaging.service';

vi.mock('firebase/app', async importOriginal => Object.assign(
  {}, await importOriginal<typeof import('firebase/app')>(), { initializeApp: vi.fn(), deleteApp: vi.fn() }
));

describe('Messaging readiness, delivery and device ownership', () => {
  const {
    getToken, isSupported, ready, messagingConfigured, activeUserId, activeRuntime, session, ensureFirebaseRuntime, upsert, remove
  } = messagingFixture({ prepareDraft: false });
  const configuration: FirebaseConfigFile = {
    projectId: 'test-project', apiKey: 'example', authDomain: 'example.test', storageBucket: 'example-bucket',
    messagingSenderId: '123', appId: 'example-app', revision: 3, measurementId: 'measurement', vapidKey: 'example-vapid'
  };
  const oldMode = environment.activitiesDataSource;
  let messaging: FirebaseMessagingService;

  beforeEach(() => {
    environment.activitiesDataSource = 'http';
    messaging = TestBed.inject(FirebaseMessagingService);
    vi.mocked(getToken).mockResolvedValue('push-token');
    remove.mockResolvedValue(undefined);
    vi.mocked(initializeApp).mockReturnValue({ name: 'probe' } as FirebaseApp);
    vi.mocked(deleteApp).mockResolvedValue(undefined);
  });

  afterEach(() => { environment.activitiesDataSource = oldMode; });

  it('creates an isolated readiness app, provides a trimmed proof and releases it only once without invalidating the active token', async () => {
    vi.mocked(getToken).mockResolvedValue(' push-token ');
    const worker = { scope: '/app' };
    ready.mockResolvedValue(worker);
    const lease = await messaging.createBrowserReadinessLease(configuration);
    const { revision, vapidKey, ...options } = configuration;
    expect(initializeApp).toHaveBeenCalledWith(options, expect.stringMatching(/^myscoutee-messaging-readiness-/));
    expect(getToken).toHaveBeenCalledWith(expect.anything(), { vapidKey, serviceWorkerRegistration: worker });
    expect(lease.proof).toEqual({ token: 'push-token', configurationRevision: revision, appId: configuration.appId });
    expect(deleteApp).not.toHaveBeenCalled();
    await Promise.all([lease.release(), lease.release()]);
    expect(deleteApp).toHaveBeenCalledExactlyOnceWith({ name: 'probe' });
    expect(deleteToken).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBeNull();
  });

  it.each(['empty-token', 'failed-token', 'initialize'] as const)('reports readiness failure and releases only initialized apps for %s', async mode => {
    if (mode === 'empty-token') vi.mocked(getToken).mockResolvedValue(' ');
    if (mode === 'failed-token') vi.mocked(getToken).mockRejectedValue(new Error('Offline'));
    if (mode === 'initialize') vi.mocked(initializeApp).mockImplementation(() => { throw new Error('SDK unavailable'); });
    vi.mocked(deleteApp).mockRejectedValue(new Error('Already released'));
    await expect(messaging.createBrowserReadinessLease({ ...configuration, storageBucket: '', measurementId: undefined }))
      .rejects.toThrow('operator.configuration.test.failed');
    expect(initializeApp).toHaveBeenCalledWith(expect.not.objectContaining({ storageBucket: expect.anything() }), expect.any(String));
    expect(deleteApp).toHaveBeenCalledTimes(mode === 'initialize' ? 0 : 1);
    expect(deleteToken).not.toHaveBeenCalled();
  });

  it('rejects readiness without VAPID, native permission or a usable service worker', async () => {
    await expect(messaging.createBrowserReadinessLease({ ...configuration, vapidKey: ' ' })).rejects.toThrow();
    vi.stubGlobal('Notification', { permission: 'default', requestPermission: vi.fn().mockRejectedValue(new Error('Denied')) });
    await expect(messaging.createBrowserReadinessLease(configuration)).rejects.toThrow();
    expect(isSupported).not.toHaveBeenCalled();
    vi.stubGlobal('Notification', { permission: 'granted' });
    ready.mockRejectedValueOnce(new Error('Offline'));
    await expect(messaging.createBrowserReadinessLease(configuration)).rejects.toThrow();
    vi.stubGlobal('navigator', {});
    await expect(messaging.createBrowserReadinessLease(configuration)).rejects.toThrow();
    expect(initializeApp).not.toHaveBeenCalled();
  });

  it('requests entry permission from a gesture only when configured and updates the visible pending state', async () => {
    const requestPermission = vi.fn().mockRejectedValueOnce(new Error('Blocked')).mockResolvedValueOnce('granted');
    const notification = { permission: 'default', requestPermission };
    vi.stubGlobal('Notification', notification);
    messaging.refreshNotificationPermission();
    expect(messaging.entryPermissionPending).toBe(true);
    messagingConfigured.set(false);
    expect(await messaging.requestEntryPermission()).toBeNull();
    expect(messaging.entryPermissionPending).toBe(false);
    messagingConfigured.set(true);
    expect(await messaging.requestEntryPermission()).toBe('denied');
    const pending = messaging.requestEntryPermission();
    expect(requestPermission).toHaveBeenCalledTimes(2);
    notification.permission = 'granted';
    expect(await pending).toBe('granted');
    expect(messaging.entryPermissionPending).toBe(false);
    expect(await messaging.requestEntryPermission()).toBe('granted');
    expect(requestPermission).toHaveBeenCalledTimes(2);
  });

  it('shows hidden-tab messages exactly once and falls back from notification to data to deployment branding', async () => {
    const unbind = vi.fn(() => { throw new Error('Listener already released'); });
    vi.mocked(onMessage).mockReturnValue(unbind);
    const showNotification = vi.fn().mockResolvedValue(undefined);
    ready.mockResolvedValue({ showNotification });
    Object.assign(TestBed.inject(FIREBASE_DEPLOYMENT), {
      branding: () => ({ productName: 'Demo product', logoUrl: '/logo.svg' })
    });
    await messaging.setDeviceNotificationsEnabled(true);
    await messaging.requestAndRegisterForActiveUser();
    expect(onMessage).toHaveBeenCalledOnce();
    const deliver = vi.mocked(onMessage).mock.calls[0][1] as (payload: Partial<MessagePayload>) => void;
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    deliver({ data: { title: 'Visible' } });
    expect(showNotification).not.toHaveBeenCalled();
    visibility.mockReturnValue(true);
    vi.stubGlobal('Notification', { permission: 'denied' });
    deliver({ data: { title: 'Denied' } });
    vi.stubGlobal('Notification', { permission: 'granted' });
    deliver({ notification: { title: ' New message ', body: ' Body ', icon: ' /icon.png ' }, data: { title: 'Ignored' } });
    deliver({ data: { title: 'Data title', body: 'Data body' } });
    deliver({});
    await vi.advanceTimersByTimeAsync(0);
    expect(showNotification.mock.calls).toEqual([
      ['New message', { body: 'Body', icon: '/icon.png' }],
      ['Data title', { body: 'Data body', icon: '/logo.svg' }],
      ['Demo product', { body: '', icon: '/logo.svg' }]
    ]);
    ready.mockResolvedValue(null);
    deliver({});
    await vi.advanceTimersByTimeAsync(0);
    expect(showNotification).toHaveBeenCalledTimes(3);
    await messaging.setDeviceNotificationsEnabled(false);
    expect(unbind).toHaveBeenCalledOnce();
  });

  it('requests the missing Firebase runtime in the background without opening a permission prompt', async () => {
    activeRuntime.mockReturnValue(null);
    localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceEnabled, 'true');
    const enabled = TestBed.runInInjectionContext(() => new FirebaseMessagingService());
    const wasEnabled = environment.serviceWorkerEnabled;
    environment.serviceWorkerEnabled = true;
    try {
      enabled.initialize();
      enabled.initialize();
      TestBed.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(ensureFirebaseRuntime).toHaveBeenCalledOnce();
      expect(getToken).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
    } finally { environment.serviceWorkerEnabled = wasEnabled; }
  });

  it.each(['worker rejected', 'worker missing', 'not supported', 'support check failed'])(
    'restores an unset browser preference after %s and permits retry', async cause => {
      localStorage.removeItem(APP_STORAGE_KEYS.messagingDeviceEnabled);
      if (cause === 'worker rejected') ready.mockRejectedValueOnce(new Error('worker initialization'));
      if (cause === 'worker missing') ready.mockResolvedValueOnce(null);
      if (cause === 'not supported') vi.mocked(isSupported).mockResolvedValueOnce(false);
      if (cause === 'support check failed') vi.mocked(isSupported).mockRejectedValueOnce(new Error('support check'));
      await expect(messaging.setDeviceNotificationsEnabled(true)).rejects.toThrow('entry.permissions.notifications.failed');
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceEnabled)).toBeNull();
      expect(messaging.deviceNotificationsEnabled()).toBe(false);
      expect(getToken).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
      await messaging.setDeviceNotificationsEnabled(true);
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('push-token');
      expect(messaging.deviceNotificationsEnabled()).toBe(true);
    }
  );

  it('stops registration before loading Firebase when the deployment withdraws messaging support', async () => {
    const saving = messaging.setDeviceNotificationsEnabled(true);
    messagingConfigured.set(false);
    await expect(saving).rejects.toThrow('entry.permissions.notifications.failed');
    expect(ensureFirebaseRuntime).not.toHaveBeenCalled();
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceEnabled)).toBe('false');
    expect(getToken).not.toHaveBeenCalled();
  });

  it('updates browser permission on focus even when permission monitoring is blocked, and stops on disposal', async () => {
    vi.stubGlobal('navigator', { permissions: { query: vi.fn().mockRejectedValue(new Error('blocked')) } });
    const browser = TestBed.runInInjectionContext(() => new FirebaseMessagingService());
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.notificationPermission()).toBe('granted');
    vi.stubGlobal('Notification', undefined);
    window.dispatchEvent(new Event('focus'));
    expect(browser.notificationPermission()).toBeNull();
    expect(browser.notificationsConfigured).toBe(false);
    vi.stubGlobal('Notification', { permission: 'default' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(browser.notificationPermission()).toBe('default');
    TestBed.resetTestingModule();
    vi.stubGlobal('Notification', { permission: 'granted' });
    window.dispatchEvent(new Event('focus'));
    expect(browser.notificationPermission()).toBe('default');
  });

  it('does not attach a browser permission observer once its service was destroyed', async () => {
    let finish!: (observer: object) => void;
    const query = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    vi.stubGlobal('navigator', { permissions: { query } });
    TestBed.runInInjectionContext(() => new FirebaseMessagingService());
    expect(query).toHaveBeenCalledExactlyOnceWith({ name: 'notifications' });
    TestBed.resetTestingModule();
    const addEventListener = vi.fn();
    finish({ addEventListener });
    await vi.advanceTimersByTimeAsync(0);
    expect(addEventListener).not.toHaveBeenCalled();
  });

  it.each(['token retrieval', 'device registration'])(
    'cancels the browser opt-in if permission is withdrawn during %s', async stage => {
      let finish!: () => void;
      const gate = new Promise<void>(resolve => { finish = resolve; });
      if (stage === 'token retrieval') vi.mocked(getToken).mockReturnValueOnce(gate.then(() => 'push-token'));
      else upsert.mockReturnValueOnce(gate);
      const saving = messaging.setDeviceNotificationsEnabled(true);
      const outcome = saving.then(() => 'saved', (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(0);
      expect(getToken).toHaveBeenCalledOnce();
      expect(upsert).toHaveBeenCalledTimes(stage === 'token retrieval' ? 0 : 1);
      vi.stubGlobal('Notification', { permission: 'denied' });
      if (stage === 'token retrieval') {
        window.dispatchEvent(new Event('focus'));
        expect(messaging.notificationPermission()).toBe('denied');
      }
      // A server response can arrive before the browser dispatches the permission change.
      finish();
      const result = await outcome;
      if (stage === 'token retrieval') {
        expect(upsert).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
      } else {
        expect(remove).toHaveBeenCalledExactlyOnceWith({
          userId: 'user-1', deviceId: upsert.mock.calls[0][0].deviceId, firebaseToken: 'push-token'
        });
      }
      expect(result).toBe('entry.permissions.notifications.failed');
      expect(onMessage).not.toHaveBeenCalled();
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBeNull();
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceEnabled)).toBe('false');
    }
  );

  it('does not publish an in-flight browser token after Firebase runtime replacement', async () => {
    let finish!: () => void;
    upsert.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const saving = messaging.setDeviceNotificationsEnabled(true);
    const rejected = expect(saving).rejects.toThrow('entry.permissions.notifications.failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(upsert).toHaveBeenCalledOnce();
    activeRuntime.mockReturnValue({ app: {}, config: { vapidKey: 'replacement' } });
    finish();
    await rejected;
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ firebaseToken: 'push-token', userId: 'user-1' }));
    expect(onMessage).not.toHaveBeenCalled();
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBeNull();
  });

  it('does not remove another account’s device after the active profile changes', async () => {
    retainRegistration('previous-owner');
    await messaging.setDeviceNotificationsEnabled(true);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', firebaseToken: 'push-token' }));
    expect(remove).not.toHaveBeenCalled();
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingUserId)).toBe('user-1');
    session.set(null);
    await messaging.setDeviceNotificationsEnabled(false);
    expect(remove).not.toHaveBeenCalled();
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('push-token');
  });

  it('uses the installed browser platform for server-backed registrations and reuses the device id on renewal', async () => {
    vi.stubGlobal('matchMedia', () => ({matches: true}));
    await messaging.setDeviceNotificationsEnabled(true);
    const deviceId = localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceId);
    expect(deviceId).toBeTruthy();
    expect(upsert).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1', platform: 'web-pwa', deviceId, notificationsEnabled: true, firebaseToken: 'push-token'
    });
    vi.mocked(getToken).mockResolvedValueOnce('renewed');
    await messaging.requestAndRegisterForActiveUser();
    expect(upsert).toHaveBeenLastCalledWith({
      userId: 'user-1', platform: 'web-pwa', deviceId, notificationsEnabled: true, firebaseToken: 'renewed'
    });
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('renewed');
  });

  it('records an opt-out without removing a retained registration when the deployment disables service workers', async () => {
    const enabled = environment.serviceWorkerEnabled;
    retainRegistration();
    localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceEnabled, 'true');
    environment.serviceWorkerEnabled = false;
    try {
      const disabled = TestBed.runInInjectionContext(() => new FirebaseMessagingService());
      await disabled.setDeviceNotificationsEnabled(false);
      expect(disabled.deviceNotificationsEnabled()).toBe(false);
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceEnabled)).toBe('false');
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('retained-token');
      expect(remove).not.toHaveBeenCalled();
    } finally { environment.serviceWorkerEnabled = enabled; }
  });

  it('retries background removal after denial without discarding the token on the first failure', async () => {
    retainRegistration();
    vi.stubGlobal('Notification', {permission: 'default'});
    await messaging.setDeviceNotificationsEnabled(true);
    vi.stubGlobal('Notification', {permission: 'denied'});
    remove.mockRejectedValueOnce(new Error('offline'));
    await messaging.requestAndRegisterForActiveUser();
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('retained-token');
    await messaging.requestAndRegisterForActiveUser();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBeNull();
    expect(upsert).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it('does not unregister a retained device before the browser permission decision', async () => {
    retainRegistration();
    vi.stubGlobal('Notification', {permission: 'default'});
    messaging.refreshNotificationPermission();
    await messaging.setDeviceNotificationsEnabled(true);
    expect(remove).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('retained-token');
    expect(messaging.notificationPermission()).toBe('default');
  });

  it('removes a replacement token separately and never clears a newer registration on late completion', async () => {
    retainRegistration();
    let finish!: () => void;
    remove.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const first = messaging.setDeviceNotificationsEnabled(false);
    localStorage.setItem(APP_STORAGE_KEYS.messagingToken, 'replacement');
    await messaging.setDeviceNotificationsEnabled(false);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenNthCalledWith(1, { userId: 'user-1', deviceId: 'device-1', firebaseToken: 'retained-token' });
    expect(remove).toHaveBeenNthCalledWith(2, { userId: 'user-1', deviceId: 'device-1', firebaseToken: 'replacement' });
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBeNull();
    retainRegistration('user-2');
    finish();
    await first;
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingUserId)).toBe('user-2');
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('retained-token');
  });

  it('keeps offline device preferences local without a browser window or installed-app detection', async () => {
    Object.assign(TestBed.inject(DeviceRegistrationsService), { isLocal: true });
    localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceId, 'offline-device');
    const browser = window;
    vi.stubGlobal('window', undefined);
    try {
      await messaging.setDeviceNotificationsEnabled(true);
    } finally {
      vi.stubGlobal('window', browser);
    }
    expect(upsert).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1', deviceId: 'offline-device', platform: 'web-browser', notificationsEnabled: true
    });
    expect(getToken).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('skips queued local registrations superseded by a profile change or an immediate opt-out', async () => {
    Object.assign(TestBed.inject(DeviceRegistrationsService), { isLocal: true });
    const stale = messaging.setDeviceNotificationsEnabled(true);
    activeUserId.set('user-2');
    await stale;
    await Promise.all([messaging.setDeviceNotificationsEnabled(true), messaging.setDeviceNotificationsEnabled(false)]);
    expect(upsert).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledExactlyOnceWith({ userId: 'user-2', deviceId: expect.any(String) });
    expect(messaging.deviceNotificationsEnabled()).toBe(false);
  });

  it('applies a denied browser permission to the matching local device when its profile loads', async () => {
    Object.assign(TestBed.inject(DeviceRegistrationsService), { isLocal: true });
    localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceId, 'device-1');
    vi.stubGlobal('Notification', { permission: 'denied' });
    messaging.refreshNotificationPermission();
    expect(upsert).not.toHaveBeenCalled();
    Object.assign(TestBed.inject(ACTIVE_PROFILE), {
      activeNotificationDevices: () => [{ deviceId: 'device-1', notificationsEnabled: true }]
    });
    messaging.initialize();
    TestBed.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(upsert).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1', deviceId: 'device-1', platform: 'web-browser', notificationsEnabled: false
    });
    expect(getToken).not.toHaveBeenCalled();
  });

  it('serializes local notification changes and undoes registration when the profile switches before completion', async () => {
    Object.assign(TestBed.inject(DeviceRegistrationsService), { isLocal: true });
    session.set(null);
    let finish!: () => void;
    upsert.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const pending = messaging.setDeviceNotificationsEnabled(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(upsert).toHaveBeenCalledWith({ userId: 'user-1', deviceId: expect.any(String), notificationsEnabled: true, platform: 'web-browser' });
    activeUserId.set('user-2');
    finish();
    await pending;
    expect(remove).toHaveBeenCalledWith({ userId: 'user-1', deviceId: upsert.mock.calls[0][0].deviceId });
    await messaging.requestAndRegisterForActiveUser();
    await messaging.setDeviceNotificationsEnabled(false);
    expect(remove).toHaveBeenLastCalledWith({ userId: 'user-2', deviceId: upsert.mock.calls[0][0].deviceId });
    expect(getToken).not.toHaveBeenCalled();
    expect(ensureFirebaseRuntime).not.toHaveBeenCalled();
  });

  it('registers a local standalone profile without needing an authenticated server session', async () => {
    Object.assign(TestBed.inject(DeviceRegistrationsService), { isLocal: true });
    session.set(null);
    localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceEnabled, 'true');
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const local = TestBed.runInInjectionContext(() => new FirebaseMessagingService());
    TestBed.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ platform: 'web-pwa', notificationsEnabled: true, userId: 'user-1' }));
    activeUserId.set('');
    await local.requestAndRegisterForActiveUser();
    expect(upsert).toHaveBeenCalledOnce();
    expect(getToken).not.toHaveBeenCalled();
  });

  it('coalesces repeated permission denials for the enabled device without prompting or loading Firebase', async () => {
    Object.assign(TestBed.inject(ACTIVE_PROFILE), {
      activeNotificationDevices: () => [{ deviceId: 'device-1', notificationsEnabled: true }]
    });
    retainRegistration();
    vi.stubGlobal('Notification', { permission: 'denied' });
    messaging.refreshNotificationPermission();
    messaging.refreshNotificationPermission();
    expect(upsert).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1', deviceId: 'device-1', platform: 'web-browser', firebaseToken: 'retained-token', notificationsEnabled: false
    });
    await vi.advanceTimersByTimeAsync(0);
    retainRegistration('other-user');
    messaging.refreshNotificationPermission();
    expect(upsert).toHaveBeenCalledOnce();
    expect(getToken).not.toHaveBeenCalled();
  });

  describe('native notification bridge', () => {
    const getMessagingToken = vi.fn();
    const getNotificationPermission = vi.fn();
    const requestNotificationPermission = vi.fn();

    function send(requestId: string, detail: Record<string, string>) {
      window.dispatchEvent(new CustomEvent('myscoutee-native-notification-result', { detail: { requestId, ...detail } }));
    }

    beforeEach(async () => {
      await vi.advanceTimersByTimeAsync(0);
      getMessagingToken.mockImplementation((id: string) => send(id, { token: ' native-token ' }));
      getNotificationPermission.mockImplementation((id: string) => send(id, { permission: 'granted' }));
      requestNotificationPermission.mockImplementation((id: string) => send(id, { permission: 'granted' }));
      vi.stubGlobal('navigator', { userAgent: 'MyScouteeMobile/Android' });
      vi.stubGlobal('MyScouteeNativeAuth', {
        getNotificationPermission, requestNotificationPermission, getMessagingToken, getPushProvider: () => 'firebase'
      });
    });

    it('does not obtain a device token before the native permission decision', async () => {
      const native = TestBed.runInInjectionContext(() => new FirebaseMessagingService());
      expect(await native['registerNativeActiveDevice']()).toBe(false);
      expect(getMessagingToken).not.toHaveBeenCalled();
      expect(requestNotificationPermission).not.toHaveBeenCalled();
    });

    it('does not attempt to open a native permission prompt without a hosting window', async () => {
      const browser = window;
      vi.stubGlobal('window', undefined);
      try {
        expect(messaging.notificationsConfigured).toBe(false);
        expect(await messaging.requestEntryPermission()).toBeNull();
        expect(requestNotificationPermission).not.toHaveBeenCalled();
        expect(getMessagingToken).not.toHaveBeenCalled();
      } finally {
        vi.stubGlobal('window', browser);
      }
    });

    it('leaves permission unknown without prompting when an older native bridge lacks a permission reader', async () => {
      vi.stubGlobal('MyScouteeNativeAuth', { requestNotificationPermission, getMessagingToken });
      messaging.refreshNotificationPermission();
      await vi.advanceTimersByTimeAsync(0);
      expect(messaging.notificationsConfigured).toBe(true);
      expect(messaging.notificationPermission()).toBeNull();
      expect(requestNotificationPermission).not.toHaveBeenCalled();
      expect(getMessagingToken).not.toHaveBeenCalled();
      expect(await messaging.requestEntryPermission()).toBe('granted');
      expect(requestNotificationPermission).toHaveBeenCalledOnce();
    });

    it('does not treat a native reply without a permission value as an approval', async () => {
      getNotificationPermission.mockImplementationOnce((id: string) => send(id, {}));
      requestNotificationPermission.mockImplementationOnce((id: string) => send(id, {}));
      messaging.refreshNotificationPermission();
      await vi.advanceTimersByTimeAsync(0);
      expect(messaging.notificationPermission()).toBeNull();
      expect(await messaging.requestEntryPermission()).toBeNull();
      expect(messaging.entryPermissionPending).toBe(true);
      expect(getMessagingToken).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
    });

    it('restores enabled native push only after a profile is available, without loading the web SDK', async () => {
      localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceEnabled, 'true');
      activeUserId.set('');
      const native = TestBed.runInInjectionContext(() => new FirebaseMessagingService());
      native.initialize();
      await vi.advanceTimersByTimeAsync(0);
      TestBed.tick();
      await native.requestAndRegisterForActiveUser();
      expect(getMessagingToken).not.toHaveBeenCalled();
      activeUserId.set('member');
      TestBed.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(upsert).toHaveBeenCalledExactlyOnceWith({
        userId: 'member', platform: 'android-native', deviceId: expect.any(String),
        notificationsEnabled: true, firebaseToken: 'native-token'
      });
      expect(ensureFirebaseRuntime).not.toHaveBeenCalled();
      expect(requestNotificationPermission).not.toHaveBeenCalled();
      expect(getToken).not.toHaveBeenCalled();
    });

    it('receives a token renewal while alive, then removes the native event listener when destroyed', async () => {
      localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceEnabled, 'true');
      const native = TestBed.runInInjectionContext(() => new FirebaseMessagingService());
      await vi.advanceTimersByTimeAsync(0);
      expect(native.notificationPermission()).toBe('granted');
      window.dispatchEvent(new Event('myscoutee-native-token-changed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(upsert).toHaveBeenCalledExactlyOnceWith({
        deviceId: expect.any(String), userId: 'user-1', platform: 'android-native', firebaseToken: 'native-token', notificationsEnabled: true
      });
      expect(requestNotificationPermission).not.toHaveBeenCalled();
      expect(getToken).not.toHaveBeenCalled();
      TestBed.resetTestingModule();
      window.dispatchEvent(new Event('myscoutee-native-token-changed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(getMessagingToken).toHaveBeenCalledOnce();
    });

    it('ignores a foreign reply, then applies explicit permission and does not prompt again in the background', async () => {
      getNotificationPermission.mockImplementation((id: string) => send(id, { permission: 'default' }));
      requestNotificationPermission.mockImplementation((id: string) => {
        send('other', { permission: 'granted' });
        send(id, { permission: 'denied' });
      });
      messaging.refreshNotificationPermission();
      await vi.advanceTimersByTimeAsync(0);
      expect(messaging.notificationPermission()).toBe('default');
      expect(await messaging.requestEntryPermission()).toBe('denied');
      expect(messaging.notificationPermission()).toBe('denied');
      await messaging.requestAndRegisterForActiveUser();
      expect(requestNotificationPermission).toHaveBeenCalledOnce();
      expect(getMessagingToken).not.toHaveBeenCalled();
    });

    it('cleans up permission callbacks after a bridge exception, an error response or no reply', async () => {
      requestNotificationPermission.mockImplementationOnce(() => { throw new Error('Bridge exception'); })
        .mockImplementationOnce((id: string) => send(id, { error: 'Unavailable' }))
        .mockImplementationOnce(() => undefined);
      const removeListener = vi.spyOn(window, 'removeEventListener');
      expect(await messaging.requestEntryPermission()).toBeNull();
      expect(await messaging.requestEntryPermission()).toBeNull();
      const pending = messaging.requestEntryPermission();
      await vi.advanceTimersByTimeAsync(30000);
      expect(await pending).toBeNull();
      expect(removeListener.mock.calls.filter(([event]) => event === 'myscoutee-native-notification-result')).toHaveLength(3);
      expect(upsert).not.toHaveBeenCalled();
    });

    it.each(['missing', 'blank'])('rolls back a native opt-in on a %s token and accepts a retry without deleting a previous owner', async result => {
      retainRegistration('previous-owner');
      getMessagingToken.mockImplementationOnce((id: string) => send(id, result === 'missing' ? {} : {token: ' '}));
      await expect(messaging.setDeviceNotificationsEnabled(true)).rejects.toThrow('entry.permissions.notifications.failed');
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceEnabled)).toBe('false');
      expect(upsert).not.toHaveBeenCalled();
      await messaging.setDeviceNotificationsEnabled(true);
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('native-token');
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingUserId)).toBe('user-1');
      expect(remove).not.toHaveBeenCalled();
    });

    it('ignores a late token for an inactive profile and revokes an in-flight upsert if permission is withdrawn', async () => {
      let tokenId = '';
      getMessagingToken.mockImplementationOnce((id: string) => { tokenId = id; });
      const first = messaging.setDeviceNotificationsEnabled(true);
      expect(tokenId).toBeTruthy();
      activeUserId.set('replacement');
      send(tokenId, { token: 'first-token' });
      await expect(first).rejects.toThrow('entry.permissions.notifications.failed');
      expect(upsert).not.toHaveBeenCalled();
      let finish!: () => void;
      upsert.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
      const second = messaging.setDeviceNotificationsEnabled(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(upsert).toHaveBeenCalledOnce();
      getNotificationPermission.mockImplementationOnce((id: string) => send(id, { permission: 'denied' }));
      messaging.refreshNotificationPermission();
      await vi.advanceTimersByTimeAsync(0);
      finish();
      await expect(second).rejects.toThrow('entry.permissions.notifications.failed');
      expect(remove).toHaveBeenCalledWith(expect.objectContaining({ userId: 'replacement', firebaseToken: 'native-token' }));
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBeNull();
    });
  });

  it('keeps an opted-out local browser off through profile changes despite granted OS permission', async () => {
    Object.assign(TestBed.inject(DeviceRegistrationsService), { isLocal: true });
    messaging.initialize();
    TestBed.tick();
    activeUserId.set('user-2');
    TestBed.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(messaging.notificationPermission()).toBe('granted');
    expect(messaging.deviceNotificationsEnabled()).toBe(false);
    expect(upsert).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    await messaging.setDeviceNotificationsEnabled(true);
    expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: 'user-2', notificationsEnabled: true }));
    expect(getToken).not.toHaveBeenCalled();
  });

  it('can retry a local background registration after a storage error without allocating another device', async () => {
    Object.assign(TestBed.inject(DeviceRegistrationsService), { isLocal: true });
    localStorage.setItem(APP_STORAGE_KEYS.messagingDeviceEnabled, 'true');
    upsert.mockRejectedValueOnce(new Error('Local database unavailable'));
    const local = TestBed.runInInjectionContext(() => new FirebaseMessagingService());
    TestBed.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(upsert).toHaveBeenCalledOnce();
    expect(local.deviceNotificationsEnabled()).toBe(true);
    await local.requestAndRegisterForActiveUser();
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1][0]).toEqual(upsert.mock.calls[0][0]);
    expect(ensureFirebaseRuntime).not.toHaveBeenCalled();
  });

  it('saves a browser device ID and reuses it on renewal in browsers without randomUUID', async () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    await messaging.setDeviceNotificationsEnabled(true);
    const id = localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceId);
    expect(id).toMatch(/^web-\d+-[a-f0-9-]+$/);
    vi.mocked(getToken).mockResolvedValueOnce('new-token');
    await messaging.requestAndRegisterForActiveUser();
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({ deviceId: id, firebaseToken: 'push-token' }));
    expect(upsert).toHaveBeenNthCalledWith(2, expect.objectContaining({ deviceId: id, firebaseToken: 'new-token' }));
  });

  it('does not coalesce pending device removals across two signed-in owners sharing the browser token', async () => {
    retainRegistration();
    let finish!: () => void;
    remove.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const first = messaging.setDeviceNotificationsEnabled(false);
    activeUserId.set('user-2');
    retainRegistration('user-2');
    await messaging.setDeviceNotificationsEnabled(false);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenNthCalledWith(1, expect.objectContaining({ userId: 'user-1', firebaseToken: 'retained-token' }));
    expect(remove).toHaveBeenNthCalledWith(2, expect.objectContaining({ userId: 'user-2', firebaseToken: 'retained-token' }));
    retainRegistration('user-2');
    finish();
    await first;
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingUserId)).toBe('user-2');
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('retained-token');
  });

  it('shares a failed deletion between permission cleanup and explicit opt-out but reports only the explicit failure', async () => {
    retainRegistration();
    vi.stubGlobal('Notification', { permission: 'default' });
    await messaging.setDeviceNotificationsEnabled(true);
    vi.stubGlobal('Notification', { permission: 'denied' });
    let fail!: (error: Error) => void;
    remove.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    const background = messaging.requestAndRegisterForActiveUser();
    const explicit = messaging.setDeviceNotificationsEnabled(false);
    expect(remove).toHaveBeenCalledOnce();
    fail(new Error('Offline'));
    await Promise.all([
      expect(background).resolves.toBeUndefined(),
      expect(explicit).rejects.toThrow('entry.permissions.notifications.failed')
    ]);
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceEnabled)).toBe('true');
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('retained-token');
    await messaging.setDeviceNotificationsEnabled(false);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBeNull();
  });

  it('permits a fresh SDK load after a network failure loading the push module', async () => {
    const sdk = await import('firebase/messaging');
    const failingModule = vi.fn(() => { throw new Error('Failed to fetch messaging module'); });
    vi.doMock('firebase/messaging', failingModule);
    try {
      await expect(messaging.createBrowserReadinessLease(configuration)).rejects.toThrow('operator.configuration.test.failed');
      expect(failingModule).toHaveBeenCalledOnce();
      expect(initializeApp).not.toHaveBeenCalled();
    } finally {
      vi.doMock('firebase/messaging', () => sdk);
    }
    const lease = await messaging.createBrowserReadinessLease(configuration);
    expect(lease.proof.token).toBe('push-token');
    await lease.release();
    expect(deleteApp).toHaveBeenCalledOnce();
  });

  it('can construct and initialize the HTTP service without a window without starting push', async () => {
    const browser = window;
    vi.stubGlobal('window', undefined);
    try {
      const service = TestBed.runInInjectionContext(() => new FirebaseMessagingService());
      service.initialize();
      await service.requestAndRegisterForActiveUser(true);
    } finally {
      vi.stubGlobal('window', browser);
    }
    expect(ensureFirebaseRuntime).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});
