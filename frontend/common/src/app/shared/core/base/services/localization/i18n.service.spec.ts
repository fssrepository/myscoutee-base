import { application } from '@platform/options';
import { ExplanationGuideService } from '../help/explanation-guide.service';
import { DOCUMENT } from '@platform/document';
import { HttpClient } from '@platform/http';
import { signal } from '@platform/runtime';
import { TestBed } from '@platform/testing';
import { Subject, of, throwError } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import { I18nBundleRepository } from '../../repositories/localization/i18n-bundle.repository';
import { I18nService } from './i18n.service';
import { type AppSession, SessionService } from '../accounts/session.service';

describe('I18nService', () => {
  const get = vi.fn();
  const bundleRepository = {
    firstStoredBundle: vi.fn(),
    readStoredBundle: vi.fn(),
    writeStoredBundle: vi.fn()
  };
  const session = signal<AppSession | null>(null);
  let originalDataSource: 'local' | 'http';

  beforeEach(() => {
    originalDataSource = environment.activitiesDataSource;
    environment.activitiesDataSource = 'http';
    session.set(null);
    get.mockReset();
    bundleRepository.firstStoredBundle.mockReset().mockResolvedValue(null);
    bundleRepository.readStoredBundle.mockReset().mockResolvedValue(null);
    bundleRepository.writeStoredBundle.mockReset().mockResolvedValue(undefined);
    get.mockImplementation((url: string) => {
      if (url === 'assets/i18n/en.json') {
        return of({
          lang: 'en',
          version: 'static.1',
          messages: {
            'add.myscoutee.to.your.home.screen':
              'Add static {productName} to your home screen',
            'install.prompt.description':
              'Install static {productName} from your home screen'
          }
        });
      }
      if (url === `${environment.apiBaseUrl ?? '/api'}/i18n/bundle`) {
        return of({
          lang: 'en',
          version: 'remote.2',
          data: {
            'add.myscoutee.to.your.home.screen':
              'Add server {productName} to your home screen',
            'install.prompt.description':
              'Install server {productName} from your home screen'
          }
        });
      }
      throw new Error(`Unexpected i18n request: ${url}`);
    });

    TestBed.configureTestingModule({
      providers: [
        I18nService,
        { provide: HttpClient, useValue: { get } },
        { provide: I18nBundleRepository, useValue: bundleRepository },
        {
          provide: SessionService,
          useValue: {
            session: session.asReadonly(),
            currentSession: () => session()
          }
        }
      ]
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    environment.activitiesDataSource = originalDataSource;
    TestBed.inject(DOCUMENT).body.replaceChildren();
    TestBed.resetTestingModule();
  });

  it('coalesces a second initialization requested synchronously by the catalog provider', async () => {
    const service = TestBed.inject(I18nService);
    let joined: Promise<void> | undefined;
    bundleRepository.readStoredBundle.mockImplementationOnce(async () => {
      joined = service.initialize();
      return null;
    });
    const first = service.initialize();
    expect(joined).toBeInstanceOf(Promise);
    expect(service.initialize()).toBe(first);
    await Promise.all([first, joined]);
    expect(apiRequestCount()).toBe(1);
    expect(service.translate('install.prompt.description')).toContain('Install server');
  });

  it('adopts the current browser language for a public route without a catalog request', async () => {
    const service = TestBed.inject(I18nService);
    await service.useLandingLanguage(service.currentLanguage());
    expect(get).not.toHaveBeenCalled();
  });

  it('uses the public route language before startup requests without reloading it', async () => {
    application.landingLanguage = () => 'hu';
    try {
      const service = TestBed.inject(I18nService);
      expect(service.currentLanguage()).toBe('hu');
      await service.useLandingLanguage('hu');
      expect(get).not.toHaveBeenCalled();
      await service.useLandingLanguage('en');
      expect(service.currentLanguage()).toBe('en');
      expect(get).toHaveBeenCalled();
    } finally {
      delete application.landingLanguage;
    }
  });

  it('filters absent browser locales and uses the default endpoint before deployment settings arrive', async () => {
    const original = environment.apiBaseUrl;
    Reflect.deleteProperty(environment, 'apiBaseUrl');
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(JSON.parse('[null, " ", "en-GB"]'));
    try {
      const service = TestBed.inject(I18nService);
      await service.initialize();
      const [url, options] = get.mock.calls[0];
      expect(url).toBe('/api/i18n/bundle');
      expect(options.headers.get('Accept-Language')).toBe('en-GB');
      expect(service.translateParams('install.prompt.description', JSON.parse('{"productName":null}')))
        .toBe('Install server  from your home screen');
    } finally { environment.apiBaseUrl = original; }
  });

  it('skips missing source text from legacy caches while retaining neighboring aliases', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-US']);
    bundleRepository.readStoredBundle.mockResolvedValue({
      lang: 'en', version: '1', data: { missing: null, welcome: 'Welcome home' }
    });
    get.mockReturnValue(throwError(() => new Error('offline')));
    const service = TestBed.inject(I18nService);
    await service.initialize();
    expect(service.translateForLanguage('welcome', 'en')).toBe('Welcome home');
    expect(service.translateForLanguage('missing', 'en', 'Not available')).toBe('Not available');
  });

  it.each([{lang: '', data: { save: 'Missing locale' }}, {lang: 'en', data: {}}])(
    'does not replace the source catalog with an incomplete stored fallback %j', async stored => {
      vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['hu']);
      bundleRepository.firstStoredBundle.mockResolvedValue({ ...stored, version: '1' });
      get.mockReturnValue(throwError(() => new Error('offline')));
      const service = TestBed.inject(I18nService);
      await service.initialize();
      expect(service.currentLanguage()).toBe('en');
      expect(service.translateForLanguage('save', 'en', 'Save')).toBe('Save');
      expect(bundleRepository.writeStoredBundle).not.toHaveBeenCalled();
    });

  it('does not persist a late language asset after switching to HTTP catalogs', async () => {
    environment.activitiesDataSource = 'local';
    session.set({ kind: 'demo', userId: 'demo' });
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['hu']);
    const local = new Subject<unknown>();
    get.mockImplementation((url: string) => {
      if (url === 'assets/i18n/hu.json') return local;
      if (url === 'assets/i18n/en.json') return of(null);
      return of({ lang: 'hu', version: 'remote.2', data: { greeting: 'Szerver' } });
    });
    const service = TestBed.inject(I18nService);
    const ready = service.initialize();
    await vi.waitFor(() => expect(local.observed).toBe(true));
    environment.activitiesDataSource = 'http';
    local.next({ lang: 'hu', version: 'local.1', messages: { greeting: 'Helyi' } });
    local.complete();
    await ready;
    await vi.waitFor(() => expect(service.translate('greeting')).toBe('Szerver'));
    expect(bundleRepository.writeStoredBundle).toHaveBeenCalledExactlyOnceWith(
      'demo', expect.objectContaining({ lang: 'hu', version: 'remote.2' }));
  });

  it('formats operator timestamps in local time and handles missing dates', () => {
    const service = TestBed.inject(I18nService);
    const date = '2026-03-16T13:42:00Z';
    expect(service.formatLocalDateTime(date)).toBe(new Intl.DateTimeFormat(
      service.currentLanguage(), { dateStyle: 'medium', timeStyle: 'short' }
    ).format(new Date(date)));
    expect(service.formatLocalDateTime('invalid')).toBe('—');
    expect(service.formatLocalDateTime(null)).toBe('—');
  });

  it('uses Mongo-backed English install-prompt text in HTTP mode', async () => {
    const service = TestBed.inject(I18nService);

    service.initialize();

    await vi.waitFor(() => {
      expect(service.translateParams(
        'add.myscoutee.to.your.home.screen',
        { productName: 'Operator Brand' }
      )).toBe('Add server Operator Brand to your home screen');
      expect(service.translateParams(
        'install.prompt.description',
        { productName: 'Operator Brand' }
      )).toBe('Install server Operator Brand from your home screen');
    });
    expect(get).toHaveBeenCalledWith(
      `${environment.apiBaseUrl ?? '/api'}/i18n/bundle`,
      expect.objectContaining({
        params: expect.objectContaining({})
      })
    );
    expect(bundleRepository.writeStoredBundle).toHaveBeenCalledWith(
      'real',
      expect.objectContaining({
        lang: 'en',
        version: 'remote.2'
      })
    );
    expect(localAssetRequestCount()).toBe(0);
  });

  it('keeps the guide in the browser language while initialization waits for its catalog', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['hu-HU', 'en-US']);
    const response = new Subject<unknown>();
    get.mockImplementation((url, options) => {
      expect(url).toBe(`${environment.apiBaseUrl ?? '/api'}/i18n/bundle`);
      expect(options.params.get('lang')).toBe('hu');
      return response;
    });
    const service = TestBed.inject(I18nService);
    const loadGuide = vi.fn().mockResolvedValue({ activeRevision: null, revisions: [], guideFields: [], availableLanguages: [], auditTrail: [] });
    const guide = TestBed.runInInjectionContext(() => new ExplanationGuideService({
      isExplainableContext: () => true, loadState: loadGuide
    }));
    expect(service.currentLanguage()).toBe('hu');
    const ready = service.initialize();
    const initialized = vi.fn();
    void ready.then(initialized);
    guide.registerContext('landing.home');
    guide.openCurrent();
    await vi.waitFor(() => expect(apiRequestCount()).toBe(1));
    expect(initialized).not.toHaveBeenCalled();
    TestBed.tick();
    expect(loadGuide).toHaveBeenCalledExactlyOnceWith('landing.home', 'hu');
    response.next({ lang: 'hu', version: 'remote.hu.2', data: { greeting: 'Szia', 'network.offline': 'Nincs hálózat' } });
    response.complete();
    await ready;
    TestBed.tick();
    expect(service.translate('greeting')).toBe('Szia');
    expect(service.translate('network.offline')).toBe('Nincs hálózat');
    expect(service.currentLanguage()).toBe('hu');
    expect(document.documentElement.lang).toBe('hu');
    expect(loadGuide).toHaveBeenCalledTimes(1);
    expect(apiRequestCount()).toBe(1);
    expect(localAssetRequestCount()).toBe(0);
  });

  it.each(['real', 'demo'] as const)('processes the cached %s English catalog once across startup and unchanged validation', async scope => {
    if (scope === 'demo') session.set({ kind: 'demo', userId: 'demo-user' });
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-US']);
    const cached = { lang: 'en', version: application.catalogVersion, data: { greeting: `${scope} Hello` }, storedAt: 1 };
    bundleRepository.firstStoredBundle.mockImplementation(async () => structuredClone(cached));
    bundleRepository.readStoredBundle.mockImplementation(async (requestedScope, lang) => {
      expect(requestedScope).toBe(scope);
      return lang === 'en' ? structuredClone(cached) : null;
    });
    const response = new Subject<unknown>();
    get.mockImplementation((_url, options) => {
      expect(options.params.get('lang')).toBe('en');
      expect(options.params.get('version')).toBe(application.catalogVersion);
      return response;
    });
    const service = TestBed.inject(I18nService);
    const buildIndex = vi.spyOn(service as any, 'buildSourceKeyIndex');
    const initialized = service.initialize();
    try {
      await vi.waitFor(() => expect(apiRequestCount()).toBe(1));
      await initialized;
      expect(service.translate('greeting')).toBe(`${scope} Hello`);
      const validating = service.revalidate();
      response.next({ lang: 'en', version: application.catalogVersion, data: null });
      response.complete();
      await validating;
      expect(service.translate('greeting')).toBe(`${scope} Hello`);
      expect(buildIndex).toHaveBeenCalledOnce();
      expect(bundleRepository.writeStoredBundle).not.toHaveBeenCalled();
      expect(apiRequestCount()).toBe(1);
    } finally {
      response.complete();
    }
  });

  it('keeps English when it precedes Hungarian in the browser preferences', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-US', 'hu-HU']);
    const service = TestBed.inject(I18nService);
    await service.initialize();
    expect(service.currentLanguage()).toBe('en');
    expect(get.mock.calls.filter(([url]) => url === `${environment.apiBaseUrl ?? '/api'}/i18n/bundle`)
      .map(([, options]) => options.params.get('lang'))).toEqual(['en']);
    expect(localAssetRequestCount()).toBe(0);
  });

  it.each([
    ['local', 'en', ['en-GB', 'en-US', 'en', 'hu']],
    ['http', 'en', ['en-GB', 'en-US', 'en', 'hu']],
    ['local', 'hu', ['hu-HU', 'en-US']],
    ['http', 'hu', ['hu-HU', 'en-US']],
    ['local', 'en', []],
    ['http', 'en', []],
    ['local', 'en', ['ja-JP']],
    ['http', 'en', ['ja-JP']],
    ['local', 'hu', ['ja-JP', 'hu-HU']],
    ['http', 'hu', ['ja-JP', 'hu-HU']]
  ] as const)('uses only the preferred %s/%s catalog', async (mode, preferred, languages) => {
    environment.activitiesDataSource = mode;
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue([...languages]);
    if (!languages.length) vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('');
    get.mockImplementation((url: string, options) => {
      const lang = mode === 'http' ? options.params.get('lang') : url.endsWith('/hu.json') ? 'hu' : 'en';
      const messages = { greeting: `${lang} greeting` };
      return of({ lang, version: 'static.1', messages, data: messages });
    });
    const service = TestBed.inject(I18nService);
    await service.initialize();
    expect(service.currentLanguage()).toBe(preferred);
    const requestUrl = mode === 'local' ? `assets/i18n/${preferred}.json` : `${environment.apiBaseUrl ?? '/api'}/i18n/bundle`;
    expect(get.mock.calls.map(([url]) => url)).toEqual([requestUrl]);
    if (mode === 'http') {
      expect(get.mock.calls[0][1].params.get('lang')).toBe(preferred);
      expect(localAssetRequestCount()).toBe(0);
    }
  });

  it.each(['hu', 'en'] as const)('starts from the cached %s catalog while server revalidation is pending', async lang => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue([lang]);
    const cached = { lang, version: application.catalogVersion, data: { greeting: lang === 'hu' ? 'Szia' : 'Hello' }, storedAt: 1 };
    bundleRepository.firstStoredBundle.mockResolvedValue(cached);
    bundleRepository.readStoredBundle.mockImplementation(async (_scope, requested) => requested === lang ? cached : null);
    const response = new Subject<unknown>();
    get.mockReturnValue(response);
    const service = TestBed.inject(I18nService);
    const initialized = vi.fn();
    void service.initialize().then(initialized);
    try {
      await vi.waitFor(() => expect(apiRequestCount()).toBe(1));
      expect(service.translate('greeting')).toBe(cached.data.greeting);
      await vi.waitFor(() => expect(initialized).toHaveBeenCalledOnce(), { timeout: 100 });
      const refreshing = service.revalidate();
      expect(apiRequestCount()).toBe(1);
      response.next({ lang, version: cached.version, data: null });
      response.complete();
      await refreshing;
      expect(service.translate('greeting')).toBe(cached.data.greeting);
      expect(localAssetRequestCount()).toBe(0);
    } finally {
      response.complete();
    }
  });

  it('does not show a cached secondary language before the preferred catalog arrives', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['hu-HU', 'en-US']);
    const english = { lang: 'en', version: application.catalogVersion, data: { greeting: 'Hello' }, storedAt: 1 };
    bundleRepository.firstStoredBundle.mockResolvedValue(english);
    bundleRepository.readStoredBundle.mockImplementation(async (_scope, lang) => lang === 'en' ? english : null);
    const response = new Subject<unknown>();
    get.mockReturnValue(response);
    const service = TestBed.inject(I18nService);
    const initialized = vi.fn();
    const ready = service.initialize().then(initialized);
    await vi.waitFor(() => expect(apiRequestCount()).toBe(1));
    expect(get.mock.calls[0][1].params.get('lang')).toBe('hu');
    expect(service.currentLanguage()).toBe('hu');
    expect(service.translate('greeting')).toBe('greeting');
    expect(initialized).not.toHaveBeenCalled();
    response.next({ lang: 'hu', version: application.catalogVersion, data: { greeting: 'Szia' } });
    response.complete();
    await ready;
    expect(service.translate('greeting')).toBe('Szia');
    expect(service.currentLanguage()).toBe('hu');
    expect(apiRequestCount()).toBe(1);
    expect(localAssetRequestCount()).toBe(0);
  });

  it('uses the cached secondary language when the preferred catalog cannot be fetched', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['hu-HU', 'en-US']);
    const english = { lang: 'en', version: application.catalogVersion, data: { greeting: 'Hello' }, storedAt: 1 };
    bundleRepository.firstStoredBundle.mockResolvedValue(english);
    bundleRepository.readStoredBundle.mockImplementation(async (_scope, lang) => lang === 'en' ? english : null);
    get.mockReturnValue(throwError(() => new Error('offline')));
    const service = TestBed.inject(I18nService);
    await service.initialize();
    expect(service.currentLanguage()).toBe('en');
    expect(service.translate('greeting')).toBe('Hello');
    expect(apiRequestCount()).toBe(1);
    expect(localAssetRequestCount()).toBe(0);
  });

  it.each(['2026.10.21.1', '2026.10.20.2'])('waits for updated keys when the cached full version is %s', async version => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['hu']);
    const cached = { lang: 'hu', version, data: { greeting: 'Szia' }, storedAt: 1 };
    bundleRepository.firstStoredBundle.mockResolvedValue(cached);
    bundleRepository.readStoredBundle.mockResolvedValue(cached);
    const response = new Subject<unknown>();
    get.mockReturnValue(response);
    const service = TestBed.inject(I18nService);
    const initialized = vi.fn();
    const ready = service.initialize().then(initialized);
    await vi.waitFor(() => expect(apiRequestCount()).toBe(1));
    expect(initialized).not.toHaveBeenCalled();
    response.next({ lang: 'hu', version: application.catalogVersion, data: { greeting: 'Szia', 'network.offline': 'Nincs hálózat' } });
    response.complete();
    await ready;
    expect(service.translate('network.offline')).toBe('Nincs hálózat');
    expect(apiRequestCount()).toBe(1);
    expect(localAssetRequestCount()).toBe(0);
  });

  it('keeps the first source alias across whitespace and case variants', () => {
    const service = TestBed.inject(I18nService);
    const index = (service as any).buildSourceKeyIndex({
      ' first.key ': ' Hello   world ',
      second: 'hello world',
      third: 'HELLO WORLD',
      blank: '  '
    });
    expect(index).toEqual({
      'Hello world': 'first.key',
      'hello world': 'first.key',
      'HELLO WORLD': 'first.key'
    });
  });

  it('resolves source text aliases in explicit language translations', () => {
    const service = TestBed.inject(I18nService);
    (service as any).applySourceBundle({ 'action.save': 'Save changes' });
    (service as any).applyBundle('hu', 'test', { 'action.save': 'Módosítások mentése' });

    expect(service.translateForLanguage(' Save   changes ', 'hu')).toBe('Módosítások mentése');
    expect(service.translateForLanguage('Save changes', 'en')).toBe('Save changes');
    expect(service.translateForLanguage('action.save', 'hu')).toBe('Módosítások mentése');
    expect(service.translateForLanguage('Unknown label', 'hu', 'Fallback')).toBe('Fallback');
  });

  it('translates composite labels from the English source bundle', async () => {
    get.mockImplementation((url: string) => {
      const bundle = {
        'activity.rates.group.preferences': 'Preferences',
        given: 'Given'
      };
      if (url === 'assets/i18n/en.json') {
        return of({
          lang: 'en',
          version: 'static.1',
          messages: bundle
        });
      }
      if (url === `${environment.apiBaseUrl ?? '/api'}/i18n/bundle`) {
        return of({
          lang: 'en',
          version: 'remote.2',
          data: bundle
        });
      }
      throw new Error(`Unexpected i18n request: ${url}`);
    });
    const service = TestBed.inject(I18nService);

    service.initialize();

    await vi.waitFor(() => {
      expect(service.translate('activity.rates.group.preferences · Given'))
        .toBe('Preferences · Given');
    });
  });

  it.each(['real', 'demo'] as const)('reuses the %s EN/HU cache when complete catalog versions match', async scope => {
    if (scope === 'demo') session.set({ kind: 'demo', userId: 'demo-user' });
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['hu-HU', 'en-US']);
    const cached = {
      en: { lang: 'en', version: '2026.10.21.4', data: { greeting: `${scope} Hello` }, storedAt: 1 },
      hu: { lang: 'hu', version: '2026.10.21.4', data: { greeting: `${scope} Szia` }, storedAt: 1 }
    };
    bundleRepository.firstStoredBundle.mockResolvedValue(cached.hu);
    bundleRepository.readStoredBundle.mockImplementation(async (requestedScope, lang: keyof typeof cached) => {
      expect(requestedScope).toBe(scope);
      return cached[lang] ?? null;
    });
    get.mockImplementation((url, options) => {
      expect(url).toBe(`${environment.apiBaseUrl ?? '/api'}/i18n/bundle`);
      expect(options.params.get('version')).toBe('2026.10.21.4');
      return of({ lang: options.params.get('lang'), version: '2026.10.21.4', data: null });
    });
    const service = TestBed.inject(I18nService);
    service.initialize();
    await service.revalidate();
    expect(service.currentLanguage()).toBe('hu');
    expect(service.translate('greeting')).toBe(`${scope} Szia`);
    expect(apiRequestCount()).toBe(1);
    await service.ensureLanguageLoaded('en');
    expect(service.translateForLanguage('greeting', 'en')).toBe(`${scope} Hello`);
    expect(apiRequestCount()).toBe(2);
    expect(localAssetRequestCount()).toBe(0);
    expect(bundleRepository.writeStoredBundle).not.toHaveBeenCalled();
  });

  it('replaces cached entries and removes deleted keys when the complete version advances', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-US']);
    const cached = { lang: 'en', version: '2026.10.21.4', data: { greeting: 'Before', deleted: 'Old' }, storedAt: 1 };
    bundleRepository.readStoredBundle.mockResolvedValue(cached);
    get.mockImplementation((url, options) => {
      expect(url).toBe(`${environment.apiBaseUrl ?? '/api'}/i18n/bundle`);
      expect(options.params.get('version')).toBe('2026.10.21.4');
      return of({ lang: 'en', version: '2026.10.21.5', data: { greeting: 'After' } });
    });
    const service = TestBed.inject(I18nService);
    service.initialize();
    await service.revalidate();
    expect(service.translate('greeting')).toBe('After');
    expect(service.translate('deleted')).toBe('deleted');
    expect(bundleRepository.writeStoredBundle).toHaveBeenCalledWith('real', expect.objectContaining({
      version: '2026.10.21.5', data: { greeting: 'After' }
    }));
  });

  it('translates composite labels from the backend Hungarian bundle', async () => {
    vi.spyOn(window.navigator, 'languages', 'get')
      .mockReturnValue(['hu-HU', 'en-US']);
    get.mockImplementation((url: string, options?: { params?: { get(key: string): string | null } }) => {
      if (url !== `${environment.apiBaseUrl ?? '/api'}/i18n/bundle`) {
        throw new Error(`Unexpected i18n request: ${url}`);
      }
      const lang = options?.params?.get('lang');
      return lang === 'hu'
        ? of({
          lang: 'hu',
          version: 'remote.hu.2',
          data: {
            'activity.rates.group.preferences': 'Szimpátiák',
            given: 'Adott'
          }
        })
        : of({
          lang: 'en',
          version: 'remote.en.2',
          data: {
            'activity.rates.group.preferences': 'Preferences',
            given: 'Given'
          }
        });
    });
    const service = TestBed.inject(I18nService);

    service.initialize();

    await vi.waitFor(() => {
      expect(service.translate('activity.rates.group.preferences · Given'))
        .toBe('Szimpátiák · Adott');
    });
    expect(localAssetRequestCount()).toBe(0);
  });

  it('uses Mongo-backed Hungarian install-prompt text in HTTP mode', async () => {
    vi.spyOn(window.navigator, 'languages', 'get')
      .mockReturnValue(['hu-HU', 'en-US']);
    get.mockImplementation((url: string, options?: { params?: { get(key: string): string | null } }) => {
      if (url === 'assets/i18n/en.json') {
        return of({
          lang: 'en',
          version: 'static.en.1',
          messages: {
            'add.myscoutee.to.your.home.screen':
              'Add static {productName} to your home screen',
            'install.prompt.description':
              'Install static {productName} from your home screen'
          }
        });
      }
      if (url === 'assets/i18n/hu.json') {
        return of({
          lang: 'hu',
          version: 'static.hu.1',
          messages: {
            'add.myscoutee.to.your.home.screen':
              'Statikus {productName} hozzáadása',
            'install.prompt.description':
              'Statikus {productName} telepítése'
          }
        });
      }
      const lang = options?.params?.get('lang');
      return lang === 'hu'
        ? of({
          lang: 'hu',
          version: 'remote.hu.2',
          data: {
            'add.myscoutee.to.your.home.screen':
              'Szerveres {productName} hozzáadása',
            'install.prompt.description':
              'Szerveres {productName} telepítése'
          }
        })
        : of({
          lang: 'en',
          version: 'remote.en.2',
          data: {
            'add.myscoutee.to.your.home.screen':
              'Add server {productName} to your home screen',
            'install.prompt.description':
              'Install server {productName} from your home screen'
          }
        });
    });
    const service = TestBed.inject(I18nService);

    service.initialize();

    await vi.waitFor(() => {
      expect(service.translateParams(
        'add.myscoutee.to.your.home.screen',
        { productName: 'Operátor Márka' }
      )).toBe('Szerveres Operátor Márka hozzáadása');
      expect(service.translateParams(
        'install.prompt.description',
        { productName: 'Operátor Márka' }
      )).toBe('Szerveres Operátor Márka telepítése');
    });
    expect(bundleRepository.writeStoredBundle)
      .toHaveBeenCalledWith(
        'real',
        expect.objectContaining({ lang: 'hu', version: 'remote.hu.2' })
      );
    expect(localAssetRequestCount()).toBe(0);
  });

  it('does not use a local seed fallback in HTTP mode when Mongo is unavailable', async () => {
    get.mockImplementation((url: string) => {
      if (url === 'assets/i18n/en.json') {
        return of({
          lang: 'en',
          version: 'static.1',
          messages: {
            'add.myscoutee.to.your.home.screen':
              'Add static {productName} to your home screen',
            'install.prompt.description':
              'Install static {productName} from your home screen'
          }
        });
      }
      return throwError(() => new Error('Mongo bundle unavailable'));
    });
    const service = TestBed.inject(I18nService);

    service.initialize();

    await vi.waitFor(() => {
      expect(apiRequestCount()).toBeGreaterThanOrEqual(1);
    });
    expect(service.translate('install.prompt.description'))
      .toBe('install.prompt.description');
    expect(localAssetRequestCount()).toBe(0);
  });

  it('revalidates the backend bundle when a newly deployed translation key is missing', async () => {
    let latestBundleAvailable = false;
    get.mockImplementation((url: string) => {
      if (url !== `${environment.apiBaseUrl ?? '/api'}/i18n/bundle`) {
        throw new Error(`Unexpected i18n request: ${url}`);
      }
      return of(latestBundleAvailable
        ? {
          lang: 'en',
          version: 'remote.3',
          data: { 'event.editor.mingle.title': 'Mingle configuration' }
        }
        : {
          lang: 'en',
          version: 'remote.2',
          data: { existing: 'Existing translation' }
        });
    });
    const service = TestBed.inject(I18nService);
    service.initialize();

    await vi.waitFor(() => {
      expect(service.translate('existing')).toBe('Existing translation');
    });
    latestBundleAvailable = true;
    expect(service.translate('event.editor.mingle.title')).toBe('event.editor.mingle.title');

    await vi.waitFor(() => {
      expect(service.translate('event.editor.mingle.title')).toBe('Mingle configuration');
    });
    expect(apiRequestCount()).toBeGreaterThanOrEqual(2);
  });

  it('shares the initial bundle load with revalidation and missing-key requests', async () => {
    const response = new Subject<unknown>();
    get.mockReturnValue(response);
    const service = TestBed.inject(I18nService);
    service.initialize();
    await vi.waitFor(() => expect(apiRequestCount()).toBe(1));
    const refresh = service.revalidate();
    expect(service.translate('initial.translation.key')).toBe('initial.translation.key');
    expect((service as any).missingKeyRefreshTimer).toBeNull();
    expect(apiRequestCount()).toBe(1);
    response.next({lang:'en', version:'remote.2', data:{'initial.translation.key':'Ready'}});
    response.complete();
    await refresh;
    expect(service.translate('initial.translation.key')).toBe('Ready');
    expect(apiRequestCount()).toBe(1);
  });

  it('uses local seed bundles when the application has no backend', async () => {
    environment.activitiesDataSource = 'local';
    get.mockImplementation((url: string) => {
      if (url === 'assets/i18n/en.json') {
        return of({
          lang: 'en',
          version: 'static.1',
          messages: {
            'install.prompt.description':
              'Install static {productName} from your home screen'
          }
        });
      }
      throw new Error(`Unexpected i18n request: ${url}`);
    });
    const service = TestBed.inject(I18nService);

    service.initialize();

    await vi.waitFor(() => {
      expect(service.translateParams(
        'install.prompt.description',
        { productName: 'Local Brand' }
      )).toBe('Install static Local Brand from your home screen');
    });
    expect(apiRequestCount()).toBe(0);
    expect(localAssetRequestCount()).toBe(1);
  });

  it.each(['hu'])('loads only the browser language %s for the standalone landing', async lang => {
    environment.activitiesDataSource = 'local';
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue([lang, 'en-US']);
    get.mockImplementation(url => {
      expect(url).toBe(`assets/i18n/${lang}.json`);
      return of({ lang, version: 'static.1', messages: { greeting: `${lang} greeting` } });
    });
    const service = TestBed.inject(I18nService);
    await service.initialize();
    expect(service.currentLanguage()).toBe(lang);
    expect(service.translate('greeting')).toBe(`${lang} greeting`);
    expect(localAssetRequestCount()).toBe(1);
    expect(apiRequestCount()).toBe(0);
  });

  it('reloads from the isolated demo bundle when the HTTP session changes', async () => {
    get.mockImplementation((url: string) => {
      if (url === 'assets/i18n/en.json') {
        return of({
          lang: 'en',
          version: 'static.1',
          messages: { greeting: 'Static greeting' }
        });
      }
      const demo = session()?.kind === 'demo';
      return of({
        lang: 'en',
        version: demo ? 'demo.2' : 'real.2',
        data: { greeting: demo ? 'Demo greeting' : 'Real greeting' }
      });
    });
    const service = TestBed.inject(I18nService);
    service.initialize();
    await vi.waitFor(() => {
      expect(service.translate('greeting')).toBe('Real greeting');
    });

    session.set({ kind: 'demo', userId: 'demo-user' });
    TestBed.tick();

    await vi.waitFor(() => {
      expect(service.translate('greeting')).toBe('Demo greeting');
    });
    expect(bundleRepository.writeStoredBundle)
      .toHaveBeenCalledWith(
        'demo',
        expect.objectContaining({ lang: 'en', version: 'demo.2' })
      );
  });

  it('ignores a late response from the previous HTTP session', async () => {
    const realResponse = new Subject<{
      lang: string;
      version: string;
      data: Record<string, string>;
    }>();
    const demoResponse = new Subject<{
      lang: string;
      version: string;
      data: Record<string, string>;
    }>();
    get.mockImplementation((url: string) => {
      if (url === 'assets/i18n/en.json') {
        return of({
          lang: 'en',
          version: 'static.1',
          messages: { greeting: 'Static greeting' }
        });
      }
      return session()?.kind === 'demo'
        ? demoResponse
        : realResponse;
    });
    const service = TestBed.inject(I18nService);
    service.initialize();
    await vi.waitFor(() => {
      expect(apiRequestCount()).toBe(1);
    });

    session.set({ kind: 'demo', userId: 'demo-user' });
    TestBed.tick();
    await vi.waitFor(() => {
      expect(apiRequestCount()).toBe(2);
    });
    demoResponse.next({
      lang: 'en',
      version: 'demo.2',
      data: { greeting: 'Demo greeting' }
    });
    demoResponse.complete();
    await vi.waitFor(() => {
      expect(service.translate('greeting')).toBe('Demo greeting');
    });

    realResponse.next({
      lang: 'en',
      version: 'real.2',
      data: { greeting: 'Stale real greeting' }
    });
    realResponse.complete();
    await Promise.resolve();

    expect(service.translate('greeting')).toBe('Demo greeting');
  });

  describe('incremental DOM translation', () => {
    let dom: {
      installDomObserver(): void;
      applySourceBundle(messages: Record<string, string>): void;
      applyBundle(lang: string, version: string, messages: Record<string, string>): void;
      domObserver: MutationObserver | null;
      translateTextNode(node: Text): void;
    };
    let frames: FrameRequestCallback[];

    beforeEach(() => {
      frames = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
        frames.push(callback);
        return frames.length;
      });
      dom = TestBed.inject(I18nService) as unknown as typeof dom;
      dom.applySourceBundle({ save: 'Save', cancel: 'Cancel' });
      dom.applyBundle('hu', 'test', { save: 'Mentés', cancel: 'Mégse' });
      dom.installDomObserver();
    });

    afterEach(() => dom.domObserver?.disconnect());

    async function flushDom(): Promise<void> {
      await Promise.resolve();
      const pending = frames.splice(0);
      pending.forEach(callback => callback(0));
      await Promise.resolve();
    }

    it('translates nested text in a browser without a global NodeFilter', async () => {
      const doc = TestBed.inject(DOCUMENT);
      doc.body.innerHTML = '<button title="Cancel"><span>Save</span></button>';
      vi.stubGlobal('NodeFilter', undefined);
      try {
        await flushDom();
        expect(doc.querySelector('span')!.textContent).toBe('Mentés');
        expect(doc.querySelector('button')!.title).toBe('Mégse');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('translates inserted descendants and attributes without rescanning unchanged text', async () => {
      const document = TestBed.inject(DOCUMENT);
      document.body.innerHTML = '<span id="retained">Save</span>';
      await flushDom();
      await flushDom();
      const retained = document.getElementById('retained')!.firstChild as Text;
      const translate = vi.spyOn(dom, 'translateTextNode');
      const added = document.createElement('section');
      added.innerHTML = '<button title="Cancel"><span>Save</span></button>';
      document.body.append(added);
      await flushDom();
      expect(added.textContent).toBe('Mentés');
      expect(added.querySelector('button')!.title).toBe('Mégse');
      expect(translate.mock.calls.some(([node]) => node === retained)).toBe(false);
    });

    it('updates changed text and attributes and ignores a removed subtree', async () => {
      const document = TestBed.inject(DOCUMENT);
      document.body.innerHTML = '<button title="Save">Save</button>';
      await flushDom();
      await flushDom();
      const button = document.querySelector('button')!;
      button.firstChild!.textContent = 'Cancel';
      button.title = 'Cancel';
      const removed = document.createElement('span');
      removed.textContent = 'Save';
      document.body.append(removed);
      removed.remove();
      await flushDom();
      expect(button.textContent).toBe('Mégse');
      expect(button.title).toBe('Mégse');
      expect(removed.textContent).toBe('Save');
    });

    it('preserves numeric status text and skips attributes on controls detached before the next paint', async () => {
      const {body} = TestBed.inject(DOCUMENT);
      body.innerHTML = '<button>Save</button><output>12:34 · 47%</output><span>Cancel</span>';
      await flushDom();
      await flushDom();
      const button = body.querySelector('button')!;
      const status = body.querySelector('output')!;
      expect(status.textContent).toBe('12:34 · 47%');
      button.title = 'Cancel';
      button.remove();
      status.firstChild!.textContent = '12:35 · 50%';
      await flushDom();
      expect(button.title).toBe('Cancel');
      expect(status.textContent).toBe('12:35 · 50%');
      expect(body.querySelector('span')?.textContent).toBe('Mégse');
      body.append(button);
      await flushDom();
      expect(button.title).toBe('Mégse');
    });

    it('visits overlapping inserted subtrees once', async () => {
      const document = TestBed.inject(DOCUMENT);
      await flushDom();
      const translate = vi.spyOn(dom, 'translateTextNode');
      const parent = document.createElement('section');
      document.body.append(parent);
      const child = document.createElement('span');
      parent.append(child);
      child.textContent = 'Save';
      await flushDom();
      expect(child.textContent).toBe('Mentés');
      expect(translate.mock.calls.filter(([node]) => node === child.firstChild)).toHaveLength(1);
    });

    it('does not translate a body removed between scheduling the scan and the next paint', async () => {
      const { body, documentElement } = TestBed.inject(DOCUMENT);
      body.innerHTML = '<button title="Cancel">Save</button>';
      body.remove();
      try {
        await flushDom();
        expect(body.querySelector('button')!.title).toBe('Cancel');
        expect(body.textContent).toBe('Save');
      } finally {
        documentElement.append(body);
      }
      const button = body.querySelector('button')!;
      button.textContent = 'Cancel';
      await flushDom();
      expect(button.textContent).toBe('Mégse');
    });

    it('respects editable user text, code and rendering markers while translating adjacent controls', async () => {
      const { body } = TestBed.inject(DOCUMENT);
      await flushDom();
      const marker = document.createComment('Save');
      body.append(marker);
      const panel = document.createElement('section');
      panel.innerHTML = '<span class="user-name">Save</span><code title="Save">Cancel</code>'
        + '<span contenteditable="true">Save</span><button aria-label="Save">Cancel</button>';
      body.append(panel);
      await flushDom();
      expect(marker.data).toBe('Save');
      expect(panel.querySelector('.user-name')!.textContent).toBe('Save');
      expect(panel.querySelector('code')!.textContent).toBe('Cancel');
      expect(panel.querySelector('code')!.title).toBe('Save');
      expect(panel.querySelector('[contenteditable]')!.textContent).toBe('Save');
      expect(panel.querySelector('button')!.getAttribute('aria-label')).toBe('Mentés');
      expect(panel.querySelector('button')!.textContent).toBe('Mégse');
    });

    it('retranslates unchanged content when the language bundle changes', async () => {
      const document = TestBed.inject(DOCUMENT);
      document.body.innerHTML = '<button title="Cancel">Save</button>';
      await flushDom();
      await flushDom();
      dom.applyBundle('en', 'test', { save: 'Save', cancel: 'Cancel' });
      await flushDom();
      expect(document.querySelector('button')!.textContent).toBe('Save');
      expect(document.querySelector('button')!.title).toBe('Cancel');
    });
  });

  function apiRequestCount(): number {
    return get.mock.calls.filter(
      ([url]) => url === `${environment.apiBaseUrl ?? '/api'}/i18n/bundle`
    ).length;
  }

  function localAssetRequestCount(): number {
    return get.mock.calls.filter(
      ([url]) => `${url}`.startsWith('assets/i18n/')
    ).length;
  }

  describe('secondary catalogs and localized content', () => {
    beforeEach(() => {
      // Load catalogs through the public service while keeping DOM scans out
      // of the host page. Observer behavior has its own live document suite.
      TestBed.configureTestingModule({ providers: [
        { provide: DOCUMENT, useValue: document.implementation.createHTMLDocument('Catalog') }
      ] });
    });

    async function localized(hu: Record<string, string>, en: Record<string, string> = {}) {
      vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['hu-HU', 'en-GB']);
      get.mockImplementation((_url, { params }) => {
        const lang = params.get('lang');
        return of({ lang, version: '2026.1', data: lang === 'hu' ? hu : en });
      });
      const service = TestBed.inject(I18nService);
      await service.initialize();
      if (Object.keys(en).length) await service.ensureLanguageLoaded('en');
      return service;
    }

    it('loads the preferred catalog before a detached document has a root element', async () => {
      const detached = TestBed.inject(DOCUMENT);
      const root = detached.documentElement;
      root.remove();
      try {
        const service = await localized({ save: 'Mentés' });
        expect(service.translate('save')).toBe('Mentés');
      } finally {
        detached.appendChild(root);
      }
    });

    it('uses the deployment catalog and regional date format, keeping English aliases in the background', async () => {
      const oldLocales = application.locales;
      application.locales = { ...oldLocales, de: 'de-AT' };
      environment.activitiesDataSource = 'local';
      vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['de-AT', 'en-GB']);
      get.mockReturnValueOnce(of({ lang: 'de', version: '2', messages: { save: 'Speichern' } }))
        .mockReturnValueOnce(of({ lang: 'en', version: '1', messages: { save: 'Save' } }));
      try {
        const service = TestBed.inject(I18nService);
        await service.initialize();
        await service.ensureLanguageLoaded('en-GB');
        expect(get.mock.calls.map(([url]) => url)).toEqual(['assets/i18n/de.json', 'assets/i18n/en.json']);
        expect(service.currentLanguage()).toBe('de');
        expect(TestBed.inject(DOCUMENT).documentElement.lang).toBe('de');
        expect(service.translate('Save')).toBe('Speichern');
        expect(service.translateForLanguage('save', 'en')).toBe('Save');
        const when = new Date(Date.UTC(2026, 0, 9, 12));
        expect(service.translate('Jan 9, 2026')).toBe(new Intl.DateTimeFormat('de-AT', {
          year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'
        }).format(when));
      } finally {
        if (oldLocales === undefined) delete application.locales;
        else application.locales = oldLocales;
      }
    });

    it('does not let completion of a superseded revalidation start duplicate requests for the new session', async () => {
      const service = await localized({ title: 'Előző' });
      const stale = new Subject<unknown>(), current = new Subject<unknown>();
      get.mockReturnValueOnce(stale).mockReturnValueOnce(current);
      const refresh = service.revalidate();
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      session.set({ kind: 'demo', userId: 'demo-user' });
      TestBed.tick();
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
      const loading = service.revalidate();
      stale.next({ lang: 'hu', version: '6', data: { title: 'Elavult' } });
      stale.complete();
      await refresh;
      expect(service.revalidate()).toBe(loading);
      expect(service.translate('title')).toBe('Előző');
      current.next({ lang: 'hu', version: '1', data: { title: 'Demó' } });
      current.complete();
      await loading;
      expect(service.translate('title')).toBe('Demó');
      expect(get).toHaveBeenCalledTimes(3);
    });

    it.each(['source', 'translation', 'write'] as const)(
      'discards the local catalog if the demo ends during its %s step', async phase => {
        environment.activitiesDataSource = 'local';
        session.set({ kind: 'demo', userId: 'demo-user' });
        const lang = phase === 'source' ? 'en' : 'hu';
        vi.spyOn(navigator, 'languages', 'get').mockReturnValue([lang]);
        const old = { lang, version: '2', messages: { greeting: 'Old demo' } };
        const asset = new Subject<typeof old>();
        let resume!: () => void;
        const write = new Promise<void>(resolve => { resume = resolve; });
        if (phase === 'write') bundleRepository.writeStoredBundle.mockReturnValueOnce(write);
        get.mockImplementation((url: string) => {
          if (url.startsWith('assets/')) return phase === 'write' ? of(old) : asset;
          return of({ lang, version: '3', data: { greeting: 'Current deployment' } });
        });
        const service = TestBed.inject(I18nService);
        const first = service.initialize();
        await vi.waitFor(() => {
          expect(get.mock.calls[0]?.[0]).toBe('assets/i18n/' + lang + '.json');
          if (phase === 'write') expect(bundleRepository.writeStoredBundle).toHaveBeenCalledOnce();
        });
        environment.activitiesDataSource = 'http';
        session.set(null);
        TestBed.tick();
        await vi.waitFor(() => expect(service.translate('greeting')).toBe('Current deployment'));
        const revision = service.revision();
        asset.next(old);
        asset.complete();
        resume();
        await first;
        expect(service.revision()).toBe(revision);
        expect(service.translate('greeting')).toBe('Current deployment');
        expect(service.translateForLanguage('greeting', lang)).toBe('Current deployment');
        expect(bundleRepository.writeStoredBundle).toHaveBeenLastCalledWith('real',
          expect.objectContaining({ lang, version: '3' }));
        expect(bundleRepository.writeStoredBundle).toHaveBeenCalledTimes(phase === 'write' ? 2 : 1);
      }
    );

    it('starts in English without a browser language API and sends an explicit fallback preference', async () => {
      vi.stubGlobal('navigator', undefined);
      try {
        const service = TestBed.inject(I18nService);
        await service.initialize();
        expect(service.currentLanguage()).toBe('en');
        expect(get.mock.calls[0][1].headers.get('Accept-Language')).toBe('en');
        expect(service.translate('4 Mar 2026')).toBe('4 Mar 2026');
        expect(service.translateForLanguage(null, 'en')).toBe('');
        expect(service.translateForLanguage('  ', 'en', 'Not provided')).toBe('Not provided');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('uses the default date locale for a translated catalog without a regional override', async () => {
      get.mockReturnValueOnce(of({ lang: 'de', version: '2', data: { save: 'Speichern' } }))
        .mockReturnValueOnce(of({ lang: 'en', version: '1', data: { save: 'Save' } }));
      const oldLocales = application.locales;
      delete application.locales;
      try {
        const service = TestBed.inject(I18nService);
        await service.initialize();
        expect(service.currentLanguage()).toBe('de');
        expect(service.translate('4 Mar 2026')).toBe(new Intl.DateTimeFormat('en', {
          month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC'
        }).format(new Date(Date.UTC(2026, 2, 4, 12))));
      } finally {
        if (oldLocales !== undefined) application.locales = oldLocales;
      }
    });

    it('keeps the original calendar date when the browser locale formatter fails', async () => {
      const service = await localized({ title: 'Cím' });
      vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function () {
        throw new RangeError('Locale unavailable');
      });
      expect(service.translate('Mar 4, 2026')).toBe('Mar 4, 2026');
      expect(service.translate('title')).toBe('Cím');
    });

    it('sends the browser preference order and cache revalidation headers for both catalogs', async () => {
      const service = await localized({ save: 'Mentés' }, { save: 'Save' });
      expect(get.mock.calls.map(([, options]) => options.params.get('lang'))).toEqual(['hu', 'en']);
      for (const [, { headers }] of get.mock.calls) {
        expect(headers?.get('Accept-Language')).toBe('hu-HU,en-GB');
        expect(headers?.get('Cache-Control')).toBe('no-cache');
        expect(headers?.get('Pragma')).toBe('no-cache');
      }
      expect(service.currentLanguage()).toBe('hu');
      expect(TestBed.inject(DOCUMENT).documentElement.lang).toBe('hu');
    });

    it('keeps normalized secondary languages cached without activating another UI locale', async () => {
      const service = await localized({ action: 'Módosítás' }, { action: 'Edit' });
      get.mockReturnValue(of({ lang: 'de-DE', version: '3', data: { action: 'Bearbeiten' } }));
      await service.ensureLanguageLoaded('de-DE');
      await service.ensureLanguageLoaded('DE');
      await service.ensureLanguageLoaded('en-GB');
      await service.ensureLanguageLoaded('hu');
      await service.ensureLanguageLoaded(' ');
      expect(get).toHaveBeenCalledTimes(3);
      expect(service.translateForLanguage('Edit', 'de')).toBe('Bearbeiten');
      expect(service.translateForLanguage('action', 'en')).toBe('Edit');
      expect(service.translateForLanguage(null, 'de', 'Fallback')).toBe('Fallback');
      expect(service.translateForLanguage('Unknown', 'sk')).toBe('Unknown');
      expect(service.translate('Edit')).toBe('Módosítás');
      expect(service.currentLanguage()).toBe('hu');
    });

    it.each([
      ['2', '1'], ['2', '3'], ['2', null]
    ] as const)('loads local HU seed %s over cache %s only when newer', async (seedVersion, storedVersion) => {
      environment.activitiesDataSource = 'local';
      vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-US']);
      const local = { lang: 'hu', version: seedVersion, messages: { save: 'Friss' } };
      if (storedVersion) bundleRepository.readStoredBundle.mockResolvedValue({
        lang: 'hu', version: storedVersion, data: { save: 'Tárolt' }
      });
      get.mockReturnValue(of(local));
      const service = TestBed.inject(I18nService);
      await service.ensureLanguageLoaded('hu-HU');
      await service.ensureLanguageLoaded('hu');
      await service.revalidate();
      const newer = !storedVersion || Number(seedVersion) > Number(storedVersion);
      expect(service.translateForLanguage('save', 'hu')).toBe(newer ? 'Friss' : 'Tárolt');
      expect(service.currentLanguage()).toBe('en');
      expect(bundleRepository.writeStoredBundle).toHaveBeenCalledTimes(newer ? 1 : 0);
      expect(get).toHaveBeenCalledExactlyOnceWith('assets/i18n/hu.json', expect.anything());
    });

    it.each([
      { lang: 'en', version: '1', messages: { save: 'Save' } },
      { version: '1', messages: { save: 'Unknown language' } },
      { lang: 'hu', messages: { save: 'Missing version' } },
      { lang: 'hu', version: '', messages: { save: 'Mentés' } },
      { lang: 'hu', version: '1', messages: null }
    ])('ignores a mismatched or incomplete secondary seed %o and retries later', async seed => {
      environment.activitiesDataSource = 'local';
      vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en']);
      const service = TestBed.inject(I18nService);
      get.mockReturnValueOnce(of(seed)).mockReturnValueOnce(of({ lang: 'hu', version: '2', messages: { save: 'Mentés' } }));
      await service.ensureLanguageLoaded('hu');
      expect(service.translateForLanguage('save', 'hu', 'Unavailable')).toBe('Unavailable');
      expect(bundleRepository.writeStoredBundle).not.toHaveBeenCalled();
      await service.ensureLanguageLoaded('hu');
      expect(service.translateForLanguage('save', 'hu')).toBe('Mentés');
      expect(bundleRepository.writeStoredBundle).toHaveBeenCalledOnce();
    });

    it('keeps the secondary cache when the server sends an older version and avoids duplicate requests', async () => {
      vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en']);
      const service = TestBed.inject(I18nService);
      bundleRepository.readStoredBundle.mockResolvedValue({ lang: 'hu', version: '2026.10', data: { save: 'Tárolt' } });
      get.mockReturnValue(of({ lang: 'hu', version: '2026.9', data: { save: 'Régi' } }));
      await service.ensureLanguageLoaded('hu');
      await service.ensureLanguageLoaded('hu-HU');
      expect(get).toHaveBeenCalledOnce();
      expect(get.mock.calls[0][1].params.get('version')).toBe('2026.10');
      expect(service.translateForLanguage('save', 'hu')).toBe('Tárolt');
      expect(bundleRepository.writeStoredBundle).not.toHaveBeenCalled();
    });

    it('falls back to the next valid seed and does not replace newer local content', async () => {
      environment.activitiesDataSource = 'local';
      vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['hu', 'en']);
      bundleRepository.firstStoredBundle.mockResolvedValue({ lang: 'en', version: '4', data: { greeting: 'Current' } });
      get.mockReturnValueOnce(throwError(() => new Error('Missing local asset')))
        .mockReturnValueOnce(of({ lang: 'en', version: '3', messages: { greeting: 'Old' } }));
      const service = TestBed.inject(I18nService);
      await Promise.all([service.initialize(), service.initialize()]);
      expect(get.mock.calls.map(([url]) => url)).toEqual(['assets/i18n/hu.json', 'assets/i18n/en.json']);
      expect(service.translate('greeting')).toBe('Current');
      expect(bundleRepository.writeStoredBundle).not.toHaveBeenCalled();
    });

    it('ignores a stale English cache and missing labels when deploying a newer local source bundle', async () => {
      environment.activitiesDataSource = 'local';
      vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-US']);
      bundleRepository.readStoredBundle.mockResolvedValueOnce({
        lang: 'en', version: '2', data: {save: 'Old command'}, storedAt: 1
      });
      get.mockReturnValueOnce(of({lang: 'en', version: '3', messages: {save: 'Save changes', missing: null}}));
      const service = TestBed.inject(I18nService);
      await service.initialize();
      expect(service.translate('save')).toBe('Save changes');
      expect(service.translate('missing', 'Retry')).toBe('Retry');
      expect(bundleRepository.writeStoredBundle).toHaveBeenCalledExactlyOnceWith(
        'demo', expect.objectContaining({lang: 'en', version: '3', data: {save: 'Save changes'}})
      );
    });

    it('interpolates translated and fallback messages without swallowing unknown placeholders, whitespace or zeroes', async () => {
      const service = await localized({ profile: 'Profil', summary: '{{name}} {count} {unknown} {name}' }, { profile: 'Account' });
      expect(service.translateParams('summary', { name: 'Éva', count: 0 })).toBe('Éva 0 {unknown} Éva');
      expect(service.translateParams('Missing', { count: 0 }, 'Selected {count}')).toBe('Selected 0');
      expect(service.translate('Missing', 'Account')).toBe('Profil');
      expect(service.translate(undefined, 'None')).toBe('None');
      expect(service.translate(null)).toBe('');
      expect(service.translate('   ')).toBe('   ');
      expect(service.translate('  Account, Alice ')).toBe('  Profil, Alice ');
      expect(service.translate('Account · Alice')).toBe('Profil · Alice');
    });

    it('formats dates in the active locale without shifting calendar days and keeps invalid date fragments literal', async () => {
      const service = await localized({ save: 'Mentés' });
      const day = new Date(Date.UTC(2026, 2, 4, 12));
      const format = (weekday?: 'short') => new Intl.DateTimeFormat('hu-HU', {
        weekday, year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'
      }).format(day);
      expect(service.translate('Wed, Mar 4, 2026')).toBe(format('short'));
      expect(service.translate('Mar 4, 2026')).toBe(format());
      expect(service.translate('4 Mar 2026')).toBe(format());
      for (const input of ['0 Jan 2026', 'Mar 32, 2026', 'Sun, Feb 0, 2026', 'Not a date']) {
        expect(service.translate(input)).toBe(input);
      }
    });

    it('formats binary file size boundaries and preserves localized fractional values', async () => {
      const service = await localized({ save: 'Mentés' });
      expect(service.formatBytes(Number.NaN)).toBe('0 B');
      expect(service.formatBytes(-50)).toBe('0 B');
      expect(service.formatBytes(1023)).toBe('1023 B');
      expect(service.formatBytes(1024)).toBe('1 KB');
      expect(service.formatBytes(1.5 * 1024 ** 2)).toBe('1,5 MB');
      expect(service.formatBytes(11.9 * 1024 ** 3)).toBe('12 GB');
      expect(service.formatBytes(2 * 1024 ** 4)).toBe('2 TB');
    });

    it('translates activity counts, parameters, reports and percentage labels while retaining names and counts', async () => {
      const service = await localized({
        privacy: 'Adatvédelem', files: 'Fájlok', 'admin.params.summary.updated': '{section} frissítve',
        'admin.params.summary.reverted': '{section} visszaállítva v{version}',
        'feedback.items.pending.count': '{pending} / {total} függőben', 'minimum.characters.left.count': 'Még {left} kell a {min} karakterhez',
        'saved.contacts.count': '{count} kapcsolat', 'methods.count': '{count} mód', 'members.count': '{count} tag',
        'no.filtered.items': 'Nincs találat ({item})', 'reporter.reported.target': '{reporter} bejelentette {target} profilját',
        'signals.count': '{count} jel'
      }, { privacy: 'Privacy', files: 'Files' });
      const messages = [
        ['Updated Privacy parameters.', 'Adatvédelem frissítve'],
        ['Updated Custom parameters.', 'Custom frissítve'],
        ['Reverted Privacy parameters to version 14.', 'Adatvédelem visszaállítva v14'],
        ['Reverted Custom parameters to version 2.', 'Custom visszaállítva v2'],
        ['3/7 feedback items pending.', '3 / 7 függőben'],
        ['Minimum 12 characters (4 left).', 'Még 4 kell a 12 karakterhez'],
        ['1 saved contact', '1 kapcsolat'], ['3 methods', '3 mód'], ['0 members', '0 tag'],
        ['No Files items in this filter.', 'Nincs találat (Fájlok)'],
        ['No Photos items in this filter.', 'Nincs találat (Photos)'],
        ['Alice reported Pat', 'Alice bejelentette Pat profilját'],
        ['4 signals', '4 jel'], ['Files 20%', 'Fájlok 20%'], ['Unknown 80%', 'Unknown 80%'],
        ['Single received · Ann', 'Single received · Ann']
      ];
      for (const [source, expected] of messages) expect(service.translate(source), source).toBe(expected);
    });

    it('keeps the original source for dynamic phrases missing from both catalogs', async () => {
      const service = await localized({ save: 'Mentés' }, { save: 'Save' });
      for (const source of ['1/2 feedback item pending.', 'Minimum 9 characters (7 left).', '1 saved contact',
        '2 methods', '3 members', 'No Photo items in this filter.', 'Alice reported Pat', '2 signals',
        '3 sections · Yesterday', '2 sections', 'Active explanation v2', 'Rule was not found.',
        'Updated Privacy parameters.', 'Reverted Privacy parameters to version 14.']) {
        expect(service.translate(source)).toBe(source);
      }
    });

    it('translates document editor states, revision actions and section counts without changing revision numbers or timestamps', async () => {
      const service = await localized({
        'sections.count': '{count} szakasz', 'active.help.version': 'Súgó v{version}',
        'no.active.privacy.revision': 'Nincs aktív adatvédelmi változat',
        'loading.terms.revisions': 'Feltételek betöltése', 'no.explanation.revisions': 'Nincs magyarázat',
        'create.revision.to.enable.help.popup': 'Készíts súgóváltozatot.',
        'privacy.revisions': 'Adatvédelmi változatok', 'terms.popup.header': 'A feltételek fejléce',
        'explanation.description': 'Magyarázat leírása', 'help.section.title': 'Súgócím',
        'add.privacy.section': 'Adatvédelmi szakasz hozzáadása', 'remove.terms.section': 'Feltétel törlése',
        'toggle.explanation.section': 'Magyarázat váltása', 'unable.to.save.help.revisions': 'Sikertelen mentés.',
        'unable.to.load.terms.revisions': 'Sikertelen betöltés.'
      });
      const messages = [
        ['3 sections · Yesterday', '3 szakasz · Yesterday'], ['1 section', '1 szakasz'],
        ['Active help v14', 'Súgó v14'], ['No active privacy revision', 'Nincs aktív adatvédelmi változat'],
        ['Loading terms revisions', 'Feltételek betöltése'], ['No explanation revisions', 'Nincs magyarázat'],
        ['Create a revision to enable the help popup.', 'Készíts súgóváltozatot.'],
        ['Privacy revisions', 'Adatvédelmi változatok'], ['Terms popup header', 'A feltételek fejléce'],
        ['Explanation description', 'Magyarázat leírása'], ['Help section title', 'Súgócím'],
        ['Add privacy section', 'Adatvédelmi szakasz hozzáadása'], ['Remove terms section', 'Feltétel törlése'],
        ['Toggle explanation section', 'Magyarázat váltása'], ['Unable to save help revision.', 'Sikertelen mentés.'],
        ['Unable to load terms revisions.', 'Sikertelen betöltés.']
      ];
      for (const [source, expected] of messages) expect(service.translate(source), source).toBe(expected);
    });

    it('localizes job progress from the worker including nested messages and independent counters', async () => {
      const details = {
        'manual.requested': 'Kézi indítás', 'running.for': '{detail} ({seconds} mp)',
        'loaded.records': '{events} esemény', 'queried.no.eligible': '{queries} keresés találat nélkül',
        'queried.candidates': '{users} jelölt, {queries} lekérdezés', 'no.candidate.graph': 'Nincs gráf ({queries})',
        'built.candidate.graph': 'Kész gráf ({queries})', 'starting.assignment': '{subEvents} részesemény',
        'processing.sub.event': 'Fut {current}/{total}', 'skipped.sub.event': 'Kihagyva {current}/{total}',
        'processed.sub.event': 'Rész {current}/{total}, {users} jelölt, {queries} keresés',
        'processed.events': 'Kész {current}/{total}, {users} jelölt, {queries} keresés',
        finalizing: 'Befejezés {queries} keresés után', generated: '{users} fő, {plans} terv',
        'counter.expired': '{sources} forrás, {updatedUsers}/{affectedUsers} fő, {eventRecords} esemény, {ticketRecords} jegy',
        'checkout.marked': '{count} lejárt tétel', 'payment.card.expiry.completed': '{count} lejárt kártya'
      };
      const service = await localized(Object.fromEntries(
        Object.entries(details).map(([key, value]) => ['admin.jobs.run.detail.' + key, value])
      ));
      const messages = [
        ['Manual start requested. Running for 4s.', 'Kézi indítás (4 mp)'],
        ['New job. Running for 8s.', 'New job. (8 mp)'],
        ['Loaded 3 event record(s).', '3 esemény'],
        ['\tLoaded 0 event record(s).\n', '\t0 esemény\n'],
        ['Generated 0 random group plan(s) for 10 user(s).', '10 fő, 0 terv'],
        ['Processed 1/2 random event(s), 0 candidate user(s), 4 backend lookup(s).', 'Kész 1/2, 0 jelölt, 4 keresés'],
        ['Generated 3 random group plan(s) for user(s).', 'Generated 3 random group plan(s) for user(s).'],
        ['Queried 5 backend lookup(s); event has no eligible accepted members.', '5 keresés találat nélkül'],
        ['Queried 3 backend lookup(s); found 5 candidate user(s).', '5 jelölt, 3 lekérdezés'],
        ['No candidate user graph was available after 3 backend lookup(s).', 'Nincs gráf (3)'],
        ['Built candidate user graph after 4 backend lookup(s).', 'Kész gráf (4)'],
        ['Starting random assignment for 3 sub-event(s).', '3 részesemény'],
        ['Processing sub-event 1/5.', 'Fut 1/5'], ['Skipped sub-event 3/7; no target groups.', 'Kihagyva 3/7'],
        ['Processed sub-event 3/6, 8 candidate user(s), 10 backend lookup(s).', 'Rész 3/6, 8 jelölt, 10 keresés'],
        ['Processed 3/4 random event(s), 6 candidate user(s), 7 backend lookup(s).', 'Kész 3/4, 6 jelölt, 7 keresés'],
        ['Finalizing random event groups after 2 backend lookup(s).', 'Befejezés 2 keresés után'],
        ['Generated 2 random group plan(s) for 4 user(s).', '4 fő, 2 terv'],
        ['Expired 1 event source(s), refreshed 2/3 affected user counter document(s), marked 4 event record(s), and marked 5 ticket record(s).',
          '1 forrás, 2/3 fő, 4 esemény, 5 jegy'],
        ['Marked 7 expired checkout basket item(s) as deleted.', '7 lejárt tétel'],
        ['Expired and queued notifications for 2 saved payment card(s).', '2 lejárt kártya']
      ];
      for (const [source, expected] of messages) expect(service.translate(source), source).toBe(expected);
    });

    it.each(['source', 'preferred', 'write'] as const)(
      'discards the previous account catalog if login changes while the %s operation is in flight', async phase => {
        const lang = phase === 'source' ? 'en' : 'hu';
        vi.spyOn(navigator, 'languages', 'get').mockReturnValue([lang]);
        const stale = { lang, version: '4', data: { greeting: 'Prior account' } };
        const demo = { lang, version: '1', data: { greeting: 'Current demo' } };
        let finish!: () => void;
        const delayed = new Promise(resolve => { finish = () => resolve(stale); });
        const pending = phase === 'source' ? bundleRepository.readStoredBundle
          : phase === 'preferred' ? bundleRepository.firstStoredBundle : bundleRepository.writeStoredBundle;
        pending.mockReturnValueOnce(delayed);
        get.mockImplementation(() => of(session()?.kind === 'demo' ? demo : stale));
        const service = TestBed.inject(I18nService);
        const first = service.initialize();
        await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
        session.set({ kind: 'demo', userId: 'demo-user' });
        TestBed.tick();
        await vi.waitFor(() => expect(service.translate('greeting')).toBe('Current demo'));
        finish();
        await first;
        expect(service.translate('greeting')).toBe('Current demo');
        expect(service.translateForLanguage('greeting', lang)).toBe('Current demo');
        expect(bundleRepository.writeStoredBundle).toHaveBeenCalledWith('demo', expect.objectContaining(demo));
      });

    it.each(['first download', 'cached upgrade'] as const)(
      'does not overwrite a live secondary language after a delayed demo catalog write (%s)', async mode => {
        environment.activitiesDataSource = 'local';
        session.set({ kind: 'demo', userId: 'demo-user' });
        vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-GB']);
        get.mockImplementation((url: string, { params }) => {
          if (url === 'assets/i18n/en.json') return of({ lang: 'en', version: '1', messages: { title: 'Demo' } });
          if (url === 'assets/i18n/hu.json') return of({ lang: 'hu', version: '2', messages: { title: 'Demó' } });
          const lang = params.get('lang');
          return of({ lang, version: '5', data: { title: lang === 'hu' ? 'Éles' : 'Live' } });
        });
        const service = TestBed.inject(I18nService);
        await service.initialize();
        if (mode === 'cached upgrade') {
          bundleRepository.readStoredBundle.mockResolvedValueOnce({
            lang: 'hu', version: '1', data: { title: 'Régi demó' }
          });
        }
        let finish!: () => void;
        const writing = new Promise<void>(resolve => { finish = resolve; });
        bundleRepository.writeStoredBundle.mockReturnValueOnce(writing);
        const secondary = service.ensureLanguageLoaded('hu');
        await vi.waitFor(() => expect(bundleRepository.writeStoredBundle).toHaveBeenLastCalledWith(
          'demo', expect.objectContaining({ lang: 'hu', version: '2' })
        ));
        environment.activitiesDataSource = 'http';
        session.set(null);
        TestBed.tick();
        await vi.waitFor(() => expect(service.translate('title')).toBe('Live'));
        await service.ensureLanguageLoaded('hu');
        expect(service.translateForLanguage('title', 'hu')).toBe('Éles');
        finish();
        await secondary;
        expect(service.translateForLanguage('title', 'hu')).toBe('Éles');
        expect(service.translate('title')).toBe('Live');
      }
    );

    it.each(['cached', 'validation'] as const)(
      'does not carry a secondary catalog across a session change during its %s lookup', async phase => {
        const service = await localized({ title: 'Tag' });
        let finish!: () => void;
        const delayed = new Promise(resolve => { finish = () => resolve({
          lang: 'de', version: '9', data: { title: 'Privat' }
        }); });
        bundleRepository.readStoredBundle.mockClear();
        if (phase === 'validation') bundleRepository.readStoredBundle.mockResolvedValueOnce(null);
        bundleRepository.readStoredBundle.mockReturnValueOnce(delayed);
        const other = service.ensureLanguageLoaded('de');
        await vi.waitFor(() => expect(bundleRepository.readStoredBundle).toHaveBeenCalledTimes(phase === 'cached' ? 1 : 2));
        get.mockReturnValue(of({ lang: 'hu', version: '2', data: { title: 'Demó' } }));
        session.set({ kind: 'demo', userId: 'demo-user' });
        TestBed.tick();
        await vi.waitFor(() => expect(service.translate('title')).toBe('Demó'));
        finish();
        await other;
        expect(service.translateForLanguage('title', 'de', 'Unavailable')).toBe('Unavailable');
        expect(service.translate('title')).toBe('Demó');
        expect(get).toHaveBeenCalledTimes(2);
      });

    it('does not request unconfigured local languages or accept an empty language code from the server', async () => {
      vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
      const service = TestBed.inject(I18nService);
      environment.activitiesDataSource = 'local';
      await service.ensureLanguageLoaded('zz');
      expect(get).not.toHaveBeenCalled();
      environment.activitiesDataSource = 'http';
      get.mockReturnValueOnce(of({ lang: ' ', data: { sample: 'Invalid' } }))
        .mockReturnValueOnce(of({ data: { sample: 'Mentés' } }));
      await service.ensureLanguageLoaded('hu');
      expect(service.translateForLanguage('sample', 'hu')).toBe('sample');
      await service.ensureLanguageLoaded('hu');
      expect(service.translateForLanguage('sample', 'hu')).toBe('Mentés');
      expect(bundleRepository.writeStoredBundle).toHaveBeenCalledExactlyOnceWith('real',
        expect.objectContaining({ lang: 'hu', version: '0' }));
    });

    it('uses the single browser language when the preferred language list is empty', async () => {
      vi.spyOn(navigator, 'languages', 'get').mockReturnValue([]);
      vi.spyOn(navigator, 'language', 'get').mockReturnValue(' hu-HU ');
      const service = TestBed.inject(I18nService);
      get.mockReturnValueOnce(of({ lang: 'hu', version: '2', data: { save: 'Mentés' } }));
      await service.initialize();
      expect(get.mock.calls[0][1].headers.get('Accept-Language')).toBe('hu-HU');
      expect(service.translate('save')).toBe('Mentés');
      expect(service.translateForLanguage('save', 'hu-HU')).toBe('Mentés');
      expect(service.translateForLanguage('save', 'en', 'Not loaded')).toBe('Not loaded');
    });

    it('refreshes an unchanged secondary catalog using the stored version when the backend returns no body', async () => {
      const service = await localized({ title: 'Cím' });
      const stored = { lang: 'de', version: 'v4', data: { title: 'Titel' } };
      bundleRepository.readStoredBundle.mockResolvedValueOnce(null).mockResolvedValueOnce(stored);
      get.mockReturnValueOnce(of(null));
      await service.ensureLanguageLoaded('de');
      expect(get.mock.calls.at(-1)?.[1].params.get('version')).toBe('v4');
      expect(service.translateForLanguage('title', 'de')).toBe('Titel');
      expect(service.translate('title')).toBe('Cím');
      expect(bundleRepository.writeStoredBundle).toHaveBeenCalledTimes(1);
    });
  });
});
