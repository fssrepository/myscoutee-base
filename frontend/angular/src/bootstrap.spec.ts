import { ApplicationRef, Component, inject, provideAppInitializer, provideZonelessChangeDetection } from '@angular/core';
import type { ApplicationConfig } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

@Component({ selector: 'test-bootstrap-root', template: '<h1>Workspace ready</h1>' })
class StartupRoot {}

class DemoSeed {
  ensureDemoSelectorReady = vi.fn(async (_mode: 'member') => {});
  ensureUserReady = vi.fn(async (_id: string, _mode: 'member') => {});
}

describe('Angular browser startup', () => {
  const resumeKey = 'myscoutee.bootstrap.resume-reload.v1';
  const deploymentKey = 'myscoutee.deployment-recovery.v1';
  const mark = vi.fn(), showFailure = vi.fn(), logError = vi.fn();
  let bootstrap: typeof import('./bootstrap').bootstrap;
  let application: typeof import('./application').application;
  let environment: typeof import('@common/environments/environment').environment;
  let host: HTMLElement;
  let appRef: ApplicationRef | undefined;

  // Bootstrap timestamps and adapter selection belong to a single browser page.
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    appRef = undefined;
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal('console', Object.assign(Object.create(console), { log: vi.fn(), error: logError }));
    vi.stubGlobal('__myscouteeWarmup', { showFailure });
    vi.stubGlobal('__myscouteeLandingDebug', { mark });
    application = (await import('./application')).application;
    environment = (await import('@common/environments/environment')).environment;
    environment.activitiesDataSource = 'local';
    bootstrap = (await import('./bootstrap')).bootstrap;
    host = document.createElement('test-bootstrap-root');
    document.body.append(host);
  });

  afterEach(() => {
    if (appRef && !appRef.destroyed) appRef.destroy();
    host.remove();
    document.documentElement.classList.remove('app-bootstrapped');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  });

  function loaders() {
    const seed = new DemoSeed();
    const config: ApplicationConfig = {
      providers: [
        provideZonelessChangeDetection(),
        { provide: DemoSeed, useValue: seed },
        provideAppInitializer(() => { appRef = inject(ApplicationRef); })
      ]
    };
    return {
      app: vi.fn(async () => StartupRoot),
      config: vi.fn(async () => config),
      demo: vi.fn(async () => DemoSeed),
      seed
    };
  }

  it('mounts the root, releases warmup and clears only the two recovery guards on success', async () => {
    const load = loaders();
    sessionStorage.setItem(resumeKey, 'stale');
    sessionStorage.setItem(deploymentKey, 'stale');
    sessionStorage.setItem('unrelated', 'keep');
    const removeWindow = vi.spyOn(window, 'removeEventListener');
    const removeDocument = vi.spyOn(document, 'removeEventListener');
    await bootstrap(load);
    expect(showFailure).not.toHaveBeenCalled();
    expect(host.querySelector('h1')?.textContent).toBe('Workspace ready');
    expect(mark).toHaveBeenCalledExactlyOnceWith('bootstrap.ready');
    expect(document.documentElement.classList.contains('app-bootstrapped')).toBe(true);
    expect(load.demo).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(resumeKey)).toBeNull();
    expect(sessionStorage.getItem(deploymentKey)).toBeNull();
    expect(sessionStorage.getItem('unrelated')).toBe('keep');
    expect(removeWindow).toHaveBeenCalledWith('focus', expect.any(Function));
    expect(removeWindow).toHaveBeenCalledWith('pageshow', expect.any(Function));
    expect(removeDocument).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });

  it('can finish with blocked recovery storage', async () => {
    vi.stubGlobal('sessionStorage', { removeItem: () => { throw new Error('Blocked'); } });
    await bootstrap(loaders());
    expect(showFailure).not.toHaveBeenCalled();
    expect(host.querySelector('h1')).not.toBeNull();
    expect(document.documentElement.classList.contains('app-bootstrapped')).toBe(true);
  });

  it.each(['app', 'config'] as const)('reports a rejected %s loader to the warmup without clearing recovery guards', async key => {
    // Error reporting must still work when a browser only exposes console.error.
    vi.stubGlobal('console', Object.assign(Object.create(console), { log: undefined, error: logError }));
    const load = loaders();
    const failure = new Error('Chunk unavailable');
    load[key].mockRejectedValueOnce(failure);
    sessionStorage.setItem(resumeKey, 'already attempted');
    await bootstrap(load);
    expect(load.app).toHaveBeenCalledOnce();
    expect(load.config).toHaveBeenCalledOnce();
    expect(load.demo).not.toHaveBeenCalled();
    expect(host.childElementCount).toBe(0);
    expect(document.documentElement.classList.contains('app-bootstrapped')).toBe(false);
    expect(mark).toHaveBeenCalledExactlyOnceWith('bootstrap.failed');
    expect(logError).toHaveBeenCalledWith(failure);
    expect(showFailure).toHaveBeenCalledExactlyOnceWith('Unable to start', expect.stringContaining('retry'), failure);
    expect(sessionStorage.getItem(resumeKey)).toBe('already attempted');
  });

  it('does not reload an invisible page, an early resume or the same stalled URL twice', async () => {
    const load = loaders();
    let fail!: (reason: Error) => void;
    load.app.mockReturnValueOnce(new Promise<never>((_resolve, reject) => { fail = reject; }));
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const reload = vi.fn();
    const address = { origin: 'https://test.invalid', pathname: '/entry', search: '?from=login', hash: '#selector', reload };
    const browser = Object.assign(new EventTarget(), {
      location: address, __myscouteeWarmup: { showFailure }, __myscouteeLandingDebug: { mark }
    });
    vi.stubGlobal('location', address);
    vi.stubGlobal('window', browser);
    const pending = bootstrap(load);
    browser.dispatchEvent(new Event('focus'));
    expect(reload).not.toHaveBeenCalled();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 13_000);
    visible.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(reload).not.toHaveBeenCalled();
    visible.mockReturnValue('visible');
    browser.dispatchEvent(new Event('pageshow'));
    expect(sessionStorage.getItem(resumeKey)).toBe('https://test.invalid/entry?from=login');
    expect(reload).toHaveBeenCalledOnce();
    address.hash = '#other';
    browser.dispatchEvent(new Event('focus'));
    expect(reload).toHaveBeenCalledOnce();
    address.search = '?from=home';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(reload).toHaveBeenCalledTimes(2);
    fail(new Error('Navigation interrupted'));
    await pending;
    address.search = '?from=profile';
    browser.dispatchEvent(new Event('focus'));
    expect(reload).toHaveBeenCalledTimes(2);
    expect(showFailure).toHaveBeenCalledOnce();
  });

  it('does not start a reload loop if the attempt cannot be saved', async () => {
    const load = loaders();
    load.config.mockRejectedValueOnce(new Error('Configuration unavailable'));
    const setItem = vi.fn(() => { throw new Error('Storage disabled'); });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_000);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('sessionStorage', { getItem: () => null, setItem });
    const reload = vi.fn();
    const browser = Object.assign(new EventTarget(), { location: { reload } });
    vi.stubGlobal('window', browser);
    const pending = bootstrap(load);
    browser.dispatchEvent(new Event('focus'));
    await pending;
    expect(setItem).toHaveBeenCalledWith(resumeKey, expect.any(String));
    expect(reload).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Configuration unavailable' }));
  });

  async function bootstrapHttp(load: ReturnType<typeof loaders>, session: object, ready: boolean) {
    environment.activitiesDataSource = 'http';
    localStorage.setItem('myscoutee.http.session.v1', JSON.stringify(session));
    const status = document.createElement('script');
    status.id = 'myscoutee-runtime-status';
    status.type = 'application/json';
    status.textContent = JSON.stringify({ ready, checkedAt: Math.floor(Date.now() / 1000) });
    document.head.append(status);
    const close = vi.fn();
    vi.stubGlobal('EventSource', class extends EventTarget { close = close; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const windowEvents = vi.spyOn(window, 'addEventListener');
    const documentEvents = vi.spyOn(document, 'addEventListener');
    try {
      await bootstrap(load);
      expect(host.querySelector('h1')?.textContent).toBe('Workspace ready');
      expect(showFailure).not.toHaveBeenCalled();
      expect(localStorage.getItem('myscoutee.http.session.v1')).toBe(JSON.stringify(session));
      window.dispatchEvent(new Event('pagehide'));
      expect(close).toHaveBeenCalledOnce();
    } finally {
      status.remove();
      for (const [type, listener, options] of windowEvents.mock.calls) window.removeEventListener(type, listener, options);
      for (const [type, listener, options] of documentEvents.mock.calls) document.removeEventListener(type, listener, options);
    }
  }

  it('maps the retained HTTP demo account to the local seed and prepares it before mounting the root', async () => {
    const load = loaders();
    const useLocal = vi.fn();
    application.demo = { homePath: '/home', userIds: async () => new Map([['remote', 'local']]), useLocal };
    load.seed.ensureUserReady.mockImplementationOnce(async () => {
      expect(host.querySelector('h1')).toBeNull();
    });
    await bootstrapHttp(load, { kind: 'demo', userId: 'remote' }, false);
    expect(useLocal).toHaveBeenCalledBefore(load.config);
    expect(load.demo).toHaveBeenCalledOnce();
    expect(load.seed.ensureDemoSelectorReady).toHaveBeenCalledExactlyOnceWith('member');
    expect(load.seed.ensureDemoSelectorReady).toHaveBeenCalledBefore(load.seed.ensureUserReady);
    expect(load.seed.ensureUserReady).toHaveBeenCalledExactlyOnceWith('local', 'member');
  });

  it.each([
    ['Firebase', { kind: 'authenticated', profile: { id: 'remote' } }],
    ['support', { kind: 'demo', userId: 'remote', supportContext: { id: 'support-case' } }]
  ] as const)('keeps the %s session on the HTTP adapter when the backend is offline', async (_label, session) => {
    const load = loaders();
    const useLocal = vi.fn(), preload = vi.fn(async () => {});
    const userIds = vi.fn(async () => new Map([['remote', 'local']]));
    application.demo = { homePath: '/home', userIds, useLocal };
    application.preloadDemo = preload;
    await bootstrapHttp(load, session, false);
    expect(environment.activitiesDataSource).toBe('http');
    expect(userIds).not.toHaveBeenCalled();
    expect(useLocal).not.toHaveBeenCalled();
    expect(preload).not.toHaveBeenCalled();
    expect(load.demo).not.toHaveBeenCalled();
    expect(localStorage.getItem('myscoutee.demo.session.v1')).toBeNull();
  });

  it('preloads an online demo only after the root mounts and isolates a failed prefetch from startup', async () => {
    const load = loaders();
    const useLocal = vi.fn();
    application.demo = { homePath: '/home', userIds: async () => new Map([['remote', 'local']]), useLocal };
    let mountedAtPrefetch = false;
    const preload = vi.fn(async () => {
      mountedAtPrefetch = host.querySelector('h1') !== null;
      throw new Error('Demo preload offline');
    });
    application.preloadDemo = preload;
    await bootstrapHttp(load, { kind: 'demo', userId: 'remote' }, true);
    expect(preload).toHaveBeenCalledOnce();
    expect(mountedAtPrefetch).toBe(true);
    expect(mark).toHaveBeenCalledWith('bootstrap.ready');
    expect(useLocal).not.toHaveBeenCalled();
    expect(load.demo).not.toHaveBeenCalled();
    expect(environment.activitiesDataSource).toBe('http');
  });

  it('passes deployment settings to the real startup path and retries a missing local transport during demo preload', async () => {
    const { startApplication } = await import('./application');
    const { ADAPTER_MODE_LOADERS } = await import('@common/app/shared/core/base/adapter-loaders');
    const failure = new Error('Local transport chunk unavailable');
    const prepare = vi.spyOn(ADAPTER_MODE_LOADERS, 'local').mockRejectedValueOnce(failure);
    const options = { storagePrefix: 'club', packageVersion: '1.0.2', catalogVersion: '1.0.1', seedVersion: '1.0.0' };
    await startApplication(environment, options);
    expect(application).toMatchObject(options);
    expect(showFailure).toHaveBeenCalledExactlyOnceWith('Unable to start', expect.stringContaining('retry'), failure);
    expect(document.documentElement.classList.contains('app-bootstrapped')).toBe(false);
    expect(prepare).toHaveBeenCalledOnce();
    await application.preloadDemo!();
    expect(prepare).toHaveBeenCalledTimes(2);
  });
  it('supplies the same demo bootstrap type as the local seed provider when failover requests it', async () => {
    const { startApplication } = await import('./application');
    const startup = await import('./bootstrap');
    const captured = vi.spyOn(startup, 'bootstrap').mockResolvedValue();
    await startApplication(environment, {
      storagePrefix: 'club', packageVersion: '1', catalogVersion: '1', seedVersion: '1'
    });
    const [loaders] = captured.mock.calls[0];
    const demo = await loaders.demo();
    const { SeedDemoBootstrapService } = await import('@common/app/shared/core/local/seed/services/platform/demo-bootstrap.service');
    expect(demo).toBe(SeedDemoBootstrapService);
  });
});
