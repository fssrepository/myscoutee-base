import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, UrlTree, type ActivatedRouteSnapshot, type CanActivateFn, type RouterStateSnapshot } from '@angular/router';
import { routes } from './app.routes';
import { environment } from '@common/environments/environment';
import { SeedStaticContentService } from '@common/app/shared/core/local/seed/services/platform/static-content.service';
import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { UsersService } from '@common/app/shared/core/base/services/accounts/users.service';
import { PrivacyPolicyService } from '@common/app/shared/core/base/services/help/privacy-policy.service';
import { SeedDemoBootstrapService } from '@common/app/shared/core/local/seed/services/platform/demo-bootstrap.service';

const authorizationRoute = routes.find(route => route.path === 'mcp/authorize')!;
const guard = authorizationRoute.canActivate![0] as CanActivateFn;
const requestUrl = '/mcp/authorize?state=return%20%26%20profile&client_id=fixture';

describe('MCP authorization refusal routes', () => {
  const ensureSession = vi.fn();
  const loadUserById = vi.fn();
  const prepareOpen = vi.fn();
  const loadConsent = vi.fn();
  const ensureDemoSelectorReady = vi.fn();

  function configure(localModeEnabled: boolean) {
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: SessionService, useValue: { ensureSession } },
      { provide: UsersService, useValue: {
        localModeEnabled, peekCurrentUser: () => null, loadUserById
      } },
      { provide: PrivacyPolicyService, useValue: { prepareOpen, loadConsent } },
      { provide: SeedDemoBootstrapService, useValue: { ensureDemoSelectorReady } }
    ] });
  }

  async function activate() {
    return TestBed.runInInjectionContext(() => guard(
      { routeConfig: authorizationRoute, data: authorizationRoute.data } as ActivatedRouteSnapshot,
      { url: requestUrl } as RouterStateSnapshot
    ));
  }

  beforeEach(() => {
    vi.resetAllMocks();
    ensureSession.mockResolvedValue({ kind: 'demo', userId: 'fixture-user' });
    ensureDemoSelectorReady.mockResolvedValue(undefined);
  });
  afterEach(() => TestBed.resetTestingModule());

  it('resolves an unnamed local route without assuming it belongs to a cached workspace', async () => {
    configure(true);
    loadUserById.mockResolvedValue({ id: 'fixture-user', profileStatus: 'active' });
    const result = await TestBed.runInInjectionContext(() => guard(
      Object.assign(TestBed.inject(Router).routerState.snapshot.root, { data: { role: 'member' } }),
      { url: '/home' } as RouterStateSnapshot
    ));
    expect(loadUserById).toHaveBeenCalledWith('fixture-user');
    expect(result).toBe(true);
  });

  it.each(['blocked', 'inactive', 'deleted', 'onboarding'])('keeps a local %s profile gated with its return URL', async profileStatus => {
    configure(true);
    loadUserById.mockResolvedValue({ id: 'fixture-user', profileStatus });
    const result = await activate();
    expect(result).toBeInstanceOf(UrlTree);
    const denied = result as UrlTree;
    expect(TestBed.inject(Router).serializeUrl(denied).split('?')[0]).toBe('/entry');
    expect(denied.queryParams['redirect']).toBe(requestUrl);
    expect(ensureDemoSelectorReady).toHaveBeenCalledExactlyOnceWith('union');
    expect(loadConsent).not.toHaveBeenCalled();
  });

  it.each([true, false])('applies the same consent gate to authenticated operator accounts (local=%s)', async localMode => {
    configure(localMode);
    ensureSession.mockResolvedValue({ kind: 'authenticated', profile: { id: 'operator' } });
    loadUserById.mockResolvedValue({ id: 'operator', profileStatus: 'active', operator: true });
    const result = await activate();
    if (localMode) expect(result).toBe(true);
    else { expect(result).toBeInstanceOf(UrlTree); expect(TestBed.inject(Router).serializeUrl(result as UrlTree).split('?')[0]).toBe('/entry'); }
    expect(loadUserById).toHaveBeenCalled();
    expect(prepareOpen).toHaveBeenCalledTimes(localMode ? 0 : 1);
    expect(loadConsent).not.toHaveBeenCalled();
  });
  it.each([
    { revisionId: 'old', revisionVersion: 10 },
    { revisionId: 'current', revisionVersion: 2 },
    null
  ])('retains the complete return URL when consent is missing or stale (%j)', async consent => {
    configure(false);
    loadUserById.mockResolvedValue({ id: 'alice', profileStatus: 'public' });
    prepareOpen.mockResolvedValue({ id: 'current', version: 3 });
    loadConsent.mockResolvedValue(consent);
    const denied = await activate() as UrlTree;
    expect(loadConsent).toHaveBeenCalledExactlyOnceWith('alice', 'current', 3);
    expect(TestBed.inject(Router).serializeUrl(denied).split('?')[0]).toBe('/entry');
    expect(denied.queryParams['redirect']).toBe(requestUrl);
  });

  it('loads the standalone authorization view for an operator with current consent', async () => {
    configure(false);
    loadUserById.mockResolvedValue({ id: 'operator', operator: true, profileStatus: 'public' });
    prepareOpen.mockResolvedValue({ id: 'current', version: 3 });
    loadConsent.mockResolvedValue({ revisionId: 'current', revisionVersion: 3 });
    expect(await activate()).toBe(true);
    const component = await TestBed.runInInjectionContext(() => authorizationRoute.loadComponent!());
    const module = await import('./profile/components/integration-settings-popup/mcp-authorization.component');
    expect(component).toBe(module.McpAuthorizationComponent);
  });

  it('does not request a profile for an expired session and fails closed if consent lookup rejects', async () => {
    configure(false);
    ensureSession.mockResolvedValueOnce(null);
    const expired = await activate() as UrlTree;
    expect(expired.queryParams['redirect']).toBe(requestUrl);
    expect(loadUserById).not.toHaveBeenCalled();
    loadUserById.mockResolvedValue({ id: 'alice', profileStatus: 'public' });
    prepareOpen.mockResolvedValue({ id: 'current', version: 3 });
    loadConsent.mockRejectedValue(new Error('Offline'));
    const failed = await activate() as UrlTree;
    expect(TestBed.inject(Router).serializeUrl(failed)).toBe(TestBed.inject(Router).serializeUrl(expired));
  });

  it.each(['admin', 'operator'])('uses the workspace shell for authorized %s profiles without prompting before activation', async role => {
    configure(false);
    loadUserById.mockResolvedValue({ id: 'alice', profileStatus: 'public', [role]: true });
    const route = routes.find(candidate => candidate.path === role)!;
    const activateWorkspace = route.canActivate![0] as CanActivateFn;
    const result = await TestBed.runInInjectionContext(() => activateWorkspace(
      { routeConfig: route, data: route.data } as ActivatedRouteSnapshot, { url: '/' + role } as RouterStateSnapshot
    ));
    expect(result).toBe(true);
    expect(prepareOpen).not.toHaveBeenCalled();
    const component = await TestBed.runInInjectionContext(() => route.loadComponent!());
    const module = await import('./member/components/member-page.component');
    expect(component).toBe(module.MemberPageComponent);
  });

});

