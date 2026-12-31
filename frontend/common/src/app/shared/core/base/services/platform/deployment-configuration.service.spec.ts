import { DOCUMENT } from '@platform/document';
import { TestBed } from '@platform/testing';
import { NavigationEnd, Router, type Event } from '@platform/router';
import { EMPTY, Subject, of, throwError } from 'rxjs';
import { HttpClient } from '@platform/http';
import { RouteDelayService } from './route-delay.service';
import { environment } from '../../../../../../environments/environment';

import { DEFAULT_DEPLOYMENT_BRANDING, DEFAULT_DEPLOYMENT_CONFIGURATION } from '../../../contracts/platform/deployment-configuration.interface';
import { HttpDeploymentConfigurationService } from '../../../http/services/platform/deployment-configuration.service';
import { LocalDeploymentConfigurationService } from '../../../local/source/services/platform/deployment-configuration.service';
import { DeploymentConfigurationService } from './deployment-configuration.service';
import { SessionService } from '../accounts/session.service';

describe('DeploymentConfigurationService', () => {
  const loadLocalBranding = vi.fn();
  const createObjectUrl = vi.fn<(value: Blob) => string>();
  const revokeObjectUrl = vi.fn<(value: string) => void>();
  const metadataFixtures: Element[] = [];
  let initialDocumentTitle = '';
  let initialDeploymentTheme: string | undefined;
  let originalCreateObjectUrl: PropertyDescriptor | undefined;
  let originalRevokeObjectUrl: PropertyDescriptor | undefined;

  let routerEvents: Subject<Event>;
  let routerStub: { url: string; events: Subject<Event> };

  beforeEach(() => {
    routerEvents = new Subject<Event>();
    routerStub = { url: '/', events: routerEvents };
    loadLocalBranding.mockReset();
    createObjectUrl.mockReset();
    revokeObjectUrl.mockReset();
    createObjectUrl
      .mockReturnValueOnce('blob:deployment-manifest-1')
      .mockReturnValueOnce('blob:deployment-manifest-2');
    const documentRef = document;
    originalCreateObjectUrl = Object.getOwnPropertyDescriptor(
      documentRef.defaultView!.URL,
      'createObjectURL'
    );
    originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(
      documentRef.defaultView!.URL,
      'revokeObjectURL'
    );
    Object.defineProperty(
      documentRef.defaultView!.URL,
      'createObjectURL',
      { configurable: true, value: createObjectUrl }
    );
    Object.defineProperty(
      documentRef.defaultView!.URL,
      'revokeObjectURL',
      { configurable: true, value: revokeObjectUrl }
    );
    initialDocumentTitle = documentRef.title;
    initialDeploymentTheme =
      documentRef.documentElement.dataset['deploymentTheme'];
    addHeadFixture('meta', { name: 'description' });
    addHeadFixture('meta', { property: 'og:title' });
    addHeadFixture('meta', { property: 'og:site_name' });
    addHeadFixture('meta', { property: 'og:description' });
    addHeadFixture('meta', { property: 'og:url' });
    addHeadFixture('meta', { property: 'og:image' });
    addHeadFixture('meta', { property: 'og:image:secure_url' });
    addHeadFixture('meta', { property: 'og:image:type' });
    addHeadFixture('meta', { property: 'og:image:alt' });
    addHeadFixture('link', { rel: 'icon' });
    addHeadFixture('link', { rel: 'apple-touch-icon' });
    addHeadFixture('link', { rel: 'canonical' });
    addHeadFixture('link', {
      rel: 'manifest',
      href: 'manifest.webmanifest'
    });
    TestBed.configureTestingModule({
      providers: [
        DeploymentConfigurationService,
        { provide: Router, useValue: routerStub },
        {
          provide: LocalDeploymentConfigurationService,
          useValue: { loadBranding: loadLocalBranding }
        },
        {
          provide: HttpDeploymentConfigurationService,
          useValue: { loadBranding: vi.fn() }
        },
        {
          provide: SessionService,
          useValue: {
            currentSession: () => ({
              kind: 'demo',
              userId: 'operator-demo-dev'
            })
          }
        }
      ]
    });
  });

  it('keeps the public page through branding and drops article metadata on exit', () => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')!;
    link.dataset['page'] = '/hu/work/articles/test';
    link.href = 'https://example.test/hu/work/articles/test';
    document.title = 'Cikk';
    const service = TestBed.inject(DeploymentConfigurationService);
    routerStub.url = '/hu/work/articles/test?token=redacted';
    routerEvents.next(new NavigationEnd(1, '/', routerStub.url));
    service.applyBranding(DEFAULT_DEPLOYMENT_BRANDING);
    expect(document.title).toBe('Cikk');
    expect(link.href).toBe('https://example.test/hu/work/articles/test');
    routerStub.url = '/hu/work/articles/next';
    routerEvents.next(new NavigationEnd(2, '/', routerStub.url));
    service.applyPageMetadata('Next', 'Intro', '/image.webp', true);
    service.applyPageMetadata('Stale', 'Old', '/previous.webp', false);
    service.applyBranding(DEFAULT_DEPLOYMENT_BRANDING);
    expect(document.title).toBe('Next');
    expect(metaContent('meta[property="og:description"]')).toBe('Intro');
    routerEvents.next(new NavigationEnd(3, '/', '/home'));
    expect(document.title).toBe(DEFAULT_DEPLOYMENT_BRANDING.productName);
  });

  it('uses the current page at startup without query parameters or fragments', () => {
    routerStub.url = '/entry?redirect=%2Fgame#top';
    TestBed.inject(DeploymentConfigurationService);

    expect(linkHref('link[rel="canonical"]'))
      .toBe(new URL('entry', document.baseURI).href);
    expect(metaContent('meta[property="og:url"]'))
      .toBe(new URL('entry', document.baseURI).href);
  });

  it('follows the final redirected route and preserves it when branding changes', () => {
    const service = TestBed.inject(DeploymentConfigurationService);
    routerStub.url = '/privacy-policy?lang=en#consent';
    routerEvents.next(new NavigationEnd(1, '/old', routerStub.url));

    expect(linkHref('link[rel="canonical"]'))
      .toBe(new URL('privacy-policy', document.baseURI).href);
    service.applyBranding(DEFAULT_DEPLOYMENT_BRANDING);
    expect(linkHref('link[rel="canonical"]'))
      .toBe(new URL('privacy-policy', document.baseURI).href);
    expect(metaContent('meta[property="og:url"]'))
      .toBe(new URL('privacy-policy', document.baseURI).href);

    routerStub.url = '/terms';
    routerEvents.next({ id: 2, url: '/terms', type: 0, navigationTrigger: 'imperative', restoredState: null });
    expect(linkHref('link[rel="canonical"]')).toBe(new URL('privacy-policy', document.baseURI).href);
    routerEvents.next(new NavigationEnd(2, '/terms', '/terms'));
    expect(linkHref('link[rel="canonical"]'))
      .toBe(new URL('terms', document.baseURI).href);
    TestBed.resetTestingModule();
    routerEvents.next(new NavigationEnd(3, '/', '/'));
    expect(linkHref('link[rel="canonical"]'))
      .toBe(new URL('terms', document.baseURI).href);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    metadataFixtures.splice(0).forEach(element => element.remove());
    document.title = initialDocumentTitle;
    if (initialDeploymentTheme === undefined) {
      delete document.documentElement.dataset['deploymentTheme'];
    } else {
      document.documentElement.dataset['deploymentTheme'] =
        initialDeploymentTheme;
    }
    restoreUrlMethod('createObjectURL', originalCreateObjectUrl);
    restoreUrlMethod('revokeObjectURL', originalRevokeObjectUrl);
  });

  it('refreshes Messaging capability, retains the last configuration on transport failure and retries', async () => {
    loadLocalBranding.mockResolvedValue({ ...DEFAULT_DEPLOYMENT_CONFIGURATION, firebaseMessagingConfigured: true });
    const service = TestBed.inject(DeploymentConfigurationService);
    await service.initialize();
    expect(service.firebaseMessagingConfigured()).toBe(true);
    loadLocalBranding.mockResolvedValue({ ...DEFAULT_DEPLOYMENT_CONFIGURATION, firebaseMessagingConfigured: false });
    await service.reload();
    expect(service.firebaseMessagingConfigured()).toBe(false);
    loadLocalBranding.mockResolvedValue({ ...DEFAULT_DEPLOYMENT_CONFIGURATION, firebaseMessagingConfigured: true });
    await service.reload();
    loadLocalBranding.mockRejectedValue(new Error('unavailable'));
    await service.reload();
    expect(service.firebaseMessagingConfigured()).toBe(true);
    expect(service.loading()).toBe(false);
    loadLocalBranding.mockResolvedValue({ ...DEFAULT_DEPLOYMENT_CONFIGURATION, firebaseMessagingConfigured: false });
    await service.initialize();
    expect(service.firebaseMessagingConfigured()).toBe(false);
    expect(loadLocalBranding).toHaveBeenCalledTimes(5);
  });

  it('shares bootstrap configuration with later setup opens without reading the adapter again', async () => {
    let resolveConfiguration!: (value: typeof DEFAULT_DEPLOYMENT_CONFIGURATION) => void;
    loadLocalBranding.mockReturnValue(new Promise(resolve => resolveConfiguration = resolve));
    const service = TestBed.inject(DeploymentConfigurationService);
    const startup = service.initialize();
    const setup = service.initialize();
    expect(loadLocalBranding).toHaveBeenCalledOnce();
    resolveConfiguration({ ...DEFAULT_DEPLOYMENT_CONFIGURATION, firebaseMessagingConfigured: true });
    await Promise.all([startup, setup]);
    await service.initialize();
    expect(service.firebaseMessagingConfigured()).toBe(true);
    expect(loadLocalBranding).toHaveBeenCalledOnce();
  });

  it('uses the sized app icons rather than the small inline logo for the bundled brand', async () => {
    const service = TestBed.inject(DeploymentConfigurationService);

    service.applyBranding({ ...DEFAULT_DEPLOYMENT_BRANDING, productName: 'MyScoutee', logoUrl: 'assets/logo/heart.webp' });

    expect(linkHref('link[rel="apple-touch-icon"]'))
      .toBe('assets/icon/apple-touch-icon.png');

    const manifest = JSON.parse(await readBlob(createObjectUrl.mock.calls[0][0]));
    expect(manifest.icons).toEqual([192, 512].map(size => ({
      src: new URL(`assets/icon/android-chrome-${size}x${size}.webp`, document.baseURI).toString(),
      sizes: `${size}x${size}`,
      type: 'image/webp',
      purpose: 'any maskable'
    })));
  });

  it('loads one central branding value and applies runtime document branding', async () => {
    loadLocalBranding.mockResolvedValue({
      productName: 'Community Hub',
      homeLabel: 'Meet locally',
      logoUrl: 'https://cdn.example.test/community-hub.webp',
      logoCharacterIndex: null,

      socialLinks: [{
        provider: 'community',
        label: 'Community',
        url: 'https://community.example.test/',
        icon: null,
        handle: '@community'
      }],
      privacyContact: {
        configured: true,
        dataControllerName: 'Community Cooperative',
        privacyContactEmail: 'PRIVACY@EXAMPLE.TEST'
      },
      revision: 4
    });
    const service = TestBed.inject(DeploymentConfigurationService);

    const branding = await service.initialize();

    expect(branding).toEqual({
      productName: 'Community Hub',
      homeLabel: 'Meet locally',
      logoUrl: 'https://cdn.example.test/community-hub.webp',
      logoCharacterIndex: null,

      revision: 4
    });
    expect(service.branding()).toEqual(branding);
    expect(service.socialLinks()).toEqual([{
      provider: 'community',
      label: 'Community',
      url: 'https://community.example.test/',
      icon: null,
      handle: '@community'
    }]);
    expect(service.privacyContact()).toEqual({
      configured: true,
      dataControllerName: 'Community Cooperative',
      privacyContactEmail: 'privacy@example.test'
    });
    expect(TestBed.inject(DOCUMENT).documentElement.dataset['deploymentTheme'])
      .toBeUndefined();
    expect(TestBed.inject(DOCUMENT).title).toBe('Community Hub');
    expect(metaContent('meta[name="description"]')).toBe('Meet locally');
    expect(metaContent('meta[property="og:title"]')).toBe('Community Hub');
    expect(metaContent('meta[property="og:site_name"]')).toBe('Community Hub');
    expect(metaContent('meta[property="og:description"]')).toBe('Meet locally');
    expect(metaContent('meta[property="og:url"]'))
      .toBe(new URL('/', document.baseURI).toString());
    expect(metaContent('meta[property="og:image"]'))
      .toBe('https://cdn.example.test/community-hub.webp');
    expect(metaContent('meta[property="og:image:secure_url"]'))
      .toBe('https://cdn.example.test/community-hub.webp');
    expect(metaContent('meta[property="og:image:type"]')).toBe('image/webp');
    expect(metaContent('meta[property="og:image:alt"]'))
      .toBe('Community Hub logo');
    expect(linkHref('link[rel~="icon"]'))
      .toBe('https://cdn.example.test/community-hub.webp');
    expect(document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.type)
      .toBe('image/webp');
    expect(linkHref('link[rel="apple-touch-icon"]'))
      .toBe('https://cdn.example.test/community-hub.webp');
    expect(linkHref('link[rel="canonical"]'))
      .toBe(new URL('/', document.baseURI).toString());
    expect(linkHref('link[rel="manifest"]'))
      .toBe('blob:deployment-manifest-1');
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    const manifest = JSON.parse(
      await readBlob(createObjectUrl.mock.calls[0][0])
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      name: 'Community Hub',
      short_name: 'Community Hub',
      description: 'Meet locally',
      display: 'standalone',
      icons: [
        {
          src: 'https://cdn.example.test/community-hub.webp',
          type: 'image/webp',
          purpose: 'any'
        }
      ]
    });
    expect(loadLocalBranding).toHaveBeenCalledTimes(1);
    expect((manifest['icons'] as Record<string, unknown>[])[0]).not.toHaveProperty('sizes');

    service.applyBranding({
      ...branding,
      productName: 'Community Hub Next',
      homeLabel: 'Meet nearby',
      revision: 5
    });

    expect(linkHref('link[rel="manifest"]'))
      .toBe('blob:deployment-manifest-2');
    expect(revokeObjectUrl)
      .toHaveBeenCalledWith('blob:deployment-manifest-1');

    service.ngOnDestroy();

    expect(revokeObjectUrl)
      .toHaveBeenCalledWith('blob:deployment-manifest-2');
  });

  it('preserves an explicitly removed logo without publishing image metadata', async () => {
    loadLocalBranding.mockResolvedValue({
      productName: 'Community Hub',
      homeLabel: 'Meet locally',
      logoUrl: '',
      logoCharacterIndex: -1,

      socialLinks: [],
      privacyContact: {
        configured: false,
        dataControllerName: '',
        privacyContactEmail: ''
      },
      revision: 4
    });
    const service = TestBed.inject(DeploymentConfigurationService);

    const branding = await service.initialize();

    expect(branding.logoUrl).toBe('');
    expect(branding.logoCharacterIndex).toBe(-1);
    expect(metaContent('meta[property="og:image"]')).toBe('');
    expect(metaContent('meta[property="og:image:alt"]')).toBe('');
    expect(linkHref('link[rel~="icon"]')).toBeNull();
    expect(linkHref('link[rel="apple-touch-icon"]')).toBeNull();
    const manifest = JSON.parse(
      await readBlob(createObjectUrl.mock.calls[0][0])
    ) as Record<string, unknown>;
    expect(manifest['icons']).toEqual([]);
  });

  it('rejects an invalid persisted logo character index instead of repairing it', async () => {
    loadLocalBranding.mockResolvedValue({
      productName: 'Hub',
      homeLabel: 'Meet locally',
      logoUrl: 'assets/logo/heart.png',
      logoCharacterIndex: 3,

      socialLinks: [],
      privacyContact: {
        configured: false,
        dataControllerName: '',
        privacyContactEmail: ''
      },
      revision: 4
    });
    const service = TestBed.inject(DeploymentConfigurationService);

    await expect(service.initialize()).rejects.toThrow(
      'deployment.configuration.branding.logo.character.index.invalid'
    );
  });

  it('shows the default branding immediately and preserves cleared or invalid saved fields', () => {
    const service = TestBed.inject(DeploymentConfigurationService);
    expect(service.branding().productName).toBe('MyScoutee');
    expect(service.branding().logoUrl).toBe('assets/logo/heart.webp');
    const missing = service.applyBranding({ productName: '', homeLabel: '', logoUrl: '', logoCharacterIndex: null, revision: 1 });
    expect(missing.productName).toBe('');
    expect(missing.homeLabel).toBe('');
    expect(missing.logoUrl).toBe('');
    expect(missing.logoCharacterIndex).toBeNull();
    const invalid = service.applyBranding({ ...DEFAULT_DEPLOYMENT_BRANDING, productName: 'Configured', logoUrl: 'javascript:alert(1)' });
    expect(invalid.productName).toBe('Configured');
    expect(invalid.logoUrl).toBe('');
    expect(linkHref('link[rel~="icon"]')).toBeNull();
  });

  it.each([
    ['assets/logo/brand.PNG?version=2', 'image/png'],
    ['https://cdn.example.test/logo.jpeg#full', 'image/jpeg'],
    ['/images/photo.jpg', 'image/jpeg'],
    ['/animated.gif', 'image/gif'],
    ['/favicon.ico', 'image/x-icon'],
    ['data:image/png;base64,AA==', 'image/png'],
    ['https://cdn.example.test/image', '']
  ])('publishes metadata, browser icon and manifest media type for %s', async (logoUrl, type) => {
    const service = TestBed.inject(DeploymentConfigurationService);
    service.applyBranding({ ...DEFAULT_DEPLOYMENT_BRANDING, logoUrl });
    const absolute = new URL(logoUrl, document.baseURI).href;
    expect(metaContent('meta[property="og:image"]')).toBe(absolute);
    expect(metaContent('meta[property="og:image:type"]')).toBe(type);
    expect(document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.type).toBe(type);
    const manifest = JSON.parse(await readBlob(createObjectUrl.mock.calls[0][0]));
    expect(manifest.icons).toEqual([{ src: absolute, type: type || 'image/png', purpose: 'any' }]);
  });

  it('keeps the page usable when a network-path logo cannot resolve, then applies the corrected logo', () => {
    const service = TestBed.inject(DeploymentConfigurationService);
    service.applyBranding({ ...DEFAULT_DEPLOYMENT_BRANDING, productName: 'Neighborhood', logoUrl: '//[bad/image.png' });
    expect(document.title).toBe('Neighborhood');
    expect(metaContent('meta[property="og:image:secure_url"]')).toBe('');
    service.applyBranding({ ...DEFAULT_DEPLOYMENT_BRANDING, logoUrl: 'https://cdn.example.test/fixed.png' });
    expect(metaContent('meta[property="og:image"]')).toBe('https://cdn.example.test/fixed.png');
    expect(metaContent('meta[property="og:image:secure_url"]')).toBe('https://cdn.example.test/fixed.png');
  });

  it('discards malformed logo URLs and updates the theme and title without object URL support', () => {
    const service = TestBed.inject(DeploymentConfigurationService);
    addHeadFixture('meta', { name: 'theme-color' });
    Object.defineProperty(document.defaultView!.URL, 'createObjectURL', { configurable: true, value: undefined });
    const result = service.applyBranding({
      ...DEFAULT_DEPLOYMENT_BRANDING,
      productName: '  ' + 'P'.repeat(90), homeLabel: 'D'.repeat(130), logoUrl: 'malformed url'
    });
    expect(result.logoUrl).toBe('');
    expect(document.title).toBe('P'.repeat(80));
    expect(metaContent('meta[name="description"]')).toBe('D'.repeat(120));
    expect(metaContent('meta[name="theme-color"]')).toBeTruthy();
    expect(linkHref('link[rel="manifest"]')).toBe('manifest.webmanifest');
    expect(createObjectUrl).not.toHaveBeenCalled();
  });

  it('sends absolute branding to the controller and a separate waiting worker exactly once per revision', async () => {
    const browser = document.defaultView!.navigator;
    const original = Object.getOwnPropertyDescriptor(browser, 'serviceWorker');
    const controller = { postMessage: vi.fn() };
    const waiting = { postMessage: vi.fn() };
    const registration = { active: null as typeof controller | null, waiting };
    const ready = Promise.resolve(registration);
    Object.defineProperty(browser, 'serviceWorker', { configurable: true, value: { controller, ready } });
    try {
      const service = TestBed.inject(DeploymentConfigurationService);
      service.applyBranding({ ...DEFAULT_DEPLOYMENT_BRANDING, productName: 'First', logoUrl: '/brand.png' });
      await ready;
      const message = {
        type: 'DEPLOYMENT_BRANDING',
        branding: {
          productName: 'First', homeLabel: DEFAULT_DEPLOYMENT_BRANDING.homeLabel,
          logoUrl: new URL('/brand.png', document.baseURI).href
        }
      };
      expect(controller.postMessage).toHaveBeenCalledExactlyOnceWith(message);
      expect(waiting.postMessage).toHaveBeenCalledExactlyOnceWith(message);
      registration.active = controller;
      service.applyBranding({ ...DEFAULT_DEPLOYMENT_BRANDING, productName: 'Second', logoUrl: '' });
      await ready;
      expect(controller.postMessage).toHaveBeenCalledTimes(2);
      expect(controller.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        branding: expect.objectContaining({ productName: 'Second', logoUrl: '' })
      }));
      expect(waiting.postMessage).toHaveBeenCalledOnce();
    } finally {
      if (original) Object.defineProperty(browser, 'serviceWorker', original);
      else Reflect.deleteProperty(browser, 'serviceWorker');
    }
  });

  it('clears stale branding from an incomplete saved response even when the host omits the favicon', async () => {
    metadataFixtures.find(element => element.matches('link[rel="icon"]'))?.remove();
    const service = TestBed.inject(DeploymentConfigurationService);
    service.applyBranding({...DEFAULT_DEPLOYMENT_BRANDING, productName: 'Previous brand'});
    const {socialLinks, privacyContact} = DEFAULT_DEPLOYMENT_CONFIGURATION;
    loadLocalBranding.mockResolvedValueOnce({socialLinks, privacyContact, revision: 3});
    expect(await service.initialize()).toEqual({
      productName: '', homeLabel: '', logoUrl: '', logoCharacterIndex: null, revision: 3
    });
    expect(document.title).toBe('');
    expect(metaContent('meta[property="og:image"]')).toBe('');
    expect(linkHref('link[rel="apple-touch-icon"]')).toBeNull();
  });

  it('keeps new branding when worker startup rejects and publishes the next revision to the installing worker', async () => {
    const browser = document.defaultView!.navigator;
    const original = Object.getOwnPropertyDescriptor(browser, 'serviceWorker');
    const installing = {postMessage: vi.fn()};
    const worker = {ready: Promise.reject(new Error('registration failed')) as Promise<unknown>};
    Object.defineProperty(browser, 'serviceWorker', {configurable: true, value: worker});
    try {
      const service = TestBed.inject(DeploymentConfigurationService);
      service.applyBranding({...DEFAULT_DEPLOYMENT_BRANDING, productName: 'Offline'});
      await Promise.resolve();
      await Promise.resolve();
      expect(document.title).toBe('Offline');
      worker.ready = Promise.resolve({active: null, waiting: null, installing});
      service.applyBranding({...DEFAULT_DEPLOYMENT_BRANDING, productName: 'Restored'});
      await worker.ready;
      expect(installing.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: 'DEPLOYMENT_BRANDING', branding: expect.objectContaining({productName: 'Restored'})
      });
    } finally {
      if (original) Object.defineProperty(browser, 'serviceWorker', original);
      else Reflect.deleteProperty(browser, 'serviceWorker');
    }
  });

  function addHeadFixture(
    tagName: 'meta' | 'link',
    attributes: Record<string, string>
  ): void {
    const element = document.createElement(tagName);
    Object.entries(attributes).forEach(([name, value]) => {
      element.setAttribute(name, value);
    });
    document.head.prepend(element);
    metadataFixtures.push(element);
  }

  function metaContent(selector: string): string | null {
    return document.querySelector<HTMLMetaElement>(selector)
      ?.getAttribute('content') ?? null;
  }

  function linkHref(selector: string): string | null {
    return document.querySelector<HTMLLinkElement>(selector)
      ?.getAttribute('href') ?? null;
  }

  function restoreUrlMethod(
    name: 'createObjectURL' | 'revokeObjectURL',
    descriptor: PropertyDescriptor | undefined
  ): void {
    const urlApi = document.defaultView!.URL;
    if (descriptor) {
      Object.defineProperty(urlApi, name, descriptor);
    } else {
      delete (urlApi as unknown as Record<string, unknown>)[name];
    }
  }

  function readBlob(blob: Blob): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener(
        'load',
        () => resolve(`${reader.result ?? ''}`),
        { once: true }
      );
      reader.addEventListener(
        'error',
        () => reject(reader.error),
        { once: true }
      );
      reader.readAsText(blob);
    });
  }
});

