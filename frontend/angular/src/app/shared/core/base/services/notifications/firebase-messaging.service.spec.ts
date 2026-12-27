import { APP_STORAGE_KEYS } from '@common/app/shared/core/common/storage-scope';
import { TestBed } from '@angular/core/testing';
import { FirebaseMessagingService } from '@common/app/shared/core/base/services/notifications/firebase-messaging.service';
import { AppLocationService } from '@common/app/shared/core/base/services/accounts/app-location.service';
import { AppSetupStore } from '@common/app/shared/ui/context/stores/app/app-setup.store';
import { PwaService } from '@common/app/shared/core/base/services/platform/pwa.service';
import { AppSetupPopupComponent } from '../../../../ui/components/app-setup-popup/app-setup-popup.component';
import { messagingFixture, retainRegistration } from '@common/app/shared/core/base/services/notifications/firebase-messaging.fixture';

describe('Notification and location controls in the setup popup', () => {
  const {
    getToken, activeRuntime, activeUserId, initializeDeployment, locationMissing, messagingConfigured, remove, session, upsert
  } = messagingFixture();
  let setup: AppSetupStore;

  beforeEach(() => { setup = TestBed.inject(AppSetupStore); });

  it.each(['granted', 'prompt'] as const)('opens immediately while the initial %s location permission loads', async state => {
    setup.close();
    let resolvePermission!: (permission: PermissionStatus) => void;
    vi.mocked(navigator.permissions.query).mockReturnValue(new Promise(resolve => resolvePermission = resolve));
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    setup.open();
    fixture.detectChanges();
    expect(setup.isOpen()).toBe(true);
    expect(fixture.nativeElement.querySelector('app-popup')).not.toBeNull();
    const pendingLocation = fixture.nativeElement.querySelector('button[aria-label="app.setup.location"]') as HTMLButtonElement;
    expect(pendingLocation.disabled).toBe(true);
    expect(pendingLocation.classList.contains('app-menu__button-row-item--progress-loading')).toBe(false);
    expect(setup.allowDisabled()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(setup.notificationConfigurationPending()).toBe(false);
    expect(setup.allowDisabled()).toBe(true);
    resolvePermission({ state } as PermissionStatus);
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button[aria-label="app.setup.location"]');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.disabled).toBe(false);
    expect(button.classList.contains('app-menu__button-row-item--progress-loading')).toBe(false);
    expect(TestBed.inject(AppLocationService).requestCurrentCoordinates).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('keeps setup visible and closeable while configuration loads independently of location', async () => {
    setup.close();
    let resolveConfiguration!: () => void;
    initializeDeployment.mockReturnValueOnce(new Promise<void>(resolve => resolveConfiguration = resolve));
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    setup.open();
    fixture.detectChanges();
    expect(setup.isOpen()).toBe(true);
    expect(fixture.nativeElement.querySelector('app-popup')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(setup.notificationConfigurationPending()).toBe(true);
    expect(fixture.nativeElement.querySelector('button[aria-label="app.setup.location"]').disabled).toBe(false);
    expect(fixture.nativeElement.querySelector('button[aria-label="app.setup.notifications"]').disabled).toBe(true);
    expect(setup.allowDisabled()).toBe(true);
    fixture.nativeElement.querySelector('.ui-popup__close').click();
    expect(setup.isOpen()).toBe(false);
    resolveConfiguration();
    await vi.advanceTimersByTimeAsync(0);
    expect(setup.isOpen()).toBe(false);
    fixture.destroy();
  });

  it('allows installation and help before permission checks finish', () => {
    setup.close();
    vi.mocked(navigator.permissions.query).mockReturnValue(new Promise(() => undefined));
    const promptInstall = vi.fn().mockResolvedValue(undefined);
    Object.assign(TestBed.inject(PwaService), {
      installAvailable: () => true, installBusy: () => false, promptInstall
    });
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    setup.open();
    fixture.detectChanges();
    const install = fixture.nativeElement.querySelector('.app-setup-install button') as HTMLButtonElement;
    expect(install.disabled).toBe(false);
    install.click();
    expect(promptInstall).toHaveBeenCalledOnce();
    fixture.nativeElement.querySelector('button[aria-label="app.setup.help.title"]').click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.ui-popup')).toHaveLength(2);
    fixture.destroy();
  });

  it('saves directly from the notification toggle and shows success on that control', async () => {
    vi.mocked(getToken).mockResolvedValue('saved-token');
    setup.notificationsSelected.set(false);
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button[aria-label="app.setup.notifications"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceEnabled)).toBe('true');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.classList.contains('app-menu__button-row-item--progress-success')).toBe(true);
    expect(fixture.nativeElement.querySelector('app-popup')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    fixture.detectChanges();
    expect(setup.saveSucceeded()).toBe(false);
    expect(button.classList.contains('app-menu__button-row-item--progress-success')).toBe(false);
    fixture.destroy();
  });

  it('disables and clears the notification toggle without a Messaging credential even when VAPID exists', async () => {
    messagingConfigured.set(false);
    setup.close();
    setup.open();
    await vi.advanceTimersByTimeAsync(0);
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    fixture.detectChanges();
    const button = [...fixture.nativeElement.querySelectorAll('button')]
      .find((b: any) => b.textContent.includes('app.setup.notifications')) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(activeRuntime()?.config.vapidKey).toBe('test-vapid');
    button.click();
    expect(setup.notificationsSelected()).toBe(false);
    expect(getToken).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('requests missing member location from the avatar permission popup and waits for its save', async () => {
    locationMissing.set(true);
    setup.notificationsSelected.set(false);
    const permission = { state: 'prompt', onchange: null as (() => void) | null };
    vi.mocked(navigator.permissions.query).mockResolvedValue(permission as PermissionStatus);
    await setup.refreshPermissions();
    setup.locationSelected.set(false);
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    fixture.detectChanges();
    expect(fixture.componentInstance.toggles().find(item => item.id === 'location')?.disabled).toBe(false);
    const location = TestBed.inject(AppLocationService);
    let resolveCoordinates!: (value: { latitude: number; longitude: number }) => void;
    let resolveSave!: (value: boolean) => void;
    vi.mocked(location.requestCurrentCoordinates).mockReturnValue(new Promise(resolve => resolveCoordinates = resolve));
    vi.mocked(location.saveCurrentCoordinates).mockReturnValue(new Promise(resolve => resolveSave = resolve));
    fixture.componentInstance.toggle({ id: 'location' } as any);
    expect(location.requestCurrentCoordinates).toHaveBeenCalledOnce();
    expect(setup.busy()).toBe(false);
    permission.state = 'granted';
    permission.onchange?.();
    expect(setup.busy()).toBe(true);
    resolveCoordinates({ latitude: 47, longitude: 19 });
    await vi.advanceTimersByTimeAsync(0);
    expect(location.saveCurrentCoordinates).toHaveBeenCalledWith({ latitude: 47, longitude: 19 });
    expect(setup.saveSucceeded()).toBe(false);
    resolveSave(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(setup.saveSucceeded()).toBe(true);
    expect(location.requestCurrentCoordinates).toHaveBeenCalledOnce();
    fixture.destroy();
  });

  it('asks for native permission in the click gesture and waits before registering', async () => {
    let decide!: (permission: NotificationPermission) => void;
    const requestPermission = vi.fn(() => new Promise<NotificationPermission>(resolve => { decide = resolve; }));
    const notification = { permission: 'default', requestPermission };
    vi.stubGlobal('Notification', notification);
    vi.mocked(getToken).mockResolvedValue('new-token');
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    fixture.detectChanges();
    const saving = setup.allow('notifications');
    expect(requestPermission).toHaveBeenCalledOnce();
    expect(getToken).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(setup.nativePending()).toBe(true);
    expect(getToken).not.toHaveBeenCalled();
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button[aria-label="app.setup.notifications"]') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.classList.contains('app-menu__button-row-item--progress-loading')).toBe(true);
    expect(button.querySelector('app-indicator')).not.toBeNull();
    expect(setup.busy()).toBe(false);
    await setup.allow();
    expect(requestPermission).toHaveBeenCalledOnce();
    notification.permission = 'granted';
    decide('granted');
    await saving;
    await vi.advanceTimersByTimeAsync(1);
    expect(upsert).toHaveBeenCalledOnce();
    expect(setup.isOpen()).toBe(true);
    fixture.destroy();
  });

  it('shows pending location immediately and starts the acquisition timer only at native grant', async () => {
    locationMissing.set(true);
    const permission = { state: 'prompt', onchange: null } as unknown as PermissionStatus;
    vi.mocked(navigator.permissions.query).mockResolvedValue(permission);
    await setup.refreshPermissions();
    let finish!: (coordinates: { latitude: number; longitude: number }) => void;
    vi.mocked(TestBed.inject(AppLocationService).requestCurrentCoordinates)
      .mockReturnValue(new Promise(resolve => { finish = resolve; }));
    setup.locationSelected.set(false);
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button[aria-label="app.setup.location"]') as HTMLButtonElement;
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(TestBed.inject(AppLocationService).requestCurrentCoordinates).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(true);
    expect(setup.nativePending()).toBe(true);
    expect(setup.busy()).toBe(false);
    expect(button.classList.contains('app-menu__button-row-item--progress-loading')).toBe(true);
    expect(button.querySelector('app-indicator')).not.toBeNull();
    expect(fixture.componentInstance.toggles().find(item => item.id === 'location')?.progress?.durationMs).toBeUndefined();
    Object.assign(permission, { state: 'granted' });
    permission.onchange?.call(permission, new Event('change'));
    fixture.detectChanges();
    expect(button.disabled).toBe(true);
    expect(button.classList.contains('app-menu__button-row-item--progress-loading')).toBe(true);
    expect(button.querySelector('app-indicator')).not.toBeNull();
    expect((button.querySelector('app-indicator') as HTMLElement).style.getPropertyValue('--app-indicator-duration')).toBe('10000ms');
    finish({ latitude: 47, longitude: 19 });
    await vi.advanceTimersByTimeAsync(0);
    expect(setup.saveSucceeded()).toBe(true);
    expect(TestBed.inject(AppLocationService).saveCurrentCoordinates).toHaveBeenCalledWith({ latitude: 47, longitude: 19 });
    expect(getToken).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('lets a signed-out visitor enable already-permitted location directly from its control', async () => {
    activeUserId.set('');
    setup.locationSelected.set(false);
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button[aria-label="app.setup.location"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(setup.error()).toBe('');
    expect(setup.saveSucceeded()).toBe(true);
    expect(TestBed.inject(AppLocationService).setTrackingEnabled).toHaveBeenCalledWith(true);
    expect(TestBed.inject(AppLocationService).requestCurrentCoordinates).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it.each(['denied', 'default'] as const)('retains the ON draft after %s and retries through OFF/ON control clicks', async decision => {
    const notification = { permission: 'default', requestPermission: vi.fn().mockImplementation(async () => {
      notification.permission = decision;
      return decision;
    }) };
    vi.stubGlobal('Notification', notification);
    setup.close();
    setup.open();
    await vi.advanceTimersByTimeAsync(0);
    const fixture = TestBed.createComponent(AppSetupPopupComponent);
    fixture.detectChanges();
    const toggle = () => fixture.nativeElement.querySelector('button[aria-label="app.setup.notifications"]') as HTMLButtonElement;
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    const request = vi.spyOn(TestBed.inject(FirebaseMessagingService), 'requestEntryPermission');
    for (let attempt = 1; attempt <= 2; attempt++) {
      toggle().click();
      await vi.advanceTimersByTimeAsync(0);
      await setup.refreshPermissions();
      await vi.advanceTimersByTimeAsync(0);
      fixture.detectChanges();
      expect(toggle().getAttribute('aria-pressed')).toBe('true');
      expect(request).toHaveBeenCalledTimes(attempt);
      expect(notification.requestPermission).toHaveBeenCalledTimes(attempt);
      expect(setup.isOpen()).toBe(true);
      if (attempt === 1) {
        toggle().click();
        await vi.advanceTimersByTimeAsync(0);
        fixture.detectChanges();
        expect(toggle().getAttribute('aria-pressed')).toBe('false');
        expect(request).toHaveBeenCalledTimes(attempt);
      }
    }
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceEnabled)).toBe('false');
    expect(upsert).not.toHaveBeenCalled();
    fixture.destroy();
  });

  describe('cached registration identity', () => {
    it('saves the signed-out landing toggle and keeps the pending server registration', async () => {
      retainRegistration();
      session.set(null);
      const messaging = TestBed.inject(FirebaseMessagingService);
      await messaging.setDeviceNotificationsEnabled(true);
      setup.close();
      setup.open();
      await vi.advanceTimersByTimeAsync(0);
      const fixture = TestBed.createComponent(AppSetupPopupComponent);
      fixture.detectChanges();
      const button = fixture.nativeElement.querySelector('button[aria-label="app.setup.notifications"]') as HTMLButtonElement;
      expect(button.getAttribute('aria-pressed')).toBe('true');
      button.click();
      await vi.advanceTimersByTimeAsync(0);
      fixture.detectChanges();
      expect(setup.error()).toBe('');
      expect(setup.saveSucceeded()).toBe(true);
      expect(button.getAttribute('aria-pressed')).toBe('false');
      expect(remove).not.toHaveBeenCalled();
      expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('retained-token');
      setup.close();
      setup.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(setup.notificationsSelected()).toBe(false);
      fixture.destroy();
    });
  });
});