describe('default member pages', () => {
  it('resolves the home route without any application feature', async () => {
    const home = routes.find(route => route.path === 'home')!;
    const resolve = home.resolve!['memberPages'] as import('@angular/router').ResolveFn<unknown>;
    expect(await resolve({} as ActivatedRouteSnapshot, {} as RouterStateSnapshot)).toEqual([]);
    expect(await TestBed.runInInjectionContext(() => home.loadComponent!())).toBeDefined();
  });
});

describe('public content readiness', () => {
  const mode = environment.activitiesDataSource;

  afterEach(() => {
    environment.activitiesDataSource = mode;
    TestBed.resetTestingModule();
  });

  it.each(['entry', 'privacy-policy', 'terms'])('prepares local documents before %s but does not seed a remote deployment', async path => {
    const ensureReady = vi.fn().mockResolvedValue(undefined);
    TestBed.configureTestingModule({ providers: [{ provide: SeedStaticContentService, useValue: { ensureReady } }] });
    const route = routes.find(candidate => candidate.path === path)!;
    const content = route.resolve!['content'] as import('@angular/router').ResolveFn<void>;
    const resolve = () => TestBed.runInInjectionContext(() => content({} as ActivatedRouteSnapshot, {} as RouterStateSnapshot));
    environment.activitiesDataSource = 'http';
    await resolve();
    expect(ensureReady).not.toHaveBeenCalled();
    environment.activitiesDataSource = 'local';
    await resolve();
    expect(ensureReady).toHaveBeenCalledOnce();
  });
});

describe('Public document deep links', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('loads the same standalone viewer for both bare documents without requiring a content resolver', async () => {
    const { documentRoutes } = await import('./public-routes');
    const { DocumentViewerComponent } = await import('./shared/ui/components/document-viewer/document-viewer.component');
    const documents = documentRoutes();
    expect(documents.map(route => route.data?.['documentKind'])).toEqual(['privacy', 'terms']);
    for (const route of documents) {
      expect(route.resolve).toBeUndefined();
      expect(await route.loadComponent!()).toBe(DocumentViewerComponent);
    }
  });

  it('keeps bare root redirects short and retains a nested return path with its query string', async () => {
    const { entryRedirect } = await import('./public-routes');
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const router = TestBed.inject(Router);
    expect(router.serializeUrl(entryRedirect(router, '/'))).toBe('/entry');
    expect(router.serializeUrl(entryRedirect(router, ''))).toBe('/entry');
    const target = '/home?page=chat&chatId=abc';
    expect(entryRedirect(router, target).queryParams['redirect']).toBe(target);
  });
});