describe('Remote deployment configuration', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('loads the configured endpoint with its timeout and rejects unavailable or failed responses', async () => {
    const get = vi.fn()
      .mockReturnValueOnce(of(DEFAULT_DEPLOYMENT_CONFIGURATION))
      .mockReturnValueOnce(EMPTY)
      .mockReturnValueOnce(throwError(() => new Error('offline')));
    const withRequestTimeout = vi.fn((_route: string, operation: Promise<unknown>) => operation);
    TestBed.configureTestingModule({ providers: [
      { provide: HttpClient, useValue: { get } },
      { provide: RouteDelayService, useValue: { withRequestTimeout } }
    ] });
    const service = TestBed.inject(HttpDeploymentConfigurationService);
    expect(await service.loadBranding()).toEqual(DEFAULT_DEPLOYMENT_CONFIGURATION);
    const base = (environment.apiBaseUrl ?? '/api').replace(/\/+$/, '');
    expect(get).toHaveBeenCalledExactlyOnceWith(base + '/deployment/configuration');
    expect(withRequestTimeout).toHaveBeenCalledExactlyOnceWith(
      '/deployment/configuration', expect.any(Promise), 'deployment.configuration.request.timeout'
    );
    await expect(service.loadBranding()).rejects.toThrow('deployment.configuration.response.unavailable');
    await expect(service.loadBranding()).rejects.toThrow('offline');
  });
});
