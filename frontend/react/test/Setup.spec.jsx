import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@platform/testing';
import { signal, useSignal } from '../src/runtime/reactive.js';
import { Router } from '../src/runtime/router.js';
import Workspace from '../src/Workspace.jsx';
import { APP_STORAGE_KEYS } from '@shared/core/common/storage-scope';
import { AppLocationService } from '@shared/core/base/services/accounts/app-location.service';
import { PrivacyPolicyService } from '@shared/core/base/services/help/privacy-policy.service';
import { ExplanationGuideService } from '@shared/core/base/services/help/explanation-guide.service';
import { messagingFixture, retainRegistration } from '@shared/core/base/services/notifications/firebase-messaging.fixture';
import { AppSetupStore } from '@shared/ui/context/stores/app/app-setup.store';
import { UserProfileStore } from '@shared/ui/context/stores/profile/user-profile.store';
import { NotificationCenterStore } from '@shared/ui/context/stores/notification/notification-center.store';

function Member({ services }) {
  const route = useSignal(services.router.route);
  return <Workspace path="/home" route={route} options={{}} services={services} t={key => key}/>;
}

describe('Member setup in the React workspace', () => {
  const {
    getToken, activeRuntime, initializeDeployment, locationMissing, messagingConfigured, remove, session, upsert
  } = messagingFixture({ prepareDraft: false });
  let root, host, setup, location, router;

  const panel = () => document.querySelector('[data-guide-surface="landing.setup"]');
  const field = name => panel().querySelector('[data-guide-field="' + name + '"]');
  const notifications = () => field('notifications').querySelector('input');
  const tracking = () => field('location').querySelector('input');
  const status = () => panel().querySelector('[role="status"]')?.textContent;
  const error = () => panel().querySelector('[role="alert"]')?.textContent;
  const advance = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const click = node => act(async () => {
    node.click();
    await vi.advanceTimersByTimeAsync(0);
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    history.replaceState(null, '', '/home?page=setup');
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    setup = TestBed.inject(AppSetupStore);
    location = TestBed.inject(AppLocationService);
    router = TestBed.inject(Router);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    history.replaceState(null, '', '/');
  });

  async function render({ profileLoaded = true } = {}) {
    const profiles = TestBed.inject(UserProfileStore);
    const member = { id: profiles.activeUserId(), name: 'Member', initials: 'M' };
    profiles.activeUserProfile = signal(profileLoaded ? member : null);
    const services = {
      router, profiles, setup,
      guide: TestBed.inject(ExplanationGuideService),
      notificationCenter: TestBed.inject(NotificationCenterStore),
      users: { realtimePollIntervalMs: () => 60_000, pollUserRealtimeSnapshot: async () => null },
      calls: { open: signal(false) },
      runtime: { isOnline: signal(true) },
      privacy: TestBed.inject(PrivacyPolicyService)
    };
    await act(async () => root.render(<Member services={services}/>));
    await advance();
    return { member, profiles, privacy: services.privacy };
  }

  it.each([false, true])('keeps browser instructions and the open action visible when detection returns %s', async supported => {
    setup.pwa.externalBrowserAvailable = supported;
    setup.pwa.openInBrowser = vi.fn();
    setup.pwa.promptInstall = vi.fn();
    await render();
    expect(panel().textContent).toContain('app.setup.open.browser.help');
    const browser = [...panel().querySelectorAll('button')].find(button => button.textContent === 'app.setup.open.browser');
    await click(browser);
    expect(setup.pwa.openInBrowser).toHaveBeenCalledOnce();
    expect(field('install').disabled).toBe(true);
    await click(field('install'));
    expect(setup.pwa.promptInstall).not.toHaveBeenCalled();
    expect(location.requestCurrentCoordinates).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it('prevents a second installation offer while the first is pending or already accepted', async () => {
    setup.pwa.promptInstall = vi.fn();
    setup.pwa.installAvailable.set(true);
    await render();
    await click(field('install'));
    expect(setup.pwa.promptInstall).toHaveBeenCalledOnce();
    await act(async () => setup.pwa.installActionPending.set(true));
    expect(field('install').disabled).toBe(true);
    await click(field('install'));
    await act(async () => {
      setup.pwa.installed.set(true);
      setup.pwa.installActionPending.set(false);
    });
    expect(field('install').disabled).toBe(true);
    expect(field('install').textContent).toContain('done');
    await click(field('install'));
    expect(setup.pwa.promptInstall).toHaveBeenCalledOnce();
  });

  it.each([false, true])('closes only the help layer and shows installation guidance only in browsers (native=%s)', async native => {
    setup.pwa.nativeContainer = native;
    await render();
    const settings = panel();
    expect(Boolean(field('install'))).toBe(!native);
    expect(settings.textContent.includes('app.setup.open.browser.help')).toBe(!native);
    await click(field('help'));
    const help = settings.querySelector('[role="dialog"]');
    for (const topic of ['location', 'notifications', 'blocked', 'android', 'ios']) {
      expect(help.textContent).toContain('app.setup.help.' + topic + '.title');
      expect(help.textContent).toContain('app.setup.help.' + topic + '.text');
    }
    if (native) expect(help.textContent).not.toContain('app.setup.help.install.text');
    else expect(help.textContent).toContain('app.setup.help.install.text');
    await click(help.querySelector('.ui-popup__close'));
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(panel()).toBe(settings);
    expect(setup.isOpen()).toBe(true);
    expect(location.requestCurrentCoordinates).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it('reflects privacy revision changes and disables the policy action during a save', async () => {
    const { privacy } = await render();
    const publish = version => act(async () => {
      const activeRevision = { id: 'privacy', version, title: 'Privacy', sections: [] };
      privacy.applyState({ activeRevision, revisions: [activeRevision], availableLanguages: [], guideFields: [], auditTrail: [] });
    });
    await publish(2);
    expect(field('privacy').textContent).toContain('v2');
    await publish(3);
    expect(field('privacy').textContent).toContain('v3');
    const write = Promise.withResolvers();
    getToken.mockResolvedValue('new-token');
    upsert.mockReturnValueOnce(write.promise);
    await click(notifications());
    expect(field('privacy').disabled).toBe(true);
    await click(field('privacy'));
    expect(router.url).toBe('/home?page=setup');
    await act(async () => write.resolve());
    expect(field('privacy').disabled).toBe(false);
  });

  it.each(['demo', 'authenticated'])('does not open setup because an installation offer appears during %s profile loading', async kind => {
    if (kind === 'demo') session.set({ kind, userId: 'user-1' });
    await router.navigateByUrl('/home', { replaceUrl: true });
    const { member, profiles } = await render({ profileLoaded: false });
    await act(async () => setup.pwa.installPromptVisible.set(true));
    expect(panel()).toBeNull();
    await act(async () => profiles.activeUserProfile.set(member));
    expect(panel()).toBeNull();
    expect(setup.isOpen()).toBe(false);
    await act(async () => router.navigateByUrl('/home?page=setup'));
    expect(setup.isOpen()).toBe(true);
    expect(panel()).not.toBeNull();
  });

  it('does not start permission requests for a signed-out browser with a pending install offer', async () => {
    session.set(null);
    setup.pwa.installPromptVisible.set(true);
    await render({ profileLoaded: false });
    expect(panel()).toBeNull();
    expect(setup.isOpen()).toBe(false);
    expect(initializeDeployment).not.toHaveBeenCalled();
    expect(location.requestCurrentCoordinates).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it.each(['granted', 'prompt'])('opens while the initial %s geolocation decision is pending', async state => {
    const permission = Promise.withResolvers();
    navigator.permissions.query.mockReturnValueOnce(permission.promise);
    await render();
    expect(tracking().disabled).toBe(true);
    expect(notifications().disabled).toBe(false);
    expect(setup.allowDisabled()).toBe(true);
    await act(async () => permission.resolve({ state }));
    expect(tracking().disabled).toBe(false);
    expect(tracking().checked).toBe(true);
    expect(location.requestCurrentCoordinates).not.toHaveBeenCalled();
  });

  it('lets the member close setup without waiting for the messaging configuration', async () => {
    const config = Promise.withResolvers();
    initializeDeployment.mockReturnValueOnce(config.promise);
    await render();
    expect(tracking().disabled).toBe(false);
    expect(notifications().disabled).toBe(true);
    await click(panel().closest('[role="dialog"]').querySelector('.ui-popup__close'));
    expect(router.url).toBe('/home');
    expect(setup.isOpen()).toBe(false);
    await act(async () => config.resolve());
    expect(panel()).toBeNull();
  });

  it('allows installation and help while geolocation is still pending', async () => {
    navigator.permissions.query.mockReturnValueOnce(new Promise(() => {}));
    setup.pwa.installAvailable.set(true);
    setup.pwa.promptInstall = vi.fn();
    await render();
    expect(field('install').disabled).toBe(false);
    await click(field('install'));
    expect(setup.pwa.promptInstall).toHaveBeenCalledOnce();
    await click(field('help'));
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    expect(document.body.textContent).toContain('app.setup.help.notifications.text');
    expect(location.requestCurrentCoordinates).not.toHaveBeenCalled();
  });

  it('reports one second of success only after the server acknowledges the notification switch', async () => {
    const write = Promise.withResolvers();
    upsert.mockReturnValueOnce(write.promise);
    getToken.mockResolvedValue('new-token');
    await render();
    expect(notifications().checked).toBe(false);
    await click(notifications());
    expect(notifications().disabled).toBe(true);
    expect(status()).toBeUndefined();
    expect(upsert).toHaveBeenCalledOnce();
    await act(async () => write.resolve());
    expect(notifications().checked).toBe(true);
    expect(status()).toBe('done');
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('new-token');
    await advance(999);
    expect(status()).toBe('done');
    await advance(1);
    expect(status()).toBeUndefined();
    expect(setup.isOpen()).toBe(true);
  });

  it('keeps notifications unavailable when only the browser VAPID key is configured', async () => {
    messagingConfigured.set(false);
    await render();
    expect(activeRuntime().config.vapidKey).toBe('test-vapid');
    expect(notifications().disabled).toBe(true);
    await click(notifications());
    expect(notifications().checked).toBe(false);
    expect(getToken).not.toHaveBeenCalled();
  });

  it('updates the unchecked notification control when deployment credentials change while setup is open', async () => {
    await render();
    expect(notifications().checked).toBe(false);
    expect(notifications().disabled).toBe(false);
    await act(async () => messagingConfigured.set(false));
    expect(notifications().disabled).toBe(true);
    await act(async () => messagingConfigured.set(true));
    expect(notifications().disabled).toBe(false);
    expect(getToken).not.toHaveBeenCalled();
  });

  it('saves missing member coordinates before confirming success', async () => {
    locationMissing.set(true);
    const coordinates = Promise.withResolvers();
    const write = Promise.withResolvers();
    location.requestCurrentCoordinates.mockReturnValueOnce(coordinates.promise);
    location.saveCurrentCoordinates.mockReturnValueOnce(write.promise);
    await render();
    expect(tracking().checked).toBe(false);
    await click(tracking());
    expect(location.requestCurrentCoordinates).toHaveBeenCalledOnce();
    const point = { latitude: 47, longitude: 19 };
    await act(async () => coordinates.resolve(point));
    expect(location.saveCurrentCoordinates).toHaveBeenCalledWith(point);
    expect(status()).toBeUndefined();
    expect(tracking().disabled).toBe(true);
    await act(async () => write.resolve(true));
    expect(status()).toBe('done');
    expect(tracking().disabled).toBe(false);
    expect(getToken).not.toHaveBeenCalled();
  });

  it('requests notification permission in the click and defers token acquisition until grant', async () => {
    const decision = Promise.withResolvers();
    const requestPermission = vi.fn(() => decision.promise);
    vi.stubGlobal('Notification', { permission: 'default', requestPermission });
    getToken.mockResolvedValue('approved');
    await render();
    await act(async () => {
      notifications().click();
      expect(requestPermission).toHaveBeenCalledOnce();
    });
    await advance(10_000);
    expect(notifications().disabled).toBe(true);
    expect(setup.nativePending()).toBe(true);
    expect(getToken).not.toHaveBeenCalled();
    Notification.permission = 'granted';
    await act(async () => decision.resolve('granted'));
    await advance();
    expect(upsert).toHaveBeenCalledOnce();
    expect(notifications().disabled).toBe(false);
    expect(notifications().checked).toBe(true);
  });

  it('starts the location timeout only after native permission and ignores late coordinates', async () => {
    locationMissing.set(true);
    const permission = { state: 'prompt', onchange: null };
    navigator.permissions.query.mockResolvedValueOnce(permission);
    const coordinates = Promise.withResolvers();
    location.requestCurrentCoordinates.mockImplementationOnce(signal => {
      signal.addEventListener('abort', () => coordinates.resolve(null), { once: true });
      return coordinates.promise;
    });
    await render();
    await click(tracking());
    await advance(10_001);
    expect(tracking().disabled).toBe(true);
    expect(setup.nativePending()).toBe(true);
    expect(setup.busy()).toBe(false);
    permission.state = 'granted';
    await act(async () => permission.onchange());
    expect(setup.busy()).toBe(true);
    await advance(10_001);
    expect(tracking().disabled).toBe(false);
    expect(error()).toBe('entry.permissions.location.unavailable');
    await act(async () => coordinates.resolve({ latitude: 47, longitude: 19 }));
    expect(location.saveCurrentCoordinates).not.toHaveBeenCalled();
    expect(status()).toBeUndefined();
  });

  it('disables and restores already permitted location without requesting new coordinates', async () => {
    await render();
    await click(tracking());
    expect(location.setTrackingEnabled).toHaveBeenCalledWith(false);
    await click(tracking());
    expect(location.setTrackingEnabled).toHaveBeenLastCalledWith(true);
    expect(location.requestCurrentCoordinates).not.toHaveBeenCalled();
    expect(status()).toBe('done');
  });

  it.each(['default', 'denied'])('preserves an ON draft after %s and permits retry through OFF and ON', async decision => {
    const notification = { permission: 'default', requestPermission: vi.fn(async () => {
      notification.permission = decision;
      return decision;
    }) };
    vi.stubGlobal('Notification', notification);
    await render();
    for (let attempt = 1; attempt <= 2; attempt++) {
      await click(notifications());
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(notification.requestPermission).toHaveBeenCalledTimes(attempt);
      expect(notifications().checked).toBe(true);
      expect(error()).toBe('entry.permissions.notifications.blocked');
      if (attempt === 1) {
        await click(notifications());
        expect(notifications().checked).toBe(false);
        expect(notification.requestPermission).toHaveBeenCalledOnce();
      }
    }
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingDeviceEnabled)).toBe('false');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('keeps the previous registration when the session expires before the user switches OFF', async () => {
    retainRegistration();
    session.set(null);
    await setup.messaging.setDeviceNotificationsEnabled(true);
    await render();
    expect(notifications().checked).toBe(true);
    await click(notifications());
    expect(notifications().checked).toBe(false);
    expect(status()).toBe('done');
    expect(remove).not.toHaveBeenCalled();
    expect(localStorage.getItem(APP_STORAGE_KEYS.messagingToken)).toBe('retained-token');
    await click(panel().closest('[role="dialog"]').querySelector('.ui-popup__close'));
    await act(async () => router.navigateByUrl('/home?page=setup'));
    expect(notifications().checked).toBe(false);
  });
});
