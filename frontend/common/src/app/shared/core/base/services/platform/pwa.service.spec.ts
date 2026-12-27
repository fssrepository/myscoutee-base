import { application } from '@platform/options';
import { APP_CACHE_KEYS, APP_STORAGE_KEYS } from '../../../common/storage-scope';
import { FirebaseMessagingService } from '../notifications/firebase-messaging.service';
import { Injector, runInInjectionContext } from '@platform/runtime';
import { PwaService } from './pwa.service';
import { environment } from '../../../../../../environments/environment';

describe('Browser opening without a browser-brand allowlist', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fixture(userAgent: string, href = 'https://myscoutee.com/?mode=work&utm_source=instagram#about', standalone = false) {
    const assign = vi.fn(), open = vi.fn();
    vi.stubGlobal('navigator', { userAgent });
    vi.stubGlobal('window', { open, navigator: {}, matchMedia: () => ({ matches: standalone }), location: { href, assign } });
    const service = Object.create(PwaService.prototype) as PwaService;
    return { service, assign, open };
  }

  it.each([
    'Mozilla/5.0 (Linux; Android 13; wv) Chrome/140.0 Instagram 400.0',
    'Mozilla/5.0 (Linux; Android 13) Chrome/140.0 [FBAN/FB4A;FBAV/500.0]',
    'Mozilla/5.0 (Linux; Android 13) Chrome/140.0 Mobile Safari/537.36',
    'Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0',
    'Android UnknownBrowser'
  ])('retains Android URL handling without filtering browser names: %s', userAgent => {
    const { service, assign, open } = fixture(userAgent);
    expect(service.externalBrowserAvailable).toBe(true);
    service.openInBrowser();
    expect(assign).toHaveBeenCalledExactlyOnceWith('intent://myscoutee.com/?mode=work&utm_source=instagram#about#Intent;scheme=https;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end');
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0',
    'UnknownBrowser'
  ])('offers standard browser navigation on other platforms: %s', userAgent => {
    const { service, assign, open } = fixture(userAgent);
    expect(service.externalBrowserAvailable).toBe(true);
    service.openInBrowser();
    expect(open).toHaveBeenCalledExactlyOnceWith('https://myscoutee.com/?mode=work&utm_source=instagram#about', '_blank', 'noopener,noreferrer');
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_2 like Mac OS X) Version/18.3.1 Mobile Safari/604.1',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Instagram 400.0',
    'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Safari/604.1'
  ])('requests Safari on iOS without a browser-brand filter: %s', userAgent => {
    const { service, assign, open } = fixture(userAgent);
    expect(service.externalBrowserAvailable).toBe(true);
    service.openInBrowser();
    expect(open).toHaveBeenCalledExactlyOnceWith('x-safari-https://myscoutee.com/?mode=work&utm_source=instagram#about', '_blank', 'noopener,noreferrer');
    expect(assign).not.toHaveBeenCalled();
  });

  it('recognizes an iPad using its desktop user agent', () => {
    const { service, open } = fixture('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/605.1');
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/605.1', platform: 'MacIntel', maxTouchPoints: 5 });
    service.openInBrowser();
    expect(open).toHaveBeenCalledExactlyOnceWith('x-safari-https://myscoutee.com/?mode=work&utm_source=instagram#about', '_blank', 'noopener,noreferrer');
  });

  it('changes only the leading scheme and preserves URLs inside the query', () => {
    const { service, open } = fixture('iPhone', 'https://myscoutee.com/?next=https://example.test/path#anchor');
    service.openInBrowser();
    expect(open).toHaveBeenCalledExactlyOnceWith('x-safari-https://myscoutee.com/?next=https://example.test/path#anchor', '_blank', 'noopener,noreferrer');
  });

  it('keeps ordinary HTTP navigation on iOS instead of applying an HTTPS-only scheme', () => {
    const { service, open } = fixture('iPhone', 'http://localhost/');
    service.openInBrowser();
    expect(open).toHaveBeenCalledExactlyOnceWith('http://localhost/', '_blank', 'noopener,noreferrer');
  });

  it('offers browser navigation from an installed app as well', () => {
    const { service, open } = fixture('iPhone Safari', 'https://myscoutee.com/', true);
    expect(service.externalBrowserAvailable).toBe(true);
    service.openInBrowser();
    expect(open).toHaveBeenCalledOnce();
  });

  it.each(['javascript:alert(1)', 'https://name:password@myscoutee.com/'])('does not forward unsafe URLs: %s', href => {
    const { service, assign, open } = fixture('Android Instagram', href);
    service.openInBrowser();
    expect(assign).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('does not offer an opening action when the browser has no window-opening API', () => {
    const { service, assign } = fixture('UnknownBrowser');
    vi.stubGlobal('window', { location: { href: 'https://myscoutee.com/', assign } });
    expect(service.externalBrowserAvailable).toBe(false);
    service.openInBrowser();
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('PWA service-worker configuration', () => {
  it('does not use a browser preference to override deployment configuration', () => {
    const service = Object.create(PwaService.prototype);
    expect(service.shouldEnableServiceWorker()).toBe('serviceWorker' in navigator && environment.serviceWorkerEnabled);
  });
});

describe('PWA native install decision and completion', () => {
  function fixture() {
    const service = runInInjectionContext(Injector.create({ providers: [] }), () => new PwaService());
    vi.spyOn(service as any, 'setInstallDismissed').mockImplementation(() => {});
    let decide!: (value: { outcome: 'accepted' | 'dismissed' }) => void;
    const userChoice = new Promise<{ outcome: 'accepted' | 'dismissed' }>(resolve => { decide = resolve; });
    const prompt = vi.fn(async () => {});
    (service as any).onBeforeInstallPrompt({ preventDefault() {}, prompt, userChoice });
    return { service, prompt, decide, installed: () => (service as any).onAppInstalled() };
  }

  it('disables while the native dialog is open without a ring, and cancels without installation', async () => {
    const f = fixture();
    const result = f.service.promptInstall();
    expect(f.service.installActionPending()).toBe(true);
    expect(f.service.installBusy()).toBe(false);
    expect(await f.service.promptInstall()).toBe(false);
    expect(f.prompt).toHaveBeenCalledTimes(1);
    f.decide({ outcome: 'dismissed' });
    expect(await result).toBe(false);
    expect(f.service.installActionPending()).toBe(false);
    expect(f.service.installBusy()).toBe(false);
    expect(await f.service.promptInstall()).toBe(false);
  });

  it('shows installation progress only after acceptance and clears it on appinstalled', async () => {
    const f = fixture();
    const result = f.service.promptInstall();
    f.decide({ outcome: 'accepted' });
    expect(await result).toBe(true);
    expect(f.service.installActionPending()).toBe(true);
    expect(f.service.installBusy()).toBe(true);
    f.installed();
    expect(f.service.installActionPending()).toBe(false);
    expect(f.service.installBusy()).toBe(false);
  });

  it('does not restart the ring when appinstalled precedes the choice continuation', async () => {
    const f = fixture();
    const result = f.service.promptInstall();
    f.installed();
    f.decide({ outcome: 'accepted' });
    expect(await result).toBe(true);
    expect(f.service.installActionPending()).toBe(false);
    expect(f.service.installBusy()).toBe(false);
  });

  it('releases the action on native prompt failure without reusing the consumed event', async () => {
    const f = fixture();
    f.prompt.mockRejectedValueOnce(new Error('Native prompt unavailable'));
    expect(await f.service.promptInstall()).toBe(false);
    expect(f.service.installActionPending()).toBe(false);
    expect(f.service.installBusy()).toBe(false);
    expect(await f.service.promptInstall()).toBe(false);
    expect(f.prompt).toHaveBeenCalledTimes(1);
  });
});

describe('PWA refresh after a completed deployment', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fixture() {
    const service = runInInjectionContext(Injector.create({ providers: [] }), () => new PwaService());
    const reload = vi.spyOn(service as any, 'reloadPage').mockImplementation(() => {});
    return { service, reload };
  }

  it('activates the installed worker before reload, including a rollback to an older bundle', async () => {
    const events: string[] = [];
    const workers = new EventTarget();
    const worker = { postMessage: vi.fn(() => {
      events.push('activate');
      workers.dispatchEvent(new Event('controllerchange'));
    }) };
    const registration = {
      update: vi.fn(async () => { events.push('update'); }),
      waiting: worker
    };
    vi.stubGlobal('navigator', { serviceWorker: Object.assign(workers, {
      getRegistration: vi.fn(async () => registration)
    }) });
    const { service, reload } = fixture();
    reload.mockImplementation(() => { events.push('reload'); });
    await service.reloadAfterDeploymentChange();
    expect(events).toEqual(['update', 'activate', 'reload']);
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads once when no service worker is configured', async () => {
    vi.stubGlobal('navigator', {});
    const { service, reload } = fixture();
    await service.reloadAfterDeploymentChange();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not report an installation failure if the worker refresh fails', async () => {
    vi.stubGlobal('navigator', { serviceWorker: {
      getRegistration: vi.fn(async () => ({ update: vi.fn().mockRejectedValue(new Error('offline')) }))
    } });
    const { service, reload } = fixture();
    await expect(service.reloadAfterDeploymentChange()).resolves.toBeUndefined();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('PWA automatic frontend release checks', () => {
  const originalProduction = environment.production;

  afterEach(() => {
    environment.production = originalProduction;
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function fixture() {
    return runInInjectionContext(Injector.create({ providers: [] }), () => new PwaService());
  }

  function workerForBuild(buildId: string): ServiceWorker {
    vi.stubGlobal('MessageChannel', class {
      port1 = { onmessage: null as null | ((event: { data: unknown }) => void), close: vi.fn() };
      port2 = {
        postMessage: (data: unknown) => this.port1.onmessage?.({ data }),
        close: vi.fn()
      };
    });
    return { postMessage: vi.fn((_message, ports) => ports[0].postMessage({ buildId })) } as unknown as ServiceWorker;
  }

  it('reads the stamped version without requesting metadata', () => {
    const meta = document.createElement('meta');
    meta.name = 'myscoutee-app-version';
    meta.content = '9.8.7-preview';
    document.head.appendChild(meta);
    const fetchVersion = vi.fn();
    vi.stubGlobal('fetch', fetchVersion);
    try {
      const service = fixture();
      (service as any).loadAppVersionLabel();
      expect(service.appVersionLabel()).toBe('v9.8.7-preview');
      expect(fetchVersion).not.toHaveBeenCalled();
    } finally { meta.remove(); }
  });

  it('uses the compiled package version for unstamped development pages', () => {
    const fetchVersion = vi.fn();
    vi.stubGlobal('fetch', fetchVersion);
    const service = fixture();
    (service as any).loadAppVersionLabel();
    expect(service.appVersionLabel()).toBe(`v${application.packageVersion}`);
    expect(fetchVersion).not.toHaveBeenCalled();
  });

  it('initializes a current production page without fetching app-version.json', async () => {
    environment.production = true;
    const fetchVersion = vi.fn();
    vi.stubGlobal('fetch', fetchVersion);
    const registration = Object.assign(new EventTarget(), {
      update: vi.fn(async () => undefined), waiting: null, installing: null
    });
    vi.stubGlobal('navigator', { serviceWorker: {
      register: vi.fn(async () => registration)
    } });
    const service = fixture();
    vi.spyOn(service as any, 'shouldEnableServiceWorker').mockReturnValue(true);
    vi.spyOn(service, 'isStandalone').mockReturnValue(false);
    vi.spyOn(service as any, 'readDocumentBuildId').mockReturnValue('current-build');

    await service.initialize();

    expect(service.appVersionLabel()).toBe(`v${application.packageVersion}`);
    expect(registration.update).toHaveBeenCalledOnce();
    expect(fetchVersion).not.toHaveBeenCalled();
  });

  it.each(['next-build', 'older-build'])('activates %s using its worker identity without an HTTP version request', async buildId => {
    environment.production = true;
    const fetchVersion = vi.fn();
    vi.stubGlobal('fetch', fetchVersion);
    const service = fixture();
    const worker = workerForBuild(buildId);
    const registration = { update: vi.fn(async () => undefined) } as unknown as ServiceWorkerRegistration;
    vi.spyOn(service as any, 'readDocumentBuildId').mockReturnValue('current-build');
    vi.spyOn(service as any, 'waitForWaitingWorker').mockResolvedValue(worker);
    const activate = vi.spyOn(service as any, 'activateWaitingWorker').mockResolvedValue(undefined);
    const reload = vi.spyOn(service as any, 'reloadPage').mockImplementation(() => {});

    await (service as any).requestBundleUpdateCheck(registration);

    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'GET_BUILD_ID' }, expect.any(Array));
    expect(activate).toHaveBeenCalledWith(worker);
    expect(reload).toHaveBeenCalledOnce();
    expect(fetchVersion).not.toHaveBeenCalled();
  });

  it('activates the worker for the displayed build without fetching metadata or reloading', async () => {
    environment.production = true;
    const fetchVersion = vi.fn();
    vi.stubGlobal('fetch', fetchVersion);
    const service = fixture();
    const worker = workerForBuild('current-build');
    const registration = { update: vi.fn(async () => undefined) } as unknown as ServiceWorkerRegistration;
    vi.spyOn(service as any, 'readDocumentBuildId').mockReturnValue('current-build');
    vi.spyOn(service as any, 'waitForWaitingWorker').mockResolvedValue(worker);
    const activate = vi.spyOn(service as any, 'activateWaitingWorker').mockResolvedValue(undefined);
    const reload = vi.spyOn(service as any, 'reloadPage').mockImplementation(() => {});

    await (service as any).requestBundleUpdateCheck(registration);

    expect(activate).toHaveBeenCalledWith(worker);
    expect(reload).not.toHaveBeenCalled();
    expect(fetchVersion).not.toHaveBeenCalled();
  });

  it('retains rollback detection for an older worker that cannot reply with its build identity', async () => {
    vi.useFakeTimers();
    try {
      environment.production = true;
      const fetchVersion = vi.fn().mockResolvedValue(new Response(JSON.stringify({ buildId: 'legacy-build' })));
      vi.stubGlobal('fetch', fetchVersion);
      workerForBuild('unused');
      const service = fixture();
      const worker = { postMessage: vi.fn() } as unknown as ServiceWorker;
      const registration = { update: vi.fn(async () => undefined) } as unknown as ServiceWorkerRegistration;
      vi.spyOn(service as any, 'readDocumentBuildId').mockReturnValue('current-build');
      vi.spyOn(service as any, 'waitForWaitingWorker').mockResolvedValue(worker);
      vi.spyOn(service as any, 'activateWaitingWorker').mockResolvedValue(undefined);
      const reload = vi.spyOn(service as any, 'reloadPage').mockImplementation(() => {});

      const check = (service as any).requestBundleUpdateCheck(registration);
      await vi.advanceTimersByTimeAsync(1_000);
      await check;

      expect(fetchVersion).toHaveBeenCalledExactlyOnceWith(new URL('app-version.json', document.baseURI).toString(), {
        cache: 'no-store', headers: { 'Cache-Control': 'no-cache' }
      });
      expect(reload).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('checks on registration and whenever a visible browser or WebView returns to the foreground', async () => {
    const registration = new EventTarget() as ServiceWorkerRegistration;
    const register = vi.fn(async () => registration);
    vi.stubGlobal('navigator', { serviceWorker: { register } });
    const service = fixture();
    const check = vi.spyOn(service as any, 'requestBundleUpdateCheck').mockResolvedValue(undefined);
    const windowListeners = vi.spyOn(window, 'addEventListener');
    const documentListeners = vi.spyOn(document, 'addEventListener');

    service['onApplicationForegrounded']();
    expect(check).not.toHaveBeenCalled();
    await (service as any).registerServiceWorker();

    expect(register).toHaveBeenCalledWith(
      new URL('app-sw.js', document.baseURI).toString(),
      { updateViaCache: 'none' }
    );
    expect(check).toHaveBeenCalledWith(registration);
    expect(windowListeners).toHaveBeenCalledWith('pageshow', expect.any(Function));
    expect(windowListeners).toHaveBeenCalledWith('focus', expect.any(Function));
    expect(windowListeners).toHaveBeenCalledWith('online', expect.any(Function));
    expect(documentListeners).toHaveBeenCalledWith('visibilitychange', expect.any(Function));

    (service as any).onApplicationForegrounded();
    expect(check).toHaveBeenLastCalledWith(registration);

    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      const checksBeforeHiddenEvent = check.mock.calls.length;
      (service as any).onApplicationForegrounded();
      expect(check).toHaveBeenCalledTimes(checksBeforeHiddenEvent);
    } finally {
      if (visibilityDescriptor) Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
      else Reflect.deleteProperty(document, 'visibilityState');
    }
  });

  it('rechecks when installation finishes after the initial update check has already returned', async () => {
    const worker = Object.assign(new EventTarget(), { state: 'installing' });
    const registration = Object.assign(new EventTarget(), { installing: worker });
    vi.stubGlobal('navigator', { serviceWorker: { register: vi.fn(async () => registration) } });
    const service = fixture();
    const check = vi.spyOn(service as any, 'requestBundleUpdateCheck').mockResolvedValue(undefined);

    await (service as any).registerServiceWorker();
    expect(check).toHaveBeenCalledTimes(1);
    worker.state = 'installed';
    worker.dispatchEvent(new Event('statechange'));
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenLastCalledWith(registration);
  });

  it('downloads and activates a different public build automatically, then reloads once', async () => {
    environment.production = true;
    const service = fixture();
    const waitingWorker = {} as ServiceWorker;
    const registration = { update: vi.fn(async () => undefined) } as unknown as ServiceWorkerRegistration;
    vi.spyOn(service as any, 'readDocumentBuildId').mockReturnValue('old-build');
    vi.spyOn(service as any, 'fetchLatestBuildId').mockResolvedValue('new-build');
    vi.spyOn(service as any, 'waitForWaitingWorker').mockResolvedValue(waitingWorker);
    const activate = vi.spyOn(service as any, 'activateWaitingWorker').mockResolvedValue(undefined);
    const reload = vi.spyOn(service as any, 'reloadPage').mockImplementation(() => {});

    await (service as any).requestBundleUpdateCheck(registration);

    expect(registration.update).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledWith(waitingWorker);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each(['firebase', 'loading'])('defers a build change opened during the %s login popup, then retries on the next check', async kind => {
    environment.production = true;
    const service = fixture();
    const worker = {} as ServiceWorker;
    const registration = { update: vi.fn(async () => undefined) } as unknown as ServiceWorkerRegistration;
    vi.spyOn(service as any, 'readDocumentBuildId').mockReturnValue('old-build');
    vi.spyOn(service as any, 'waitForWaitingWorker').mockResolvedValue(worker);
    let identify!: (build: string) => void;
    vi.spyOn(service as any, 'readWorkerBuildId').mockImplementation(() => new Promise(resolve => { identify = resolve; }));
    const activate = vi.spyOn(service as any, 'activateWaitingWorker').mockResolvedValue(undefined);
    const reload = vi.spyOn(service as any, 'reloadPage').mockImplementation(() => {});
    const check = (service as any).requestBundleUpdateCheck(registration);
    await vi.waitFor(() => expect(identify).toBeTypeOf('function'));
    const popup = document.createElement(kind === 'firebase' ? 'section' : 'app-entry-page');
    if (kind === 'firebase') popup.className = 'firebase-auth-overlay';
    else popup.append(document.createElement('app-popup'));
    document.body.append(popup);
    try {
      identify('new-build');
      await check;
      expect(activate).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } finally { popup.remove(); }

    vi.spyOn(service as any, 'readWorkerBuildId').mockResolvedValue('new-build');
    await (service as any).requestBundleUpdateCheck(registration);
    expect(activate).toHaveBeenCalledWith(worker);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('activates the cached release when the network already served its current page without another reload', async () => {
    environment.production = true;
    const service = fixture();
    const waitingWorker = {} as ServiceWorker;
    const registration = { update: vi.fn(async () => undefined) } as unknown as ServiceWorkerRegistration;
    vi.spyOn(service as any, 'readDocumentBuildId').mockReturnValue('current-build');
    vi.spyOn(service as any, 'fetchLatestBuildId').mockResolvedValue('current-build');
    vi.spyOn(service as any, 'waitForWaitingWorker').mockResolvedValue(waitingWorker);
    const activate = vi.spyOn(service as any, 'activateWaitingWorker').mockResolvedValue(undefined);
    const reload = vi.spyOn(service as any, 'reloadPage').mockImplementation(() => {});

    await (service as any).requestBundleUpdateCheck(registration);

    expect(registration.update).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledWith(waitingWorker);
    expect(reload).not.toHaveBeenCalled();
  });

  it('keeps registration open if it starts while the worker is activating, then retries after it closes', async () => {
    environment.production = true;
    const service = fixture();
    const worker = {} as ServiceWorker;
    const registration = { update: vi.fn(async () => undefined) } as unknown as ServiceWorkerRegistration;
    vi.spyOn(service as any, 'readDocumentBuildId').mockReturnValue('old-build');
    const waiting = vi.spyOn(service as any, 'waitForWaitingWorker').mockResolvedValue(worker);
    vi.spyOn(service as any, 'readWorkerBuildId').mockResolvedValue('new-build');
    let finishActivation!: () => void;
    vi.spyOn(service as any, 'activateWaitingWorker').mockImplementation(() => new Promise<void>(resolve => { finishActivation = resolve; }));
    const reload = vi.spyOn(service as any, 'reloadPage').mockImplementation(() => {});
    const check = (service as any).requestBundleUpdateCheck(registration);
    await vi.waitFor(() => expect(finishActivation).toBeTypeOf('function'));
    const entry = document.createElement('app-entry-page');
    const onboarding = document.createElement('app-profile-onboarding-popup');
    onboarding.append(document.createElement('app-popup'));
    entry.append(onboarding);
    document.body.append(entry);
    try {
      // Activation consumes registration.waiting before the page can reload.
      waiting.mockResolvedValue(null);
      finishActivation();
      await check;
      expect(reload).not.toHaveBeenCalled();
      await (service as any).requestBundleUpdateCheck(registration);
      expect(reload).not.toHaveBeenCalled();
    } finally { entry.remove(); }
    await (service as any).requestBundleUpdateCheck(registration);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('deduplicates simultaneous foreground checks without suppressing the next later check', async () => {
    environment.production = true;
    const service = fixture();
    const registration = {} as ServiceWorkerRegistration;
    let finishCheck!: () => void;
    const check = vi.spyOn(service as any, 'checkForBundleUpdate').mockImplementation(
      () => new Promise<void>(resolve => { finishCheck = resolve; })
    );

    const first = (service as any).requestBundleUpdateCheck(registration);
    const simultaneous = (service as any).requestBundleUpdateCheck(registration);
    expect(check).toHaveBeenCalledTimes(1);
    finishCheck();
    await Promise.all([first, simultaneous]);

    const later = (service as any).requestBundleUpdateCheck(registration);
    finishCheck();
    await later;
    expect(check).toHaveBeenCalledTimes(2);
  });
});

describe('PWA startup, install preferences and worker lifecycle', () => {
  const saved = {
    production: environment.production,
    activitiesDataSource: environment.activitiesDataSource,
    serviceWorkerEnabled: environment.serviceWorkerEnabled,
    firebaseMessagingEnabled: environment.firebaseMessagingEnabled
  };
  const registration = () => Object.assign(new EventTarget(), {
    update: vi.fn().mockResolvedValue(undefined),
    unregister: vi.fn().mockResolvedValue(true),
    waiting: null as { postMessage: ReturnType<typeof vi.fn> } | null,
    installing: null as (EventTarget & { state: string }) | null
  });
  const messaging = { initialize: vi.fn(), requestAndRegisterForActiveUser: vi.fn() };
  const reload = vi.fn();
  let active: ReturnType<typeof registration>;
  let workers: EventTarget & {
    register: ReturnType<typeof vi.fn>;
    getRegistration: ReturnType<typeof vi.fn>;
    getRegistrations: ReturnType<typeof vi.fn>;
    ready: Promise<unknown>;
  };
  let display: EventTarget & { matches: boolean };
  let browser: EventTarget;
  let meta: HTMLMetaElement;

  function fixture() {
    return runInInjectionContext(Injector.create({ providers: [
      { provide: FirebaseMessagingService, useValue: messaging }
    ] }), () => new PwaService());
  }

  beforeEach(() => {
    Object.assign(environment, {
      production: false, activitiesDataSource: 'http', serviceWorkerEnabled: true, firebaseMessagingEnabled: true
    });
    localStorage.clear();
    sessionStorage.clear();
    messaging.initialize.mockReset();
    messaging.requestAndRegisterForActiveUser.mockReset().mockResolvedValue(undefined);
    reload.mockReset();
    active = registration();
    workers = Object.assign(new EventTarget(), {
      register: vi.fn().mockResolvedValue(active),
      getRegistration: vi.fn().mockResolvedValue(active),
      getRegistrations: vi.fn().mockResolvedValue([active]),
      ready: Promise.resolve(active) as Promise<unknown>
    });
    display = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('navigator', { userAgent: 'test browser', serviceWorker: workers });
    browser = Object.assign(new EventTarget(), { navigator, matchMedia: () => display, location: { reload },
      setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args) });
    vi.stubGlobal('window', browser);
    vi.stubGlobal('Notification', { permission: 'default' });
    vi.spyOn(document, 'addEventListener').mockImplementation(() => undefined);
    meta = document.createElement('meta');
    meta.name = 'myscoutee-build-id';
    meta.content = ' old ';
  });

  afterEach(() => {
    meta.remove();
    Object.assign(environment, saved);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('offers installation once after login, persists dismissal and follows display-mode changes', async () => {
    localStorage.setItem(APP_STORAGE_KEYS.pwaInstallPromptDismissed, '1');
    const service = fixture();
    await Promise.all([service.initialize(), service.initialize()]);
    expect(workers.register).toHaveBeenCalledOnce();
    service.offerInstallAfterLogin();
    service.showInstallPrompt();
    expect(localStorage.getItem(APP_STORAGE_KEYS.pwaLoginInstallPromptOffered)).toBeNull();
    const install = new Event('beforeinstallprompt', { cancelable: true });
    browser.dispatchEvent(install);
    expect(install.defaultPrevented).toBe(true);
    expect(service.installAvailable()).toBe(true);
    expect(service.installPromptVisible()).toBe(false);
    service.offerInstallAfterLogin();
    expect(service.installPromptVisible()).toBe(true);
    expect(localStorage.getItem(APP_STORAGE_KEYS.pwaInstallPromptDismissed)).toBeNull();
    expect(localStorage.getItem(APP_STORAGE_KEYS.pwaLoginInstallPromptOffered)).toBe('1');
    service.dismissInstallPrompt();
    service.offerInstallAfterLogin();
    expect(service.installPromptVisible()).toBe(false);
    service.showInstallPrompt();
    expect(service.installPromptVisible()).toBe(true);
    display.matches = true;
    display.dispatchEvent(new Event('change'));
    expect(service.installed()).toBe(true);
    browser.dispatchEvent(new Event('appinstalled'));
    display.matches = false;
    display.dispatchEvent(new Event('change'));
    expect(service.installed()).toBe(true);
    expect(service.installAvailable()).toBe(false);
    expect(localStorage.getItem(APP_STORAGE_KEYS.pwaInstallPromptDismissed)).toBe('1');
  });

  it('keeps installation usable without a preference store', async () => {
    vi.stubGlobal('localStorage', undefined);
    const service = fixture();
    await service.initialize();
    browser.dispatchEvent(new Event('beforeinstallprompt'));
    expect(service.installPromptVisible()).toBe(true);
    service.dismissInstallPrompt();
    expect(() => service.offerInstallAfterLogin()).not.toThrow();
    expect(service.installPromptVisible()).toBe(false);
    service.showInstallPrompt();
    expect(service.installPromptVisible()).toBe(true);
  });

  it('requests notification registration only for standalone, already granted, server-backed sessions', async () => {
    display.matches = true;
    vi.stubGlobal('Notification', { permission: 'granted' });
    const service = fixture();
    await service.initialize();
    expect(messaging.initialize).toHaveBeenCalledOnce();
    expect(messaging.requestAndRegisterForActiveUser).toHaveBeenCalledOnce();
    environment.activitiesDataSource = 'local';
    await service.requestNotificationRegistrationForActiveUser();
    environment.activitiesDataSource = 'http';
    vi.stubGlobal('Notification', { permission: 'denied' });
    await service.requestNotificationRegistrationForActiveUser();
    vi.stubGlobal('Notification', undefined);
    await service.requestNotificationRegistrationForActiveUser();
    expect(messaging.initialize).toHaveBeenCalledOnce();
  });

  it('does not install a second app or a service worker inside the iOS container', async () => {
    vi.stubGlobal('navigator', { userAgent: 'MyScouteeMobile/iOS', serviceWorker: workers });
    vi.stubGlobal('Notification', { permission: 'granted' });
    const service = fixture();
    await service.initialize();
    browser.dispatchEvent(new Event('beforeinstallprompt'));
    await service.requestNotificationRegistrationForActiveUser();
    expect(service.installAvailable()).toBe(false);
    expect(service.installed()).toBe(true);
    expect(workers.register).not.toHaveBeenCalled();
    expect(messaging.initialize).not.toHaveBeenCalled();
  });

  it('shares an unfinished worker check across foreground events and retries on reconnect', async () => {
    environment.production = true;
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let interrupt!: (reason: Error) => void;
    active.update.mockReturnValueOnce(new Promise<void>((_, reject) => { interrupt = reject; }));
    const service = fixture();
    const startup = service.initialize();
    await vi.waitFor(() => expect(active.update).toHaveBeenCalledOnce());

    browser.dispatchEvent(new Event('focus'));
    browser.dispatchEvent(new Event('pageshow'));
    expect(active.update).toHaveBeenCalledOnce();
    interrupt(new Error('Offline'));
    await startup;

    browser.dispatchEvent(new Event('online'));
    expect(active.update).toHaveBeenCalledTimes(2);
    expect(service.serviceWorkerRegistration()).toBe(active);
  });

  it('uses the ready worker before initialization and the registered worker thereafter', async () => {
    const service = fixture();
    const earlier = registration();
    workers.ready = Promise.resolve(earlier);
    expect(await service.waitForServiceWorkerReady()).toBe(earlier);
    workers.ready = Promise.reject(new Error('Unavailable'));
    expect(await service.waitForServiceWorkerReady()).toBeNull();
    await service.initialize();
    expect(service.serviceWorkerRegistration()).toBe(active);
    expect(await service.waitForServiceWorkerReady()).toBe(active);
    expect(active.update).not.toHaveBeenCalled();
  });

  it('unregisters disabled workers and removes only application runtime caches', async () => {
    environment.serviceWorkerEnabled = false;
    const cache = { keys: vi.fn().mockResolvedValue([APP_CACHE_KEYS.runtimePrefix + '-v2', 'other-assets']), delete: vi.fn() };
    vi.stubGlobal('caches', cache);
    Object.assign(browser, { caches: cache });
    const other = registration();
    workers.getRegistrations.mockResolvedValue([active, other]);
    const service = fixture();
    expect(await service.waitForServiceWorkerReady()).toBeNull();
    await service.initialize();
    expect(active.unregister).toHaveBeenCalledOnce();
    expect(other.unregister).toHaveBeenCalledOnce();
    expect(cache.delete).toHaveBeenCalledExactlyOnceWith(APP_CACHE_KEYS.runtimePrefix + '-v2');
    expect(service.serviceWorkerRegistration()).toBeNull();
  });

  it('can initialize on browsers without service workers and during server rendering', async () => {
    vi.stubGlobal('navigator', { userAgent: 'test' });
    const service = fixture();
    expect(await service.waitForServiceWorkerReady()).toBeNull();
    await service.initialize();
    vi.stubGlobal('window', undefined);
    const server = fixture();
    expect(server.isStandalone()).toBe(false);
    await server.initialize();
    expect(await server.waitForServiceWorkerReady()).toBeNull();
    expect(workers.register).not.toHaveBeenCalled();
  });

  it('uses the packaged version on an iOS host before page metadata is available', async () => {
    vi.stubGlobal('navigator', { userAgent: 'MyScouteeMobile/iOS' });
    const service = fixture();
    const page = document;
    vi.stubGlobal('document', undefined);
    try {
      await service.initialize();
    } finally {
      vi.stubGlobal('document', page);
    }
    expect(service.appVersionLabel()).toBe(`v${application.packageVersion}`);
    expect(service.serviceWorkerRegistration()).toBeNull();
    expect(workers.register).not.toHaveBeenCalled();
  });

  it('keeps a prefixed app version and unregisters a disabled worker when Cache Storage is unavailable', async () => {
    environment.serviceWorkerEnabled = false;
    meta.name = 'myscoutee-app-version';
    meta.content = ' v2.4.0-rc.2 ';
    document.head.append(meta);
    const service = fixture();
    await service.initialize();
    expect(service.appVersionLabel()).toBe('v2.4.0-rc.2');
    expect(active.unregister).toHaveBeenCalledOnce();
    expect(workers.register).not.toHaveBeenCalled();
  });

  it('reloads a completed deployment when the previous registration is already gone', async () => {
    workers.getRegistration.mockResolvedValueOnce(undefined);
    await fixture().reloadAfterDeploymentChange();
    expect(workers.getRegistration).toHaveBeenCalledWith(document.baseURI);
    expect(active.update).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each(['activated', 'redundant'])('detaches an installer at %s without polling for an installed worker', async state => {
    const installer = Object.assign(new EventTarget(), {state: 'installing'});
    const remove = vi.spyOn(installer, 'removeEventListener');
    active.installing = installer;
    await fixture().initialize();
    installer.state = state;
    installer.dispatchEvent(new Event('statechange'));
    expect(remove).toHaveBeenCalledWith('statechange', expect.any(Function));
    expect(active.update).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it.each(['installed', 'activated', 'redundant', 'timeout'])(
    'waits for an installing worker before deployment reload and removes listeners on %s', async finalState => {
      vi.useFakeTimers();
      const worker = Object.assign(new EventTarget(), { state: 'installing' });
      const detach = vi.spyOn(worker, 'removeEventListener');
      active.installing = worker;
      const service = fixture();
      const finished = service.reloadAfterDeploymentChange();
      await vi.advanceTimersByTimeAsync(0);
      expect(reload).not.toHaveBeenCalled();
      if (finalState === 'timeout') {
        await vi.advanceTimersByTimeAsync(10000);
      } else {
        if (finalState === 'installed') active.waiting = { postMessage: vi.fn(() => workers.dispatchEvent(new Event('controllerchange'))) };
        worker.state = finalState;
        worker.dispatchEvent(new Event('statechange'));
      }
      await finished;
      if (finalState === 'installed') expect(active.waiting?.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
      expect(detach).toHaveBeenCalledWith('statechange', expect.any(Function));
      expect(reload).toHaveBeenCalledOnce();
    });

  it.each(['activated', 'worker retired', 'timeout'])(
    'releases the activation listener and timer before deployment reload (%s)', async outcome => {
      vi.useFakeTimers();
      const detach = vi.spyOn(workers, 'removeEventListener');
      const service = fixture();
      const baseline = vi.getTimerCount();
      const postMessage = vi.fn(() => {
        if (outcome === 'worker retired') throw new Error('Worker no longer active');
        if (outcome === 'activated') workers.dispatchEvent(new Event('controllerchange'));
      });
      active.waiting = {postMessage};
      const finished = service.reloadAfterDeploymentChange();
      await vi.advanceTimersByTimeAsync(0);
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({type: 'SKIP_WAITING'});
      if (outcome === 'timeout') {
        expect(reload).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(4000);
      } else {
        expect(reload).toHaveBeenCalledOnce();
      }
      await finished;
      expect(detach).toHaveBeenCalledExactlyOnceWith('controllerchange', expect.any(Function));
      expect(detach.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0]);
      expect(vi.getTimerCount()).toBe(baseline);
      workers.dispatchEvent(new Event('controllerchange'));
      expect(reload).toHaveBeenCalledOnce();
    }
  );

  it('clears a deferred reload if the displayed build has already caught up after activation', async () => {
    environment.production = true;
    document.head.append(meta);
    const overlay = document.createElement('div');
    overlay.className = 'firebase-auth-overlay';
    vi.stubGlobal('MessageChannel', undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ok: true, json: async () => ({buildId: 'updated'})}));
    const postMessage = vi.fn(() => {
      active.waiting = null;
      document.body.append(overlay);
      workers.dispatchEvent(new Event('controllerchange'));
    });
    active.waiting = {postMessage};
    try {
      await fixture().initialize();
      expect(postMessage).toHaveBeenCalledWith({type: 'SKIP_WAITING'});
      expect(reload).not.toHaveBeenCalled();
    } finally { overlay.remove(); }
    meta.content = 'updated';
    sessionStorage.setItem(APP_STORAGE_KEYS.pwaUpdateReloadAttempt, 'old->updated');
    browser.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(sessionStorage.getItem(APP_STORAGE_KEYS.pwaUpdateReloadAttempt)).toBeNull());
    expect(active.update).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
  });

  it('only reloads once per release even if the worker remains waiting across page startup', async () => {
    environment.production = true;
    document.head.append(meta);
    vi.stubGlobal('MessageChannel', undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ buildId: ' new ' }) }));
    active.waiting = { postMessage: vi.fn(() => workers.dispatchEvent(new Event('controllerchange'))) };
    await fixture().initialize();
    expect(sessionStorage.getItem(APP_STORAGE_KEYS.pwaUpdateReloadAttempt)).toBe('old->new');
    await fixture().initialize();
    expect(active.waiting.postMessage).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each(['blocked', 'missing'])('uses navigation history to avoid a reload loop when session storage is %s', async state => {
    environment.production = true;
    document.head.append(meta);
    const blocked = () => { throw new Error('Storage disabled'); };
    vi.stubGlobal('sessionStorage', state === 'blocked' ? { getItem: blocked, setItem: blocked, removeItem: blocked } : undefined);
    vi.stubGlobal('performance', { getEntriesByType: vi.fn().mockReturnValueOnce([{ type: 'reload' }]).mockReturnValue([]) });
    vi.stubGlobal('MessageChannel', undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ buildId: 'next' }) }));
    active.waiting = { postMessage: vi.fn(() => workers.dispatchEvent(new Event('controllerchange'))) };
    await fixture().initialize();
    expect(reload).not.toHaveBeenCalled();
    await fixture().initialize();
    expect(reload).toHaveBeenCalledOnce();
    active.waiting = null;
    await fixture().initialize();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('activates a known new release in an embedded browser without either reload history API', async () => {
    environment.production = true;
    document.head.append(meta);
    const service = fixture();
    vi.stubGlobal('sessionStorage', undefined);
    vi.stubGlobal('performance', undefined);
    vi.stubGlobal('MessageChannel', undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ok: true, json: async () => ({buildId: 'updated'})}));
    active.waiting = {postMessage: vi.fn(() => workers.dispatchEvent(new Event('controllerchange')))};
    await service.initialize();
    expect(active.waiting.postMessage).toHaveBeenCalledWith({type: 'SKIP_WAITING'});
    expect(reload).toHaveBeenCalledOnce();
  });

  it('does not activate an unidentified worker when metadata is missing, invalid or offline', async () => {
    environment.production = true;
    active.waiting = { postMessage: vi.fn() };
    vi.stubGlobal('MessageChannel', undefined);
    const fetchVersion = vi.fn().mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ buildId: 123 }) })
      .mockRejectedValueOnce(new Error('Offline'));
    vi.stubGlobal('fetch', fetchVersion);
    await fixture().initialize();
    expect(fetchVersion).not.toHaveBeenCalled();
    document.head.append(meta);
    for (let i = 0; i < 3; i++) {
      sessionStorage.setItem(APP_STORAGE_KEYS.pwaUpdateReloadAttempt, 'old->next');
      await fixture().initialize();
      expect(sessionStorage.getItem(APP_STORAGE_KEYS.pwaUpdateReloadAttempt)).toBeNull();
    }
    expect(fetchVersion).toHaveBeenCalledTimes(3);
    expect(active.waiting.postMessage).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });
});
